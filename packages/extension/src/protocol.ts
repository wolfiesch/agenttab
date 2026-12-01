import { CHALLENGE_ID_PATTERN } from "./challenge";
import { hasOnlyKeys, isBoundedString, isIntegerInRange, isRecord } from "./type-guards";

export const NATIVE_PROTOCOL = "agenttab.native";
export const PROTOCOL_VERSION = 1;
export const SNAPSHOT_TEXT_MAX_BYTES = 1_000_000;
export const SCREENSHOT_MAX_BYTES = 750_000;
export const SCREENSHOT_MAX_DIMENSION = 16_384;

export type NativeMethod =
  | "browser_open"
  | "browser_snapshot"
  | "browser_act"
  | "browser_wait"
  | "browser_tabs"
  | "browser_handoff"
  | "browser_commit"
  | "browser_profile"
  | "browser_developer"
  | "agenttab.close"
  | "browser_credentials_fill"
  | "browser_email_code_fill"
  | "browser_secret_read"
  | "browser_session_secret_read"
  | "commit_review_bind"
  | "commit_review_abandon";

const CORE_METHODS: Record<NativeMethod, true> = {
  browser_open: true,
  browser_snapshot: true,
  browser_act: true,
  browser_wait: true,
  browser_tabs: true,
  browser_handoff: true,
  browser_commit: true,
  browser_profile: true,
  browser_developer: true,
  "agenttab.close": true,
  browser_credentials_fill: true,
  browser_email_code_fill: true,
  browser_secret_read: true,
  browser_session_secret_read: true,
  commit_review_bind: true,
  commit_review_abandon: true,
};

const NATIVE_EVENTS: Record<NativeEventName, true> = {
  inventory: true,
  ownership_revoked: true,
  tab_removed: true,
  group_membership_changed: true,
  pause_changed: true,
  commit_expired: true,
  commit_abandoned: true,
  popup_commit_approved: true,
  popup_commit_abandoned: true,
  extension_disconnected: true,
};

export type NativeEventName =
  | "inventory"
  | "ownership_revoked"
  | "tab_removed"
  | "group_membership_changed"
  | "pause_changed"
  | "commit_expired"
  | "commit_abandoned"
  | "popup_commit_approved"
  | "popup_commit_abandoned"
  | "extension_disconnected";

export type Outcome =
  | "completed"
  | "not_started"
  | "unknown"
  | "needs_user"
  | "commit_required";

export interface NativeOriginPolicy {
  tab_id: number;
  allowed_origins: string[];
  denied_origins: string[];
}

export interface NativeCommand {
  protocol: typeof NATIVE_PROTOCOL;
  version: typeof PROTOCOL_VERSION;
  kind: "command";
  request_id: string;
  connection_id: string;
  task_id: string;
  method: NativeMethod;
  params: Record<string, unknown>;
  origin_policy?: NativeOriginPolicy;
}

export interface NativeCloseTask {
  protocol: typeof NATIVE_PROTOCOL;
  version: typeof PROTOCOL_VERSION;
  kind: "close_task";
  request_id: string;
  task_id: string;
}

export interface NativeFinishTask {
  protocol: typeof NATIVE_PROTOCOL;
  version: typeof PROTOCOL_VERSION;
  kind: "finish_task";
  request_id: string;
  task_id: string;
  disposition: "auto" | "close" | "keep";
  keep_tab_ids: number[];
  reattach_scope?: string;
}

export type NativeDispatchCommand = NativeCommand | NativeCloseTask | NativeFinishTask;

export interface NativeEventAck {
  protocol: typeof NATIVE_PROTOCOL;
  version: typeof PROTOCOL_VERSION;
  kind: "event_ack";
  event: "popup_commit_approved" | "popup_commit_abandoned";
  event_id: string;
  outcome: Outcome;
  result?: Record<string, unknown>;
  error?: RpcError;
}

export interface NativeReady {
  protocol: typeof NATIVE_PROTOCOL;
  version: typeof PROTOCOL_VERSION;
  kind: "ready";
  host_version: string;
  state: "ready" | "paused";
  discard_staged_tokens?: string[];
}

export type NativeInboundMessage = NativeDispatchCommand | NativeReady | NativeEventAck;
export interface RpcError {
  code: string;
  message: string;
  recovery?: string;
  details?: Record<string, unknown>;
}

export interface StagedDialog {
  generation: number;
  fingerprint: string;
}

export interface StagedCommit {
  native_token: string;
  task_id: string;
  tab_id: number;
  page_revision: number;
  effect: string;
  fingerprint: string;
  expires_at_ms: number;
  review_handle?: string;
  approved?: boolean;
  action: Record<string, unknown>;
  preview: Record<string, unknown>;
  dialog?: StagedDialog;
}

export type PublicStagedCommit = Omit<StagedCommit, "action" | "preview" | "dialog">;

/** Tab id of profile-scoped stages, which bind to the task rather than an owned tab. */
export const PROFILE_STAGE_TAB_ID = 0;
/**
 * Effect of the only profile-scoped staged operation. It names no bookmark because the
 * host journals effect text; the popup reads bookmark detail from the local preview.
 */
export const PROFILE_BOOKMARK_REMOVE_EFFECT = "Remove a bookmark";

export function isProfileStage(staged: Pick<StagedCommit, "tab_id" | "page_revision" | "effect">): boolean {
  return staged.tab_id === PROFILE_STAGE_TAB_ID &&
    staged.page_revision === 0 &&
    staged.effect === PROFILE_BOOKMARK_REMOVE_EFFECT;
}

export interface NativeResponse {
  protocol: typeof NATIVE_PROTOCOL;
  version: typeof PROTOCOL_VERSION;
  kind: "response";
  request_id: string;
  outcome: Outcome;
  result?: unknown;
  error?: RpcError;
  staged?: PublicStagedCommit;
}

export interface NativeTab {
  tab_id: number;
  window_id: number;
  group_id: number;
  url: string;
  page_revision: number;
  task_id?: string | null;
}


const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const URL_PATTERN = /^(https?:\/\/|about:)[^\s]+$/;

export function isReattachScope(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && /^[0-9a-f]+$/.test(value);
}

export function reattachUnavailable(): Error {
  return Object.assign(new Error("The kept tab is unavailable for reattachment"), {
    code: "reattach_unavailable",
    outcome: "not_started",
  });
}

function commandError(message: string): never {
  throw Object.assign(new Error(message), { code: "invalid_request" });
}

function assertExactObject(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
  message = "parameters",
): Record<string, unknown> {
  if (!isRecord(value) || !hasOnlyKeys(value, required, optional)) {
    commandError(`${message} contain missing or unknown fields`);
  }
  return value;
}

