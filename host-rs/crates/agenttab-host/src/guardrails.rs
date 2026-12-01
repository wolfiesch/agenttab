use crate::email_codes::EmailCodePolicy;
use crate::secret_capture::SecretCapturePolicy;
use agenttab_protocol::{
    BrowserAction, BrowserCredentialsParams, BrowserOpenParams, BrowserProfileParams, MethodParams,
    NativeOriginPolicy, RpcError, RpcMethod,
};
use regex::{Regex, RegexBuilder};
use serde::Deserialize;
use serde_json::Value;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::Duration;
use thiserror::Error;
use url::Url;
use uuid::Uuid;

const MAX_POLICY_BYTES: u64 = 1024 * 1024;
const DEFAULT_DLP_MAX_FILE_BYTES: u64 = 10 * 1024 * 1024;
/// How long an upload stays readable after it reached the page. Chrome reads a
/// file input's bytes lazily, when the page reads or submits the File.
const DELIVERED_UPLOAD_RETENTION: Duration = Duration::from_secs(10 * 60);
/// Staging directories older than this are leftovers from an exited host. It
/// exceeds both the delivered-upload retention and the staged-commit lifetime.
pub(crate) const STALE_UPLOAD_AGE: Duration = Duration::from_secs(15 * 60);

pub(crate) fn reattach_unavailable() -> RpcError {
    RpcError::new(
        "reattach_unavailable",
        "The kept tab is unavailable for reattachment",
    )
}

