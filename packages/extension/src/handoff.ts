import { BoundedChain } from "./bounded";
import { MutationScheduler, NotStartedError } from "./scheduler";
import { mutateState, readState, type HandoffNotice, type NoticeStatus } from "./storage";
import { RevisionTracker } from "./revisions";
import { OwnershipLedger } from "./ownership";
import { isRecord } from "./type-guards";
import { CHALLENGE_ID_PATTERN, episodeEvent, findEpisode, type ChallengeEpisode, type ChallengeEvent } from "./challenge";
import { bindChallengeNotice, challengeStoreAvailable, readTaskEpisodes } from "./challenge-store";

const HANDOFF_ALARM = "agenttab-handoff-timeout";
/** System notification ids are this prefix plus the notice id, so a click maps back to its notice. */
const NOTIFICATION_PREFIX = "agenttab-handoff:";
const MAX_NOTICES = 100;
/** Seconds without input before Chrome reports the user as idle. */
const IDLE_DETECTION_SECONDS = 60;
/**
 * Longest one notice transition holds the handoff chain. Transitions are storage and Chrome calls
 * that finish well within this. A request for a tab, or a Pause, can wait longer for that tab's
 * or every tab's in-flight mutation; it then keeps waiting outside the chain, so a stuck tab
 * cannot stall notice status, dismissal, task cleanup, or alarms. The cap stays well under the
 * host's 30-second command deadline.
 */
export const HANDOFF_OPERATION_HOLD_MS = 10_000;
type PrivacyScrubber = (tabId: number) => Promise<void>;
type EventSink = (event: string, payload: Record<string, unknown>) => void;

type NoticeCompletion = { kind: "url" | "selector" | "challenge_cleared"; value: string };
/** Rescans a task tab for challenges; undefined when the scan did not complete. */
type ChallengeScanner = (
  taskId: string,
  tabId: number,
) => Promise<{ event?: ChallengeEvent; episodes: ChallengeEpisode[] } | undefined>;

function noticeResult(notice: HandoffNotice): Record<string, unknown> {
  return {
    notice_id: notice.noticeId,
    task_id: notice.taskId,
    tab_id: notice.tabId,
    prompt: notice.prompt,
    status: notice.status,
    started_at_ms: notice.startedAtMs,
    ...(notice.expiresAtMs === undefined ? {} : { expires_at_ms: notice.expiresAtMs }),
  };
}

function isChallengeCompletion(
  completion: NoticeCompletion | undefined | unknown,
): completion is { kind: "challenge_cleared"; value: string } {
  return isRecord(completion) && completion.kind === "challenge_cleared" && typeof completion.value === "string";
}

function terminal(status: NoticeStatus): boolean {
  return status !== "open";
}

/** The notice id a handoff system notification names, or undefined for any other notification. */
export function handoffNoticeIdFromNotification(notificationId: string): string | undefined {
  return notificationId.startsWith(NOTIFICATION_PREFIX) && notificationId.length > NOTIFICATION_PREFIX.length
    ? notificationId.slice(NOTIFICATION_PREFIX.length)
    : undefined;
}

export class HandoffController {
  private readonly transitions = new BoundedChain("handoff", HANDOFF_OPERATION_HOLD_MS);
  private scrubber: PrivacyScrubber | null = null;
  private challengeScanner: ChallengeScanner | null = null;

  constructor(
    private readonly scheduler: MutationScheduler,
    private readonly revisions: RevisionTracker,
    private readonly ownership: OwnershipLedger,
    private readonly emit: EventSink = () => undefined,
  ) { }

  setScrubber(scrubber: PrivacyScrubber): void {
    this.scrubber = scrubber;
  }

  setChallengeScanner(scanner: ChallengeScanner): void {
    this.challengeScanner = scanner;
  }

  restore(): Promise<void> {
    return this.serialize(() => this.restoreNow());
  }

