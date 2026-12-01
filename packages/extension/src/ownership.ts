import { BoundedChain } from "./bounded";
import { KeptTabs, type KeptTabProof, type KeptTabWatch } from "./kept-tabs";
import { isReattachScope, reattachUnavailable } from "./protocol";
import { MutationScheduler } from "./scheduler";
import { mutateState, readState, type TaskColor, type TaskRecord } from "./storage";
import { automationRouteFields } from "./routes";
import { RevisionTracker } from "./revisions";
import { removeTabs } from "./tab-removal";
import { isIntegerInRange } from "./type-guards";

const GROUP_COLORS: readonly TaskColor[] = ["purple", "cyan", "green", "yellow", "orange", "red", "pink", "blue"];
const NO_GROUP = -1;
/**
 * Longest one ownership transition holds the ownership chain. Transitions are a few Chrome tab
 * and storage calls, plus at most `TAB_REMOVAL_WAIT_MS` when cleanup closes tabs. The cap stays
 * well under the host's 30-second command deadline, so a command queued behind a stuck
 * transition can still answer in time.
 */
export const OWNERSHIP_OPERATION_HOLD_MS = 10_000;

/** Returns the tabs Chrome closed within the removal wait. */
async function removeTaskTabs(tabIds: readonly number[]): Promise<number[]> {
  const removals = await removeTabs(tabIds);
  return removals.filter((removal) => removal.state === "closed").map((removal) => removal.tabId);
}

type EventSink = (event: string, payload: Record<string, unknown>) => void;

interface TabLike {
  id?: number;
  windowId?: number;
  groupId?: number;
  index?: number;
  openerTabId?: number;
  active?: boolean;
  url?: string;
  pendingUrl?: string;
  status?: string;
  lastAccessed?: number;
  splitViewId?: number;
}

interface KeptTabObservation {
  tab: chrome.tabs.Tab;
  documentId: string;
}

async function readKeptTab(tabId: number, groupId: number): Promise<KeptTabObservation | undefined> {
  try {
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
    if (!frame || frame.documentLifecycle !== "active" || frame.errorOccurred || !frame.documentId) return;
    const tab = await chrome.tabs.get(tabId);
    if (tab.groupId !== groupId || tab.status !== "complete" || tab.pendingUrl) return;
    return { tab, documentId: frame.documentId };
  } catch {
    // A closed tab or unavailable document is never evidence of a kept tab.
    return undefined;
  }
}

interface ReattachClaim {
  proof: KeptTabProof;
  watch: KeptTabWatch;
}

function matchesKeptTab(
  observed: KeptTabObservation | undefined, claim: ReattachClaim,
): observed is KeptTabObservation {
  return claim.watch.valid && observed !== undefined &&
    observed.tab.windowId === claim.proof.windowId && observed.documentId === claim.proof.documentId;
}

function taskColor(taskId: string): TaskColor {
  let hash = 2166136261;
  for (const character of taskId) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return GROUP_COLORS[(hash >>> 0) % GROUP_COLORS.length];
}

function groupTitle(task: TaskRecord, developerMode: boolean): string {
  const symbol = task.state === "completed" ? "✓" : "✦";
  const mode = developerMode ? "DEV " : "";
  return `${symbol} ${mode}${task.name}`.slice(0, 40);
}

export class OwnershipLedger {
  private readonly transitions = new BoundedChain("ownership", OWNERSHIP_OPERATION_HOLD_MS);
  private readonly keptTabs = new KeptTabs();
  private inventoryTail: Promise<void> = Promise.resolve();
  /**
   * Tasks finished or closed in this service worker. An ownership operation that overran its
   * hold can still resume after cleanup ran past it; it must not recreate the task's record.
   */
  private readonly endedTaskIds = new Set<string>();

  constructor(
    private readonly scheduler: MutationScheduler,
    private readonly revisions: RevisionTracker,
    private readonly emit: EventSink,
  ) { }

  reconcile(): Promise<number[]> {
    return this.serialize(() => this.reconcileNow());
  }

  assertOwned(taskId: string, tabId: number): Promise<TaskRecord> {
    return this.serialize(() => this.assertOwnedNow(taskId, tabId));
  }

  assertOwnedTab(tabId: number): Promise<TaskRecord> {
    return this.serialize(async () => {
      const state = await readState();
      const task = Object.values(state.tasks).find((candidate) => candidate.tabIds.includes(tabId));
      if (!task) {
        throw Object.assign(new Error("Tab is not owned by AgentTab"), {
          code: "ownership_denied",
        });
      }
      return this.assertOwnedNow(task.taskId, tabId);
    });
  }

  open(taskId: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.serialize(() => this.openNow(taskId, params));
  }

  adoptActive(taskId: string): Promise<Record<string, unknown>> {
    return this.serialize(() => this.adoptActiveNow(taskId));
  }

  adoptOwnedChild(tab: TabLike, sourceTabId?: number): Promise<void> {
    return this.serialize(() => this.adoptOwnedChildNow(tab, sourceTabId));
  }