function assertUuid(value: unknown, field: string): string {
  if (!isBoundedString(value, 1, 128) || !UUID_PATTERN.test(value)) {
    commandError(`${field} must be a UUID`);
  }
  return value;
}

function assertTabId(value: unknown, field = "tab_id"): number {
  if (!isIntegerInRange(value, 0)) commandError(`${field} must be a non-negative integer`);
  return value;
}

function assertOriginPatterns(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string" && entry.length > 0)) {
    commandError(`${field} must be an array of non-empty strings`);
  }
  return [...value] as string[];
}

function assertOriginPolicy(value: unknown): NativeOriginPolicy {
  const policy = assertExactObject(
    value,
    ["tab_id", "allowed_origins", "denied_origins"],
    [],
    "origin_policy",
  );
  return {
    tab_id: assertTabId(policy.tab_id, "origin_policy.tab_id"),
    allowed_origins: assertOriginPatterns(policy.allowed_origins, "origin_policy.allowed_origins"),
    denied_origins: assertOriginPatterns(policy.denied_origins, "origin_policy.denied_origins"),
  };
}

function assertRevision(value: unknown): number {
  if (!isIntegerInRange(value, 0)) {
    commandError("expected_page_revision must be a non-negative integer");
  }
  return value;
}

function assertBoundedString(value: unknown, field: string, minimum: number, maximum: number): string {
  if (!isBoundedString(value, minimum, maximum)) {
    commandError(`${field} must be a string between ${minimum} and ${maximum} characters`);
  }
  return value;
}

const ACT_INTENT_MAX_CHARS = 120;

/** Mirrors the host: 1 to 120 Unicode scalar values on one line, no control characters. */
function assertActIntent(value: unknown): string {
  if (typeof value !== "string") commandError("intent must be a string");
  const length = [...value].length;
  if (length === 0 || length > ACT_INTENT_MAX_CHARS) {
    commandError(`intent must be between 1 and ${ACT_INTENT_MAX_CHARS} characters`);
  }
  if (/\p{Cc}/u.test(value)) commandError("intent must be a single line without control characters");
  return value;
}

function assertUrl(value: unknown, field = "url"): string {
  const url = assertBoundedString(value, field, 1, 2_048);
  if (!URL_PATTERN.test(url)) commandError(`${field} must be an http(s) or about URL without whitespace`);
  return url;
}

function assertFrameId(value: unknown, field = "frame_id"): void {
  if (value !== undefined) assertBoundedString(value, field, 1, 256);
}

function assertTarget(action: Record<string, unknown>, kind: string): void {
  if ((action.ref === undefined) === (action.selector === undefined)) {
    commandError(`${kind} requires exactly one of ref or selector`);
  }
  if (action.ref !== undefined) assertBoundedString(action.ref, `${kind}.ref`, 1, 256);
  if (action.selector !== undefined) assertBoundedString(action.selector, `${kind}.selector`, 1, 2_048);
  assertFrameId(action.frame_id, `${kind}.frame_id`);
}

function assertExpectDownload(action: Record<string, unknown>, kind: string): void {
  if (action.expect_download !== undefined && typeof action.expect_download !== "boolean") {
    commandError(`${kind}.expect_download must be a boolean`);
  }
}

function assertCoordinateTarget(action: Record<string, unknown>): void {
  if (action.x === undefined && action.y === undefined) {
    assertTarget(action, String(action.kind));
    return;
  }
  if (action.frame_id !== undefined) commandError("Relative points are supported only in the top frame");
  if (action.ref !== undefined || typeof action.selector !== "string") {
    commandError("relative coordinates require click with selector and no ref");
  }
  if (action.x === undefined || action.y === undefined) commandError("click requires both x and y");
  if (typeof action.x !== "number" || !Number.isFinite(action.x) || action.x < 0 || action.x >= 1 ||
      typeof action.y !== "number" || !Number.isFinite(action.y) || action.y < 0 || action.y >= 1) {
    commandError("click.x and click.y must be finite fractions between 0 inclusive and 1 exclusive");
  }
}

function assertPressChord(action: Record<string, unknown>): void {
  const keys = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter", "Escape", "Tab", "Home", "End", "Space", "Backspace", "Delete", "a", "z", "y"];
  if (typeof action.key !== "string" || !keys.includes(action.key)) commandError("press.key must be a supported standard key");
  if (action.modifiers === undefined) {
    if (action.key === "a" || action.key === "z" || action.key === "y") commandError(`press ${action.key} requires exactly one of Control or Meta, with optional Shift`);
    return;
  }
  if (!Array.isArray(action.modifiers) || action.modifiers.length > 4 ||
    !action.modifiers.every((modifier) => modifier === "Alt" || modifier === "Control" || modifier === "Meta" || modifier === "Shift") ||
    new Set(action.modifiers).size !== action.modifiers.length) {
    commandError("press.modifiers must be a unique subset of Alt, Control, Meta, Shift");
  }
  if (action.key === "a" || action.key === "z" || action.key === "y") {
    const control = action.modifiers.includes("Control");
    const meta = action.modifiers.includes("Meta");
    if (control === meta || action.modifiers.includes("Alt")) commandError(`press ${action.key} requires exactly one of Control or Meta, with optional Shift`);
  }
}

