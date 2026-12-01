use crate::audit::{canonicalize, now_ms, AuditEntry, AuditLog};
use crate::credentials::{
    BrokerError, CredentialBroker, NeedsUserReason, PrepareResult, SelectResult,
};
use crate::email_codes::{EmailCodeBroker, EmailCodePolicy, EmailCodeRequest};
use crate::guardrails::{reattach_unavailable, GuardrailLoadError, Guardrails, STALE_UPLOAD_AGE};
use crate::journal::{
    BeginDecision, InventoryReconciliation, Journal, JournalError, StagedCommitApproval,
    StagedCommitConsumption, StagedReplayResolution,
};
use crate::lifecycle::Lifecycle;
use crate::native::{NativeError, NativeEventResult, NativeEventSink, NativeTransport};
use crate::paths::AgentTabPaths;
use crate::secret_capture;
use crate::task::ConnectionContext;
use agenttab_protocol::{
    AgenttabFinishParams, BrowserAction, BrowserCommitParams, BrowserCredentialsParams,
    BrowserHandoffParams, BrowserOpenParams, BrowserProfileParams, BrowserSnapshotParams,
    BrowserWaitParams, ConnectionAck, ConnectionInit, MethodParams, NativeEventPayload,
    NativePopupCommitEvent, NativeResponse, NativeStagedCommit, NativeTab, Outcome,
    ResumeCapabilityConfirm, ResumeCapabilityConfirmed, RpcError, RpcMethod, RpcRequest,
    RpcResponse, TaskBinding, WaitCondition, HOST_TO_CLIENT_MAX_BYTES, PROTOCOL_VERSION,
};
use parking_lot::{Mutex, RwLock};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};
use thiserror::Error;
use url::Url;
use uuid::Uuid;
const RESPONSE_TASK_BINDING_RESERVE: usize = 512;
const CLOSE_TASK_TIMEOUT: Duration = Duration::from_secs(5);
const CLOSE_TAB_STAGED_EFFECT: &str = "Close an AgentTab-owned browser tab";
const EMAIL_CODE_NATIVE_TIMEOUT: Duration = Duration::from_secs(30);
const SECRET_CAPTURE_NATIVE_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Error)]
pub enum RuntimeBuildError {
    #[error(transparent)]
    Journal(#[from] JournalError),
    #[error(transparent)]
    Guardrails(#[from] GuardrailLoadError),
    #[error("audit log error: {0}")]
    Audit(#[from] std::io::Error),
}

#[derive(Debug)]
struct JournalNativeEventSink {
    journal: Arc<Journal>,
    tab_urls: Arc<RwLock<HashMap<u64, String>>>,
    runtime: Mutex<Weak<Runtime>>,
}
impl JournalNativeEventSink {
    fn cleanup_uploads(paths: Vec<PathBuf>) -> Result<(), String> {
        Guardrails::cleanup_staged_uploads(&paths)
            .map_err(|error| format!("{}: {}", error.code, error.message))
    }
}

impl NativeEventSink for JournalNativeEventSink {
    fn reconcile(
        &self,
        inventory: &[NativeTab],
        staged_commits: &[NativeStagedCommit],
    ) -> Result<(), String> {
        let inventory_reconciliation = self
            .journal
            .reconcile_inventory(inventory)
            .map_err(|error| error.to_string())?;
        if inventory_reconciliation == InventoryReconciliation::Applied {
            replace_inventory_urls(&self.tab_urls, inventory);
        }
        let removed_uploads = self
            .journal
            .reconcile_staged_commits(staged_commits)
            .map_err(|error| error.to_string())?;
        Self::cleanup_uploads(removed_uploads)
    }

    fn handle(
        &self,
        payload: &NativeEventPayload,
        event_id: Option<&str>,
    ) -> Result<NativeEventResult, String> {
        match payload {
            NativeEventPayload::CommitExpired(event)
            | NativeEventPayload::CommitAbandoned(event) => {
                let removed_uploads = self
                    .journal
                    .expire_staged_commit(&event.native_token)
                    .map_err(|error| error.to_string())?;
                Self::cleanup_uploads(removed_uploads)?;
                Ok(NativeEventResult::completed(json!({ "cleared": true })))
            }
            NativeEventPayload::PopupCommitApproved(event) => {
                let runtime = self
                    .runtime
                    .lock()
                    .upgrade()
                    .ok_or("runtime is unavailable")?;
                Ok(runtime.commit_popup_review(
                    event,
                    event_id.ok_or("popup approval is missing its idempotency event_id")?,
                ))
            }
            NativeEventPayload::PopupCommitAbandoned(event) => {
                let runtime = self
                    .runtime
                    .lock()
                    .upgrade()
                    .ok_or("runtime is unavailable")?;
                Ok(runtime.abandon_popup_review(
                    event,
                    event_id.ok_or("popup abandonment is missing its idempotency event_id")?,
                ))
            }
            NativeEventPayload::Inventory(event) => {
                let reconciliation = self
                    .journal
                    .reconcile_inventory(&event.inventory)
                    .map_err(|error| error.to_string())?;
                if reconciliation == InventoryReconciliation::Applied {
                    replace_inventory_urls(&self.tab_urls, &event.inventory);
                }
                Ok(NativeEventResult::completed(json!({
                    "ignored_stale": reconciliation == InventoryReconciliation::IgnoredStale,
                })))
            }
            NativeEventPayload::TaskTabs(event) => {
                self.journal
                    .update_task_tab_count(event.task_id, event.tab_count)
                    .map_err(|error| error.to_string())?;
                Ok(NativeEventResult::completed(json!({})))
            }
            NativeEventPayload::Pause(_) => Ok(NativeEventResult::completed(json!({}))),
            NativeEventPayload::ExtensionDisconnected(_) => {
                let paths = self
                    .journal
                    .abandon_all_staged_commits()
                    .map_err(|error| error.to_string())?;
                Self::cleanup_uploads(paths)?;
                Ok(NativeEventResult::completed(json!({})))
            }
        }
    }
}

fn replace_inventory_urls(tab_urls: &RwLock<HashMap<u64, String>>, inventory: &[NativeTab]) {
    let mut urls = tab_urls.write();
    urls.clear();
    urls.extend(inventory.iter().map(|tab| (tab.tab_id, tab.url.clone())));
}

pub struct Runtime {
    lifecycle: Arc<Lifecycle>,
    journal: Arc<Journal>,
    guardrails: Arc<Guardrails>,
    audit: Arc<AuditLog>,
    native: Arc<dyn NativeTransport>,
    credentials: Arc<CredentialBroker>,
    email_codes: Arc<EmailCodeBroker>,
    task_locks: Mutex<HashMap<String, Weak<Mutex<()>>>>,
    tab_urls: Arc<RwLock<HashMap<u64, String>>>,
    upload_staging_dir: PathBuf,
}

impl std::fmt::Debug for Runtime {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Runtime")
            .field("state", &self.lifecycle.state())
            .finish_non_exhaustive()
    }
}

impl Runtime {
    pub fn open(
        paths: &AgentTabPaths,
        lifecycle: Arc<Lifecycle>,
        native: Arc<dyn NativeTransport>,
    ) -> Result<Arc<Self>, RuntimeBuildError> {
        Self::open_with(paths, lifecycle, native, |policy| {
            EmailCodeBroker::new(policy.clone())
        })
    }

    fn open_with(
        paths: &AgentTabPaths,
        lifecycle: Arc<Lifecycle>,
        native: Arc<dyn NativeTransport>,
        email_code_broker: impl FnOnce(&EmailCodePolicy) -> EmailCodeBroker,
    ) -> Result<Arc<Self>, RuntimeBuildError> {
        paths.prepare()?;
        // Delivered uploads outlive their deferred cleanup thread when the host
        // exits; remove any left behind by a previous host process.
        let _ = Guardrails::sweep_stale_uploads(&paths.upload_staging_dir, STALE_UPLOAD_AGE);
        let journal = Arc::new(Journal::open(&paths.state_db)?);
        let tab_urls = Arc::new(RwLock::new(HashMap::new()));
        let sink = Arc::new(JournalNativeEventSink {
            journal: journal.clone(),
            tab_urls: tab_urls.clone(),
            runtime: Mutex::new(Weak::new()),
        });
        native.set_event_sink(sink.clone());
        let guardrails = Arc::new(Guardrails::load(&paths.policy_file)?);
        let audit = Arc::new(AuditLog::open(
            &paths.audit_log,
            guardrails.audit_enabled(),
        )?);
        let credentials = Arc::new(CredentialBroker::new(
            guardrails.one_password_policy().clone(),
        ));
        let email_codes = Arc::new(email_code_broker(guardrails.email_code_policy()));
        let runtime = Arc::new(Self {
            lifecycle,
            journal,
            guardrails,
            audit,
            native,
            credentials,
            email_codes,
            task_locks: Mutex::new(HashMap::new()),
            tab_urls,
            upload_staging_dir: paths.upload_staging_dir.clone(),
        });
        *sink.runtime.lock() = Arc::downgrade(&runtime);
        Ok(runtime)
    }

    pub fn connect(
        &self,
        init: ConnectionInit,
    ) -> Result<(Arc<ConnectionContext>, ConnectionAck), JournalError> {
        ConnectionContext::negotiate(init, &self.journal, self.lifecycle.state())
    }

    fn commit_popup_review(
        &self,
        event: &NativePopupCommitEvent,
        event_id: &str,
    ) -> NativeEventResult {
        let key = match Uuid::parse_str(event_id) {
            Ok(key) => key,
            Err(_) => {
                return NativeEventResult::failure(
                    Outcome::NotStarted,
                    RpcError::new("invalid_request", "popup approval event_id is not a UUID"),
                )
            }
        };
        let params = json!({
            "popup_event": "approved",
            "review_handle": event.review_handle,
            "tab_id": event.tab_id,
        });
        let input_hash = request_hash(RpcMethod::BrowserCommit, &params, None);
        let replayed = match self.journal.lookup_mutation(
            event.task_id,
            key,
            RpcMethod::BrowserCommit,
            &input_hash,
        ) {
            Ok(Some(BeginDecision::Cached(response))) => {
                return native_event_result(existing_mutation_response(
                    event_id,
                    BeginDecision::Cached(response),
                ))
            }
            Ok(Some(BeginDecision::Unknown)) => true,
            Ok(Some(BeginDecision::Dispatch)) => unreachable!("lookup never dispatches"),
            Ok(None) => {
                match self.journal.begin_mutation(
                    event.task_id,
                    key,
                    RpcMethod::BrowserCommit,
                    &input_hash,
                ) {
                    Ok(BeginDecision::Dispatch) => {}
                    Ok(decision) => {
                        return native_event_result(existing_mutation_response(event_id, decision))
                    }
                    Err(error) => {
                        return NativeEventResult::failure(
                            Outcome::NotStarted,
                            journal_rpc_error(error),
                        )
                    }
                }
                false
            }
            Err(error) => {
                return NativeEventResult::failure(Outcome::NotStarted, journal_rpc_error(error))
            }
        };

        let started_at_ms = now_ms();
        let started = Instant::now();
        let mut response = match self.journal.approve_popup_staged_commit(
            event.task_id,
            event.tab_id,
            &event.review_handle,
        ) {
            Ok(StagedCommitApproval::Approved) => RpcResponse::success(
                event_id,
                Outcome::Completed,
                json!({"approved": true, "tab_id": event.tab_id}),
            ),
            Ok(StagedCommitApproval::Expired(paths)) => {
                staged_commit_terminal_response(event_id, paths)
            }
            Err(error) => {
                let rpc_error = journal_rpc_error(error);
                match self.journal.abandon_popup_staged_commit(
                    event.task_id,
                    event.tab_id,
                    &event.review_handle,
                ) {
                    Ok(paths) => match Guardrails::cleanup_staged_uploads(&paths) {
                        Ok(()) => RpcResponse::failure(event_id, Outcome::NotStarted, rpc_error),
                        Err(cleanup_error) => {
                            RpcResponse::failure(event_id, Outcome::Unknown, cleanup_error)
                        }
                    },
                    Err(_) => RpcResponse::failure(event_id, Outcome::NotStarted, rpc_error),
                }
            }
        };
        if let Err(error) = self.audit.record(AuditEntry {
            connection_id: Uuid::nil(),
            task_id: Some(event.task_id),
            started_at_ms,
            request_id: event_id,
            method: RpcMethod::BrowserCommit,
            params: &params,
            outcome: response.outcome,
            result: response.result.as_ref(),
            error: response.error.as_ref(),
            duration_ms: started.elapsed().as_millis(),
            replayed,
        }) {
            response = self.audit_failure(event_id, error);
        }
        if let Err(error) = self
            .journal
            .complete_mutation(event.task_id, key, &response.value())
        {
            response = RpcResponse::failure(
                event_id,
                Outcome::Unknown,
                RpcError::new(
                    "journal_completion_failed",
                    format!("Popup approval may have run but its result was not durable: {error}"),
                ),
            );
        }
        native_event_result(response)
    }

    fn abandon_popup_review(
        &self,
        event: &NativePopupCommitEvent,
        event_id: &str,
    ) -> NativeEventResult {
        let key = match Uuid::parse_str(event_id) {
            Ok(key) => key,
            Err(_) => {
                return NativeEventResult::failure(
                    Outcome::NotStarted,
                    RpcError::new(
                        "invalid_request",
                        "popup abandonment event_id is not a UUID",
                    ),
                )
            }
        };
        let params = json!({
            "popup_event": "abandoned",
            "review_handle": event.review_handle,
            "tab_id": event.tab_id,
        });
        let input_hash = request_hash(RpcMethod::BrowserCommit, &params, None);
        match self.journal.lookup_mutation(
            event.task_id,
            key,
            RpcMethod::BrowserCommit,
            &input_hash,
        ) {
            Ok(Some(decision)) => {
                return native_event_result(existing_mutation_response(event_id, decision));
            }
            Ok(None) => {}
            Err(error) => {
                return NativeEventResult::failure(Outcome::NotStarted, journal_rpc_error(error));
            }
        }
        match self
            .journal
            .begin_mutation(event.task_id, key, RpcMethod::BrowserCommit, &input_hash)
        {
            Ok(BeginDecision::Dispatch) => {}
            Ok(decision) => {
                return native_event_result(existing_mutation_response(event_id, decision))
            }
            Err(error) => {
                return NativeEventResult::failure(Outcome::NotStarted, journal_rpc_error(error));
            }
        }

        let started_at_ms = now_ms();
        let started = Instant::now();
        let mut response = match self.journal.abandon_popup_staged_commit(
            event.task_id,
            event.tab_id,
            &event.review_handle,
        ) {
            Ok(paths) => match Guardrails::cleanup_staged_uploads(&paths) {
                Ok(()) => {
                    RpcResponse::success(event_id, Outcome::Completed, json!({ "abandoned": true }))
                }
                Err(error) => RpcResponse::failure(event_id, Outcome::Unknown, error),
            },
            Err(error) => {
                RpcResponse::failure(event_id, Outcome::NotStarted, journal_rpc_error(error))
            }
        };
        if let Err(error) = self.audit.record(AuditEntry {
            connection_id: Uuid::nil(),
            task_id: Some(event.task_id),
            started_at_ms,
            request_id: event_id,
            method: RpcMethod::BrowserCommit,
            params: &params,
            outcome: response.outcome,
            result: response.result.as_ref(),
            error: response.error.as_ref(),
            duration_ms: started.elapsed().as_millis(),
            replayed: false,
        }) {
            response = self.audit_failure(event_id, error);
        }
        if let Err(error) = self
            .journal
            .complete_mutation(event.task_id, key, &response.value())
        {
            response = RpcResponse::failure(
                event_id,
                Outcome::Unknown,
                RpcError::new(
                    "journal_completion_failed",
                    format!("Popup abandonment may have completed but its result was not durable: {error}"),
                ),
            );
        }
        native_event_result(response)
    }
    pub fn confirm_resume_capability(
        &self,
        connection: &ConnectionContext,
        confirmation: &ResumeCapabilityConfirm,
    ) -> Result<ResumeCapabilityConfirmed, JournalError> {
        connection.confirm_resume_capability(confirmation, &self.journal)
    }

    pub fn handle(&self, connection: &Arc<ConnectionContext>, raw: Value) -> Value {
        let fallback_request_id = raw
            .get("request_id")
            .and_then(Value::as_str)
            .filter(|request_id| !request_id.is_empty() && request_id.len() <= 128)
            .unwrap_or("invalid-request")
            .to_string();
        if connection.resume_confirmation_required() {
            return RpcResponse::failure(
                fallback_request_id,
                Outcome::NotStarted,
                RpcError::new(
                    "resume_confirmation_required",
                    "Persist the replacement resume capability, then confirm it on this connection.",
                ),
            )
            .value();
        }
        let (request, params) = match RpcRequest::parse(raw) {
            Ok(parsed) => parsed,
            Err(error) => {
                return RpcResponse::failure(
                    fallback_request_id,
                    Outcome::NotStarted,
                    RpcError::new("invalid_request", error.to_string()),
                )
                .value()
            }
        };

        let params_value = params.value();
        let started_at_ms = now_ms();
        let started = Instant::now();
        if request.method == RpcMethod::AgenttabStatus {
            let response = self.status_response(&request, connection);
            return self.audited_value(
                connection,
                connection.task_id().ok().flatten(),
                &request,
                &params_value,
                response,
                started_at_ms,
                started,
                false,
                false,
            );
        }
        if request.method == RpcMethod::AgenttabFinish {
            let task_id = connection.task_id().ok().flatten();
            let response = match (task_id, params) {
                (
                    Some(task_id),
                    MethodParams::Finish(AgenttabFinishParams {
                        disposition,
                        keep_tab_ids,
                    }),
                ) => match self.native.finish_task(
                    task_id,
                    disposition,
                    &keep_tab_ids,
                    connection.reattach_scope().filter(|_| {
                        self.native.supports_kept_tab_reattach()
                            && !self.guardrails.has_origin_constraints()
                    }),
                    CLOSE_TASK_TIMEOUT,
                ) {
                    Err(error) => native_cleanup_failure(&request.request_id, error),
                    Ok(result) => {
                        let finalized = if result.finished {
                            self.journal.close_task(task_id).map(|()| {
                                connection.cancel();
                                self.native.cancel_connection(connection.connection_id);
                            })
                        } else {
                            Ok(())
                        };
                        match finalized {
                            Ok(()) => RpcResponse::success(
                                request.request_id.clone(),
                                if result.finished {
                                    Outcome::Completed
                                } else {
                                    Outcome::NeedsUser
                                },
                                serde_json::to_value(result)
                                    .expect("native task finish result serializes"),
                            ),
                            Err(error) => RpcResponse::failure(
                                request.request_id.clone(),
                                Outcome::Unknown,
                                journal_rpc_error(error),
                            ),
                        }
                    }
                },
                (None, MethodParams::Finish(_)) => RpcResponse::success(
                    request.request_id.clone(),
                    Outcome::Completed,
                    json!({
                        "finished": false,
                        "closed_tab_ids": [],
                        "retained_tab_ids": [],
                    }),
                ),
                _ => unreachable!("protocol parser returns method-matched parameters"),
            };
            return self.audited_value(
                connection,
                task_id,
                &request,
                &params_value,
                response,
                started_at_ms,
                started,
                false,
                false,
            );
        }
        if request.method == RpcMethod::AgenttabClose {
            let task_id = connection.task_id().ok().flatten();
            let response = match task_id {
                Some(task_id) => match self.native.close_task(task_id, CLOSE_TASK_TIMEOUT) {
                    Err(error) => native_cleanup_failure(&request.request_id, error),
                    Ok(()) => match self.journal.close_task(task_id) {
                        Ok(()) => {
                            connection.cancel();
                            self.native.cancel_connection(connection.connection_id);
                            RpcResponse::success(
                                request.request_id.clone(),
                                Outcome::Completed,
                                json!({ "closed": true }),
                            )
                        }
                        Err(error) => RpcResponse::failure(
                            request.request_id.clone(),
                            Outcome::Unknown,
                            journal_rpc_error(error),
                        ),
                    },
                },
                None => RpcResponse::success(
                    request.request_id.clone(),
                    Outcome::Completed,
                    json!({ "closed": false }),
                ),
            };
            return self.audited_value(
                connection,
                task_id,
                &request,
                &params_value,
                response,
                started_at_ms,
                started,
                false,
                false,
            );
        }
        if connection.is_cancelled() {
            let response = cancelled_response(request.request_id.clone());
            return self.audited_value(
                connection,
                connection.task_id().ok().flatten(),
                &request,
                &params_value,
                response,
                started_at_ms,
                started,
                false,
                false,
            );
        }
        // Reattach authorization must precede replay: a resumed task may use a different
        // capability, and a cached response must not bypass a managed origin restriction.
        let reattach_scope = if matches!(
            &params,
            MethodParams::Open(BrowserOpenParams::Reattach { .. })
        ) {
            let scope = connection
                .reattach_scope()
                .filter(|_| self.native.supports_kept_tab_reattach())
                .ok_or_else(reattach_unavailable)
                .and_then(|scope| {
                    self.guardrails
                        .authorize(request.method, &params)
                        .map(|()| scope)
                });
            match scope {
                Ok(scope) => Some(scope),
                Err(error) => {
                    let response = RpcResponse::failure(
                        request.request_id.clone(),
                        Outcome::NotStarted,
                        error,
                    );
                    return self.audited_value(
                        connection,
                        connection.task_id().ok().flatten(),
                        &request,
                        &params_value,
                        response,
                        started_at_ms,
                        started,
                        false,
                        false,
                    );
                }
            }
        } else {
            None
        };
        let input_hash = request_hash(request.method, &params_value, reattach_scope);
        let key = request.idempotency_key;
        if let (Some(task_id), Some(key)) = (connection.task_id().ok().flatten(), key) {
            match self
                .journal
                .lookup_mutation(task_id, key, request.method, &input_hash)
            {
                Ok(Some(decision)) => {
                    if matches!(
                        request.method,
                        RpcMethod::BrowserAct | RpcMethod::BrowserProfile
                    ) {
                        if let BeginDecision::Cached(cached) = &decision {
                            if let Some(staged_token) = staged_token_from_cached_response(cached) {
                                let terminal_response =
                                    staged_commit_unavailable_response(&request.request_id);
                                match self.journal.resolve_staged_commit_replay(
                                    task_id,
                                    staged_token,
                                    key,
                                    &terminal_response.value(),
                                    true,
                                ) {
                                    Ok(StagedReplayResolution::Expired(paths)) => {
                                        let response = staged_commit_terminal_response(
                                            &request.request_id,
                                            paths,
                                        );
                                        return self.audited_value(
                                            connection,
                                            Some(task_id),
                                            &request,
                                            &params_value,
                                            response,
                                            started_at_ms,
                                            started,
                                            true,
                                            true,
                                        );
                                    }
                                    Ok(StagedReplayResolution::Unavailable) => {
                                        return self.audited_value(
                                            connection,
                                            Some(task_id),
                                            &request,
                                            &params_value,
                                            terminal_response,
                                            started_at_ms,
                                            started,
                                            true,
                                            true,
                                        );
                                    }
                                    Ok(StagedReplayResolution::Active) => {}
                                    Err(error) => {
                                        let response = RpcResponse::failure(
                                            request.request_id.clone(),
                                            Outcome::NotStarted,
                                            journal_rpc_error(error),
                                        );
                                        return self.audited_value(
                                            connection,
                                            Some(task_id),
                                            &request,
                                            &params_value,
                                            response,
                                            started_at_ms,
                                            started,
                                            true,
                                            true,
                                        );
                                    }
                                }
                            }
                        }
                    }
                    if let MethodParams::Commit(BrowserCommitParams { staged_token }) = &params {
                        let terminal_response =
                            staged_commit_unavailable_response(&request.request_id);
                        match self.journal.resolve_staged_commit_replay(
                            task_id,
                            staged_token,
                            key,
                            &terminal_response.value(),
                            false,
                        ) {
                            Ok(StagedReplayResolution::Expired(paths)) => {
                                let response =
                                    staged_commit_terminal_response(&request.request_id, paths);
                                return self.audited_value(
                                    connection,
                                    Some(task_id),
                                    &request,
                                    &params_value,
                                    response,
                                    started_at_ms,
                                    started,
                                    true,
                                    true,
                                );
                            }
                            Ok(
                                StagedReplayResolution::Active
                                | StagedReplayResolution::Unavailable,
                            ) => {}
                            Err(error) => {
                                let response = RpcResponse::failure(
                                    request.request_id.clone(),
                                    Outcome::NotStarted,
                                    journal_rpc_error(error),
                                );
                                return self.audited_value(
                                    connection,
                                    Some(task_id),
                                    &request,
                                    &params_value,
                                    response,
                                    started_at_ms,
                                    started,
                                    true,
                                    true,
                                );
                            }
                        }
                    }
                    let response = existing_mutation_response(&request.request_id, decision);
                    return self.audited_value(
                        connection,
                        Some(task_id),
                        &request,
                        &params_value,
                        response,
                        started_at_ms,
                        started,
                        true,
                        true,
                    );
                }
                Ok(None) => {}
                Err(error) => {
                    let response = RpcResponse::failure(
                        request.request_id.clone(),
                        Outcome::NotStarted,
                        mutation_request_error(error, reattach_scope),
                    );
                    return self.audited_value(
                        connection,
                        Some(task_id),
                        &request,
                        &params_value,
                        response,
                        started_at_ms,
                        started,
                        false,
                        true,
                    );
                }
            }
        }

        let early_error = self.lifecycle.gate(request.method).err().or_else(|| {
            if reattach_scope.is_some() {
                None // Reattach was authorized before replay.
            } else {
                self.guardrails.authorize(request.method, &params).err()
            }
        });
        if let Some(error) = early_error {
            let response =
                RpcResponse::failure(request.request_id.clone(), Outcome::NotStarted, error);
            return self.audited_value(
                connection,
                connection.task_id().ok().flatten(),
                &request,
                &params_value,
                response,
                started_at_ms,
                started,
                false,
                false,
            );
        }

        let task_id = match connection.ensure_task(&self.journal) {
            Ok(task_id) => task_id,
            Err(error) => {
                let response = RpcResponse::failure(
                    request.request_id.clone(),
                    Outcome::NotStarted,
                    journal_rpc_error(error),
                );
                return self.audited_value(
                    connection,
                    connection.task_id().ok().flatten(),
                    &request,
                    &params_value,
                    response,
                    started_at_ms,
                    started,
                    false,
                    false,
                );
            }
        };
        if let Err(error) = self.validate_task_scope(task_id, &params) {
            let response =
                RpcResponse::failure(request.request_id.clone(), Outcome::NotStarted, error);
            return self.audited_value(
                connection,
                Some(task_id),
                &request,
                &params_value,
                response,
                started_at_ms,
                started,
                false,
                true,
            );
        }
        let lock_key = request_lock_key(task_id, request.method, &params_value);
        let task_lock = {
            let mut locks = self.task_locks.lock();
            locks.retain(|_, lock| lock.strong_count() > 0);
            if let Some(lock) = locks.get(&lock_key).and_then(Weak::upgrade) {
                lock
            } else {
                let lock = Arc::new(Mutex::new(()));
                locks.insert(lock_key, Arc::downgrade(&lock));
                lock
            }
        };
        let _task_guard = task_lock.lock();
        if connection.is_cancelled() {
            let response = cancelled_response(request.request_id.clone());
            return self.audited_value(
                connection,
                Some(task_id),
                &request,
                &params_value,
                response,
                started_at_ms,
                started,
                false,
                true,
            );
        }
        let _lifecycle_admission = match self.lifecycle.admit(request.method) {
            Ok(admission) => admission,
            Err(error) => {
                let response =
                    RpcResponse::failure(request.request_id.clone(), Outcome::NotStarted, error);
                return self.audited_value(
                    connection,
                    Some(task_id),
                    &request,
                    &params_value,
                    response,
                    started_at_ms,
                    started,
                    false,
                    true,
                );
            }
        };
        if let Err(error) = self.validate_task_scope(task_id, &params) {
            let response =
                RpcResponse::failure(request.request_id.clone(), Outcome::NotStarted, error);
            return self.audited_value(
                connection,
                Some(task_id),
                &request,
                &params_value,
                response,
                started_at_ms,
                started,
                false,
                true,
            );
        }
        if let Some(key) = key {
            match self
                .journal
                .begin_mutation(task_id, key, request.method, &input_hash)
            {
                Ok(BeginDecision::Dispatch) => {}
                Ok(decision) => {
                    let response = existing_mutation_response(&request.request_id, decision);
                    return self.audited_value(
                        connection,
                        Some(task_id),
                        &request,
                        &params_value,
                        response,
                        started_at_ms,
                        started,
                        true,
                        true,
                    );
                }
                Err(error) => {
                    let response = RpcResponse::failure(
                        request.request_id.clone(),
                        Outcome::NotStarted,
                        mutation_request_error(error, reattach_scope),
                    );
                    return self.audited_value(
                        connection,
                        Some(task_id),
                        &request,
                        &params_value,
                        response,
                        started_at_ms,
                        started,
                        false,
                        true,
                    );
                }
            }
        }

        let mut native_params = params_value.clone();
        if let Some(scope) = reattach_scope {
            native_params["reattach_scope"] = Value::String(scope.into());
        }
        let mut response = self.dispatch(
            connection.connection_id,
            task_id,
            &request.request_id,
            key,
            request.method,
            &params,
            native_params,
        );
        response = enforce_response_limit(response);

        if let Err(error) = self.record_audit(
            connection,
            Some(task_id),
            &request,
            &params_value,
            &response,
            started_at_ms,
            started,
            false,
        ) {
            response = self.audit_failure(request.request_id.clone(), error);
        }
        if let Some(key) = key {
            if let Err(error) = self
                .journal
                .complete_mutation(task_id, key, &response.value())
            {
                response = RpcResponse::failure(
                    request.request_id.clone(),
                    Outcome::Unknown,
                    RpcError::new(
                        "journal_completion_failed",
                        format!("Mutation may have run but its terminal response was not durable: {error}"),
                    )
                    .with_recovery("Inspect the task before deciding whether to use a new UUIDv7 key."),
                );
                let _ = self.record_audit(
                    connection,
                    Some(task_id),
                    &request,
                    &params_value,
                    &response,
                    started_at_ms,
                    started,
                    false,
                );
            }
        }
        // Task identity is journaled with the terminal response. The server adds any
        // pending plaintext resume capability immediately before delivery.
        response = self.attach_task_binding(connection, response);
        enforce_response_limit(response).value()
    }

    pub fn disconnect(&self, connection: &ConnectionContext) -> Result<(), JournalError> {
        if !connection.cancel() {
            return Ok(());
        }
        let rollback = connection.rollback_resume_capability(&self.journal);
        self.native.cancel_connection(connection.connection_id);
        if let Some(task_id) = connection.undelivered_new_task_id() {
            self.native
                .close_task(task_id, CLOSE_TASK_TIMEOUT)
                .map_err(|error| JournalError::NativeTaskCleanup(error.to_string()))?;
            self.journal.close_task(task_id)?;
        } else if let Some(task_id) = connection.task_id()? {
            self.journal.detach_connection(task_id)?;
        }
        rollback
    }

    fn status_response(&self, request: &RpcRequest, connection: &ConnectionContext) -> RpcResponse {
        let task_id = connection.task_id().ok().flatten();
        RpcResponse::success(
            request.request_id.clone(),
            Outcome::Completed,
            json!({
                "state": self.lifecycle.state(),
                "protocol_version": PROTOCOL_VERSION,
                "task_id": task_id,
                // This advertises Core's private binding frame, not the availability of
                // any tab. Native negotiation and origin policy still gate admission.
                "reattach_binding": true,
            }),
        )
    }
    fn validate_task_scope(&self, task_id: Uuid, params: &MethodParams) -> Result<(), RpcError> {
        let Some((tab_id, expected_page_revision)) = requested_tab(params) else {
            return Ok(());
        };
        self.journal
            .verify_task_tab(task_id, tab_id, expected_page_revision)
            .map_err(journal_rpc_error)?;
        if is_tab_only_request(params) {
            return Ok(());
        }
        let tab_url = self.tab_urls.read().get(&tab_id).cloned();
        self.guardrails.authorize_current_tab(tab_url.as_deref())
    }

    // Keeping the audit envelope explicit at each call site makes timing and replay semantics visible.
    #[allow(clippy::too_many_arguments)]
    fn record_audit(
        &self,
        connection: &ConnectionContext,
        task_id: Option<Uuid>,
        request: &RpcRequest,
        params: &Value,
        response: &RpcResponse,
        started_at_ms: u128,
        started: Instant,
        replayed: bool,
    ) -> std::io::Result<()> {
        self.audit.record(AuditEntry {
            connection_id: connection.connection_id,
            task_id,
            started_at_ms,
            request_id: &request.request_id,
            method: request.method,
            params,
            outcome: response.outcome,
            result: response.result.as_ref(),
            error: response.error.as_ref(),
            duration_ms: started.elapsed().as_millis(),
            replayed,
        })
    }
    // Early terminal paths share the same explicit audit envelope and capability decision.
    #[allow(clippy::too_many_arguments)]
    fn audited_value(
        &self,
        connection: &ConnectionContext,
        task_id: Option<Uuid>,
        request: &RpcRequest,
        params: &Value,
        mut response: RpcResponse,
        started_at_ms: u128,
        started: Instant,
        replayed: bool,
        attach_capability: bool,
    ) -> Value {
        if let Err(error) = self.record_audit(
            connection,
            task_id,
            request,
            params,
            &response,
            started_at_ms,
            started,
            replayed,
        ) {
            response = self.audit_failure(request.request_id.clone(), error);
        }
        if attach_capability {
            self.attach_task_binding(connection, response).value()
        } else {
            enforce_response_limit(response).value()
        }
    }

    fn audit_failure(&self, request_id: impl Into<String>, error: std::io::Error) -> RpcResponse {
        RpcResponse::failure(
            request_id,
            Outcome::Unknown,
            RpcError::new(
                "audit_write_failed",
                format!("AgentTab could not durably write its audit record: {error}"),
            )
            .with_recovery("Repair ~/.agenttab ownership or free disk space before retrying."),
        )
    }

    fn dispatch(
        &self,
        connection_id: Uuid,
        task_id: Uuid,
        request_id: &str,
        idempotency_key: Option<Uuid>,
        method: RpcMethod,
        params: &MethodParams,
        mut params_value: Value,
    ) -> RpcResponse {
        let timeout = dispatch_timeout(params);
        if let MethodParams::Credentials(credentials) = params {
            return self.dispatch_credentials(connection_id, task_id, request_id, credentials);
        }

        let mut committed_uploads = Vec::new();
        let mut committed_native_token = None;
        let origin_policy =
            if let MethodParams::Commit(BrowserCommitParams { staged_token }) = params {
                let Some(idempotency_key) = idempotency_key else {
                    return RpcResponse::failure(
                        request_id,
                        Outcome::NotStarted,
                        RpcError::new(
                            "invalid_request",
                            "browser_commit requires an idempotency key",
                        ),
                    );
                };
                let staged =
                    match self
                        .journal
                        .consume_staged_commit(task_id, staged_token, idempotency_key)
                    {
                        Ok(StagedCommitConsumption::Ready(staged)) => staged,
                        Ok(StagedCommitConsumption::ApprovalRequired) => {
                            return RpcResponse::success(
                                request_id,
                                Outcome::CommitRequired,
                                json!({
                                    "staged_token": staged_token,
                                    "awaiting_human_approval": true,
                                }),
                            );
                        }
                        Ok(StagedCommitConsumption::Expired(paths)) => {
                            return staged_commit_terminal_response(request_id, paths);
                        }
                        Err(error) => {
                            return RpcResponse::failure(
                                request_id,
                                Outcome::NotStarted,
                                journal_rpc_error(error),
                            )
                        }
                    };
                if !staged.is_profile_scoped()
                    && staged_commit_requires_verified_current_tab(&staged.effect)
                {
                    let tab_url = self.tab_urls.read().get(&staged.tab_id).cloned();
                    if let Err(error) = self.guardrails.authorize_current_tab(tab_url.as_deref()) {
                        let cleanup = Guardrails::cleanup_staged_uploads(&staged.upload_paths);
                        let finish = self.journal.finish_staged_commit(&staged.native_token);
                        return match (cleanup, finish) {
                            (Ok(()), Ok(())) => {
                                RpcResponse::failure(request_id, Outcome::NotStarted, error)
                            }
                            (Err(cleanup_error), _) => {
                                RpcResponse::failure(request_id, Outcome::Unknown, cleanup_error)
                            }
                            (_, Err(journal_error)) => RpcResponse::failure(
                                request_id,
                                Outcome::Unknown,
                                journal_rpc_error(journal_error),
                            ),
                        };
                    }
                }
                let origin_policy = if staged.is_profile_scoped() {
                    None
                } else {
                    self.guardrails.native_origin_policy(staged.tab_id)
                };
                committed_native_token = Some(staged.native_token.clone());
                params_value = json!({"native_token": staged.native_token});
                committed_uploads = staged.upload_paths;
                origin_policy
            } else {
                match params {
                    MethodParams::Developer(developer) => developer
                        .params
                        .get("tab_id")
                        .and_then(Value::as_u64)
                        .and_then(|tab_id| self.guardrails.native_origin_policy(tab_id)),
                    _ => params_value
                        .get("tab_id")
                        .and_then(Value::as_u64)
                        .and_then(|tab_id| self.guardrails.native_origin_policy(tab_id)),
                }
            };
        let staged_uploads =
            match self
                .guardrails
                .stage_uploads(params, &mut params_value, &self.upload_staging_dir)
            {
                Ok(staged_uploads) => staged_uploads,
                Err(error) => return RpcResponse::failure(request_id, Outcome::NotStarted, error),
            };
        let native_result = self.native.dispatch(
            connection_id,
            task_id,
            &method.to_string(),
            params_value,
            origin_policy,
            timeout,
        );
        // Chrome hands the page a path-backed File and reads it only when the
        // page does, so uploads that reached the page must stay on disk.
        if native_result.is_ok() {
            Guardrails::retire_delivered_uploads(committed_uploads);
        } else if let Err(error) = Guardrails::cleanup_staged_uploads(&committed_uploads) {
            let _ = Guardrails::cleanup_staged_uploads(&staged_uploads);
            return RpcResponse::failure(request_id, Outcome::Unknown, error);
        }
        if let Some(native_token) = committed_native_token {
            if let Err(error) = self.journal.finish_staged_commit(&native_token) {
                let _ = Guardrails::cleanup_staged_uploads(&staged_uploads);
                return RpcResponse::failure(
                    request_id,
                    Outcome::Unknown,
                    journal_rpc_error(error),
                );
            }
        }
        let native = match native_result {
            Ok(response) => response,
            Err(error) => {
                if let Err(cleanup_error) = Guardrails::cleanup_staged_uploads(&staged_uploads) {
                    return RpcResponse::failure(request_id, Outcome::Unknown, cleanup_error);
                }
                return native_failure(request_id, error);
            }
        };
        if native.outcome == Outcome::CommitRequired {
            let stage_error = match native.staged.as_ref() {
                None => Some(RpcError::new(
                    "invalid_commit_stage",
                    "Extension returned commit_required without a staged operation",
                )),
                Some(staged) if staged.task_id != task_id => Some(RpcError::new(
                    "commit_binding_mismatch",
                    "Extension staged an operation outside the requested task, tab, or page revision",
                )),
                Some(staged) if staged_matches_profile_remove(params, staged) => None,
                Some(_) if method != RpcMethod::BrowserAct => Some(RpcError::new(
                    "invalid_commit_stage",
                    "Only browser_act or browser_profile bookmarks_remove may return a staged Standard operation",
                )),
                Some(staged) if !staged_matches_act(params, staged) => {
                    Some(RpcError::new(
                        "commit_binding_mismatch",
                        "Extension staged an operation outside the requested task, tab, or page revision",
                    ))
                }
                Some(_) => None,
            };
            if let Some(error) = stage_error {
                if let Err(cleanup_error) = Guardrails::cleanup_staged_uploads(&staged_uploads) {
                    return RpcResponse::failure(request_id, Outcome::Unknown, cleanup_error);
                }
                return RpcResponse::failure(request_id, Outcome::Unknown, error);
            }
            let staged = native.staged.expect("validated staged response");
            return match self.journal.store_staged_commit(&staged, &staged_uploads) {
                Ok(handles) => {
                    let binding = self.native.dispatch(
                        connection_id,
                        task_id,
                        "commit_review_bind",
                        json!({
                            "native_token": staged.native_token,
                            "review_handle": handles.review_handle,
                            "tab_id": staged.tab_id,
                        }),
                        None,
                        timeout,
                    );
                    if !matches!(
                        binding,
                        Ok(NativeResponse {
                            outcome: Outcome::Completed,
                            error: None,
                            ..
                        })
                    ) {
                        if let Ok(paths) = self.journal.abandon_popup_staged_commit(
                            task_id,
                            staged.tab_id,
                            &handles.review_handle,
                        ) {
                            let _ = Guardrails::cleanup_staged_uploads(&paths);
                        }
                        let _ = self.native.dispatch(
                            connection_id,
                            task_id,
                            "commit_review_abandon",
                            json!({ "native_token": staged.native_token, "tab_id": staged.tab_id }),
                            None,
                            timeout,
                        );
                        return RpcResponse::failure(
                            request_id,
                            Outcome::Unknown,
                            RpcError::new(
                                "commit_review_binding_failed",
                                "Host could not durably bind the extension stage to the popup review",
                            ),
                        );
                    }
                    RpcResponse::success(
                        request_id,
                        Outcome::CommitRequired,
                        json!({
                            "staged_token": handles.staged_token,
                            "tab_id": staged.tab_id,
                            "page_revision": staged.page_revision,
                            "effect": staged.effect,
                            "fingerprint": staged.fingerprint,
                            "expires_at_ms": staged.expires_at_ms,
                        }),
                    )
                }
                Err(error) => {
                    if let Err(cleanup_error) = Guardrails::cleanup_staged_uploads(&staged_uploads)
                    {
                        return RpcResponse::failure(request_id, Outcome::Unknown, cleanup_error);
                    }
                    RpcResponse::failure(request_id, Outcome::Unknown, journal_rpc_error(error))
                }
            };
        }
        Guardrails::retire_delivered_uploads(staged_uploads);
        if native.staged.is_some() {
            return RpcResponse::failure(
                request_id,
                Outcome::Unknown,
                RpcError::new(
                    "unexpected_commit_stage",
                    "Extension returned staged commit data without commit_required",
                ),
            );
        }
        if native.outcome == Outcome::Completed
            && matches!(
                params,
                MethodParams::Profile(BrowserProfileParams::BookmarksRemove { .. })
            )
        {
            return RpcResponse::failure(
                request_id,
                Outcome::Unknown,
                RpcError::new(
                    "invalid_commit_stage",
                    "bookmarks_remove completed without the required Commit review",
                ),
            );
        }
        match (native.result, native.error) {
            (Some(mut result), None) => {
                self.guardrails.redact(&mut result);
                RpcResponse::success(request_id, native.outcome, result)
            }
            (None, Some(error)) => RpcResponse::failure(
                request_id,
                native.outcome,
                self.guardrails.redact_error(error),
            ),
            _ => RpcResponse::failure(
                request_id,
                Outcome::Unknown,
                RpcError::new(
                    "invalid_native_response",
                    "Extension response did not contain exactly one result branch",
                ),
            ),
        }
    }

    fn dispatch_credentials(
        &self,
        connection_id: Uuid,
        task_id: Uuid,
        request_id: &str,
        params: &BrowserCredentialsParams,
    ) -> RpcResponse {
        let (tab_id, expected_page_revision) = match params {
            BrowserCredentialsParams::Prepare {
                tab_id,
                expected_page_revision,
            }
            | BrowserCredentialsParams::Capture {
                tab_id,
                expected_page_revision,
                ..
            }
            | BrowserCredentialsParams::FillEmail {
                tab_id,
                expected_page_revision,
                ..
            }
            | BrowserCredentialsParams::CaptureSession {
                tab_id,
                expected_page_revision,
                ..
            }
            | BrowserCredentialsParams::Fill {
                tab_id,
                expected_page_revision,
                ..
            }
            | BrowserCredentialsParams::Next {
                tab_id,
                expected_page_revision,
                ..
            } => (*tab_id, *expected_page_revision),
        };
        match params {
            BrowserCredentialsParams::FillEmail { .. } => {
                return self.dispatch_email_code(connection_id, task_id, request_id, params);
            }
            BrowserCredentialsParams::Capture { .. } => {
                return self.dispatch_secret_capture(connection_id, task_id, request_id, params);
            }
            BrowserCredentialsParams::CaptureSession { .. } => {
                return self.dispatch_session_capture(connection_id, task_id, request_id, params);
            }
            _ => {}
        }
        let host = match self.credential_host(tab_id) {
            Ok(host) => host,
            Err(error) => {
                return RpcResponse::failure(request_id, Outcome::NotStarted, error);
            }
        };
        if matches!(params, BrowserCredentialsParams::Prepare { .. }) {
            return match self.credentials.prepare(task_id, tab_id, &host) {
                PrepareResult::Ready {
                    credential_token,
                    candidate_count,
                    expires_at_ms,
                } => RpcResponse::success(
                    request_id,
                    Outcome::Completed,
                    json!({
                        "status": "ready",
                        "credential_token": credential_token,
                        "candidate_count": candidate_count,
                        "expires_at_ms": expires_at_ms,
                    }),
                ),
                PrepareResult::NeedsUser {
                    reason,
                    candidate_count,
                } => credential_needs_user(request_id, reason, Some(candidate_count)),
            };
        }

        let (credential_token, username_ref, password_ref, otp_ref, next) = match params {
            BrowserCredentialsParams::Fill {
                credential_token,
                username_ref,
                password_ref,
                otp_ref,
                ..
            } => (credential_token, username_ref, password_ref, otp_ref, false),
            BrowserCredentialsParams::Next {
                credential_token,
                username_ref,
                password_ref,
                otp_ref,
                ..
            } => (credential_token, username_ref, password_ref, otp_ref, true),
            BrowserCredentialsParams::Prepare { .. }
            | BrowserCredentialsParams::FillEmail { .. }
            | BrowserCredentialsParams::Capture { .. }
            | BrowserCredentialsParams::CaptureSession { .. } => unreachable!(),
        };
        let selection = match self.credentials.select(
            credential_token,
            task_id,
            tab_id,
            &host,
            next,
            otp_ref.is_some(),
        ) {
            Ok(selection) => selection,
            Err(error) => {
                return RpcResponse::failure(
                    request_id,
                    Outcome::NotStarted,
                    credential_broker_error(error),
                );
            }
        };
        let SelectResult::Ready {
            mut material,
            attempt_number,
            remaining_attempts,
        } = selection
        else {
            let SelectResult::NeedsUser { reason } = selection else {
                unreachable!()
            };
            return credential_needs_user(request_id, reason, None);
        };
        if (username_ref.is_some() && material.username.is_none())
            || (password_ref.is_some() && material.password.is_none())
            || (otp_ref.is_some() && material.otp.is_none())
        {
            return credential_needs_user(request_id, NeedsUserReason::UnsupportedCredential, None);
        }
        let mut fields = Vec::new();
        if let (Some(r#ref), Some(value)) = (username_ref, material.username.take()) {
            fields.push(json!({"kind": "username", "ref": r#ref, "value": value}));
        }
        if let (Some(r#ref), Some(value)) = (password_ref, material.password.take()) {
            fields.push(json!({"kind": "password", "ref": r#ref, "value": value}));
        }
        if let (Some(r#ref), Some(value)) = (otp_ref, material.otp.take()) {
            fields.push(json!({"kind": "otp", "ref": r#ref, "value": value}));
        }
        let native_params = json!({
            "tab_id": tab_id,
            "expected_page_revision": expected_page_revision,
            "fields": fields,
        });
        let origin_policy = self.guardrails.native_origin_policy(tab_id);
        let native = match self.native.dispatch(
            connection_id,
            task_id,
            "browser_credentials_fill",
            native_params,
            origin_policy,
            Duration::from_secs(30),
        ) {
            Ok(native) => native,
            Err(error) => return native_failure(request_id, error),
        };
        match (native.outcome, native.result, native.error) {
            (Outcome::Completed, Some(result), None) => {
                let page_revision = result
                    .get("page_revision")
                    .and_then(Value::as_u64)
                    .unwrap_or(expected_page_revision);
                let field_was_filled = password_ref.is_some();
                RpcResponse::success(
                    request_id,
                    Outcome::Completed,
                    json!({
                        "status": "filled",
                        "attempt_number": attempt_number,
                        "remaining_attempts": remaining_attempts,
                        "filled_username": username_ref.is_some(),
                        "filled_password": field_was_filled,
                        "filled_otp": otp_ref.is_some(),
                        "page_revision": page_revision,
                    }),
                )
            }
            (outcome, None, Some(error)) => {
                RpcResponse::failure(request_id, outcome, self.guardrails.redact_error(error))
            }
            _ => RpcResponse::failure(
                request_id,
                Outcome::Unknown,
                RpcError::new(
                    "invalid_native_response",
                    "Credential filling did not return exactly one result branch",
                ),
            ),
        }
    }

    fn dispatch_email_code(
        &self,
        connection_id: Uuid,
        task_id: Uuid,
        request_id: &str,
        params: &BrowserCredentialsParams,
    ) -> RpcResponse {
        let BrowserCredentialsParams::FillEmail {
            tab_id,
            expected_page_revision,
            message_id,
            recipient,
            purpose,
            otp_refs,
        } = params
        else {
            unreachable!()
        };
        let url = match self.credential_url(*tab_id) {
            Ok(url) => url,
            Err(error) => {
                return RpcResponse::failure(request_id, Outcome::NotStarted, error);
            }
        };
        let origin = url.origin().ascii_serialization();
        // The broker checks the exact grant, mailbox, freshness, sender
        // authentication, and recipient. Errors carry fixed broker text only.
        let code = match self.email_codes.resolve(EmailCodeRequest {
            origin: &origin,
            path: url.path(),
            recipient,
            purpose,
            message_id,
        }) {
            Ok(code) => code,
            Err(error) => {
                return RpcResponse::failure(
                    request_id,
                    Outcome::NotStarted,
                    RpcError::new(error.code(), error.to_string()).with_recovery(error.recovery()),
                );
            }
        };
        if !(4..=12).contains(&code.len()) || !code.bytes().all(|byte| byte.is_ascii_alphanumeric())
        {
            return RpcResponse::failure(
                request_id,
                Outcome::NotStarted,
                RpcError::new(
                    "email_code_material_invalid",
                    "Email verification requires a 4 to 12 character ASCII alphanumeric code",
                ),
            );
        }
        if otp_refs.len() != 1 && otp_refs.len() != code.len() {
            return RpcResponse::failure(
                request_id,
                Outcome::NotStarted,
                RpcError::new(
                    "email_code_field_count_mismatch",
                    "Use one complete-code input or one verification input per code character",
                )
                .with_recovery("Refresh the verification controls and provide their ordered refs."),
            );
        }
        let fields = if otp_refs.len() == 1 {
            vec![json!({"kind": "otp", "ref": otp_refs[0], "value": code})]
        } else {
            otp_refs
                .iter()
                .zip(code.chars())
                .map(|(field_ref, character)| {
                    json!({"kind": "otp", "ref": field_ref, "value": character.to_string()})
                })
                .collect()
        };
        let native_params = json!({
            "tab_id": tab_id,
            "expected_page_revision": expected_page_revision,
            "expected_origin": origin,
            "expected_path": url.path(),
            "recipient": recipient,
            "purpose": purpose,
            "fields": fields,
        });
        match self.native.dispatch(
            connection_id,
            task_id,
            "browser_email_code_fill",
            native_params,
            self.guardrails.native_origin_policy(*tab_id),
            EMAIL_CODE_NATIVE_TIMEOUT,
        ) {
            Ok(native) => email_code_fill_response(
                request_id,
                native,
                otp_refs.len(),
                *expected_page_revision,
            ),
            Err(error) => RpcResponse::failure(
                request_id,
                Outcome::Unknown,
                email_code_input_error(native_error_code(&error)),
            ),
        }
    }

    /// Reads one displayed secret over the private extension channel and hands
    /// it to the configured sink. Only the name, origin, length, and a digest
    /// prefix leave this function.
    fn dispatch_secret_capture(
        &self,
        connection_id: Uuid,
        task_id: Uuid,
        request_id: &str,
        params: &BrowserCredentialsParams,
    ) -> RpcResponse {
        let BrowserCredentialsParams::Capture {
            tab_id,
            expected_page_revision,
            source_ref,
            secret_name,
            overwrite,
        } = params
        else {
            unreachable!()
        };
        let origin = match self.credential_url(*tab_id) {
            Ok(url) => url.origin().ascii_serialization(),
            Err(error) => return RpcResponse::failure(request_id, Outcome::NotStarted, error),
        };
        let native = match self.native.dispatch(
            connection_id,
            task_id,
            "browser_secret_read",
            json!({
                "tab_id": tab_id,
                "expected_page_revision": expected_page_revision,
                "expected_origin": origin,
                "ref": source_ref,
            }),
            self.guardrails.native_origin_policy(*tab_id),
            SECRET_CAPTURE_NATIVE_TIMEOUT,
        ) {
            Ok(native) => native,
            Err(error) => {
                return RpcResponse::failure(
                    request_id,
                    Outcome::NotStarted,
                    secret_read_error(native_error_code(&error)),
                );
            }
        };
        // Reading never changes the page, so every read failure is not_started.
        let (value, page_revision) = match (native.outcome, native.result, native.error) {
            (Outcome::Completed, Some(result), None) => match (
                result.get("value").and_then(Value::as_str),
                result.get("page_revision").and_then(Value::as_u64),
            ) {
                (Some(value), Some(page_revision)) => (value.to_owned(), page_revision),
                _ => {
                    return RpcResponse::failure(
                        request_id,
                        Outcome::NotStarted,
                        secret_read_error("secret_capture_read_failed"),
                    );
                }
            },
            (_, _, Some(error)) => {
                return RpcResponse::failure(
                    request_id,
                    Outcome::NotStarted,
                    secret_read_error(&error.code),
                );
            }
            _ => {
                return RpcResponse::failure(
                    request_id,
                    Outcome::NotStarted,
                    secret_read_error("secret_capture_read_failed"),
                );
            }
        };
        if !secret_capture::is_capturable(&value) {
            return RpcResponse::failure(
                request_id,
                Outcome::NotStarted,
                RpcError::new(
                    "secret_capture_value_invalid",
                    format!(
                        "The element must show one token of {} to {} printable ASCII characters without spaces",
                        secret_capture::MIN_SECRET_CHARS,
                        secret_capture::MAX_SECRET_CHARS
                    ),
                )
                .with_recovery(
                    "Pass the ref of the element that shows only the secret, such as its code block or read-only input.",
                ),
            );
        }
        if let Err(error) = secret_capture::store(
            self.guardrails.secret_capture_policy(),
            secret_name,
            &value,
            *overwrite,
        ) {
            return RpcResponse::failure(
                request_id,
                error.outcome(),
                RpcError::new(error.code(), error.message()).with_recovery(error.recovery()),
            );
        }
        RpcResponse::success(
            request_id,
            Outcome::Completed,
            json!({
                "status": "stored",
                "secret_name": secret_name,
                "origin": origin,
                "characters": value.len(),
                "sha256_prefix": secret_capture::fingerprint(&value),
                "overwrite": overwrite,
                "page_revision": page_revision,
            }),
        )
    }

    /// Copies the `Authorization` header one owned tab sends after a reload to
    /// the configured sink. The origin comes from the verified tab inventory and
    /// must match the policy list; only the name, origin, header name, length,
    /// and a digest prefix leave this function.
    fn dispatch_session_capture(
        &self,
        connection_id: Uuid,
        task_id: Uuid,
        request_id: &str,
        params: &BrowserCredentialsParams,
    ) -> RpcResponse {
        let BrowserCredentialsParams::CaptureSession {
            tab_id,
            expected_page_revision,
            secret_name,
            overwrite,
        } = params
        else {
            unreachable!()
        };
        let policy = self.guardrails.session_capture_policy();
        let allowed_origins: Vec<String> = policy
            .origins
            .iter()
            .filter_map(|entry| Url::parse(entry.trim()).ok())
            .map(|url| url.origin().ascii_serialization())
            .collect();
        if allowed_origins.is_empty() {
            return RpcResponse::failure(
                request_id,
                Outcome::NotStarted,
                RpcError::new(
                    "session_capture_origin_denied",
                    "No origin is listed for session credential capture",
                )
                .with_recovery(
                    "Add the exact API origins to session_capture.origins in AgentTab's managed local policy.",
                ),
            );
        }
        let native = match self.native.dispatch(
            connection_id,
            task_id,
            "browser_session_secret_read",
            json!({
                "tab_id": tab_id,
                "expected_page_revision": expected_page_revision,
                "allowed_origins": allowed_origins,
                "timeout_ms": policy.timeout_ms,
            }),
            self.guardrails.native_origin_policy(*tab_id),
            SECRET_CAPTURE_NATIVE_TIMEOUT,
        ) {
            Ok(native) => native,
            Err(error) => {
                return RpcResponse::failure(
                    request_id,
                    Outcome::NotStarted,
                    secret_read_error(native_error_code(&error)),
                );
            }
        };
        // Reloading restarts the document, so any failure after the reload began
        // is reported as unknown rather than as an untouched page.
        let (value, page_revision, header, origin) = match (
            native.outcome,
            native.result,
            native.error,
        ) {
            (Outcome::Completed, Some(result), None) => {
                let value = result.get("value").and_then(Value::as_str);
                let page_revision = result.get("page_revision").and_then(Value::as_u64);
                let header = result
                    .get("header")
                    .and_then(Value::as_str)
                    .unwrap_or("authorization");
                let origin = result.get("origin").and_then(Value::as_str);
                match (value, page_revision, origin) {
                    (Some(value), Some(page_revision), Some(origin)) if policy.allows(origin) => (
                        value.to_owned(),
                        page_revision,
                        header.to_owned(),
                        origin.to_owned(),
                    ),
                    (Some(_), Some(_), Some(_)) => {
                        return RpcResponse::failure(
                            request_id,
                            Outcome::Unknown,
                            RpcError::new(
                                "session_capture_origin_denied",
                                "The captured request went to an origin that is not listed",
                            )
                            .with_recovery(
                                "Add the exact origin to session_capture.origins in AgentTab's managed local policy.",
                            ),
                        );
                    }
                    _ => {
                        return RpcResponse::failure(
                            request_id,
                            Outcome::Unknown,
                            secret_read_error("session_capture_read_failed"),
                        );
                    }
                }
            }
            (_, _, Some(error)) => {
                return RpcResponse::failure(
                    request_id,
                    Outcome::Unknown,
                    secret_read_error(&error.code),
                );
            }
            _ => {
                return RpcResponse::failure(
                    request_id,
                    Outcome::Unknown,
                    secret_read_error("session_capture_read_failed"),
                );
            }
        };
        if !secret_capture::is_capturable_header(&value) {
            return RpcResponse::failure(
                request_id,
                Outcome::Unknown,
                RpcError::new(
                    "session_capture_value_invalid",
                    format!(
                        "The captured header must be {} to {} printable ASCII characters without control characters",
                        secret_capture::MIN_SECRET_CHARS,
                        secret_capture::MAX_SECRET_CHARS
                    ),
                )
                .with_recovery(
                    "Confirm the tab still holds an authenticated session and retry while the app is signed in.",
                ),
            );
        }
        if let Err(error) = secret_capture::store(
            self.guardrails.secret_capture_policy(),
            secret_name,
            &value,
            *overwrite,
        ) {
            return RpcResponse::failure(
                request_id,
                error.outcome(),
                RpcError::new(error.code(), error.message()).with_recovery(error.recovery()),
            );
        }
        RpcResponse::success(
            request_id,
            Outcome::Completed,
            json!({
                "status": "stored",
                "secret_name": secret_name,
                "origin": origin,
                "header": header,
                "characters": value.len(),
                "sha256_prefix": secret_capture::fingerprint(&value),
                "overwrite": overwrite,
                "page_revision": page_revision,
            }),
        )
    }

    fn credential_host(&self, tab_id: u64) -> Result<String, RpcError> {
        let url = self.credential_url(tab_id)?;
        Ok(url
            .host_str()
            .expect("credential_url verifies the hostname")
            .trim_end_matches('.')
            .to_ascii_lowercase())
    }

    fn credential_url(&self, tab_id: u64) -> Result<Url, RpcError> {
        let tab_url = self.tab_urls.read().get(&tab_id).cloned().ok_or_else(|| {
            RpcError::new(
                "tab_origin_unverified",
                "AgentTab has no verified current origin for this tab",
            )
        })?;
        let url = Url::parse(&tab_url).map_err(|_| {
            RpcError::new(
                "credential_origin_unsupported",
                "Credentials can only be filled on a verified HTTP or HTTPS origin",
            )
        })?;
        let host = url.host_str().ok_or_else(|| {
            RpcError::new(
                "credential_origin_unsupported",
                "Credentials can only be filled on a URL with a hostname",
            )
        })?;
        let secure = url.scheme() == "https"
            || (url.scheme() == "http" && matches!(host, "localhost" | "127.0.0.1" | "::1"));
        if !secure {
            return Err(RpcError::new(
                "credential_origin_insecure",
                "AgentTab will not fill credentials on an insecure remote origin",
            )
            .with_recovery("Use HTTPS or sign in manually after verifying the site."));
        }
        Ok(url)
    }

    fn attach_task_binding(
        &self,
        connection: &ConnectionContext,
        mut response: RpcResponse,
    ) -> RpcResponse {
        if response.task.is_none() {
            let new_lease = connection.reserve_new_capability().ok().flatten();
            let task_id = new_lease
                .as_ref()
                .map(|lease| lease.task_id)
                .or_else(|| connection.task_id().ok().flatten());
            if let Some(task_id) = task_id {
                response.task = Some(TaskBinding {
                    task_id,
                    resume_capability: new_lease.map(|lease| lease.resume_capability),
                });
            }
        }
        enforce_response_limit(response)
    }
}

fn credential_needs_user(
    request_id: &str,
    reason: NeedsUserReason,
    candidate_count: Option<usize>,
) -> RpcResponse {
    let mut result = json!({
        "status": reason.status(),
        "recovery": reason.recovery(),
    });
    if let Some(candidate_count) = candidate_count {
        result
            .as_object_mut()
            .expect("credential response is an object")
            .insert("candidate_count".into(), json!(candidate_count));
    }
    RpcResponse::success(request_id, Outcome::NeedsUser, result)
}

fn credential_broker_error(error: BrokerError) -> RpcError {
    let (code, recovery) = match error {
        BrokerError::InvalidToken => (
            "credential_token_invalid",
            "Prepare credentials again to obtain a fresh bound token.",
        ),
        BrokerError::BindingMismatch => (
            "credential_binding_mismatch",
            "Prepare credentials again on the current task, tab, and origin.",
        ),
        BrokerError::NextBeforeFill => (
            "credential_next_before_fill",
            "Fill the current candidate before requesting the next one.",
        ),
    };
    RpcError::new(code, error.to_string()).with_recovery(recovery)
}

fn requested_tab(params: &MethodParams) -> Option<(u64, Option<u64>)> {
    match params {
        MethodParams::Snapshot(
            BrowserSnapshotParams::Accessibility { tab_id, .. }
            | BrowserSnapshotParams::Text { tab_id, .. }
            | BrowserSnapshotParams::Html { tab_id, .. }
            | BrowserSnapshotParams::Screenshot { tab_id, .. },
        )
        | MethodParams::Wait(BrowserWaitParams { tab_id, .. }) => Some((*tab_id, None)),
        MethodParams::Act(params) => Some((params.tab_id, Some(params.expected_page_revision))),
        MethodParams::Handoff(BrowserHandoffParams::Request {
            tab_id,
            expected_page_revision,
            ..
        }) => Some((*tab_id, Some(*expected_page_revision))),
        MethodParams::Credentials(
            BrowserCredentialsParams::Prepare {
                tab_id,
                expected_page_revision,
            }
            | BrowserCredentialsParams::FillEmail {
                tab_id,
                expected_page_revision,
                ..
            }
            | BrowserCredentialsParams::CaptureSession {
                tab_id,
                expected_page_revision,
                ..
            }
            | BrowserCredentialsParams::Fill {
                tab_id,
                expected_page_revision,
                ..
            }
            | BrowserCredentialsParams::Next {
                tab_id,
                expected_page_revision,
                ..
            }
            | BrowserCredentialsParams::Capture {
                tab_id,
                expected_page_revision,
                ..
            },
        ) => Some((*tab_id, Some(*expected_page_revision))),
        MethodParams::Handoff(
            BrowserHandoffParams::Status { .. }
            | BrowserHandoffParams::Resolve { .. }
            | BrowserHandoffParams::Dismiss { .. },
        )
        | MethodParams::Open(_)
        | MethodParams::Tabs(_)
        | MethodParams::Commit(_)
        | MethodParams::Status(_)
        | MethodParams::Finish(_)
        | MethodParams::Close(_)
        | MethodParams::Developer(_)
        | MethodParams::Profile(_) => None,
    }
}
fn is_tab_only_request(params: &MethodParams) -> bool {
    match params {
        MethodParams::Act(params) => params.actions.iter().all(|action| {
            matches!(
                action,
                BrowserAction::Navigate { .. }
                    | BrowserAction::GoBack { .. }
                    | BrowserAction::GoForward { .. }
                    | BrowserAction::Reload { .. }
                    | BrowserAction::Close
            )
        }),
        MethodParams::Wait(params) => matches!(
            &params.condition,
            WaitCondition::Load | WaitCondition::Url { .. } | WaitCondition::Download { .. }
        ),
        MethodParams::Handoff(BrowserHandoffParams::Request { .. }) => true,
        _ => false,
    }
}
fn staged_commit_requires_verified_current_tab(effect: &str) -> bool {
    effect != CLOSE_TAB_STAGED_EFFECT
}

fn staged_matches_act(params: &MethodParams, staged: &NativeStagedCommit) -> bool {
    matches!(
        params,
        MethodParams::Act(action)
            if action.tab_id == staged.tab_id
                && action.expected_page_revision == staged.page_revision
    )
}

fn staged_matches_profile_remove(params: &MethodParams, staged: &NativeStagedCommit) -> bool {
    staged.is_profile_scoped()
        && matches!(
            params,
            MethodParams::Profile(BrowserProfileParams::BookmarksRemove { .. })
        )
}

fn dispatch_timeout(params: &MethodParams) -> Duration {
    match params {
        MethodParams::Wait(BrowserWaitParams { timeout_ms, .. }) => {
            Duration::from_millis(timeout_ms.saturating_add(5_000))
        }
        MethodParams::Handoff(BrowserHandoffParams::Request { timeout_ms, .. }) => {
            // A request can wait for the tab's in-flight work before posting its notice.
            Duration::from_millis(timeout_ms.unwrap_or(300_000).saturating_add(5_000))
        }
        _ => Duration::from_secs(30),
    }
}

fn request_hash(method: RpcMethod, params: &Value, reattach_scope: Option<&str>) -> String {
    let value = json!({"method": method, "params": canonicalize(params)});
    let mut hash = Sha256::new();
    if let Some(scope) = reattach_scope {
        // The scope is fixed-width and the persisted digest is never itself a scope.
        hash.update(scope.as_bytes());
    }
    hash.update(serde_json::to_vec(&value).expect("request hash serializes"));
    format!("{:x}", hash.finalize())
}

fn staged_token_from_cached_response(response: &Value) -> Option<&str> {
    if response.get("outcome").and_then(Value::as_str) != Some("commit_required") {
        return None;
    }
    response
        .get("result")
        .and_then(|result| result.get("staged_token"))
        .and_then(Value::as_str)
}

fn staged_commit_unavailable_response(request_id: &str) -> RpcResponse {
    RpcResponse::failure(
        request_id,
        Outcome::NotStarted,
        journal_rpc_error(JournalError::InvalidStagedToken),
    )
}

fn staged_commit_terminal_response(request_id: &str, upload_paths: Vec<PathBuf>) -> RpcResponse {
    match Guardrails::cleanup_staged_uploads(&upload_paths) {
        Ok(()) => staged_commit_unavailable_response(request_id),
        Err(error) => RpcResponse::failure(request_id, Outcome::Unknown, error),
    }
}
fn existing_mutation_response(request_id: &str, decision: BeginDecision) -> RpcResponse {
    match decision {
        BeginDecision::Cached(cached) => match serde_json::from_value(cached) {
            Ok(response) => {
                let mut response: RpcResponse = response;
                response.request_id = request_id.to_owned();
                enforce_response_limit(response)
            }
            Err(error) => RpcResponse::failure(
                request_id,
                Outcome::NotStarted,
                RpcError::new("journal_corrupt", error.to_string()),
            ),
        },
        BeginDecision::Unknown => RpcResponse::failure(
            request_id,
            Outcome::Unknown,
            RpcError::new(
                "idempotency_outcome_unknown",
                "A previous attempt started but no durable terminal response exists",
            )
            .with_recovery(
                "Inspect the task state before deciding whether to use a new UUIDv7 key.",
            ),
        ),
        BeginDecision::Dispatch => RpcResponse::failure(
            request_id,
            Outcome::Unknown,
            RpcError::new(
                "journal_corrupt",
                "Mutation lookup returned a new-dispatch decision",
            ),
        ),
    }
}

fn native_event_result(response: RpcResponse) -> NativeEventResult {
    match (response.result, response.error) {
        (Some(result), None) => NativeEventResult::completed(result),
        (None, Some(error)) => NativeEventResult::failure(response.outcome, error),
        _ => NativeEventResult::failure(
            Outcome::Unknown,
            RpcError::new(
                "invalid_native_response",
                "Host popup approval did not produce exactly one response branch",
            ),
        ),
    }
}

fn native_error_code(error: &NativeError) -> &str {
    match error {
        NativeError::Disconnected => "extension_disconnected",
        NativeError::Timeout => "extension_timeout",
        NativeError::Protocol(_) => "native_protocol_error",
        NativeError::Transport(_) => "native_transport_error",
        NativeError::Extension(refusal) => &refusal.code,
    }
}

fn email_code_fill_response(
    request_id: &str,
    native: NativeResponse,
    filled_fields: usize,
    expected_page_revision: u64,
) -> RpcResponse {
    match (native.outcome, native.result, native.error) {
        (Outcome::Completed, Some(result), None)
            if result.get("filled_fields").and_then(Value::as_u64)
                == Some(filled_fields as u64) =>
        {
            RpcResponse::success(
                request_id,
                Outcome::Completed,
                json!({
                    "status": "filled",
                    "filled_email_code": true,
                    "filled_fields": filled_fields,
                    "page_revision": result
                        .get("page_revision")
                        .and_then(Value::as_u64)
                        .unwrap_or(expected_page_revision),
                }),
            )
        }
        (outcome, None, Some(error)) => {
            RpcResponse::failure(request_id, outcome, email_code_input_error(&error.code))
        }
        _ => RpcResponse::failure(
            request_id,
            Outcome::Unknown,
            email_code_input_error("email_code_fill_failed"),
        ),
    }
}

/// Read failures keep only an allowlisted code and fixed text.
fn secret_read_error(code: &str) -> RpcError {
    let code = match code {
        "invalid_request"
        | "stale_revision"
        | "stale_ref"
        | "secret_capture_page_mismatch"
        | "session_capture_not_observed"
        | "secret_capture_source_invalid"
        | "secret_capture_source_forbidden"
        | "cross_origin_credentials_forbidden"
        | "browser_restricted_origin"
        | "frame_unavailable"
        | "frame_not_found"
        | "debugger_detached"
        | "extension_disconnected"
        | "extension_timeout"
        | "ownership_denied"
        | "ownership_revoked"
        | "permissions_required"
        | "paused"
        | "origin_denied"
        | "native_protocol_error"
        | "native_transport_error" => code,
        _ => "secret_capture_read_failed",
    };
    let recovery = match code {
        "secret_capture_source_invalid" => {
            "Pass the ref of the element that shows only the secret, such as its code block or read-only input."
        }
        "secret_capture_source_forbidden" => {
            "Account password fields cannot be captured; capture the displayed key instead."
        }
        "session_capture_not_observed" => {
            "Reload the signed-in tab, or trigger one authenticated request in the app, then retry."
        }
        "secret_capture_page_mismatch" => {
            "The tab left the capture origin; reopen the app tab on the allowed origin and retry."
        }
        _ => "Take a fresh snapshot of this tab and retry with the current revision and ref.",
    };
    RpcError::new(code, "AgentTab could not read the secret from the page").with_recovery(recovery)
}

// Only codes cross this boundary. Native messages, recovery text, and details may echo the code.
fn email_code_input_error(code: &str) -> RpcError {
    let code = match code {
        "invalid_request"
        | "stale_revision"
        | "stale_ref"
        | "email_code_page_mismatch"
        | "email_code_target_invalid"
        | "email_code_context_unverified"
        | "email_code_recipient_unverified"
        | "email_code_context_forbidden"
        | "email_code_fill_failed"
        | "challenge_active"
        | "cross_origin_credentials_forbidden"
        | "browser_restricted_origin"
        | "debugger_unavailable"
        | "frame_unavailable"
        | "frame_not_found"
        | "debugger_detached"
        | "extension_disconnected"
        | "ownership_denied"
        | "ownership_revoked"
        | "permissions_required"
        | "paused"
        | "origin_denied"
        | "origin_not_allowed"
        | "origin_unavailable"
        | "origin_policy_mismatch"
        | "scheme_denied"
        | "origin_policy_unverifiable"
        | "extension_timeout"
        | "native_protocol_error"
        | "native_transport_error" => code,
        _ => "email_code_fill_failed",
    };
    let recovery = match code {
        "email_code_context_forbidden" | "challenge_active" => {
            "Do not retry this fill. Start browser_handoff for this tab and let the human complete verification."
        }
        "email_code_context_unverified" => {
            "Confirm this exact page shows email verification for the intended recipient. Do not submit unconfirmed input."
        }
        "email_code_recipient_unverified" => {
            "Use a verification page that identifies the full recipient or one compatible masked recipient, or let the human complete this step."
        }
        "extension_disconnected" | "extension_timeout" | "native_transport_error" => {
            "Repair the AgentTab connection, then inspect this exact verification tab before retrying. Do not submit unconfirmed input."
        }
        "native_protocol_error" => {
            "Update AgentTab so the host and extension protocol versions match, then inspect the verification tab."
        }
        _ => {
            "Inspect this exact verification tab and refresh its refs before retrying. Do not submit unconfirmed input."
        }
    };
    let message = match code {
        "email_code_context_unverified" => "The page does not show an email code verification",
        "email_code_recipient_unverified" => {
            "The verification page does not identify the exact intended email recipient"
        }
        _ => "Email verification input did not return a confirmed complete result",
    };
    RpcError::new(code, message).with_recovery(recovery)
}

fn native_failure(request_id: &str, error: NativeError) -> RpcResponse {
    let (code, recovery) = match error {
        NativeError::Extension(refusal) => {
            return RpcResponse::failure(request_id, Outcome::Unknown, refusal);
        }
        NativeError::Disconnected => (
            "extension_disconnected",
            "Wait for Chrome to reconnect AgentTab, inspect task state, then retry safely.",
        ),

        NativeError::Timeout => (
            "extension_timeout",
            "Inspect task state before retrying a mutation with a new UUIDv7 key.",
        ),
        NativeError::Protocol(_) => (
            "native_protocol_error",
            "Update AgentTab so the host and extension protocol versions match.",
        ),
        NativeError::Transport(_) => (
            "native_transport_error",
            "Repair the AgentTab native host connection before retrying.",
        ),
    };
    RpcResponse::failure(
        request_id,
        Outcome::Unknown,
        RpcError::new(code, error.to_string()).with_recovery(recovery),
    )
}

/// Maps a failed native `finish_task` or `close_task` command. The journal still lists the
/// task as open, so the recovery is to finish or close it again once the extension answers.
fn native_cleanup_failure(request_id: &str, error: NativeError) -> RpcResponse {
    let (code, recovery) = match error {
        // The extension refused the cleanup itself; its code says why, so keep it.
        NativeError::Extension(mut refusal) => {
            refusal.recovery.get_or_insert_with(|| {
                "The task is still open. Resolve the extension's error, then finish or close the task again.".into()
            });
            return RpcResponse::failure(request_id, Outcome::Unknown, refusal);
        }
        NativeError::Disconnected => (
            "extension_disconnected",
            "The task is still open. Wait for Chrome to reconnect AgentTab, then finish or close the task again.",
        ),
        NativeError::Timeout => (
            "extension_timeout",
            "The task is still open. If the AgentTab extension stays unresponsive, reload it, then finish or close the task again.",
        ),
        NativeError::Protocol(_) => (
            "native_protocol_error",
            "The task is still open. Check the finish arguments, update AgentTab if the host and extension versions differ, then finish or close the task again.",
        ),
        NativeError::Transport(_) => (
            "native_transport_error",
            "The task is still open. Repair the AgentTab native host connection, then finish or close the task again.",
        ),
    };
    RpcResponse::failure(
        request_id,
        Outcome::Unknown,
        RpcError::new(code, error.to_string()).with_recovery(recovery),
    )
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum RequestLockScope {
    Global,
    Tab(u64),
}

pub(crate) fn request_lock_scope(method: RpcMethod, params: &Value) -> RequestLockScope {
    if matches!(
        method,
        RpcMethod::BrowserSnapshot
            | RpcMethod::BrowserAct
            | RpcMethod::BrowserWait
            | RpcMethod::BrowserHandoff
            | RpcMethod::BrowserCredentials
    ) {
        if let Some(tab_id) = params.get("tab_id").and_then(Value::as_u64) {
            return RequestLockScope::Tab(tab_id);
        }
    }
    RequestLockScope::Global
}

fn request_lock_key(task_id: Uuid, method: RpcMethod, params: &Value) -> String {
    match request_lock_scope(method, params) {
        RequestLockScope::Global => "global".into(),
        RequestLockScope::Tab(tab_id) => format!("{task_id}:tab:{tab_id}"),
    }
}

fn mutation_request_error(error: JournalError, reattach_scope: Option<&str>) -> RpcError {
    if reattach_scope.is_some() && matches!(error, JournalError::IdempotencyConflict) {
        return reattach_unavailable();
    }
    journal_rpc_error(error)
}

fn journal_rpc_error(error: JournalError) -> RpcError {
    let (code, recovery) = match error {
        JournalError::ExpiredKey => (
            "idempotency_key_expired",
            "Generate a new UUIDv7 key after inspecting the task state.",
        ),
        JournalError::FutureKey => (
            "idempotency_key_future",
            "Correct the system clock and generate a new UUIDv7 key.",
        ),
        JournalError::IdempotencyConflict => (
            "idempotency_key_conflict",
            "Use the original inputs or a new UUIDv7 key.",
        ),
        JournalError::TaskCapacity => (
            "task_request_capacity",
            "Close or split the task after completed records become eligible for retention cleanup.",
        ),
        JournalError::InvalidStagedToken => (
            "staged_token_invalid",
            "Inspect the page, then request and review a new staged operation with a new UUIDv7 idempotency key.",
        ),
        JournalError::StaleStagedCommit | JournalError::InvalidStagedBinding => (
            "staged_token_stale",
            "Page state or task ownership changed; request and review a new staged operation.",
        ),
        JournalError::TabNotOwned { .. } => (
            "tab_not_owned",
            "Open a task tab or explicitly adopt the active tab before using it.",
        ),
        JournalError::StalePageRevision { .. } => (
            "stale_page_revision",
            "Take a new snapshot and use its current page_revision.",
        ),
        _ => (
            "state_store_error",
            "Repair ~/.agenttab ownership or free disk space before retrying.",
        ),
    };
    RpcError::new(code, error.to_string()).with_recovery(recovery)
}

fn cancelled_response(request_id: impl Into<String>) -> RpcResponse {
    RpcResponse::failure(
        request_id,
        Outcome::NotStarted,
        RpcError::new(
            "connection_cancelled",
            "The Core RPC connection closed before this request was dispatched",
        )
        .with_recovery("Reconnect and retry with the same UUIDv7 idempotency key."),
    )
}

fn enforce_response_limit(response: RpcResponse) -> RpcResponse {
    if serde_json::to_vec(&response)
        .map(|encoded| {
            encoded.len() <= HOST_TO_CLIENT_MAX_BYTES.saturating_sub(RESPONSE_TASK_BINDING_RESERVE)
        })
        .unwrap_or(false)
    {
        response
    } else {
        RpcResponse::failure(
            response.request_id,
            Outcome::Unknown,
            RpcError::new(
                "response_too_large",
                format!(
                    "AgentTab response exceeds the {}-byte Core RPC limit",
                    HOST_TO_CLIENT_MAX_BYTES
                ),
            )
            .with_recovery("Request a narrower snapshot or lower max_bytes/max_nodes."),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::email_codes::tests::{
        broker_with, direct_message, grant, policy, provider_for, FakeProvider, DIRECT_RECIPIENT,
        MESSAGE_ID, ORIGIN, PATH,
    };
    use crate::native::NativeTaskFinish;
    use agenttab_protocol::{
        ConnectKind, FinishDisposition, NativeInventoryEvent, NativeOriginPolicy, NativeResponse,
        NativeResponseKind, NativeStagedCommit, NativeTab, ResumeCapabilityConfirm,
        ResumeCapabilityConfirmKind, RPC_PROTOCOL,
    };
    use parking_lot::Mutex;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Debug)]
    struct FakeNative {
        calls: AtomicUsize,
        staged: Mutex<bool>,
        staged_effect: Mutex<String>,
        sensitive_error: bool,
        close_task_error: bool,
        current_commit_origin: Mutex<Option<String>>,
        executed_commits: AtomicUsize,
        origin_policies: Mutex<Vec<Option<NativeOriginPolicy>>>,
        last_params: Mutex<Option<Value>>,
        last_finish_scope: Mutex<Option<String>>,
        last_act_params: Mutex<Option<Value>>,
        closed_tasks: Mutex<Vec<Uuid>>,
        cleanup_timeouts: AtomicUsize,
    }

    impl FakeNative {
        fn normal() -> Arc<Self> {
            Arc::new(Self {
                calls: AtomicUsize::new(0),
                staged: Mutex::new(false),
                staged_effect: Mutex::new("submit purchase".into()),
                sensitive_error: false,
                close_task_error: false,
                current_commit_origin: Mutex::new(None),
                executed_commits: AtomicUsize::new(0),
                origin_policies: Mutex::new(Vec::new()),
                last_params: Mutex::new(None),
                last_finish_scope: Mutex::new(None),
                last_act_params: Mutex::new(None),
                closed_tasks: Mutex::new(Vec::new()),
                cleanup_timeouts: AtomicUsize::new(0),
            })
        }

        fn failing() -> Arc<Self> {
            Arc::new(Self {
                calls: AtomicUsize::new(0),
                staged: Mutex::new(false),
                sensitive_error: true,
                staged_effect: Mutex::new("submit purchase".into()),
                close_task_error: false,
                current_commit_origin: Mutex::new(None),
                executed_commits: AtomicUsize::new(0),
                origin_policies: Mutex::new(Vec::new()),
                last_params: Mutex::new(None),
                last_finish_scope: Mutex::new(None),
                closed_tasks: Mutex::new(Vec::new()),
                cleanup_timeouts: AtomicUsize::new(0),
                last_act_params: Mutex::new(None),
            })
        }

        fn staging() -> Arc<Self> {
            Arc::new(Self {
                calls: AtomicUsize::new(0),
                staged: Mutex::new(true),
                sensitive_error: false,
                staged_effect: Mutex::new("submit purchase".into()),
                close_task_error: false,
                current_commit_origin: Mutex::new(None),
                executed_commits: AtomicUsize::new(0),
                origin_policies: Mutex::new(Vec::new()),
                last_params: Mutex::new(None),
                last_finish_scope: Mutex::new(None),
                last_act_params: Mutex::new(None),
                closed_tasks: Mutex::new(Vec::new()),
                cleanup_timeouts: AtomicUsize::new(0),
            })
        }

        fn cleanup_fails() -> Arc<Self> {
            Arc::new(Self {
                calls: AtomicUsize::new(0),
                staged: Mutex::new(false),
                sensitive_error: false,
                staged_effect: Mutex::new("submit purchase".into()),
                close_task_error: true,
                current_commit_origin: Mutex::new(None),
                executed_commits: AtomicUsize::new(0),
                origin_policies: Mutex::new(Vec::new()),
                last_params: Mutex::new(None),
                last_finish_scope: Mutex::new(None),
                last_act_params: Mutex::new(None),
                closed_tasks: Mutex::new(Vec::new()),
                cleanup_timeouts: AtomicUsize::new(0),
            })
        }

        /// Consumes one queued cleanup timeout, standing in for an extension that never answers.
        fn cleanup_times_out(&self) -> bool {
            self.cleanup_timeouts
                .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |remaining| {
                    remaining.checked_sub(1)
                })
                .is_ok()
        }
    }
    impl NativeTransport for FakeNative {
        fn supports_kept_tab_reattach(&self) -> bool {
            true
        }

        fn dispatch(
            &self,
            _connection_id: Uuid,
            task_id: Uuid,
            method: &str,
            params: Value,
            origin_policy: Option<NativeOriginPolicy>,
            _timeout: Duration,
        ) -> Result<agenttab_protocol::NativeResponse, NativeError> {
            *self.last_params.lock() = Some(params.clone());
            if method == "browser_act" {
                *self.last_act_params.lock() = Some(params.clone());
            }
            self.origin_policies.lock().push(origin_policy.clone());
            self.calls.fetch_add(1, Ordering::Relaxed);
            if self.sensitive_error {
                let mut error = RpcError::new(
                    "native_failure",
                    "SSN 123-45-6789 and Bearer abcdefghijklmnop",
                )
                .with_recovery("Retry with Bearer abcdefghijklmnop");
                error.details = json!({"password": "private"}).as_object().cloned();
                return Ok(NativeResponse {
                    protocol: agenttab_protocol::NATIVE_PROTOCOL.into(),
                    version: PROTOCOL_VERSION,
                    kind: NativeResponseKind::Response,
                    request_id: Uuid::new_v4(),
                    outcome: Outcome::Unknown,
                    result: None,
                    error: Some(error),
                    staged: None,
                });
            }
            if method == "browser_act" && *self.staged.lock() {
                return Ok(NativeResponse {
                    protocol: agenttab_protocol::NATIVE_PROTOCOL.into(),
                    version: PROTOCOL_VERSION,
                    kind: NativeResponseKind::Response,
                    request_id: Uuid::new_v4(),
                    outcome: Outcome::CommitRequired,
                    result: Some(json!({"prepared": true})),
                    error: None,
                    staged: Some(NativeStagedCommit {
                        native_token: "native-token-123456".into(),
                        task_id,
                        tab_id: 3,
                        page_revision: 7,
                        effect: self.staged_effect.lock().clone(),
                        fingerprint: "f".repeat(64),
                        expires_at_ms: current_time_ms() + 60_000,
                    }),
                });
            }
            if method == "browser_commit" {
                // This fixture models the extension's just-in-time origin recheck.
                let is_denied_current_origin = self.current_commit_origin.lock().as_deref()
                    == Some("https://private.example.com/path")
                    && origin_policy.as_ref().is_some_and(|policy| {
                        policy.tab_id == 3
                            && policy
                                .denied_origins
                                .iter()
                                .any(|pattern| pattern == "*.example.com")
                    });
                if is_denied_current_origin {
                    return Ok(NativeResponse {
                        protocol: agenttab_protocol::NATIVE_PROTOCOL.into(),
                        version: PROTOCOL_VERSION,
                        kind: NativeResponseKind::Response,
                        request_id: Uuid::new_v4(),
                        outcome: Outcome::NotStarted,
                        result: None,
                        error: Some(RpcError::new(
                            "origin_denied",
                            "The current tab origin is denied by managed policy",
                        )),
                        staged: None,
                    });
                }
                self.executed_commits.fetch_add(1, Ordering::Relaxed);
            }
            Ok(NativeResponse {
                protocol: agenttab_protocol::NATIVE_PROTOCOL.into(),
                version: PROTOCOL_VERSION,
                kind: NativeResponseKind::Response,
                request_id: Uuid::new_v4(),
                outcome: Outcome::Completed,
                result: Some(json!({"ok": true, "body": "SSN 123-45-6789"})),
                error: None,
                staged: None,
            })
        }
        fn close_task(&self, task_id: Uuid, _timeout: Duration) -> Result<(), NativeError> {
            if self.cleanup_times_out() {
                return Err(NativeError::Timeout);
            }
            self.closed_tasks.lock().push(task_id);
            if self.close_task_error {
                return Err(NativeError::Disconnected);
            }
            Ok(())
        }
        fn finish_task(
            &self,
            task_id: Uuid,
            _disposition: FinishDisposition,
            keep_tab_ids: &[u64],
            reattach_scope: Option<&str>,
            _timeout: Duration,
        ) -> Result<NativeTaskFinish, NativeError> {
            if self.cleanup_times_out() {
                return Err(NativeError::Timeout);
            }
            *self.last_finish_scope.lock() = reattach_scope.map(str::to_owned);
            self.closed_tasks.lock().push(task_id);
            Ok(NativeTaskFinish {
                task_id,
                finished: true,
                closed_tab_ids: vec![31, 32],
                retained_tab_ids: keep_tab_ids.to_vec(),
                deferred: None,
            })
        }
    }

    #[derive(Debug)]
    struct OversizedNative;

    impl NativeTransport for OversizedNative {
        fn dispatch(
            &self,
            _connection_id: Uuid,
            _task_id: Uuid,
            _method: &str,
            _params: Value,
            _origin_policy: Option<NativeOriginPolicy>,
            _timeout: Duration,
        ) -> Result<NativeResponse, NativeError> {
            Ok(NativeResponse {
                protocol: agenttab_protocol::NATIVE_PROTOCOL.into(),
                version: PROTOCOL_VERSION,
                kind: NativeResponseKind::Response,
                request_id: Uuid::new_v4(),
                outcome: Outcome::Completed,
                result: Some(json!({"body": "x".repeat(HOST_TO_CLIENT_MAX_BYTES)})),
                error: None,
                staged: None,
            })
        }
    }

    /// Replays one scripted native response for every dispatch and counts calls.
    #[derive(Debug)]
    struct ScriptedNative {
        calls: AtomicUsize,
        last_params: Mutex<Option<Value>>,
        outcome: Outcome,
        result: Option<Value>,
        error: Option<RpcError>,
    }

    impl NativeTransport for ScriptedNative {
        fn dispatch(
            &self,
            _connection_id: Uuid,
            _task_id: Uuid,
            _method: &str,
            params: Value,
            _origin_policy: Option<NativeOriginPolicy>,
            _timeout: Duration,
        ) -> Result<NativeResponse, NativeError> {
            self.calls.fetch_add(1, Ordering::Relaxed);
            *self.last_params.lock() = Some(params);
            Ok(NativeResponse {
                protocol: agenttab_protocol::NATIVE_PROTOCOL.into(),
                version: PROTOCOL_VERSION,
                kind: NativeResponseKind::Response,
                request_id: Uuid::new_v4(),
                outcome: self.outcome,
                result: self.result.clone(),
                error: self.error.clone(),
                staged: None,
            })
        }
    }

    fn connected_runtime(
        native: Arc<dyn NativeTransport>,
    ) -> (tempfile::TempDir, Arc<Runtime>, Arc<ConnectionContext>) {
        let temp = tempfile::tempdir().unwrap();
        let paths = AgentTabPaths::from_root(temp.path().join("agenttab"));
        let lifecycle = Arc::new(Lifecycle::default());
        lifecycle.begin_reconciliation();
        lifecycle.complete_reconciliation(false);
        let runtime = Runtime::open(&paths, lifecycle, native).unwrap();
        let (connection, _) = runtime
            .connect(ConnectionInit {
                protocol: RPC_PROTOCOL.into(),
                version: PROTOCOL_VERSION,
                kind: ConnectKind::Connect,
                conversation_id: None,
                resume_capability: None,
            })
            .unwrap();
        (temp, runtime, connection)
    }

    fn connected_runtime_with_policy(
        native: Arc<dyn NativeTransport>,
        policy: &str,
    ) -> (tempfile::TempDir, Arc<Runtime>, Arc<ConnectionContext>) {
        let temp = tempfile::tempdir().unwrap();
        let paths = AgentTabPaths::from_root(temp.path().join("agenttab"));
        paths.prepare().unwrap();
        std::fs::write(&paths.policy_file, policy).unwrap();
        let lifecycle = Arc::new(Lifecycle::default());
        lifecycle.begin_reconciliation();
        lifecycle.complete_reconciliation(false);
        let runtime = Runtime::open(&paths, lifecycle, native).unwrap();
        let (connection, _) = runtime
            .connect(ConnectionInit {
                protocol: RPC_PROTOCOL.into(),
                version: PROTOCOL_VERSION,
                kind: ConnectKind::Connect,
                conversation_id: None,
                resume_capability: None,
            })
            .unwrap();
        (temp, runtime, connection)
    }

    fn connected_runtime_with_upload_root(
        native: Arc<dyn NativeTransport>,
    ) -> (
        tempfile::TempDir,
        Arc<Runtime>,
        Arc<ConnectionContext>,
        PathBuf,
    ) {
        let temp = tempfile::tempdir().unwrap();
        let upload_root = temp.path().join("allowed-uploads");
        std::fs::create_dir(&upload_root).unwrap();
        let paths = AgentTabPaths::from_root(temp.path().join("agenttab"));
        paths.prepare().unwrap();
        std::fs::write(
            &paths.policy_file,
            serde_json::to_vec(&json!({
                "dlp_allowed_roots": [upload_root],
            }))
            .unwrap(),
        )
        .unwrap();
        let lifecycle = Arc::new(Lifecycle::default());
        lifecycle.begin_reconciliation();
        lifecycle.complete_reconciliation(false);
        let runtime = Runtime::open(&paths, lifecycle, native).unwrap();
        let (connection, _) = runtime
            .connect(ConnectionInit {
                protocol: RPC_PROTOCOL.into(),
                version: PROTOCOL_VERSION,
                kind: ConnectKind::Connect,
                conversation_id: None,
                resume_capability: None,
            })
            .unwrap();
        (temp, runtime, connection, upload_root)
    }

    fn reattach_connection(
        runtime: &Runtime,
        capability: &str,
        resume_capability: Option<&str>,
    ) -> (Arc<ConnectionContext>, ConnectionAck) {
        let (connection, ack) = runtime
            .connect(ConnectionInit {
                protocol: RPC_PROTOCOL.into(),
                version: PROTOCOL_VERSION,
                kind: ConnectKind::Connect,
                conversation_id: None,
                resume_capability: resume_capability.map(str::to_owned),
            })
            .unwrap();
        assert!(connection.bind_reattach_capability(capability));
        (connection, ack)
    }

    fn reattach_request() -> Value {
        json!({
            "protocol": RPC_PROTOCOL,
            "version": PROTOCOL_VERSION,
            "request_id": "reattach",
            "idempotency_key": Uuid::now_v7(),
            "method": "browser_open",
            "params": {"mode": "reattach", "tab_id": 41},
        })
    }

    #[test]
    fn reattach_unavailable_with_no_capability_or_under_origin_policy() {
        let native = FakeNative::normal();
        let (_temp, runtime, legacy) = connected_runtime(native.clone());
        let rejected = runtime.handle(&legacy, reattach_request());
        assert_eq!(rejected["outcome"], "not_started");
        assert_eq!(rejected["error"]["code"], "reattach_unavailable");
        assert!(legacy.task_id().unwrap().is_none());

        let (_policy_temp, managed, _) = connected_runtime_with_policy(
            native.clone(),
            r#"{"allowed_origins":["https://allowed.test"]}"#,
        );
        let (capable, _) = reattach_connection(&managed, &"a".repeat(64), None);
        let denied = managed.handle(&capable, reattach_request());
        assert_eq!(denied["outcome"], "not_started");
        assert_eq!(denied["error"], rejected["error"]);
        assert!(capable.task_id().unwrap().is_none());
        assert_eq!(native.calls.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn reattach_unavailable_on_unadvertised_native_transport() {
        let native = Arc::new(ScriptedNative {
            calls: AtomicUsize::new(0),
            last_params: Mutex::new(None),
            outcome: Outcome::Completed,
            result: Some(json!({"tab_id": 41})),
            error: None,
        });
        let (_temp, runtime, _) = connected_runtime(native.clone());
        let (connection, _) = reattach_connection(&runtime, &"a".repeat(64), None);
        let denied = runtime.handle(&connection, reattach_request());
        assert_eq!(denied["outcome"], "not_started");
        assert_eq!(denied["error"]["code"], "reattach_unavailable");
        assert!(connection.task_id().unwrap().is_none());
        assert_eq!(native.calls.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn reattach_scope_only_reaches_native_open_and_finish() {
        let native = FakeNative::normal();
        let (temp, runtime, _) = connected_runtime(native.clone());
        let capability = "a".repeat(64);
        let (connection, _) = reattach_connection(&runtime, &capability, None);
        let scope = connection.reattach_scope().unwrap();
        let opened = runtime.handle(&connection, reattach_request());
        assert_eq!(opened["outcome"], "completed");
        assert_eq!(
            native.last_params.lock().as_ref().unwrap(),
            &json!({"mode": "reattach", "tab_id": 41, "reattach_scope": scope})
        );
        confirm_new_capability(
            &runtime,
            &connection,
            opened["task"]["resume_capability"].as_str().unwrap().into(),
        );

        let created = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "create",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_open",
                "params": {"mode": "create"},
            }),
        );
        assert_eq!(created["outcome"], "completed");
        assert!(native
            .last_params
            .lock()
            .as_ref()
            .unwrap()
            .get("reattach_scope")
            .is_none());

        let finished = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "finish",
                "method": "agenttab.finish",
                "params": {"disposition": "auto", "keep_tab_ids": [41]},
            }),
        );
        assert_eq!(finished["outcome"], "completed");
        assert_eq!(native.last_finish_scope.lock().as_deref(), Some(scope));
        let audit = std::fs::read_to_string(temp.path().join("agenttab/audit.jsonl")).unwrap();
        for output in [
            opened.to_string(),
            created.to_string(),
            finished.to_string(),
            audit,
        ] {
            assert!(!output.contains("reattach_scope"));
            assert!(!output.contains("reattach_capability"));
            assert!(!output.contains(scope));
            assert!(!output.contains(&capability));
        }
    }

    #[test]
    fn reattach_replay_is_bound_to_the_connection_scope() {
        let native = FakeNative::normal();
        let (_temp, runtime, _) = connected_runtime(native.clone());
        let (connection, _) = reattach_connection(&runtime, &"a".repeat(64), None);
        let request = reattach_request();
        let opened = runtime.handle(&connection, request.clone());
        assert_eq!(opened["outcome"], "completed");
        let resume_capability = opened["task"]["resume_capability"].as_str().unwrap();
        confirm_new_capability(&runtime, &connection, resume_capability.into());
        assert_eq!(
            runtime.handle(&connection, request.clone())["outcome"],
            "completed"
        );
        assert_eq!(native.calls.load(Ordering::Relaxed), 1);

        let (resumed, ack) =
            reattach_connection(&runtime, &"b".repeat(64), Some(resume_capability));
        assert!(ack.resumed);
        assert_eq!(resumed.task_id().unwrap(), connection.task_id().unwrap());
        confirm_new_capability(&runtime, &resumed, ack.resume_capability.unwrap());

        let denied = runtime.handle(&resumed, request);
        assert_eq!(denied["outcome"], "not_started");
        assert_eq!(denied["error"]["code"], "reattach_unavailable");
        assert!(denied.get("result").is_none());
        assert_eq!(native.calls.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn invalid_request_uses_a_schema_valid_fallback_id() {
        let (_temp, runtime, connection) = connected_runtime(FakeNative::normal());
        let response = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "x".repeat(129),
                "method": "unknown",
                "params": {}
            }),
        );
        assert_eq!(response["request_id"], "invalid-request");
        assert_eq!(response["error"]["code"], "invalid_request");
    }

    #[test]
    fn oversized_response_still_carries_the_initial_resume_capability() {
        let (_temp, runtime, connection) = connected_runtime(Arc::new(OversizedNative));
        let response = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "oversized-tabs",
                "method": "browser_tabs",
                "params": {}
            }),
        );

        assert_eq!(response["error"]["code"], "response_too_large");
        assert!(response["task"]["resume_capability"].is_string());
        assert!(connection.resume_confirmation_required());
    }

    #[test]
    fn disconnect_closes_a_task_whose_capability_was_not_confirmed() {
        let native = FakeNative::normal();
        let (_temp, runtime, connection) = connected_runtime(native.clone());
        let response = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "tabs",
                "method": "browser_tabs",
                "params": {}
            }),
        );
        let capability = response["task"]["resume_capability"]
            .as_str()
            .unwrap()
            .to_string();
        let task_id = response["task"]["task_id"]
            .as_str()
            .unwrap()
            .parse::<Uuid>()
            .unwrap();
        connection.finish_new_capability_delivery(true);
        assert!(connection.resume_confirmation_required());

        runtime.disconnect(&connection).unwrap();

        assert_eq!(*native.closed_tasks.lock(), vec![task_id]);
        assert!(runtime.journal.resume_task(&capability).unwrap().is_none());
    }

    #[test]
    fn disconnect_keeps_an_undelivered_task_open_when_extension_cleanup_disconnects() {
        let native = FakeNative::cleanup_fails();
        let (_temp, runtime, connection) = connected_runtime(native.clone());
        let response = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "tabs",
                "method": "browser_tabs",
                "params": {}
            }),
        );
        let capability = response["task"]["resume_capability"]
            .as_str()
            .unwrap()
            .to_string();

        let error = runtime.disconnect(&connection).unwrap_err();

        assert!(matches!(error, JournalError::NativeTaskCleanup(_)));
        assert_eq!(native.closed_tasks.lock().len(), 1);
        assert!(runtime.journal.resume_task(&capability).unwrap().is_some());
    }

    #[test]
    fn agenttab_close_closes_the_task_and_cancels_the_connection() {
        let native = FakeNative::normal();
        let (_temp, runtime, connection) = connected_runtime(native.clone());
        let opened = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "tabs",
                "method": "browser_tabs",
                "params": {}
            }),
        );
        let capability = opened["task"]["resume_capability"]
            .as_str()
            .unwrap()
            .to_string();
        let task_id = opened["task"]["task_id"]
            .as_str()
            .unwrap()
            .parse::<Uuid>()
            .unwrap();
        confirm_new_capability(&runtime, &connection, capability.clone());

