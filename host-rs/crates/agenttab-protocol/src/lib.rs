use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{Map, Value};
use std::io::{self, Read, Write};
use thiserror::Error;
use uuid::Uuid;

pub const RPC_PROTOCOL: &str = "agenttab.rpc";
pub const NATIVE_PROTOCOL: &str = "agenttab.native";
pub const PROTOCOL_VERSION: u16 = 1;
pub const CLIENT_TO_HOST_MAX_BYTES: usize = 1024 * 1024;
pub const HOST_TO_CLIENT_MAX_BYTES: usize = 1024 * 1024;
pub const HOST_TO_EXTENSION_MAX_BYTES: usize = 1024 * 1024;
pub const EXTENSION_TO_HOST_MAX_BYTES: usize = 64 * 1024 * 1024;

const MAX_URL_CHARS: usize = 2_048;
const MAX_SELECTOR_CHARS: usize = 2_048;
const MAX_REF_CHARS: usize = 256;
const MAX_ACTIONS: usize = 64;
const MAX_ACTION_TEXT_CHARS: usize = 2_048;
const MAX_KEEP_TAB_IDS: usize = 256;
const MAX_ACTION_VALUE_CHARS: usize = 2_048;
const MAX_UPLOAD_FILES: usize = 4;
const MAX_UPLOAD_PATH_CHARS: usize = 512;
const MAX_WAIT_CONDITION_CHARS: usize = 2_048;
const MAX_FRAME_ID_CHARS: usize = 256;
const MAX_DOWNLOAD_CURSOR_CHARS: usize = 256;
const MAX_DIALOG_PROMPT_CHARS: usize = 4_096;
const MAX_HANDOFF_PROMPT_CHARS: usize = 2_000;
const MAX_HANDOFF_COMPLETION_CHARS: usize = 2_048;
const MAX_ACT_INTENT_CHARS: usize = 120;
const MAX_STAGED_TOKEN_CHARS: usize = 256;
const MAX_RESUME_CAPABILITY_CHARS: usize = 64;
const MAX_DEVELOPER_PARAMS: usize = 16;
const MAX_DEVELOPER_PARAM_KEY_CHARS: usize = 64;
const MAX_DEVELOPER_VALUE_CHARS: usize = 512;
const MAX_DEVELOPER_ARRAY_ITEMS: usize = 16;
const MAX_EMAIL_MESSAGE_ID_CHARS: usize = 128;
const MIN_EMAIL_ADDRESS_CHARS: usize = 3;
const MAX_EMAIL_ADDRESS_CHARS: usize = 320;
const MAX_EMAIL_LOCAL_PART_CHARS: usize = 64;
const MAX_EMAIL_DOMAIN_CHARS: usize = 255;
const MAX_EMAIL_CODE_REFS: usize = 12;
const EMAIL_CODE_PURPOSES: [&str; 2] = ["signup", "email_sign_in"];
const MAX_SECRET_NAME_CHARS: usize = 128;

pub const RPC_SCHEMA_ASSETS: &[(&str, &str)] = &[
    (
        "request",
        include_str!("../../../../schemas/rpc/v1/request.schema.json"),
    ),
    (
        "response",
        include_str!("../../../../schemas/rpc/v1/response.schema.json"),
    ),
    (
        "connection",
        include_str!("../../../../schemas/rpc/v1/connection.schema.json"),
    ),
    (
        "status",
        include_str!("../../../../schemas/rpc/v1/status.schema.json"),
    ),
    (
        "agenttab_finish",
        include_str!("../../../../schemas/rpc/v1/agenttab-finish.schema.json"),
    ),
    (
        "browser_open",
        include_str!("../../../../schemas/rpc/v1/browser-open.schema.json"),
    ),
    (
        "browser_snapshot",
        include_str!("../../../../schemas/rpc/v1/browser-snapshot.schema.json"),
    ),
    (
        "browser_act",
        include_str!("../../../../schemas/rpc/v1/browser-act.schema.json"),
    ),
    (
        "browser_wait",
        include_str!("../../../../schemas/rpc/v1/browser-wait.schema.json"),
    ),
    (
        "browser_tabs",
        include_str!("../../../../schemas/rpc/v1/browser-tabs.schema.json"),
    ),
    (
        "browser_handoff",
        include_str!("../../../../schemas/rpc/v1/browser-handoff.schema.json"),
    ),
    (
        "browser_commit",
        include_str!("../../../../schemas/rpc/v1/browser-commit.schema.json"),
    ),
    (
        "browser_credentials",
        include_str!("../../../../schemas/rpc/v1/browser-credentials.schema.json"),
    ),
    (
        "browser_profile",
        include_str!("../../../../schemas/rpc/v1/browser-profile.schema.json"),
    ),
    (
        "browser_developer",
        include_str!("../../../../schemas/rpc/v1/browser-developer.schema.json"),
    ),
];

pub const NATIVE_SCHEMA: &str = include_str!("../../../../schemas/native/v1/message.schema.json");

#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("I/O error: {0}")]
    Io(#[from] io::Error),
    #[error("invalid JSON: {0}")]
    Json(#[from] serde_json::Error),
    #[error("declared frame length {declared} exceeds limit {limit}")]
    Oversize { declared: usize, limit: usize },
    #[error("unsupported protocol {protocol:?} version {version}")]
    UnsupportedProtocol { protocol: String, version: u16 },
    #[error("request_id must contain 1 to 128 characters")]
    InvalidRequestId,
    #[error("method {0} requires a UUIDv7 idempotency_key")]
    MissingIdempotencyKey(RpcMethod),
    #[error("idempotency_key must be UUIDv7")]
    InvalidIdempotencyKey,
    #[error("invalid {method} parameters: {source}")]
    InvalidParams {
        method: RpcMethod,
        source: serde_json::Error,
    },
    #[error("invalid {method} parameters: {message}")]
    InvalidParamConstraint { method: RpcMethod, message: String },
    #[error("invalid connection negotiation: {0}")]
    InvalidConnection(String),
    #[error("native response outcome, payload, and staged-operation branches disagree")]
    InvalidNativeResponse,
    #[error("invalid native message: {0}")]
    InvalidNativeMessage(String),
    #[error("invalid native event payload: {0}")]
    InvalidNativeEvent(String),
}

pub fn read_frame<R: Read>(reader: &mut R, limit: usize) -> Result<Option<Value>, ProtocolError> {
    let mut header = [0_u8; 4];
    if !read_exact_or_eof(reader, &mut header)? {
        return Ok(None);
    }
    let declared = u32::from_le_bytes(header) as usize;
    if declared > limit {
        return Err(ProtocolError::Oversize { declared, limit });
    }
    let mut payload = vec![0_u8; declared];
    reader.read_exact(&mut payload)?;
    Ok(Some(serde_json::from_slice(&payload)?))
}

pub fn write_frame<W: Write>(
    writer: &mut W,
    value: &Value,
    limit: usize,
) -> Result<(), ProtocolError> {
    let payload = serde_json::to_vec(value)?;
    if payload.len() > limit || payload.len() > u32::MAX as usize {
        return Err(ProtocolError::Oversize {
            declared: payload.len(),
            limit,
        });
    }
    writer.write_all(&(payload.len() as u32).to_le_bytes())?;
    writer.write_all(&payload)?;
    writer.flush()?;
    Ok(())
}

fn read_exact_or_eof<R: Read>(reader: &mut R, buffer: &mut [u8]) -> io::Result<bool> {
    let mut offset = 0;
    while offset < buffer.len() {
        match reader.read(&mut buffer[offset..])? {
            0 if offset == 0 => return Ok(false),
            0 => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "partial frame header",
                ))
            }
            count => offset += count,
        }
    }
    Ok(true)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RpcMethod {
    BrowserOpen,
    BrowserSnapshot,
    BrowserAct,
    BrowserWait,
    BrowserTabs,
    BrowserHandoff,
    BrowserCommit,
    BrowserCredentials,
    BrowserProfile,
    #[serde(rename = "agenttab.status")]
    AgenttabStatus,
    #[serde(rename = "agenttab.finish")]
    AgenttabFinish,
    #[serde(rename = "agenttab.close")]
    AgenttabClose,
    BrowserDeveloper,
}

impl RpcMethod {
    pub fn is_mutation(self) -> bool {
        matches!(
            self,
            Self::BrowserOpen
                | Self::BrowserAct
                | Self::BrowserHandoff
                | Self::BrowserCommit
                | Self::BrowserCredentials
                | Self::BrowserDeveloper
        )
    }
}

impl std::fmt::Display for RpcMethod {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let value = serde_json::to_value(self).map_err(|_| std::fmt::Error)?;
        formatter.write_str(value.as_str().ok_or(std::fmt::Error)?)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RpcRequest {
    pub protocol: String,
    pub version: u16,
    pub request_id: String,
    #[serde(default)]
    pub idempotency_key: Option<Uuid>,
    pub method: RpcMethod,
    pub params: Value,
}

impl RpcRequest {
    pub fn parse(value: Value) -> Result<(Self, MethodParams), ProtocolError> {
        validate_serialized_request_limit(&value)?;
        let explicit_null_idempotency = value.get("idempotency_key").is_some_and(Value::is_null);
        let request: Self = serde_json::from_value(value)?;
        if request.protocol != RPC_PROTOCOL || request.version != PROTOCOL_VERSION {
            return Err(ProtocolError::UnsupportedProtocol {
                protocol: request.protocol.clone(),
                version: request.version,
            });
        }
        if explicit_null_idempotency {
            return Err(ProtocolError::InvalidParamConstraint {
                method: request.method,
                message: "idempotency_key must be omitted rather than null".into(),
            });
        }
        if request.method != RpcMethod::BrowserDeveloper && contains_null(&request.params) {
            return Err(ProtocolError::InvalidParamConstraint {
                method: request.method,
                message: "explicit null is not valid in Standard RPC parameters".into(),
            });
        }
        if request.request_id.is_empty() || request.request_id.chars().count() > 128 {
            return Err(ProtocolError::InvalidRequestId);
        }
        if request.method.is_mutation()
            || params_require_idempotency(request.method, &request.params)
        {
            let key = request
                .idempotency_key
                .ok_or(ProtocolError::MissingIdempotencyKey(request.method))?;
            if key.get_version_num() != 7 {
                return Err(ProtocolError::InvalidIdempotencyKey);
            }
        }
        let params = MethodParams::parse(request.method, request.params.clone())?;
        if request.method == RpcMethod::BrowserProfile
            && !params.requires_idempotency()
            && request.idempotency_key.is_some()
        {
            return Err(ProtocolError::InvalidParamConstraint {
                method: request.method,
                message: "idempotency_key is accepted only for mutating operations".into(),
            });
        }
        Ok((request, params))
    }
}

fn params_require_idempotency(method: RpcMethod, params: &Value) -> bool {
    method == RpcMethod::BrowserProfile
        && params
            .get("operation")
            .and_then(Value::as_str)
            .is_some_and(|operation| PROFILE_WRITE_OPERATIONS.contains(&operation))
}

/// `browser_profile` operations that change profile state and therefore require an idempotency key.
pub const PROFILE_WRITE_OPERATIONS: &[&str] = &[
    "bookmarks_update",
    "bookmarks_create",
    "bookmarks_move",
    "bookmarks_remove",
    "sessions_restore",
    "downloads_cancel",
    "downloads_pause",
    "downloads_resume",
];

fn validate_serialized_request_limit(value: &Value) -> Result<(), ProtocolError> {
    let encoded = serde_json::to_vec(value)?;
    if encoded.len() > CLIENT_TO_HOST_MAX_BYTES {
        return Err(ProtocolError::Oversize {
            declared: encoded.len(),
            limit: CLIENT_TO_HOST_MAX_BYTES,
        });
    }
    Ok(())
}

fn contains_null(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::Array(values) => values.iter().any(contains_null),
        Value::Object(values) => values.values().any(contains_null),
        _ => false,
    }
}

fn decode_params<T: DeserializeOwned>(method: RpcMethod, value: Value) -> Result<T, ProtocolError> {
    serde_json::from_value(value).map_err(|source| ProtocolError::InvalidParams { method, source })
}

#[derive(Debug, Clone)]
pub enum MethodParams {
    Open(BrowserOpenParams),
    Snapshot(BrowserSnapshotParams),
    Act(BrowserActParams),
    Wait(BrowserWaitParams),
    Tabs(BrowserTabsParams),
    Handoff(BrowserHandoffParams),
    Credentials(BrowserCredentialsParams),
    Profile(BrowserProfileParams),
    Commit(BrowserCommitParams),
    Status(BrowserTabsParams),
    Finish(AgenttabFinishParams),
    Close(BrowserTabsParams),
    Developer(BrowserDeveloperParams),
}

impl MethodParams {
    fn parse(method: RpcMethod, value: Value) -> Result<Self, ProtocolError> {
        let params = match method {
            RpcMethod::BrowserOpen => Self::Open(decode_params(method, value)?),
            RpcMethod::BrowserSnapshot => Self::Snapshot(decode_params(method, value)?),
            RpcMethod::BrowserAct => Self::Act(decode_params(method, value)?),
            RpcMethod::BrowserWait => Self::Wait(decode_params(method, value)?),
            RpcMethod::BrowserTabs => Self::Tabs(decode_params(method, value)?),
            RpcMethod::BrowserHandoff => Self::Handoff(decode_params(method, value)?),
            RpcMethod::BrowserCredentials => Self::Credentials(decode_params(method, value)?),
            RpcMethod::BrowserProfile => Self::Profile(decode_params(method, value)?),
            RpcMethod::BrowserCommit => Self::Commit(decode_params(method, value)?),
            RpcMethod::AgenttabStatus => Self::Status(decode_params(method, value)?),
            RpcMethod::AgenttabFinish => Self::Finish(decode_params(method, value)?),
            RpcMethod::AgenttabClose => Self::Close(decode_params(method, value)?),
            RpcMethod::BrowserDeveloper => Self::Developer(decode_params(method, value)?),
        };
        params.validate(method)?;
        Ok(params)
    }

    pub fn value(&self) -> Value {
        match self {
            Self::Open(value) => serde_json::to_value(value),
            Self::Snapshot(value) => serde_json::to_value(value),
            Self::Act(value) => serde_json::to_value(value),
            Self::Wait(value) => serde_json::to_value(value),
            Self::Tabs(value) => serde_json::to_value(value),
            Self::Handoff(value) => serde_json::to_value(value),
            Self::Credentials(value) => serde_json::to_value(value),
            Self::Profile(value) => serde_json::to_value(value),
            Self::Commit(value) => serde_json::to_value(value),
            Self::Status(value) => serde_json::to_value(value),
            Self::Finish(value) => serde_json::to_value(value),
            Self::Close(value) => serde_json::to_value(value),
            Self::Developer(value) => serde_json::to_value(value),
        }
        .expect("typed protocol parameters serialize")
    }