  /** Opens a page-requested new window as a background tab owned by the source tab's task. */
  openRequestedChild(parentTabId: number, url: string): Promise<number> {
    return this.serialize(() => this.openRequestedChildNow(parentTabId, url));
  }

  revokeIfMoved(tabId: number): Promise<boolean> {
    return this.serialize(() => this.revokeIfMovedNow(tabId));
  }

  revoke(
    tabId: number,
    event: "ownership_revoked" | "group_membership_changed" | "tab_removed",
  ): Promise<boolean> {
    return this.serialize(() => this.revokeNow(tabId, event));
  }

  closeTask(taskId: string): Promise<number[]> {
    return this.serialize(() => this.closeTaskNow(taskId));
  }

  finishTask(
    taskId: string,
    disposition: "auto" | "close" | "keep",
    keepTabIds: readonly number[] = [],
    reattachScope?: string,
  ): Promise<Record<string, unknown>> {
    const generation = this.keptTabs.generation;
    return this.serialize(() => this.finishTaskNow(taskId, disposition, keepTabIds, reattachScope, generation));
  }

  invalidateKeptTab(tabId: number, groupId?: number): void {
    void this.keptTabs.invalidate(tabId, groupId).catch(() => {
      console.warn("AgentTab could not remove a kept-tab proof");
    });
  }

  clearKeptTabs(): Promise<void> {
    return this.keptTabs.clear().catch(() => {
      console.warn("AgentTab could not clear kept-tab proofs");
    });
  }

  async setTaskState(
    taskId: string,
    taskState: "working" | "completed",
  ): Promise<void> {
    const updated = await mutateState((state) => {
      const task = state.tasks[taskId];
      if (!task) return null;
      task.state = taskState;
      task.updatedAt = Date.now();
      return {
        groupId: task.groupId,
        title: groupTitle(task, state.developerMode),
        color: task.color,
      };
    });
    if (updated?.groupId !== null && updated?.groupId !== undefined) {
      await chrome.tabGroups.update(updated.groupId, {
        title: updated.title,
        color: updated.color,
        collapsed: false,
      }).catch(() => undefined);
    }
  }

  async setDeveloperMode(enabled: boolean): Promise<void> {
    const tasks = await mutateState((state) => {
      state.developerMode = enabled;
      return Object.values(state.tasks).map((task) => ({
        groupId: task.groupId,
        title: groupTitle(task, enabled),
        color: task.color,
      }));
    });
    await Promise.all(
      tasks
        .filter((task): task is typeof task & { groupId: number } => task.groupId !== null)
        .map((task) =>
          chrome.tabGroups.update(task.groupId, {
            title: task.title,
            color: task.color,
            collapsed: false,
          }).catch(() => undefined),
        ),
    );
  }

  async inventory(): Promise<Array<Record<string, unknown>>> {
    const state = await readState();
    const tabs = (await chrome.tabs.query({})) as TabLike[];
    const byId = new Map(
      tabs.filter((tab) => Number.isInteger(tab.id)).map((tab) => [tab.id as number, tab]),
    );
    const inventory: Array<Record<string, unknown>> = [];
    for (const task of Object.values(state.tasks)) {
      if (task.groupId === null) continue;
      for (const tabId of task.tabIds) {
        const tab = byId.get(tabId);
        if (!tab || tab.groupId !== task.groupId || !Number.isInteger(tab.windowId)) continue;
        const url = tab.pendingUrl || tab.url;
        if (!url) continue;
        inventory.push({
          tab_id: tabId,
          window_id: tab.windowId,
          group_id: task.groupId,
          url,
          page_revision: await this.revisions.ensure(tabId),
          task_id: task.taskId,
        });
      }
    }
    return inventory;
  }

  async publishInventory(): Promise<void> {
    await this.emitInventory();
  }

  async taskIdForTab(tabId: number): Promise<string | null> {
    const state = await readState();
    const task = Object.values(state.tasks).find((candidate) => candidate.tabIds.includes(tabId));
    return task?.groupId === null ? null : task?.taskId ?? null;
  }

  async hasOwnedGroup(groupId: number): Promise<boolean> {
    const state = await readState();
    return Object.values(state.tasks).some((task) => task.groupId === groupId);
  }