  request(
    taskId: string,
    params: Record<string, unknown>,
    originGuard?: () => Promise<void>,
  ): Promise<Record<string, unknown>> {
    const tabId = params.tab_id;
    if (!Number.isInteger(tabId)) return this.serialize(() => this.requestNow(taskId, params, originGuard));
    return this.serialize(() =>
      this.scheduler.enqueueTab(
        taskId,
        Number(tabId),
        () => this.requestNow(taskId, params, originGuard),
      ),
    );
  }

  /** Notice status plus whether the user is at the machine, so agents can judge if waiting longer helps. */
  status(taskId: string, noticeId: string): Promise<Record<string, unknown>> {
    return this.serialize(async () => {
      await this.expireNow();
      const result = noticeResult(await this.noticeForTask(taskId, noticeId));
      const userIdleState = await chrome.idle?.queryState(IDLE_DETECTION_SECONDS).catch(() => undefined);
      return userIdleState === undefined ? result : { ...result, user_idle_state: userIdleState };
    });
  }

  resolve(taskId: string, noticeId: string): Promise<Record<string, unknown>> {
    return this.serialize(() => this.resolveNow(taskId, noticeId));
  }

  dismiss(taskId: string, noticeId: string): Promise<Record<string, unknown>> {
    return this.serialize(() => this.dismissNow(taskId, noticeId));
  }

  dismissFromPopup(noticeId: string): Promise<Record<string, unknown>> {
    return this.serialize(() => this.dismissNow(undefined, noticeId));
  }

  openFromPopup(noticeId: string): Promise<Record<string, unknown>> {
    return this.serialize(() => this.openNow(noticeId));
  }

  /** The user clicked a notice's system notification: focus its tab as Open tab does, then retire the notification. */
  openFromNotification(noticeId: string): Promise<Record<string, unknown>> {
    return this.serialize(async () => {
      try {
        return await this.openNow(noticeId);
      } finally {
        await this.clearNotification(noticeId);
      }
    });
  }

  expire(): Promise<void> {
    return this.serialize(() => this.expireNow());
  }

  cancelForTab(tabId: number): Promise<boolean> {
    return this.serialize(() => this.dismissMatchingNow((notice) => notice.tabId === tabId));
  }

  clearForTask(taskId: string): Promise<boolean> {
    return this.serialize(async () => {
      const cleared = await mutateState((state) => {
        const noticeIds = Object.values(state.notices)
          .filter((notice) => notice.taskId === taskId)
          .map((notice) => notice.noticeId);
        for (const noticeId of noticeIds) delete state.notices[noticeId];
        return noticeIds.length > 0;
      });
      if (cleared) await this.settle();
      return cleared;
    });
  }

  pause(): Promise<void> {
    return this.serialize(async () => {
      const barrier = this.scheduler.pause();
      const keptTabs = this.ownership.clearKeptTabs();
      await mutateState((state) => {
        state.paused = true;
      });
      await Promise.all([barrier, keptTabs]);
      // A Resume can run while this waits outside the chain; announce Pause only if it still holds.
      if ((await readState()).paused) this.emit("pause_changed", { paused: true });
    });
  }

  resume(): Promise<void> {
    return this.serialize(async () => {
      await this.ownership.reconcile();
      await mutateState((state) => {
        state.paused = false;
      });
      this.scheduler.resume();
      this.emit("pause_changed", { paused: false });
    });
  }

  private async restoreNow(): Promise<void> {
    await this.expireNow();
  }

