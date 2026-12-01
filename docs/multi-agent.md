# Multi-agent task model

AgentTab coordinates multiple agents through server-owned tasks, not through client-selected identities, global leases, or shared browser control.

## Connection-bound tasks

Each Core RPC connection receives a host-generated connection ID. On its first browser request, the host lazily creates a task and binds it to that connection. The connection's `conversation_id` is retained only as metadata. A caller-supplied task, owner, or conversation identifier never grants access.

A fresh adapter connection therefore gets a distinct task. Adapters that need to reconnect must retain the resume capability supplied for that task. HTTP MCP sessions must use separate Core connections so their tasks cannot be shared accidentally.

## Resume capabilities

A resume capability is a 256-bit random bearer secret. The host persists only its hash. A client must durably persist and confirm an initial capability before the host accepts another RPC. On successful resume the host returns a replacement capability under the same persist-then-confirm barrier; if delivery or confirmation fails, a durably retained capability remains recoverable. Once a replacement is confirmed, the old capability no longer resumes the task. A capability also stops resuming its task after the task is finished or closed, or after 24 hours with no connection, owned tab, or staged Commit.

When a supplied capability does not resume, the host answers `resumed: false` with a `resume_rejection` reason and closes the connection. `task_closed` means the task was finished or closed, including for inactivity; the host remembers this for a year after the close. `unknown_capability` covers anything else, such as a superseded capability or one from a lost journal. The TypeScript and Python SDKs clear their stored capability and reconnect as a new task only for `task_closed`. For any other reason they refuse to connect and keep the stored capability, so a task is never abandoned silently.

Store the capability only in adapter-owned private state. Never put it in prompts, page content, logs, task titles, or shared configuration. A connection without a capability gets a new task rather than recovering another agent's task.

## Task-owned tabs and visible groups

Only these paths can grant tab ownership:

1. AgentTab creates a tab through `browser_open` with `mode: "create"`.
2. Chrome reports a child tab whose opener is already owned.
3. The user permits `browser_open` with `mode: "adopt_active"` for the currently active tab.
4. The same client session reclaims a tab explicitly kept by `browser_finish` via `browser_open({ mode: "reattach", tab_id })`.

AgentTab gives owned tabs a visible task group. The group makes work legible to the user, but group membership alone never grants authority. Manual grouping does not adopt a tab. If Chrome cannot create or preserve the group, creation or adoption fails rather than keeping hidden ownership.

`browser_open` defaults to placing a new tab in the task's existing window. `placement: "new_window"` is intentionally narrower than a general window-control capability: it is accepted only while the task owns no tabs, it always creates an unfocused normal window, and the extension grants ownership from the persisted task record. It cannot focus, resize, move, change, or close an unrelated window. No routine agent operation focuses a tab; only the user's explicit Open tab click on an attention notice focuses that exact tab.

Moving an owned tab out of its task group, ungrouping it, closing it, or finding inconsistent ownership immediately revokes it. Revocation increments the tab generation and rejects queued work before it is dispatched. A child-popup grouping race does not give AgentTab authority to close a user tab.

Use `browser_finish` with `disposition: "keep"` or name the tab in `keep_tab_ids` to make it eligible for reattachment. A retained tab can stay in its original group after ownership ends. Automatic retention alone does not make a tab eligible.

Reattach checks the original document, window, group, and group membership. It never groups, moves, focuses, or navigates tabs. Each request grants ownership of only the named tab; reclaim kept siblings one at a time in the same task. Reattach before opening or adopting tabs in a different group. Use the returned page revision and take a fresh snapshot before interacting. Reattachment requires support from the host and extension and cannot recover tabs kept before support was available or after a Chrome or extension restart.

If you reclaim only part of a kept group, finish with an explicit keep to leave those tabs eligible. Ordinary retention can leave a reclaimed tab in place to avoid ungrouping an unclaimed Split View partner. That ordinary retention grants no reattach permission, and an unproven group member blocks later reattachment.

OMP, Pi, and MCP supply a private random reattach capability on their Core connections for the life of the adapter session. For direct TypeScript or Python SDK use, generate a 32-byte random secret encoded as lowercase hex and reuse it on each connection in that session (`reattachCapability` or `reattach_capability`, respectively). Keep it out of prompts, tool calls, and logs. A tab ID or conversation ID alone cannot grant access.

## Ordering and concurrency

Mutations for one tab are ordered. Reads wait behind the relevant tab mutation so they do not observe an in-progress change. Browser-global operations use a separate global barrier.

The current extension scheduler also maintains an ordered tail per task. It therefore does **not** promise parallel mutation execution for separate tabs in the same task, even though separate connections and host request handling can be concurrent. Different tasks can make progress independently unless a global barrier applies. Do not build an adapter that depends on cross-tab write parallelism.

Every existing-page mutation includes `expected_page_revision`. The host and extension reject actions when ownership, document revision, or ref epoch no longer matches. A page snapshot does not grant an indefinite right to act on a later page.

## Pause and recovery

Pause is a barrier, not an optimistic UI toggle. It stops new admissions, lets already-dispatched work settle, rejects waiting work as not started, and persists the paused state. On restart, the extension restores paused state before reconciliation. Resume reconciles ownership before reopening admission.

A host that has not completed its native handshake and reconciliation remains unavailable for browser work. The connection status can report its lifecycle, but callers must retry only after it becomes ready or the user resumes it.

## Attention notices

`browser_handoff` records one advisory notice per task tab and returns immediately. Notices are display metadata: they never pause the scheduler, gate another task's reads, actions, waits, updates, or finalization, and expiry only retires the reminder. A new request for the same task tab replaces the previous open notice with a new `notice_id`, so a delayed resolution cannot clear a newer notice. Task finish clears that task's notices.

The agent asks the user in its own chat, the user completes the step and reports back, and the agent verifies the page before resolving or dismissing. Multiple tasks can hold open notices at the same time and continue working.

## Consequential work across agents

With default YOLO mode, recognizable consequential Standard actions execute inline after validation. Turning YOLO mode off stages each action as a Commit bound to one task and tab. The token expires after five minutes, revalidates the page revision and target fingerprint, and executes once. In review mode a batch stops at its first staged action; another agent cannot use that stage to run later batch items.

There are no agent-facing global lease tools. Coordinating intent is still the responsibility of the agents and the user. Use distinct tasks for independent work and observe task counts in the extension. Turn YOLO mode off when human review of staged effects is desired.