  private async reconcileNow(): Promise<number[]> {
    const tabs = (await chrome.tabs.query({})) as TabLike[];
    const byId = new Map(
      tabs.filter((tab) => Number.isInteger(tab.id)).map((tab) => [tab.id as number, tab]),
    );
    const changedTasks: Array<{ taskId: string; count: number; revokedTabIds: number[] }> = [];
    const ownedTabIds = await mutateState((state) => {
      for (const task of Object.values(state.tasks)) {
        const revokedTabIds = task.tabIds.filter((tabId) => {
          const tab = byId.get(tabId);
          return !tab || task.groupId === null || tab.groupId !== task.groupId;
        });
        if (revokedTabIds.length === 0) continue;
        for (const tabId of revokedTabIds) this.scheduler.revokeTab(tabId);
        task.tabIds = task.tabIds.filter((tabId) => !revokedTabIds.includes(tabId));
        task.createdTabIds = task.createdTabIds.filter((tabId) => !revokedTabIds.includes(tabId));
        if (task.tabIds.length === 0) task.groupId = null;
        task.updatedAt = Date.now();
        changedTasks.push({ taskId: task.taskId, count: task.tabIds.length, revokedTabIds });
      }
      return new Set(Object.values(state.tasks).flatMap((task) => task.tabIds));
    });
    await this.keptTabs.prune((tabId, proof) => {
      const tab = byId.get(tabId);
      return tab !== undefined && tab.windowId === proof.windowId && tab.groupId === NO_GROUP &&
        tab.status === "complete" && !tab.pendingUrl && !ownedTabIds.has(tabId);
    }).catch(() => {
      console.warn("AgentTab could not prune kept-tab proofs");
    });
    for (const changed of changedTasks) {
      for (const tabId of changed.revokedTabIds) await this.revisions.remove(tabId);
      this.emit("ownership_revoked", { task_id: changed.taskId, tab_count: changed.count });
    }
    await this.emitInventory();
    return changedTasks.flatMap((changed) => changed.revokedTabIds);
  }

  private async assertOwnedNow(taskId: string, tabId: number): Promise<TaskRecord> {
    const state = await readState();
    const task = state.tasks[taskId];
    const ownerCount = Object.values(state.tasks).filter((candidate) => candidate.tabIds.includes(tabId)).length;
    if (!task || !task.tabIds.includes(tabId) || task.groupId === null || ownerCount !== 1) {
      throw Object.assign(new Error("Tab is not owned by this AgentTab task"), {
        code: "ownership_denied",
      });
    }
    const tab = (await chrome.tabs.get(tabId).catch(() => null)) as TabLike | null;
    if (!tab || tab.groupId !== task.groupId) {
      await this.revokeNow(tabId, "ownership_revoked");
      throw Object.assign(new Error("Tab left its AgentTab task group"), {
        code: "ownership_revoked",
      });
    }
    const current = await readState();
    const currentTask = current.tasks[taskId];
    if (
      !currentTask ||
      currentTask.groupId !== task.groupId ||
      !currentTask.tabIds.includes(tabId) ||
      Object.values(current.tasks).filter((candidate) => candidate.tabIds.includes(tabId)).length !== 1
    ) {
      throw Object.assign(new Error("Tab ownership changed while it was being checked"), {
        code: "ownership_revoked",
      });
    }
    return currentTask;
  }

  private async openNow(taskId: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (params.mode === "adopt_active") return this.adoptActiveNow(taskId);
    if (params.mode === "reattach") return this.reattachNow(taskId, params);
    if (params.mode !== "create") {
      throw Object.assign(new Error("browser_open mode must be create, adopt_active, or reattach"), {
        code: "invalid_request",
      });
    }
    const placement = params.placement ?? "task";
    if (placement !== "task" && placement !== "new_window") {
      throw Object.assign(new Error("browser_open placement must be task or new_window"), {
        code: "invalid_request",
      });
    }
    if (placement === "new_window" && params.background === false) {
      throw Object.assign(new Error("A new task window must open in the background"), {
        code: "invalid_request",
        recovery: "Use browser_handoff when the human needs to focus the task tab.",
      });
    }
    const url = typeof params.url === "string" ? params.url : "about:blank";
    const active = params.background === false;
    const existingTask = (await readState()).tasks[taskId];
    let tab: TabLike;
    if (placement === "new_window") {
      if (existingTask && existingTask.tabIds.length > 0) {
        throw Object.assign(new Error("A task window can be created only before the task owns tabs"), {
          code: "task_window_conflict",
          recovery: "Use placement task for this task, or create a new task for a separate window.",
        });
      }
      tab = await this.createTabInDedicatedWindow(url);
    } else {
      let taskWindowId: number | undefined;
      if (existingTask && existingTask.groupId !== null) {
        for (const tabId of existingTask.tabIds) {
          const candidate = (await chrome.tabs.get(tabId).catch(() => null)) as TabLike | null;
          if (candidate?.groupId === existingTask.groupId && Number.isInteger(candidate.windowId)) {
            taskWindowId = candidate.windowId;
            break;
          }
        }
      }
      tab = await this.createTabInUsableWindow(url, active, taskWindowId);
    }
    const createdTabId = tab.id;
    if (createdTabId === undefined) throw new Error("Chrome did not return a created tab ID");
    try {
      await this.grant(taskId, createdTabId, `Task ${taskId.slice(0, 8)}`, true);
    } catch (error) {
      await chrome.tabs.remove(createdTabId).catch(() => undefined);
      throw error;
    }
    return this.describeTab(createdTabId);
  }