function assertAction(value: unknown): Record<string, unknown> {
  if (!isRecord(value) || typeof value.kind !== "string") commandError("Each browser action requires a kind");
  const action = value;
  switch (action.kind) {
    case "click":
      assertExactObject(action, ["kind"], ["ref", "selector", "frame_id", "expect_download", "x", "y"], "click action");
      assertCoordinateTarget(action);
      assertExpectDownload(action, action.kind);
      return action;
    case "double_click":
    case "context_click":
      assertExactObject(action, ["kind"], ["ref", "selector", "frame_id", "expect_download"], `${action.kind} action`);
      assertTarget(action, action.kind);
      assertExpectDownload(action, action.kind);
      return action;
    case "hover":
      assertExactObject(action, ["kind"], ["ref", "selector", "frame_id"], "hover action");
      assertTarget(action, "hover");
      return action;
    case "press":
      assertExactObject(action, ["kind", "key"], ["ref", "selector", "frame_id", "expect_download", "modifiers", "allow_sensitive"], "press action");
      assertTarget(action, "press");
      assertExpectDownload(action, "press");
      assertPressChord(action);
      return action;
    case "type":
    case "fill":
      assertExactObject(action, ["kind", "text"], ["ref", "selector", "frame_id", "allow_sensitive"], `${action.kind} action`);
      assertTarget(action, action.kind);
      assertBoundedString(action.text, `${action.kind}.text`, 0, 2_048);
      return action;
    case "select":
      assertExactObject(action, ["kind", "ref", "value"], ["frame_id", "allow_sensitive"], "select action");
      assertBoundedString(action.ref, "select.ref", 1, 256);
      assertFrameId(action.frame_id, "select.frame_id");
      assertBoundedString(action.value, "select.value", 0, 2_048);
      return action;
    case "scroll":
      assertExactObject(action, ["kind", "delta_x", "delta_y"], ["ref", "frame_id"], "scroll action");
      if (action.ref !== undefined) assertBoundedString(action.ref, "scroll.ref", 1, 256);
      assertFrameId(action.frame_id, "scroll.frame_id");
      if (!isIntegerInRange(action.delta_x, -100_000, 100_000) || !isIntegerInRange(action.delta_y, -100_000, 100_000)) commandError("scroll deltas must be integers between -100000 and 100000");
      return action;
    case "drag":
      assertExactObject(action, ["kind", "ref", "target_ref"], ["frame_id"], "drag action");
      assertBoundedString(action.ref, "drag.ref", 1, 256);
      assertBoundedString(action.target_ref, "drag.target_ref", 1, 256);
      assertFrameId(action.frame_id, "drag.frame_id");
      return action;
    case "navigate":
      assertExactObject(action, ["kind", "url"], ["expect_download"], "navigate action");
      assertUrl(action.url);
      assertExpectDownload(action, "navigate");
      return action;
    case "go_back":
    case "go_forward":
      assertExactObject(action, ["kind"], ["expect_download"], `${action.kind} action`);
      assertExpectDownload(action, action.kind);
      return action;
    case "reload":
      assertExactObject(action, ["kind"], ["bypass_cache", "expect_download"], "reload action");
      if (action.bypass_cache !== undefined && typeof action.bypass_cache !== "boolean") commandError("reload.bypass_cache must be a boolean");
      assertExpectDownload(action, "reload");
      return action;
    case "close":
      assertExactObject(action, ["kind"], [], "close action");
      return action;
    case "dialog":
      assertExactObject(action, ["kind", "decision"], ["prompt_text"], "dialog action");
      if (action.decision !== "accept" && action.decision !== "dismiss") commandError("dialog.decision must be accept or dismiss");
      if (action.prompt_text !== undefined) {
        if (action.decision !== "accept") commandError("dialog.prompt_text requires accept");
        assertBoundedString(action.prompt_text, "dialog.prompt_text", 0, 4_096);
      }
      return action;
    case "upload_file":
      assertExactObject(action, ["kind", "files"], ["ref", "selector", "frame_id"], "upload_file action");
      assertTarget(action, "upload_file");
      if (!Array.isArray(action.files) || action.files.length === 0 || action.files.length > 4 || !action.files.every((file) => isBoundedString(file, 1, 512))) commandError("upload_file.files must contain between 1 and 4 file paths");
      return action;
    default:
      commandError(`Unsupported standard action: ${action.kind}`);
  }
}

function assertSnapshotParams(value: unknown): Record<string, unknown> {
  const params = assertExactObject(
    value,
    ["tab_id", "mode"],
    [
      "frame_id",
      "root_ref",
      "max_depth",
      "max_nodes",
      "query",
      "selector",
      "max_bytes",
      "match",
      "full_page",
      "format",
      "quality",
      "max_width",
      "max_height",
    ],
    "browser_snapshot parameters",
  );
  assertTabId(params.tab_id);
  if (params.mode === "accessibility") {
    assertExactObject(params, ["tab_id", "mode"], ["frame_id", "root_ref", "max_depth", "max_nodes", "query"], "accessibility snapshot parameters");
    assertFrameId(params.frame_id);
    if (params.root_ref !== undefined) assertBoundedString(params.root_ref, "root_ref", 1, 256);
    if (params.max_depth !== undefined && !isIntegerInRange(params.max_depth, 1, 200)) commandError("max_depth must be between 1 and 200");
    if (params.max_nodes !== undefined && !isIntegerInRange(params.max_nodes, 1, 5_000)) commandError("max_nodes must be between 1 and 5000");
    if (params.query !== undefined) {
      const query = assertExactObject(params.query, [], ["role", "name"], "accessibility query");
      if (query.role !== undefined) assertBoundedString(query.role, "query.role", 1, 256);
      if (query.name !== undefined) assertBoundedString(query.name, "query.name", 1, 2_048);
    }
    return params;
  }
  if (params.mode === "text" || params.mode === "html") {
    assertExactObject(params, ["tab_id", "mode"], ["frame_id", "selector", "match", "max_bytes"], "text or html snapshot parameters");
    assertFrameId(params.frame_id);
    if (params.selector !== undefined) assertBoundedString(params.selector, "selector", 1, 2_048);
    if (params.match !== undefined && params.match !== "first" && params.match !== "last") {
      commandError("match must be first or last");
    }
    if (params.match !== undefined && params.selector === undefined) {
      commandError("match requires selector");
    }
    if (params.max_bytes !== undefined && !isIntegerInRange(params.max_bytes, 1, SNAPSHOT_TEXT_MAX_BYTES)) {
      commandError(`max_bytes must be between 1 and ${SNAPSHOT_TEXT_MAX_BYTES}`);
    }
    return params;
  }
  if (params.mode === "screenshot") {
    assertExactObject(
      params,
      ["tab_id", "mode"],
      ["frame_id", "selector", "full_page", "format", "quality", "max_width", "max_height", "max_bytes"],
      "screenshot parameters",
    );
    assertFrameId(params.frame_id);
    if (params.selector !== undefined) assertBoundedString(params.selector, "selector", 1, 2_048);
    if (params.full_page !== undefined && typeof params.full_page !== "boolean") commandError("full_page must be a boolean");
    if (params.selector !== undefined && params.full_page === true) commandError("screenshot cannot combine selector and full_page");
    if (
      params.format !== undefined &&
      params.format !== "png" &&
      params.format !== "jpeg" &&
      params.format !== "webp"
    ) {
      commandError("format must be png, jpeg, or webp");
    }
    if (params.quality !== undefined) {
      if (!isIntegerInRange(params.quality, 0, 100)) commandError("quality must be between 0 and 100");
      if (params.format !== "jpeg" && params.format !== "webp") {
        commandError("quality requires format jpeg or webp");
      }
    }
    for (const field of ["max_width", "max_height"] as const) {
      if (params[field] !== undefined && !isIntegerInRange(params[field], 1, SCREENSHOT_MAX_DIMENSION)) {
        commandError(`${field} must be between 1 and ${SCREENSHOT_MAX_DIMENSION}`);
      }
    }
    if (params.max_bytes !== undefined && !isIntegerInRange(params.max_bytes, 1, SCREENSHOT_MAX_BYTES)) {
      commandError(`max_bytes must be between 1 and ${SCREENSHOT_MAX_BYTES}`);
    }
    return params;
  }
  commandError("Unsupported snapshot mode");
}
function assertWaitParams(value: unknown): Record<string, unknown> {
  const params = assertExactObject(value, ["tab_id", "condition"], ["timeout_ms"], "browser_wait parameters");
  assertTabId(params.tab_id);
  if (params.timeout_ms !== undefined && !isIntegerInRange(params.timeout_ms, 1, 120_000)) commandError("timeout_ms must be between 1 and 120000");
  if (!isRecord(params.condition) || typeof params.condition.kind !== "string") commandError("browser_wait requires a condition");
  const condition = params.condition;
  if (condition.kind === "load" || condition.kind === "network_idle") {
    assertExactObject(condition, ["kind"], [], "wait condition");
    return params;
  }
  if (condition.kind === "download") {
    assertExactObject(condition, ["kind"], ["after"], "download wait condition");
    if (condition.after !== undefined) assertBoundedString(condition.after, "condition.after", 1, 256);
    return params;
  }
  if (condition.kind === "url" || condition.kind === "text") {
    assertExactObject(condition, ["kind", "value"], [], "wait condition");
    assertBoundedString(condition.value, "condition.value", 1, 2_048);
    return params;
  }
  if (condition.kind === "selector") {
    assertExactObject(condition, ["kind", "value"], ["state", "frame_id"], "selector wait condition");
    assertBoundedString(condition.value, "condition.value", 1, 2_048);
    if (condition.state !== undefined && !["attached", "detached", "visible", "hidden", "enabled"].includes(String(condition.state))) commandError("condition.state must be a supported selector state");
    assertFrameId(condition.frame_id, "condition.frame_id");
    return params;
  }
  if (condition.kind === "value") {
    assertExactObject(condition, ["kind", "selector", "value"], ["frame_id"], "value wait condition");
    assertBoundedString(condition.selector, "condition.selector", 1, 2_048);
    assertBoundedString(condition.value, "condition.value", 0, 2_048);
    assertFrameId(condition.frame_id, "condition.frame_id");
    return params;
  }
  if (condition.kind === "challenge_cleared") {
    assertExactObject(condition, ["kind", "challenge_id"], [], "challenge_cleared wait condition");
    if (typeof condition.challenge_id !== "string" || !CHALLENGE_ID_PATTERN.test(condition.challenge_id)) {
      commandError("condition.challenge_id must be a challenge id");
    }
    return params;
  }
  commandError(`Unsupported wait condition: ${condition.kind}`);
}

