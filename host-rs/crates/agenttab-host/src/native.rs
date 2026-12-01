use crate::lifecycle::Lifecycle;
use agenttab_protocol::{
    native_close_task, native_command, native_event_ack_result, native_finish_task, native_ready,
    read_frame, write_frame, FinishDisposition, NativeDisconnectEvent, NativeDisconnectRecovery,
    NativeEvent, NativeEventPayload, NativeHello, NativeOriginPolicy, NativeResponse,
    NativeStagedCommit, NativeTab, Outcome, ProtocolError, RpcError, RuntimeState,
    EXTENSION_TO_HOST_MAX_BYTES, HOST_TO_EXTENSION_MAX_BYTES, NATIVE_PROTOCOL, PROTOCOL_VERSION,
};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, SyncSender};
use std::sync::Arc;
use std::time::Duration;
use thiserror::Error;
use uuid::Uuid;

type PendingResponse = (Uuid, Uuid, SyncSender<Result<NativeResponse, NativeError>>);

#[derive(Debug, Error, Clone)]
pub enum NativeError {
    #[error("extension is disconnected")]
    Disconnected,
    #[error("extension response timed out")]
    Timeout,
    #[error("native protocol error: {0}")]
    Protocol(String),
    #[error("native transport error: {0}")]
    Transport(String),
    /// The extension answered a lifecycle command with its own failure, such as a refused finish.
    #[error("extension error {}: {}", .0.code, .0.message)]
    Extension(RpcError),
}

#[derive(Debug, Clone)]
pub struct NativeEventResult {
    pub outcome: Outcome,
    pub result: Option<Value>,
    pub error: Option<RpcError>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct NativeTaskFinish {
    pub task_id: Uuid,
    pub finished: bool,
    pub closed_tab_ids: Vec<u64>,
    pub retained_tab_ids: Vec<u64>,
    #[serde(default)]
    pub deferred: Option<String>,
}
impl NativeEventResult {
    pub fn completed(result: Value) -> Self {
        Self {
            outcome: Outcome::Completed,
            result: Some(result),
            error: None,
        }
    }

    pub fn failure(outcome: Outcome, error: RpcError) -> Self {
        Self {
            outcome,
            result: None,
            error: Some(error),
        }
    }
}
pub trait NativeEventSink: Send + Sync {
    fn reconcile(
        &self,
        inventory: &[NativeTab],
        staged_commits: &[NativeStagedCommit],
    ) -> Result<(), String>;
    fn handle(
        &self,
        payload: &NativeEventPayload,
        event_id: Option<&str>,
    ) -> Result<NativeEventResult, String>;
}
pub trait NativeTransport: Send + Sync {
    fn supports_kept_tab_reattach(&self) -> bool {
        false
    }

    fn dispatch(
        &self,
        connection_id: Uuid,
        task_id: Uuid,
        method: &str,
        params: Value,
        origin_policy: Option<NativeOriginPolicy>,
        timeout: Duration,
    ) -> Result<NativeResponse, NativeError>;
    fn close_task(&self, _task_id: Uuid, _timeout: Duration) -> Result<(), NativeError> {
        Err(NativeError::Protocol(
            "native close_task lifecycle command is unsupported".into(),
        ))
    }
    fn finish_task(
        &self,
        _task_id: Uuid,
        _disposition: FinishDisposition,
        _keep_tab_ids: &[u64],
        _reattach_scope: Option<&str>,
        _timeout: Duration,
    ) -> Result<NativeTaskFinish, NativeError> {
        Err(NativeError::Protocol(
            "native finish_task lifecycle command is unsupported".into(),
        ))
    }
    fn cancel_connection(&self, _connection_id: Uuid) {}
    fn set_event_sink(&self, _sink: Arc<dyn NativeEventSink>) {}
}

pub struct StdioNative {
    writer: Mutex<Box<dyn Write + Send>>,
    pending: Mutex<HashMap<Uuid, PendingResponse>>,
    lifecycle: Arc<Lifecycle>,
    event_sink: RwLock<Option<Arc<dyn NativeEventSink>>>,
    disconnected: AtomicBool,
    kept_tab_reattach: AtomicBool,
}

impl std::fmt::Debug for StdioNative {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("StdioNative")
            .field("lifecycle", &self.lifecycle.state())
            .field("disconnected", &self.disconnected.load(Ordering::Acquire))
            .finish_non_exhaustive()
    }
}