  private async reattachNow(taskId: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { tab_id: tabId, reattach_scope: scope } = params;
    if (!isIntegerInRange(tabId, 1, 2_147_483_647) || !isReattachScope(scope)) throw reattachUnavailable();
    const watch = this.keptTabs.watch(tabId);
    if (!watch) throw reattachUnavailable();
    try {
      // Do not inspect Chrome's tab or task state before proving the scope.
      const proof = await this.keptTabs.find(tabId, scope);
      if (!proof || !watch.valid || !this.scheduler.isAccepting()) throw reattachUnavailable();
      const opened = await this.grant(taskId, tabId, `Adopted ${taskId.slice(0, 8)}`, false, { proof, watch });
      if (opened === undefined) throw reattachUnavailable();
      return opened;
    } catch {
      throw reattachUnavailable();
    } finally {
      this.keptTabs.unwatch(tabId);
    }
  }

  private async adoptActiveNow(taskId: string): Promise<Record<string, unknown>> {
    const [tab] = (await chrome.tabs.query({ active: true, currentWindow: true })) as TabLike[];
    if (!tab || !Number.isInteger(tab.id)) {
      throw Object.assign(new Error("Chrome has no active tab to adopt"), {
        code: "no_active_tab",
      });
    }
    const tabId = tab.id as number;
    await this.grant(taskId, tabId, `Adopted ${taskId.slice(0, 8)}`, false);
    if (chrome.action?.setBadgeText) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: "#6d5dfc" }).catch(() => undefined);
      await chrome.action.setBadgeText({ tabId, text: "✦" }).catch(() => undefined);
      setTimeout(() => void chrome.action.setBadgeText({ tabId, text: "" }).catch(() => undefined), 2000);
    }
    return this.describeTab(tabId);
  }

  private async adoptOwnedChildNow(tab: TabLike, sourceTabId?: number): Promise<void> {
    const childTabId = tab.id;
    const openerTabId = sourceTabId ?? tab.openerTabId;
    if (
      typeof childTabId !== "number" ||
      !Number.isInteger(childTabId) ||
      typeof openerTabId !== "number" ||
      !Number.isInteger(openerTabId)
    ) {
      return;
    }

    const state = await readState();
    const parentTask = Object.values(state.tasks).find((task) => task.tabIds.includes(openerTabId));
    if (!parentTask) return;

    let ownedParent: TaskRecord;
    try {
      ownedParent = await this.assertOwnedNow(parentTask.taskId, openerTabId);
    } catch {
      return;
    }

    try {
      const parent = (await chrome.tabs.get(openerTabId).catch(() => null)) as TabLike | null;
      const child = (await chrome.tabs.get(childTabId).catch(() => null)) as TabLike | null;
      if (!parent || !child) return;
      if (
        sourceTabId === undefined &&
        child.groupId !== undefined &&
        child.groupId !== NO_GROUP &&
        child.groupId !== ownedParent.groupId
      ) {
        return;
      }
      if (
        Number.isInteger(parent.windowId) &&
        Number.isInteger(child.windowId) &&
        parent.windowId !== child.windowId
      ) {
        const [activeDestination] = (await chrome.tabs.query({
          active: true,
          windowId: parent.windowId,
        })) as TabLike[];
        await chrome.tabs.move(childTabId, {
          windowId: parent.windowId as number,
          index: -1,
        });
        if (Number.isInteger(activeDestination?.id)) {
          await chrome.tabs.update(activeDestination.id as number, { active: true }).catch(() => undefined);
        }
      }
      await this.grant(ownedParent.taskId, childTabId, ownedParent.name, true);
    } catch {
      // A popup or Chrome grouping race is not authority to close a user tab.
    }
  }

  private async openRequestedChildNow(parentTabId: number, url: string): Promise<number> {
    const state = await readState();
    const parentTask = Object.values(state.tasks).find((task) => task.tabIds.includes(parentTabId));
    if (!parentTask) {
      throw Object.assign(new Error("The requesting tab is no longer owned by an AgentTab task"), {
        code: "ownership_denied",
      });
    }
    const ownedParent = await this.assertOwnedNow(parentTask.taskId, parentTabId);
    const parent = (await chrome.tabs.get(parentTabId)) as TabLike;
    const tab = (await chrome.tabs.create({
      url,
      active: false,
      openerTabId: parentTabId,
      ...(Number.isInteger(parent.windowId) ? { windowId: parent.windowId } : {}),
      ...(Number.isInteger(parent.index) ? { index: (parent.index as number) + 1 } : {}),
    })) as TabLike;
    if (!Number.isInteger(tab.id)) throw new Error("Chrome did not return a created tab ID");
    try {
      await this.grant(ownedParent.taskId, tab.id as number, ownedParent.name, true);
    } catch (error) {
      await chrome.tabs.remove(tab.id as number).catch(() => undefined);
      throw error;
    }
    return tab.id as number;
  }

  private async revokeIfMovedNow(tabId: number): Promise<boolean> {
    const state = await readState();
    const task = Object.values(state.tasks).find((candidate) => candidate.tabIds.includes(tabId));
    if (!task) return false;
    const tab = (await chrome.tabs.get(tabId).catch(() => null)) as TabLike | null;
    if (!tab || task.groupId === null || tab.groupId !== task.groupId) {
      return this.revokeNow(tabId, "group_membership_changed");
    }
    return false;
  }

  private async revokeNow(
    tabId: number,
    event: "ownership_revoked" | "group_membership_changed" | "tab_removed",
  ): Promise<boolean> {
    this.scheduler.revokeTab(tabId);
    const changed = await mutateState((state) => {
      for (const task of Object.values(state.tasks)) {
        if (!task.tabIds.includes(tabId)) continue;
        task.tabIds = task.tabIds.filter((ownedTabId) => ownedTabId !== tabId);
        task.createdTabIds = task.createdTabIds.filter((createdTabId) => createdTabId !== tabId);
        if (task.tabIds.length === 0) task.groupId = null;
        task.updatedAt = Date.now();
        return { taskId: task.taskId, count: task.tabIds.length };
      }
      return null;
    });
    if (!changed) return false;
    await this.revisions.remove(tabId);
    this.emit(event, {
      task_id: changed.taskId,
      tab_count: changed.count,
    });
    await this.emitInventory();
    return true;
  }

  private async finishTaskNow(
    taskId: string,
    disposition: "auto" | "close" | "keep",
    keepTabIds: readonly number[],
    reattachScope: string | undefined,
    generation: number,
  ): Promise<Record<string, unknown>> {
    const state = await readState();
    const task = state.tasks[taskId];
    const reviewActive = Object.values(state.stagedCommits).some((staged) => staged.task_id === taskId);
    if (reviewActive) {
      // A task that only staged a profile change owns no tabs yet; it still defers like
      // a tab task so the host keeps the task open for the pending review.
      return {
        task_id: taskId,
        finished: false,
        closed_tab_ids: [],
        retained_tab_ids: task ? [...task.tabIds] : [],
        deferred: "commit_review_active",
      };
    }
    if (!task) {
      this.endedTaskIds.add(taskId);
      return { task_id: taskId, finished: true, closed_tab_ids: [], retained_tab_ids: [] };
    }
    if (disposition === "auto" && state.cleanupPolicy === "ask") {
      await this.setTaskState(taskId, "completed");
      return {
        task_id: taskId,
        finished: false,
        closed_tab_ids: [],
        retained_tab_ids: [...task.tabIds],
        deferred: "user_confirmation",
      };
    }
    const invalidKeepTabId = keepTabIds.find((tabId) => !task.tabIds.includes(tabId));
    if (invalidKeepTabId !== undefined) {
      throw Object.assign(new Error(`Tab ${invalidKeepTabId} is not owned by task ${taskId}`), {
        code: "ownership_denied",
      });
    }
    const retainAll = disposition === "keep" || (
      disposition === "auto" && state.cleanupPolicy === "keep"
    );
    const requestedRetainedTabIds = new Set(
      retainAll
        ? task.tabIds
        : task.tabIds.filter((tabId) => (
          keepTabIds.includes(tabId) ||
          (disposition === "auto" && !task.createdTabIds.includes(tabId))
        )),
    );
    const retainedTabIds = new Set<number>();
    const closedCandidates: number[] = [];
    for (const tabId of task.tabIds) {
      const tab = (await chrome.tabs.get(tabId).catch(() => null)) as TabLike | null;
      if (!tab) continue;
      if (
        requestedRetainedTabIds.has(tabId) ||
        task.groupId === null ||
        tab.groupId !== task.groupId
      ) {
        retainedTabIds.add(tabId);
      } else {
        closedCandidates.push(tabId);
      }
    }
    // Capture the document while the task still owns the tab. Releasing without proof is
    // intentional when the popup, a legacy client, or an interrupted cleanup makes the request.
    const candidates = new Map<number, ReattachClaim>();
    try {
      if (
        isReattachScope(reattachScope) && task.groupId !== null && !state.paused &&
        generation === this.keptTabs.generation && this.scheduler.isAccepting()
      ) {
        for (const tabId of retainedTabIds) {
          if (!requestedRetainedTabIds.has(tabId) || generation !== this.keptTabs.generation) continue;
          const watch = this.keptTabs.watch(tabId);
          if (!watch) continue;
          const observed = await readKeptTab(tabId, task.groupId);
          if (observed && isIntegerInRange(observed.tab.windowId, 0, 2_147_483_647)) {
            candidates.set(tabId, {
              proof: { scope: reattachScope, documentId: observed.documentId, windowId: observed.tab.windowId },
              watch,
            });
          } else {
            this.keptTabs.unwatch(tabId);
          }
        }
      }
      for (const tabId of task.tabIds) this.scheduler.revokeTab(tabId);
      await mutateState((next) => {
        const current = next.tasks[taskId];
        for (const [tabId, candidate] of candidates) {
          if (
            next.paused || current?.groupId !== task.groupId || !current?.tabIds.includes(tabId) ||
            Object.values(next.tasks).some((owner) => owner.taskId !== taskId && owner.tabIds.includes(tabId))
          ) candidate.watch.valid = false;
        }
        delete next.tasks[taskId];
        this.endedTaskIds.add(taskId);
        for (const [token, staged] of Object.entries(next.stagedCommits)) {
          if (staged.task_id === taskId) delete next.stagedCommits[token];
        }
      });
      for (const tabId of task.tabIds) await this.revisions.remove(tabId);
      for (const tabId of retainedTabIds) {
        const tab = (await chrome.tabs.get(tabId).catch(() => null)) as TabLike | null;
        if (tab && task.groupId !== null && tab.groupId === task.groupId) {
          const ungrouped = await chrome.tabs.ungroup([tabId]).then(() => true, () => false);
          const candidate = candidates.get(tabId);
          if (ungrouped && candidate?.watch.valid && tab.windowId === candidate.proof.windowId) {
            const observed = await readKeptTab(tabId, NO_GROUP);
            if (matchesKeptTab(observed, candidate) && this.scheduler.isAccepting()) {
              await this.keptTabs.remember(tabId, candidate.proof, candidate.watch).catch(() => {
                console.warn("AgentTab could not save a kept-tab proof");
              });
            }
          }
        }
        if (chrome.action?.setBadgeText) {
          await chrome.action.setBadgeText({ tabId, text: "" }).catch(() => undefined);
        }
      }
    } finally {
      for (const tabId of candidates.keys()) this.keptTabs.unwatch(tabId);
    }
    const removableTabIds: number[] = [];
    for (const tabId of closedCandidates) {
      const tab = (await chrome.tabs.get(tabId).catch(() => null)) as TabLike | null;
      if (!tab) continue;
      if (task.groupId === null || tab.groupId !== task.groupId) {
        retainedTabIds.add(tabId);
        if (chrome.action?.setBadgeText) {
          await chrome.action.setBadgeText({ tabId, text: "" }).catch(() => undefined);
        }
        continue;
      }
      removableTabIds.push(tabId);
    }
    // Ownership is already durably removed. A tab that failed to close or is still waiting on a
    // leave-page prompt is reported as neither closed nor retained.
    const closedTabIds = await removeTaskTabs(removableTabIds);
    this.emit("tab_removed", { task_id: taskId, tab_count: 0 });
    await this.emitInventory();
    return {
      task_id: taskId,
      finished: true,
      closed_tab_ids: closedTabIds,
      retained_tab_ids: task.tabIds.filter((tabId) => retainedTabIds.has(tabId)),
    };
  }

  private async closeTaskNow(taskId: string): Promise<number[]> {
    const existing = (await readState()).tasks[taskId];
    if (!existing) {
      // Profile stages bind to the task, not a tab, so a task without tabs can still own one.
      await mutateState((state) => {
        this.endedTaskIds.add(taskId);
        for (const [token, staged] of Object.entries(state.stagedCommits)) {
          if (staged.task_id === taskId) delete state.stagedCommits[token];
        }
      });
      return [];
    }
    for (const tabId of existing.tabIds) this.scheduler.revokeTab(tabId);
    const tabIds = await mutateState((state) => {
      this.endedTaskIds.add(taskId);
      const task = state.tasks[taskId];
      if (!task) return [];
      const ownedTabIds = [...task.tabIds];
      delete state.tasks[taskId];
      for (const [token, staged] of Object.entries(state.stagedCommits)) {
        if (staged.task_id === taskId) delete state.stagedCommits[token];
      }
      return ownedTabIds;
    });
    for (const tabId of tabIds) await this.revisions.remove(tabId);
    const removableTabIds: number[] = [];
    for (const tabId of tabIds) {
      const tab = (await chrome.tabs.get(tabId).catch(() => null)) as TabLike | null;
      if (!tab || existing.groupId === null || tab.groupId !== existing.groupId) continue;
      removableTabIds.push(tabId);
    }
    // Ownership is already durably removed, so a tab that failed to close or is still waiting on
    // a leave-page prompt is simply not reported as closed.
    const closedTabIds = await removeTaskTabs(removableTabIds);
    this.emit("tab_removed", { task_id: taskId, tab_count: 0 });
    await this.emitInventory();
    return closedTabIds;
  }

  private async grant(
    taskId: string, tabId: number, name: string, created: boolean, claim?: ReattachClaim,
  ): Promise<Record<string, unknown> | undefined> {
    const before = claim ? undefined : (await chrome.tabs.get(tabId)) as TabLike;
    const state = await readState();
    const currentOwner = Object.values(state.tasks).find((task) => task.tabIds.includes(tabId));
    if (claim && (currentOwner || this.endedTaskIds.has(taskId) || state.paused)) throw reattachUnavailable();
    if (currentOwner && currentOwner.taskId !== taskId) {
      throw Object.assign(new Error("Tab is already owned by another AgentTab task"), {
        code: "ownership_denied",
      });
    }
    if (currentOwner && before && currentOwner.groupId === before.groupId && before.groupId !== NO_GROUP) {
      if (created && !currentOwner.createdTabIds.includes(tabId)) {
        await mutateState((next) => {
          const task = next.tasks[taskId];
          if (task && !task.createdTabIds.includes(tabId)) task.createdTabIds.push(tabId);
        });
      }
      await this.keptTabs.invalidate(tabId);
      await this.revisions.ensure(tabId);
      return;
    }
    if (currentOwner) await this.revokeNow(tabId, "ownership_revoked");

    const refreshed = currentOwner ? await readState() : state;
    const refreshedTask = refreshed.tasks[taskId];
    const existingGroupId = refreshedTask?.groupId ?? undefined;
    if (claim) {
      if (existingGroupId !== undefined) {
        const group = await chrome.tabGroups.get(existingGroupId);
        if (group.windowId !== claim.proof.windowId) throw reattachUnavailable();
      }
      if (!matchesKeptTab(await readKeptTab(tabId, NO_GROUP), claim)) {
        await this.keptTabs.forget(tabId);
        throw reattachUnavailable();
      }
      if (!this.scheduler.isAccepting()) throw reattachUnavailable();
      claim.watch.grouping = true;
    }
    let groupId: number | undefined;
    let opened: Record<string, unknown> | undefined;
    try {
      groupId = await chrome.tabs.group({
        tabIds: [tabId],
        ...(existingGroupId !== undefined
          ? { groupId: existingGroupId }
          : claim ? { createProperties: { windowId: claim.proof.windowId } } : {}),
      });
      const grantedGroupId = groupId;
      if (claim && existingGroupId !== undefined && grantedGroupId !== existingGroupId) throw reattachUnavailable();
      const previewTask: TaskRecord = refreshedTask ?? {
        taskId,
        name,
        groupId,
        tabIds: [],
        createdTabIds: [],
        color: taskColor(taskId),
        state: "working",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      // Joining an existing group on reattach must not restyle or expand unrelated tabs.
      if (!claim || existingGroupId === undefined) {
        await chrome.tabGroups.update(grantedGroupId, {
          title: groupTitle(previewTask, refreshed.developerMode),
          color: previewTask.color,
          collapsed: false,
        });
      }
      const observed = claim ? await readKeptTab(tabId, grantedGroupId) : undefined;
      if (claim) {
        if (!matchesKeptTab(observed, claim)) {
          await this.keptTabs.forget(tabId);
          throw reattachUnavailable();
        }
      } else {
        const grouped = await chrome.tabs.get(tabId);
        if (grouped.groupId !== grantedGroupId) throw new Error("Chrome did not preserve the requested tab group");
      }
      const pageRevision = await this.revisions.ensure(tabId);
      // Persist consumption before persisting ownership, including when an ordinary grant wins.
      if (claim) await this.keptTabs.forget(tabId);
      else await this.keptTabs.invalidate(tabId);
      const tabCount = await mutateState((next) => {
        if (claim && (
          !claim.watch.valid || (claim.watch.observedGroup !== undefined && claim.watch.observedGroup !== grantedGroupId) ||
          !this.scheduler.isAccepting() || next.paused || next.tasks[taskId]?.groupId !== refreshedTask?.groupId
        )) throw reattachUnavailable();
        const conflictingTask = Object.values(next.tasks).find(
          (task) => (claim !== undefined || task.taskId !== taskId) && task.tabIds.includes(tabId),
        );
        if (conflictingTask) {
          throw Object.assign(new Error("Tab ownership changed while grouping"), {
            code: "ownership_denied",
          });
        }
        if (!next.tasks[taskId] && this.endedTaskIds.has(taskId)) {
          throw Object.assign(new Error("The AgentTab task already finished"), {
            code: "ownership_denied",
          });
        }
        const task = next.tasks[taskId] ?? previewTask;
        task.groupId = grantedGroupId;
        if (!task.tabIds.includes(tabId)) task.tabIds.push(tabId);
        if (created && !task.createdTabIds.includes(tabId)) task.createdTabIds.push(tabId);
        task.updatedAt = Date.now();
        next.tasks[taskId] = task;
        return task.tabIds.length;
      });
      if (claim && (
        !claim.watch.valid || (claim.watch.observedGroup !== undefined && claim.watch.observedGroup !== grantedGroupId) ||
        !this.scheduler.isAccepting()
      )) {
        // An invalidation during the storage write is still part of this grant, not usable ownership.
        await this.revokeNow(tabId, "ownership_revoked");
        throw reattachUnavailable();
      }
      if (observed) opened = this.describe(tabId, observed.tab, pageRevision, tabCount);
    } catch (error) {
      if (claim) {
        // Roll back only the group we assigned, never a group the human has since chosen.
        if (groupId !== undefined && (await chrome.tabs.get(tabId).catch(() => null))?.groupId === groupId) {
          await chrome.tabs.ungroup([tabId]).catch(() => undefined);
        }
        throw reattachUnavailable();
      }
      if (before?.groupId !== undefined && before.groupId >= 0) {
        await chrome.tabs.group({ tabIds: [tabId], groupId: before.groupId }).catch(() => undefined);
      } else {
        await chrome.tabs.ungroup([tabId]).catch(() => undefined);
      }
      if (error instanceof Error && "code" in error) throw error;
      throw Object.assign(new Error(`Could not visibly group AgentTab tab: ${String(error)}`), {
        code: "grouping_failed",
      });
    }
    this.emit("group_membership_changed", {
      task_id: taskId,
      tab_count: opened?.tab_count ?? (await readState()).tasks[taskId]?.tabIds.length ?? 0,
    });
    const publication = this.emitInventory();
    // Ownership is already committed; a failed inventory refresh is not a denial.
    if (claim) await publication.catch(() => undefined);
    else await publication;
    return opened;
  }

  private async createTabInDedicatedWindow(url: string): Promise<TabLike> {
    let windowId: number | undefined;
    let tabId: number | undefined;
    try {
      const createdWindow = await chrome.windows.create({
        url,
        focused: false,
        type: "normal",
        state: "normal",
      });
      if (!createdWindow) throw new Error("Chrome did not return a created window");
      windowId = createdWindow.id;
      const tab = createdWindow.tabs?.[0] as TabLike | undefined;
      tabId = tab?.id;
      if (!Number.isInteger(windowId) || !Number.isInteger(tabId)) {
        throw new Error("Chrome did not return a window and tab ID");
      }
      await chrome.windows.update(windowId as number, {
        focused: false,
        state: "normal",
      });
      return tab as TabLike;
    } catch (error) {
      if (tabId !== undefined) {
        await chrome.tabs.remove(tabId).catch(() => undefined);
      } else if (windowId !== undefined) {
        await chrome.windows.remove(windowId).catch(() => undefined);
      }
      throw Object.assign(new Error(`Could not create a background task window: ${String(error)}`), {
        code: "window_creation_failed",
        recovery: "Retry with placement task, or create a new task window after Chrome can open a normal window.",
      });
    }
  }

  private async createTabInUsableWindow(
    url: string,
    active: boolean,
    preferredWindowId?: number,
  ): Promise<TabLike> {
    if (preferredWindowId !== undefined) {
      return chrome.tabs.create({ windowId: preferredWindowId, url, active });
    }
    const windows = (await chrome.windows.getAll({ populate: true, windowTypes: ["normal"] })) as Array<{
      id?: number;
      tabs?: TabLike[];
    }>;
    const noSplit = chrome.tabs.SPLIT_VIEW_ID_NONE ?? NO_GROUP;
    const usable = windows
      .map((window) => ({
        window,
        activeTab: window.tabs?.find((tab) => tab.active),
      }))
      .filter(({ window, activeTab }) =>
        Number.isInteger(window.id) && (!activeTab || activeTab.splitViewId === undefined || activeTab.splitViewId === noSplit),
      )
      .sort((left, right) => (right.activeTab?.lastAccessed ?? 0) - (left.activeTab?.lastAccessed ?? 0))[0];
    if (usable?.window.id !== undefined) {
      return chrome.tabs.create({ windowId: usable.window.id, url, active });
    }
    const createdWindow = await chrome.windows.create({ url, focused: active, type: "normal" });
    const tab = createdWindow?.tabs?.[0];
    if (!tab) throw new Error("Chrome did not create a tab in the fallback window");
    return tab;
  }

  /** The `browser_open` result for an owned tab, read from Chrome and the revision ledger now. */
  async describeTab(tabId: number): Promise<Record<string, unknown>> {
    const tab = (await chrome.tabs.get(tabId)) as TabLike;
    const state = await readState();
    const owner = Object.values(state.tasks).find((task) => task.tabIds.includes(tabId));
    return this.describe(tabId, tab, await this.revisions.current(tabId), owner?.tabIds.length ?? 0);
  }

  private describe(tabId: number, tab: TabLike, pageRevision: number, tabCount: number): Record<string, unknown> {
    const url = tab.pendingUrl ?? tab.url ?? "";
    return {
      tab_id: tabId,
      window_id: tab.windowId,
      group_id: tab.groupId,
      url,
      page_revision: pageRevision,
      tab_count: tabCount,
      ...automationRouteFields(url),
    };
  }

  private async emitInventory(): Promise<void> {
    const publication = this.inventoryTail.then(async () => {
      this.emit("inventory", { inventory: await this.inventory() });
    });
    this.inventoryTail = publication.catch(() => undefined);
    await publication;
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    return this.transitions.run(operation);
  }
}