  private async openNow(noticeId: string): Promise<Record<string, unknown>> {
    await this.expireNow();
    const notice = await this.noticeForTask(undefined, noticeId);
    if (notice.status !== "open") return noticeResult(notice);
    await this.ownership.assertOwned(notice.taskId, notice.tabId);
    const tab = await chrome.tabs.update(notice.tabId, { active: true });
    if (tab?.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
    return { ...noticeResult(notice), focused: true };
  }

  private async requestNow(
    taskId: string,
    params: Record<string, unknown>,
    originGuard?: () => Promise<void>,
  ): Promise<Record<string, unknown>> {
    const tabId = params.tab_id;
    const timeoutMs = params.timeout_ms;
    const completion = params.completion;
    if (
      !Number.isInteger(tabId) ||
      typeof params.prompt !== "string" ||
      (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || Number(timeoutMs) < 1)) ||
      (completion !== undefined && !this.validCompletion(completion))
    ) {
      throw Object.assign(new Error("Invalid browser_handoff request parameters"), { code: "invalid_request" });
    }
    if (!this.scheduler.isAccepting() || (await readState()).paused) {
      throw new NotStartedError("paused", "AgentTab is paused");
    }

    const numericTabId = Number(tabId);
    const expectedRevision = params.expected_page_revision;
    await this.ownership.assertOwned(taskId, numericTabId);
    await this.revisions.assertExpected(numericTabId, expectedRevision);
    if (originGuard) await originGuard();
    if (isChallengeCompletion(completion)) await this.requireActiveEpisode(taskId, numericTabId, completion.value);
    // Detaching this exact tab prevents an existing passive debugger session from
    // remaining attached while the human interacts. It never pauses other tasks.
    await this.scrubber?.(numericTabId);

    await this.ownership.assertOwned(taskId, numericTabId);
    await this.revisions.assertExpected(numericTabId, expectedRevision);

    const startedAtMs = Date.now();
    const notice: HandoffNotice = {
      noticeId: crypto.randomUUID(),
      taskId,
      tabId: numericTabId,
      expectedRevision: Number(expectedRevision),
      prompt: params.prompt,
      ...(completion === undefined ? {} : { completion: completion as NoticeCompletion }),
      status: "open",
      startedAtMs,
      ...(timeoutMs === undefined ? {} : { expiresAtMs: startedAtMs + Number(timeoutMs) }),
    };
    await mutateState((state) => {
      if (state.paused) throw new NotStartedError("paused", "AgentTab is paused");
      if (!state.tasks[taskId]?.tabIds.includes(numericTabId)) {
        throw Object.assign(new Error("Tab ownership changed before the handoff notice was recorded"), {
          code: "ownership_revoked",
        });
      }
      for (const existing of Object.values(state.notices)) {
        if (existing.taskId === taskId && existing.tabId === numericTabId && existing.status === "open") {
          existing.status = "dismissed";
        }
      }
      state.notices[notice.noticeId] = notice;
      this.trimNotices(state.notices);
    });
    await this.settle();
    await this.announce(notice);
    if (isChallengeCompletion(completion)) {
      await bindChallengeNotice(taskId, completion.value, notice.noticeId).catch(() => false);
    }
    return noticeResult(notice);
  }

  private async resolveNow(taskId: string, noticeId: string): Promise<Record<string, unknown>> {
    await this.expireNow();
    const notice = await this.noticeForTask(taskId, noticeId);
    if (isChallengeCompletion(notice.completion)) return this.resolveChallengeNow(notice, notice.completion.value);
    if (terminal(notice.status)) return noticeResult(notice);
    if (notice.completion && !(await this.completionMatched(notice))) {
      throw Object.assign(new Error("The handoff completion condition has not been met"), {
        code: "completion_not_met",
      });
    }
    return this.setStatus(noticeId, "resolved");
  }