        let closed = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "close",
                "method": "agenttab.close",
                "params": {}
            }),
        );

        assert_eq!(closed["outcome"], "completed");
        assert_eq!(closed["result"]["closed"], true);
        assert_eq!(*native.closed_tasks.lock(), vec![task_id]);
        assert!(connection.is_cancelled());
        assert!(runtime.journal.resume_task(&capability).unwrap().is_none());

        let rejected = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "tabs-after-close",
                "method": "browser_tabs",
                "params": {}
            }),
        );
        assert_eq!(rejected["outcome"], "not_started");
        assert_eq!(rejected["error"]["code"], "connection_cancelled");
    }

    #[test]
    fn agenttab_finish_finalizes_the_task_with_cleanup_receipts() {
        let native = FakeNative::normal();
        let (_temp, runtime, connection) = connected_runtime(native.clone());
        let opened = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "tabs",
                "method": "browser_tabs",
                "params": {}
            }),
        );
        let capability = opened["task"]["resume_capability"]
            .as_str()
            .unwrap()
            .to_string();
        let task_id = opened["task"]["task_id"]
            .as_str()
            .unwrap()
            .parse::<Uuid>()
            .unwrap();
        confirm_new_capability(&runtime, &connection, capability.clone());

        let finished = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "finish",
                "method": "agenttab.finish",
                "params": {
                    "disposition": "auto",
                    "keep_tab_ids": [41]
                }
            }),
        );

        assert_eq!(finished["outcome"], "completed");
        assert_eq!(finished["result"]["finished"], true);
        assert_eq!(finished["result"]["closed_tab_ids"], json!([31, 32]));
        assert_eq!(finished["result"]["retained_tab_ids"], json!([41]));
        assert_eq!(*native.closed_tasks.lock(), vec![task_id]);
        assert!(connection.is_cancelled());
        assert!(runtime.journal.resume_task(&capability).unwrap().is_none());
    }

    #[test]
    fn task_cleanup_timeout_reports_the_extension_and_keeps_the_task_open() {
        let native = FakeNative::normal();
        let (_temp, runtime, connection) = connected_runtime(native.clone());
        let opened = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "tabs",
                "method": "browser_tabs",
                "params": {}
            }),
        );
        let capability = opened["task"]["resume_capability"]
            .as_str()
            .unwrap()
            .to_string();
        let task_id = opened["task"]["task_id"]
            .as_str()
            .unwrap()
            .parse::<Uuid>()
            .unwrap();
        confirm_new_capability(&runtime, &connection, capability.clone());
        native.cleanup_timeouts.store(2, Ordering::SeqCst);

        for (request_id, method, params) in [
            ("close-timeout", "agenttab.close", json!({})),
            (
                "finish-timeout",
                "agenttab.finish",
                json!({ "disposition": "auto" }),
            ),
        ] {
            let failed = runtime.handle(
                &connection,
                json!({
                    "protocol": RPC_PROTOCOL,
                    "version": PROTOCOL_VERSION,
                    "request_id": request_id,
                    "method": method,
                    "params": params
                }),
            );

            assert_eq!(failed["outcome"], "unknown", "{method}");
            assert_eq!(failed["error"]["code"], "extension_timeout", "{method}");
            let recovery = failed["error"]["recovery"].as_str().unwrap();
            assert!(recovery.contains("reload it"), "{method}: {recovery}");
            assert!(!recovery.contains("disk space"), "{method}: {recovery}");
            assert!(!connection.is_cancelled(), "{method}");
        }
        let still_open = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "tabs-after-timeouts",
                "method": "browser_tabs",
                "params": {}
            }),
        );
        assert_eq!(still_open["outcome"], "completed");
        assert!(native.closed_tasks.lock().is_empty());

        let finished = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "finish-retry",
                "method": "agenttab.finish",
                "params": { "disposition": "auto" }
            }),
        );

        assert_eq!(finished["outcome"], "completed");
        assert_eq!(finished["result"]["finished"], true);
        assert_eq!(*native.closed_tasks.lock(), vec![task_id]);
        assert!(connection.is_cancelled());
        assert!(runtime.journal.resume_task(&capability).unwrap().is_none());
    }

    #[test]
    fn task_cleanup_refusal_reports_the_extension_error() {
        let refused = native_cleanup_failure(
            "finish-refused",
            NativeError::Extension(RpcError::new(
                "ownership_denied",
                "Tab 99 is not owned by task 018f47b8-2f80-7c20-9c77-f8a38c9e621e",
            )),
        );
        let refused = serde_json::to_value(refused).unwrap();

        assert_eq!(refused["outcome"], "unknown");
        assert_eq!(refused["error"]["code"], "ownership_denied");
        assert_eq!(
            refused["error"]["message"],
            "Tab 99 is not owned by task 018f47b8-2f80-7c20-9c77-f8a38c9e621e"
        );
        let recovery = refused["error"]["recovery"].as_str().unwrap();
        assert!(recovery.contains("still open"), "{recovery}");

        let own_recovery = native_cleanup_failure(
            "finish-refused",
            NativeError::Extension(
                RpcError::new("task_window_conflict", "conflict")
                    .with_recovery("Use placement task."),
            ),
        );
        assert_eq!(
            own_recovery.error.unwrap().recovery.as_deref(),
            Some("Use placement task.")
        );
    }

    fn confirm_new_capability(
        runtime: &Runtime,
        connection: &ConnectionContext,
        resume_capability: String,
    ) {
        connection.finish_new_capability_delivery(true);
        connection
            .confirm_resume_capability(
                &ResumeCapabilityConfirm {
                    protocol: RPC_PROTOCOL.into(),
                    version: PROTOCOL_VERSION,
                    kind: ResumeCapabilityConfirmKind::ResumeConfirm,
                    connection_id: connection.connection_id,
                    resume_capability,
                },
                &runtime.journal,
            )
            .unwrap();
    }

    fn own_tab(runtime: &Runtime, connection: &ConnectionContext, page_revision: u64) -> Uuid {
        let task_id = connection.ensure_task(&runtime.journal).unwrap();
        let capability = connection
            .reserve_new_capability()
            .unwrap()
            .expect("new task capability must be delivered before browser work");
        confirm_new_capability(runtime, connection, capability.resume_capability);
        runtime
            .journal
            .reconcile_inventory(&[NativeTab {
                tab_id: 3,
                window_id: 1,
                group_id: Some(9),
                url: "https://allowed.test/".into(),
                page_revision,
                task_id: Some(task_id),
            }])
            .unwrap();
        runtime
            .tab_urls
            .write()
            .insert(3, "https://allowed.test/".into());
        task_id
    }

    /// Starts a task with a confirmed resume capability and no owned tabs.
    fn start_task(runtime: &Runtime, connection: &ConnectionContext) -> Uuid {
        let task_id = connection.ensure_task(&runtime.journal).unwrap();
        let capability = connection
            .reserve_new_capability()
            .unwrap()
            .expect("new task capability must be delivered before browser work");
        confirm_new_capability(runtime, connection, capability.resume_capability);
        task_id
    }

    fn challenge_event() -> Value {
        json!({
            "spec_version": 1,
            "challenge_id": "chl_3k9w2m7q8x1v5b0n4c6z",
            "tab_id": 3,
            "state": "waiting",
            "next": "ask_user",
            "token_present": false,
        })
    }

    #[test]
    fn challenge_needs_user_results_pass_through_and_replay_unchanged() {
        let native = Arc::new(ScriptedNative {
            calls: AtomicUsize::new(0),
            last_params: Mutex::new(None),
            outcome: Outcome::NeedsUser,
            result: Some(json!({
                "tab_id": 3,
                "page_revision": 7,
                "status": "challenge_active",
                "challenge": challenge_event(),
            })),
            error: None,
        });
        let (temp, runtime, connection) = connected_runtime(native.clone());
        own_tab(&runtime, &connection, 7);
        let act = |request_id: &str, key: Uuid| {
            runtime.handle(
                &connection,
                json!({
                    "protocol": RPC_PROTOCOL,
                    "version": PROTOCOL_VERSION,
                    "request_id": request_id,
                    "idempotency_key": key,
                    "method": "browser_act",
                    "params": {
                        "tab_id": 3,
                        "expected_page_revision": 7,
                        "actions": [{"kind": "click", "ref": "e9"}]
                    }
                }),
            )
        };
        let key = Uuid::now_v7();
        let first = act("act", key);
        assert_eq!(first["ok"], true, "{first}");
        assert_eq!(first["outcome"], "needs_user");
        assert_eq!(first["result"]["status"], "challenge_active");
        assert_eq!(first["result"]["challenge"], challenge_event());
        let replay = act("act-replay", key);
        assert_eq!(replay["outcome"], "needs_user");
        assert_eq!(replay["result"], first["result"]);
        assert_eq!(native.calls.load(Ordering::Relaxed), 1);

        let wait = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "wait",
                "method": "browser_wait",
                "params": {
                    "tab_id": 3,
                    "condition": {"kind": "challenge_cleared", "challenge_id": "chl_3k9w2m7q8x1v5b0n4c6z"},
                    "timeout_ms": 1000
                }
            }),
        );
        assert_eq!(wait["outcome"], "needs_user");
        assert_eq!(wait["result"]["challenge"], challenge_event());
        assert_eq!(
            native.last_params.lock().as_ref().unwrap()["condition"],
            json!({"kind": "challenge_cleared", "challenge_id": "chl_3k9w2m7q8x1v5b0n4c6z"}),
        );
        let audit = std::fs::read_to_string(temp.path().join("agenttab/audit.jsonl")).unwrap();
        assert!(audit.contains("\"outcome\":\"needs_user\""));
    }

    #[test]
    fn challenge_error_details_and_not_found_pass_through() {
        for (outcome, code, details) in [
            (
                Outcome::Unknown,
                "wait_timeout",
                Some(json!({"challenge": challenge_event()})),
            ),
            (Outcome::NotStarted, "challenge_not_found", None),
        ] {
            let mut error = RpcError::new(code, "scripted");
            error.details = details.as_ref().and_then(Value::as_object).cloned();
            let native = Arc::new(ScriptedNative {
                calls: AtomicUsize::new(0),
                last_params: Mutex::new(None),
                outcome,
                result: None,
                error: Some(error),
            });
            let (_temp, runtime, connection) = connected_runtime(native);
            own_tab(&runtime, &connection, 7);
            let response = runtime.handle(
                &connection,
                json!({
                    "protocol": RPC_PROTOCOL,
                    "version": PROTOCOL_VERSION,
                    "request_id": "wait",
                    "method": "browser_wait",
                    "params": {
                        "tab_id": 3,
                        "condition": {"kind": "challenge_cleared", "challenge_id": "chl_3k9w2m7q8x1v5b0n4c6z"},
                        "timeout_ms": 1000
                    }
                }),
            );
            assert_eq!(response["ok"], false, "{response}");
            assert_eq!(response["error"]["code"], code);
            assert_eq!(response["outcome"], serde_json::to_value(outcome).unwrap());
            assert_eq!(response["error"].get("details").cloned(), details);
        }
    }

    #[test]
    fn stale_inventory_event_is_ignored_without_regressing_runtime_state() {
        let native = FakeNative::normal();
        let (_temp, runtime, connection) = connected_runtime(native);
        let task_id = own_tab(&runtime, &connection, 10);
        let sink = JournalNativeEventSink {
            journal: runtime.journal.clone(),
            tab_urls: runtime.tab_urls.clone(),
            runtime: Mutex::new(Arc::downgrade(&runtime)),
        };

        let result = sink
            .handle(
                &NativeEventPayload::Inventory(NativeInventoryEvent {
                    inventory: vec![NativeTab {
                        tab_id: 3,
                        window_id: 1,
                        group_id: Some(9),
                        url: "https://stale.test/".into(),
                        page_revision: 9,
                        task_id: Some(task_id),
                    }],
                }),
                None,
            )
            .unwrap();

        assert_eq!(result.outcome, Outcome::Completed);
        assert_eq!(result.result, Some(json!({ "ignored_stale": true })));
        assert_eq!(
            runtime.tab_urls.read().get(&3).map(String::as_str),
            Some("https://allowed.test/")
        );
        assert_eq!(
            runtime
                .journal
                .verify_task_tab(task_id, 3, Some(10))
                .unwrap(),
            10
        );
    }

    #[test]
    fn completed_mutation_replays_through_pause_without_redispatch_or_plaintext_secrets() {
        let native = FakeNative::normal();
        let (_temp, runtime, connection) = connected_runtime(native.clone());
        let key = Uuid::now_v7();
        let params = json!({"mode": "create", "url": "https://example.com", "background": true});
        let request = json!({
            "protocol": RPC_PROTOCOL,
            "version": PROTOCOL_VERSION,
            "request_id": "first",
            "idempotency_key": key,
            "method": "browser_open",
            "params": params
        });
        let first = runtime.handle(&connection, request.clone());
        assert_eq!(first["outcome"], "completed");
        let capability = first["task"]["resume_capability"]
            .as_str()
            .expect("first response must carry the new task capability")
            .to_string();
        assert!(!capability.is_empty());
        assert!(!first["result"]["body"]
            .as_str()
            .unwrap()
            .contains("123-45-6789"));
        confirm_new_capability(&runtime, &connection, capability);
        runtime.lifecycle.set_paused(true);
        let mut retry = request;
        retry["request_id"] = json!("retry");
        let second = runtime.handle(&connection, retry);
        assert_eq!(second["outcome"], first["outcome"]);
        assert_eq!(second["result"], first["result"]);
        assert_eq!(second["task"]["task_id"], first["task"]["task_id"]);
        assert!(second["task"].get("resume_capability").is_none());
        assert_eq!(native.calls.load(Ordering::Relaxed), 1);

        assert_eq!(second["request_id"], "retry");
        let task_id = first["task"]["task_id"]
            .as_str()
            .unwrap()
            .parse::<Uuid>()
            .unwrap();
        let hash = request_hash(RpcMethod::BrowserOpen, &params, None);
        let BeginDecision::Cached(cached) = runtime
            .journal
            .begin_mutation(task_id, key, RpcMethod::BrowserOpen, &hash)
            .unwrap()
        else {
            panic!("completed mutation was not cached");
        };
        assert!(cached.pointer("/task/resume_capability").is_none());
    }

    #[test]
    fn browser_global_requests_share_one_lock_across_tasks() {
        let first_task = Uuid::new_v4();
        let second_task = Uuid::new_v4();
        assert_eq!(
            request_lock_key(first_task, RpcMethod::BrowserOpen, &json!({})),
            request_lock_key(second_task, RpcMethod::BrowserOpen, &json!({}))
        );
        assert_ne!(
            request_lock_key(first_task, RpcMethod::BrowserAct, &json!({"tab_id": 7})),
            request_lock_key(second_task, RpcMethod::BrowserAct, &json!({"tab_id": 7}))
        );
    }

    #[test]
    fn handoff_request_locks_by_tab_but_notice_operations_remain_global() {
        let task_id = Uuid::new_v4();
        assert_eq!(
            request_lock_scope(
                RpcMethod::BrowserHandoff,
                &json!({"operation": "request", "tab_id": 7}),
            ),
            RequestLockScope::Tab(7),
        );
        assert_eq!(
            request_lock_scope(
                RpcMethod::BrowserHandoff,
                &json!({"operation": "status", "notice_id": "notice-1"}),
            ),
            RequestLockScope::Global,
        );
        assert_ne!(
            request_lock_key(
                task_id,
                RpcMethod::BrowserHandoff,
                &json!({"operation": "request", "tab_id": 7}),
            ),
            request_lock_key(
                Uuid::new_v4(),
                RpcMethod::BrowserHandoff,
                &json!({"operation": "request", "tab_id": 7}),
            ),
        );
    }

    #[test]
    fn native_error_fields_are_redacted_before_rpc_return() {
        let (_temp, runtime, connection) = connected_runtime(FakeNative::failing());
        let response = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "tabs",
                "method": "browser_tabs",
                "params": {}
            }),
        );
        let encoded = serde_json::to_string(&response).unwrap();
        assert_eq!(response["error"]["code"], "native_failure");
        assert!(!encoded.contains("123-45-6789"));
        assert!(!encoded.contains("abcdefghijklmnop"));
        assert!(!encoded.contains("private"));
    }

    #[test]
    fn status_works_before_ready_without_creating_task() {
        let temp = tempfile::tempdir().unwrap();
        let paths = AgentTabPaths::from_root(temp.path().join("agenttab"));
        let lifecycle = Arc::new(Lifecycle::default());
        let native = FakeNative::normal();
        let runtime = Runtime::open(&paths, lifecycle, native.clone()).unwrap();
        let (connection, _) = runtime
            .connect(ConnectionInit {
                protocol: RPC_PROTOCOL.into(),
                version: PROTOCOL_VERSION,
                kind: ConnectKind::Connect,
                conversation_id: None,
                resume_capability: None,
            })
            .unwrap();
        let response = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "status",
                "method": "agenttab.status",
                "params": {}
            }),
        );
        assert_eq!(response["result"]["state"], "starting");
        assert!(response["result"]["task_id"].is_null());
        let rejected = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "open",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_open",
                "params": {"mode": "create", "url": "https://example.com"}
            }),
        );
        assert_eq!(rejected["error"]["code"], "runtime_not_ready");
        assert!(rejected.get("task").is_none());
        assert!(connection.task_id().unwrap().is_none());
        assert_eq!(native.calls.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn constrained_origin_policy_requires_verified_current_tab_url() {
        let temp = tempfile::tempdir().unwrap();
        let paths = AgentTabPaths::from_root(temp.path().join("agenttab"));
        paths.prepare().unwrap();
        std::fs::write(
            &paths.policy_file,
            r#"{"developer_enabled":true,"denied_origins":["*.example.com"]}"#,
        )
        .unwrap();
        let lifecycle = Arc::new(Lifecycle::default());
        lifecycle.begin_reconciliation();
        lifecycle.complete_reconciliation(false);
        let native = FakeNative::normal();
        let runtime = Runtime::open(&paths, lifecycle, native.clone()).unwrap();
        let (connection, _) = runtime
            .connect(ConnectionInit {
                protocol: RPC_PROTOCOL.into(),
                version: PROTOCOL_VERSION,
                kind: ConnectKind::Connect,
                conversation_id: None,
                resume_capability: None,
            })
            .unwrap();
        own_tab(&runtime, &connection, 7);
        runtime.tab_urls.write().remove(&3);
        let snapshot = |request_id: &str| {
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": request_id,
                "method": "browser_snapshot",
                "params": {"mode": "text", "tab_id": 3}
            })
        };

        let unverified = runtime.handle(&connection, snapshot("unverified"));
        assert_eq!(unverified["error"]["code"], "tab_origin_unverified");
        runtime
            .tab_urls
            .write()
            .insert(3, "https://private.example.com/path".into());
        let denied = runtime.handle(&connection, snapshot("denied"));
        assert_eq!(denied["error"]["code"], "origin_denied");
        runtime
            .tab_urls
            .write()
            .insert(3, "https://allowed.test/path".into());
        let allowed = runtime.handle(&connection, snapshot("allowed"));
        assert_eq!(
            native.origin_policies.lock().as_slice(),
            &[Some(NativeOriginPolicy {
                tab_id: 3,
                allowed_origins: Vec::new(),
                denied_origins: vec!["*.example.com".into()],
            })]
        );
        assert_eq!(allowed["outcome"], "completed");
        assert_eq!(native.calls.load(Ordering::Relaxed), 1);
        let developer = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "developer",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_developer",
                "params": {
                    "action": "Runtime.evaluate",
                    "params": {"tab_id": 3, "expression": "document.title"}
                }
            }),
        );
        assert_eq!(developer["outcome"], "completed");
        assert_eq!(
            native.origin_policies.lock().last(),
            Some(&Some(NativeOriginPolicy {
                tab_id: 3,
                allowed_origins: Vec::new(),
                denied_origins: vec!["*.example.com".into()],
            }))
        );
        runtime
            .tab_urls
            .write()
            .insert(3, "chrome://settings/".into());
        let blocked_system_snapshot = runtime.handle(&connection, snapshot("system-snapshot"));
        assert_eq!(blocked_system_snapshot["error"]["code"], "scheme_denied");
        let navigate_away = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "system-navigate",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_act",
                "params": {
                    "tab_id": 3,
                    "expected_page_revision": 7,
                    "actions": [{"kind": "navigate", "url": "https://allowed.test/recovered"}]
                }
            }),
        );
        assert_eq!(navigate_away["outcome"], "completed");
        let wait_for_system_url = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "system-url-wait",
                "method": "browser_wait",
                "params": {
                    "tab_id": 3,
                    "condition": {"kind": "url", "value": "chrome://settings/"},
                    "timeout_ms": 100
                }
            }),
        );
        assert_eq!(wait_for_system_url["outcome"], "completed");
        let system_handoff = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "system-handoff",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_handoff",
                "params": {
                    "operation": "request",
                    "tab_id": 3,
                    "expected_page_revision": 7,
                    "prompt": "Inspect browser settings",
                    "completion": {"kind": "selector", "value": "body"},
                    "timeout_ms": 1000
                }
            }),
        );
        assert_eq!(system_handoff["outcome"], "completed", "{system_handoff}");
    }
    #[test]
    fn handoff_notice_operations_are_forwarded_without_host_admission_state() {
        let native = FakeNative::normal();
        let (_temp, runtime, connection) = connected_runtime(native.clone());
        own_tab(&runtime, &connection, 7);
        let handoff = |request_id: &str, params: Value| {
            runtime.handle(
                &connection,
                json!({
                    "protocol": RPC_PROTOCOL,
                    "version": PROTOCOL_VERSION,
                    "request_id": request_id,
                    "idempotency_key": Uuid::now_v7(),
                    "method": "browser_handoff",
                    "params": params,
                }),
            )
        };

        let request_params = json!({
            "operation": "request",
            "tab_id": 3,
            "expected_page_revision": 7,
            "prompt": "Complete the browser step",
            "completion": {"kind": "selector", "value": "body"},
        });
        let expected_request_params = request_params.clone();
        assert_eq!(
            handoff("request-notice", request_params.clone())["outcome"],
            "completed"
        );
        assert_eq!(
            native.last_params.lock().as_ref(),
            Some(&expected_request_params),
        );

        for operation in ["status", "resolve", "dismiss"] {
            let params = json!({"operation": operation, "notice_id": "notice-1"});
            assert_eq!(handoff(operation, params.clone())["outcome"], "completed");
            assert_eq!(native.last_params.lock().as_ref(), Some(&params));
        }
    }

    #[test]
    fn commit_rechecks_staged_tab_policy_after_navigation() {
        let native = FakeNative::staging();
        let (_temp, runtime, connection) = connected_runtime_with_policy(
            native.clone(),
            r#"{"denied_origins":["*.example.com"]}"#,
        );
        let task_id = own_tab(&runtime, &connection, 7);

        let staged = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "stage",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_act",
                "params": {
                    "tab_id": 3,
                    "expected_page_revision": 7,
                    "actions": [{"kind": "click", "ref": "e9"}]
                }
            }),
        );
        assert_eq!(staged["outcome"], "commit_required");
        let review_handle = native.last_params.lock().as_ref().unwrap()["review_handle"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(matches!(
            runtime
                .journal
                .approve_popup_staged_commit(task_id, 3, &review_handle),
            Ok(StagedCommitApproval::Approved)
        ));

        *native.staged.lock() = false;
        // The host's last inventory URL remains allowed; native sees the navigation that
        // happened before Commit execution and must recheck the forwarded tab policy.
        *native.current_commit_origin.lock() = Some("https://private.example.com/path".into());
        let committed = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "commit",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_commit",
                "params": {"staged_token": staged["result"]["staged_token"]}
            }),
        );

        let expected_policy = Some(NativeOriginPolicy {
            tab_id: 3,
            allowed_origins: Vec::new(),
            denied_origins: vec!["*.example.com".into()],
        });
        assert_eq!(committed["outcome"], "not_started");
        assert_eq!(committed["error"]["code"], "origin_denied");
        assert_eq!(
            native.origin_policies.lock().as_slice(),
            &[expected_policy.clone(), None, expected_policy],
        );
        assert_eq!(native.executed_commits.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn popup_review_approves_then_public_commit_executes_once() {
        let native = FakeNative::staging();
        let (temp, runtime, connection) = connected_runtime(native.clone());
        let task_id = own_tab(&runtime, &connection, 7);
        let stage = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "stage-popup",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_act",
                "params": {
                    "tab_id": 3,
                    "expected_page_revision": 7,
                    "actions": [{"kind": "click", "ref": "e9"}]
                }
            }),
        );
        assert_eq!(stage["outcome"], "commit_required");
        let staged_token = stage["result"]["staged_token"].as_str().unwrap().to_owned();
        let review_handle = native.last_params.lock().as_ref().unwrap()["review_handle"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_ne!(review_handle, "native-token-123456");
        *native.staged.lock() = false;

        let waiting = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "commit-before-approval",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_commit",
                "params": {"staged_token": staged_token}
            }),
        );
        assert_eq!(waiting["outcome"], "commit_required");
        assert_eq!(waiting["result"]["awaiting_human_approval"], true);
        assert_eq!(native.executed_commits.load(Ordering::Relaxed), 0);

        let event = NativePopupCommitEvent {
            review_handle,
            task_id,
            tab_id: 3,
        };
        let event_id = Uuid::now_v7().to_string();
        let approved = runtime.commit_popup_review(&event, &event_id);
        assert_eq!(approved.outcome, Outcome::Completed);
        assert_eq!(approved.result.as_ref().unwrap()["approved"], true);
        assert_eq!(native.executed_commits.load(Ordering::Relaxed), 0);
        let replayed = runtime.commit_popup_review(&event, &event_id);
        assert_eq!(replayed.outcome, Outcome::Completed);
        assert_eq!(native.executed_commits.load(Ordering::Relaxed), 0);

        let committed = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "commit-after-approval",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_commit",
                "params": {"staged_token": staged_token}
            }),
        );
        assert_eq!(committed["outcome"], "completed");
        assert_eq!(native.executed_commits.load(Ordering::Relaxed), 1);
        assert_eq!(
            native.last_params.lock().as_ref(),
            Some(&json!({"native_token": "native-token-123456"})),
        );
        let audit = std::fs::read_to_string(temp.path().join("agenttab/audit.jsonl")).unwrap();
        assert!(audit.contains("\"method\":\"browser_commit\""));
        assert!(audit.contains(&event_id));
        assert!(!audit.contains(&event.review_handle));
        assert!(runtime
            .journal
            .approve_popup_staged_commit(task_id, 3, &event.review_handle)
            .is_err());
    }
    #[test]
    fn approved_close_commit_ignores_stale_denied_cached_url() {
        let native = FakeNative::staging();
        *native.staged_effect.lock() = CLOSE_TAB_STAGED_EFFECT.into();
        let (_temp, runtime, connection) = connected_runtime_with_policy(
            native.clone(),
            r#"{"denied_origins":["*.example.com"]}"#,
        );
        let task_id = own_tab(&runtime, &connection, 7);
        runtime
            .tab_urls
            .write()
            .insert(3, "https://private.example.com/stale".into());
        let stage = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "stage-restricted-close",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_act",
                "params": {
                    "tab_id": 3,
                    "expected_page_revision": 7,
                    "actions": [{"kind": "close"}]
                }
            }),
        );
        assert_eq!(stage["outcome"], "commit_required");
        let staged_token = stage["result"]["staged_token"].as_str().unwrap().to_owned();
        let review_handle = native.last_params.lock().as_ref().unwrap()["review_handle"]
            .as_str()
            .unwrap()
            .to_owned();
        *native.staged.lock() = false;
        let approved = runtime.commit_popup_review(
            &NativePopupCommitEvent {
                review_handle,
                task_id,
                tab_id: 3,
            },
            &Uuid::now_v7().to_string(),
        );
        assert_eq!(approved.outcome, Outcome::Completed);

        let committed = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "commit-restricted-close",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_commit",
                "params": {"staged_token": staged_token}
            }),
        );
        assert_eq!(committed["outcome"], "completed");
        assert_eq!(native.executed_commits.load(Ordering::Relaxed), 1);
        assert_eq!(
            native.origin_policies.lock().last(),
            Some(&Some(NativeOriginPolicy {
                tab_id: 3,
                allowed_origins: Vec::new(),
                denied_origins: vec!["*.example.com".into()],
            }))
        );
    }

    #[test]
    fn popup_review_rejects_mismatched_or_unknown_handles_without_execution() {
        let native = FakeNative::staging();
        let (_temp, runtime, connection) = connected_runtime(native.clone());
        let task_id = own_tab(&runtime, &connection, 7);
        let stage = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "stage-popup-rejection",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_act",
                "params": {
                    "tab_id": 3,
                    "expected_page_revision": 7,
                    "actions": [{"kind": "click", "ref": "e9"}]
                }
            }),
        );
        assert_eq!(stage["outcome"], "commit_required");
        let staged_token = stage["result"]["staged_token"].as_str().unwrap().to_owned();
        let review_handle = native.last_params.lock().as_ref().unwrap()["review_handle"]
            .as_str()
            .unwrap()
            .to_owned();
        *native.staged.lock() = false;

        let mismatched = runtime.commit_popup_review(
            &NativePopupCommitEvent {
                review_handle: review_handle.clone(),
                task_id,
                tab_id: 4,
            },
            &Uuid::now_v7().to_string(),
        );
        assert_eq!(mismatched.outcome, Outcome::NotStarted);
        assert_eq!(native.executed_commits.load(Ordering::Relaxed), 0);
        let foreign_task = runtime.commit_popup_review(
            &NativePopupCommitEvent {
                review_handle: review_handle.clone(),
                task_id: Uuid::now_v7(),
                tab_id: 3,
            },
            &Uuid::now_v7().to_string(),
        );
        assert_eq!(foreign_task.outcome, Outcome::NotStarted);
        assert_eq!(native.executed_commits.load(Ordering::Relaxed), 0);

        let approved_event = NativePopupCommitEvent {
            review_handle: review_handle.clone(),
            task_id,
            tab_id: 3,
        };
        let approved_event_id = Uuid::now_v7().to_string();
        assert_eq!(
            runtime
                .commit_popup_review(&approved_event, &approved_event_id)
                .outcome,
            Outcome::Completed
        );
        assert_eq!(native.executed_commits.load(Ordering::Relaxed), 0);

        let unknown = runtime.commit_popup_review(
            &NativePopupCommitEvent {
                review_handle: "missing-review-handle".into(),
                task_id,
                tab_id: 3,
            },
            &Uuid::now_v7().to_string(),
        );
        assert_eq!(unknown.outcome, Outcome::NotStarted);
        assert_eq!(native.executed_commits.load(Ordering::Relaxed), 0);
        let conflicting_intent = runtime.abandon_popup_review(&approved_event, &approved_event_id);
        assert_eq!(conflicting_intent.outcome, Outcome::NotStarted);
        assert_eq!(native.executed_commits.load(Ordering::Relaxed), 0);
        let committed = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "commit-approved-review",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_commit",
                "params": {"staged_token": staged_token}
            }),
        );
        assert_eq!(committed["outcome"], "completed");
        assert_eq!(native.executed_commits.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn host_token_is_bound_and_native_commit_token_is_never_exposed() {
        let native = FakeNative::staging();
        let (_temp, runtime, connection) = connected_runtime(native.clone());
        let task_id = own_tab(&runtime, &connection, 7);
        let stage = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "stage",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_act",
                "params": {
                    "tab_id": 3,
                    "expected_page_revision": 7,
                    "actions": [{"kind": "click", "ref": "e9"}]
                }
            }),
        );
        assert_eq!(stage["outcome"], "commit_required");
        let encoded = serde_json::to_string(&stage).unwrap();
        assert!(!encoded.contains("native-token"));
        let token = stage["result"]["staged_token"].as_str().unwrap().to_owned();
        let review_handle = native.last_params.lock().as_ref().unwrap()["review_handle"]
            .as_str()
            .unwrap()
            .to_owned();
        *native.staged.lock() = false;
        assert_eq!(
            runtime
                .commit_popup_review(
                    &NativePopupCommitEvent {
                        review_handle,
                        task_id,
                        tab_id: 3,
                    },
                    &Uuid::now_v7().to_string(),
                )
                .outcome,
            Outcome::Completed,
        );
        let committed = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "commit",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_commit",
                "params": {"staged_token": token}
            }),
        );
        assert_eq!(committed["outcome"], "completed");
        assert_eq!(
            native.last_params.lock().as_ref(),
            Some(&json!({"native_token": "native-token-123456"})),
        );
    }

    #[test]
    fn expired_staged_act_replay_replaces_the_cached_review_without_redispatch() {
        let native = FakeNative::staging();
        let (temp, runtime, connection, upload_root) =
            connected_runtime_with_upload_root(native.clone());
        let task_id = own_tab(&runtime, &connection, 7);
        let source = upload_root.join("expired-replay.txt");
        std::fs::write(&source, b"expired staged upload").unwrap();
        let action_key = Uuid::now_v7();
        let action_params = json!({
            "tab_id": 3,
            "expected_page_revision": 7,
            "actions": [{
                "kind": "upload_file",
                "ref": "e9",
                "files": [source],
            }]
        });
        let action = |request_id: &str| {
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": request_id,
                "idempotency_key": action_key,
                "method": "browser_act",
                "params": action_params.clone(),
            })
        };
        let staged = runtime.handle(&connection, action("stage-expired-replay"));
        assert_eq!(staged["outcome"], "commit_required");
        let staged_path = native.last_act_params.lock().as_ref().unwrap()["actions"][0]["files"][0]
            .as_str()
            .unwrap()
            .to_owned();
        let calls_before_replay = native.calls.load(Ordering::Relaxed);
        rusqlite::Connection::open(temp.path().join("agenttab/state.sqlite3"))
            .unwrap()
            .execute(
                "UPDATE staged_commits SET expires_at_ms = ?1 WHERE native_token = ?2",
                rusqlite::params![current_time_ms() - 1, "native-token-123456"],
            )
            .unwrap();
        let expired_uploads = runtime.journal.reconcile_staged_commits(&[]).unwrap();
        assert_eq!(
            expired_uploads,
            vec![std::path::PathBuf::from(&staged_path)]
        );
        JournalNativeEventSink::cleanup_uploads(expired_uploads).unwrap();
        assert!(!std::path::Path::new(&staged_path).exists());

        let expired = runtime.handle(&connection, action("stage-expired-recovery"));
        assert_eq!(expired["outcome"], "not_started");
        assert_eq!(expired["error"]["code"], "staged_token_invalid");
        assert!(expired["error"]["recovery"]
            .as_str()
            .unwrap()
            .contains("new UUIDv7 idempotency key"));
        assert_eq!(native.calls.load(Ordering::Relaxed), calls_before_replay);
        assert!(!std::path::Path::new(&staged_path).exists());

        let replayed = runtime.handle(&connection, action("stage-expired-recovery-again"));
        assert_eq!(replayed["outcome"], expired["outcome"]);
        assert_eq!(replayed["error"], expired["error"]);
        assert_eq!(native.calls.load(Ordering::Relaxed), calls_before_replay);
        let BeginDecision::Cached(cached) = runtime
            .journal
            .lookup_mutation(
                task_id,
                action_key,
                RpcMethod::BrowserAct,
                &request_hash(RpcMethod::BrowserAct, &action_params, None),
            )
            .unwrap()
            .unwrap()
        else {
            panic!("expired staged action must retain a terminal cached response");
        };
        assert_eq!(cached["outcome"], "not_started");
        assert_eq!(cached["error"]["code"], "staged_token_invalid");
    }

    #[test]
    fn consumed_staged_act_replay_never_replays_a_dead_review_token() {
        let native = FakeNative::staging();
        let (_temp, runtime, connection) = connected_runtime(native.clone());
        let task_id = own_tab(&runtime, &connection, 7);
        let action_key = Uuid::now_v7();
        let action_params = json!({
            "tab_id": 3,
            "expected_page_revision": 7,
            "actions": [{"kind": "click", "ref": "e9"}]
        });
        let action = |request_id: &str| {
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": request_id,
                "idempotency_key": action_key,
                "method": "browser_act",
                "params": action_params.clone(),
            })
        };
        let staged = runtime.handle(&connection, action("stage-consumed-replay"));
        assert_eq!(staged["outcome"], "commit_required");
        let staged_token = staged["result"]["staged_token"].as_str().unwrap();
        let review_handle = native.last_params.lock().as_ref().unwrap()["review_handle"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(matches!(
            runtime
                .journal
                .approve_popup_staged_commit(task_id, 3, &review_handle),
            Ok(StagedCommitApproval::Approved)
        ));
        assert!(matches!(
            runtime
                .journal
                .consume_staged_commit(task_id, staged_token, Uuid::now_v7()),
            Ok(StagedCommitConsumption::Ready(_))
        ));
        let calls_before_replay = native.calls.load(Ordering::Relaxed);

        let replayed = runtime.handle(&connection, action("stage-consumed-recovery"));
        assert_eq!(replayed["outcome"], "not_started");
        assert_eq!(replayed["error"]["code"], "staged_token_invalid");
        assert_eq!(native.calls.load(Ordering::Relaxed), calls_before_replay);
        let replayed_again = runtime.handle(&connection, action("stage-consumed-recovery-again"));
        assert_eq!(replayed_again["error"], replayed["error"]);
        assert_eq!(native.calls.load(Ordering::Relaxed), calls_before_replay);
    }

    #[test]
    fn expired_pending_commit_recovery_is_terminal_without_native_dispatch() {
        let native = FakeNative::staging();
        let (temp, runtime, connection) = connected_runtime(native.clone());
        let task_id = own_tab(&runtime, &connection, 7);
        let action_key = Uuid::now_v7();
        let stage = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "stage-pending-commit",
                "idempotency_key": action_key,
                "method": "browser_act",
                "params": {
                    "tab_id": 3,
                    "expected_page_revision": 7,
                    "actions": [{"kind": "click", "ref": "e9"}]
                }
            }),
        );
        assert_eq!(stage["outcome"], "commit_required");
        let staged_token = stage["result"]["staged_token"].as_str().unwrap().to_owned();
        let review_handle = native.last_params.lock().as_ref().unwrap()["review_handle"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(matches!(
            runtime
                .journal
                .approve_popup_staged_commit(task_id, 3, &review_handle),
            Ok(StagedCommitApproval::Approved)
        ));
        let commit_key = Uuid::now_v7();
        let commit_params = json!({"staged_token": staged_token});
        runtime
            .journal
            .begin_mutation(
                task_id,
                commit_key,
                RpcMethod::BrowserCommit,
                &request_hash(RpcMethod::BrowserCommit, &commit_params, None),
            )
            .unwrap();
        assert!(matches!(
            runtime
                .journal
                .consume_staged_commit(task_id, &staged_token, commit_key),
            Ok(StagedCommitConsumption::Ready(_))
        ));
        rusqlite::Connection::open(temp.path().join("agenttab/state.sqlite3"))
            .unwrap()
            .execute(
                "UPDATE staged_commits SET expires_at_ms = ?1 WHERE native_token = ?2",
                rusqlite::params![current_time_ms() - 1, "native-token-123456"],
            )
            .unwrap();
        let calls_before_recovery = native.calls.load(Ordering::Relaxed);
        let action_recovered = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "stage-pending-commit-recovery",
                "idempotency_key": action_key,
                "method": "browser_act",
                "params": {
                    "tab_id": 3,
                    "expected_page_revision": 7,
                    "actions": [{"kind": "click", "ref": "e9"}]
                }
            }),
        );
        assert_eq!(action_recovered["outcome"], "not_started");
        assert_eq!(action_recovered["error"]["code"], "staged_token_invalid");
        assert_eq!(native.calls.load(Ordering::Relaxed), calls_before_recovery);
        let BeginDecision::Cached(cached_action) = runtime
            .journal
            .lookup_mutation(
                task_id,
                action_key,
                RpcMethod::BrowserAct,
                &request_hash(
                    RpcMethod::BrowserAct,
                    &json!({
                        "tab_id": 3,
                        "expected_page_revision": 7,
                        "actions": [{"kind": "click", "ref": "e9", "expect_download": false}]
                    }),
                    None,
                ),
            )
            .unwrap()
            .unwrap()
        else {
            panic!("expired action replay must terminalize its cached review");
        };
        assert_eq!(cached_action["outcome"], "not_started");
        assert!(runtime
            .journal
            .reconcile_staged_commits(&[])
            .unwrap()
            .is_empty());
        let commit = |request_id: &str| {
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": request_id,
                "idempotency_key": commit_key,
                "method": "browser_commit",
                "params": commit_params.clone(),
            })
        };

        let recovered = runtime.handle(&connection, commit("pending-commit-recovery"));
        assert_eq!(recovered["outcome"], "not_started");
        assert_eq!(recovered["error"]["code"], "staged_token_invalid");
        assert_eq!(native.calls.load(Ordering::Relaxed), calls_before_recovery);
        assert_eq!(native.executed_commits.load(Ordering::Relaxed), 0);

        let replayed = runtime.handle(&connection, commit("pending-commit-recovery-again"));
        assert_eq!(replayed["outcome"], recovered["outcome"]);
        assert_eq!(replayed["error"], recovered["error"]);
        assert_eq!(native.calls.load(Ordering::Relaxed), calls_before_recovery);
        let BeginDecision::Cached(cached) = runtime
            .journal
            .lookup_mutation(
                task_id,
                commit_key,
                RpcMethod::BrowserCommit,
                &request_hash(RpcMethod::BrowserCommit, &commit_params, None),
            )
            .unwrap()
            .unwrap()
        else {
            panic!("expired pending commit must replace its unknown journal record");
        };
        assert_eq!(cached["outcome"], "not_started");
        assert_eq!(cached["error"]["code"], "staged_token_invalid");
    }

    #[test]
    fn staged_upload_survives_review_and_stays_readable_after_commit() {
        let native = FakeNative::staging();
        let (_temp, runtime, connection, upload_root) =
            connected_runtime_with_upload_root(native.clone());
        let task_id = own_tab(&runtime, &connection, 7);
        let source = upload_root.join("fixture.txt");
        std::fs::write(&source, b"approved upload bytes").unwrap();
        let stage = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "stage-upload",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_act",
                "params": {
                    "tab_id": 3,
                    "expected_page_revision": 7,
                    "actions": [{
                        "kind": "upload_file",
                        "ref": "e9",
                        "files": [source],
                    }]
                }
            }),
        );
        assert_eq!(stage["outcome"], "commit_required");
        let staged_path = native.last_act_params.lock().as_ref().unwrap()["actions"][0]["files"][0]
            .as_str()
            .unwrap()
            .to_string();
        assert_eq!(
            std::fs::read(&staged_path).unwrap(),
            b"approved upload bytes"
        );
        let review_handle = native.last_params.lock().as_ref().unwrap()["review_handle"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(matches!(
            runtime
                .journal
                .approve_popup_staged_commit(task_id, 3, &review_handle),
            Ok(StagedCommitApproval::Approved)
        ));

        *native.staged.lock() = false;
        let committed = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "commit-upload",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_commit",
                "params": {"staged_token": stage["result"]["staged_token"]}
            }),
        );

        assert_eq!(committed["outcome"], "completed");
        // The page reads a file input lazily, so the committed bytes must remain.
        assert_eq!(
            std::fs::read(&staged_path).unwrap(),
            b"approved upload bytes"
        );
    }

    #[test]
    fn popup_review_reconciles_staged_uploads_after_commit_abandon_and_failed_revalidation() {
        let native = FakeNative::staging();
        let (_temp, runtime, connection, upload_root) =
            connected_runtime_with_upload_root(native.clone());
        let task_id = own_tab(&runtime, &connection, 7);
        let sink = JournalNativeEventSink {
            journal: runtime.journal.clone(),
            tab_urls: runtime.tab_urls.clone(),
            runtime: Mutex::new(Arc::downgrade(&runtime)),
        };
        let stage_upload = |request_id: &str, contents: &[u8]| {
            let source = upload_root.join(format!("{request_id}.txt"));
            std::fs::write(&source, contents).unwrap();
            let stage = runtime.handle(
                &connection,
                json!({
                    "protocol": RPC_PROTOCOL,
                    "version": PROTOCOL_VERSION,
                    "request_id": request_id,
                    "idempotency_key": Uuid::now_v7(),
                    "method": "browser_act",
                    "params": {
                        "tab_id": 3,
                        "expected_page_revision": 7,
                        "actions": [{
                            "kind": "upload_file",
                            "ref": "e9",
                            "files": [source],
                        }]
                    }
                }),
            );
            assert_eq!(stage["outcome"], "commit_required");
            let staged_path = native.last_act_params.lock().as_ref().unwrap()["actions"][0]
                ["files"][0]
                .as_str()
                .unwrap()
                .to_owned();
            let review_handle = native.last_params.lock().as_ref().unwrap()["review_handle"]
                .as_str()
                .unwrap()
                .to_owned();
            let staged_token = stage["result"]["staged_token"].as_str().unwrap().to_owned();
            (review_handle, staged_token, staged_path)
        };

        let (success_handle, success_token, success_path) =
            stage_upload("popup-success", b"success");
        *native.staged.lock() = false;
        let success = sink
            .handle(
                &NativeEventPayload::PopupCommitApproved(NativePopupCommitEvent {
                    review_handle: success_handle.clone(),
                    task_id,
                    tab_id: 3,
                }),
                Some(&Uuid::now_v7().to_string()),
            )
            .unwrap();
        assert_eq!(success.outcome, Outcome::Completed);
        assert!(std::path::Path::new(&success_path).exists());
        let committed = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "commit-popup-success",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_commit",
                "params": {"staged_token": success_token}
            }),
        );
        assert_eq!(committed["outcome"], "completed");
        assert!(std::path::Path::new(&success_path).exists());
        assert!(runtime
            .journal
            .abandon_popup_staged_commit(task_id, 3, &success_handle)
            .is_err());

        *native.staged.lock() = true;
        let (abandon_handle, _, abandon_path) = stage_upload("popup-abandon", b"abandon");
        let abandon_event = NativePopupCommitEvent {
            review_handle: abandon_handle.clone(),
            task_id,
            tab_id: 3,
        };
        let abandon_event_id = Uuid::now_v7().to_string();
        let abandoned = sink
            .handle(
                &NativeEventPayload::PopupCommitAbandoned(abandon_event.clone()),
                Some(&abandon_event_id),
            )
            .unwrap();
        assert_eq!(abandoned.outcome, Outcome::Completed);
        assert!(!std::path::Path::new(&abandon_path).exists());
        let abandoned_retry = sink
            .handle(
                &NativeEventPayload::PopupCommitAbandoned(abandon_event),
                Some(&abandon_event_id),
            )
            .unwrap();
        assert_eq!(abandoned_retry.outcome, Outcome::Completed);
        assert!(runtime
            .journal
            .abandon_popup_staged_commit(task_id, 3, &abandon_handle)
            .is_err());

        let (failure_handle, _, failure_path) =
            stage_upload("popup-revalidation-failure", b"failure");
        runtime
            .journal
            .reconcile_inventory(&[NativeTab {
                tab_id: 3,
                window_id: 1,
                group_id: Some(9),
                url: "https://allowed.test/".into(),
                page_revision: 8,
                task_id: Some(task_id),
            }])
            .unwrap();
        let failed = sink
            .handle(
                &NativeEventPayload::PopupCommitApproved(NativePopupCommitEvent {
                    review_handle: failure_handle.clone(),
                    task_id,
                    tab_id: 3,
                }),
                Some(&Uuid::now_v7().to_string()),
            )
            .unwrap();
        assert_eq!(failed.outcome, Outcome::NotStarted);
        assert!(!std::path::Path::new(&failure_path).exists());
        assert!(runtime
            .journal
            .abandon_popup_staged_commit(task_id, 3, &failure_handle)
            .is_err());
    }

    const PRIVATE_TITLE: &str = "Private Northwind Ledger";
    const PRIVATE_URL: &str = "https://private-ledger.example.net/accounts/42";

    /// Models the extension's browser_profile route: reads return profile data,
    /// bookmarks_remove stages a task-bound review, and commits execute it.
    #[derive(Debug, Default)]
    struct ProfileNative {
        methods: Mutex<Vec<String>>,
        origin_policies: Mutex<Vec<Option<NativeOriginPolicy>>>,
        removed: AtomicUsize,
        review_handles: Mutex<Vec<String>>,
        complete_remove_without_stage: bool,
    }

    impl NativeTransport for ProfileNative {
        fn dispatch(
            &self,
            _connection_id: Uuid,
            task_id: Uuid,
            method: &str,
            params: Value,
            origin_policy: Option<NativeOriginPolicy>,
            _timeout: Duration,
        ) -> Result<NativeResponse, NativeError> {
            self.methods.lock().push(method.to_string());
            self.origin_policies.lock().push(origin_policy);
            if method == "commit_review_bind" {
                if let Some(handle) = params["review_handle"].as_str() {
                    self.review_handles.lock().push(handle.to_string());
                }
            }
            let response = |outcome, result, staged| NativeResponse {
                protocol: agenttab_protocol::NATIVE_PROTOCOL.into(),
                version: PROTOCOL_VERSION,
                kind: NativeResponseKind::Response,
                request_id: Uuid::new_v4(),
                outcome,
                result: Some(result),
                error: None,
                staged,
            };
            let operation = params["operation"].as_str().unwrap_or_default();
            Ok(match (method, operation) {
                ("browser_profile", "bookmarks_remove") if !self.complete_remove_without_stage => {
                    response(
                        Outcome::CommitRequired,
                        json!({"operation": "bookmarks_remove"}),
                        Some(NativeStagedCommit {
                            native_token: "profile-native-token".into(),
                            task_id,
                            tab_id: 0,
                            page_revision: 0,
                            effect: agenttab_protocol::PROFILE_BOOKMARK_REMOVE_EFFECT.into(),
                            fingerprint: "p".repeat(64),
                            expires_at_ms: current_time_ms() + 60_000,
                        }),
                    )
                }
                ("browser_profile", "bookmarks_remove") => response(
                    Outcome::Completed,
                    json!({"operation": "bookmarks_remove", "id": "12", "removed": true}),
                    None,
                ),
                ("browser_profile", "bookmarks_update") => response(
                    Outcome::Completed,
                    json!({"operation": "bookmarks_update", "id": "12", "updated": ["url"]}),
                    None,
                ),
                ("browser_profile", operation) => response(
                    Outcome::Completed,
                    json!({
                        "operation": operation,
                        "bookmarks": [{"id": "12", "kind": "bookmark", "title": PRIVATE_TITLE, "url": PRIVATE_URL}],
                        "count": 1,
                        "truncated": false,
                    }),
                    None,
                ),
                ("browser_commit", _) => {
                    self.removed.fetch_add(1, Ordering::Relaxed);
                    response(
                        Outcome::Completed,
                        json!({"operation": "bookmarks_remove", "id": "12", "removed": true}),
                        None,
                    )
                }
                _ => response(Outcome::Completed, json!({}), None),
            })
        }
    }

    fn profile_request(request_id: &str, key: Option<Uuid>, params: Value) -> Value {
        let mut request = json!({
            "protocol": RPC_PROTOCOL,
            "version": PROTOCOL_VERSION,
            "request_id": request_id,
            "method": "browser_profile",
            "params": params,
        });
        if let Some(key) = key {
            request["idempotency_key"] = json!(key);
        }
        request
    }

    #[test]
    fn profile_reads_run_without_tab_ownership_or_key() {
        let native = Arc::new(ProfileNative::default());
        let (_temp, runtime, connection) = connected_runtime(native.clone());
        start_task(&runtime, &connection);
        let response = runtime.handle(
            &connection,
            profile_request(
                "search",
                None,
                json!({"operation": "bookmarks_search", "query": "Northwind"}),
            ),
        );
        assert_eq!(response["outcome"], "completed", "{response}");
        assert_eq!(response["result"]["bookmarks"][0]["id"], "12");
        assert_eq!(native.origin_policies.lock().as_slice(), &[None]);

        let keyed_read = runtime.handle(
            &connection,
            profile_request(
                "keyed-read",
                Some(Uuid::now_v7()),
                json!({"operation": "history_search", "text": "", "limit": 5}),
            ),
        );
        assert_eq!(keyed_read["error"]["code"], "invalid_request");
        let unkeyed_write = runtime.handle(
            &connection,
            profile_request(
                "unkeyed-write",
                None,
                json!({"operation": "bookmarks_update", "id": "12", "url": "https://example.com/"}),
            ),
        );
        assert_eq!(unkeyed_write["error"]["code"], "invalid_request");
        assert_eq!(native.methods.lock().len(), 1);
    }

    #[test]
    fn profile_bookmark_remove_requires_popup_review_then_commit() {
        let native = Arc::new(ProfileNative::default());
        let (_temp, runtime, connection) = connected_runtime(native.clone());
        let task_id = start_task(&runtime, &connection);
        let stage = runtime.handle(
            &connection,
            profile_request(
                "remove",
                Some(Uuid::now_v7()),
                json!({"operation": "bookmarks_remove", "id": "12"}),
            ),
        );
        assert_eq!(stage["outcome"], "commit_required", "{stage}");
        assert_eq!(stage["result"]["tab_id"], 0);
        assert_eq!(native.removed.load(Ordering::Relaxed), 0);
        let staged_token = stage["result"]["staged_token"].as_str().unwrap().to_owned();
        let commit = |request_id: &str| {
            runtime.handle(
                &connection,
                json!({
                    "protocol": RPC_PROTOCOL,
                    "version": PROTOCOL_VERSION,
                    "request_id": request_id,
                    "idempotency_key": Uuid::now_v7(),
                    "method": "browser_commit",
                    "params": {"staged_token": staged_token}
                }),
            )
        };
        let waiting = commit("before-approval");
        assert_eq!(waiting["result"]["awaiting_human_approval"], true);
        assert_eq!(native.removed.load(Ordering::Relaxed), 0);

        let review_handle = native.review_handles.lock().last().cloned().unwrap();
        let event = NativePopupCommitEvent {
            review_handle,
            task_id,
            tab_id: 0,
        };
        let approved = runtime.commit_popup_review(&event, &Uuid::now_v7().to_string());
        assert_eq!(approved.outcome, Outcome::Completed, "{:?}", approved.error);
        let second = commit("after-approval");
        assert_eq!(second["outcome"], "completed", "{second}");
        assert_eq!(second["result"]["removed"], true);
        assert_eq!(native.removed.load(Ordering::Relaxed), 1);
        // Profile-scoped commits carry no tab origin policy.
        assert_eq!(native.origin_policies.lock().last(), Some(&None));
    }

    #[test]
    fn committed_profile_remove_replay_never_replays_a_dead_review_token() {
        let native = Arc::new(ProfileNative::default());
        let (_temp, runtime, connection) = connected_runtime(native.clone());
        let task_id = start_task(&runtime, &connection);
        let remove_key = Uuid::now_v7();
        let remove = |request_id: &str| {
            runtime.handle(
                &connection,
                profile_request(
                    request_id,
                    Some(remove_key),
                    json!({"operation": "bookmarks_remove", "id": "12"}),
                ),
            )
        };
        let stage = remove("remove-committed");
        assert_eq!(stage["outcome"], "commit_required", "{stage}");
        let staged_token = stage["result"]["staged_token"].as_str().unwrap().to_owned();
        let review_handle = native.review_handles.lock().last().cloned().unwrap();
        let event = NativePopupCommitEvent {
            review_handle,
            task_id,
            tab_id: 0,
        };
        let approved = runtime.commit_popup_review(&event, &Uuid::now_v7().to_string());
        assert_eq!(approved.outcome, Outcome::Completed, "{:?}", approved.error);
        let committed = runtime.handle(
            &connection,
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": "commit-profile-remove",
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_commit",
                "params": {"staged_token": staged_token}
            }),
        );
        assert_eq!(committed["outcome"], "completed", "{committed}");
        let dispatches_before_replay = native.methods.lock().len();

        let replayed = remove("remove-committed-recovery");
        assert_eq!(replayed["outcome"], "not_started", "{replayed}");
        assert_eq!(replayed["error"]["code"], "staged_token_invalid");
        assert!(replayed["result"]["staged_token"].is_null());
        let replayed_again = remove("remove-committed-recovery-again");
        assert_eq!(replayed_again["error"], replayed["error"]);
        assert_eq!(native.methods.lock().len(), dispatches_before_replay);
        assert_eq!(native.removed.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn expired_profile_remove_replay_replaces_the_cached_review_without_redispatch() {
        let native = Arc::new(ProfileNative::default());
        let (temp, runtime, connection) = connected_runtime(native.clone());
        let task_id = start_task(&runtime, &connection);
        let remove_key = Uuid::now_v7();
        let remove_params = json!({"operation": "bookmarks_remove", "id": "12"});
        let remove = |request_id: &str| {
            runtime.handle(
                &connection,
                profile_request(request_id, Some(remove_key), remove_params.clone()),
            )
        };
        let stage = remove("remove-expired");
        assert_eq!(stage["outcome"], "commit_required", "{stage}");
        rusqlite::Connection::open(temp.path().join("agenttab/state.sqlite3"))
            .unwrap()
            .execute(
                "UPDATE staged_commits SET expires_at_ms = ?1 WHERE native_token = ?2",
                rusqlite::params![current_time_ms() - 1, "profile-native-token"],
            )
            .unwrap();
        let dispatches_before_replay = native.methods.lock().len();

        let expired = remove("remove-expired-recovery");
        assert_eq!(expired["outcome"], "not_started", "{expired}");
        assert_eq!(expired["error"]["code"], "staged_token_invalid");
        let replayed = remove("remove-expired-recovery-again");
        assert_eq!(replayed["outcome"], expired["outcome"]);
        assert_eq!(replayed["error"], expired["error"]);
        assert_eq!(native.methods.lock().len(), dispatches_before_replay);
        let BeginDecision::Cached(cached) = runtime
            .journal
            .lookup_mutation(
                task_id,
                remove_key,
                RpcMethod::BrowserProfile,
                &request_hash(RpcMethod::BrowserProfile, &remove_params, None),
            )
            .unwrap()
            .unwrap()
        else {
            panic!("expired staged removal must retain a terminal cached response");
        };
        assert_eq!(cached["outcome"], "not_started");
        assert_eq!(cached["error"]["code"], "staged_token_invalid");
    }

    #[test]
    fn profile_bookmark_remove_that_skips_review_is_rejected() {
        let native = Arc::new(ProfileNative {
            complete_remove_without_stage: true,
            ..ProfileNative::default()
        });
        let (_temp, runtime, connection) = connected_runtime(native);
        start_task(&runtime, &connection);
        let response = runtime.handle(
            &connection,
            profile_request(
                "remove",
                Some(Uuid::now_v7()),
                json!({"operation": "bookmarks_remove", "id": "12"}),
            ),
        );
        assert_eq!(response["outcome"], "unknown");
        assert_eq!(response["error"]["code"], "invalid_commit_stage");
    }

    #[test]
    fn profile_sessions_restore_is_refused_under_origin_policy() {
        let native = Arc::new(ProfileNative::default());
        let (_temp, runtime, connection) = connected_runtime_with_policy(
            native.clone(),
            r#"{"allowed_origins":["https://allowed.test"]}"#,
        );
        start_task(&runtime, &connection);
        let response = runtime.handle(
            &connection,
            profile_request(
                "restore",
                Some(Uuid::now_v7()),
                json!({"operation": "sessions_restore", "session_id": "17"}),
            ),
        );
        assert_eq!(response["outcome"], "not_started");
        assert_eq!(response["error"]["code"], "origin_policy_unverifiable");
        assert!(native.methods.lock().is_empty());
    }

    #[test]
    fn profile_titles_and_urls_never_reach_audit_or_journal() {
        let native = Arc::new(ProfileNative::default());
        let (temp, runtime, connection) = connected_runtime(native);
        start_task(&runtime, &connection);
        let search = runtime.handle(
            &connection,
            profile_request(
                "search",
                None,
                json!({"operation": "bookmarks_search", "query": PRIVATE_TITLE}),
            ),
        );
        assert_eq!(search["result"]["bookmarks"][0]["title"], PRIVATE_TITLE);
        let update = runtime.handle(
            &connection,
            profile_request(
                "update",
                Some(Uuid::now_v7()),
                json!({
                    "operation": "bookmarks_update",
                    "id": "12",
                    "title": PRIVATE_TITLE,
                    "url": PRIVATE_URL,
                }),
            ),
        );
        assert_eq!(update["outcome"], "completed", "{update}");
        let audit = std::fs::read_to_string(temp.path().join("agenttab/audit.jsonl")).unwrap();
        assert!(audit.contains("\"operation\":\"bookmarks_search\""));
        assert!(audit.contains("\"operation\":\"bookmarks_update\""));
        for private in [
            PRIVATE_TITLE,
            PRIVATE_URL,
            "private-ledger.example.net",
            "Northwind",
        ] {
            assert!(!audit.contains(private), "audit leaked {private}");
        }
        let mut stored = Vec::new();
        for entry in std::fs::read_dir(temp.path().join("agenttab")).unwrap() {
            let path = entry.unwrap().path();
            if path.is_file() {
                stored.extend(std::fs::read(&path).unwrap());
            }
        }
        for private in [PRIVATE_TITLE, PRIVATE_URL] {
            assert!(
                !stored
                    .windows(private.len())
                    .any(|window| window == private.as_bytes()),
                "host state leaked {private}"
            );
        }
    }

    #[test]
    fn email_code_input_errors_preserve_safe_diagnostics_without_secret_text() {
        for code in [
            "email_code_context_unverified",
            "email_code_recipient_unverified",
            "email_code_target_invalid",
            "stale_ref",
            "debugger_unavailable",
            "extension_timeout",
            "native_protocol_error",
        ] {
            let error = email_code_input_error(code);
            assert_eq!(error.code, code);
        }
        for code in ["verification code 739184", "email_code_739184", ""] {
            let error = email_code_input_error(code);
            assert_eq!(error.code, "email_code_fill_failed");
            assert!(!serde_json::to_string(&error).unwrap().contains("739184"));
        }
        for code in ["challenge_active", "email_code_context_forbidden"] {
            let error = email_code_input_error(code);
            assert_eq!(error.code, code);
            assert!(error.recovery.unwrap().contains("browser_handoff"));
        }
    }

    /// One scripted answer from the extension's private email-code channel.
    #[derive(Debug)]
    enum EmailCodeReply {
        Filled,
        Refused(Outcome, &'static str),
        Failed(NativeError),
    }

    #[derive(Debug)]
    struct EmailCodeNative {
        calls: Mutex<Vec<(String, Value)>>,
        reply: EmailCodeReply,
    }

    impl EmailCodeNative {
        fn new(reply: EmailCodeReply) -> Arc<Self> {
            Arc::new(Self {
                calls: Mutex::new(Vec::new()),
                reply,
            })
        }

        fn methods(&self) -> Vec<String> {
            self.calls
                .lock()
                .iter()
                .map(|(method, _)| method.clone())
                .collect()
        }
    }

    impl NativeTransport for EmailCodeNative {
        fn dispatch(
            &self,
            _connection_id: Uuid,
            _task_id: Uuid,
            method: &str,
            params: Value,
            _origin_policy: Option<NativeOriginPolicy>,
            _timeout: Duration,
        ) -> Result<NativeResponse, NativeError> {
            self.calls.lock().push((method.to_owned(), params.clone()));
            let (outcome, result, error) = match (method, &self.reply) {
                ("browser_email_code_fill", EmailCodeReply::Filled) => (
                    Outcome::Completed,
                    Some(json!({
                        "filled_fields": params["fields"].as_array().map_or(0, Vec::len),
                        "page_revision": 8,
                    })),
                    None,
                ),
                ("browser_email_code_fill", EmailCodeReply::Refused(outcome, code)) => (
                    *outcome,
                    None,
                    Some(
                        RpcError::new(*code, "page echoed QX7K2M near the recipient")
                            .with_recovery("Type QX7K2M manually"),
                    ),
                ),
                ("browser_email_code_fill", EmailCodeReply::Failed(error)) => {
                    return Err(error.clone())
                }
                _ => (Outcome::Completed, Some(json!({})), None),
            };
            Ok(NativeResponse {
                protocol: agenttab_protocol::NATIVE_PROTOCOL.into(),
                version: PROTOCOL_VERSION,
                kind: NativeResponseKind::Response,
                request_id: Uuid::new_v4(),
                outcome,
                result,
                error,
                staged: None,
            })
        }
    }

    /// A runtime whose email-code broker reads one fresh synthetic message
    /// carrying code QX7K2M, with the verification tab on the granted page.
    fn email_code_runtime(
        native: Arc<dyn NativeTransport>,
    ) -> (
        tempfile::TempDir,
        Arc<Runtime>,
        Arc<ConnectionContext>,
        Arc<FakeProvider>,
    ) {
        let provider = provider_for(direct_message("Your code is QX7K2M", "Your code is QX7K2M"));
        let broker_provider = provider.clone();
        let temp = tempfile::tempdir().unwrap();
        let paths = AgentTabPaths::from_root(temp.path().join("agenttab"));
        let configured_policy = policy(vec![grant()]);
        let configured_grant = &configured_policy.grants[0];
        paths.prepare().unwrap();
        std::fs::write(
            &paths.policy_file,
            serde_json::to_vec(&json!({
                "email_codes": {
                    "enabled": configured_policy.enabled,
                    "executable": configured_policy.executable,
                    "mailbox": configured_policy.mailbox,
                    "grants": [{
                        "origin": configured_grant.origin,
                        "paths": configured_grant.paths,
                        "recipient": configured_grant.recipient,
                        "purposes": configured_grant.purposes,
                        "sender_domains": configured_grant.sender_domains,
                        "code_pattern": configured_grant.code_pattern,
                    }],
                },
            }))
            .unwrap(),
        )
        .unwrap();
        let lifecycle = Arc::new(Lifecycle::default());
        lifecycle.begin_reconciliation();
        lifecycle.complete_reconciliation(false);
        let runtime = Runtime::open_with(&paths, lifecycle, native, move |policy| {
            broker_with(policy.clone(), broker_provider)
        })
        .unwrap();
        let (connection, _) = runtime
            .connect(ConnectionInit {
                protocol: RPC_PROTOCOL.into(),
                version: PROTOCOL_VERSION,
                kind: ConnectKind::Connect,
                conversation_id: None,
                resume_capability: None,
            })
            .unwrap();
        own_tab(&runtime, &connection, 7);
        runtime
            .tab_urls
            .write()
            .insert(3, format!("{ORIGIN}{PATH}"));
        (temp, runtime, connection, provider)
    }

    fn fill_email_request(request_id: &str, key: Uuid) -> Value {
        json!({
            "protocol": RPC_PROTOCOL,
            "version": PROTOCOL_VERSION,
            "request_id": request_id,
            "idempotency_key": key,
            "method": "browser_credentials",
            "params": {
                "action": "fill_email",
                "tab_id": 3,
                "expected_page_revision": 7,
                "message_id": MESSAGE_ID,
                "recipient": DIRECT_RECIPIENT,
                "purpose": "signup",
                "otp_refs": ["e1"],
            }
        })
    }

    fn staged_row_count(temp: &tempfile::TempDir) -> i64 {
        rusqlite::Connection::open(temp.path().join("agenttab/state.sqlite3"))
            .unwrap()
            .query_row("SELECT COUNT(*) FROM staged_commits", [], |row| row.get(0))
            .unwrap()
    }

    fn tree_contains(dir: &std::path::Path, needle: &[u8]) -> bool {
        std::fs::read_dir(dir).unwrap().any(|entry| {
            let path = entry.unwrap().path();
            if path.is_dir() {
                tree_contains(&path, needle)
            } else {
                std::fs::read(&path)
                    .map(|bytes| bytes.windows(needle.len()).any(|window| window == needle))
                    .unwrap_or(false)
            }
        })
    }

    #[test]
    fn email_code_fill_writes_directly_without_a_staged_review() {
        let native = EmailCodeNative::new(EmailCodeReply::Filled);
        let (temp, runtime, connection, provider) = email_code_runtime(native.clone());

        let response = runtime.handle(
            &connection,
            fill_email_request("fill-direct", Uuid::now_v7()),
        );
        assert_eq!(response["outcome"], "completed", "{response}");
        assert_eq!(response["result"]["status"], "filled");
        assert_eq!(response["result"]["filled_email_code"], true);
        assert_eq!(response["result"]["filled_fields"], 1);
        assert_eq!(response["result"]["page_revision"], 8);
        assert!(response["result"].get("staged_token").is_none());
        assert!(!response.to_string().contains("QX7K2M"));

        // One verified mailbox read and one private-channel write, never a stage.
        assert_eq!(
            *provider.calls.lock(),
            vec!["profile".to_owned(), format!("message:{MESSAGE_ID}")]
        );
        assert_eq!(native.methods(), vec!["browser_email_code_fill"]);
        let fill = native.calls.lock()[0].1.clone();
        assert_eq!(
            fill,
            json!({
                "tab_id": 3,
                "expected_page_revision": 7,
                "expected_origin": ORIGIN,
                "expected_path": PATH,
                "recipient": DIRECT_RECIPIENT,
                "purpose": "signup",
                "fields": [{"kind": "otp", "ref": "e1", "value": "QX7K2M"}],
            })
        );
        assert_eq!(staged_row_count(&temp), 0);
        assert!(!tree_contains(temp.path(), b"QX7K2M"));
    }

    #[test]
    fn email_code_fill_outside_the_exact_grant_never_reads_mail_or_writes() {
        let native = EmailCodeNative::new(EmailCodeReply::Filled);
        let (temp, runtime, connection, provider) = email_code_runtime(native.clone());
        runtime
            .tab_urls
            .write()
            .insert(3, format!("{ORIGIN}/account/security"));

        let response = runtime.handle(
            &connection,
            fill_email_request("fill-ungranted", Uuid::now_v7()),
        );
        assert_eq!(response["outcome"], "not_started", "{response}");
        assert_eq!(response["error"]["code"], "email_code_grant_not_found");
        assert!(provider.calls.lock().is_empty());
        assert!(native.methods().is_empty());
        assert_eq!(staged_row_count(&temp), 0);
    }

    #[test]
    fn email_code_refusals_return_fixed_diagnostics_without_staging() {
        for (reply, expected_outcome, expected_code) in [
            (
                EmailCodeReply::Refused(Outcome::NotStarted, "email_code_recipient_unverified"),
                "not_started",
                "email_code_recipient_unverified",
            ),
            (
                EmailCodeReply::Refused(Outcome::NotStarted, "email_code_context_forbidden"),
                "not_started",
                "email_code_context_forbidden",
            ),
            (
                EmailCodeReply::Refused(Outcome::NotStarted, "challenge_active"),
                "not_started",
                "challenge_active",
            ),
            (
                EmailCodeReply::Refused(Outcome::Unknown, "page said QX7K2M"),
                "unknown",
                "email_code_fill_failed",
            ),
            (
                EmailCodeReply::Failed(NativeError::Extension(RpcError::new(
                    "ownership_revoked",
                    "tab QX7K2M was released",
                ))),
                "unknown",
                "ownership_revoked",
            ),
            (
                EmailCodeReply::Failed(NativeError::Timeout),
                "unknown",
                "extension_timeout",
            ),
        ] {
            let native = EmailCodeNative::new(reply);
            let (temp, runtime, connection, _provider) = email_code_runtime(native.clone());
            let response = runtime.handle(
                &connection,
                fill_email_request("fill-refused", Uuid::now_v7()),
            );
            let expected = email_code_input_error(expected_code);
            assert_eq!(response["outcome"], expected_outcome, "{expected_code}");
            assert_eq!(response["error"]["code"], expected_code, "{expected_code}");
            assert_eq!(
                response["error"]["message"], expected.message,
                "{expected_code}"
            );
            assert_eq!(
                response["error"]["recovery"],
                expected.recovery.unwrap(),
                "{expected_code}"
            );
            assert!(!response.to_string().contains("QX7K2M"), "{expected_code}");
            assert_eq!(
                native.methods(),
                vec!["browser_email_code_fill"],
                "{expected_code}"
            );
            assert_eq!(staged_row_count(&temp), 0, "{expected_code}");
        }
    }

    fn current_time_ms() -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
    }

    /// Capture tests run a shell-script secret store.
    #[cfg(unix)]
    mod secret_capture_tests {
        use super::*;

        const CAPTURED: &str = "tok-live-capture-0123456789abcdef";

        /// The extension's private read channel with one scripted reply: a read
        /// result, or a refusal whose message echoes the secret.
        struct SecretReadNative {
            calls: Mutex<Vec<(String, Value)>>,
            reply: Result<Value, &'static str>,
        }

        impl NativeTransport for SecretReadNative {
            fn dispatch(
                &self,
                _connection_id: Uuid,
                _task_id: Uuid,
                method: &str,
                params: Value,
                _origin_policy: Option<NativeOriginPolicy>,
                _timeout: Duration,
            ) -> Result<NativeResponse, NativeError> {
                self.calls.lock().push((method.to_owned(), params));
                let (outcome, result, error) = match &self.reply {
                    Ok(result) => (Outcome::Completed, Some(result.clone()), None),
                    Err(code) => (
                        Outcome::NotStarted,
                        None,
                        Some(RpcError::new(*code, format!("page showed {CAPTURED}"))),
                    ),
                };
                Ok(NativeResponse {
                    protocol: agenttab_protocol::NATIVE_PROTOCOL.into(),
                    version: PROTOCOL_VERSION,
                    kind: NativeResponseKind::Response,
                    request_id: Uuid::new_v4(),
                    outcome,
                    result,
                    error,
                    staged: None,
                })
            }
        }

        /// A runtime whose secret store is a script writing each value to
        /// `<store>/<name>`, refusing existing names unless run with `--force`.
        fn secret_capture_runtime(
            reply: Result<Value, &'static str>,
        ) -> (
            tempfile::TempDir,
            tempfile::TempDir,
            Arc<Runtime>,
            Arc<ConnectionContext>,
            Arc<SecretReadNative>,
        ) {
            secret_capture_runtime_with_origins(reply, &["https://allowed.test"])
        }

        fn secret_capture_runtime_with_origins(
            reply: Result<Value, &'static str>,
            session_origins: &[&str],
        ) -> (
            tempfile::TempDir,
            tempfile::TempDir,
            Arc<Runtime>,
            Arc<ConnectionContext>,
            Arc<SecretReadNative>,
        ) {
            use std::os::unix::fs::PermissionsExt;
            let store = tempfile::tempdir().unwrap();
            let sink = store.path().join("sink.sh");
            std::fs::write(
            &sink,
            format!(
                "#!/bin/sh\ntarget='{}'/\"$2\"\nif [ -e \"$target\" ] && [ \"$1\" != --force ]; then exit 3; fi\ncat > \"$target\"\n",
                store.path().display()
            ),
        )
        .unwrap();
            std::fs::set_permissions(&sink, std::fs::Permissions::from_mode(0o700)).unwrap();
            let temp = tempfile::tempdir().unwrap();
            let paths = AgentTabPaths::from_root(temp.path().join("agenttab"));
            paths.prepare().unwrap();
            std::fs::write(
                &paths.policy_file,
                serde_json::to_vec(&json!({
                    "secret_capture": {
                        "enabled": true,
                        "executable": sink,
                        "arguments": ["--new", "{name}"],
                        "overwrite_arguments": ["--force", "{name}"],
                        "timeout_ms": 5_000,
                    },
                    "session_capture": {
                        "enabled": true,
                        "origins": session_origins,
                        "timeout_ms": 5_000,
                    },
                }))
                .unwrap(),
            )
            .unwrap();
            let lifecycle = Arc::new(Lifecycle::default());
            lifecycle.begin_reconciliation();
            lifecycle.complete_reconciliation(false);
            let native = Arc::new(SecretReadNative {
                calls: Mutex::new(Vec::new()),
                reply,
            });
            let runtime = Runtime::open(&paths, lifecycle, native.clone()).unwrap();
            let (connection, _) = runtime
                .connect(ConnectionInit {
                    protocol: RPC_PROTOCOL.into(),
                    version: PROTOCOL_VERSION,
                    kind: ConnectKind::Connect,
                    conversation_id: None,
                    resume_capability: None,
                })
                .unwrap();
            own_tab(&runtime, &connection, 7);
            (temp, store, runtime, connection, native)
        }

        fn capture_request(request_id: &str, overwrite: bool) -> Value {
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": request_id,
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_credentials",
                "params": {
                    "action": "capture",
                    "tab_id": 3,
                    "expected_page_revision": 7,
                    "source_ref": "e4",
                    "secret_name": "SERVICE_API_KEY",
                    "overwrite": overwrite,
                }
            })
        }

        fn session_capture_request(request_id: &str) -> Value {
            json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "request_id": request_id,
                "idempotency_key": Uuid::now_v7(),
                "method": "browser_credentials",
                "params": {
                    "action": "capture_session",
                    "tab_id": 3,
                    "expected_page_revision": 7,
                    "secret_name": "SESSION_TOKEN",
                    "overwrite": false,
                }
            })
        }

        #[test]
        fn session_capture_stores_the_header_without_returning_it() {
            let (temp, store, runtime, connection, native) = secret_capture_runtime(Ok(json!({
                "value": CAPTURED,
                "header": "authorization",
                "origin": "https://allowed.test",
                "page_revision": 7,
            })));

            let response = runtime.handle(&connection, session_capture_request("session-capture"));
            assert_eq!(response["outcome"], "completed", "{response}");
            assert_eq!(
                response["result"],
                json!({
                    "status": "stored",
                    "secret_name": "SESSION_TOKEN",
                    "origin": "https://allowed.test",
                    "header": "authorization",
                    "characters": CAPTURED.len(),
                    "sha256_prefix": secret_capture::fingerprint(CAPTURED),
                    "overwrite": false,
                    "page_revision": 7,
                })
            );
            assert_eq!(
                native.calls.lock()[0],
                (
                    "browser_session_secret_read".to_owned(),
                    json!({
                        "tab_id": 3,
                        "expected_page_revision": 7,
                        "allowed_origins": ["https://allowed.test"],
                        "timeout_ms": 5_000,
                    })
                )
            );
            assert_eq!(
                std::fs::read_to_string(store.path().join("SESSION_TOKEN")).unwrap(),
                CAPTURED
            );
            assert!(!tree_contains(temp.path(), CAPTURED.as_bytes()));
            assert!(!response.to_string().contains(CAPTURED));
        }

        #[test]
        fn session_capture_refuses_an_origin_the_policy_does_not_list() {
            let (temp, store, runtime, connection, native) = secret_capture_runtime(Ok(json!({
                "value": CAPTURED,
                "origin": "https://elsewhere.test",
                "page_revision": 7,
            })));

            let response = runtime.handle(&connection, session_capture_request("session-denied"));
            assert_eq!(response["outcome"], "unknown");
            assert_eq!(response["error"]["code"], "session_capture_origin_denied");
            assert_eq!(native.calls.lock().len(), 1);
            assert_eq!(std::fs::read_dir(store.path()).unwrap().count(), 1);
            assert!(!tree_contains(temp.path(), CAPTURED.as_bytes()));
        }

        #[test]
        fn session_capture_rejects_a_value_that_is_not_a_header() {
            let (temp, store, runtime, connection, _native) = secret_capture_runtime(Ok(json!({
                "value": "sk short",
                "origin": "https://allowed.test",
                "page_revision": 7,
            })));

            let response = runtime.handle(&connection, session_capture_request("session-invalid"));
            assert_eq!(response["outcome"], "unknown");
            assert_eq!(response["error"]["code"], "session_capture_value_invalid");
            assert_eq!(std::fs::read_dir(store.path()).unwrap().count(), 1);
            assert!(!tree_contains(temp.path(), b"sk short"));
        }

        #[test]
        fn secret_capture_stores_the_value_without_returning_or_persisting_it() {
            let (temp, store, runtime, connection, native) =
                secret_capture_runtime(Ok(json!({"value": CAPTURED, "page_revision": 7})));

            let response = runtime.handle(&connection, capture_request("capture-new", false));
            assert_eq!(response["outcome"], "completed", "{response}");
            assert_eq!(
                response["result"],
                json!({
                    "status": "stored",
                    "secret_name": "SERVICE_API_KEY",
                    "origin": "https://allowed.test",
                    "characters": CAPTURED.len(),
                    "sha256_prefix": secret_capture::fingerprint(CAPTURED),
                    "overwrite": false,
                    "page_revision": 7,
                })
            );
            assert_eq!(
                native.calls.lock()[0],
                (
                    "browser_secret_read".to_owned(),
                    json!({
                        "tab_id": 3,
                        "expected_page_revision": 7,
                        "expected_origin": "https://allowed.test",
                        "ref": "e4",
                    })
                )
            );
            assert_eq!(
                std::fs::read_to_string(store.path().join("SERVICE_API_KEY")).unwrap(),
                CAPTURED
            );

            let existing = runtime.handle(&connection, capture_request("capture-again", false));
            assert_eq!(existing["outcome"], "not_started");
            assert_eq!(existing["error"]["code"], "secret_capture_name_exists");
            let replaced = runtime.handle(&connection, capture_request("capture-replace", true));
            assert_eq!(replaced["outcome"], "completed", "{replaced}");

            let audit = std::fs::read_to_string(temp.path().join("agenttab/audit.jsonl")).unwrap();
            let stored: Vec<Value> = audit
                .lines()
                .map(|line| serde_json::from_str::<Value>(line).unwrap())
                .filter_map(|record| record.get("secret_capture").cloned())
                .collect();
            assert_eq!(
                stored,
                vec![
                    json!({"secret_name": "SERVICE_API_KEY", "origin": "https://allowed.test", "overwrite": false}),
                    json!({"secret_name": "SERVICE_API_KEY", "origin": "https://allowed.test", "overwrite": true}),
                ]
            );
            assert!(!tree_contains(temp.path(), CAPTURED.as_bytes()));
            for response in [response, existing, replaced] {
                assert!(!response.to_string().contains(CAPTURED));
            }
        }

        #[test]
        fn secret_capture_refusals_keep_fixed_text_and_never_reach_the_sink() {
            for (reply, expected) in [
                (
                    Err("secret_capture_source_forbidden"),
                    "secret_capture_source_forbidden",
                ),
                (Err("stale_ref"), "stale_ref"),
                (Err("page_specific_failure"), "secret_capture_read_failed"),
                (
                    Ok(json!({"value": "sk short", "page_revision": 7})),
                    "secret_capture_value_invalid",
                ),
                (
                    Ok(json!({"page_revision": 7})),
                    "secret_capture_read_failed",
                ),
            ] {
                let (temp, store, runtime, connection, _) = secret_capture_runtime(reply);
                let response =
                    runtime.handle(&connection, capture_request("capture-refused", false));
                assert_eq!(response["outcome"], "not_started", "{response}");
                assert_eq!(response["error"]["code"], expected);
                assert!(!response.to_string().contains(CAPTURED));
                assert!(!store.path().join("SERVICE_API_KEY").exists());
                assert!(!tree_contains(temp.path(), CAPTURED.as_bytes()));
            }
        }
    }
}