function assertHandoffParams(value: unknown): Record<string, unknown> {
  if (!isRecord(value) || typeof value.operation !== "string") {
    commandError("browser_handoff requires an operation");
  }
  if (value.operation === "request") {
    const params = assertExactObject(
      value,
      ["operation", "tab_id", "expected_page_revision", "prompt"],
      ["completion", "timeout_ms"],
      "browser_handoff request parameters",
    );
    assertTabId(params.tab_id);
    assertRevision(params.expected_page_revision);
    assertBoundedString(params.prompt, "prompt", 1, 2_000);
    if (params.timeout_ms !== undefined && !isIntegerInRange(params.timeout_ms, 1_000, 900_000)) {
      commandError("timeout_ms must be between 1000 and 900000");
    }
    if (params.completion !== undefined) {
      const completion = assertExactObject(params.completion, ["kind", "value"], [], "handoff completion");
      if (completion.kind !== "url" && completion.kind !== "selector" && completion.kind !== "challenge_cleared") {
        commandError(`Unsupported handoff completion: ${String(completion.kind)}`);
      }
      assertBoundedString(completion.value, "completion.value", 1, 65_536);
      if (completion.kind === "challenge_cleared" && !CHALLENGE_ID_PATTERN.test(completion.value as string)) {
        commandError("completion.value must be a challenge id");
      }
    }
    return params;
  }
  if (value.operation === "status" || value.operation === "resolve" || value.operation === "dismiss") {
    const params = assertExactObject(value, ["operation", "notice_id"], [], "browser_handoff parameters");
    assertBoundedString(params.notice_id, "notice_id", 1, 128);
    return params;
  }
  commandError(`Unsupported browser_handoff operation: ${value.operation}`);
}

function assertDeveloperParams(value: unknown): Record<string, unknown> {
  const params = assertExactObject(value, ["action", "params"], [], "browser_developer parameters");
  assertBoundedString(params.action, "action", 3, 128);
  if (!isRecord(params.params)) commandError("browser_developer.params must be an object");
  return params;
}

function assertCommitReviewParams(
  value: unknown,
  method: "commit_review_bind" | "commit_review_abandon",
): Record<string, unknown> {
  const params = method === "commit_review_bind"
    ? assertExactObject(value, ["native_token", "review_handle", "tab_id"], [], `${method} parameters`)
    : assertExactObject(value, ["native_token", "tab_id"], [], `${method} parameters`);
  assertBoundedString(params.native_token, "native_token", 16, 256);
  assertTabId(params.tab_id);
  if (method === "commit_review_bind") {
    assertBoundedString(params.review_handle, "review_handle", 16, 256);
  }
  return params;
}

export type SecretReadRequest = {
  tab_id: number;
  expected_page_revision: number;
  expected_origin: string;
  ref: string;
};

/** Validates the internal secret read the host issues for browser_credentials capture. */
export function parseSecretReadParams(value: unknown): SecretReadRequest {
  const params = assertExactObject(
    value,
    ["tab_id", "expected_page_revision", "expected_origin", "ref"],
    [],
    "browser_secret_read parameters",
  );
  return {
    tab_id: assertTabId(params.tab_id),
    expected_page_revision: assertRevision(params.expected_page_revision),
    expected_origin: assertBoundedString(params.expected_origin, "expected_origin", 1, 2048),
    ref: assertBoundedString(params.ref, "ref", 1, 256),
  };
}

export type SessionSecretReadRequest = {
  tab_id: number;
  expected_page_revision: number;
  allowed_origins: string[];
  timeout_ms: number;
};

/** Validates the internal session-secret read the host issues for browser_credentials capture_session. */
export function parseSessionSecretReadParams(value: unknown): SessionSecretReadRequest {
  const params = assertExactObject(
    value,
    ["tab_id", "expected_page_revision", "allowed_origins", "timeout_ms"],
    [],
    "browser_session_secret_read parameters",
  );
  const timeout = params.timeout_ms;
  if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1_000 || timeout > 60_000) {
    commandError("timeout_ms must be an integer between 1000 and 60000");
  }
  const allowed = params.allowed_origins;
  if (!Array.isArray(allowed) || allowed.length === 0 || allowed.length > 64) {
    commandError("allowed_origins must be a list of origins");
  }
  const origins = allowed.map((entry) => {
    const origin = assertBoundedString(entry, "allowed origin", 8, 2048);
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      commandError("allowed_origins entries must be absolute origins");
    }
    if (parsed.origin !== origin) commandError("allowed_origins entries must be bare origins");
    return origin;
  });
  return {
    tab_id: assertTabId(params.tab_id),
    expected_page_revision: assertRevision(params.expected_page_revision),
    allowed_origins: origins,
    timeout_ms: timeout,
  };
}