  /**
   * A notice whose completion names a challenge episode. Resolution rescans the tab, then succeeds only
   * when the episode has ended (`cleared` or `superseded`); the terminal event rides on the result.
   * A notice that already ended keeps reporting the episode's stored state without rescanning.
   */
  private async resolveChallengeNow(notice: HandoffNotice, challengeId: string): Promise<Record<string, unknown>> {
    let episode: ChallengeEpisode | undefined;
    if (!terminal(notice.status)) {
      await this.ownership.assertOwned(notice.taskId, notice.tabId);
      const scanned = await this.challengeScanner?.(notice.taskId, notice.tabId).catch(() => undefined);
      const episodes = scanned?.episodes ?? (await this.storedEpisodes(notice.taskId));
      episode = findEpisode(episodes, notice.taskId, challengeId);
      if (episode === undefined || episode.tab_id !== notice.tabId || episode.state === "active") {
        throw Object.assign(new Error("The handoff completion condition has not been met"), {
          code: "completion_not_met",
          ...(episode !== undefined && episode.tab_id === notice.tabId
            ? { challengeEvent: { ...episodeEvent(episode), notice_id: notice.noticeId } }
            : {}),
        });
      }
      const resolved = await this.setStatus(notice.noticeId, "resolved");
      return { ...resolved, challenge: { ...episodeEvent(episode), notice_id: notice.noticeId } };
    }
    if (notice.status === "resolved") {
      episode = findEpisode(await this.storedEpisodes(notice.taskId), notice.taskId, challengeId);
    }
    return {
      ...noticeResult(notice),
      ...(episode !== undefined ? { challenge: { ...episodeEvent(episode), notice_id: notice.noticeId } } : {}),
    };
  }

  private async storedEpisodes(taskId: string): Promise<ChallengeEpisode[]> {
    return challengeStoreAvailable() ? readTaskEpisodes(taskId).catch(() => []) : [];
  }

  /** The task's active episode with this id on this tab, or `challenge_not_found` before any side effect. */
  private async requireActiveEpisode(taskId: string, tabId: number, challengeId: string): Promise<void> {
    const episode = findEpisode(await this.storedEpisodes(taskId), taskId, challengeId);
    if (episode === undefined || episode.tab_id !== tabId || episode.state !== "active") {
      throw Object.assign(new Error("No active challenge with that id exists on this tab for this task"), {
        code: "challenge_not_found",
        outcome: "not_started",
      });
    }
  }

  private async dismissNow(taskId: string | undefined, noticeId: string): Promise<Record<string, unknown>> {
    await this.expireNow();
    const notice = await this.noticeForTask(taskId, noticeId);
    if (terminal(notice.status)) return noticeResult(notice);
    return this.setStatus(noticeId, "dismissed");
  }

  private async expireNow(): Promise<void> {
    const now = Date.now();
    await mutateState((state) => {
      for (const notice of Object.values(state.notices)) {
        if (notice.status === "open" && notice.expiresAtMs !== undefined && notice.expiresAtMs <= now) {
          notice.status = "expired";
        }
      }
      this.trimNotices(state.notices);
    });
    await this.settle();
  }

  private async dismissMatchingNow(matches: (notice: HandoffNotice) => boolean): Promise<boolean> {
    const changed = await mutateState((state) => {
      let dismissed = false;
      for (const notice of Object.values(state.notices)) {
        if (notice.status === "open" && matches(notice)) {
          notice.status = "dismissed";
          dismissed = true;
        }
      }
      this.trimNotices(state.notices);
      return dismissed;
    });
    if (changed) await this.settle();
    return changed;
  }

  private async setStatus(noticeId: string, status: Exclude<NoticeStatus, "open">): Promise<Record<string, unknown>> {
    const next = await mutateState((state) => {
      const notice = state.notices[noticeId];
      if (!notice) throw Object.assign(new Error("Handoff notice does not exist"), { code: "notice_not_found" });
      if (notice.status === "open") notice.status = status;
      this.trimNotices(state.notices);
      return structuredClone(notice);
    });
    await this.settle();
    return noticeResult(next);
  }

  private async noticeForTask(taskId: string | undefined, noticeId: string): Promise<HandoffNotice> {
    if (typeof noticeId !== "string" || noticeId.length === 0) {
      throw Object.assign(new Error("notice_id must be a non-empty string"), { code: "invalid_request" });
    }
    const notice = (await readState()).notices[noticeId];
    if (!notice) throw Object.assign(new Error("Handoff notice does not exist"), { code: "notice_not_found" });
    if (taskId !== undefined && notice.taskId !== taskId) {
      throw Object.assign(new Error("Handoff notice belongs to another task"), { code: "ownership_denied" });
    }
    return notice;
  }