impl StdioNative {
    pub fn new<W: Write + Send + 'static>(writer: W, lifecycle: Arc<Lifecycle>) -> Arc<Self> {
        Arc::new(Self {
            writer: Mutex::new(Box::new(writer)),
            pending: Mutex::new(HashMap::new()),
            lifecycle,
            event_sink: RwLock::new(None),
            disconnected: AtomicBool::new(true),
            kept_tab_reattach: AtomicBool::new(false),
        })
    }

    pub fn reader_loop<R: Read>(self: &Arc<Self>, mut reader: R) -> Result<(), ProtocolError> {
        loop {
            let value = match read_frame(&mut reader, EXTENSION_TO_HOST_MAX_BYTES) {
                Ok(Some(value)) => value,
                Ok(None) => {
                    self.kept_tab_reattach.store(false, Ordering::Release);
                    self.reconcile_extension_disconnect("native messaging stream closed");
                    self.lifecycle.extension_disconnected();
                    self.fail_all(NativeError::Disconnected);
                    return Ok(());
                }
                Err(error) => {
                    self.kept_tab_reattach.store(false, Ordering::Release);
                    self.reconcile_extension_disconnect("native messaging stream failed");
                    self.lifecycle.terminal(error.to_string());
                    self.fail_all(NativeError::Protocol(error.to_string()));
                    return Err(error);
                }
            };
            if let Err(error) = self.handle_inbound(value) {
                self.kept_tab_reattach.store(false, Ordering::Release);
                self.reconcile_extension_disconnect("native protocol failed");
                self.lifecycle.terminal(error.to_string());
                self.fail_all(NativeError::Protocol(error.to_string()));
                return Err(error);
            }
        }
    }

    fn reconcile_extension_disconnect(&self, reason: &str) {
        if let Some(sink) = self.event_sink.read().clone() {
            let _ = sink.handle(
                &NativeEventPayload::ExtensionDisconnected(NativeDisconnectEvent {
                    reason: reason.into(),
                }),
                None,
            );
        }
    }
    fn handle_inbound(self: &Arc<Self>, value: Value) -> Result<(), ProtocolError> {
        let protocol = value
            .get("protocol")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let version = value
            .get("version")
            .and_then(Value::as_u64)
            .unwrap_or_default() as u16;
        if protocol != NATIVE_PROTOCOL || version != PROTOCOL_VERSION {
            return Err(ProtocolError::UnsupportedProtocol {
                protocol: protocol.into(),
                version,
            });
        }
        match value.get("kind").and_then(Value::as_str) {
            Some("hello") => {
                let hello = NativeHello::parse(value)?;
                self.lifecycle.begin_reconciliation();
                if let Some(sink) = self.event_sink.read().clone() {
                    sink.reconcile(&hello.inventory, &hello.staged_commits)
                        .map_err(ProtocolError::InvalidNativeEvent)?;
                }
                self.kept_tab_reattach
                    .store(hello.supports_kept_tab_reattach(), Ordering::Release);
                self.disconnected.store(false, Ordering::Release);
                self.lifecycle.complete_reconciliation(hello.paused);
                let state = if hello.paused {
                    RuntimeState::Paused
                } else {
                    RuntimeState::Ready
                };
                self.write_value(&native_ready(state))?;
            }
            Some("response") => {
                let response = NativeResponse::parse(value)?;
                let sender = self
                    .pending
                    .lock()
                    .remove(&response.request_id)
                    .map(|(_, _, sender)| sender);
                if let Some(sender) = sender {
                    let _ = sender.send(Ok(response));
                }
            }
            Some("event") => {
                let (event, payload) = NativeEvent::parse(value)?;
                if matches!(
                    &payload,
                    NativeEventPayload::PopupCommitApproved(_)
                        | NativeEventPayload::PopupCommitAbandoned(_)
                ) {
                    let native = Arc::clone(self);
                    std::thread::spawn(move || native.handle_popup_commit_event(event, payload));
                    return Ok(());
                }
                if let Some(sink) = self.event_sink.read().clone() {
                    sink.handle(&payload, event.event_id.as_deref())
                        .map_err(ProtocolError::InvalidNativeEvent)?;
                }
                match payload {
                    NativeEventPayload::Pause(event) => {
                        self.lifecycle.set_paused(event.paused);
                    }
                    NativeEventPayload::ExtensionDisconnected(_) => {
                        self.kept_tab_reattach.store(false, Ordering::Release);
                        self.lifecycle.extension_disconnected();
                        self.fail_all(NativeError::Disconnected);
                    }
                    NativeEventPayload::Inventory(_)
                    | NativeEventPayload::TaskTabs(_)
                    | NativeEventPayload::CommitExpired(_)
                    | NativeEventPayload::CommitAbandoned(_) => {}
                    NativeEventPayload::PopupCommitApproved(_)
                    | NativeEventPayload::PopupCommitAbandoned(_) => unreachable!(
                        "popup commit events are handled asynchronously to keep the native reader available"
                    ),
                }
            }
            Some("disconnect_recovery") => {
                let _ = NativeDisconnectRecovery::parse(value)?;
                self.disconnected.store(true, Ordering::Release);
                self.lifecycle.begin_reconciliation();
                self.fail_all(NativeError::Disconnected);
            }
            Some(kind) => {
                return Err(ProtocolError::Json(serde_json::Error::io(
                    std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        format!("unknown native message kind {kind:?}"),
                    ),
                )))
            }
            None => {
                return Err(ProtocolError::Json(serde_json::Error::io(
                    std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "native message is missing kind",
                    ),
                )))
            }
        }
        Ok(())
    }

    fn handle_popup_commit_event(&self, event: NativeEvent, payload: NativeEventPayload) {
        let event_id = event
            .event_id
            .as_deref()
            .expect("validated popup commit event must carry an event_id");
        let result = match self.event_sink.read().clone() {
            Some(sink) => sink
                .handle(&payload, Some(event_id))
                .unwrap_or_else(|error| {
                    NativeEventResult::failure(
                        Outcome::Unknown,
                        RpcError::new("native_event_failed", error),
                    )
                }),
            None => NativeEventResult::failure(
                Outcome::NotStarted,
                RpcError::new("runtime_unavailable", "AgentTab runtime is unavailable"),
            ),
        };
        let acknowledgement = native_event_ack_result(
            event.event,
            event_id,
            result.outcome,
            result.result,
            result.error,
        );
        if self.write_value(&acknowledgement).is_err() {
            self.reconcile_extension_disconnect("native event acknowledgement failed");
            self.disconnected.store(true, Ordering::Release);
            self.lifecycle.extension_disconnected();
            self.fail_all(NativeError::Disconnected);
        }
    }

    fn write_value(&self, value: &Value) -> Result<(), ProtocolError> {
        let mut writer = self.writer.lock();
        write_frame(&mut *writer, value, HOST_TO_EXTENSION_MAX_BYTES)
    }

    fn fail_all(&self, error: NativeError) {
        let mut pending = self.pending.lock();
        for (_, (_, _, sender)) in pending.drain() {
            let _ = sender.send(Err(error.clone()));
        }
    }
}