function assertCredentialFillParams(value: unknown): Record<string, unknown> {
  const params = assertExactObject(
    value,
    ["tab_id", "expected_page_revision", "fields"],
    [],
    "browser_credentials_fill parameters",
  );
  assertTabId(params.tab_id);
  assertRevision(params.expected_page_revision);
  if (!Array.isArray(params.fields) || params.fields.length === 0 || params.fields.length > 3) {
    commandError("credential fields must contain between 1 and 3 entries");
  }
  const refs = new Set<string>();
  const kinds = new Set<string>();
  for (const field of params.fields) {
    const parsed = assertExactObject(field, ["kind", "ref", "value"], [], "credential field");
    const kind = assertBoundedString(parsed.kind, "credential field kind", 1, 8);
    if (kind !== "username" && kind !== "password" && kind !== "otp") {
      commandError("credential field kind must be username, password, or otp");
    }
    const ref = assertBoundedString(parsed.ref, "credential field ref", 1, 256);
    assertBoundedString(parsed.value, "credential field value", 0, 65_536);
    if (refs.has(ref) || kinds.has(kind)) {
      commandError("credential field refs and kinds must be unique");
    }
    refs.add(ref);
    kinds.add(kind);
  }
  return params;
}

export type EmailCodeFillRequest = {
  tab_id: number;
  expected_page_revision: number;
  expected_origin: string;
  expected_path: string;
  recipient: string;
  purpose: "signup" | "email_sign_in";
  fields: Array<{ kind: "otp"; ref: string; value: string }>;
};

const EMAIL_CODE_MAX_FIELDS = 12;
const EMAIL_CODE_LOOPBACK_HOSTS: Readonly<Record<string, true>> = { localhost: true, "127.0.0.1": true, "[::1]": true };
// Mirrors the host's bounded addr-spec: printable ASCII without whitespace or list/header delimiters.
const EMAIL_CODE_RECIPIENT_PATTERN =
  /^[\x21-\x2b\x2d-\x3a\x3d\x3f\x41-\x7e]{1,64}@[\x21-\x2b\x2d-\x3a\x3d\x3f\x41-\x7e]{1,255}$/;
const EMAIL_CODE_PATH_PATTERN = /^\/[^\s?#\u0000-\u001f\u007f]*$/;

/**
 * Validates the internal email code fill. Values are checked for shape only and
 * no failure message names a value: one field takes the whole 4..12 character
 * code, or 4..12 fields take one character each.
 */
export function parseEmailCodeFillParams(value: unknown): EmailCodeFillRequest {
  const params = assertExactObject(
    value,
    ["tab_id", "expected_page_revision", "expected_origin", "expected_path", "recipient", "purpose", "fields"],
    [],
    "browser_email_code_fill parameters",
  );
  const tabId = assertTabId(params.tab_id);
  const revision = assertRevision(params.expected_page_revision);
  const origin = assertBoundedString(params.expected_origin, "expected_origin", 8, 2_048);
  let parsedOrigin: URL | null = null;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    parsedOrigin = null;
  }
  if (
    parsedOrigin === null ||
    parsedOrigin.origin !== origin ||
    !(parsedOrigin.protocol === "https:" ||
      (parsedOrigin.protocol === "http:" && EMAIL_CODE_LOOPBACK_HOSTS[parsedOrigin.hostname] === true))
  ) {
    commandError("expected_origin must be an HTTPS or loopback HTTP origin");
  }
  const path = assertBoundedString(params.expected_path, "expected_path", 1, 2_048);
  if (!EMAIL_CODE_PATH_PATTERN.test(path) || new URL(path, origin).pathname !== path) {
    commandError("expected_path must be an exact URL pathname");
  }
  const recipient = assertBoundedString(params.recipient, "recipient", 3, 320);
  if (!EMAIL_CODE_RECIPIENT_PATTERN.test(recipient)) commandError("recipient must be one bounded email address");
  const purpose = params.purpose;
  if (purpose !== "signup" && purpose !== "email_sign_in") commandError("purpose must be signup or email_sign_in");
  if (!Array.isArray(params.fields) || params.fields.length === 0 || params.fields.length > EMAIL_CODE_MAX_FIELDS) {
    commandError(`email code fields must contain between 1 and ${EMAIL_CODE_MAX_FIELDS} entries`);
  }
  const refs = new Set<string>();
  const fields: EmailCodeFillRequest["fields"] = [];
  for (const field of params.fields) {
    const parsed = assertExactObject(field, ["kind", "ref", "value"], [], "email code field");
    if (parsed.kind !== "otp") commandError("email code field kind must be otp");
    const ref = assertBoundedString(parsed.ref, "email code field ref", 1, 256);
    if (refs.has(ref)) commandError("email code field refs must be unique");
    refs.add(ref);
    if (typeof parsed.value !== "string") commandError("email code field value must be a string");
    fields.push({ kind: "otp", ref, value: parsed.value });
  }
  const single = fields.length === 1;
  if (
    single
      ? !/^[A-Za-z0-9]{4,12}$/.test(fields[0].value)
      : fields.length < 4 || fields.some((field) => !/^[A-Za-z0-9]$/.test(field.value))
  ) {
    commandError(
      "email code fields must be one field with a 4 to 12 character alphanumeric code, or 4 to 12 fields with one alphanumeric character each",
    );
  }
  return {
    tab_id: tabId,
    expected_page_revision: revision,
    expected_origin: origin,
    expected_path: path,
    recipient,
    purpose,
    fields,
  };
}

const BOOKMARK_ID_PATTERN = /^[0-9]{1,20}$/;
const BOOKMARK_URL_PATTERN = /^(?:https?|file|chrome):\/\/\S+$/i;

function assertBookmarkId(value: unknown, field: string): string {
  if (typeof value !== "string" || !BOOKMARK_ID_PATTERN.test(value)) commandError(`${field} must be a numeric bookmark id`);
  return value;
}

function assertBookmarkUrl(value: unknown): string {
  const url = assertBoundedString(value, "url", 1, 2_048);
  if (!BOOKMARK_URL_PATTERN.test(url)) commandError("url must be an http, https, file, or chrome URL");
  return url;
}