    /// True when the parsed parameters describe a state-changing operation of a
    /// method that is not a mutation as a whole.
    pub fn requires_idempotency(&self) -> bool {
        matches!(self, Self::Profile(params) if params.is_write())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserOpenPlacement {
    #[default]
    Task,
    NewWindow,
}

impl BrowserOpenPlacement {
    fn is_task(&self) -> bool {
        matches!(self, Self::Task)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub enum BrowserOpenParams {
    Create {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
        #[serde(default = "default_true")]
        background: bool,
        #[serde(default, skip_serializing_if = "BrowserOpenPlacement::is_task")]
        placement: BrowserOpenPlacement,
    },
    AdoptActive,
    Reattach {
        tab_id: u64,
    },
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AccessibilityQuery {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

// Serde's derived struct visitor also accepts sequences; the wire query must be an object.
fn deserialize_accessibility_query<'de, D>(
    deserializer: D,
) -> Result<Option<AccessibilityQuery>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct QueryObject;
    impl<'de> serde::de::Visitor<'de> for QueryObject {
        type Value = AccessibilityQuery;

        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str("an accessibility query object")
        }

        fn visit_map<M>(self, map: M) -> Result<Self::Value, M::Error>
        where
            M: serde::de::MapAccess<'de>,
        {
            AccessibilityQuery::deserialize(serde::de::value::MapAccessDeserializer::new(map))
        }
    }
    deserializer.deserialize_map(QueryObject).map(Some)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub enum BrowserSnapshotParams {
    Accessibility {
        tab_id: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        frame_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        root_ref: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_depth: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_nodes: Option<u32>,
        #[serde(
            default,
            deserialize_with = "deserialize_accessibility_query",
            skip_serializing_if = "Option::is_none"
        )]
        query: Option<AccessibilityQuery>,
    },
    Text {
        tab_id: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        frame_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        r#match: Option<SnapshotSelectorMatch>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_bytes: Option<u32>,
    },
    Html {
        tab_id: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        frame_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_bytes: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        r#match: Option<SnapshotSelectorMatch>,
    },
    Screenshot {
        tab_id: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        frame_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
        #[serde(default)]
        full_page: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        format: Option<ScreenshotFormat>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        quality: Option<u8>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_width: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_height: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_bytes: Option<u32>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SnapshotSelectorMatch {
    First,
    Last,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScreenshotFormat {
    Png,
    Jpeg,
    Webp,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BrowserActParams {
    pub tab_id: u64,
    pub expected_page_revision: u64,
    pub actions: Vec<BrowserAction>,
    /// Short agent-authored purpose shown as the agent pointer's caption.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intent: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum BrowserAction {
    Click {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        r#ref: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        frame_id: Option<String>,
        /// Fraction across the selected top-frame element's CSS content box, in [0, 1).
        #[serde(default, skip_serializing_if = "Option::is_none", alias = "x")]
        x: Option<f64>,
        /// Fraction down the selected top-frame element's CSS content box, in [0, 1).
        #[serde(default, skip_serializing_if = "Option::is_none", alias = "y")]
        y: Option<f64>,
        #[serde(default)]
        expect_download: bool,
    },
    Hover {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        r#ref: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        frame_id: Option<String>,
    },
    DoubleClick {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        r#ref: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        frame_id: Option<String>,
        #[serde(default)]
        expect_download: bool,
    },
    ContextClick {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        r#ref: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        frame_id: Option<String>,
        #[serde(default)]
        expect_download: bool,
    },
    Press {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        r#ref: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        frame_id: Option<String>,
        #[serde(default)]
        expect_download: bool,
        key: PressKey,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        modifiers: Vec<PressModifier>,
        /// Opt-in: permit acting on a sensitive (password/OTP/card) field.
        #[serde(default)]
        allow_sensitive: bool,
    },
    Type {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        r#ref: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        frame_id: Option<String>,
        text: String,
        /// Opt-in: permit acting on a sensitive (password/OTP/card) field.
        #[serde(default)]
        allow_sensitive: bool,
    },
    Fill {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        r#ref: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        frame_id: Option<String>,
        text: String,
        /// Opt-in: permit acting on a sensitive (password/OTP/card) field.
        #[serde(default)]
        allow_sensitive: bool,
    },
    Select {
        r#ref: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        frame_id: Option<String>,
        value: String,
        /// Opt-in: permit acting on a sensitive (password/OTP/card) field.
        #[serde(default)]
        allow_sensitive: bool,
    },
    Scroll {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        r#ref: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        frame_id: Option<String>,
        delta_x: i64,
        delta_y: i64,
    },
    Drag {
        r#ref: String,
        target_ref: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        frame_id: Option<String>,
    },
    Navigate {
        url: String,
        #[serde(default)]
        expect_download: bool,
    },
    GoBack {
        #[serde(default)]
        expect_download: bool,
    },
    GoForward {
        #[serde(default)]
        expect_download: bool,
    },
    Reload {
        #[serde(default)]
        bypass_cache: bool,
        #[serde(default)]
        expect_download: bool,
    },
    Close,
    Dialog {
        decision: DialogDecision,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt_text: Option<String>,
    },
    UploadFile {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        r#ref: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selector: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        frame_id: Option<String>,
        files: Vec<String>,
    },
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub enum PressKey {
    #[serde(rename = "ArrowUp")]
    ArrowUp,
    #[serde(rename = "ArrowDown")]
    ArrowDown,
    #[serde(rename = "ArrowLeft")]
    ArrowLeft,
    #[serde(rename = "ArrowRight")]
    ArrowRight,
    #[serde(rename = "Enter")]
    Enter,
    #[serde(rename = "Escape")]
    Escape,
    #[serde(rename = "Tab")]
    Tab,
    #[serde(rename = "Home")]
    Home,
    #[serde(rename = "End")]
    End,
    #[serde(rename = "Space")]
    Space,
    #[serde(rename = "Backspace")]
    Backspace,
    #[serde(rename = "Delete")]
    Delete,
    #[serde(rename = "a")]
    A,
    #[serde(rename = "z")]
    Z,
    #[serde(rename = "y")]
    Y,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PressModifier {
    Alt,
    Control,
    Meta,
    Shift,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DialogDecision {
    Accept,
    Dismiss,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BrowserWaitParams {
    pub tab_id: u64,
    pub condition: WaitCondition,
    #[serde(default = "default_wait_timeout")]
    pub timeout_ms: u64,
}

fn default_wait_timeout() -> u64 {
    30_000
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum WaitCondition {
    Load,
    NetworkIdle,
    Download {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after: Option<String>,
    },
    Url {
        value: String,
    },
    Text {
        value: String,
    },
    Selector {
        value: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        state: Option<SelectorWaitState>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        frame_id: Option<String>,
    },
    Value {
        selector: String,
        value: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        frame_id: Option<String>,
    },
    ChallengeCleared {
        challenge_id: String,
    },
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SelectorWaitState {
    Attached,
    Detached,
    Visible,
    Hidden,
    Enabled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BrowserTabsParams {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FinishDisposition {
    Auto,
    Close,
    Keep,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgenttabFinishParams {
    #[serde(default = "default_finish_disposition")]
    pub disposition: FinishDisposition,
    #[serde(default)]
    pub keep_tab_ids: Vec<u64>,
}

fn default_finish_disposition() -> FinishDisposition {
    FinishDisposition::Auto
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum BrowserHandoffParams {
    Request {
        tab_id: u64,
        expected_page_revision: u64,
        prompt: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        completion: Option<HandoffCompletion>,
        /// Reminder expiry. Absent: the notice stays open until resolved, dismissed, or its tab or task ends.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timeout_ms: Option<u64>,
    },
    Status {
        notice_id: String,
    },
    Resolve {
        notice_id: String,
    },
    Dismiss {
        notice_id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum HandoffCompletion {
    Url { value: String },
    Selector { value: String },
    ChallengeCleared { value: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum BrowserCredentialsParams {
    Prepare {
        tab_id: u64,
        expected_page_revision: u64,
    },
    Fill {
        tab_id: u64,
        expected_page_revision: u64,
        credential_token: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        username_ref: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        password_ref: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        otp_ref: Option<String>,
    },
    Next {
        tab_id: u64,
        expected_page_revision: u64,
        credential_token: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        username_ref: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        password_ref: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        otp_ref: Option<String>,
    },
    /// Brokered email verification code. Carries only non-secret routing
    /// metadata; the host resolves the code from the managed mailbox grant.
    FillEmail {
        tab_id: u64,
        expected_page_revision: u64,
        message_id: String,
        recipient: String,
        purpose: String,
        otp_refs: Vec<String>,
    },
    /// Copies one secret the page displays into the owner's configured secret
    /// store. The value crosses only the private extension-to-host channel; the
    /// request names the destination, never the value.
    Capture {
        tab_id: u64,
        expected_page_revision: u64,
        source_ref: String,
        secret_name: String,
        #[serde(default)]
        overwrite: bool,
    },
    /// Copies the `Authorization` header of one same-origin request the tab
    /// makes after a reload into the owner's configured secret store. The
    /// origin is derived from the tab, never from the request, and the value
    /// crosses only the private extension-to-host channel.
    CaptureSession {
        tab_id: u64,
        expected_page_revision: u64,
        secret_name: String,
        #[serde(default)]
        overwrite: bool,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BrowserCommitParams {
    pub staged_token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BrowserDeveloperParams {
    pub action: String,
    pub params: Map<String, Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DownloadStateFilter {
    InProgress,
    Interrupted,
    Complete,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum BrowserProfileParams {
    BookmarksSearch {
        query: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    BookmarksTree {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        folder_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        depth: Option<u32>,
    },
    BookmarksUpdate {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
    },
    BookmarksCreate {
        parent_id: String,
        title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        index: Option<u32>,
    },
    BookmarksMove {
        id: String,
        parent_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        index: Option<u32>,
    },
    BookmarksRemove {
        id: String,
    },
    HistorySearch {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        start_time: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        end_time: Option<f64>,
        limit: u32,
    },
    SessionsRecent {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    SessionsDevices {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    SessionsRestore {
        session_id: String,
    },
    DownloadsSearch {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        query: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        state: Option<DownloadStateFilter>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    DownloadsCancel {
        id: u64,
    },
    DownloadsPause {
        id: u64,
    },
    DownloadsResume {
        id: u64,
    },
}

impl BrowserProfileParams {
    pub fn operation(&self) -> &'static str {
        match self {
            Self::BookmarksSearch { .. } => "bookmarks_search",
            Self::BookmarksTree { .. } => "bookmarks_tree",
            Self::BookmarksUpdate { .. } => "bookmarks_update",
            Self::BookmarksCreate { .. } => "bookmarks_create",
            Self::BookmarksMove { .. } => "bookmarks_move",
            Self::BookmarksRemove { .. } => "bookmarks_remove",
            Self::HistorySearch { .. } => "history_search",
            Self::SessionsRecent { .. } => "sessions_recent",
            Self::SessionsDevices { .. } => "sessions_devices",
            Self::SessionsRestore { .. } => "sessions_restore",
            Self::DownloadsSearch { .. } => "downloads_search",
            Self::DownloadsCancel { .. } => "downloads_cancel",
            Self::DownloadsPause { .. } => "downloads_pause",
            Self::DownloadsResume { .. } => "downloads_resume",
        }
    }

    pub fn is_write(&self) -> bool {
        PROFILE_WRITE_OPERATIONS.contains(&self.operation())
    }

    fn validate(&self, method: RpcMethod) -> Result<(), ProtocolError> {
        match self {
            Self::BookmarksSearch { query, limit } => {
                require_len(method, query, 1, MAX_PROFILE_QUERY_CHARS, "query")?;
                validate_optional_limit(method, *limit, MAX_PROFILE_RESULTS)
            }
            Self::BookmarksTree { folder_id, depth } => {
                if let Some(folder_id) = folder_id {
                    require_bookmark_id(method, folder_id, "folder_id")?;
                }
                require(
                    method,
                    depth.is_none_or(|depth| (1..=MAX_BOOKMARK_TREE_DEPTH).contains(&depth)),
                    format!("depth must be between 1 and {MAX_BOOKMARK_TREE_DEPTH}"),
                )
            }
            Self::BookmarksUpdate { id, title, url } => {
                require_bookmark_id(method, id, "id")?;
                require(
                    method,
                    title.is_some() || url.is_some(),
                    "bookmarks_update requires title or url",
                )?;
                if let Some(title) = title {
                    require_len(method, title, 0, MAX_BOOKMARK_TITLE_CHARS, "title")?;
                }
                if let Some(url) = url {
                    require_bookmark_url(method, url)?;
                }
                Ok(())
            }
            Self::BookmarksCreate {
                parent_id,
                title,
                url,
                index,
            } => {
                require_bookmark_id(method, parent_id, "parent_id")?;
                require_len(method, title, 0, MAX_BOOKMARK_TITLE_CHARS, "title")?;
                if let Some(url) = url {
                    require_bookmark_url(method, url)?;
                }
                validate_bookmark_index(method, *index)
            }
            Self::BookmarksMove {
                id,
                parent_id,
                index,
            } => {
                require_bookmark_id(method, id, "id")?;
                require_bookmark_id(method, parent_id, "parent_id")?;
                validate_bookmark_index(method, *index)
            }
            Self::BookmarksRemove { id } => require_bookmark_id(method, id, "id"),
            Self::HistorySearch {
                text,
                start_time,
                end_time,
                limit,
            } => {
                require_len(method, text, 0, MAX_PROFILE_QUERY_CHARS, "text")?;
                for (name, value) in [("start_time", start_time), ("end_time", end_time)] {
                    require(
                        method,
                        value.is_none_or(|value| value.is_finite() && value >= 0.0),
                        format!("{name} must be a non-negative epoch millisecond value"),
                    )?;
                }
                if let (Some(start), Some(end)) = (start_time, end_time) {
                    require(
                        method,
                        start <= end,
                        "start_time must not be after end_time",
                    )?;
                }
                validate_optional_limit(method, Some(*limit), MAX_PROFILE_RESULTS)
            }
            Self::SessionsRecent { limit } | Self::SessionsDevices { limit } => {
                validate_optional_limit(method, *limit, MAX_SESSION_RESULTS)
            }
            Self::SessionsRestore { session_id } => {
                require_len(method, session_id, 1, MAX_REF_CHARS, "session_id")?;
                require(
                    method,
                    !session_id.chars().any(char::is_whitespace),
                    "session_id must not contain whitespace",
                )
            }
            Self::DownloadsSearch { query, limit, .. } => {
                if let Some(query) = query {
                    require_len(method, query, 1, MAX_PROFILE_QUERY_CHARS, "query")?;
                }
                validate_optional_limit(method, *limit, MAX_PROFILE_RESULTS)
            }
            Self::DownloadsCancel { .. }
            | Self::DownloadsPause { .. }
            | Self::DownloadsResume { .. } => Ok(()),
        }
    }
}

const MAX_PROFILE_QUERY_CHARS: usize = 256;
const MAX_PROFILE_RESULTS: u32 = 100;
const MAX_SESSION_RESULTS: u32 = 25;
const MAX_BOOKMARK_TREE_DEPTH: u32 = 5;
const MAX_BOOKMARK_TITLE_CHARS: usize = 1_024;
const MAX_BOOKMARK_INDEX: u32 = 100_000;

fn validate_optional_limit(
    method: RpcMethod,
    limit: Option<u32>,
    maximum: u32,
) -> Result<(), ProtocolError> {
    require(
        method,
        limit.is_none_or(|limit| (1..=maximum).contains(&limit)),
        format!("limit must be between 1 and {maximum}"),
    )
}

fn validate_bookmark_index(method: RpcMethod, index: Option<u32>) -> Result<(), ProtocolError> {
    require(
        method,
        index.is_none_or(|index| index <= MAX_BOOKMARK_INDEX),
        format!("index must be at most {MAX_BOOKMARK_INDEX}"),
    )
}

fn require_bookmark_id(method: RpcMethod, value: &str, name: &str) -> Result<(), ProtocolError> {
    require(
        method,
        (1..=20).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_digit()),
        format!("{name} must be a numeric bookmark id"),
    )
}

/// Bookmark URLs accept the schemes Chrome stores for bookmarks, never script URLs.
fn require_bookmark_url(method: RpcMethod, value: &str) -> Result<(), ProtocolError> {
    require_len(method, value, 1, MAX_URL_CHARS, "url")?;
    require(
        method,
        !value.chars().any(char::is_whitespace)
            && ["http://", "https://", "file://", "chrome://"]
                .iter()
                .any(|prefix| {
                    value
                        .get(..prefix.len())
                        .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
                        && value.len() > prefix.len()
                }),
        "url must be an http, https, file, or chrome URL",
    )
}
impl MethodParams {
    fn validate(&self, method: RpcMethod) -> Result<(), ProtocolError> {
        match self {
            Self::Open(BrowserOpenParams::Create {
                url,
                background,
                placement,
            }) => {
                if let Some(url) = url {
                    require_len(method, url, 1, MAX_URL_CHARS, "url")?;
                    require(
                        method,
                        valid_url(url),
                        "url must use http, https, or about without whitespace",
                    )?;
                }
                if matches!(placement, BrowserOpenPlacement::NewWindow) {
                    require(
                        method,
                        *background,
                        "background must be true when placement is new_window",
                    )?;
                }
            }
            Self::Open(BrowserOpenParams::Reattach { tab_id }) => require(
                method,
                (1..=i32::MAX as u64).contains(tab_id),
                "tab_id must be a positive Chrome tab ID (at most 2147483647)",
            )?,
            Self::Snapshot(BrowserSnapshotParams::Accessibility {
                frame_id,
                root_ref,
                max_depth,
                max_nodes,
                query,
                ..
            }) => {
                validate_optional_frame_id(method, frame_id)?;
                if let Some(value) = root_ref {
                    require_len(method, value, 1, MAX_REF_CHARS, "root_ref")?;
                }
                if let Some(value) = max_depth {
                    require(
                        method,
                        (1..=200).contains(value),
                        "max_depth must be between 1 and 200",
                    )?;
                }
                if let Some(value) = max_nodes {
                    require(
                        method,
                        (1..=5_000).contains(value),
                        "max_nodes must be between 1 and 5000",
                    )?;
                }
                if let Some(query) = query {
                    if let Some(role) = &query.role {
                        require_len(method, role, 1, 256, "query.role")?;
                    }
                    if let Some(name) = &query.name {
                        require_len(method, name, 1, 2_048, "query.name")?;
                    }
                }
            }
            Self::Snapshot(BrowserSnapshotParams::Text {
                frame_id,
                selector,
                r#match,
                max_bytes,
                ..
            })
            | Self::Snapshot(BrowserSnapshotParams::Html {
                frame_id,
                selector,
                r#match,
                max_bytes,
                ..
            }) => {
                validate_optional_frame_id(method, frame_id)?;
                if let Some(value) = selector {
                    require_len(method, value, 1, MAX_SELECTOR_CHARS, "selector")?;
                }
                require(
                    method,
                    r#match.is_none() || selector.is_some(),
                    "match requires selector",
                )?;
                if let Some(value) = max_bytes {
                    require(
                        method,
                        (1..=1_000_000).contains(value),
                        "max_bytes must be between 1 and 1000000",
                    )?;
                }
            }
            Self::Snapshot(BrowserSnapshotParams::Screenshot {
                frame_id,
                selector,
                full_page,
                format,
                quality,
                max_width,
                max_height,
                max_bytes,
                ..
            }) => {
                validate_optional_frame_id(method, frame_id)?;
                if let Some(value) = selector {
                    require_len(method, value, 1, MAX_SELECTOR_CHARS, "selector")?;
                }
                require(
                    method,
                    selector.is_none() || !*full_page,
                    "screenshot cannot combine selector and full_page",
                )?;
                if let Some(value) = quality {
                    require(method, *value <= 100, "quality must be between 0 and 100")?;
                    require(
                        method,
                        matches!(
                            format,
                            Some(ScreenshotFormat::Jpeg | ScreenshotFormat::Webp)
                        ),
                        "quality requires format jpeg or webp",
                    )?;
                }
                for (field, value) in [("max_width", max_width), ("max_height", max_height)] {
                    if let Some(value) = value {
                        require(
                            method,
                            (1..=16_384).contains(value),
                            format!("{field} must be between 1 and 16384"),
                        )?;
                    }
                }
                if let Some(value) = max_bytes {
                    require(
                        method,
                        (1..=750_000).contains(value),
                        "max_bytes must be between 1 and 750000",
                    )?;
                }
            }
            Self::Act(params) => {
                require(
                    method,
                    (1..=MAX_ACTIONS).contains(&params.actions.len()),
                    format!("actions must contain 1 to {MAX_ACTIONS} items"),
                )?;
                for action in &params.actions {
                    validate_action(method, action)?;
                }
                if let Some(intent) = &params.intent {
                    require_len(method, intent, 1, MAX_ACT_INTENT_CHARS, "intent")?;
                    require(
                        method,
                        !intent.chars().any(char::is_control),
                        "intent must be a single line without control characters",
                    )?;
                }
            }
            Self::Wait(params) => {
                require(
                    method,
                    (1..=120_000).contains(&params.timeout_ms),
                    "timeout_ms must be between 1 and 120000",
                )?;
                validate_wait_condition(method, &params.condition)?;
            }
            Self::Handoff(BrowserHandoffParams::Request {
                prompt,
                completion,
                timeout_ms,
                ..
            }) => {
                require_len(method, prompt, 1, MAX_HANDOFF_PROMPT_CHARS, "prompt")?;
                require(
                    method,
                    timeout_ms.is_none_or(|timeout_ms| (1_000..=900_000).contains(&timeout_ms)),
                    "timeout_ms must be between 1000 and 900000",
                )?;
                match completion {
                    Some(
                        HandoffCompletion::Url { value } | HandoffCompletion::Selector { value },
                    ) => {
                        require_len(
                            method,
                            value,
                            1,
                            MAX_HANDOFF_COMPLETION_CHARS,
                            "completion.value",
                        )?;
                    }
                    Some(HandoffCompletion::ChallengeCleared { value }) => require(
                        method,
                        is_challenge_id(value),
                        "completion.value must match ^chl_[0-9a-z]{20}$",
                    )?,
                    None => {}
                }
            }
            Self::Handoff(
                BrowserHandoffParams::Status { notice_id }
                | BrowserHandoffParams::Resolve { notice_id }
                | BrowserHandoffParams::Dismiss { notice_id },
            ) => {
                require(method, !notice_id.is_empty(), "notice_id is required")?;
            }
            Self::Credentials(BrowserCredentialsParams::Prepare { .. }) => {}
            Self::Credentials(
                BrowserCredentialsParams::Fill {
                    credential_token,
                    username_ref,
                    password_ref,
                    otp_ref,
                    ..
                }
                | BrowserCredentialsParams::Next {
                    credential_token,
                    username_ref,
                    password_ref,
                    otp_ref,
                    ..
                },
            ) => {
                require_len(
                    method,
                    credential_token,
                    32,
                    MAX_STAGED_TOKEN_CHARS,
                    "credential_token",
                )?;
                require(
                    method,
                    username_ref.is_some() || password_ref.is_some() || otp_ref.is_some(),
                    "at least one credential field ref is required",
                )?;
                for (name, value) in [
                    ("username_ref", username_ref),
                    ("password_ref", password_ref),
                    ("otp_ref", otp_ref),
                ] {
                    if let Some(value) = value {
                        require_len(method, value, 1, MAX_REF_CHARS, name)?;
                    }
                }
            }
            Self::Credentials(BrowserCredentialsParams::FillEmail {
                message_id,
                recipient,
                purpose,
                otp_refs,
                ..
            }) => {
                require(
                    method,
                    is_email_message_id(message_id),
                    format!(
                        "message_id must contain 1 to {MAX_EMAIL_MESSAGE_ID_CHARS} hexadecimal characters"
                    ),
                )?;
                require(
                    method,
                    is_bounded_email_address(recipient),
                    format!(
                        "recipient must be one email address of {MIN_EMAIL_ADDRESS_CHARS} to {MAX_EMAIL_ADDRESS_CHARS} printable ASCII characters"
                    ),
                )?;
                require(
                    method,
                    EMAIL_CODE_PURPOSES.contains(&purpose.as_str()),
                    "purpose must be signup or email_sign_in",
                )?;
                require(
                    method,
                    (1..=MAX_EMAIL_CODE_REFS).contains(&otp_refs.len()),
                    format!("otp_refs must contain 1 to {MAX_EMAIL_CODE_REFS} items"),
                )?;
                for (index, value) in otp_refs.iter().enumerate() {
                    require_len(method, value, 1, MAX_REF_CHARS, "otp_refs item")?;
                    require(
                        method,
                        !otp_refs[..index].contains(value),
                        "otp_refs must not contain duplicates",
                    )?;
                }
            }
            Self::Credentials(BrowserCredentialsParams::Capture {
                source_ref,
                secret_name,
                ..
            }) => {
                require_len(method, source_ref, 1, MAX_REF_CHARS, "source_ref")?;
                require(
                    method,
                    is_secret_name(secret_name),
                    format!(
                        "secret_name must be 1 to {MAX_SECRET_NAME_CHARS} characters: an uppercase letter, then uppercase letters, digits, or underscores"
                    ),
                )?;
            }
            Self::Credentials(BrowserCredentialsParams::CaptureSession { secret_name, .. }) => {
                require(
                    method,
                    is_secret_name(secret_name),
                    format!(
                        "secret_name must be 1 to {MAX_SECRET_NAME_CHARS} characters: an uppercase letter, then uppercase letters, digits, or underscores"
                    ),
                )?;
            }
            Self::Profile(params) => params.validate(method)?,
            Self::Commit(params) => require_len(
                method,
                &params.staged_token,
                32,
                MAX_STAGED_TOKEN_CHARS,
                "staged_token",
            )?,
            Self::Finish(params) => {
                require(
                    method,
                    params.keep_tab_ids.len() <= MAX_KEEP_TAB_IDS,
                    format!("keep_tab_ids must contain at most {MAX_KEEP_TAB_IDS} items"),
                )?;
                for (index, tab_id) in params.keep_tab_ids.iter().enumerate() {
                    require(
                        method,
                        *tab_id > 0,
                        "keep_tab_ids must contain positive tab IDs",
                    )?;
                    require(
                        method,
                        !params.keep_tab_ids[..index].contains(tab_id),
                        "keep_tab_ids must not contain duplicates",
                    )?;
                }
            }
            Self::Developer(params) => {
                require_len(method, &params.action, 1, 128, "action")?;
                validate_developer_params(method, &params.params)?;
            }
            Self::Open(BrowserOpenParams::AdoptActive)
            | Self::Tabs(_)
            | Self::Status(_)
            | Self::Close(_) => {}
        }
        Ok(())
    }
}

fn validate_action(method: RpcMethod, action: &BrowserAction) -> Result<(), ProtocolError> {
    match action {
        BrowserAction::Click {
            r#ref,
            selector,
            frame_id,
            x,
            y,
            ..
        } if x.is_some() || y.is_some() => {
            require(
                method,
                x.is_some() && y.is_some() && r#ref.is_none() && frame_id.is_none(),
                "relative coordinates require click with selector and both x/y, without ref",
            )?;
            for value in [*x, *y].into_iter().flatten() {
                require(
                    method,
                    value.is_finite() && (0.0..1.0).contains(&value),
                    "click x/y must be finite fractions in [0, 1)",
                )?;
            }
            validate_target(method, r#ref, selector, frame_id, "relative click")
        }
        BrowserAction::Click {
            r#ref,
            selector,
            frame_id,
            ..
        }
        | BrowserAction::Hover {
            r#ref,
            selector,
            frame_id,
        }
        | BrowserAction::DoubleClick {
            r#ref,
            selector,
            frame_id,
            ..
        }
        | BrowserAction::ContextClick {
            r#ref,
            selector,
            frame_id,
            ..
        } => validate_target(method, r#ref, selector, frame_id, "gesture"),
        BrowserAction::Press {
            r#ref,
            selector,
            frame_id,
            key,
            modifiers,
            ..
        } => {
            validate_target(method, r#ref, selector, frame_id, "press")?;
            validate_press_chord(method, *key, modifiers)
        }
        BrowserAction::Type {
            r#ref,
            selector,
            frame_id,
            text,
            ..
        }
        | BrowserAction::Fill {
            r#ref,
            selector,
            frame_id,
            text,
            ..
        } => {
            validate_target(method, r#ref, selector, frame_id, "text action")?;
            require_len(method, text, 0, MAX_ACTION_TEXT_CHARS, "text")
        }
        BrowserAction::Select {
            r#ref,
            frame_id,
            value,
            ..
        } => {
            require_ref(method, r#ref)?;
            validate_optional_frame_id(method, frame_id)?;
            require_len(method, value, 0, MAX_ACTION_VALUE_CHARS, "value")
        }
        BrowserAction::Scroll {
            r#ref,
            frame_id,
            delta_x,
            delta_y,
        } => {
            if let Some(value) = r#ref {
                require_ref(method, value)?;
            }
            validate_optional_frame_id(method, frame_id)?;
            require(
                method,
                delta_x.unsigned_abs() <= 100_000 && delta_y.unsigned_abs() <= 100_000,
                "scroll deltas must be between -100000 and 100000",
            )
        }
        BrowserAction::Drag {
            r#ref,
            target_ref,
            frame_id,
        } => {
            require_ref(method, r#ref)?;
            require_ref(method, target_ref)?;
            validate_optional_frame_id(method, frame_id)
        }
        BrowserAction::Navigate { url, .. } => {
            require_len(method, url, 1, MAX_URL_CHARS, "url")?;
            require(
                method,
                valid_url(url),
                "url must use http, https, or about without whitespace",
            )
        }
        BrowserAction::Dialog {
            decision,
            prompt_text,
        } => {
            if let Some(value) = prompt_text {
                require(
                    method,
                    matches!(decision, DialogDecision::Accept),
                    "prompt_text requires dialog accept",
                )?;
                require_len(method, value, 0, MAX_DIALOG_PROMPT_CHARS, "prompt_text")?;
            }
            Ok(())
        }
        BrowserAction::UploadFile {
            r#ref,
            selector,
            frame_id,
            files,
        } => {
            validate_target(method, r#ref, selector, frame_id, "upload_file")?;
            require(
                method,
                (1..=MAX_UPLOAD_FILES).contains(&files.len()),
                format!("files must contain 1 to {MAX_UPLOAD_FILES} paths"),
            )?;
            for file in files {
                require_len(method, file, 1, MAX_UPLOAD_PATH_CHARS, "file path")?;
            }
            Ok(())
        }
        BrowserAction::GoBack { .. }
        | BrowserAction::GoForward { .. }
        | BrowserAction::Reload { .. }
        | BrowserAction::Close => Ok(()),
    }
}

fn validate_target(
    method: RpcMethod,
    r#ref: &Option<String>,
    selector: &Option<String>,
    frame_id: &Option<String>,
    kind: &str,
) -> Result<(), ProtocolError> {
    match (r#ref, selector) {
        (Some(value), None) => require_ref(method, value)?,
        (None, Some(value)) => require_len(method, value, 1, MAX_SELECTOR_CHARS, "selector")?,
        _ => {
            return require(
                method,
                false,
                format!("{kind} requires exactly one of ref or selector"),
            )
        }
    }
    validate_optional_frame_id(method, frame_id)
}

fn validate_optional_frame_id(
    method: RpcMethod,
    frame_id: &Option<String>,
) -> Result<(), ProtocolError> {
    if let Some(value) = frame_id {
        require_len(method, value, 1, MAX_FRAME_ID_CHARS, "frame_id")?;
    }
    Ok(())
}

fn validate_press_chord(
    method: RpcMethod,
    key: PressKey,
    modifiers: &[PressModifier],
) -> Result<(), ProtocolError> {
    require(
        method,
        modifiers.len() <= 4,
        "modifiers must contain at most 4 items",
    )?;
    for (index, modifier) in modifiers.iter().enumerate() {
        require(
            method,
            !modifiers[..index].contains(modifier),
            "modifiers must not contain duplicates",
        )?;
    }
    if matches!(key, PressKey::A | PressKey::Z | PressKey::Y) {
        let control = modifiers.contains(&PressModifier::Control);
        let meta = modifiers.contains(&PressModifier::Meta);
        require(
            method,
            control ^ meta,
            "a, z, and y require exactly one of Control or Meta",
        )?;
        require(
            method,
            !modifiers.contains(&PressModifier::Alt),
            "a, z, and y cannot use Alt",
        )?;
    }
    Ok(())
}

fn validate_wait_condition(
    method: RpcMethod,
    condition: &WaitCondition,
) -> Result<(), ProtocolError> {
    match condition {
        WaitCondition::Url { value } | WaitCondition::Text { value } => require_len(
            method,
            value,
            1,
            MAX_WAIT_CONDITION_CHARS,
            "condition.value",
        ),
        WaitCondition::Selector {
            value, frame_id, ..
        } => {
            require_len(
                method,
                value,
                1,
                MAX_WAIT_CONDITION_CHARS,
                "condition.value",
            )?;
            validate_optional_frame_id(method, frame_id)
        }
        WaitCondition::Value {
            selector,
            value,
            frame_id,
        } => {
            require_len(
                method,
                selector,
                1,
                MAX_SELECTOR_CHARS,
                "condition.selector",
            )?;
            require_len(method, value, 0, MAX_ACTION_VALUE_CHARS, "condition.value")?;
            validate_optional_frame_id(method, frame_id)
        }
        WaitCondition::Download { after } => {
            if let Some(value) = after {
                require_len(
                    method,
                    value,
                    1,
                    MAX_DOWNLOAD_CURSOR_CHARS,
                    "condition.after",
                )?;
            }
            Ok(())
        }
        WaitCondition::ChallengeCleared { challenge_id } => require(
            method,
            is_challenge_id(challenge_id),
            "condition.challenge_id must match ^chl_[0-9a-z]{20}$",
        ),
        WaitCondition::Load | WaitCondition::NetworkIdle => Ok(()),
    }
}

fn is_challenge_id(value: &str) -> bool {
    value.strip_prefix("chl_").is_some_and(|suffix| {
        suffix.len() == 20
            && suffix
                .bytes()
                .all(|byte| byte.is_ascii_digit() || byte.is_ascii_lowercase())
    })
}

fn is_email_message_id(value: &str) -> bool {
    (1..=MAX_EMAIL_MESSAGE_ID_CHARS).contains(&value.len())
        && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// An environment-variable style name. Mirrors the public `secret_name` pattern.
fn is_secret_name(value: &str) -> bool {
    (1..=MAX_SECRET_NAME_CHARS).contains(&value.len())
        && value.as_bytes()[0].is_ascii_uppercase()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
}

/// One addr-spec of printable ASCII without whitespace, control characters,
/// or list/header delimiters. Mirrors the public `recipient` schema pattern.
fn is_bounded_email_address(value: &str) -> bool {
    let is_address_byte =
        |byte: u8| matches!(byte, b'!'..=b'~') && !matches!(byte, b'@' | b'<' | b'>' | b',' | b';');
    if !(MIN_EMAIL_ADDRESS_CHARS..=MAX_EMAIL_ADDRESS_CHARS).contains(&value.len()) {
        return false;
    }
    value.split_once('@').is_some_and(|(local, domain)| {
        (1..=MAX_EMAIL_LOCAL_PART_CHARS).contains(&local.len())
            && (1..=MAX_EMAIL_DOMAIN_CHARS).contains(&domain.len())
            && local.bytes().all(is_address_byte)
            && domain.bytes().all(is_address_byte)
    })
}

fn validate_developer_params(
    method: RpcMethod,
    params: &Map<String, Value>,
) -> Result<(), ProtocolError> {
    require(
        method,
        params.len() <= MAX_DEVELOPER_PARAMS,
        format!("params must contain at most {MAX_DEVELOPER_PARAMS} entries"),
    )?;
    for (key, value) in params {
        require_len(method, key, 1, MAX_DEVELOPER_PARAM_KEY_CHARS, "params key")?;
        match value {
            Value::String(value) => {
                require_len(method, value, 0, MAX_DEVELOPER_VALUE_CHARS, "params string")?
            }
            Value::Null | Value::Bool(_) | Value::Number(_) => {}
            Value::Array(values) => {
                require(
                    method,
                    values.len() <= MAX_DEVELOPER_ARRAY_ITEMS,
                    format!("params arrays must contain at most {MAX_DEVELOPER_ARRAY_ITEMS} items"),
                )?;
                for value in values {
                    match value {
                        Value::String(value) => require_len(
                            method,
                            value,
                            0,
                            MAX_DEVELOPER_VALUE_CHARS,
                            "params array string",
                        )?,
                        Value::Null | Value::Bool(_) | Value::Number(_) => {}
                        Value::Array(_) | Value::Object(_) => {
                            return Err(ProtocolError::InvalidParamConstraint {
                                method,
                                message: "params arrays may contain only scalar values".into(),
                            })
                        }
                    }
                }
            }
            Value::Object(_) => {
                return Err(ProtocolError::InvalidParamConstraint {
                    method,
                    message: "params values must be scalars or arrays of scalars".into(),
                })
            }
        }
    }
    Ok(())
}

fn require_ref(method: RpcMethod, value: &str) -> Result<(), ProtocolError> {
    require_len(method, value, 1, MAX_REF_CHARS, "ref")
}
fn require_len(
    method: RpcMethod,
    value: &str,
    minimum: usize,
    maximum: usize,
    name: &str,
) -> Result<(), ProtocolError> {
    let length = value.chars().count();
    require(
        method,
        (minimum..=maximum).contains(&length),
        format!("{name} must contain {minimum} to {maximum} characters"),
    )
}

fn require(
    method: RpcMethod,
    condition: bool,
    message: impl Into<String>,
) -> Result<(), ProtocolError> {
    if condition {
        Ok(())
    } else {
        Err(ProtocolError::InvalidParamConstraint {
            method,
            message: message.into(),
        })
    }
}

fn valid_url(value: &str) -> bool {
    !value.chars().any(char::is_whitespace)
        && ["http://", "https://", "about:"].iter().any(|prefix| {
            value
                .strip_prefix(prefix)
                .is_some_and(|rest| !rest.is_empty())
        })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Completed,
    NotStarted,
    Unknown,
    CommitRequired,
    NeedsUser,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RpcError {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Map<String, Value>>,
}

impl RpcError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            recovery: None,
            details: None,
        }
    }

    pub fn with_recovery(mut self, recovery: impl Into<String>) -> Self {
        self.recovery = Some(recovery.into());
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TaskBinding {
    pub task_id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_capability: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RpcResponse {
    pub protocol: String,
    pub version: u16,
    pub request_id: String,
    pub ok: bool,
    pub outcome: Outcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<TaskBinding>,
}

impl RpcResponse {
    pub fn success(request_id: impl Into<String>, outcome: Outcome, result: Value) -> Self {
        Self {
            protocol: RPC_PROTOCOL.into(),
            version: PROTOCOL_VERSION,
            request_id: request_id.into(),
            ok: true,
            outcome,
            result: Some(result),
            error: None,
            task: None,
        }
    }

    pub fn failure(request_id: impl Into<String>, outcome: Outcome, error: RpcError) -> Self {
        Self {
            protocol: RPC_PROTOCOL.into(),
            version: PROTOCOL_VERSION,
            request_id: request_id.into(),
            outcome,
            ok: false,
            result: None,
            error: Some(error),
            task: None,
        }
    }

    pub fn with_task(mut self, task: TaskBinding) -> Self {
        self.task = Some(task);
        self
    }

    pub fn value(&self) -> Value {
        serde_json::to_value(self).expect("RPC response serializes")
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConnectionInit {
    pub protocol: String,
    pub version: u16,
    pub kind: ConnectKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_capability: Option<String>,
}

impl std::fmt::Debug for ConnectionInit {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ConnectionInit")
            .field("protocol", &self.protocol)
            .field("version", &self.version)
            .field("kind", &self.kind)
            .field("conversation_id", &self.conversation_id)
            .finish_non_exhaustive()
    }
}

fn deserialize_reattach_hex<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    match Value::deserialize(deserializer)? {
        Value::String(value)
            if value.len() == 64
                && value
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')) =>
        {
            Ok(value)
        }
        // Do not report unexpected values: a malformed capability is still secret.
        _ => Err(serde::de::Error::custom(
            "reattach capability or scope must be exactly 64 lowercase hexadecimal characters",
        )),
    }
}

fn deserialize_optional_reattach_hex<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    deserialize_reattach_hex(deserializer).map(Some)
}

impl ConnectionInit {
    pub fn parse(value: Value) -> Result<Self, ProtocolError> {
        validate_serialized_request_limit(&value)?;
        let message: Self = serde_json::from_value(value)?;
        if message.protocol != RPC_PROTOCOL || message.version != PROTOCOL_VERSION {
            return Err(ProtocolError::UnsupportedProtocol {
                protocol: message.protocol.clone(),
                version: message.version,
            });
        }
        if message
            .conversation_id
            .as_deref()
            .is_some_and(|value| !(1..=256).contains(&value.chars().count()))
        {
            return Err(ProtocolError::InvalidConnection(
                "conversation_id must contain 1 to 256 characters".into(),
            ));
        }
        if message.resume_capability.as_deref().is_some_and(|value| {
            !(32..=MAX_RESUME_CAPABILITY_CHARS).contains(&value.chars().count())
        }) {
            return Err(ProtocolError::InvalidConnection(format!(
                "resume_capability must contain 32 to {MAX_RESUME_CAPABILITY_CHARS} characters"
            )));
        }
        Ok(message)
    }
}

/// A private control frame sent only after `agenttab.status` advertises
/// `reattach_binding: true`. It never enters the RPC request/audit path.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReattachBind {
    pub protocol: String,
    pub version: u16,
    pub kind: ReattachBindKind,
    pub connection_id: Uuid,
    #[serde(deserialize_with = "deserialize_reattach_hex")]
    reattach_capability: String,
}

impl std::fmt::Debug for ReattachBind {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ReattachBind")
            .field("connection_id", &self.connection_id)
            .finish_non_exhaustive()
    }
}

impl ReattachBind {
    pub fn parse(value: Value) -> Result<Self, ProtocolError> {
        validate_serialized_request_limit(&value)?;
        let message: Self = serde_json::from_value(value)?;
        if message.protocol != RPC_PROTOCOL || message.version != PROTOCOL_VERSION {
            return Err(ProtocolError::UnsupportedProtocol {
                protocol: message.protocol,
                version: message.version,
            });
        }
        Ok(message)
    }

    pub fn capability(&self) -> &str {
        &self.reattach_capability
    }

    pub fn acknowledgement(&self) -> Value {
        serde_json::json!({
            "protocol": RPC_PROTOCOL,
            "version": PROTOCOL_VERSION,
            "kind": "reattach_bound",
            "connection_id": self.connection_id,
        })
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReattachBindKind {
    ReattachBind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResumeCapabilityConfirm {
    pub protocol: String,
    pub version: u16,
    pub kind: ResumeCapabilityConfirmKind,
    pub connection_id: Uuid,
    pub resume_capability: String,
}

impl ResumeCapabilityConfirm {
    pub fn parse(value: Value) -> Result<Self, ProtocolError> {
        validate_serialized_request_limit(&value)?;
        let message: Self = serde_json::from_value(value)?;
        if message.protocol != RPC_PROTOCOL || message.version != PROTOCOL_VERSION {
            return Err(ProtocolError::UnsupportedProtocol {
                protocol: message.protocol.clone(),
                version: message.version,
            });
        }
        if !(32..=MAX_RESUME_CAPABILITY_CHARS).contains(&message.resume_capability.chars().count())
        {
            return Err(ProtocolError::InvalidConnection(format!(
                "resume_capability must contain 32 to {MAX_RESUME_CAPABILITY_CHARS} characters"
            )));
        }
        Ok(message)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResumeCapabilityConfirmKind {
    ResumeConfirm,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectKind {
    Connect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeState {
    Starting,
    Reconciling,
    Ready,
    Paused,
    Terminal,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConnectionAck {
    pub protocol: String,
    pub version: u16,
    pub kind: ConnectedKind,
    pub connection_id: Uuid,
    pub resumed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_capability: Option<String>,
    /// Why a supplied resume capability did not resume; absent when none was supplied
    /// or the task resumed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_rejection: Option<ResumeRejection>,
    pub state: RuntimeState,
}

impl ConnectionAck {
    pub fn value(&self) -> Value {
        serde_json::to_value(self).expect("connection acknowledgement serializes")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResumeRejection {
    /// The capability's task was finished, closed, or closed for inactivity; starting a new
    /// task loses nothing.
    TaskClosed,
    /// The capability is not known to this host, such as a superseded capability or one
    /// from a lost journal.
    UnknownCapability,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectedKind {
    Connected,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResumeCapabilityConfirmed {
    pub protocol: String,
    pub version: u16,
    pub kind: ResumeCapabilityConfirmedKind,
    pub connection_id: Uuid,
}

impl ResumeCapabilityConfirmed {
    pub fn value(&self) -> Value {
        serde_json::to_value(self).expect("resume confirmation acknowledgement serializes")
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResumeCapabilityConfirmedKind {
    ResumeConfirmed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeTab {
    pub tab_id: u64,
    pub window_id: u64,
    pub group_id: Option<i64>,
    pub url: String,
    pub page_revision: u64,
    #[serde(default)]
    pub task_id: Option<Uuid>,
}
impl NativeTab {
    fn validate(&self) -> Result<(), ProtocolError> {
        if self.tab_id == 0 || self.window_id == 0 || self.url.is_empty() {
            return Err(ProtocolError::InvalidNativeMessage(
                "native tab id, window id, and URL must be present".into(),
            ));
        }
        if self.task_id.is_some() && self.group_id.is_none() {
            return Err(ProtocolError::InvalidNativeMessage(
                "task-owned native tabs must have a visible group".into(),
            ));
        }
        Ok(())
    }
}

fn validate_native_inventory(inventory: &[NativeTab]) -> Result<(), ProtocolError> {
    let mut tab_ids = std::collections::HashSet::with_capacity(inventory.len());
    for tab in inventory {
        tab.validate()?;
        if !tab_ids.insert(tab.tab_id) {
            return Err(ProtocolError::InvalidNativeMessage(
                "native inventory must not contain duplicate tab ids".into(),
            ));
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeHello {
    pub protocol: String,
    pub version: u16,
    pub kind: NativeHelloKind,
    pub extension_version: String,
    pub inventory: Vec<NativeTab>,
    pub paused: bool,
    pub staged_commits: Vec<NativeStagedCommit>,
}
impl NativeHello {
    pub fn parse(value: Value) -> Result<Self, ProtocolError> {
        let hello: Self = serde_json::from_value(value)?;
        if hello.protocol != NATIVE_PROTOCOL || hello.version != PROTOCOL_VERSION {
            return Err(ProtocolError::UnsupportedProtocol {
                protocol: hello.protocol.clone(),
                version: hello.version,
            });
        }
        if hello.extension_version.is_empty() {
            return Err(ProtocolError::InvalidNativeMessage(
                "extension_version must not be empty".into(),
            ));
        }
        validate_native_inventory(&hello.inventory)?;
        for staged in &hello.staged_commits {
            staged.validate()?;
        }
        Ok(hello)
    }

    pub fn supports_kept_tab_reattach(&self) -> bool {
        // Chrome's manifest version is numeric. Old native v1 accepts any nonempty string
        // here, so an explicit suffix advertises support without changing the strict hello.
        self.extension_version.ends_with("+kept-tab-reattach-v1")
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeHelloKind {
    Hello,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeDisconnectRecovery {
    pub protocol: String,
    pub version: u16,
    pub kind: NativeDisconnectRecoveryKind,
    pub reason: String,
    pub pending_outcome: Outcome,
}

impl NativeDisconnectRecovery {
    pub fn parse(value: Value) -> Result<Self, ProtocolError> {
        let recovery: Self = serde_json::from_value(value)?;
        if recovery.protocol != NATIVE_PROTOCOL || recovery.version != PROTOCOL_VERSION {
            return Err(ProtocolError::UnsupportedProtocol {
                protocol: recovery.protocol.clone(),
                version: recovery.version,
            });
        }
        if recovery.pending_outcome != Outcome::Unknown {
            return Err(ProtocolError::InvalidNativeEvent(
                "disconnect recovery pending_outcome must be unknown".into(),
            ));
        }
        if recovery.reason.is_empty() {
            return Err(ProtocolError::InvalidNativeMessage(
                "disconnect recovery reason must not be empty".into(),
            ));
        }
        Ok(recovery)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeDisconnectRecoveryKind {
    DisconnectRecovery,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeCloseTask {
    pub protocol: String,
    pub version: u16,
    pub kind: NativeCloseTaskKind,
    pub request_id: Uuid,
    pub task_id: Uuid,
}

impl NativeCloseTask {
    pub fn parse(value: Value) -> Result<Self, ProtocolError> {
        let command: Self = serde_json::from_value(value)?;
        if command.protocol != NATIVE_PROTOCOL || command.version != PROTOCOL_VERSION {
            return Err(ProtocolError::UnsupportedProtocol {
                protocol: command.protocol.clone(),
                version: command.version,
            });
        }
        Ok(command)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeCloseTaskKind {
    CloseTask,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeFinishTask {
    pub protocol: String,
    pub version: u16,
    pub kind: NativeFinishTaskKind,
    pub request_id: Uuid,
    pub task_id: Uuid,
    pub disposition: FinishDisposition,
    #[serde(default)]
    pub keep_tab_ids: Vec<u64>,
    #[serde(
        default,
        deserialize_with = "deserialize_optional_reattach_hex",
        skip_serializing_if = "Option::is_none"
    )]
    pub reattach_scope: Option<String>,
}

impl NativeFinishTask {
    pub fn parse(value: Value) -> Result<Self, ProtocolError> {
        let command: Self = serde_json::from_value(value)?;
        if command.protocol != NATIVE_PROTOCOL || command.version != PROTOCOL_VERSION {
            return Err(ProtocolError::UnsupportedProtocol {
                protocol: command.protocol.clone(),
                version: command.version,
            });
        }
        Ok(command)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeFinishTaskKind {
    FinishTask,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeResponse {
    pub protocol: String,
    pub version: u16,
    pub kind: NativeResponseKind,
    pub request_id: Uuid,
    pub outcome: Outcome,
    #[serde(default)]
    pub result: Option<Value>,
    #[serde(default)]
    pub error: Option<RpcError>,
    #[serde(default)]
    pub staged: Option<NativeStagedCommit>,
}

impl NativeResponse {
    pub fn parse(value: Value) -> Result<Self, ProtocolError> {
        if value.pointer("/error/recovery").is_some_and(Value::is_null)
            || value.pointer("/error/details").is_some_and(Value::is_null)
        {
            return Err(ProtocolError::InvalidNativeMessage(
                "native error recovery and details must be omitted or non-null".into(),
            ));
        }
        let response: Self = serde_json::from_value(value)?;
        if response.protocol != NATIVE_PROTOCOL || response.version != PROTOCOL_VERSION {
            return Err(ProtocolError::UnsupportedProtocol {
                protocol: response.protocol.clone(),
                version: response.version,
            });
        }
        let succeeds = matches!(
            response.outcome,
            Outcome::Completed | Outcome::CommitRequired | Outcome::NeedsUser
        );
        if succeeds != response.result.is_some()
            || succeeds == response.error.is_some()
            || (response.outcome == Outcome::CommitRequired) != response.staged.is_some()
        {
            return Err(ProtocolError::InvalidNativeResponse);
        }
        if let Some(error) = &response.error {
            if error.code.is_empty() || error.message.is_empty() {
                return Err(ProtocolError::InvalidNativeMessage(
                    "native error code and message must not be empty".into(),
                ));
            }
        }
        if let Some(staged) = &response.staged {
            staged.validate()?;
        }
        Ok(response)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeResponseKind {
    Response,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeStagedCommit {
    pub native_token: String,
    pub task_id: Uuid,
    pub tab_id: u64,
    pub page_revision: u64,
    pub effect: String,
    pub fingerprint: String,
    pub expires_at_ms: i64,
}

/// Effect of the only profile-scoped staged operation. It names no bookmark
/// title or URL because the host journals the effect text.
pub const PROFILE_BOOKMARK_REMOVE_EFFECT: &str = "Remove a bookmark";

impl NativeStagedCommit {
    /// Profile-scoped stages are bound to the task rather than to a tab.
    pub fn is_profile_scoped(&self) -> bool {
        self.tab_id == 0 && self.page_revision == 0 && self.effect == PROFILE_BOOKMARK_REMOVE_EFFECT
    }

    fn validate(&self) -> Result<(), ProtocolError> {
        if !(16..=256).contains(&self.native_token.chars().count())
            || (self.tab_id == 0 && !self.is_profile_scoped())
            || self.effect.is_empty()
            || self.effect.chars().count() > 512
            || !(32..=256).contains(&self.fingerprint.chars().count())
            || self.expires_at_ms < 0
        {
            return Err(ProtocolError::InvalidNativeMessage(
                "staged operation violates native token, tab, effect, fingerprint, or expiry constraints"
                    .into(),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeEvent {
    pub protocol: String,
    pub version: u16,
    pub kind: NativeEventKind,
    pub event: NativeEventName,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_id: Option<String>,
    pub payload: Map<String, Value>,
}

#[derive(Debug, Clone)]
pub enum NativeEventPayload {
    Inventory(NativeInventoryEvent),
    TaskTabs(NativeTaskTabsEvent),
    Pause(NativePauseEvent),
    CommitExpired(NativeCommitExpiredEvent),
    CommitAbandoned(NativeCommitExpiredEvent),
    PopupCommitApproved(NativePopupCommitEvent),
    PopupCommitAbandoned(NativePopupCommitEvent),
    ExtensionDisconnected(NativeDisconnectEvent),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeInventoryEvent {
    pub inventory: Vec<NativeTab>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeTaskTabsEvent {
    pub task_id: Uuid,
    pub tab_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativePauseEvent {
    pub paused: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeCommitExpiredEvent {
    pub native_token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativePopupCommitEvent {
    pub review_handle: String,
    pub task_id: Uuid,
    pub tab_id: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeDisconnectEvent {
    pub reason: String,
}

impl NativeEvent {
    pub fn parse(value: Value) -> Result<(Self, NativeEventPayload), ProtocolError> {
        let event: Self = serde_json::from_value(value)?;
        if event.protocol != NATIVE_PROTOCOL || event.version != PROTOCOL_VERSION {
            return Err(ProtocolError::UnsupportedProtocol {
                protocol: event.protocol.clone(),
                version: event.version,
            });
        }
        if event.event_id.is_some()
            && !matches!(
                event.event,
                NativeEventName::PopupCommitApproved | NativeEventName::PopupCommitAbandoned
            )
        {
            return Err(ProtocolError::InvalidNativeMessage(
                "event_id is only supported for acknowledged native events".into(),
            ));
        }
        let payload = match event.event {
            NativeEventName::Inventory => {
                NativeEventPayload::Inventory(decode_native_event_payload(event.payload.clone())?)
            }
            NativeEventName::OwnershipRevoked
            | NativeEventName::TabRemoved
            | NativeEventName::GroupMembershipChanged => {
                NativeEventPayload::TaskTabs(decode_native_event_payload(event.payload.clone())?)
            }
            NativeEventName::PauseChanged => {
                NativeEventPayload::Pause(decode_native_event_payload(event.payload.clone())?)
            }
            NativeEventName::CommitExpired => NativeEventPayload::CommitExpired(
                decode_native_event_payload(event.payload.clone())?,
            ),
            NativeEventName::CommitAbandoned => NativeEventPayload::CommitAbandoned(
                decode_native_event_payload(event.payload.clone())?,
            ),
            NativeEventName::PopupCommitApproved => NativeEventPayload::PopupCommitApproved(
                decode_native_event_payload(event.payload.clone())?,
            ),
            NativeEventName::PopupCommitAbandoned => NativeEventPayload::PopupCommitAbandoned(
                decode_native_event_payload(event.payload.clone())?,
            ),
            NativeEventName::ExtensionDisconnected => NativeEventPayload::ExtensionDisconnected(
                decode_native_event_payload(event.payload.clone())?,
            ),
        };
        match &payload {
            NativeEventPayload::CommitExpired(event)
            | NativeEventPayload::CommitAbandoned(event)
                if !(16..=256).contains(&event.native_token.chars().count()) =>
            {
                return Err(ProtocolError::InvalidNativeMessage(
                    "native staged token must contain 16 to 256 characters".into(),
                ));
            }
            NativeEventPayload::PopupCommitApproved(popup)
            | NativeEventPayload::PopupCommitAbandoned(popup)
                if !(16..=256).contains(&popup.review_handle.chars().count())
                    || event
                        .event_id
                        .as_deref()
                        .and_then(|event_id| Uuid::parse_str(event_id).ok())
                        .filter(|event_id| event_id.get_version_num() == 7)
                        .is_none() =>
            {
                return Err(ProtocolError::InvalidNativeMessage(
                    "popup commit event must bind a review handle, task, and UUIDv7 event_id"
                        .into(),
                ));
            }
            NativeEventPayload::ExtensionDisconnected(event) if event.reason.is_empty() => {
                return Err(ProtocolError::InvalidNativeMessage(
                    "disconnect reason must not be empty".into(),
                ));
            }
            _ => {}
        }
        Ok((event, payload))
    }
}

fn decode_native_event_payload<T: DeserializeOwned>(
    payload: Map<String, Value>,
) -> Result<T, ProtocolError> {
    serde_json::from_value(Value::Object(payload))
        .map_err(|error| ProtocolError::InvalidNativeEvent(error.to_string()))
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeEventKind {
    Event,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeEventName {
    Inventory,
    OwnershipRevoked,
    TabRemoved,
    GroupMembershipChanged,
    PauseChanged,
    CommitExpired,
    CommitAbandoned,
    PopupCommitApproved,
    PopupCommitAbandoned,
    ExtensionDisconnected,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeOriginPolicy {
    pub tab_id: u64,
    pub allowed_origins: Vec<String>,
    pub denied_origins: Vec<String>,
}

pub fn native_command(
    request_id: Uuid,

    connection_id: Uuid,
    task_id: Uuid,
    method: &str,
    params: Value,
    origin_policy: Option<&NativeOriginPolicy>,
) -> Value {
    let mut command = serde_json::json!({
        "protocol": NATIVE_PROTOCOL,
        "version": PROTOCOL_VERSION,
        "kind": "command",
        "request_id": request_id,
        "connection_id": connection_id,
        "task_id": task_id,
        "method": method,
        "params": params,
    });
    if let Some(origin_policy) = origin_policy {
        command["origin_policy"] = serde_json::json!(origin_policy);
    }
    command
}
pub fn native_close_task(request_id: Uuid, task_id: Uuid) -> Value {
    serde_json::json!({
        "protocol": NATIVE_PROTOCOL,
        "version": PROTOCOL_VERSION,
        "kind": "close_task",
        "request_id": request_id,
        "task_id": task_id,
    })
}

pub fn native_finish_task(
    request_id: Uuid,
    task_id: Uuid,
    disposition: FinishDisposition,
    keep_tab_ids: &[u64],
    reattach_scope: Option<&str>,
) -> Value {
    let mut message = serde_json::json!({
        "protocol": NATIVE_PROTOCOL,
        "version": PROTOCOL_VERSION,
        "kind": "finish_task",
        "request_id": request_id,
        "task_id": task_id,
        "disposition": disposition,
        "keep_tab_ids": keep_tab_ids,
    });
    if let Some(scope) = reattach_scope {
        message["reattach_scope"] = Value::String(scope.into());
    }
    message
}

pub fn native_event_ack(event: NativeEventName, event_id: &str) -> Value {
    serde_json::json!({
        "protocol": NATIVE_PROTOCOL,
        "version": PROTOCOL_VERSION,
        "kind": "event_ack",
        "event": event,
        "event_id": event_id,
    })
}

pub fn native_event_ack_result(
    event: NativeEventName,
    event_id: &str,
    outcome: Outcome,
    result: Option<Value>,
    error: Option<RpcError>,
) -> Value {
    let mut value = native_event_ack(event, event_id);
    let object = value
        .as_object_mut()
        .expect("native event acknowledgement is always an object");
    object.insert(
        "outcome".into(),
        serde_json::to_value(outcome).expect("outcome serializes"),
    );
    if let Some(result) = result {
        object.insert("result".into(), result);
    }
    if let Some(error) = error {
        object.insert(
            "error".into(),
            serde_json::to_value(error).expect("error serializes"),
        );
    }
    value
}

pub fn native_ready(state: RuntimeState) -> Value {
    serde_json::json!({
        "protocol": NATIVE_PROTOCOL,
        "version": PROTOCOL_VERSION,
        "kind": "ready",
        "host_version": env!("CARGO_PKG_VERSION"),
        "state": state,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn request(method: &str, params: Value, mutation: bool) -> Value {
        let mut value = json!({
            "protocol": RPC_PROTOCOL,
            "version": PROTOCOL_VERSION,
            "request_id": "constraint-test",
            "method": method,
            "params": params,
        });
        if mutation {
            value["idempotency_key"] = json!(Uuid::now_v7());
        }
        value
    }

    #[test]
    fn schema_assets_are_valid_json_and_cover_every_method() {
        for (name, schema) in RPC_SCHEMA_ASSETS {
            serde_json::from_str::<Value>(schema)
                .unwrap_or_else(|error| panic!("{name} schema is invalid: {error}"));
        }
        serde_json::from_str::<Value>(NATIVE_SCHEMA).unwrap();
        let names = RPC_SCHEMA_ASSETS
            .iter()
            .map(|(name, _)| *name)
            .collect::<Vec<_>>();
        for required in [
            "browser_open",
            "browser_snapshot",
            "browser_act",
            "browser_wait",
            "browser_tabs",
            "browser_handoff",
            "browser_commit",
            "browser_credentials",
            "browser_profile",
            "browser_developer",
        ] {
            assert!(names.contains(&required));
        }
    }

    #[test]
    fn request_envelope_rejects_unknown_fields_and_non_v7_mutation_keys() {
        let unknown = json!({
            "protocol": RPC_PROTOCOL,
            "version": 1,
            "request_id": "r1",
            "method": "browser_tabs",
            "params": {},
            "extra": true
        });
        assert!(RpcRequest::parse(unknown).is_err());

        let wrong_key = json!({
            "protocol": RPC_PROTOCOL,
            "version": 1,
            "request_id": "r2",
            "idempotency_key": Uuid::new_v4(),
            "method": "browser_open",
            "params": {"mode": "create"}
        });
        assert!(matches!(
            RpcRequest::parse(wrong_key),
            Err(ProtocolError::InvalidIdempotencyKey)
        ));
    }

    #[test]
    fn profile_writes_require_keys_and_reads_reject_them() {
        for params in [
            json!({"operation": "bookmarks_update", "id": "12", "url": "https://example.com/"}),
            json!({"operation": "bookmarks_create", "parent_id": "1", "title": "Docs"}),
            json!({"operation": "bookmarks_move", "id": "12", "parent_id": "2", "index": 0}),
            json!({"operation": "bookmarks_remove", "id": "12"}),
            json!({"operation": "sessions_restore", "session_id": "41"}),
            json!({"operation": "downloads_cancel", "id": 3}),
            json!({"operation": "downloads_pause", "id": 3}),
            json!({"operation": "downloads_resume", "id": 3}),
        ] {
            assert!(matches!(
                RpcRequest::parse(request("browser_profile", params.clone(), false)),
                Err(ProtocolError::MissingIdempotencyKey(
                    RpcMethod::BrowserProfile
                ))
            ));
            let (_, parsed) = RpcRequest::parse(request("browser_profile", params, true)).unwrap();
            assert!(parsed.requires_idempotency());
        }
        for params in [
            json!({"operation": "bookmarks_search", "query": "Northstar"}),
            json!({"operation": "bookmarks_tree"}),
            json!({"operation": "history_search", "text": "", "limit": 10}),
            json!({"operation": "sessions_recent"}),
            json!({"operation": "sessions_devices", "limit": 3}),
            json!({"operation": "downloads_search", "state": "complete"}),
        ] {
            let (_, parsed) =
                RpcRequest::parse(request("browser_profile", params.clone(), false)).unwrap();
            assert!(!parsed.requires_idempotency());
            assert!(RpcRequest::parse(request("browser_profile", params, true)).is_err());
        }
    }

    #[test]
    fn profile_parameters_validate_ids_urls_and_bounds() {
        let invalid = [
            json!({"operation": "bookmarks_update", "id": "12"}),
            json!({"operation": "bookmarks_update", "id": "abc", "title": "x"}),
            json!({"operation": "bookmarks_update", "id": "12", "url": "javascript:alert(1)"}),
            json!({"operation": "bookmarks_update", "id": "12", "url": "JavaScript://x"}),
            json!({"operation": "bookmarks_update", "id": "12", "url": "data:text/html,x"}),
            json!({"operation": "bookmarks_update", "id": "12", "url": "https://a b"}),
            json!({"operation": "bookmarks_create", "parent_id": "1", "title": "x", "url": "about:blank"}),
            json!({"operation": "bookmarks_move", "id": "12", "parent_id": "2", "index": 100_001}),
            json!({"operation": "bookmarks_search", "query": ""}),
            json!({"operation": "bookmarks_search", "query": "x", "limit": 0}),
            json!({"operation": "bookmarks_tree", "depth": 6}),
            json!({"operation": "history_search", "text": "x"}),
            json!({"operation": "history_search", "text": "x", "limit": 101}),
            json!({"operation": "history_search", "text": "x", "limit": 5, "start_time": 10, "end_time": 5}),
            json!({"operation": "sessions_recent", "limit": 26}),
            json!({"operation": "sessions_restore", "session_id": "a b"}),
            json!({"operation": "downloads_search", "state": "paused"}),
            json!({"operation": "downloads_show", "id": 1}),
            json!({"operation": "downloads_erase", "id": 1}),
            json!({"operation": "history_delete", "url": "https://example.com/"}),
            json!({"operation": "bookmarks_search", "query": "x", "extra": true}),
        ];
        for params in invalid {
            let mutation = params_require_idempotency(RpcMethod::BrowserProfile, &params);
            assert!(
                RpcRequest::parse(request("browser_profile", params.clone(), mutation)).is_err(),
                "{params} must be rejected"
            );
        }
        for url in [
            "https://example.com/a?b=c",
            "http://localhost:8080/",
            "file:///tmp/notes.txt",
            "chrome://settings/",
        ] {
            RpcRequest::parse(request(
                "browser_profile",
                json!({"operation": "bookmarks_update", "id": "12", "url": url}),
                true,
            ))
            .unwrap_or_else(|error| panic!("{url} must be accepted: {error}"));
        }
    }

    #[test]
    fn profile_stages_bind_to_the_task_only_with_the_fixed_effect() {
        let profile = NativeStagedCommit {
            native_token: "n".repeat(16),
            task_id: Uuid::now_v7(),
            tab_id: 0,
            page_revision: 0,
            effect: PROFILE_BOOKMARK_REMOVE_EFFECT.into(),
            fingerprint: "f".repeat(64),
            expires_at_ms: 1,
        };
        assert!(profile.validate().is_ok());
        assert!(profile.is_profile_scoped());
        for invalid in [
            NativeStagedCommit {
                effect: "submit order".into(),
                ..profile.clone()
            },
            NativeStagedCommit {
                page_revision: 3,
                ..profile.clone()
            },
        ] {
            assert!(invalid.validate().is_err());
        }
    }

    #[test]
    fn standard_requests_reject_explicit_nulls_that_schemas_reject() {
        let mut envelope = request("browser_tabs", json!({}), false);
        envelope["idempotency_key"] = Value::Null;
        assert!(matches!(
            RpcRequest::parse(envelope),
            Err(ProtocolError::InvalidParamConstraint { .. })
        ));

        assert!(matches!(
            RpcRequest::parse(request(
                "browser_snapshot",
                json!({"mode": "text", "tab_id": 7, "selector": null}),
                false,
            )),
            Err(ProtocolError::InvalidParamConstraint { .. })
        ));
        assert!(RpcRequest::parse(request(
            "browser_developer",
            json!({"action": "Runtime.evaluate", "params": {"returnByValue": null}}),
            true,
        ))
        .is_ok());
    }

    #[test]
    fn dedicated_task_windows_are_background_only() {
        let (_, params) = RpcRequest::parse(request(
            "browser_open",
            json!({
                "mode": "create",
                "url": "https://example.com/workspace",
                "placement": "new_window"
            }),
            true,
        ))
        .unwrap();
        assert!(matches!(
            params,
            MethodParams::Open(BrowserOpenParams::Create {
                background: true,
                placement: BrowserOpenPlacement::NewWindow,
                ..
            })
        ));

        assert!(matches!(
            RpcRequest::parse(request(
                "browser_open",
                json!({
                    "mode": "create",
                    "placement": "new_window",
                    "background": false
                }),
                true,
            )),
            Err(ProtocolError::InvalidParamConstraint { .. })
        ));
    }

    #[test]
    fn reattach_open_accepts_only_mode_and_positive_chrome_tab_id() {
        for tab_id in [1, i32::MAX as u64] {
            let fields = json!({"mode": "reattach", "tab_id": tab_id});
            let (_, params) =
                RpcRequest::parse(request("browser_open", fields.clone(), true)).unwrap();
            assert!(matches!(
                params,
                MethodParams::Open(BrowserOpenParams::Reattach { tab_id: id }) if id == tab_id
            ));
            assert_eq!(params.value(), fields);
        }
        for fields in [
            json!({"mode": "reattach"}),
            json!({"mode": "reattach", "tab_id": 0}),
            json!({"mode": "reattach", "tab_id": -1}),
            json!({"mode": "reattach", "tab_id": 1.5}),
            json!({"mode": "reattach", "tab_id": "1"}),
            json!({"mode": "reattach", "tab_id": 2147483648_u64}),
            json!({"mode": "reattach", "tab_id": 1, "url": "https://example.com/"}),
            json!({"mode": "reattach", "tab_id": 1, "background": true}),
            json!({"mode": "reattach", "tab_id": 1, "placement": "task"}),
            json!({"mode": "reattach", "tab_id": 1, "reattach_scope": "a".repeat(64)}),
        ] {
            assert!(RpcRequest::parse(request("browser_open", fields, true)).is_err());
        }
        assert!(RpcRequest::parse(request(
            "agenttab.finish",
            json!({"reattach_scope": "a".repeat(64)}),
            false,
        ))
        .is_err());
    }

    #[test]
    fn typed_actions_require_revision_and_reject_unknown_fields() {
        let valid = json!({
            "protocol": RPC_PROTOCOL,
            "version": 1,
            "request_id": "r3",
            "idempotency_key": Uuid::now_v7(),
            "method": "browser_act",
            "params": {
                "tab_id": 7,
                "expected_page_revision": 11,
                "actions": [{"kind": "click", "ref": "e4"}]
            }
        });
        assert!(matches!(
            RpcRequest::parse(valid).unwrap().1,
            MethodParams::Act(_)
        ));

        let unknown_action_field = json!({
            "protocol": RPC_PROTOCOL,
            "version": 1,
            "request_id": "r4",
            "idempotency_key": Uuid::now_v7(),
            "method": "browser_act",
            "params": {
                "tab_id": 7,
                "expected_page_revision": 11,
                "actions": [{"kind": "click", "ref": "e4", "x": 1}]
            }
        });
        assert!(RpcRequest::parse(unknown_action_field).is_err());
    }
    #[test]
    fn standard_press_action_requires_a_target_and_supported_key() {
        let valid = json!({
            "tab_id": 7,
            "expected_page_revision": 11,
            "actions": [{"kind": "press", "selector": "button.submit", "key": "Enter"}]
        });
        assert!(matches!(
            RpcRequest::parse(request("browser_act", valid, true)).unwrap().1,
            MethodParams::Act(BrowserActParams { actions, .. })
                if matches!(
                    actions.as_slice(),
                    [BrowserAction::Press {
                        r#ref: None,
                        selector: Some(selector),
                        key: PressKey::Enter,
                        ..
                    }] if selector == "button.submit"
                )
        ));

        for action in [
            json!({"kind": "press", "key": "Enter"}),
            json!({"kind": "press", "ref": "e4", "selector": "button", "key": "Enter"}),
            json!({"kind": "press", "ref": "e4", "key": "Shift"}),
            json!({"kind": "press", "ref": "e4", "key": "a"}),
            json!({"kind": "press", "ref": "e4", "key": "a", "modifiers": ["Control", "Meta"]}),
            json!({"kind": "press", "ref": "e4", "key": "a", "modifiers": ["Control", "Control"]}),
        ] {
            assert!(RpcRequest::parse(request(
                "browser_act",
                json!({"tab_id": 7, "expected_page_revision": 11, "actions": [action]}),
                true,
            ))
            .is_err());
        }
    }
    #[test]
    fn reliability_action_and_wait_contracts_are_strict() {
        let act = json!({
            "tab_id": 7,
            "expected_page_revision": 11,
            "actions": [
                {"kind": "hover", "selector": "button", "frame_id": "frame-1"},
                {"kind": "double_click", "ref": "e4", "frame_id": "frame-1"},
                {"kind": "context_click", "ref": "e5"},
                {"kind": "press", "ref": "e6", "key": "z", "modifiers": ["Control", "Shift"]},
                {"kind": "dialog", "decision": "accept", "prompt_text": "answer"}
            ]
        });
        assert!(RpcRequest::parse(request("browser_act", act, true)).is_ok());
        assert!(RpcRequest::parse(request(
            "browser_wait",
            json!({"tab_id": 7, "condition": {"kind": "selector", "value": "input", "state": "visible", "frame_id": "frame-1"}}),
            false,
        )).is_ok());
        assert!(RpcRequest::parse(request(
            "browser_wait",
            json!({"tab_id": 7, "condition": {"kind": "value", "selector": "input", "value": "ready", "frame_id": "frame-1"}}),
            false,
        )).is_ok());
        assert!(RpcRequest::parse(request(
            "browser_wait",
            json!({"tab_id": 7, "condition": {"kind": "challenge_cleared", "challenge_id": "chl_3k9w2m7q8x1v5b0n4c6z"}, "timeout_ms": 60000}),
            false,
        )).is_ok());
        for invalid_condition in [
            json!({"kind": "challenge_cleared"}),
            json!({"kind": "challenge_cleared", "challenge_id": "chl_short"}),
            json!({"kind": "challenge_cleared", "challenge_id": "xyz_3k9w2m7q8x1v5b0n4c6z"}),
            json!({"kind": "challenge_cleared", "challenge_id": "chl_3K9W2M7Q8X1V5B0N4C6Z"}),
            json!({"kind": "challenge_cleared", "challenge_id": "chl_3k9w2m7q8x1v5b0n4c6zz"}),
            json!({"kind": "challenge_cleared", "challenge_id": "chl_3k9w2m7q8x1v5b0n4c6é"}),
            json!({"kind": "challenge_cleared", "challenge_id": "chl_3k9w2m7q8x1v5b0n4c6z", "value": "x"}),
        ] {
            assert!(RpcRequest::parse(request(
                "browser_wait",
                json!({"tab_id": 7, "condition": invalid_condition}),
                false,
            ))
            .is_err());
        }
        for (method, params, mutation) in [
            (
                "browser_act",
                json!({"tab_id": 7, "expected_page_revision": 11, "actions": [{"kind": "dialog", "decision": "dismiss", "prompt_text": "no"}]}),
                true,
            ),
            (
                "browser_act",
                json!({"tab_id": 7, "expected_page_revision": 11, "actions": [{"kind": "press", "ref": "e4", "key": "a"}]}),
                true,
            ),
            (
                "browser_wait",
                json!({"tab_id": 7, "condition": {"kind": "download", "after": ""}}),
                false,
            ),
        ] {
            assert!(RpcRequest::parse(request(method, params, mutation)).is_err());
        }
    }

    #[test]
    fn runtime_constraints_match_action_schema_boundaries() {
        let history = request(
            "browser_act",
            json!({
                "tab_id": 7,
                "expected_page_revision": 11,
                "actions": [
                    {"kind": "go_back"},
                    {"kind": "select", "ref": "e1", "value": ""},
                    {"kind": "scroll", "delta_x": 100000, "delta_y": -100000}
                ],
                "intent": "é".repeat(MAX_ACT_INTENT_CHARS)
            }),
            true,
        );
        assert!(RpcRequest::parse(history).is_ok());

        for params in [
            json!({"tab_id": 7, "expected_page_revision": 11, "actions": []}),
            json!({
                "tab_id": 7,
                "expected_page_revision": 11,
                "actions": [{"kind": "scroll", "delta_x": 100001, "delta_y": 0}]
            }),
            json!({
                "tab_id": 7,
                "expected_page_revision": 11,
                "actions": [{"kind": "click", "ref": ""}]
            }),
            json!({
                "tab_id": 7,
                "expected_page_revision": 11,
                "actions": [{"kind": "go_back"}],
                "intent": ""
            }),
            json!({
                "tab_id": 7,
                "expected_page_revision": 11,
                "actions": [{"kind": "go_back"}],
                "intent": "x".repeat(MAX_ACT_INTENT_CHARS + 1)
            }),
            json!({
                "tab_id": 7,
                "expected_page_revision": 11,
                "actions": [{"kind": "go_back"}],
                "intent": "Open the\nbookmarks"
            }),
        ] {
            assert!(matches!(
                RpcRequest::parse(request("browser_act", params, true)),
                Err(ProtocolError::InvalidParamConstraint { .. })
            ));
        }
    }

    #[test]
    fn snapshot_accessibility_queries_are_bounded_and_mode_specific() {
        for query in [
            json!({}),
            json!({"role": "BUTTON"}),
            json!({"name": "message"}),
            json!({"role": "button", "name": "More message options"}),
        ] {
            let params = json!({
                "tab_id": 1, "mode": "accessibility", "frame_id": "frame-1",
                "root_ref": "rt1.root", "max_nodes": 1, "query": query,
            });
            let (_, parsed) =
                RpcRequest::parse(request("browser_snapshot", params.clone(), false)).unwrap();
            assert_eq!(parsed.value(), params);
        }
        for query in [
            json!(null),
            json!([]),
            json!(["button", "options"]),
            json!("button"),
            json!(1),
            json!({"role": null}),
            json!({"name": null}),
            json!({"role": 1}),
            json!({"name": true}),
            json!({"role": ""}),
            json!({"name": ""}),
            json!({"role": "x".repeat(257)}),
            json!({"name": "x".repeat(2049)}),
            json!({"description": "message"}),
            json!({"role": "button", "extra": true}),
        ] {
            assert!(RpcRequest::parse(request(
                "browser_snapshot",
                json!({"tab_id": 1, "mode": "accessibility", "query": query}),
                false,
            ))
            .is_err());
        }
        for mode in ["text", "html", "screenshot"] {
            assert!(RpcRequest::parse(request(
                "browser_snapshot",
                json!({"tab_id": 1, "mode": mode, "query": {"role": "button"}}),
                false,
            ))
            .is_err());
        }
    }

    #[test]
    fn runtime_constraints_reject_schema_invalid_limits() {
        for (method, params, mutation) in [
            (
                "browser_open",
                json!({"mode": "create", "url": "file:///private"}),
                true,
            ),
            (
                "browser_snapshot",
                json!({"mode": "accessibility", "tab_id": 1, "max_nodes": 5001}),
                false,
            ),
            (
                "browser_wait",
                json!({"tab_id": 1, "condition": {"kind": "load"}, "timeout_ms": 0}),
                false,
            ),
            (
                "browser_handoff",
                json!({
                    "operation": "request",
                    "tab_id": 1,
                    "expected_page_revision": 1,
                    "prompt": "",
                    "completion": {"kind": "url", "value": "https://example.test/"}
                }),
                true,
            ),
            ("browser_commit", json!({"staged_token": "short"}), true),
            (
                "browser_developer",
                json!({"action": "", "params": {}}),
                true,
            ),
        ] {
            assert!(matches!(
                RpcRequest::parse(request(method, params, mutation)),
                Err(ProtocolError::InvalidParamConstraint { .. })
            ));
        }
    }

    #[test]
    fn handoff_notice_operations_use_the_discriminated_request_union() {
        let (_, request_params) = RpcRequest::parse(request(
            "browser_handoff",
            json!({
                "operation": "request",
                "tab_id": 1,
                "expected_page_revision": 2,
                "prompt": "Complete the browser step",
                "completion": {"kind": "selector", "value": "body"},
            }),
            true,
        ))
        .unwrap();
        assert!(matches!(
            request_params,
            MethodParams::Handoff(BrowserHandoffParams::Request {
                timeout_ms: None,
                completion: Some(HandoffCompletion::Selector { value }),
                ..
            }) if value == "body"
        ));

        let (_, challenge_params) = RpcRequest::parse(request(
            "browser_handoff",
            json!({
                "operation": "request",
                "tab_id": 1,
                "expected_page_revision": 2,
                "prompt": "Complete the challenge",
                "completion": {"kind": "challenge_cleared", "value": "chl_3k9w2m7q8x1v5b0n4c6z"},
            }),
            true,
        ))
        .unwrap();
        assert!(matches!(
            challenge_params,
            MethodParams::Handoff(BrowserHandoffParams::Request {
                completion: Some(HandoffCompletion::ChallengeCleared { value }),
                ..
            }) if value == "chl_3k9w2m7q8x1v5b0n4c6z"
        ));
        for invalid_completion in [
            json!({"kind": "challenge_cleared", "value": "chl_short"}),
            json!({"kind": "challenge_cleared", "value": "xyz_3k9w2m7q8x1v5b0n4c6z"}),
            json!({"kind": "challenge_cleared", "value": "chl_3K9W2M7Q8X1V5B0N4C6Z"}),
            json!({"kind": "challenge_cleared", "value": "chl_3k9w2m7q8x1v5b0n4c6zz"}),
            json!({"kind": "challenge_cleared", "value": "chl_3k9w2m7q8x1v5b0n4c6é"}),
            json!({"kind": "challenge_cleared", "value": ""}),
        ] {
            assert!(matches!(
                RpcRequest::parse(request(
                    "browser_handoff",
                    json!({
                        "operation": "request",
                        "tab_id": 1,
                        "expected_page_revision": 2,
                        "prompt": "Complete the challenge",
                        "completion": invalid_completion,
                    }),
                    true,
                )),
                Err(ProtocolError::InvalidParamConstraint { .. })
            ));
        }
        for invalid_completion in [
            json!({"kind": "challenge_cleared"}),
            json!({"kind": "challenge_cleared", "value": "chl_3k9w2m7q8x1v5b0n4c6z", "extra": 1}),
            json!({"kind": "challenge_cleared", "challenge_id": "chl_3k9w2m7q8x1v5b0n4c6z"}),
        ] {
            assert!(RpcRequest::parse(request(
                "browser_handoff",
                json!({
                    "operation": "request",
                    "tab_id": 1,
                    "expected_page_revision": 2,
                    "prompt": "Complete the challenge",
                    "completion": invalid_completion,
                }),
                true,
            ))
            .is_err());
        }

        for operation in ["status", "resolve", "dismiss"] {
            let (_, params) = RpcRequest::parse(request(
                "browser_handoff",
                json!({"operation": operation, "notice_id": "notice-1"}),
                true,
            ))
            .unwrap();
            assert!(matches!(params, MethodParams::Handoff(_)));
        }
        for operation in ["status", "resolve", "dismiss"] {
            assert!(matches!(
                RpcRequest::parse(request(
                    "browser_handoff",
                    json!({"operation": operation, "notice_id": ""}),
                    true,
                )),
                Err(ProtocolError::InvalidParamConstraint { .. })
            ));
        }
    }

    fn fill_email_params() -> Value {
        json!({
            "action": "fill_email",
            "tab_id": 4,
            "expected_page_revision": 9,
            "message_id": "18f2a9c4b7e1d03a",
            "recipient": "member+signup@example.test",
            "purpose": "signup",
            "otp_refs": ["e1"],
        })
    }

    #[test]
    fn credential_fill_email_accepts_only_non_secret_routing_metadata() {
        let (_, single) =
            RpcRequest::parse(request("browser_credentials", fill_email_params(), true)).unwrap();
        assert!(matches!(
            &single,
            MethodParams::Credentials(BrowserCredentialsParams::FillEmail {
                tab_id: 4,
                expected_page_revision: 9,
                message_id,
                recipient,
                purpose,
                otp_refs,
            }) if message_id == "18f2a9c4b7e1d03a"
                && recipient == "member+signup@example.test"
                && purpose == "signup"
                && otp_refs == &["e1"]
        ));

        let mut split = fill_email_params();
        split["purpose"] = json!("email_sign_in");
        split["message_id"] = json!("ABCDEF0123456789");
        split["otp_refs"] = json!(["e1", "e2", "e3", "e4", "e5", "e6"]);
        let (_, split) = RpcRequest::parse(request("browser_credentials", split, true)).unwrap();
        assert!(matches!(
            &split,
            MethodParams::Credentials(BrowserCredentialsParams::FillEmail { otp_refs, .. })
                if otp_refs.len() == 6
        ));

        let mut maximum = fill_email_params();
        maximum["message_id"] = json!("f".repeat(MAX_EMAIL_MESSAGE_ID_CHARS));
        maximum["recipient"] = json!(format!("{}@{}", "a".repeat(64), "b".repeat(255)));
        maximum["otp_refs"] = json!((0..MAX_EMAIL_CODE_REFS)
            .map(|index| format!("{index:0>256}"))
            .collect::<Vec<_>>());
        assert!(RpcRequest::parse(request("browser_credentials", maximum, true)).is_ok());

        let mut minimum = fill_email_params();
        minimum["recipient"] = json!("a@b");
        minimum["message_id"] = json!("0");
        assert!(RpcRequest::parse(request("browser_credentials", minimum, true)).is_ok());
    }

    #[test]
    fn credential_fill_email_rejects_secrets_mixed_fields_and_unbounded_values() {
        for (field, value) in [
            ("credential_token", json!("t".repeat(32))),
            ("username_ref", json!("e1")),
            ("password_ref", json!("e2")),
            ("otp_ref", json!("e3")),
            ("code", json!("123456")),
            ("value", json!("123456")),
            ("origin", json!("https://example.test")),
            ("query", json!("from:example.test")),
            ("submit_ref", json!("e9")),
        ] {
            let mut params = fill_email_params();
            params[field] = value;
            assert!(
                matches!(
                    RpcRequest::parse(request("browser_credentials", params, true)),
                    Err(ProtocolError::InvalidParams { .. })
                ),
                "fill_email accepted forbidden field {field}"
            );
        }
        for field in [
            "tab_id",
            "expected_page_revision",
            "message_id",
            "recipient",
            "purpose",
            "otp_refs",
        ] {
            let mut params = fill_email_params();
            params.as_object_mut().unwrap().remove(field);
            assert!(
                matches!(
                    RpcRequest::parse(request("browser_credentials", params, true)),
                    Err(ProtocolError::InvalidParams { .. })
                ),
                "fill_email accepted a request without {field}"
            );
        }
        let oversized_refs = (0..=MAX_EMAIL_CODE_REFS)
            .map(|index| format!("e{index}"))
            .collect::<Vec<_>>();
        for (field, value) in [
            ("message_id", json!("")),
            ("message_id", json!("18f2a9c4b7e1d03g")),
            ("message_id", json!("18f2-a9c4")),
            (
                "message_id",
                json!("f".repeat(MAX_EMAIL_MESSAGE_ID_CHARS + 1)),
            ),
            ("recipient", json!("ab")),
            ("recipient", json!("member.example.test")),
            ("recipient", json!("@example.test")),
            ("recipient", json!("member@")),
            ("recipient", json!("member@one@example.test")),
            (
                "recipient",
                json!("member@example.test\r\nBcc: other@example.test"),
            ),
            ("recipient", json!("member@example.test\n")),
            ("recipient", json!("member\0@example.test")),
            ("recipient", json!("member @example.test")),
            (
                "recipient",
                json!("member@example.test, other@example.test"),
            ),
            ("recipient", json!("Member <member@example.test>")),
            ("recipient", json!("mémber@example.test")),
            (
                "recipient",
                json!(format!("{}@example.test", "a".repeat(65))),
            ),
            ("recipient", json!(format!("a@{}", "b".repeat(256)))),
            ("purpose", json!("mfa")),
            ("purpose", json!("two_factor")),
            ("purpose", json!("")),
            ("otp_refs", json!([])),
            ("otp_refs", json!(oversized_refs)),
            ("otp_refs", json!(["e1", "e1"])),
            ("otp_refs", json!(["e1", "e2", "e1"])),
            ("otp_refs", json!([""])),
            ("otp_refs", json!(["r".repeat(MAX_REF_CHARS + 1)])),
        ] {
            let mut params = fill_email_params();
            params[field] = value;
            assert!(
                matches!(
                    RpcRequest::parse(request("browser_credentials", params, true)),
                    Err(ProtocolError::InvalidParams { .. }
                        | ProtocolError::InvalidParamConstraint { .. })
                ),
                "fill_email accepted invalid {field}"
            );
        }
        for (field, value) in [
            ("purpose", json!(["signup"])),
            ("otp_refs", json!("e1")),
            ("otp_refs", json!([1, 2, 3, 4])),
            ("message_id", json!(18)),
        ] {
            let mut params = fill_email_params();
            params[field] = value;
            assert!(matches!(
                RpcRequest::parse(request("browser_credentials", params, true)),
                Err(ProtocolError::InvalidParams { .. })
            ));
        }
    }

    #[test]
    fn credential_one_password_actions_reject_email_code_fields() {
        let (_, fill) = RpcRequest::parse(request(
            "browser_credentials",
            json!({
                "action": "fill",
                "tab_id": 4,
                "expected_page_revision": 9,
                "credential_token": "t".repeat(32),
                "otp_ref": "e3",
            }),
            true,
        ))
        .unwrap();
        assert!(matches!(
            &fill,
            MethodParams::Credentials(BrowserCredentialsParams::Fill { otp_ref: Some(value), .. })
                if value == "e3"
        ));
        for (action, field, value) in [
            ("prepare", "otp_refs", json!(["e1"])),
            ("prepare", "recipient", json!("member@example.test")),
            ("fill", "otp_refs", json!(["e1"])),
            ("fill", "message_id", json!("18f2a9c4b7e1d03a")),
            ("next", "purpose", json!("signup")),
        ] {
            let mut params = json!({
                "action": action,
                "tab_id": 4,
                "expected_page_revision": 9,
            });
            if action != "prepare" {
                params["credential_token"] = json!("t".repeat(32));
                params["password_ref"] = json!("e2");
            }
            params[field] = value;
            assert!(
                matches!(
                    RpcRequest::parse(request("browser_credentials", params, true)),
                    Err(ProtocolError::InvalidParams { .. })
                ),
                "{action} accepted email-code field {field}"
            );
        }
        assert!(matches!(
            RpcRequest::parse(request("browser_credentials", fill_email_params(), false)),
            Err(ProtocolError::MissingIdempotencyKey(
                RpcMethod::BrowserCredentials
            ))
        ));
    }

    #[test]
    fn credential_fill_email_schema_branch_matches_runtime_bounds() {
        let schema: Value = serde_json::from_str(
            RPC_SCHEMA_ASSETS
                .iter()
                .find_map(|(name, schema)| (*name == "browser_credentials").then_some(*schema))
                .unwrap(),
        )
        .unwrap();
        let branch = schema.pointer("/$defs/email_code").unwrap();
        assert_eq!(branch["additionalProperties"], json!(false));
        assert_eq!(
            branch["required"],
            json!([
                "action",
                "tab_id",
                "expected_page_revision",
                "message_id",
                "recipient",
                "purpose",
                "otp_refs"
            ])
        );
        let properties = branch["properties"].as_object().unwrap();
        assert_eq!(properties.len(), 7);
        assert_eq!(properties["action"], json!({"const": "fill_email"}));
        assert_eq!(properties["purpose"]["enum"], json!(EMAIL_CODE_PURPOSES));
        assert_eq!(
            properties["message_id"]["maxLength"],
            json!(MAX_EMAIL_MESSAGE_ID_CHARS)
        );
        assert_eq!(
            properties["recipient"]["minLength"],
            json!(MIN_EMAIL_ADDRESS_CHARS)
        );
        assert_eq!(
            properties["recipient"]["maxLength"],
            json!(MAX_EMAIL_ADDRESS_CHARS)
        );
        assert_eq!(
            properties["otp_refs"]["maxItems"],
            json!(MAX_EMAIL_CODE_REFS)
        );
        assert_eq!(properties["otp_refs"]["uniqueItems"], json!(true));
        assert!(schema["oneOf"]
            .as_array()
            .unwrap()
            .contains(&json!({"$ref": "#/$defs/email_code"})));
    }

    #[test]
    fn credential_capture_carries_a_destination_name_and_never_a_value() {
        let params = json!({
            "action": "capture",
            "tab_id": 4,
            "expected_page_revision": 9,
            "source_ref": "e12",
            "secret_name": "VESPPER_API_KEY",
        });
        let (_, parsed) =
            RpcRequest::parse(request("browser_credentials", params.clone(), true)).unwrap();
        assert!(matches!(
            &parsed,
            MethodParams::Credentials(BrowserCredentialsParams::Capture {
                tab_id: 4,
                expected_page_revision: 9,
                source_ref,
                secret_name,
                overwrite: false,
            }) if source_ref == "e12" && secret_name == "VESPPER_API_KEY"
        ));
        for name in [
            "",
            "lower",
            "1KEY",
            "_KEY",
            "KEY-NAME",
            "KEY NAME",
            &"K".repeat(129),
        ] {
            let mut invalid = params.clone();
            invalid["secret_name"] = json!(name);
            assert!(
                RpcRequest::parse(request("browser_credentials", invalid, true)).is_err(),
                "capture accepted secret_name {name:?}"
            );
        }
        for (field, value) in [
            ("value", json!("tok-live-secret")),
            ("credential_token", json!("t".repeat(32))),
        ] {
            let mut extra = params.clone();
            extra[field] = value;
            assert!(
                RpcRequest::parse(request("browser_credentials", extra, true)).is_err(),
                "capture accepted extra field {field}"
            );
        }
        let mut empty_ref = params;
        empty_ref["source_ref"] = json!("");
        assert!(RpcRequest::parse(request("browser_credentials", empty_ref, true)).is_err());
    }

    #[test]
    fn credential_capture_schema_branch_matches_runtime_bounds() {
        let schema: Value = serde_json::from_str(
            RPC_SCHEMA_ASSETS
                .iter()
                .find_map(|(name, schema)| (*name == "browser_credentials").then_some(*schema))
                .unwrap(),
        )
        .unwrap();
        let branch = schema.pointer("/$defs/secret_capture").unwrap();
        assert_eq!(branch["additionalProperties"], json!(false));
        let properties = branch["properties"].as_object().unwrap();
        assert_eq!(properties["action"], json!({"const": "capture"}));
        assert_eq!(
            properties["secret_name"]["maxLength"],
            json!(MAX_SECRET_NAME_CHARS)
        );
        assert!(is_secret_name("A") && is_secret_name(&"A".repeat(MAX_SECRET_NAME_CHARS)));
        assert!(schema["oneOf"]
            .as_array()
            .unwrap()
            .contains(&json!({"$ref": "#/$defs/secret_capture"})));
    }

    #[test]
    fn session_capture_carries_only_a_destination_name() {
        let params = json!({
            "action": "capture_session",
            "tab_id": 4,
            "expected_page_revision": 9,
            "secret_name": "VESPPER_SESSION_TOKEN",
        });
        let (_, parsed) =
            RpcRequest::parse(request("browser_credentials", params.clone(), true)).unwrap();
        assert!(matches!(
            &parsed,
            MethodParams::Credentials(BrowserCredentialsParams::CaptureSession {
                tab_id: 4,
                expected_page_revision: 9,
                secret_name,
                overwrite: false,
            }) if secret_name == "VESPPER_SESSION_TOKEN"
        ));
        for (field, value) in [
            ("value", json!("tok-live-secret")),
            ("source_ref", json!("e12")),
            ("origin", json!("https://stage.example")),
        ] {
            let mut extra = params.clone();
            extra[field] = value;
            assert!(
                RpcRequest::parse(request("browser_credentials", extra, true)).is_err(),
                "capture_session accepted extra field {field}"
            );
        }
        let mut invalid = params;
        invalid["secret_name"] = json!("lower");
        assert!(RpcRequest::parse(request("browser_credentials", invalid, true)).is_err());
    }

    #[test]
    fn session_capture_schema_branch_matches_runtime_bounds() {
        let schema: Value = serde_json::from_str(
            RPC_SCHEMA_ASSETS
                .iter()
                .find_map(|(name, schema)| (*name == "browser_credentials").then_some(*schema))
                .unwrap(),
        )
        .unwrap();
        let branch = schema.pointer("/$defs/session_capture").unwrap();
        assert_eq!(branch["additionalProperties"], json!(false));
        let properties = branch["properties"].as_object().unwrap();
        assert_eq!(properties["action"], json!({"const": "capture_session"}));
        assert_eq!(
            properties["secret_name"]["maxLength"],
            json!(MAX_SECRET_NAME_CHARS)
        );
        assert!(schema["oneOf"]
            .as_array()
            .unwrap()
            .contains(&json!({"$ref": "#/$defs/session_capture"})));
    }

    #[test]
    fn screenshot_encoding_constraints_match_the_public_schema() {
        let (_, valid) = RpcRequest::parse(request(
            "browser_snapshot",
            json!({
                "mode": "screenshot",
                "tab_id": 7,
                "format": "webp",
                "quality": 72,
                "max_width": 1280,
                "max_height": 720,
                "max_bytes": 500000
            }),
            false,
        ))
        .unwrap();
        assert!(matches!(
            valid,
            MethodParams::Snapshot(BrowserSnapshotParams::Screenshot {
                format: Some(ScreenshotFormat::Webp),
                quality: Some(72),
                max_width: Some(1280),
                max_height: Some(720),
                max_bytes: Some(500000),
                ..
            })
        ));

        for params in [
            json!({"mode": "screenshot", "tab_id": 7, "format": "png", "quality": 80}),
            json!({"mode": "screenshot", "tab_id": 7, "max_bytes": 750001}),
            json!({"mode": "screenshot", "tab_id": 7, "max_width": 16385}),
            json!({"mode": "screenshot", "tab_id": 7, "selector": "main", "full_page": true}),
            json!({"mode": "html", "tab_id": 7, "max_bytes": 1000001}),
        ] {
            assert!(matches!(
                RpcRequest::parse(request("browser_snapshot", params, false)),
                Err(ProtocolError::InvalidParamConstraint { .. })
                    | Err(ProtocolError::InvalidParams { .. })
            ));
        }
    }

    #[test]
    fn selector_addressing_and_task_close_match_the_public_schema() {
        let (_, snapshot) = RpcRequest::parse(request(
            "browser_snapshot",
            json!({
                "mode": "html",
                "tab_id": 7,
                "selector": "[data-message-author-role=\"assistant\"]",
                "match": "last"
            }),
            false,
        ))
        .unwrap();
        assert!(matches!(
            snapshot,
            MethodParams::Snapshot(BrowserSnapshotParams::Html {
                r#match: Some(SnapshotSelectorMatch::Last),
                ..
            })
        ));
        assert!(matches!(
            RpcRequest::parse(request(
                "browser_snapshot",
                json!({"mode": "html", "tab_id": 7, "match": "last"}),
                false,
            )),
            Err(ProtocolError::InvalidParamConstraint { .. })
        ));

        let (_, upload) = RpcRequest::parse(request(
            "browser_act",
            json!({
                "tab_id": 7,
                "expected_page_revision": 1,
                "actions": [{
                    "kind": "upload_file",
                    "selector": "input[type=\"file\"]",
                    "files": ["/tmp/a.png"]
                }]
            }),
            true,
        ))
        .unwrap();
        assert!(matches!(
            upload,
            MethodParams::Act(BrowserActParams { actions, .. })
                if matches!(
                    actions.as_slice(),
                    [BrowserAction::UploadFile {
                        r#ref: None,
                        selector: Some(selector),
                        ..
                    }] if selector == "input[type=\"file\"]"
                )
        ));

        for action in [
            json!({"kind": "upload_file", "files": ["/tmp/a.png"]}),
            json!({
                "kind": "upload_file",
                "ref": "r1-2",
                "selector": "input[type=\"file\"]",
                "files": ["/tmp/a.png"]
            }),
        ] {
            assert!(RpcRequest::parse(request(
                "browser_act",
                json!({
                    "tab_id": 7,
                    "expected_page_revision": 1,
                    "actions": [action]
                }),
                true,
            ))
            .is_err());
        }

        let (_, act_selectors) = RpcRequest::parse(request(
            "browser_act",
            json!({
                "tab_id": 7,
                "expected_page_revision": 1,
                "actions": [
                    {"kind": "click", "selector": "button.submit"},
                    {"kind": "type", "selector": "input.search", "text": "agenttab"},
                    {"kind": "fill", "selector": "input.email", "text": "test@example.com"}
                ]
            }),
            true,
        ))
        .unwrap();
        assert!(matches!(
            act_selectors,
            MethodParams::Act(BrowserActParams { actions, .. })
                if matches!(
                    actions.as_slice(),
                    [
                        BrowserAction::Click { selector: Some(sel1), r#ref: None, .. },
                        BrowserAction::Type { selector: Some(sel2), r#ref: None, text: t1, .. },
                        BrowserAction::Fill { selector: Some(sel3), r#ref: None, text: t2, .. },
                    ] if sel1 == "button.submit" && sel2 == "input.search" && t1 == "agenttab" && sel3 == "input.email" && t2 == "test@example.com"
                )
        ));

        for (value, accepted) in [
            (
                json!({"kind": "click", "selector": "canvas", "x": 0.25, "y": 0.75}),
                true,
            ),
            (
                json!({"kind": "click", "selector": "button", "frame_id": "frame-1"}),
                true,
            ),
            (
                json!({"kind": "click", "selector": "canvas", "x": 0.25}),
                false,
            ),
            (
                json!({"kind": "click", "selector": "canvas", "y": 0.75}),
                false,
            ),
            (
                json!({"kind": "click", "selector": "canvas", "x": -0.01, "y": 0.75}),
                false,
            ),
            (
                json!({"kind": "click", "selector": "canvas", "x": 0.25, "y": 1.0}),
                false,
            ),
            (
                json!({"kind": "click", "selector": "canvas", "frame_id": "frame-1", "x": 0.25, "y": 0.75}),
                false,
            ),
            (
                json!({"kind": "click", "ref": "7:opaque", "selector": "canvas", "x": 0.25, "y": 0.75}),
                false,
            ),
        ] {
            let parsed = RpcRequest::parse(request(
                "browser_act",
                json!({"tab_id": 7, "expected_page_revision": 1, "actions": [value]}),
                true,
            ));
            assert_eq!(parsed.is_ok(), accepted);
        }

        for action in [
            json!({"kind": "click"}),
            json!({"kind": "click", "ref": "e1", "selector": "button"}),
            json!({"kind": "type", "text": "hello"}),
            json!({"kind": "type", "ref": "e1", "selector": "input", "text": "hello"}),
            json!({"kind": "fill", "text": "hello"}),
            json!({"kind": "fill", "ref": "e1", "selector": "input", "text": "hello"}),
        ] {
            assert!(RpcRequest::parse(request(
                "browser_act",
                json!({
                    "tab_id": 7,
                    "expected_page_revision": 1,
                    "actions": [action]
                }),
                true,
            ))
            .is_err());
        }

        let (_, close) = RpcRequest::parse(request("agenttab.close", json!({}), false)).unwrap();
        assert!(matches!(close, MethodParams::Close(_)));

        let (_, finish) = RpcRequest::parse(request(
            "agenttab.finish",
            json!({"disposition": "auto", "keep_tab_ids": [7, 9]}),
            false,
        ))
        .unwrap();
        assert!(matches!(
            finish,
            MethodParams::Finish(AgenttabFinishParams {
                disposition: FinishDisposition::Auto,
                keep_tab_ids,
            }) if keep_tab_ids == vec![7, 9]
        ));
        assert!(RpcRequest::parse(request(
            "agenttab.finish",
            json!({"disposition": "auto", "keep_tab_ids": [7, 7]}),
            false,
        ))
        .is_err());
    }

    #[test]
    fn connection_runtime_constraints_match_schema() {
        assert!(matches!(
            ConnectionInit::parse(json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "kind": "connect",
                "conversation_id": ""
            })),
            Err(ProtocolError::InvalidConnection(_))
        ));
        assert!(matches!(
            ConnectionInit::parse(json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "kind": "connect",
                "resume_capability": "short"
            })),
            Err(ProtocolError::InvalidConnection(_))
        ));
        let confirmation = ResumeCapabilityConfirm::parse(json!({
            "protocol": RPC_PROTOCOL,
            "version": PROTOCOL_VERSION,
            "kind": "resume_confirm",
            "connection_id": "018f22b2-4126-7c1a-8c31-3f45a783da42",
            "resume_capability": "a".repeat(32)
        }))
        .unwrap();
        assert_eq!(
            confirmation.connection_id,
            Uuid::parse_str("018f22b2-4126-7c1a-8c31-3f45a783da42").unwrap()
        );
        assert!(matches!(
            ResumeCapabilityConfirm::parse(json!({
                "protocol": RPC_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "kind": "resume_confirm",
                "connection_id": "018f22b2-4126-7c1a-8c31-3f45a783da42",
                "resume_capability": "short"
            })),
            Err(ProtocolError::InvalidConnection(_))
        ));
        assert!(ResumeCapabilityConfirm::parse(json!({
            "protocol": RPC_PROTOCOL,
            "version": PROTOCOL_VERSION,
            "kind": "resume_confirm",
            "connection_id": "018f22b2-4126-7c1a-8c31-3f45a783da42",
            "resume_capability": "a".repeat(32),
            "task_id": Uuid::new_v4()
        }))
        .is_err());
        let confirmed = ResumeCapabilityConfirmed {
            protocol: RPC_PROTOCOL.into(),
            version: PROTOCOL_VERSION,
            kind: ResumeCapabilityConfirmedKind::ResumeConfirmed,
            connection_id: confirmation.connection_id,
        };
        assert_eq!(confirmed.value()["kind"], "resume_confirmed");
    }

    #[test]
    fn reattach_capability_is_bound_separately_and_never_debugged() {
        let legacy = json!({
            "protocol": RPC_PROTOCOL,
            "version": PROTOCOL_VERSION,
            "kind": "connect",
        });
        assert_eq!(
            serde_json::to_value(ConnectionInit::parse(legacy.clone()).unwrap()).unwrap(),
            legacy
        );
        let capability = "0123456789abcdef".repeat(4);
        let mut extended_init = legacy;
        extended_init["reattach_capability"] = json!(capability);
        assert!(ConnectionInit::parse(extended_init).is_err());

        let mut input = json!({
            "protocol": RPC_PROTOCOL,
            "version": PROTOCOL_VERSION,
            "kind": "reattach_bind",
            "connection_id": Uuid::new_v4(),
        });
        assert!(ReattachBind::parse(input.clone()).is_err());
        input["reattach_capability"] = json!(capability);
        let valid = ReattachBind::parse(input.clone()).unwrap();
        assert_eq!(valid.capability(), capability);
        assert!(!format!("{valid:?}").contains(&capability));
        let acknowledgement = valid.acknowledgement();
        assert_eq!(acknowledgement["kind"], "reattach_bound");
        assert_eq!(acknowledgement["connection_id"], input["connection_id"]);
        assert!(acknowledgement.get("reattach_capability").is_none());

        for invalid in [
            json!("a".repeat(63)),
            json!("a".repeat(65)),
            json!("ABCDEF01".repeat(8)),
            json!(format!("{}\n", "a".repeat(63))),
            json!("☀".repeat(64)),
            json!(734901345),
            json!({"do-not-disclose": 734901345}),
            Value::Null,
        ] {
            input["reattach_capability"] = invalid;
            let error = ReattachBind::parse(input.clone()).unwrap_err().to_string();
            assert!(
                error.contains("64 lowercase hexadecimal characters"),
                "{error}"
            );
            assert!(!error.contains("ABCDEF01"));
            assert!(!error.contains("734901345"));
            assert!(!error.contains("do-not-disclose"));
        }
    }

    #[test]
    fn maximum_schema_bound_requests_fit_the_one_megabyte_client_frame() {
        let escaped = |count| "\0".repeat(count);
        let request_id = escaped(128);
        let ref_value = escaped(MAX_REF_CHARS);
        let action_cases = [
            json!({"kind": "type", "ref": ref_value, "text": escaped(MAX_ACTION_TEXT_CHARS)}),
            json!({"kind": "fill", "ref": escaped(MAX_REF_CHARS), "text": escaped(MAX_ACTION_TEXT_CHARS)}),
            json!({"kind": "press", "ref": escaped(MAX_REF_CHARS), "key": "ArrowDown"}),
            json!({"kind": "select", "ref": escaped(MAX_REF_CHARS), "value": escaped(MAX_ACTION_VALUE_CHARS)}),
            json!({"kind": "dialog", "decision": "accept"}),
            json!({
                "kind": "upload_file",
                "ref": escaped(MAX_REF_CHARS),
                "files": vec![escaped(MAX_UPLOAD_PATH_CHARS); MAX_UPLOAD_FILES]
            }),
            json!({"kind": "navigate", "url": format!("https://{}", escaped(MAX_URL_CHARS - 8))}),
            json!({"kind": "drag", "ref": escaped(MAX_REF_CHARS), "target_ref": escaped(MAX_REF_CHARS)}),
        ];
        for action in action_cases {
            let mut value = request(
                "browser_act",
                json!({
                    "tab_id": u64::MAX,
                    "expected_page_revision": u64::MAX,
                    "actions": vec![action; MAX_ACTIONS],
                }),
                true,
            );
            value["request_id"] = json!(request_id.clone());
            assert!(
                serde_json::to_vec(&value).unwrap().len() <= CLIENT_TO_HOST_MAX_BYTES,
                "schema-valid request exceeded the client frame"
            );
            assert!(RpcRequest::parse(value).is_ok());
        }

        let developer_params = (0..MAX_DEVELOPER_PARAMS)
            .map(|index| {
                (
                    escaped(MAX_DEVELOPER_PARAM_KEY_CHARS - 2) + &format!("{index:02}"),
                    json!(vec![
                        escaped(MAX_DEVELOPER_VALUE_CHARS);
                        MAX_DEVELOPER_ARRAY_ITEMS
                    ]),
                )
            })
            .collect::<Map<_, _>>();
        let mut developer = request(
            "browser_developer",
            json!({
                "action": escaped(128),
                "params": developer_params,
            }),
            true,
        );
        developer["request_id"] = json!(request_id);
        assert!(serde_json::to_vec(&developer).unwrap().len() <= CLIENT_TO_HOST_MAX_BYTES);
        assert!(RpcRequest::parse(developer).is_ok());

        let action_schema = RPC_SCHEMA_ASSETS
            .iter()
            .find_map(|(name, schema)| (*name == "browser_act").then_some(schema))
            .unwrap();
        let action_schema: Value = serde_json::from_str(action_schema).unwrap();
        assert_eq!(
            action_schema.pointer("/$defs/type/properties/text/maxLength"),
            Some(&json!(MAX_ACTION_TEXT_CHARS))
        );
        assert_eq!(
            action_schema.pointer("/$defs/upload_file/properties/files/maxItems"),
            Some(&json!(MAX_UPLOAD_FILES))
        );
        assert_eq!(
            action_schema.pointer("/$defs/upload_file/properties/files/items/maxLength"),
            Some(&json!(MAX_UPLOAD_PATH_CHARS))
        );
        assert!(action_schema["$defs"]["action"]["oneOf"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry == &json!({"$ref": "#/$defs/press"})));
    }

    #[test]
    fn native_error_schema_and_parser_reject_empty_or_unknown_error_fields() {
        let native_schema: Value = serde_json::from_str(NATIVE_SCHEMA).unwrap();
        let error_schema = native_schema.pointer("/$defs/rpc_error").unwrap();
        assert_eq!(error_schema["required"], json!(["code", "message"]));
        assert_eq!(error_schema["properties"]["code"]["minLength"], json!(1));
        assert_eq!(error_schema["properties"]["message"]["minLength"], json!(1));
        assert_eq!(error_schema["additionalProperties"], json!(false));

        for error in [
            json!({"code": "", "message": "failed"}),
            json!({"code": "failed", "message": ""}),
            json!({"code": "failed", "message": "failed", "recovery": null}),
            json!({"code": "failed", "message": "failed", "details": null}),
            json!({"code": "failed", "message": "failed", "extra": true}),
        ] {
            assert!(NativeResponse::parse(json!({
                "protocol": NATIVE_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "kind": "response",
                "request_id": Uuid::new_v4(),
                "outcome": "not_started",
                "error": error,
            }))
            .is_err());
        }
    }

    #[test]
    fn native_close_task_is_strict_and_versioned() {
        let request_id = Uuid::new_v4();
        let task_id = Uuid::new_v4();
        let message = native_close_task(request_id, task_id);
        let parsed = NativeCloseTask::parse(message.clone()).unwrap();
        assert_eq!(parsed.request_id, request_id);
        assert_eq!(parsed.task_id, task_id);

        let mut unknown = message;
        unknown["unexpected"] = json!(true);
        assert!(NativeCloseTask::parse(unknown).is_err());
    }

    #[test]
    fn native_finish_task_is_strict_and_versioned() {
        let request_id = Uuid::new_v4();
        let task_id = Uuid::new_v4();
        let message = native_finish_task(request_id, task_id, FinishDisposition::Auto, &[17], None);
        let parsed = NativeFinishTask::parse(message.clone()).unwrap();
        assert_eq!(parsed.request_id, request_id);
        assert_eq!(parsed.task_id, task_id);
        assert_eq!(parsed.disposition, FinishDisposition::Auto);
        assert_eq!(parsed.keep_tab_ids, vec![17]);
        assert!(parsed.reattach_scope.is_none());
        assert!(message.get("reattach_scope").is_none());

        let scope = "a0".repeat(32);
        let scoped = native_finish_task(
            request_id,
            task_id,
            FinishDisposition::Auto,
            &[17],
            Some(&scope),
        );
        assert_eq!(scoped["reattach_scope"], scope);
        assert_eq!(
            NativeFinishTask::parse(scoped.clone())
                .unwrap()
                .reattach_scope
                .as_deref(),
            Some(scope.as_str())
        );
        let mut invalid = scoped;
        invalid["reattach_scope"] = Value::Null;
        assert!(NativeFinishTask::parse(invalid).is_err());

        let mut unknown = message;
        unknown["unexpected"] = json!(true);
        assert!(NativeFinishTask::parse(unknown).is_err());
    }

    #[test]
    fn framing_is_little_endian_and_bounded_before_allocation() {
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &json!({"ok": true}), 128).unwrap();
        assert_eq!(
            u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize,
            bytes.len() - 4
        );
        assert_eq!(
            read_frame(&mut bytes.as_slice(), 128).unwrap(),
            Some(json!({"ok": true}))
        );

        let mut oversized = (129_u32).to_le_bytes().to_vec();
        oversized.extend_from_slice(b"{}");
        assert!(matches!(
            read_frame(&mut oversized.as_slice(), 128),
            Err(ProtocolError::Oversize {
                declared: 129,
                limit: 128
            })
        ));
    }

    #[test]
    fn response_constructors_emit_exactly_one_payload_branch() {
        let success = RpcResponse::success("r", Outcome::Completed, json!({"ok": true}));
        assert!(success.ok);
        assert!(success.result.is_some());
        assert!(success.error.is_none());
        let failure = RpcResponse::failure(
            "r",
            Outcome::NotStarted,
            RpcError::new("invalid_request", "bad request"),
        );
        assert!(!failure.ok);
        assert!(failure.result.is_none());
        assert!(failure.error.is_some());
    }
    #[test]
    fn legacy_handoff_native_events_are_rejected() {
        assert!(NativeEvent::parse(json!({
            "protocol": NATIVE_PROTOCOL,
            "version": PROTOCOL_VERSION,
            "kind": "event",
            "event": "handoff_changed",
            "payload": {"active": false}
        }))
        .is_err());
    }

    #[test]
    fn acknowledgement_ids_are_rejected_for_unacknowledged_events() {
        assert!(matches!(
            NativeEvent::parse(json!({
                "protocol": NATIVE_PROTOCOL,
                "version": PROTOCOL_VERSION,
                "kind": "event",
                "event": "pause_changed",
                "event_id": "not-allowed",
                "payload": {"paused": true}
            })),
            Err(ProtocolError::InvalidNativeMessage(_))
        ));
    }

    #[test]
    fn popup_commit_events_require_a_uuidv7_event_id_and_typed_binding() {
        let task_id = Uuid::now_v7();
        let valid = json!({
            "protocol": NATIVE_PROTOCOL,
            "version": PROTOCOL_VERSION,
            "kind": "event",
            "event": "popup_commit_approved",
            "event_id": Uuid::now_v7(),
            "payload": {
                "review_handle": "review-handle-000",
                "task_id": task_id,
                "tab_id": 3,
            }
        });
        assert!(matches!(
            NativeEvent::parse(valid),
            Ok((_, NativeEventPayload::PopupCommitApproved(NativePopupCommitEvent {
                task_id: parsed_task_id,
                tab_id: 3,
                ..
            }))) if parsed_task_id == task_id
        ));

        let invalid = json!({
            "protocol": NATIVE_PROTOCOL,
            "version": PROTOCOL_VERSION,
            "kind": "event",
            "event": "popup_commit_approved",
            "event_id": Uuid::new_v4(),
            "payload": {
                "review_handle": "review-handle-000",
                "task_id": task_id,
                "tab_id": 3,
            }
        });
        assert!(matches!(
            NativeEvent::parse(invalid),
            Err(ProtocolError::InvalidNativeMessage(_))
        ));
    }
}