  /**
   * Runs after every notice transition: arms the alarm for the next expiry and retires the system
   * notification of every notice that is no longer open, including notices removed from storage.
   */
  private async settle(): Promise<void> {
    const notices = (await readState()).notices;
    const expiries = Object.values(notices).flatMap((notice) =>
      notice.status === "open" && notice.expiresAtMs !== undefined ? [notice.expiresAtMs] : []);
    const nextExpiry = expiries.length > 0 ? Math.min(...expiries) : undefined;
    await chrome.alarms.clear(HANDOFF_ALARM);
    if (nextExpiry !== undefined) chrome.alarms.create(HANDOFF_ALARM, { when: nextExpiry });
    const shown = await chrome.notifications?.getAll().catch(() => undefined);
    for (const notificationId of Object.keys(shown ?? {})) {
      const noticeId = handoffNoticeIdFromNotification(notificationId);
      if (noticeId !== undefined && notices[noticeId]?.status !== "open") await this.clearNotification(noticeId);
    }
  }

  /**
   * Shows a system notification for a new notice so the user can find it outside the popup. A click
   * focuses the noticed tab. It never takes focus itself, and a failure leaves the recorded notice intact.
   */
  private async announce(notice: HandoffNotice): Promise<void> {
    const notifications = chrome.notifications;
    if (!notifications) return;
    try {
      const tab = (await chrome.tabs.get(notice.tabId).catch(() => null)) as { url?: string } | null;
      const host = tab?.url && URL.canParse(tab.url) ? new URL(tab.url).host : undefined;
      await notifications.create(`${NOTIFICATION_PREFIX}${notice.noticeId}`, {
        type: "basic",
        iconUrl: chrome.runtime.getURL("icons/icon128.png"),
        title: "AgentTab needs you",
        message: notice.prompt,
        contextMessage: host ? `Click to open the ${host} tab` : "Click to open the tab",
        requireInteraction: true,
        priority: 2,
      });
    } catch (error) {
      console.warn("AgentTab could not show the handoff notification", error);
    }
  }

  private async clearNotification(noticeId: string): Promise<void> {
    await chrome.notifications?.clear(`${NOTIFICATION_PREFIX}${noticeId}`).catch(() => false);
  }

  private async completionMatched(notice: HandoffNotice): Promise<boolean> {
    if (!notice.completion) return true;
    await this.ownership.assertOwned(notice.taskId, notice.tabId);
    if (notice.completion.kind === "url") {
      const tab = await chrome.tabs.get(notice.tabId).catch(() => null);
      return tab?.url === notice.completion.value;
    }
    try {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: notice.tabId },
        func: (selector: string) => document.querySelector(selector) !== null,
        args: [notice.completion.value],
      });
      return result === true;
    } catch {
      return false;
    }
  }

  private validCompletion(value: unknown): value is NoticeCompletion {
    return isRecord(value) &&
      (value.kind === "url" || value.kind === "selector" ||
        (value.kind === "challenge_cleared" && typeof value.value === "string" && CHALLENGE_ID_PATTERN.test(value.value))) &&
      typeof value.value === "string";
  }

  private trimNotices(notices: Record<string, HandoffNotice>): void {
    const terminalNotices = Object.values(notices)
      .filter((notice) => terminal(notice.status))
      .sort((left, right) => left.startedAtMs - right.startedAtMs);
    for (const notice of terminalNotices.slice(0, Math.max(0, Object.keys(notices).length - MAX_NOTICES))) {
      delete notices[notice.noticeId];
    }
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    return this.transitions.run(operation);
  }
}

export { HANDOFF_ALARM };