function assertOptionalLimit(value: unknown, maximum: number, field = "limit"): void {
  if (value !== undefined && !isIntegerInRange(value, 1, maximum)) commandError(`${field} must be between 1 and ${maximum}`);
}

function assertTimeMs(value: unknown, field: string): void {
  if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
    commandError(`${field} must be a non-negative epoch millisecond value`);
  }
}

/** Mirrors schemas/rpc/v1/browser-profile.schema.json. */
function assertProfileParams(value: unknown): Record<string, unknown> {
  if (!isRecord(value) || typeof value.operation !== "string") commandError("browser_profile requires an operation");
  const label = `browser_profile ${value.operation} parameters`;
  switch (value.operation) {
    case "bookmarks_search": {
      const params = assertExactObject(value, ["operation", "query"], ["limit"], label);
      assertBoundedString(params.query, "query", 1, 256);
      assertOptionalLimit(params.limit, 100);
      return params;
    }
    case "bookmarks_tree": {
      const params = assertExactObject(value, ["operation"], ["folder_id", "depth"], label);
      if (params.folder_id !== undefined) assertBookmarkId(params.folder_id, "folder_id");
      assertOptionalLimit(params.depth, 5, "depth");
      return params;
    }
    case "bookmarks_update": {
      const params = assertExactObject(value, ["operation", "id"], ["title", "url"], label);
      assertBookmarkId(params.id, "id");
      if (params.title === undefined && params.url === undefined) commandError("bookmarks_update requires title or url");
      if (params.title !== undefined) assertBoundedString(params.title, "title", 0, 1_024);
      if (params.url !== undefined) assertBookmarkUrl(params.url);
      return params;
    }
    case "bookmarks_create": {
      const params = assertExactObject(value, ["operation", "parent_id", "title"], ["url", "index"], label);
      assertBookmarkId(params.parent_id, "parent_id");
      assertBoundedString(params.title, "title", 0, 1_024);
      if (params.url !== undefined) assertBookmarkUrl(params.url);
      if (params.index !== undefined && !isIntegerInRange(params.index, 0, 100_000)) commandError("index must be between 0 and 100000");
      return params;
    }
    case "bookmarks_move": {
      const params = assertExactObject(value, ["operation", "id", "parent_id"], ["index"], label);
      assertBookmarkId(params.id, "id");
      assertBookmarkId(params.parent_id, "parent_id");
      if (params.index !== undefined && !isIntegerInRange(params.index, 0, 100_000)) commandError("index must be between 0 and 100000");
      return params;
    }
    case "bookmarks_remove": {
      const params = assertExactObject(value, ["operation", "id"], [], label);
      assertBookmarkId(params.id, "id");
      return params;
    }
    case "history_search": {
      const params = assertExactObject(value, ["operation", "text", "limit"], ["start_time", "end_time"], label);
      assertBoundedString(params.text, "text", 0, 256);
      assertOptionalLimit(params.limit, 100);
      assertTimeMs(params.start_time, "start_time");
      assertTimeMs(params.end_time, "end_time");
      if (typeof params.start_time === "number" && typeof params.end_time === "number" && params.start_time > params.end_time) {
        commandError("start_time must not be after end_time");
      }
      return params;
    }
    case "sessions_recent":
    case "sessions_devices": {
      const params = assertExactObject(value, ["operation"], ["limit"], label);
      assertOptionalLimit(params.limit, 25);
      return params;
    }
    case "sessions_restore": {
      const params = assertExactObject(value, ["operation", "session_id"], [], label);
      const sessionId = assertBoundedString(params.session_id, "session_id", 1, 256);
      if (/\s/.test(sessionId)) commandError("session_id must not contain whitespace");
      return params;
    }
    case "downloads_search": {
      const params = assertExactObject(value, ["operation"], ["query", "state", "limit"], label);
      if (params.query !== undefined) assertBoundedString(params.query, "query", 1, 256);
      if (params.state !== undefined && !["in_progress", "interrupted", "complete"].includes(String(params.state))) {
        commandError("state must be in_progress, interrupted, or complete");
      }
      assertOptionalLimit(params.limit, 100);
      return params;
    }
    case "downloads_cancel":
    case "downloads_pause":
    case "downloads_resume": {
      const params = assertExactObject(value, ["operation", "id"], [], label);
      if (!isIntegerInRange(params.id, 0)) commandError("id must be a non-negative integer");
      return params;
    }
  }
  commandError(`Unsupported browser_profile operation: ${value.operation}`);
}

function validateParams(method: NativeMethod, value: unknown): Record<string, unknown> {
  switch (method) {
    case "browser_open": {
      const params = assertExactObject(
        value, ["mode"], ["url", "background", "placement", "tab_id", "reattach_scope"], "browser_open parameters",
      );
      if (params.mode === "create") {
        assertExactObject(params, ["mode"], ["url", "background", "placement"], "browser_open create parameters");
        if (params.url !== undefined) assertUrl(params.url);
        if (params.background !== undefined && typeof params.background !== "boolean") commandError("background must be a boolean");
        if (params.placement !== undefined && params.placement !== "task" && params.placement !== "new_window") {
          commandError("placement must be task or new_window");
        }
        if (params.placement === "new_window" && params.background === false) {
          commandError("background must be true when placement is new_window");
        }
        return params;
      }
      if (params.mode === "adopt_active") {
        assertExactObject(params, ["mode"], [], "browser_open adopt_active parameters");
        return params;
      }
      if (params.mode === "reattach") {
        assertExactObject(params, ["mode", "tab_id", "reattach_scope"], [], "browser_open reattach parameters");
        if (
          Object.keys(params).length !== 3 || !isIntegerInRange(params.tab_id, 1, 2_147_483_647) ||
          !isReattachScope(params.reattach_scope)
        ) {
          commandError("browser_open reattach parameters are invalid");
        }
        return params;
      }
      commandError("browser_open.mode must be create, adopt_active, or reattach");
    }
    case "browser_snapshot":
      return assertSnapshotParams(value);
    case "browser_act": {
      const params = assertExactObject(value, ["tab_id", "expected_page_revision", "actions"], ["intent"], "browser_act parameters");
      assertTabId(params.tab_id);
      assertRevision(params.expected_page_revision);
      if (!Array.isArray(params.actions) || params.actions.length === 0 || params.actions.length > 64) {
        commandError("actions must contain between 1 and 64 operations");
      }
      for (const action of params.actions) assertAction(action);
      if (params.intent !== undefined) assertActIntent(params.intent);
      return params;
    }
    case "browser_wait":
      return assertWaitParams(value);
    case "browser_tabs":
      return assertExactObject(value, [], [], "browser_tabs parameters");
    case "browser_handoff":
      return assertHandoffParams(value);
    case "browser_commit": {
      const params = assertExactObject(value, ["native_token"], [], "browser_commit parameters");
      assertBoundedString(params.native_token, "native_token", 16, 256);
      return params;
    }
    case "browser_profile":
      return assertProfileParams(value);
    case "agenttab.close":
      return assertExactObject(value, [], [], "agenttab.close parameters");
    case "browser_developer":
      return assertDeveloperParams(value);
    case "browser_credentials_fill":
      return assertCredentialFillParams(value);
    case "browser_email_code_fill":
      return parseEmailCodeFillParams(value);
    case "browser_secret_read":
      return parseSecretReadParams(value);
    case "browser_session_secret_read":
      return parseSessionSecretReadParams(value);
    case "commit_review_bind":
    case "commit_review_abandon":
      return assertCommitReviewParams(value, method);
  }
}

