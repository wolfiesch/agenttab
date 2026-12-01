# AgentTab MCP

AgentTab exposes a small local MCP adapter for task-owned browser work. v2 is currently unreleased source at `2.0.0-rc.1`. Neither `agenttab` nor `agenttab-mcp` is a public package today, so the configurations below describe the exact future and approved-local setup rather than a live install.

The adapter is stdio only. Standard mode uses local AgentTab IPC behind the adapter, not TCP, a bearer token, a manual JSON protocol, a Python host, resources, prompts, or a legacy 67-tool surface.

## Prerequisites

Before starting the adapter, an approved local installation must have:

1. An enabled AgentTab extension in Chrome 127 or later.
2. Chrome's required `debugger` permission present from installation and the optional `scripting` permission granted from the AgentTab popup. `browser_profile` never reads or acts on page content and works without `scripting`, except `sessions_restore`, which opens tabs and so needs the same automation permissions as `browser_open`.
3. A running `dev.agenttab.host` connected to the extension through Native Messaging.
4. Local IPC readiness. Check it with `agenttab doctor --layer ipc` after the command is available.

The current installer plans supported client configurations transactionally. It stages an unpacked extension for prerelease testing and does not claim that a Chrome Web Store extension is live. See [Setup](setup.md).

## Exact stdio setup

The MCP server command is:

```text
agenttab mcp
```
The adapter implements MCP protocol version `2025-03-26` over newline-delimited JSON-RPC 2.0 on stdin and stdout. MCP clients manage that transport; do not send Core RPC frames to the stdio process by hand.


After a local installer run, supported client configuration receives an absolute AgentTab wrapper command with the single argument `mcp`. For a manual configuration, use the following only when `agenttab` resolves to that installed wrapper in the client process environment:

```json
{
  "mcpServers": {
    "agenttab": {
      "command": "agenttab",
      "args": ["mcp"]
    }
  }
}
```

The installer recognizes and updates the existing JSON configuration locations for Claude Desktop, Cursor, Windsurf, and `~/.config/mcp/mcp.json` when the file or client directory exists and the configuration is valid. It adds the same `mcpServers.agenttab` entry and preserves other entries. A malformed file is skipped without mutation.

The package coordinate for the direct stdio binary is `agenttab-mcp`; its executable is `agenttab-mcp`, with no command-line options. The installer package coordinate and CLI are both `agenttab`. These names are reserved in the local release contract but are not evidence of public registry availability.

### Client examples

The same `agenttab mcp` entry is the manual shape for Claude Desktop, Cursor, Windsurf, and another stdio-MCP client. Do not put a profile path, port, token, or `AGENTTAB_SOCKET` override in routine client configuration.

For OMP and Pi, the release's public package coordinate is `@getagenttab/omp`. The package advertises both `omp.extensions` and `pi.extensions`, each pointing to the same built adapter. OMP receives native Zod schemas, approval metadata, and discoverable strict tools; Pi receives native TypeBox schemas. Both runtimes register the same ten Standard tools and render the same browser operation cards. Cards identify task and tab ownership, separate intent, policy decision, execution, and observation, surface browser effects and recovery instructions, and keep sensitive inputs out of collapsed output. Collapsed `browser_profile` cards show the operation, counts, and identifiers only; bookmark, history, session, and download titles and URLs appear only in the expanded result. Expanded results remain bounded and redact tokens, credentials, cookies, authorization, passwords, and secrets. The installer adds the local built extension path to OMP and Pi configuration without replacing unrelated extensions.

## Connection and durable resume

An MCP server process opens one AgentTab Core connection when it first calls a tool. The host lazily creates the task on the first browser operation. That connection owns the task and may list or mutate only that task's tabs.

OMP and Pi automatically use the harness session ID as their stable private conversation scope. `AGENTTAB_CONVERSATION_ID` may override it, and remains useful for an MCP client that can provide a stable scope across stdio process restarts. The adapter creates one owner-only resume-capability store for that scope and reuses it across transport reconnects. On reconnect it offers the stored capability, the host returns a replacement capability, the adapter durably records it, confirms it on that connection, and then activates the replacement. A failed durable confirmation closes the connection instead of treating the task as resumed.