#[derive(Debug, Error)]
pub enum GuardrailLoadError {
    #[error("I/O error while loading policy: {0}")]
    Io(#[from] std::io::Error),
    #[error("policy file exceeds 1 MiB")]
    Oversize,
    #[error("invalid AgentTab policy: {0}")]
    InvalidPolicy(#[from] serde_json::Error),
    #[error("invalid redaction pattern {pattern:?}: {source}")]
    InvalidPattern {
        pattern: String,
        source: regex::Error,
    },
    #[error("invalid 1Password policy: {0}")]
    InvalidOnePasswordPolicy(String),
    #[error("invalid email code policy: {0}")]
    InvalidEmailCodePolicy(String),
    #[error("invalid secret capture policy: {0}")]
    InvalidSecretCapturePolicy(String),
    #[error("invalid session capture policy: {0}")]
    InvalidSessionCapturePolicy(String),
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct OnePasswordPolicy {
    pub enabled: bool,
    pub account: Option<String>,
    pub executable: Option<PathBuf>,
    pub max_candidates: usize,
    pub max_attempts: usize,
    pub auth_timeout_ms: u64,
}

impl Default for OnePasswordPolicy {
    fn default() -> Self {
        Self {
            enabled: true,
            account: None,
            executable: None,
            max_candidates: 3,
            max_attempts: 3,
            auth_timeout_ms: 45_000,
        }
    }
}
/// Origin-scoped permission to copy one `Authorization` header out of an
/// owned tab. Disabled unless the policy both enables it and names the exact
/// origins, so a default install cannot reach the capability.
#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct SessionCapturePolicy {
    pub enabled: bool,
    pub origins: Vec<String>,
    pub timeout_ms: u64,
}

impl Default for SessionCapturePolicy {
    fn default() -> Self {
        Self {
            enabled: false,
            origins: Vec::new(),
            timeout_ms: 15_000,
        }
    }
}

impl SessionCapturePolicy {
    /// True only when the policy is enabled and the exact origin is listed.
    pub fn allows(&self, origin: &str) -> bool {
        self.enabled
            && self.origins.iter().any(|entry| {
                Url::parse(entry.trim())
                    .map(|url| url.origin().ascii_serialization() == origin)
                    .unwrap_or(false)
            })
    }

    pub fn validate(&self) -> Result<(), String> {
        if !(1_000..=60_000).contains(&self.timeout_ms) {
            return Err("timeout_ms must be between 1000 and 60000".into());
        }
        for (index, entry) in self.origins.iter().enumerate() {
            let position = index + 1;
            let url = Url::parse(entry.trim())
                .map_err(|_| format!("origins entry {position} is not an absolute URL"))?;
            if !matches!(url.scheme(), "http" | "https") {
                return Err(format!("origins entry {position} must use http or https"));
            }
            if !url.username().is_empty()
                || url.password().is_some()
                || url.query().is_some()
                || url.fragment().is_some()
                || url.path() != "/"
            {
                return Err(format!(
                    "origins entry {position} must be a bare scheme and host, without credentials, path, query, or fragment"
                ));
            }
            if url.host_str().unwrap_or_default().is_empty() {
                return Err(format!("origins entry {position} must name a host"));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Policy {
    developer_enabled: bool,
    audit_enabled: bool,
    denied_origins: Vec<String>,
    allowed_origins: Vec<String>,
    dlp_allowed_roots: Vec<PathBuf>,
    dlp_max_file_bytes: u64,
    redact_patterns: Vec<String>,
    one_password: OnePasswordPolicy,
    email_codes: EmailCodePolicy,
    secret_capture: SecretCapturePolicy,
    session_capture: SessionCapturePolicy,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            developer_enabled: false,
            audit_enabled: true,
            denied_origins: Vec::new(),
            allowed_origins: Vec::new(),
            dlp_allowed_roots: Vec::new(),
            dlp_max_file_bytes: DEFAULT_DLP_MAX_FILE_BYTES,
            one_password: OnePasswordPolicy::default(),
            email_codes: EmailCodePolicy::default(),
            secret_capture: SecretCapturePolicy::default(),
            session_capture: SessionCapturePolicy::default(),
            redact_patterns: Vec::new(),
        }
    }
}

#[derive(Debug)]
pub struct Guardrails {
    policy: Policy,
    redaction_patterns: Vec<Regex>,
}

impl Guardrails {
    pub fn load(path: &Path) -> Result<Self, GuardrailLoadError> {
        let policy = match fs::metadata(path) {
            Ok(metadata) => {
                if metadata.len() > MAX_POLICY_BYTES {
                    return Err(GuardrailLoadError::Oversize);
                }
                serde_json::from_slice(&fs::read(path)?)?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Policy::default(),
            Err(error) => return Err(error.into()),
        };
        Self::from_policy(policy)
    }

    #[cfg(test)]
    fn defaults() -> Self {
        Self::from_policy(Policy::default()).unwrap()
    }

    fn from_policy(policy: Policy) -> Result<Self, GuardrailLoadError> {
        let credentials = &policy.one_password;
        if !(1..=3).contains(&credentials.max_candidates) {
            return Err(GuardrailLoadError::InvalidOnePasswordPolicy(
                "max_candidates must be between 1 and 3".into(),
            ));
        }
        if !(1..=credentials.max_candidates).contains(&credentials.max_attempts) {
            return Err(GuardrailLoadError::InvalidOnePasswordPolicy(format!(
                "max_attempts must be between 1 and {}",
                credentials.max_candidates
            )));
        }
        if !(5_000..=120_000).contains(&credentials.auth_timeout_ms) {
            return Err(GuardrailLoadError::InvalidOnePasswordPolicy(
                "auth_timeout_ms must be between 5000 and 120000".into(),
            ));
        }
        if credentials.account.as_ref().is_some_and(|account| {
            account.is_empty() || account.len() > 256 || account.contains('\0')
        }) {
            return Err(GuardrailLoadError::InvalidOnePasswordPolicy(
                "account must contain between 1 and 256 non-NUL bytes".into(),
            ));
        }
        if credentials
            .executable
            .as_ref()
            .is_some_and(|executable| !executable.is_absolute())
        {
            return Err(GuardrailLoadError::InvalidOnePasswordPolicy(
                "executable must be an absolute path".into(),
            ));
        }
        policy
            .email_codes
            .validate()
            .map_err(GuardrailLoadError::InvalidEmailCodePolicy)?;
        policy
            .secret_capture
            .validate()
            .map_err(GuardrailLoadError::InvalidSecretCapturePolicy)?;
        policy
            .session_capture
            .validate()
            .map_err(GuardrailLoadError::InvalidSessionCapturePolicy)?;
        let mut patterns = vec![
            r"(?i)\bbearer\s+[a-z0-9._~+/=-]{8,}\b".to_string(),
            r"\b\d{3}-\d{2}-\d{4}\b".to_string(),
            r"\b(?:\d[ -]*?){13,19}\b".to_string(),
        ];
        patterns.extend(policy.redact_patterns.iter().cloned());
        let redaction_patterns = patterns
            .into_iter()
            .map(|pattern| {
                RegexBuilder::new(&pattern)
                    .size_limit(1024 * 1024)
                    .build()
                    .map_err(|source| GuardrailLoadError::InvalidPattern { pattern, source })
            })
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Self {
            policy,
            redaction_patterns,
        })
    }

    pub fn audit_enabled(&self) -> bool {
        self.policy.audit_enabled
    }

    pub fn one_password_policy(&self) -> &OnePasswordPolicy {
        &self.policy.one_password
    }

    pub fn email_code_policy(&self) -> &EmailCodePolicy {
        &self.policy.email_codes
    }

    pub fn secret_capture_policy(&self) -> &SecretCapturePolicy {
        &self.policy.secret_capture
    }

    pub fn session_capture_policy(&self) -> &SessionCapturePolicy {
        &self.policy.session_capture
    }

    pub fn authorize(&self, method: RpcMethod, params: &MethodParams) -> Result<(), RpcError> {
        if method == RpcMethod::BrowserDeveloper && !self.policy.developer_enabled {
            return Err(RpcError::new(
                "developer_mode_disabled",
                "browser_developer is disabled by AgentTab policy",
            )
            .with_recovery("Enable Developer mode in AgentTab's managed local policy."));
        }
        if method == RpcMethod::BrowserCredentials {
            if matches!(
                params,
                MethodParams::Credentials(BrowserCredentialsParams::FillEmail { .. })
            ) {
                if !self.policy.email_codes.enabled {
                    return Err(RpcError::new(
                        "email_code_provider_disabled",
                        "Email verification code filling is disabled by AgentTab policy",
                    )
                    .with_recovery(
                        "Enable email_codes with an exact grant in AgentTab's managed local policy.",
                    ));
                }
            } else if matches!(
                params,
                MethodParams::Credentials(BrowserCredentialsParams::Capture { .. })
            ) {
                if !self.policy.secret_capture.enabled {
                    return Err(RpcError::new(
                        "secret_capture_disabled",
                        "Secret capture is disabled by AgentTab policy",
                    )
                    .with_recovery(
                        "Enable secret_capture with an absolute sink executable in AgentTab's managed local policy.",
                    ));
                }
            } else if matches!(
                params,
                MethodParams::Credentials(BrowserCredentialsParams::CaptureSession { .. })
            ) {
                if !self.policy.session_capture.enabled {
                    return Err(RpcError::new(
                        "session_capture_disabled",
                        "Session credential capture is disabled by AgentTab policy",
                    )
                    .with_recovery(
                        "Enable session_capture with the exact origins in AgentTab's managed local policy.",
                    ));
                }
            } else if !self.policy.one_password.enabled {
                return Err(RpcError::new(
                    "credential_provider_disabled",
                    "1Password credential filling is disabled by AgentTab policy",
                )
                .with_recovery("Enable one_password in AgentTab's managed local policy."));
            }
        }

        match params {
            MethodParams::Open(BrowserOpenParams::Create { url: Some(url), .. }) => {
                self.authorize_url(url)?;
            }
            MethodParams::Open(BrowserOpenParams::AdoptActive) if self.has_origin_constraints() => {
                return Err(RpcError::new(
                    "adopt_origin_unverified",
                    "AgentTab cannot adopt an active tab while origin policy is restricted",
                )
                .with_recovery(
                    "Open the URL through browser_open create, or remove the managed origin restriction.",
                ));
            }
            MethodParams::Open(BrowserOpenParams::Reattach { .. })
                if self.has_origin_constraints() =>
            {
                return Err(reattach_unavailable());
            }
            MethodParams::Profile(BrowserProfileParams::SessionsRestore { .. })
                if self.has_origin_constraints() =>
            {
                return Err(RpcError::new(
                    "origin_policy_unverifiable",
                    "AgentTab cannot verify restored session origins while origin policy is restricted",
                )
                .with_recovery(
                    "Open the URL through browser_open create, or remove the managed origin restriction.",
                ));
            }
            MethodParams::Act(params) => {
                for action in &params.actions {
                    match action {
                        BrowserAction::Navigate { url, .. } => self.authorize_url(url)?,
                        BrowserAction::GoBack { .. } | BrowserAction::GoForward { .. }
                            if self.has_origin_constraints() =>
                        {
                            return Err(RpcError::new(
                                "history_origin_unverified",
                                "AgentTab cannot authorize a browser history destination before navigation",
                            )
                            .with_recovery(
                                "Navigate explicitly to an allowed URL, or remove the managed origin restriction.",
                            ));
                        }
                        BrowserAction::UploadFile { files, .. } => {
                            for file in files {
                                self.authorize_file(Path::new(file))?;
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }
    pub fn authorize_current_tab(&self, tab_url: Option<&str>) -> Result<(), RpcError> {
        if !self.has_origin_constraints() {
            return Ok(());
        }
        let tab_url = tab_url.ok_or_else(|| {
            RpcError::new(
                "tab_origin_unverified",
                "AgentTab has no verified current origin for this tab",
            )
            .with_recovery("Wait for reconciliation and retry the operation.")
        })?;
        self.authorize_url(tab_url)
    }

    pub fn native_origin_policy(&self, tab_id: u64) -> Option<NativeOriginPolicy> {
        self.has_origin_constraints().then(|| NativeOriginPolicy {
            tab_id,
            allowed_origins: self.policy.allowed_origins.clone(),
            denied_origins: self.policy.denied_origins.clone(),
        })
    }

    pub(crate) fn has_origin_constraints(&self) -> bool {
        !self.policy.denied_origins.is_empty() || !self.policy.allowed_origins.is_empty()
    }

    pub fn redact(&self, value: &mut Value) {
        match value {
            Value::Object(object) => {
                for (key, child) in object {
                    if sensitive_key(key) {
                        *child = Value::String("[REDACTED]".into());
                    } else {
                        self.redact(child);
                    }
                }
            }
            Value::Array(array) => {
                for child in array {
                    self.redact(child);
                }
            }
            Value::String(text) => {
                let mut redacted = text.clone();
                for pattern in &self.redaction_patterns {
                    redacted = pattern.replace_all(&redacted, "[REDACTED]").into_owned();
                }
                *text = redacted;
            }
            _ => {}
        }
    }
    pub fn redact_error(&self, error: RpcError) -> RpcError {
        let code = error.code.clone();
        let mut value = match serde_json::to_value(error) {
            Ok(value) => value,
            Err(_) => return RpcError::new(code, "AgentTab redacted an invalid native error"),
        };
        self.redact(&mut value);
        match serde_json::from_value::<RpcError>(value) {
            Ok(mut redacted) => {
                redacted.code = code;
                redacted
            }
            Err(_) => RpcError::new(code, "AgentTab redacted an invalid native error"),
        }
    }

    fn authorize_url(&self, raw: &str) -> Result<(), RpcError> {
        let parsed = Url::parse(raw).map_err(|_| {
            RpcError::new("invalid_url", "URL is not valid")
                .with_recovery("Use an absolute http://, https://, or about: URL.")
        })?;
        if !matches!(parsed.scheme(), "http" | "https" | "about") {
            return Err(RpcError::new(
                "scheme_denied",
                format!(
                    "AgentTab Standard mode does not allow {} URLs",
                    parsed.scheme()
                ),
            ));
        }
        if parsed.scheme() == "about" {
            return Ok(());
        }
        let origin = parsed.origin().ascii_serialization();
        if self
            .policy
            .denied_origins
            .iter()
            .any(|pattern| origin_matches(pattern, &parsed, &origin))
        {
            return Err(RpcError::new(
                "origin_denied",
                format!("AgentTab policy denies {origin}"),
            ));
        }
        if !self.policy.allowed_origins.is_empty()
            && !self
                .policy
                .allowed_origins
                .iter()
                .any(|pattern| origin_matches(pattern, &parsed, &origin))
        {
            return Err(RpcError::new(
                "origin_not_allowed",
                format!("AgentTab policy does not allow {origin}"),
            ));
        }
        Ok(())
    }

    pub(crate) fn stage_uploads(
        &self,
        params: &MethodParams,
        params_value: &mut Value,
        staging_directory: &Path,
    ) -> Result<Vec<PathBuf>, RpcError> {
        let MethodParams::Act(action_params) = params else {
            return Ok(Vec::new());
        };
        let action_values = params_value
            .get_mut("actions")
            .and_then(Value::as_array_mut)
            .ok_or_else(|| {
                RpcError::new("invalid_request", "Upload actions were not serializable")
            })?;
        let mut staged_paths = Vec::new();
        let result = (|| {
            for (action, action_value) in action_params.actions.iter().zip(action_values.iter_mut())
            {
                let BrowserAction::UploadFile { files, .. } = action else {
                    continue;
                };
                let staged_values = action_value
                    .get_mut("files")
                    .and_then(Value::as_array_mut)
                    .ok_or_else(|| {
                        RpcError::new("invalid_request", "Upload files were not serializable")
                    })?;
                if staged_values.len() != files.len() {
                    return Err(RpcError::new(
                        "invalid_request",
                        "Upload file count changed during serialization",
                    ));
                }
                for (source, staged_value) in files.iter().zip(staged_values.iter_mut()) {
                    let staged_path = self.stage_file(Path::new(source), staging_directory)?;
                    *staged_value = Value::String(staged_path.display().to_string());
                    staged_paths.push(staged_path);
                }
            }
            Ok(())
        })();
        match result {
            Ok(()) => Ok(staged_paths),
            Err(error) => match Self::cleanup_staged_uploads(&staged_paths) {
                Ok(()) => Err(error),
                Err(cleanup_error) => Err(cleanup_error),
            },
        }
    }

    pub(crate) fn cleanup_staged_uploads(paths: &[PathBuf]) -> Result<(), RpcError> {
        let mut first_error = None;
        let mut record = |result: io::Result<()>| match result {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) if first_error.is_none() => first_error = Some(error),
            Err(_) => {}
        };
        for path in paths {
            record(fs::remove_file(path));
            // Each staged file lives alone in a per-upload UUID directory so the
            // page sees the source file name; remove only that directory.
            if let Some(directory) = path.parent().filter(|directory| {
                directory
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| Uuid::parse_str(name).is_ok())
            }) {
                record(fs::remove_dir(directory));
            }
        }
        match first_error {
            None => Ok(()),
            Some(error) => Err(RpcError::new(
                "upload_staging_cleanup_failed",
                format!("Cannot remove every AgentTab upload staging file: {error}"),
            )
            .with_recovery(
                "Remove the private AgentTab upload staging directory before retrying.",
            )),
        }
    }

    /// Removes uploads that reached the page once the page has had time to
    /// read them. A host that exits first leaves them to `sweep_stale_uploads`.
    pub(crate) fn retire_delivered_uploads(paths: Vec<PathBuf>) {
        if paths.is_empty() {
            return;
        }
        std::thread::spawn(move || {
            std::thread::sleep(DELIVERED_UPLOAD_RETENTION);
            let _ = Self::cleanup_staged_uploads(&paths);
        });
    }

    /// Removes per-upload staging directories last modified before `older_than`.
    pub(crate) fn sweep_stale_uploads(
        staging_directory: &Path,
        older_than: Duration,
    ) -> io::Result<()> {
        for entry in fs::read_dir(staging_directory)? {
            let entry = entry?;
            let is_upload_directory = entry.file_type()?.is_dir()
                && entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| Uuid::parse_str(name).is_ok());
            let is_stale = entry
                .metadata()?
                .modified()?
                .elapsed()
                .is_ok_and(|age| age >= older_than);
            if is_upload_directory && is_stale {
                fs::remove_dir_all(entry.path())?;
            }
        }
        Ok(())
    }

    fn authorize_file(&self, path: &Path) -> Result<(), RpcError> {
        self.open_authorized_file(path).map(|_| ())
    }

    fn stage_file(&self, path: &Path, staging_directory: &Path) -> Result<PathBuf, RpcError> {
        let mut source = self.open_authorized_file(path)?;
        let staging_directory = staging_directory.canonicalize().map_err(|error| {
            RpcError::new(
                "upload_file_unavailable",
                format!("Cannot resolve private upload staging directory: {error}"),
            )
        })?;
        // Keep the source file name: pages derive the File name and MIME type
        // from it, and type-checking upload widgets reject an unknown extension.
        let file_name = path
            .canonicalize()
            .ok()
            .and_then(|canonical| canonical.file_name().map(std::ffi::OsStr::to_os_string));
        let file_name = file_name.ok_or_else(|| {
            RpcError::new("upload_file_unavailable", "Upload file has no file name")
        })?;
        let staged_directory = staging_directory.join(Uuid::new_v4().to_string());
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&staged_directory).map_err(|error| {
            RpcError::new(
                "upload_file_unavailable",
                format!("Cannot create private upload staging directory: {error}"),
            )
        })?;
        let staged_path = staged_directory.join(file_name);
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut staged = options.open(&staged_path).map_err(|error| {
            let _ = fs::remove_dir(&staged_directory);
            RpcError::new(
                "upload_file_unavailable",
                format!("Cannot create private upload staging file: {error}"),
            )
        })?;
        let copied = io::copy(
            &mut source
                .by_ref()
                .take(self.policy.dlp_max_file_bytes.saturating_add(1)),
            &mut staged,
        )
        .map_err(|error| {
            let _ = Self::cleanup_staged_uploads(std::slice::from_ref(&staged_path));
            RpcError::new(
                "upload_file_unavailable",
                format!("Cannot stage upload file: {error}"),
            )
        })?;
        if copied > self.policy.dlp_max_file_bytes {
            let _ = Self::cleanup_staged_uploads(std::slice::from_ref(&staged_path));
            return Err(RpcError::new(
                "upload_file_too_large",
                format!(
                    "Upload file exceeds policy limit of {} bytes",
                    self.policy.dlp_max_file_bytes
                ),
            ));
        }
        staged.sync_all().map_err(|error| {
            let _ = Self::cleanup_staged_uploads(std::slice::from_ref(&staged_path));
            RpcError::new(
                "upload_file_unavailable",
                format!("Cannot finalize staged upload file: {error}"),
            )
        })?;
        Ok(staged_path)
    }

    fn open_authorized_file(&self, path: &Path) -> Result<File, RpcError> {
        let canonical = path.canonicalize().map_err(|error| {
            RpcError::new(
                "upload_file_unavailable",
                format!("Cannot resolve upload file: {error}"),
            )
        })?;
        let allowed = self.policy.dlp_allowed_roots.iter().any(|root| {
            root.canonicalize()
                .map(|allowed_root| canonical.starts_with(allowed_root))
                .unwrap_or(false)
        });
        if !allowed {
            return Err(RpcError::new(
                "upload_file_not_allowed",
                "Upload file is outside AgentTab policy dlp_allowed_roots",
            )
            .with_recovery("Add a narrow user-owned directory to dlp_allowed_roots."));
        }
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW);
        }
        let file = options.open(&canonical).map_err(|error| {
            RpcError::new(
                "upload_file_unavailable",
                format!("Cannot open upload file: {error}"),
            )
        })?;
        let metadata = file.metadata().map_err(|error| {
            RpcError::new(
                "upload_file_unavailable",
                format!("Cannot inspect upload file: {error}"),
            )
        })?;
        let resolved = path.canonicalize().map_err(|error| {
            RpcError::new(
                "upload_file_unavailable",
                format!("Upload file changed while it was being opened: {error}"),
            )
        })?;
        if resolved != canonical {
            return Err(RpcError::new(
                "upload_file_changed",
                "Upload file changed while it was being opened",
            )
            .with_recovery("Retry after the source path stops changing."));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let resolved_metadata = fs::metadata(&resolved).map_err(|error| {
                RpcError::new(
                    "upload_file_unavailable",
                    format!("Cannot revalidate upload file: {error}"),
                )
            })?;
            if metadata.dev() != resolved_metadata.dev()
                || metadata.ino() != resolved_metadata.ino()
            {
                return Err(RpcError::new(
                    "upload_file_changed",
                    "Upload file changed while it was being opened",
                )
                .with_recovery("Retry after the source path stops changing."));
            }
            if metadata.nlink() != 1 {
                return Err(RpcError::new(
                    "upload_file_hardlinked",
                    "Upload files with multiple hard links are not allowed",
                )
                .with_recovery("Copy the file into an allowed upload directory, then retry."));
            }
        }
        if !metadata.is_file() {
            return Err(RpcError::new(
                "upload_file_invalid",
                "Upload target must be a regular file",
            ));
        }
        if metadata.len() > self.policy.dlp_max_file_bytes {
            return Err(RpcError::new(
                "upload_file_too_large",
                format!(
                    "Upload file is {} bytes; policy limit is {} bytes",
                    metadata.len(),
                    self.policy.dlp_max_file_bytes
                ),
            ));
        }
        Ok(file)
    }
}

fn origin_matches(pattern: &str, url: &Url, origin: &str) -> bool {
    if pattern == origin {
        return true;
    }
    let Some(suffix) = pattern.strip_prefix("*.") else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    host != suffix && host.ends_with(&format!(".{suffix}"))
}

fn sensitive_key(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    [
        "authorization",
        "cookie",
        "password",
        "secret",
        "access_token",
        "refresh_token",
        "native_token",
    ]
    .iter()
    .any(|needle| key == *needle || key.ends_with(&format!("_{needle}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use agenttab_protocol::{BrowserDeveloperParams, BrowserOpenParams, BrowserOpenPlacement};
    use serde_json::{json, Map};

    #[test]
    fn developer_mode_and_unconfigured_uploads_fail_closed() {
        let guardrails = Guardrails::defaults();
        let developer = MethodParams::Developer(BrowserDeveloperParams {
            action: "raw_cdp".into(),
            params: Map::new(),
        });
        assert_eq!(
            guardrails
                .authorize(RpcMethod::BrowserDeveloper, &developer)
                .unwrap_err()
                .code,
            "developer_mode_disabled"
        );

        let upload = MethodParams::Act(agenttab_protocol::BrowserActParams {
            tab_id: 1,
            expected_page_revision: 2,
            actions: vec![BrowserAction::UploadFile {
                r#ref: Some("e1".into()),
                selector: None,
                frame_id: None,
                files: vec![std::env::current_exe().unwrap().display().to_string()],
            }],
            intent: None,
        });
        assert_eq!(
            guardrails
                .authorize(RpcMethod::BrowserAct, &upload)
                .unwrap_err()
                .code,
            "upload_file_not_allowed"
        );
    }

    #[test]
    fn one_password_is_available_by_default_but_can_be_disabled() {
        let defaults = Guardrails::defaults();
        assert!(defaults.one_password_policy().enabled);

        let disabled = Guardrails::from_policy(Policy {
            one_password: OnePasswordPolicy {
                enabled: false,
                ..OnePasswordPolicy::default()
            },
            ..Policy::default()
        })
        .unwrap();
        assert!(!disabled.one_password_policy().enabled);
    }

    fn email_code_policy_json(enabled: bool) -> Value {
        json!({
            "enabled": enabled,
            "executable": crate::email_codes::tests::FIXTURE_GWS,
            "mailbox": "synthetic.owner@gmail.com",
            "grants": [{
                "origin": "https://id.service.example",
                "paths": ["/signup/verify-email/otp"],
                "recipient": "member-alias@relay.example",
                "purposes": ["signup"],
                "sender_domains": ["service.example"],
                "relay_senders": ["forwarder@relay.example"],
                "code_pattern": "code is ([A-Z0-9]{6})"
            }]
        })
    }

    fn credentials_requests() -> (MethodParams, MethodParams) {
        let prepare = MethodParams::Credentials(BrowserCredentialsParams::Prepare {
            tab_id: 4,
            expected_page_revision: 9,
        });
        let fill_email = MethodParams::Credentials(BrowserCredentialsParams::FillEmail {
            tab_id: 4,
            expected_page_revision: 9,
            message_id: "18c0ffee0000abcd".into(),
            recipient: "member-alias@relay.example".into(),
            purpose: "signup".into(),
            otp_refs: vec!["e1".into()],
        });
        (prepare, fill_email)
    }

    #[test]
    fn email_code_filling_is_gated_separately_from_one_password() {
        let (prepare, fill_email) = credentials_requests();

        let defaults = Guardrails::defaults();
        assert!(!defaults.email_code_policy().enabled);
        assert!(defaults
            .authorize(RpcMethod::BrowserCredentials, &prepare)
            .is_ok());
        let refused = defaults
            .authorize(RpcMethod::BrowserCredentials, &fill_email)
            .unwrap_err();
        assert_eq!(refused.code, "email_code_provider_disabled");

        let email_only: Policy = serde_json::from_value(json!({
            "one_password": { "enabled": false },
            "email_codes": email_code_policy_json(true)
        }))
        .unwrap();
        let email_only = Guardrails::from_policy(email_only).unwrap();
        assert!(email_only.email_code_policy().enabled);
        assert_eq!(email_only.email_code_policy().grants.len(), 1);
        assert!(email_only
            .authorize(RpcMethod::BrowserCredentials, &fill_email)
            .is_ok());
        assert_eq!(
            email_only
                .authorize(RpcMethod::BrowserCredentials, &prepare)
                .unwrap_err()
                .code,
            "credential_provider_disabled"
        );
    }

    #[test]
    fn secret_capture_is_gated_separately_and_requires_a_valid_sink() {
        let (prepare, _) = credentials_requests();
        let capture = MethodParams::Credentials(BrowserCredentialsParams::Capture {
            tab_id: 4,
            expected_page_revision: 9,
            source_ref: "e3".into(),
            secret_name: "SERVICE_API_KEY".into(),
            overwrite: false,
        });
        assert_eq!(
            Guardrails::defaults()
                .authorize(RpcMethod::BrowserCredentials, &capture)
                .unwrap_err()
                .code,
            "secret_capture_disabled"
        );
        // Absolute on every platform; the sink is never run here.
        let sink = std::env::temp_dir().join("store-secret");
        let capture_only: Policy = serde_json::from_value(json!({
            "one_password": { "enabled": false },
            "secret_capture": {
                "enabled": true,
                "executable": sink,
                "arguments": ["--no-overwrite", "{name}"]
            }
        }))
        .unwrap();
        let capture_only = Guardrails::from_policy(capture_only).unwrap();
        assert!(capture_only
            .authorize(RpcMethod::BrowserCredentials, &capture)
            .is_ok());
        assert_eq!(
            capture_only
                .authorize(RpcMethod::BrowserCredentials, &prepare)
                .unwrap_err()
                .code,
            "credential_provider_disabled"
        );
        let unnamed: Policy = serde_json::from_value(json!({
            "secret_capture": { "enabled": true, "executable": sink }
        }))
        .unwrap();
        assert!(matches!(
            Guardrails::from_policy(unnamed),
            Err(GuardrailLoadError::InvalidSecretCapturePolicy(_))
        ));
    }

    #[test]
    fn session_capture_is_disabled_by_default_and_origin_scoped_when_enabled() {
        let request = MethodParams::Credentials(BrowserCredentialsParams::CaptureSession {
            tab_id: 7,
            expected_page_revision: 3,
            secret_name: "SESSION_TOKEN".into(),
            overwrite: false,
        });
        assert_eq!(
            Guardrails::defaults()
                .authorize(RpcMethod::BrowserCredentials, &request)
                .unwrap_err()
                .code,
            "session_capture_disabled"
        );
        let enabled: Policy = serde_json::from_value(json!({
            "session_capture": {
                "enabled": true,
                "origins": ["https://stage.example", "https://api.example:8443"]
            }
        }))
        .unwrap();
        let guardrails = Guardrails::from_policy(enabled).unwrap();
        guardrails
            .authorize(RpcMethod::BrowserCredentials, &request)
            .unwrap();
        let policy = guardrails.session_capture_policy();
        assert!(policy.allows("https://stage.example"));
        assert!(policy.allows("https://api.example:8443"));
        assert!(!policy.allows("https://api.example"));
        assert!(!policy.allows("http://stage.example"));
        assert!(!policy.allows("https://stage.example.evil.test"));
    }

    #[test]
    fn invalid_session_capture_policy_fails_load_without_echoing_entries() {
        for origins in [
            json!(["https://stage.example/settings"]),
            json!(["ftp://stage.example"]),
            json!(["https://user:s3cret@stage.example"]),
        ] {
            let policy: Policy = serde_json::from_value(json!({
                "session_capture": { "enabled": true, "origins": origins }
            }))
            .unwrap();
            let error = Guardrails::from_policy(policy).unwrap_err();
            assert!(matches!(
                error,
                GuardrailLoadError::InvalidSessionCapturePolicy(_)
            ));
            let rendered = error.to_string();
            assert!(!rendered.contains("settings"), "{rendered}");
            assert!(!rendered.contains("s3cret"), "{rendered}");
            assert!(!rendered.contains("stage.example"), "{rendered}");
        }
    }

    #[test]
    fn invalid_email_code_policy_fails_load_without_echoing_values() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("policy.json");
        let mut email_codes = email_code_policy_json(true);
        email_codes["grants"][0]["paths"] = json!(["/account/two-factor/verify"]);
        fs::write(&path, json!({ "email_codes": email_codes }).to_string()).unwrap();
        let error = Guardrails::load(&path).unwrap_err();
        assert!(matches!(
            error,
            GuardrailLoadError::InvalidEmailCodePolicy(_)
        ));
        let rendered = error.to_string();
        assert!(!rendered.contains("two-factor"));
        assert!(!rendered.contains("member-alias"));

        let mut email_codes = email_code_policy_json(false);
        email_codes["grants"][0]["origin"] = json!("https://*.service.example");
        fs::write(&path, json!({ "email_codes": email_codes }).to_string()).unwrap();
        assert!(matches!(
            Guardrails::load(&path).unwrap_err(),
            GuardrailLoadError::InvalidEmailCodePolicy(_)
        ));

        fs::write(
            &path,
            json!({ "email_codes": { "enabled": false, "search_query": "in:anywhere" } })
                .to_string(),
        )
        .unwrap();
        assert!(matches!(
            Guardrails::load(&path).unwrap_err(),
            GuardrailLoadError::InvalidPolicy(_)
        ));

        fs::write(
            &path,
            json!({ "email_codes": email_code_policy_json(true) }).to_string(),
        )
        .unwrap();
        assert!(Guardrails::load(&path).unwrap().email_code_policy().enabled);
    }

    #[test]
    fn origins_and_redaction_are_enforced() {
        let guardrails = Guardrails::from_policy(Policy {
            denied_origins: vec!["*.example.com".into()],
            ..Policy::default()
        })
        .unwrap();
        let adopt = MethodParams::Open(BrowserOpenParams::AdoptActive);
        assert_eq!(
            guardrails
                .authorize(RpcMethod::BrowserOpen, &adopt)
                .unwrap_err()
                .code,
            "adopt_origin_unverified"
        );
        assert_eq!(
            guardrails.authorize_current_tab(None).unwrap_err().code,
            "tab_origin_unverified"
        );
        assert_eq!(
            guardrails
                .authorize_current_tab(Some("https://private.example.com/path"))
                .unwrap_err()
                .code,
            "origin_denied"
        );
        let open = MethodParams::Open(BrowserOpenParams::Create {
            url: Some("https://private.example.com/path".into()),
            background: true,
            placement: BrowserOpenPlacement::Task,
        });
        assert_eq!(
            guardrails
                .authorize(RpcMethod::BrowserOpen, &open)
                .unwrap_err()
                .code,
            "origin_denied"
        );
        let history = MethodParams::Act(agenttab_protocol::BrowserActParams {
            tab_id: 1,
            expected_page_revision: 2,
            actions: vec![BrowserAction::GoBack {
                expect_download: false,
            }],
            intent: None,
        });
        assert_eq!(
            guardrails
                .authorize(RpcMethod::BrowserAct, &history)
                .unwrap_err()
                .code,
            "history_origin_unverified"
        );

        let mut value = json!({
            "body": "SSN 123-45-6789 and Bearer abcdefghijklmnop",
            "cookie": "private",
            "safe": "visible"
        });
        guardrails.redact(&mut value);
        assert_eq!(value["cookie"], "[REDACTED]");
        assert!(!value["body"].as_str().unwrap().contains("123-45-6789"));
        assert_eq!(value["safe"], "visible");

        let mut error = RpcError::new(
            "native_failure",
            "SSN 123-45-6789 and Bearer abcdefghijklmnop",
        )
        .with_recovery("Never retry with Bearer abcdefghijklmnop");
        error.details = json!({"password": "private", "safe": "visible"})
            .as_object()
            .cloned();
        let error = guardrails.redact_error(error);
        assert_eq!(error.code, "native_failure");
        assert!(!error.message.contains("123-45-6789"));
        assert!(!error.recovery.unwrap().contains("abcdefghijklmnop"));
        assert_eq!(error.details.unwrap()["password"], "[REDACTED]");
    }
    #[cfg(unix)]
    #[test]
    fn upload_staging_binds_authorized_bytes_across_replacement_and_symlink_races() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let allowed_root = temp.path().join("allowed");
        let staging_directory = temp.path().join("staging");
        fs::create_dir(&allowed_root).unwrap();
        fs::create_dir(&staging_directory).unwrap();
        let original = allowed_root.join("original.txt");
        let replacement = allowed_root.join("replacement.txt");
        let link = allowed_root.join("upload.txt");
        fs::write(&original, b"authorized bytes").unwrap();
        fs::write(&replacement, b"replacement bytes").unwrap();
        symlink(&original, &link).unwrap();
        let guardrails = Guardrails::from_policy(Policy {
            dlp_allowed_roots: vec![allowed_root.clone()],
            dlp_max_file_bytes: 1024,
            ..Policy::default()
        })
        .unwrap();
        let params = MethodParams::Act(agenttab_protocol::BrowserActParams {
            tab_id: 7,
            expected_page_revision: 1,
            actions: vec![BrowserAction::UploadFile {
                r#ref: Some("e1".into()),
                selector: None,
                frame_id: None,
                files: vec![link.display().to_string()],
            }],
            intent: None,
        });
        let mut serialized = params.value();
        let staged = guardrails
            .stage_uploads(&params, &mut serialized, &staging_directory)
            .unwrap();
        let staged_path = serialized["actions"][0]["files"][0]
            .as_str()
            .unwrap()
            .to_owned();
        assert_ne!(staged_path, link.display().to_string());
        fs::write(&original, b"replaced in place").unwrap();
        fs::remove_file(&link).unwrap();
        symlink(&replacement, &link).unwrap();
        assert_eq!(fs::read(&staged_path).unwrap(), b"authorized bytes");
        Guardrails::cleanup_staged_uploads(&staged).unwrap();
        assert!(!std::path::Path::new(&staged_path).exists());

        let hardlink = allowed_root.join("hardlink.txt");
        fs::hard_link(&original, &hardlink).unwrap();
        let hardlinked = MethodParams::Act(agenttab_protocol::BrowserActParams {
            tab_id: 7,
            expected_page_revision: 1,
            actions: vec![BrowserAction::UploadFile {
                r#ref: Some("e1".into()),
                selector: None,
                frame_id: None,
                files: vec![hardlink.display().to_string()],
            }],
            intent: None,
        });
        let mut serialized = hardlinked.value();
        let error = guardrails
            .stage_uploads(&hardlinked, &mut serialized, &staging_directory)
            .unwrap_err();
        assert_eq!(error.code, "upload_file_hardlinked");
    }

    #[test]
    fn upload_staging_keeps_source_file_name_and_cleans_its_directory() {
        let temp = tempfile::tempdir().unwrap();
        let allowed_root = temp.path().join("allowed");
        let staging_directory = temp.path().join("staging");
        fs::create_dir(&allowed_root).unwrap();
        fs::create_dir(&staging_directory).unwrap();
        let source = allowed_root.join("avatar.png");
        fs::write(&source, b"png bytes").unwrap();
        let oversized = allowed_root.join("large.png");
        fs::write(&oversized, vec![0_u8; 32]).unwrap();
        let guardrails = Guardrails::from_policy(Policy {
            dlp_allowed_roots: vec![allowed_root.clone()],
            dlp_max_file_bytes: 16,
            ..Policy::default()
        })
        .unwrap();
        let upload = |file: &std::path::Path| {
            MethodParams::Act(agenttab_protocol::BrowserActParams {
                tab_id: 7,
                expected_page_revision: 1,
                actions: vec![BrowserAction::UploadFile {
                    r#ref: Some("e1".into()),
                    selector: None,
                    frame_id: None,
                    files: vec![file.display().to_string()],
                }],
                intent: None,
            })
        };

        let params = upload(&source);
        let mut serialized = params.value();
        let staged = guardrails
            .stage_uploads(&params, &mut serialized, &staging_directory)
            .unwrap();
        let staged_path = PathBuf::from(serialized["actions"][0]["files"][0].as_str().unwrap());
        assert_eq!(staged_path.file_name().unwrap(), "avatar.png");
        let staged_directory = staged_path.parent().unwrap();
        assert_eq!(
            staged_directory.parent().unwrap(),
            staging_directory.canonicalize().unwrap()
        );
        assert_eq!(fs::read(&staged_path).unwrap(), b"png bytes");
        Guardrails::cleanup_staged_uploads(&staged).unwrap();
        assert!(!staged_directory.exists());
        assert!(staging_directory.is_dir());

        let params = upload(&oversized);
        let mut serialized = params.value();
        let error = guardrails
            .stage_uploads(&params, &mut serialized, &staging_directory)
            .unwrap_err();
        assert_eq!(error.code, "upload_file_too_large");
        assert_eq!(fs::read_dir(&staging_directory).unwrap().count(), 0);
    }

    #[test]
    fn stale_upload_sweep_removes_only_old_upload_directories() {
        let temp = tempfile::tempdir().unwrap();
        let staging = temp.path();
        let old_upload = staging.join(Uuid::new_v4().to_string());
        let fresh_upload = staging.join(Uuid::new_v4().to_string());
        let unrelated = staging.join("not-an-upload");
        for directory in [&old_upload, &fresh_upload, &unrelated] {
            fs::create_dir(directory).unwrap();
            fs::write(directory.join("file.png"), b"bytes").unwrap();
        }
        let past = std::time::SystemTime::now() - Duration::from_secs(3600);
        for directory in [&old_upload, &unrelated] {
            set_directory_modified(directory, past);
        }

        Guardrails::sweep_stale_uploads(staging, Duration::from_secs(900)).unwrap();

        assert!(!old_upload.exists());
        assert!(fresh_upload.join("file.png").exists());
        assert!(unrelated.join("file.png").exists());
    }

    fn set_directory_modified(directory: &Path, time: std::time::SystemTime) {
        let mut options = fs::OpenOptions::new();
        #[cfg(unix)]
        options.read(true);
        // Windows opens a directory handle only with backup semantics, and
        // changing its timestamps needs the write-attributes right.
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::{
                FILE_FLAG_BACKUP_SEMANTICS, FILE_WRITE_ATTRIBUTES,
            };
            options
                .access_mode(FILE_WRITE_ATTRIBUTES)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS);
        }
        options.open(directory).unwrap().set_modified(time).unwrap();
    }
}