export function parseCommand(value: unknown): NativeCommand {
  if (!isRecord(value)) throw new Error("native command must be an object");
  if (!hasOnlyKeys(
    value,
    ["protocol", "version", "kind", "request_id", "connection_id", "task_id", "method", "params"],
    ["origin_policy"],
  )) {
    throw new Error("native command contains unknown fields");
  }
  if (value.protocol !== NATIVE_PROTOCOL || value.version !== PROTOCOL_VERSION || value.kind !== "command") {
    throw new Error("native command protocol or version mismatch");
  }
  if (!isBoundedString(value.request_id, 1, 128) || !isBoundedString(value.connection_id, 1, 128) ||
    !isBoundedString(value.task_id, 1, 128) || !UUID_PATTERN.test(value.request_id) ||
    !UUID_PATTERN.test(value.connection_id) || !UUID_PATTERN.test(value.task_id)) {
    throw new Error("native command IDs must be UUIDs");
  }
  if (typeof value.method !== "string" || !Object.hasOwn(CORE_METHODS, value.method)) {
    throw new Error("native command method is unsupported");
  }
  const originPolicy = value.origin_policy === undefined
    ? undefined
    : assertOriginPolicy(value.origin_policy);
  return {
    protocol: NATIVE_PROTOCOL,
    version: PROTOCOL_VERSION,
    kind: "command",
    request_id: value.request_id,
    connection_id: value.connection_id,
    task_id: value.task_id,
    method: value.method as NativeMethod,
    params: validateParams(value.method as NativeMethod, value.params),
    ...(originPolicy === undefined ? {} : { origin_policy: originPolicy }),
  };
}

function parseCloseTask(value: unknown): NativeCloseTask {
  if (!isRecord(value) || !hasOnlyKeys(value, ["protocol", "version", "kind", "request_id", "task_id"])) {
    commandError("native close_task contains missing or unknown fields");
  }
  if (value.protocol !== NATIVE_PROTOCOL || value.version !== PROTOCOL_VERSION || value.kind !== "close_task") {
    commandError("native close_task protocol or version mismatch");
  }
  return {
    protocol: NATIVE_PROTOCOL,
    version: PROTOCOL_VERSION,
    kind: "close_task",
    request_id: assertUuid(value.request_id, "request_id"),
    task_id: assertUuid(value.task_id, "task_id"),
  };
}

function parseFinishTask(value: unknown): NativeFinishTask {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(
      value,
      ["protocol", "version", "kind", "request_id", "task_id", "disposition", "keep_tab_ids"],
      ["reattach_scope"],
    ) ||
    Object.keys(value).length !== (Object.hasOwn(value, "reattach_scope") ? 8 : 7)
  ) {
    commandError("native finish_task contains missing or unknown fields");
  }
  if (
    value.protocol !== NATIVE_PROTOCOL ||
    value.version !== PROTOCOL_VERSION ||
    value.kind !== "finish_task" ||
    (value.disposition !== "auto" && value.disposition !== "close" && value.disposition !== "keep") ||
    !Array.isArray(value.keep_tab_ids) ||
    !value.keep_tab_ids.every((tabId) => Number.isInteger(tabId) && tabId > 0) ||
    (Object.hasOwn(value, "reattach_scope") && !isReattachScope(value.reattach_scope)) ||
    new Set(value.keep_tab_ids).size !== value.keep_tab_ids.length
  ) {
    commandError("native finish_task protocol or parameters are invalid");
  }
  return {
    protocol: NATIVE_PROTOCOL,
    version: PROTOCOL_VERSION,
    kind: "finish_task",
    request_id: assertUuid(value.request_id, "request_id"),
    task_id: assertUuid(value.task_id, "task_id"),
    disposition: value.disposition,
    keep_tab_ids: value.keep_tab_ids,
    ...(isReattachScope(value.reattach_scope) ? { reattach_scope: value.reattach_scope } : {}),
  };
}

export function parseInboundNativeMessage(value: unknown): NativeInboundMessage {
  if (!isRecord(value) || value.protocol !== NATIVE_PROTOCOL || value.version !== PROTOCOL_VERSION || typeof value.kind !== "string") {
    throw new Error("native message protocol or version mismatch");
  }
  if (value.kind === "command") return parseCommand(value);
  if (value.kind === "close_task") return parseCloseTask(value);
  if (value.kind === "finish_task") return parseFinishTask(value);
  if (value.kind === "event_ack") {
    if (
      !hasOnlyKeys(
        value,
        ["protocol", "version", "kind", "event", "event_id"],
        ["outcome", "result", "error"],
      ) ||
      (value.event !== "popup_commit_approved" && value.event !== "popup_commit_abandoned") ||
      !isBoundedString(value.event_id, 16, 256)
    ) {
      throw new Error("native event acknowledgement is invalid");
    }
    if (
      (value.outcome !== "completed" && value.outcome !== "not_started" && value.outcome !== "unknown") ||
      (value.outcome === "completed"
        ? !isRecord(value.result) || value.error !== undefined
        : !isRecord(value.error) || value.result !== undefined) ||
      (isRecord(value.error) &&
        (!isBoundedString(value.error.code, 1, 128) || !isBoundedString(value.error.message, 1, 2_000)))
    ) {
      throw new Error("popup commit acknowledgement is invalid");
    }
    return {
      protocol: NATIVE_PROTOCOL,
      version: PROTOCOL_VERSION,
      kind: "event_ack",
      event: value.event,
      event_id: value.event_id,
      outcome: value.outcome,
      ...(isRecord(value.result) ? { result: value.result } : {}),
      ...(isRecord(value.error)
        ? {
          error: {
            code: value.error.code as string,
            message: value.error.message as string,
            ...(typeof value.error.recovery === "string" ? { recovery: value.error.recovery } : {}),
            ...(isRecord(value.error.details) ? { details: value.error.details } : {}),
          },
        }
        : {}),
    };
  }
  if (
    value.kind !== "ready" ||
    !hasOnlyKeys(value, ["protocol", "version", "kind", "host_version", "state"], ["discard_staged_tokens"]) ||
    !isBoundedString(value.host_version, 1, 128) ||
    (value.state !== "ready" && value.state !== "paused") ||
    (value.discard_staged_tokens !== undefined &&
      (!Array.isArray(value.discard_staged_tokens) ||
        !value.discard_staged_tokens.every((token) => isBoundedString(token, 16, 256))))
  ) {
    throw new Error("native ready message is invalid");
  }
  return {
    protocol: NATIVE_PROTOCOL,
    version: PROTOCOL_VERSION,
    kind: "ready",
    host_version: value.host_version,
    state: value.state,
    ...(value.discard_staged_tokens === undefined
      ? {}
      : { discard_staged_tokens: [...value.discard_staged_tokens] as string[] }),
  };
}
export function completed(requestId: string, result: unknown): NativeResponse {
  return {
    protocol: NATIVE_PROTOCOL,
    version: PROTOCOL_VERSION,
    kind: "response",
    request_id: requestId,
    outcome: "completed",
    result,
  };
}