`AGENTTAB_CONVERSATION_ID` is non-authoritative metadata. The opaque resume capability is the authorization proof and must never be copied into a client config, prompt, log, or shared state. Without a valid capability, a new connection receives a new task; the previous task is not silently shared. The host can rotate a capability with task responses, and the adapter persists the replacement before resolving that response to the caller.

For MCP, the capability store namespace is `mcp`; OMP uses `omp`; Pi uses `pi`. Each hashes the supplied conversation scope into the owner-only filename. See [Commands](commands.md#adapter-environment) for environment variables and [Core RPC connection schema](../schemas/rpc/v1/connection.schema.json) for the connection envelope.

## Ten Standard tools

| Tool | Required input and behavior |
|---|---|
| `browser_open` | `mode: "create"` optionally accepts an `http`, `https`, or `about` URL, `background`, and `placement`. The default `placement: "task"` creates a tab in the task's existing window when possible. `placement: "new_window"` creates the first tab of an otherwise empty task in a separate unfocused normal window and rejects `background: false`. `mode: "adopt_active"` explicitly adopts only the currently active tab. `mode: "reattach"` takes only `tab_id` and reclaims an unchanged tab explicitly kept in this MCP session, without grouping, moving, focusing, or navigating it. The result includes the tab, window, page revision, and `automation_route`. For a new tab, it waits up to 10 seconds for the first load. |
| `browser_snapshot` | Requires `tab_id`. Modes are `accessibility`, `text`, `html`, and `screenshot`; each may scope to an opaque CDP `frame_id`. Only accessibility snapshots return revisioned node references, each bound to its originating frame; full-tree accessibility snapshots also append `dom_fallback` textbox nodes for editable elements that never entered Chrome's accessibility tree, so those refs still address the existing typed actions. Accessibility mode optionally accepts `query: { role?: string, name?: string }`: `role` is an exact case-insensitive AX role (1–256 characters), and `name` is a case-insensitive substring of the accessible name (1–2048 characters), not the description or value. Both predicates must match when supplied; an empty query leaves the snapshot unfiltered. Filtering works with `root_ref` and `frame_id`, preserves actionable refs and frame IDs, and applies `max_nodes` to matching nodes, setting `truncated` when more matches exist. For example, `{ tab_id: 1, mode: "accessibility", query: { role: "button", name: "More message options" }, max_nodes: 10 }` locates controls without reading the entire returned tree. Other modes reject `query`, as they reject `root_ref`/`max_nodes`. Screenshot requests may select `png`, `jpeg`, or `webp`, set JPEG/WebP `quality`, bound dimensions with `max_width`/`max_height`, and cap compressed image size with `max_bytes`. Snapshots require the `full` automation route. |
| `browser_act` | Requires `tab_id`, `expected_page_revision`, and one to 64 typed actions. Actions are click, hover, double-click, context-click, press, type, fill, select, scroll, drag, navigate, history movement, reload, close, dialog decision, and staged file upload. Element-target actions accept exactly one `ref` or `selector` and optional `frame_id`; `press` accepts the Standard navigation/editing keys plus optional unique `Alt`, `Control`, `Meta`, and `Shift` modifiers. Lowercase `a`, `z`, and `y` require exactly one of Control or Meta, optionally Shift, never Alt. A top-frame selector click can target a normalized point as described below; arbitrary absolute or desktop coordinates, generic key injection, clipboard shortcuts, and cross-frame coordinate targets are not exposed. When a step fails, the error `details` carry `failed_action_index` (zero-based) and `completed_actions`, the results of the steps that ran first; in a batch of more than one action, the message also names the failing step. A failure after at least one completed step has `outcome: "unknown"`, because those steps already changed the page. A `close` releases the tab from the task and returns `completed: true` once Chrome closes it, or `started: true, close_pending: true` when the tab is still open two seconds later, as when a "Leave site?" prompt holds it; the tab then closes if the user confirms leaving. An optional `intent`, one line of 1 to 120 characters, replaces the agent pointer's generated caption for every action in the batch, for example "Open the bookmarks folder". It is visible on screen, so it must never carry secrets or field values. |
| `browser_wait` | Requires `tab_id` and one load, URL, text, selector, value, network-idle, download, or `challenge_cleared` condition. Selector waits may set `attached`, `detached`, `visible`, `hidden`, or `enabled` state and scope to a `frame_id`; value waits require selector and expected value and may scope to a frame. A download wait may resume after only its opaque tab-owned `after` cursor. A `challenge_cleared` wait takes the `challenge_id` of an active challenge episode on the tab and completes with `matched: true` once the episode clears or is superseded; if the episode reports it no longer expects automatic clearing, the wait returns early with outcome `needs_user` and result `status: "challenge_needs_user"`; an unknown, ended, or other-task episode fails with `challenge_not_found` and outcome `not_started`, and a timeout carries the latest event in `error.details.challenge`. `timeout_ms` is at most 120 seconds. Load and URL waits also follow Chrome's top-frame navigation events, with polling as a fallback: a load condition matches a top-frame load that completes after the wait starts, and a URL condition also matches committed navigations, same-document history changes (`pushState` and `replaceState`), and fragment changes seen during the wait. A top-frame navigation error during a load or URL wait fails with `navigation_failed`, `outcome: "unknown"`, and Chrome's network error name, never the URL; a superseded or cancelled navigation does not fail the wait. A `tab_only` route accepts load and URL conditions only; frame-scoped reads, value/selector state, network-idle, and download attribution, and challenge waits require the tab-scoped debugger connection available on the `full` route. |
| `browser_tabs` | Takes an empty object and lists only the current task's tabs, including each tab's `automation_route`. |
| `browser_handoff` | Takes one of four operations. `request` requires a task tab, expected page revision, and prompt; optional `completion: {kind: "url"\|"selector"\|"challenge_cleared", value}` and `timeout_ms` (reminder expiry only). Without `timeout_ms` the notice and its Chrome notification stay open until the agent resolves or dismisses it, the user dismisses it, or its tab or task ends; with `timeout_ms` the notice expires after that many milliseconds. It creates a `notice_id` scoped to the task and tab and returns immediately without pausing, focusing, or blocking any agent work. `status`, `resolve`, and `dismiss` take that `notice_id`; a notice result carries `expires_at_ms` only when it has an expiry. `status` also reports `user_idle_state` as `active`, `idle`, or `locked` from Chrome's idle detection, where `idle` means no keyboard or mouse input for 60 seconds; the field is omitted when Chrome cannot report it. The agent tells the user in chat, verifies the page itself, then resolves or dismisses; a `resolve` against an unmet condition fails with `completion_not_met` and leaves the notice open. Works on a `tab_only` route, but selector and `challenge_cleared` completion require the `full` route. A `challenge_cleared` completion takes the `challenge_id` of an active challenge episode on the request's tab; an unknown, ended, or other-task episode, or one on another tab, fails with `challenge_not_found` and outcome `not_started` and creates no notice. The notice then binds to the episode, so each later challenge event carries its `notice_id`. `resolve` rescans the tab first and succeeds only when the episode has cleared or been superseded, returning the terminal event as `challenge`; otherwise it fails with `completion_not_met`, `error.details.challenge` holds the current active event, and the notice stays open. |
| `browser_commit` | Requires the staged token from a prior `commit_required` result and human popup approval. Execute one bound action. On a `tab_only` route, execute only a staged close; page-dependent actions require the `full` route. A `browser_profile` bookmark removal stage is bound to the task rather than a tab. |
| `browser_credentials` | `prepare` requires a task tab and expected page revision, then returns an opaque short-lived token when the default-enabled 1Password broker is available and one through three Login items match the host-derived current origin. `fill` consumes that token and selected username, password, or one-time-code field refs without returning any value; `next` advances to another bounded candidate. Separately, opt-in `fill_email` takes a Gmail message ID, recipient, signup or email-sign-in purpose, and ordered `otp_refs`, bound to an exact managed origin and pathname. A compatible masked recipient is accepted when it fits the exact granted recipient and no conflicting address is shown. Use `browser_act` for explicit submission; you may complete verification on entering the final code character. |
| `browser_profile` | Requires one `operation` over the Chrome profile rather than a task tab: bookmark search, tree, update, create, move, and remove; history search; recently closed and synced sessions, plus restore; download search, cancel, pause, and resume. Read operations take no idempotency key and write operations require one. `bookmarks_remove` always returns `commit_required`. Never focuses Chrome. See [Profile operations](#profile-operations). |
| `browser_finish` | Accepts `disposition: "auto" \| "close" \| "keep"` and optional task-owned `keep_tab_ids`. Automatic mode follows the popup cleanup policy: close task-created tabs while retaining adopted tabs, ask for confirmation, or retain all tabs. Successful finalization releases ownership, closes the Core connection, and returns closed and retained tab IDs. Ordinary retention ungroups tabs; explicit keeps can leave tabs in the original group for reattachment. A tab Chrome has not closed two seconds after removal, as when a "Leave site?" prompt holds it, appears in neither list and closes if the user confirms leaving. An open handoff notice never defers finalization; staged Commit review and other in-flight work defer it without destroying resumability. When the extension refuses to finish, such as for a `keep_tab_ids` entry the task does not own, the error carries the extension's own code and message, and the task stays open. |

For a canvas-style target, `click` accepts a unique top-frame `selector` with required numeric `x` and `y` fractions in `[0, 1)`. Measure across and down the element's CSS content box. For example, `{ "kind": "click", "selector": "#game", "x": 0.25, "y": 0.75 }` targets 25% across and 75% down that box. Do not supply `ref`, `frame_id`, absolute screen coordinates, or CSS-pixel coordinates with this form. AgentTab uses trusted mouse input, not `HTMLElement.click()` or `dispatchEvent()`, and rejects obscured or invisible points. On the scripting fallback, `debugger_unavailable` reports that relative input cannot run; do not retry as an ordinary synthetic click.

For `click`, `hover`, `double_click`, `context_click`, `press`, `type`, `fill`, and `upload_file`, supply exactly one of `ref` or `selector`; `frame_id` scopes selector resolution when supplied. A CSS selector is limited to 1–2048 characters and must match exactly one element; missing and ambiguous targets fail before mutation. The same task ownership, revision, sensitive-field, and Commit checks apply to either target form. Before Commit, the selector is resolved again and checked against the staged element identity. Execute against that checked element, never a later selector match. Upload selectors now reject duplicate matches, including duplicates introduced between staging and Commit.
A dialog action can provide `prompt_text` only when accepting a JavaScript prompt; the exact payload is included in review binding. Only click, press, double-click, context-click, navigation, history, and reload actions may set `expect_download: true`, which is also review-visible and fingerprint-bound. A successful opted-in action may return an opaque `download_cursor`; pass it only as `browser_wait` download `after`, never to another task or tab. AgentTab reports completion metadata, not a local download path. Gesture dispatch, site acceptance, and external side effects are not proven by accepting or staging a request.

An open JavaScript dialog, including Chrome's "Leave site?" prompt that a `beforeunload` handler raises on navigation, reload, or history movement, pauses the page until it is answered. A `browser_act` result reports such a dialog as `dialog: { status: "open", type, message }`; `message` is capped at 500 characters, and Chrome supplies an empty message for leave-page prompts. Answer it with a `dialog` action: `accept` leaves the page or confirms, and `dismiss` stays or cancels. With review mode on, `accept` stages a Commit bound to that dialog; with review mode off, it runs directly. While the dialog is open, every other snapshot, action, and wait on the tab fails at once with `dialog_open`, carrying the same `dialog` in error `details`, instead of waiting on the paused page. A page command that a dialog interrupts also fails with `dialog_open`. AgentTab keeps its debugger attached while a dialog it observed is open, and it attaches before a navigation so a leave-page prompt is observed. Chrome lets only a debugger session that was attached when a dialog opened answer it. When the page does not answer a newly attached debugger within 10 seconds, typically because a dialog opened while AgentTab was detached, the operation fails with `page_unresponsive`; start `browser_handoff` for the human or close the tab.

Chrome silently blocks every automatic download after the first one a page initiates, a throttle AgentTab cannot lift: chrome.debugger sessions are not allowed to opt into DevTools download behavior on any tested Chrome, and changing the site's automatic-downloads permission would be a persistent browser mutation outside task ownership. When a download wait expires while its cursor never began and the tab already produced a download this page load, the wait fails with `multiple_download_throttle` instead of a bare timeout: allow automatic downloads for the site in Chrome settings, navigate the tab again, or expect one download per page load.

A `click` or `press` that asks the page to open a new window never lets Chrome create or activate that window. During the gesture, `window.open` returns `null` and a new-window anchor navigation is cancelled; AgentTab then opens each requested http or https URL as an inactive tab in the same task, next to the source tab. The action result lists them in `opened_tabs`, each with `outcome` `opened` (with `tab_id`), `refused` (an `about:blank` script-written window or an unsupported scheme), or `failed`. The child has no `window.opener`, so a flow that writes into the returned window or posts messages back to its opener is unsupported; `opener_severed: true` marks a request that expected an opener. Windows opened by a handler that stops click propagation or opens asynchronously after the gesture are outside this capture.


Every existing-page mutation carries its expected page revision. If navigation or document replacement makes that revision stale, AgentTab rejects the operation rather than selecting a new target.

`automation_route` is `full` for ordinary HTTP, HTTPS, and `about:blank` tabs. It is `tab_only` with `route_reason: "browser_restricted_origin"` for Chrome system pages, extension pages, DevTools, the Chrome Web Store, malformed URLs, and unknown schemes. Page inspection or interaction requested on a `tab_only` tab returns `browser_restricted_origin` with `outcome: "not_started"` and recovery that explicitly says not to retry the same AgentTab route. This is a browser platform boundary, not a policy denial and not permission that can be granted through AgentTab.

When Chrome refuses AgentTab's debugger on a `full` tab, for example while another extension's frame is on the page or DevTools is open, AgentTab serves page work through its scripting route. Snapshot, action, and credential results then carry `page_route: "scripting"`, and snapshots add `debugger_unavailable_reason` with Chrome's message. Accessibility snapshots on this route approximate Chrome's tree from the DOM and list permitted web frames in `frames`. Use a returned `frame_id` for iframe snapshots, selector actions, and text, selector, or value waits. Refs remain bound to the same task, frame, and Chrome document, including after an iframe navigates; browser-restricted frames are excluded. Screenshots capture the visible viewport of the active tab; frame-scoped screenshots remain unavailable. Element actions, credential fills, and load, URL, text, selector, and value waits behave as on the debugger route, except that scripted events carry no Chrome user activation. `drag`, `upload_file`, `dialog`, `expect_download`, download and network-idle waits, and full-page or background-tab screenshots return `debugger_unavailable` with `outcome: "not_started"` and a message that quotes Chrome's refusal. AgentTab retries the debugger after 30 seconds or the next navigation.

For credential fills, use only top-document or same-origin iframe refs. For cross-origin refs or an unreadable parent origin, expect `cross_origin_credentials_forbidden` before any field is focused or changed.

### Profile operations

`browser_profile` works on the Chrome profile itself, so it takes no `tab_id` or page revision and needs no task tab. Each request names one `operation`, and unknown fields fail validation. Reads are sent without an idempotency key. Writes require one, and the MCP, OMP, and Pi adapters and both SDKs add it automatically for writes only. Profile operations work without the optional `scripting` permission, but they fail with `outcome: "not_started"` while AgentTab is paused. No operation focuses Chrome, activates a window, or opens the popup.

| Operation | Kind | Parameters | Result |
|---|---|---|---|
| `bookmarks_search` | Read | `query` (1 to 256 characters); optional `limit` (1 to 100, default 25) | `bookmarks`, `count`, `truncated` |
| `bookmarks_tree` | Read | Optional `folder_id` (defaults to the invisible root, `"0"`); optional `depth` (1 to 5, default 1) | `root` with nested `children` and each folder's `child_count`, plus `node_count` and `truncated`. At most 500 nodes are returned. |
| `bookmarks_update` | Write | `id`, plus `title`, `url`, or both | `id` and the `updated` field names. A folder has no `url`. |
| `bookmarks_create` | Write | `parent_id` and `title`; optional `url` (omit it to create a folder); optional `index` | `id`, `parent_id`, `index` |
| `bookmarks_move` | Write | `id` and `parent_id`; optional `index` | `id`, `parent_id`, `index`. A folder cannot move into itself or a descendant. |
| `bookmarks_remove` | Write, always staged | `id` | `commit_required` with a staged token, executed only through `browser_commit` after popup approval |
| `history_search` | Read | `text` (up to 256 characters; empty matches every page) and `limit` (1 to 100); optional `start_time` and `end_time` in epoch milliseconds | `items` with `id`, `url`, `title`, `last_visit_time_ms`, `visit_count`, and `typed_count`, plus `count`. Without `start_time` the search covers all history Chrome keeps, not Chrome's default of the last 24 hours. |
| `sessions_recent` | Read | Optional `limit` (1 to 25, default 10) | Recently closed `sessions` and `count`. Each entry is a `tab` with `session_id`, `title`, and `url`, or a `window` with `session_id`, `tab_count`, and `tabs`, and carries `last_modified_ms`. |
| `sessions_devices` | Read | Optional `limit` (1 to 25, default 10) | `devices`, each with `device_name` and its synced `sessions` in the same shape, plus `count` |
| `sessions_restore` | Write | `session_id` from `sessions_recent` or `sessions_devices` | `session_id`, `kind`, `opened` (each with `tab_id` and `page_revision`), and `skipped` |
| `downloads_search` | Read | Optional `query` (terms separated by spaces); optional `state` (`in_progress`, `interrupted`, or `complete`); optional `limit` (1 to 100, default 25) | Newest-first `downloads` with `id`, `filename`, `url`, `state`, `paused`, `bytes_received`, `total_bytes`, and, when known, `final_url`, `error`, `mime`, `start_time_ms`, and `end_time_ms`, plus `count` |
| `downloads_cancel`, `downloads_pause`, `downloads_resume` | Write | `id` | `id`, `state`, and `paused` after the change |

Bookmark ids are decimal strings. Bookmark URLs start with `http://`, `https://`, `file://`, or `chrome://`, contain no whitespace, and are at most 2048 characters; titles are at most 1024 characters. An `index` may not exceed the destination folder's child count. A missing bookmark returns `bookmark_not_found`. The invisible root, its top-level folders such as the bookmarks bar, and managed bookmarks cannot be updated, moved, or removed, and the root and managed folders cannot receive new bookmarks; these requests fail with `bookmark_root_immutable`. Write results carry identifiers and state only, never titles or URLs.

`bookmarks_remove` removes one bookmark or one empty folder. A folder with contents fails with `bookmark_folder_not_empty`; move or remove its contents first. The operation always stages, even with YOLO mode on, and returns `commit_required` with `tab_id: 0` and `page_revision: 0`, because the stage is bound to the task rather than a tab. The popup shows the human the bookmark's title and URL from extension-local state. After the human approves, the agent calls `browser_commit` with the staged token. Commit reads the bookmark again and fails if its title, URL, or parent changed since staging. The stage is one-use and expires after five minutes. A successful commit returns `operation: "bookmarks_remove"`, the `id`, and `removed: true`.

`sessions_restore` never calls Chrome's session restore, because that activates the restored tab or window. It reopens the entry's `http` and `https` URLs as inactive background tabs owned by the task, at most 25 per restore. Other URLs and tabs beyond the limit are counted in `skipped`. An unknown or stale `session_id` returns `session_not_found`; list sessions again for a current id. If a tab fails to open after earlier tabs opened, the earlier tabs stay owned by the task and the result has `outcome: "unknown"`. When managed origin policy sets allowed or denied origins, `sessions_restore` fails before execution with `origin_policy_unverifiable`, because restored URLs cannot be checked against the policy before they open. Open each URL with `browser_open` instead.

History is read-only. Downloads can be searched, cancelled, paused, and resumed only: no operation opens a download, shows it in the file manager, deletes its file, or erases it from Chrome's list. `downloads_search` returns Chrome's `filename`, which is the saved file's local path.

### Developer mode

`browser_developer` is the only additional tool. MCP lists it only when the adapter starts with `AGENTTAB_DEVELOPER=1`; the extension also requires persistent Developer mode to be enabled in the AgentTab popup. It takes an `action` string and a bounded `params` object. It is intentionally outside the Standard tool surface and should not be enabled for ordinary browser work.

## Result, error, handoff, and Commit semantics

### Results and errors

The Core response has `protocol: "agenttab.rpc"`, `version: 1`, matching `request_id`, `ok`, and an `outcome`. A successful MCP tool call preserves `outcome` and task identity under `structuredContent._agenttab`. Small results also have readable text content; large results use a bounded text summary instead of duplicating the full structured payload. Screenshots are returned once as native MCP image content using the negotiated PNG, JPEG, or WebP media type; their base64 bytes are omitted from text and structured content. A Core error is returned as an MCP tool error with `isError: true`; when available, its structured content contains `code`, `outcome`, `recovery`, `details`, and task identity.

| Outcome | Meaning |
|---|---|
| `completed` | The operation completed and has a result. |
| `not_started` | The operation did not begin. Inspect the structured error and recovery before retrying. |
| `unknown` | The operation may have run but a durable terminal result is unavailable. Do not blindly replay it. |
| `needs_user` | The operation requires human involvement. Follow the returned recovery or credential state. A `browser_act` batch that reaches input inside an active challenge returns it with result `status: "challenge_active"`, and a `challenge_cleared` wait returns it with `status: "challenge_needs_user"`. |
| `commit_required` | A recognizable consequential action was staged instead of executed. |

Mutation methods carry a UUIDv7 idempotency key in Core RPC. MCP, OMP, and Pi bind one key to each harness invocation ID so a retry of that invocation retains its reconciliation identity. Reusing a completed key for identical work returns the durable response; reusing it with different input is a conflict. A mutation found only as started after recovery returns `unknown` and is not replayed.

`browser_handoff` returns as soon as the advisory notice for that task tab is recorded. It does not pause browser work. The stdio MCP reader dispatches requests concurrently while its writer serializes complete JSON-RPC lines, so an open notice never holds the initiating agent call or blocks other tool calls.

Raw TypeScript and Python SDK clients raise `AgentTabTransportError` for an ambiguous timeout, connection close, or transport failure. The error carries the method and, for mutations, the exact generated or caller-supplied idempotency key. A caller may reconnect and explicitly retry the same method and parameters with that key; the SDK never replays the request automatically. MCP and OMP adapters likewise return the failed invocation, discard a cached client only when its transport is closed, and reconnect on the next invocation.

### Credentials and attention notices

Call `browser_credentials` on an ordinary sign-in page before requesting manual password entry. The broker is available by default unless owner-only policy disables it. `prepare` derives the current origin from host-owned tab state. `fill` accepts only accessibility refs and returns filled-field booleans; credential material never crosses Core RPC. Submit separately through `browser_act`, inspect the result, and use `next` only after the site rejects the current candidate.

For an explicitly granted signup or email-sign-in page, use `action: "fill_email"`
with `tab_id`, `expected_page_revision`, `message_id`, `recipient`, `purpose`
(`signup` or `email_sign_in`), and `otp_refs`. One ref receives the complete
code; multiple refs receive one character each in document order. No code,
origin, credential token, or mailbox query belongs in this request. The host
reads only that message from the configured Gmail mailbox and returns
`status: "filled"`, `filled_email_code: true`, `filled_fields`, and
`page_revision`. The email broker is disabled by default; see
[setup](setup.md#email-verification-broker). Submit separately and retain
normal attention notices for MFA, passkeys, recovery, and human verification.

`fill_email` accepts a full recipient or one compatible bounded ASCII `*`
mask repeated consistently on the page, provided no conflicting full address
that could match the mask is shown. It fills directly without popup review.
Missing or incompatible recipient evidence fails before any write.

When a page displays a newly created API key or token, use
`action: "capture"` with `tab_id`, `expected_page_revision`, `source_ref` for
the element that shows it, `secret_name` (uppercase letters, digits, and `_`,
starting with a letter), and optional `overwrite`. The host stores the value
through the owner's configured sink and returns `status: "stored"` with the
name, origin, `characters`, `sha256_prefix`, `overwrite`, and `page_revision`,
never the value. Capture is disabled by default; see
[setup](setup.md#secret-capture).

Call `browser_handoff` with `operation: "request"` when credential preparation returns `needs_user`, the bounded candidates fail, or the site requires a passkey, security key, CAPTCHA, payment secret, account recovery, or unsupported verification. The request records an advisory notice for that exact task tab and returns its `notice_id`; it does not pause the scheduler, focus or activate the tab, open the popup, or block any browser operation for any task. Chrome shows a system notification with the prompt, and the popup lists the notice with an optional Open tab and Dismiss control for the user. Clicking the notification focuses the noticed tab, like Open tab. When the notice stops being open, AgentTab removes its notification. A user who cannot find the tab can click the notification; an agent cannot focus the tab itself.

The agent then tells the user in its own chat what to finish, waits for the user to report back, and verifies the page itself with a fresh snapshot or wait. When the step looks done, it calls `resolve` with the `notice_id`; when a provided completion condition has not been met, `resolve` fails with `completion_not_met` and the notice stays open. `dismiss` drops the reminder without claiming success, and `status` re-reads one notice. Terminal operations are idempotent and scoped server-side to the authenticated task. Expiry only retires the reminder; it never cancels work or fabricates success.

### Challenges

`browser_open`, `browser_snapshot`, `browser_act`, and `browser_wait` results may carry an optional `challenge` member that describes a bot challenge on the task tab ([challenge schema](../schemas/rpc/v1/challenge.schema.json)). The event holds catalog identifiers, enums, and timings only: no page text, URL path or query, sitekey, or response token. Tool descriptions and the MCP server instructions give agents this contract:

```text
When a result contains `challenge` with `state: "active"`, follow `challenge.next`:
- wait: call browser_wait with { kind: "challenge_cleared", challenge_id } and
  timeout_ms = wait_budget_ms. Do not reload or click meanwhile.
- handoff: tell the user in chat what to complete, then call browser_handoff
  (operation "request") with completion { kind: "challenge_cleared", value: challenge_id }.
  After the user replies, call resolve; completion_not_met means it has not cleared.
- retry_later: pause work on that origin until retry_after_ms passes, and tell the
  user if that blocks the task.
- stop: report the block and its origin. Do not hand off, reload, or retry.
Never act inside the challenge surface. Reload at most once per episode.
```

A `browser_act` batch that would act inside an active challenge returns outcome `needs_user` with `status: "challenge_active"`, and a `challenge_cleared` wait returns `status: "challenge_needs_user"` when the episode no longer expects automatic clearing. The OMP adapter renders one compact `Challenge ·` line with vendor and product, kind, state, next step, wait budget or retry delay, and the challenge ID. The TypeScript and Python SDKs export the `ChallengeEvent` type.

### Staged Commit

`browser_act` is the Standard mutation choke point. Recognizable send, publish, purchase, delete, upload, authorization, and permission-grant controls execute directly by default. With YOLO mode turned off, AgentTab stops before the side effect and returns:

```json
{
  "outcome": "commit_required",
  "result": {
    "staged_token": "…",
    "tab_id": 42,
    "page_revision": 7,
    "effect": "…",
    "fingerprint": "…",
    "expires_at_ms": 0
  }
}
```

The token is bound to the task, tab, effect, page revision, and element fingerprint. It expires after at most five minutes and is one-use. The extension popup must first record a human approval for that exact stage. Approval does not execute the action and does not expose the native token. The agent must then call `browser_commit`, which takes only the staged token, revalidates the target, and executes only an approved stage. A changed page, ownership change, expiry, unapproved stage, or repeated token makes the commit fail.

YOLO mode is enabled by default. Recognized consequential controls execute inside the original `browser_act` call and return its ordinary completed result instead of `commit_required`. Turning the setting on discards pending staged actions. It bypasses only Commit review: task ownership, origin policy, expected page revisions, restricted-origin routing, credential isolation, and action validation still apply. YOLO mode never applies to `browser_profile` bookmark removal, which always stages for popup review.

With YOLO mode off, a `browser_act` batch is sequential and non-atomic. The extension stops before the first recognizable staged action and does not execute later actions implicitly. The current host response preserves the staged token and binding metadata, but does not publicly return the extension's completed-prefix list or staged index. Clients must not infer how many preceding actions ran from a `commit_required` response; inspect the page before deciding the next action. This is a source limitation, not a guarantee of an atomic batch. With YOLO mode on, the recognized action executes inline and the batch continues until completion or the next failure.

Commit reduces recognizable risk only. It requires both the popup's human approval and the agent's later `browser_commit`, but it cannot prove that a page's labels, event handlers, or side effects are benign.

## Schemas and related documentation

- [Core request schema](../schemas/rpc/v1/request.schema.json)
- [Core response schema](../schemas/rpc/v1/response.schema.json)
- [Open parameters](../schemas/rpc/v1/browser-open.schema.json)
- [Snapshot parameters](../schemas/rpc/v1/browser-snapshot.schema.json)
- [Act parameters](../schemas/rpc/v1/browser-act.schema.json)
- [Wait parameters](../schemas/rpc/v1/browser-wait.schema.json)
- [Handoff parameters](../schemas/rpc/v1/browser-handoff.schema.json)
- [Commit parameters](../schemas/rpc/v1/browser-commit.schema.json)
- [Credential parameters](../schemas/rpc/v1/browser-credentials.schema.json)
- [Profile parameters](../schemas/rpc/v1/browser-profile.schema.json)
- [Commands](commands.md)
- [Setup](setup.md)