impl NativeTransport for StdioNative {
    fn supports_kept_tab_reattach(&self) -> bool {
        !self.disconnected.load(Ordering::Acquire) && self.kept_tab_reattach.load(Ordering::Acquire)
    }

    fn dispatch(
        &self,
        connection_id: Uuid,
        task_id: Uuid,
        method: &str,
        params: Value,
        origin_policy: Option<NativeOriginPolicy>,
        timeout: Duration,
    ) -> Result<NativeResponse, NativeError> {
        if self.disconnected.load(Ordering::Acquire) {
            return Err(NativeError::Disconnected);
        }
        let request_id = Uuid::new_v4();
        let (sender, receiver) = mpsc::sync_channel(1);
        self.pending
            .lock()
            .insert(request_id, (connection_id, task_id, sender));
        if let Err(error) = self.write_value(&native_command(
            request_id,
            connection_id,
            task_id,
            method,
            params,
            origin_policy.as_ref(),
        )) {
            self.pending.lock().remove(&request_id);
            return Err(NativeError::Transport(error.to_string()));
        }
        match receiver.recv_timeout(timeout) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.pending.lock().remove(&request_id);
                Err(NativeError::Timeout)
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(NativeError::Disconnected),
        }
    }

    fn close_task(&self, task_id: Uuid, timeout: Duration) -> Result<(), NativeError> {
        if self.disconnected.load(Ordering::Acquire) {
            return Err(NativeError::Disconnected);
        }
        let request_id = Uuid::new_v4();
        let (sender, receiver) = mpsc::sync_channel(1);
        self.pending
            .lock()
            .insert(request_id, (Uuid::nil(), task_id, sender));
        if let Err(error) = self.write_value(&native_close_task(request_id, task_id)) {
            self.pending.lock().remove(&request_id);
            return Err(NativeError::Transport(error.to_string()));
        }
        let response = match receiver.recv_timeout(timeout) {
            Ok(result) => result?,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.pending.lock().remove(&request_id);
                return Err(NativeError::Timeout);
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => return Err(NativeError::Disconnected),
        };
        if response.outcome != Outcome::Completed {
            return Err(lifecycle_failure(
                response,
                "native close_task cleanup was not confirmed by the extension",
            ));
        }
        let result = response.result.as_ref().and_then(Value::as_object);
        let expected_task_id = task_id.to_string();
        let closed_tab_ids_are_valid = result
            .and_then(|value| value.get("closed_tab_ids"))
            .and_then(Value::as_array)
            .is_some_and(|tab_ids| tab_ids.iter().all(Value::is_u64));
        if result.is_none_or(|value| {
            value.len() != 2
                || value.get("task_id").and_then(Value::as_str) != Some(expected_task_id.as_str())
                || !closed_tab_ids_are_valid
        }) {
            return Err(NativeError::Protocol(
                "native close_task cleanup was not confirmed by the extension".into(),
            ));
        }
        Ok(())
    }

    fn finish_task(
        &self,
        task_id: Uuid,
        disposition: FinishDisposition,
        keep_tab_ids: &[u64],
        reattach_scope: Option<&str>,
        timeout: Duration,
    ) -> Result<NativeTaskFinish, NativeError> {
        if self.disconnected.load(Ordering::Acquire) {
            return Err(NativeError::Disconnected);
        }
        let request_id = Uuid::new_v4();
        let (sender, receiver) = mpsc::sync_channel(1);
        self.pending
            .lock()
            .insert(request_id, (Uuid::nil(), task_id, sender));
        if let Err(error) = self.write_value(&native_finish_task(
            request_id,
            task_id,
            disposition,
            keep_tab_ids,
            reattach_scope.filter(|_| self.supports_kept_tab_reattach()),
        )) {
            self.pending.lock().remove(&request_id);
            return Err(NativeError::Transport(error.to_string()));
        }
        let response = match receiver.recv_timeout(timeout) {
            Ok(result) => result?,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.pending.lock().remove(&request_id);
                return Err(NativeError::Timeout);
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => return Err(NativeError::Disconnected),
        };
        if response.outcome != Outcome::Completed {
            return Err(lifecycle_failure(
                response,
                "native finish_task cleanup was not confirmed by the extension",
            ));
        }
        let result: NativeTaskFinish =
            serde_json::from_value(response.result.ok_or_else(|| {
                NativeError::Protocol("native finish_task response omitted its result".into())
            })?)
            .map_err(|error| NativeError::Protocol(error.to_string()))?;
        if result.task_id != task_id
            || (result.finished && result.deferred.is_some())
            || (!result.finished && result.deferred.is_none())
        {
            return Err(NativeError::Protocol(
                "native finish_task result is internally inconsistent".into(),
            ));
        }
        Ok(result)
    }

    fn cancel_connection(&self, connection_id: Uuid) {
        let senders = {
            let mut pending = self.pending.lock();
            let request_ids = pending
                .iter()
                .filter_map(|(request_id, (pending_connection_id, _, _))| {
                    (*pending_connection_id == connection_id).then_some(*request_id)
                })
                .collect::<Vec<_>>();
            request_ids
                .into_iter()
                .filter_map(|request_id| pending.remove(&request_id).map(|(_, _, sender)| sender))
                .collect::<Vec<_>>()
        };
        for sender in senders {
            let _ = sender.send(Err(NativeError::Disconnected));
        }
    }

    fn set_event_sink(&self, sink: Arc<dyn NativeEventSink>) {
        *self.event_sink.write() = Some(sink);
    }
}