export function needsUser(requestId: string, result: unknown): NativeResponse {
  return {
    protocol: NATIVE_PROTOCOL,
    version: PROTOCOL_VERSION,
    kind: "response",
    request_id: requestId,
    outcome: "needs_user",
    result,
  };
}

export function commitRequired(
  requestId: string,
  result: unknown,
  staged: StagedCommit,
): NativeResponse {
  const { action: _action, preview: _preview, dialog: _dialog, ...publicStaged } = staged;
  return {
    protocol: NATIVE_PROTOCOL,
    version: PROTOCOL_VERSION,
    kind: "response",
    request_id: requestId,
    outcome: "commit_required",
    result,
    staged: publicStaged,
  };
}

export function failed(
  requestId: string,
  code: string,
  message: string,
  outcome: Outcome = "not_started",
  recovery?: string,
  details?: Record<string, unknown>,
): NativeResponse {
  return {
    protocol: NATIVE_PROTOCOL,
    version: PROTOCOL_VERSION,
    kind: "response",
    request_id: requestId,
    outcome,
    error: { code, message, ...(recovery ? { recovery } : {}), ...(details ? { details } : {}) },
  };
}

export function nativeHello(
  extensionVersion: string,
  inventory: NativeTab[],
  paused: boolean,
  stagedCommits: PublicStagedCommit[],
) {
  return {
    protocol: NATIVE_PROTOCOL,
    version: PROTOCOL_VERSION,
    kind: "hello" as const,
    // Legacy native v1 validates only that this existing string is nonempty.
    extension_version: `${extensionVersion}+kept-tab-reattach-v1`,
    inventory,
    paused,
    staged_commits: stagedCommits,
  };
}

export function nativeEvent(event: string, payload: Record<string, unknown>, eventId?: string) {
  if (!Object.hasOwn(NATIVE_EVENTS, event)) throw new Error(`Unsupported native event: ${event}`);
  switch (event as NativeEventName) {
    case "inventory": {
      const eventPayload = assertExactObject(payload, ["inventory"], [], "inventory event payload");
      if (!Array.isArray(eventPayload.inventory)) commandError("inventory event must contain an inventory array");
      for (const tab of eventPayload.inventory) assertNativeTab(tab);
      break;
    }
    case "ownership_revoked":
    case "tab_removed":
    case "group_membership_changed": {
      const eventPayload = assertExactObject(payload, ["task_id", "tab_count"], [], "ownership event payload");
      assertUuid(eventPayload.task_id, "task_id");
      if (!isIntegerInRange(eventPayload.tab_count, 0)) commandError("tab_count must be a non-negative integer");
      break;
    }
    case "pause_changed": {
      const eventPayload = assertExactObject(payload, ["paused"], [], "pause event payload");
      if (typeof eventPayload.paused !== "boolean") commandError("pause event paused must be a boolean");
      break;
    }
    case "commit_expired":
    case "commit_abandoned": {
      const eventPayload = assertExactObject(payload, ["native_token"], [], "commit event payload");
      assertBoundedString(eventPayload.native_token, "native_token", 16, 256);
      break;
    }
    case "popup_commit_approved":
    case "popup_commit_abandoned": {
      const eventPayload = assertExactObject(
        payload,
        ["review_handle", "task_id", "tab_id"],
        [],
        "popup commit event payload",
      );
      assertBoundedString(eventPayload.review_handle, "review_handle", 16, 256);
      assertUuid(eventPayload.task_id, "task_id");
      assertTabId(eventPayload.tab_id);
      break;
    }
    case "extension_disconnected": {
      const eventPayload = assertExactObject(payload, ["reason"], [], "disconnect event payload");
      assertBoundedString(eventPayload.reason, "reason", 1, 2_000);
      break;
    }
  }
  if (eventId !== undefined) assertBoundedString(eventId, "event_id", 16, 256);
  if (
    (event === "popup_commit_approved" || event === "popup_commit_abandoned") &&
    eventId === undefined
  ) {
    commandError("popup commit events require an event_id");
  }
  return {
    protocol: NATIVE_PROTOCOL,
    version: PROTOCOL_VERSION,
    kind: "event" as const,
    event,
    payload,
    ...(eventId ? { event_id: eventId } : {}),
  };
}

function assertNativeTab(value: unknown): asserts value is NativeTab {
  const tab = assertExactObject(
    value,
    ["tab_id", "window_id", "group_id", "url", "page_revision"],
    ["task_id"],
    "native tab",
  );
  assertTabId(tab.tab_id);
  if (!isIntegerInRange(tab.window_id, 0)) commandError("window_id must be a non-negative integer");
  if (!isIntegerInRange(tab.group_id, -1)) commandError("group_id must be at least -1");
  assertBoundedString(tab.url, "url", 0, 16_384);
  if (!isIntegerInRange(tab.page_revision, 0)) commandError("page_revision must be a non-negative integer");
  if (tab.task_id !== undefined && tab.task_id !== null) {
    assertUuid(tab.task_id, "task_id");
    if (tab.group_id < 0) commandError("task-owned native tabs must have a visible group");
  }
}


export function randomToken(byteLength = 32): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

/** UUIDv7 for host-side popup-approval idempotency records. */
export function randomUuidV7(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let timestamp = Date.now();
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = timestamp & 0xff;
    timestamp = Math.floor(timestamp / 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])]),
    );
  }
  return value;
}

export async function sha256Hex(value: unknown): Promise<string> {
  const encoded = new TextEncoder().encode(JSON.stringify(canonicalize(value)));
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