/// Keeps the extension's own error for a failed lifecycle command, so the caller sees why the
/// extension refused, and reports a protocol error only when the failure carries none.
fn lifecycle_failure(response: NativeResponse, unconfirmed: &str) -> NativeError {
    response.error.map_or_else(
        || NativeError::Protocol(unconfirmed.into()),
        NativeError::Extension,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use agenttab_protocol::{write_frame, EXTENSION_TO_HOST_MAX_BYTES};
    use serde_json::json;
    use std::io::Cursor;

    struct PopupDispatchSink {
        native: std::sync::Weak<StdioNative>,
    }

    impl NativeEventSink for PopupDispatchSink {
        fn reconcile(
            &self,
            _inventory: &[NativeTab],
            _staged_commits: &[NativeStagedCommit],
        ) -> Result<(), String> {
            Ok(())
        }

        fn handle(
            &self,
            payload: &NativeEventPayload,
            _event_id: Option<&str>,
        ) -> Result<NativeEventResult, String> {
            if !matches!(payload, NativeEventPayload::PopupCommitApproved(_)) {
                return Ok(NativeEventResult::completed(json!({})));
            }
            let native = self
                .native
                .upgrade()
                .ok_or("native transport is unavailable")?;
            let response = native
                .dispatch(
                    Uuid::nil(),
                    Uuid::nil(),
                    "browser_commit",
                    json!({ "native_token": "host-owned-token" }),
                    None,
                    Duration::from_millis(250),
                )
                .map_err(|error| error.to_string())?;
            Ok(NativeEventResult::completed(
                response.result.unwrap_or_else(|| json!({})),
            ))
        }
    }

    #[test]
    fn hello_reconciles_before_ready_frame_is_emitted() {
        let lifecycle = Arc::new(Lifecycle::default());
        let output = SharedWriter::default();
        let native = StdioNative::new(output.clone(), lifecycle.clone());
        let hello = json!({
            "protocol": NATIVE_PROTOCOL,
            "version": PROTOCOL_VERSION,
            "kind": "hello",
            "extension_version": "0.2.0",
            "inventory": [],
            "paused": false,
            "staged_commits": []
        });
        let mut input = Vec::new();
        write_frame(&mut input, &hello, EXTENSION_TO_HOST_MAX_BYTES).unwrap();
        native.reader_loop(Cursor::new(input)).unwrap();
        assert_eq!(lifecycle.state(), RuntimeState::Reconciling);
        let bytes = output.bytes.lock().clone();
        let ready = read_frame(&mut bytes.as_slice(), HOST_TO_EXTENSION_MAX_BYTES)
            .unwrap()
            .unwrap();
        assert_eq!(ready["kind"], "ready");
    }
    #[test]
    fn popup_approval_does_not_block_reader_before_extension_commit_response() {
        let lifecycle = Arc::new(Lifecycle::default());
        lifecycle.begin_reconciliation();
        lifecycle.complete_reconciliation(false);
        let output = SharedWriter::default();
        let native = StdioNative::new(output.clone(), lifecycle);
        native.disconnected.store(false, Ordering::Release);
        native.set_event_sink(Arc::new(PopupDispatchSink {
            native: Arc::downgrade(&native),
        }));
        let event_id = Uuid::now_v7().to_string();
        native
            .handle_inbound(json!({
                "protocol": NATIVE_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "kind": "event",
                "event": "popup_commit_approved",
                "event_id": event_id,
                "payload": {
                    "review_handle": "review-handle-opaque",
                    "task_id": Uuid::nil(),
                    "tab_id": 3,
                }
            }))
            .unwrap();

        let deadline = std::time::Instant::now() + Duration::from_secs(1);
        let command = loop {
            let bytes = output.bytes.lock().clone();
            if let Ok(Some(command)) =
                read_frame(&mut bytes.as_slice(), HOST_TO_EXTENSION_MAX_BYTES)
            {
                break command;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "popup approval blocked the reader before native dispatch"
            );
            std::thread::sleep(Duration::from_millis(5));
        };
        assert_eq!(command["kind"], "command");
        assert_eq!(command["method"], "browser_commit");
        let request_id = command["request_id"].as_str().unwrap();
        native
            .handle_inbound(json!({
                "protocol": NATIVE_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "kind": "response",
                "request_id": request_id,
                "outcome": "completed",
                "result": { "executed": true },
            }))
            .unwrap();

        let acknowledgement = loop {
            let bytes = output.bytes.lock().clone();
            let mut frames = bytes.as_slice();
            let _ = read_frame(&mut frames, HOST_TO_EXTENSION_MAX_BYTES);
            if let Ok(Some(acknowledgement)) = read_frame(&mut frames, HOST_TO_EXTENSION_MAX_BYTES)
            {
                break acknowledgement;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "popup approval did not acknowledge after native commit response"
            );
            std::thread::sleep(Duration::from_millis(5));
        };
        assert_eq!(acknowledgement["kind"], "event_ack");
        assert_eq!(acknowledgement["event"], "popup_commit_approved");
        assert_eq!(acknowledgement["event_id"], event_id);
        assert_eq!(acknowledgement["outcome"], "completed");
    }

    #[test]
    fn finish_refusal_keeps_the_extension_error() {
        let output = SharedWriter::default();
        let native = StdioNative::new(output.clone(), Arc::new(Lifecycle::default()));
        native
            .handle_inbound(json!({
                "protocol": NATIVE_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "kind": "hello",
                "extension_version": "2.0.0+kept-tab-reattach-v1",
                "inventory": [],
                "paused": false,
                "staged_commits": [],
            }))
            .unwrap();
        assert!(native.supports_kept_tab_reattach());
        let task_id = Uuid::now_v7();
        let finishing = {
            let native = native.clone();
            std::thread::spawn(move || {
                native.finish_task(
                    task_id,
                    FinishDisposition::Auto,
                    &[99],
                    Some("a0".repeat(32).as_str()),
                    Duration::from_secs(5),
                )
            })
        };

        let deadline = std::time::Instant::now() + Duration::from_secs(1);
        let command = loop {
            let bytes = output.bytes.lock().clone();
            let mut frames = bytes.as_slice();
            let _ = read_frame(&mut frames, HOST_TO_EXTENSION_MAX_BYTES).unwrap();
            if let Ok(Some(command)) = read_frame(&mut frames, HOST_TO_EXTENSION_MAX_BYTES) {
                break command;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "finish_task was never sent to the extension"
            );
            std::thread::sleep(Duration::from_millis(5));
        };
        assert_eq!(command["kind"], "finish_task");
        assert_eq!(command["reattach_scope"], "a0".repeat(32));
        native
            .handle_inbound(json!({
                "protocol": NATIVE_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "kind": "response",
                "request_id": command["request_id"],
                "outcome": "unknown",
                "error": {
                    "code": "ownership_denied",
                    "message": format!("Tab 99 is not owned by task {task_id}"),
                },
            }))
            .unwrap();

        match finishing.join().unwrap() {
            Err(NativeError::Extension(refusal)) => {
                assert_eq!(refusal.code, "ownership_denied");
                assert_eq!(
                    refusal.message,
                    format!("Tab 99 is not owned by task {task_id}")
                );
            }
            other => panic!("expected the extension's refusal, got {other:?}"),
        }
    }

    #[test]
    fn legacy_extension_finishes_explicit_keep_without_reattach_scope() {
        let output = SharedWriter::default();
        let native = StdioNative::new(output.clone(), Arc::new(Lifecycle::default()));
        native
            .handle_inbound(json!({
                "protocol": NATIVE_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "kind": "hello",
                "extension_version": "2.0.0",
                "inventory": [],
                "paused": false,
                "staged_commits": [],
            }))
            .unwrap();
        assert!(!native.supports_kept_tab_reattach());
        let task_id = Uuid::now_v7();
        let finishing = {
            let native = native.clone();
            std::thread::spawn(move || {
                native.finish_task(
                    task_id,
                    FinishDisposition::Keep,
                    &[99],
                    Some("a0".repeat(32).as_str()),
                    Duration::from_secs(5),
                )
            })
        };
        let deadline = std::time::Instant::now() + Duration::from_secs(1);
        let command = loop {
            let bytes = output.bytes.lock().clone();
            let mut frames = bytes.as_slice();
            assert_eq!(
                read_frame(&mut frames, HOST_TO_EXTENSION_MAX_BYTES)
                    .unwrap()
                    .unwrap()["kind"],
                "ready"
            );
            if let Ok(Some(command)) = read_frame(&mut frames, HOST_TO_EXTENSION_MAX_BYTES) {
                break command;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "finish_task was not sent"
            );
            std::thread::sleep(Duration::from_millis(5));
        };
        assert_eq!(
            command,
            json!({
                "protocol": NATIVE_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "kind": "finish_task",
                "request_id": command["request_id"],
                "task_id": task_id,
                "disposition": "keep",
                "keep_tab_ids": [99]
            })
        );
        native
            .handle_inbound(json!({
                "protocol": NATIVE_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "kind": "response",
                "request_id": command["request_id"],
                "outcome": "completed",
                "result": {
                    "task_id": task_id, "finished": true,
                    "closed_tab_ids": [], "retained_tab_ids": [99],
                }
            }))
            .unwrap();
        assert_eq!(finishing.join().unwrap().unwrap().retained_tab_ids, [99]);
    }

    #[test]
    fn version_mismatch_is_terminal() {
        let lifecycle = Arc::new(Lifecycle::default());
        let native = StdioNative::new(SharedWriter::default(), lifecycle.clone());
        let mut input = Vec::new();
        write_frame(
            &mut input,
            &json!({"protocol": NATIVE_PROTOCOL, "version": 99, "kind": "hello"}),
            EXTENSION_TO_HOST_MAX_BYTES,
        )
        .unwrap();
        assert!(native.reader_loop(Cursor::new(input)).is_err());
        assert_eq!(lifecycle.state(), RuntimeState::Terminal);
    }

    #[derive(Clone, Default)]
    struct SharedWriter {
        bytes: Arc<Mutex<Vec<u8>>>,
    }

    impl Write for SharedWriter {
        fn write(&mut self, buffer: &[u8]) -> std::io::Result<usize> {
            self.bytes.lock().extend_from_slice(buffer);
            Ok(buffer.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
}
