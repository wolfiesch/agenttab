import { beforeEach, describe, expect, test, vi } from "bun:test";
import { removeTabIfPresent, StandardBrowserRuntime } from "../src/browser";
import { HandoffController, HANDOFF_ALARM, handoffNoticeIdFromNotification } from "../src/handoff";
import { NativeBridge, RECONNECT_ALARM } from "../src/native";
import { BoundedChain } from "../src/bounded";
import { OWNERSHIP_OPERATION_HOLD_MS, OwnershipLedger } from "../src/ownership";
import { TAB_REMOVAL_WAIT_MS } from "../src/tab-removal";
import {
  parseCommand,
  parseInboundNativeMessage,
  type EmailCodeFillRequest,
  type NativeOriginPolicy,
} from "../src/protocol";
import { RevisionTracker } from "../src/revisions";
import { automationRoute, normalizeRestrictedOriginError } from "../src/routes";
import { MutationScheduler } from "../src/scheduler";
import { IdempotentStartup, STARTUP_OPERATION_TIMEOUT_MS, StartupOperationQueue } from "../src/startup";
import { mutateState, readState, resetStateForTest, STATE_KEY, type ExtensionState } from "../src/storage";
import { isRecord } from "../src/type-guards";
import { targetRefs } from "../src/target-resolution";
import { fillEmailCodeInPage } from "../src/email-code-page";
import { ATLASSIAN, atlassianSplitPage, type FakeDocument, type FakeInput } from "./email-code-dom";
import {
  PAGE_AGENT_GLOBAL,
  PAGE_AGENT_VERSION,
  runPageAgentRequest,
  type PageAgentRequest,
} from "../src/page-agent-protocol";
import { installPageAgent } from "../src/page-agent";
import { sensitiveFieldState } from "../src/sensitive-field";
import { removeForeignExtensionFrames } from "../src/foreign-frames";

const LEGACY_TASKS_KEY = "chromeBridgeTaskSessions";
const LEGACY_PREFERENCES_KEY = "chromeBridgePreferences";
const TASK_A = "018f47b8-2f80-7c20-9c77-f8a38c9e621e";
const TASK_B = "018f47b8-2f80-7c20-9c77-f8a38c9e621f";
const TASK_C = "018f47b8-2f80-7c20-9c77-f8a38c9e6220";
const REATTACH_SCOPE = "a".repeat(64);
function mintedRef(taskId: string, tabId: number, pageRevision = 1, backendNodeId = 22): string {
  return targetRefs.mint({
    backendNodeId,
    documentId: "top:loader-default:1",
    frameId: "top",
    pageRevision,
    taskId,
    tabId,
  });
}

interface MockTab {
  id: number;
  windowId: number;
  groupId: number;
  active?: boolean;
  openerTabId?: number;
  url?: string;
  pendingUrl?: string;
  status?: string;
  lastAccessed?: number;
  splitViewId?: number;
}

class MockNativePort {
  readonly posted: unknown[] = [];
  readonly messageListeners: Array<(message: unknown) => void> = [];
  readonly disconnectListeners: Array<() => void> = [];
  disconnectCount = 0;

  readonly onMessage = {
    addListener: (listener: (message: unknown) => void): void => {
      this.messageListeners.push(listener);
    },
  };

  readonly onDisconnect = {
    addListener: (listener: () => void): void => {
      this.disconnectListeners.push(listener);
    },
  };

  postMessage(message: unknown): void {
    this.posted.push(clone(message));
    nativePostProbe?.(message);
  }

  disconnect(): void {
    this.disconnectCount += 1;
    for (const listener of this.disconnectListeners) listener();
  }

  receive(message: unknown): void {
    for (const listener of this.messageListeners) listener(clone(message));
  }
}

let persisted: Record<string, unknown>;
let webNavigationFrames: Array<{ frameId: number; url: string; parentFrameId?: number; documentId?: string }>;
let webNavigationFramesGate: (() => Promise<void> | undefined) | null;
let topDocumentIds: Map<number, string>;
let debuggerCalls: string[];
let tabStore: Map<number, MockTab>;
let removedTabIds: number[];
let failGrouping: boolean;
let currentWindowType: string;
let autoCompleteCreatedTabs: boolean;
let nextTabId: number;
let nextGroupId: number;
let scriptResult: unknown;
let scriptingCallCount: number;
let alarmCreates: Array<{ name: string; when: number }>;
let alarmClears: string[];
let alarmListeners: Array<(alarm: { name: string }) => void>;
let nativePort: MockNativePort | null;
let tabRemovalProbe: (() => void | Promise<void>) | null;
let nativePostProbe: ((message: unknown) => void) | null;
let normalizeStoredObjectKeys: boolean;
let focusedWindowUpdates: number[];
let shownNotifications: Map<string, Record<string, unknown>>;
let notificationClickListeners: Array<(notificationId: string) => void>;
let activeWindowId: number;
let createdWindowOptions: Array<Record<string, unknown>>;
let windowUpdates: Array<{ windowId: number; changes: Record<string, unknown> }>;
let focusStealOnClickTabId: number | null;
let callFunctionException: boolean;
let debuggerCommandOverride:
  | ((method: string, params: Record<string, unknown>) => Record<string, unknown> | undefined)
  | null;
let debuggerAttachGate: Promise<void> | null;
let debuggerAttachError: string | null;
let foreignFrameRemoval: () => number;
let pageAgentRequests: PageAgentRequest[];
let pageAgentReply: (request: PageAgentRequest, documentId: string) => unknown;
let mainWorldResult: unknown;
const PAGE_AGENT_DOCUMENT = "agent-document-1";
let pageAgentDocumentId: string;
let completedDownloads: Array<Record<string, unknown>>;
let debuggerDetachFailures: number;
let debuggerAttachedTabIds: Set<number>;
interface DebuggerCommand {
  method: string;
  params: Record<string, unknown>;
}

type PopupMessageSender = { id?: string; url?: string; tab?: unknown };
type PopupMessageListener = (
  message: unknown,
  sender: PopupMessageSender,
  sendResponse: (response: Record<string, unknown>) => void,
) => boolean | undefined;
type PermissionRemovedListener = (permissions: { permissions?: string[] }) => void;
type PermissionAddedListener = (permissions: { permissions?: string[] }) => void;
type TabUpdatedListener = (
  tabId: number,
  changeInfo: Record<string, unknown>,
) => void;
type TabCreatedListener = (tab: { id?: number; openerTabId?: number }) => void;
type TabRemovedListener = (tabId: number) => void;
type TabAttachedListener = (tabId: number) => void;
type TabDetachedListener = (tabId: number) => void;
type TabGroupRemovedListener = (group: { id?: number }) => void;
type AlarmListener = (alarm: { name: string }) => void;

const EXTENSION_ID = "agenttab-test-extension";
/** The AgentTab popup page as Chrome reports it in `sender.url`. */
const POPUP_SENDER: PopupMessageSender = { id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/popup.html` };

let debuggerCommands: DebuggerCommand[];
let automationPermission: boolean;
let permissionRequests: Array<Record<string, unknown>>;
let permissionRequestResult: boolean;
let popupMessageListeners: PopupMessageListener[];
let permissionRemovedListeners: PermissionRemovedListener[];
let permissionAddedListeners: PermissionAddedListener[];
let tabCreatedListeners: TabCreatedListener[];
let tabRemovedListeners: TabRemovedListener[];
let tabUpdatedListeners: TabUpdatedListener[];
let tabAttachedListeners: TabAttachedListener[];
let tabDetachedListeners: TabDetachedListener[];
let tabGroupRemovedListeners: TabGroupRemovedListener[];
let debuggerEventListeners: Array<(...args: unknown[]) => void>;
let debuggerDetachListeners: Array<(...args: unknown[]) => void>;
let popupRuntimeHandler: (message: Record<string, unknown>) => unknown | Promise<unknown>;
let storageGetCount: number;
let storageSetCount: number;
let storageRemoveCount: number;
let tabQueryCount: number;

function clone<T>(value: T): T {
  return structuredClone(value);
}

class PopupTestElement {
  textContent = "";
  hidden = false;
  className = "";
  title = "";
  type = "";
  value = "";
  disabled = false;
  checked = false;
  readonly dataset: Record<string, string> = {};
  readonly style = { setProperty() { } };
  private readonly listeners = new Map<string, Array<() => void>>();

  addEventListener(type: string, listener: () => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  dispatch(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }

  append(..._children: PopupTestElement[]): void { }
  replaceChildren(..._children: PopupTestElement[]): void { }
  setAttribute(_name: string, _value: string): void { }
  focus(): void { }
}

class PopupTestSpanElement extends PopupTestElement { }
class PopupTestButtonElement extends PopupTestElement { }
class PopupTestParagraphElement extends PopupTestElement { }
class PopupTestInputElement extends PopupTestElement { }
class PopupTestSelectElement extends PopupTestElement { }
class PopupTestDivElement extends PopupTestElement { }
class PopupTestListElement extends PopupTestElement { }

interface PopupTestSurface {
  get(id: string): PopupTestElement;
}

let popupModuleNonce = 0;

function installPopupDocument(): PopupTestSurface {
  const nodes = new Map<string, PopupTestElement>();
  const add = <T extends PopupTestElement>(id: string, Element: new () => T): void => {
    nodes.set(id, new Element());
  };
  add("status", PopupTestSpanElement);
  add("developer-chip", PopupTestSpanElement);
  add("automation-detail", PopupTestElement);
  add("pause", PopupTestButtonElement);
  add("runtime-error", PopupTestParagraphElement);
  add("permission", PopupTestElement);
  add("enable", PopupTestButtonElement);
  add("permission-error", PopupTestParagraphElement);
  add("automation-setting", PopupTestDivElement);
  add("disable", PopupTestButtonElement);
  add("developer", PopupTestElement);
  add("developer-off", PopupTestButtonElement);
  add("handoff", PopupTestElement);
  add("handoff-list", PopupTestListElement);
  add("handoff-error", PopupTestParagraphElement);
  add("task-count", PopupTestSpanElement);
  add("tasks", PopupTestListElement);
  add("task-error", PopupTestParagraphElement);
  add("pointer", PopupTestInputElement);
  add("yolo", PopupTestInputElement);
  add("cleanup-policy", PopupTestSelectElement);
  add("pointer-detail", PopupTestElement);
  add("settings-error", PopupTestParagraphElement);
  add("reviews", PopupTestElement);
  add("review-list", PopupTestListElement);
  add("review-error", PopupTestParagraphElement);
  Object.assign(globalThis as Record<string, unknown>, {
    document: {
      body: new PopupTestElement(),
      getElementById(id: string) {
        return nodes.get(id) ?? null;
      },
      createElement() {
        return new PopupTestElement();
      },
    },
    HTMLElement: PopupTestElement,
    HTMLSpanElement: PopupTestSpanElement,
    HTMLButtonElement: PopupTestButtonElement,
    HTMLParagraphElement: PopupTestParagraphElement,
    HTMLInputElement: PopupTestInputElement,
    HTMLSelectElement: PopupTestSelectElement,
    HTMLDivElement: PopupTestDivElement,
    HTMLUListElement: PopupTestListElement,
  });
  return {
    get(id: string): PopupTestElement {
      const element = nodes.get(id);
      if (!element) throw new Error(`popup test element "${id}" is missing`);
      return element;
    },
  };
}

async function loadPopup(): Promise<PopupTestSurface> {
  const surface = installPopupDocument();
  // Each test needs a distinct evaluation of this side-effecting popup module.
  await import(`../src/popup.ts?popup-test=${popupModuleNonce += 1}`);
  await flushPromiseQueue();
  return surface;
}

function popupUiState(paused = false): Record<string, unknown> {
  return {
    automation_enabled: true,
    paused,
    developer_mode: false,
    skip_commit_review: false,
    show_agent_pointer: false,
    notices: [],
    tasks: [],
    reviews: [],
  };
}

function recursivelySortObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(recursivelySortObjectKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, recursivelySortObjectKeys(entry)]),
  );
}

// Bumped before every test so a wait abandoned by a timed-out test stops yielding instead of
// spinning into the next test. The stale wait is parked rather than rejected, so nothing from the
// failed test settles or reports while the next test runs.
let conditionWaitEpoch = 0;
beforeEach(() => {
  conditionWaitEpoch += 1;
});

// Yields macrotasks until the predicate holds. The background settles through storage chains,
// tab events, and off-thread work such as `crypto.subtle`, so no fixed number of yields is enough
// on a loaded runner; the test's own timeout bounds a condition that never holds.
async function waitForCondition(predicate: () => boolean): Promise<void> {
  const epoch = conditionWaitEpoch;
  while (!predicate()) {
    if (epoch !== conditionWaitEpoch) return new Promise<void>(() => {});
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function flushPromiseQueue(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
}

async function advanceTimers(milliseconds: number): Promise<void> {
  for (let elapsed = 0; elapsed < milliseconds; elapsed += 50) {
    vi.advanceTimersByTime(Math.min(50, milliseconds - elapsed));
    await flushPromiseQueue();
  }
  if (milliseconds === 0) {
    vi.advanceTimersByTime(0);
    await flushPromiseQueue();
  }
}

function emitDebuggerEvent(
  tabId: number,
  method: string,
  params: Record<string, unknown> = {},
): void {
  for (const listener of debuggerEventListeners) {
    listener({ tabId }, method, clone(params));
  }
}

function emitDebuggerDetach(tabId: number): void {
  for (const listener of debuggerDetachListeners) listener({ tabId });
}

function installChromeMock(): void {
  persisted = {};
  webNavigationFrames = [];
  pageAgentDocumentId = PAGE_AGENT_DOCUMENT;
  webNavigationFramesGate = null;
  topDocumentIds = new Map();
  debuggerCalls = [];
  tabStore = new Map();
  removedTabIds = [];
  failGrouping = false;
  currentWindowType = "normal";
  autoCompleteCreatedTabs = true;
  nextTabId = 100;
  nextGroupId = 50;
  scriptResult = true;
  scriptingCallCount = 0;
  alarmCreates = [];
  alarmClears = [];
  alarmListeners = [];
  nativePort = null;
  tabRemovalProbe = null;
  nativePostProbe = null;
  normalizeStoredObjectKeys = false;
  focusedWindowUpdates = [];
  shownNotifications = new Map();
  notificationClickListeners = [];
  activeWindowId = 1;
  createdWindowOptions = [];
  windowUpdates = [];
  focusStealOnClickTabId = null;
  debuggerCommands = [];
  debuggerDetachFailures = 0;
  debuggerAttachedTabIds = new Set();
  callFunctionException = false;
  debuggerCommandOverride = null;
  debuggerAttachGate = null;
  debuggerAttachError = null;
  foreignFrameRemoval = () => 0;
  pageAgentRequests = [];
  pageAgentReply = () => ({});
  mainWorldResult = [];
  Reflect.deleteProperty(globalThis, PAGE_AGENT_GLOBAL);
  completedDownloads = [];
  automationPermission = true;
  permissionRequests = [];
  permissionRequestResult = true;
  popupMessageListeners = [];
  permissionAddedListeners = [];
  tabCreatedListeners = [];
  tabRemovedListeners = [];
  tabUpdatedListeners = [];
  tabAttachedListeners = [];
  tabDetachedListeners = [];
  tabGroupRemovedListeners = [];
  permissionRemovedListeners = [];
  debuggerEventListeners = [];
  debuggerDetachListeners = [];
  popupRuntimeHandler = () => popupUiState();
  storageGetCount = 0;
  storageSetCount = 0;
  storageRemoveCount = 0;
  tabQueryCount = 0;
  const listeners = {
    detach: debuggerDetachListeners,
    event: debuggerEventListeners,
  };
  const createTab = (url = "about:blank", active = false, windowId = 1): MockTab => {
    const tab = { id: nextTabId++, windowId, groupId: -1, active, url, status: "complete" };
    tabStore.set(tab.id, tab);
    return tab;
  };
  Object.assign(globalThis, {
    chrome: {
      storage: {
        local: {
          async get(keys: string | string[] | null) {
            storageGetCount += 1;
            if (keys === null) return clone(persisted);
            const selected = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(selected.filter((key) => key in persisted).map((key) => [key, clone(persisted[key])]));
          },
          async set(values: Record<string, unknown>) {
            storageSetCount += 1;
            Object.assign(
              persisted,
              normalizeStoredObjectKeys ? recursivelySortObjectKeys(values) : clone(values),
            );
          },
          async remove(keys: string | string[]) {
            storageRemoveCount += 1;
            for (const key of Array.isArray(keys) ? keys : [keys]) delete persisted[key];
          },
        },
        onChanged: { addListener() { } },
      },
      debugger: {
        onDetach: { addListener(listener: (...args: unknown[]) => void) { listeners.detach.push(listener); } },
        onEvent: { addListener(listener: (...args: unknown[]) => void) { listeners.event.push(listener); } },
        async getTargets() {
          return [...debuggerAttachedTabIds].map((tabId) => ({
            id: `tab-${tabId}`,
            type: "page",
            title: `Tab ${tabId}`,
            url: tabStore.get(tabId)?.url ?? "https://example.test/",
            attached: true,
            tabId,
          }));
        },
        async attach(target: { tabId: number }) {
          debuggerCalls.push("attach");
          if (debuggerAttachGate) await debuggerAttachGate;
          if (debuggerAttachError !== null) throw new Error(debuggerAttachError);
          debuggerAttachedTabIds.add(target.tabId);
        },
        async detach(target: { tabId: number }) {
          debuggerCalls.push("detach");
          if (debuggerDetachFailures > 0) {
            debuggerDetachFailures -= 1;
            throw new Error("debugger detach failed");
          }
          debuggerAttachedTabIds.delete(target.tabId);
        },
        async sendCommand(_target: unknown, method: string, params: Record<string, unknown>) {
          debuggerCalls.push(method);
          debuggerCommands.push({ method, params: clone(params) });
          const overridden = debuggerCommandOverride?.(method, clone(params));
          if (overridden !== undefined) {
            // Mirror CDP awaitPromise semantics: async page-action declarations
            // resolve before the result is cloned back to the caller.
            if (overridden !== null && typeof overridden === "object" && "result" in overridden) {
              const result = overridden.result;
              if (result !== null && typeof result === "object" && "value" in result) {
                const pending: unknown = result.value;
                if (pending !== null && typeof pending === "object" && "then" in pending && typeof pending.then === "function") {
                  // Unchecked cast: a callable then marks a thenable CDP would await.
                  const settled = await (pending as Promise<unknown>);
                  return clone({ ...overridden, result: { ...result, value: settled } });
                }
              }
            }
            return clone(overridden);
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, backendNodeId: 1 } };
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { loaderId: "loader-default" } } };
          }
          if (method === "DOM.resolveNode") return { object: { objectId: `node-${String(params.backendNodeId)}` } };
          if (method === "DOM.getBoxModel") return { model: { content: [10, 20, 30, 20, 30, 40, 10, 40] } };
          if (method === "Runtime.callFunctionOn" && callFunctionException) {
            return { exceptionDetails: { text: "Uncaught" } };
          }
          if (method === "Runtime.callFunctionOn" && String(params.functionDeclaration).includes("const f=this.form")) {
            return { result: { value: { tag: "BUTTON", text: "Place order" } } };
          }
          if (
            method === "Runtime.callFunctionOn" &&
            params.userGesture === true &&
            focusStealOnClickTabId !== null
          ) {
            const target = tabStore.get(focusStealOnClickTabId);
            if (target) {
              for (const tab of tabStore.values()) {
                if (tab.windowId === target.windowId) tab.active = false;
              }
              target.active = true;
            }
          }
          return {};
        },
      },
      webNavigation: {
        async getFrame({ tabId, frameId }: { tabId: number; frameId: number }) {
          const documentId = frameId === 0 ? topDocumentIds.get(tabId) : undefined;
          return documentId !== undefined && tabStore.has(tabId)
            ? { documentId, documentLifecycle: "active", errorOccurred: false }
            : null;
        },
        onCommitted: { addListener() { } },
        onCompleted: { addListener() { } },
        onErrorOccurred: { addListener() { } },
        onHistoryStateUpdated: { addListener() { } },
        onReferenceFragmentUpdated: { addListener() { } },
        async getAllFrames() {
          await webNavigationFramesGate?.();
          return clone(webNavigationFrames);
        },
      },
      tabs: {
        onCreated: {
          addListener(listener: TabCreatedListener) {
            tabCreatedListeners.push(listener);
          },
        },
        onRemoved: {
          addListener(listener: TabRemovedListener) {
            tabRemovedListeners.push(listener);
          },
        },
        onUpdated: {
          addListener(listener: TabUpdatedListener) {
            tabUpdatedListeners.push(listener);
          },
        },
        onAttached: {
          addListener(listener: TabAttachedListener) {
            tabAttachedListeners.push(listener);
          },
        },
        onDetached: {
          addListener(listener: TabDetachedListener) {
            tabDetachedListeners.push(listener);
          },
        },
        SPLIT_VIEW_ID_NONE: -1,
        async get(tabId: number) {
          return clone({
            id: tabId,
            windowId: 1,
            groupId: -1,
            status: "complete",
            url: "https://example.test/",
            ...tabStore.get(tabId),
          });
        },
        async query(query: Record<string, unknown>) {
          tabQueryCount += 1;
          let tabs = [...tabStore.values()];
          if (typeof query.windowId === "number") tabs = tabs.filter((tab) => tab.windowId === query.windowId);
          if (typeof query.groupId === "number") tabs = tabs.filter((tab) => tab.groupId === query.groupId);
          if (query.active === true) tabs = tabs.filter((tab) => tab.active);
          return clone(tabs);
        },
        async create(options: Record<string, unknown>) {
          const tab = createTab(
            typeof options.url === "string" ? options.url : "about:blank",
            options.active === true,
            typeof options.windowId === "number" ? options.windowId : 1,
          );
          // Chrome delivers the created tab's load events after `tabs.create` resolves.
          if (autoCompleteCreatedTabs) {
            queueMicrotask(() => {
              for (const listener of tabUpdatedListeners) listener(tab.id, { status: "complete" });
            });
          }
          return clone(tab);
        },
        async move(tabIds: number | number[], options: { windowId: number; index: number }) {
          const moved: MockTab[] = [];
          for (const tabId of Array.isArray(tabIds) ? tabIds : [tabIds]) {
            const tab = tabStore.get(tabId);
            if (!tab) continue;
            if (tab.active) {
              for (const candidate of tabStore.values()) {
                if (candidate.windowId === options.windowId) candidate.active = false;
              }
            }
            tab.windowId = options.windowId;
            moved.push(tab);
          }
          return clone(Array.isArray(tabIds) ? moved : moved[0]);
        },
        async group(options: { tabIds: number | number[]; groupId?: number; createProperties?: { windowId?: number } }) {
          if (failGrouping) throw new Error("grouping unavailable");
          const targetWindowId = options.createProperties?.windowId;
          // Like Chrome, a new group without a window lands in the current window and cannot move tabs into a non-normal one.
          if (options.groupId === undefined && targetWindowId === undefined && currentWindowType !== "normal") {
            throw new Error("Tabs can only be moved to and from normal windows.");
          }
          const groupId = options.groupId ?? nextGroupId++;
          for (const tabId of Array.isArray(options.tabIds) ? options.tabIds : [options.tabIds]) {
            const tab = tabStore.get(tabId);
            if (tab) {
              tab.groupId = groupId;
              if (targetWindowId !== undefined) tab.windowId = targetWindowId;
            }
          }
          return groupId;
        },
        async ungroup(tabIds: number | number[]) {
          for (const tabId of Array.isArray(tabIds) ? tabIds : [tabIds]) {
            const tab = tabStore.get(tabId);
            if (tab) tab.groupId = -1;
          }
        },
        async remove(tabIds: number | number[]) {
          if (tabRemovalProbe) await tabRemovalProbe();
          for (const tabId of Array.isArray(tabIds) ? tabIds : [tabIds]) {
            removedTabIds.push(tabId);
            tabStore.delete(tabId);
          }
        },
        async update(tabId: number, changes: Record<string, unknown>) {
          const tab = tabStore.get(tabId) ?? {
            id: tabId,
            windowId: 1,
            groupId: -1,
            status: "complete",
            url: "https://example.test/",
          };
          if (changes.active === true) {
            for (const candidate of tabStore.values()) {
              if (candidate.id !== tabId && candidate.windowId === tab.windowId) candidate.active = false;
            }
          }
          Object.assign(tab, changes);
          tabStore.set(tabId, tab);
          return clone(tab);
        },
        async goBack() { },
        async goForward() { },
        async reload() { },
      },
      scripting: {
        async executeScript(options: {
          files?: string[];
          func?: (...args: never[]) => unknown;
          args?: unknown[];
          world?: string;
          target?: { documentIds?: string[] };
        }) {
          scriptingCallCount += 1;
          const documentId = options.target?.documentIds?.[0] ?? PAGE_AGENT_DOCUMENT;
          if (documentId !== PAGE_AGENT_DOCUMENT &&
              !webNavigationFrames.some((frame) => frame.documentId === documentId)) {
            throw new Error(`No document with id ${documentId} in tab 7`);
          }
          pageAgentDocumentId = documentId;
          if (Array.isArray(options.files)) {
            Reflect.set(globalThis, PAGE_AGENT_GLOBAL, {
              version: PAGE_AGENT_VERSION,
              run(request: PageAgentRequest) {
                pageAgentRequests.push(clone(request));
                return pageAgentReply(request, pageAgentDocumentId);
              },
            });
            return [{ documentId }];
          }
          if (options.world === "MAIN") return [{ result: mainWorldResult, documentId }];
          if (options.func === removeForeignExtensionFrames) return [{ result: foreignFrameRemoval(), frameId: 0 }];
          if (options.func === runPageAgentRequest) {
            const [request, version, globalName] = options.args as [PageAgentRequest, number, string];
            return [{ result: runPageAgentRequest(request, version, globalName), documentId }];
          }
          return [{ result: scriptResult }];
        },
      },
      windows: {
        async getAll() {
          return [{ id: 1, tabs: clone([...tabStore.values()]) }];
        },
        async create(options: Record<string, unknown>) {
          createdWindowOptions.push(clone(options));
          return {
            id: 2,
            state: typeof options.state === "string" ? options.state : "normal",
            tabs: [clone(createTab(
              typeof options.url === "string" ? options.url : "about:blank",
              options.focused === true,
              2,
            ))],
          };
        },
        async update(windowId: number, changes: Record<string, unknown>) {
          windowUpdates.push({ windowId, changes: clone(changes) });
          if (changes.focused === true) {
            focusedWindowUpdates.push(windowId);
            activeWindowId = windowId;
          }
          return { id: windowId, state: changes.state ?? "normal" };
        },
        async remove(windowId: number) {
          for (const [tabId, tab] of tabStore) {
            if (tab.windowId === windowId) tabStore.delete(tabId);
          }
        },
      },
      tabGroups: {
        async get(groupId: number) {
          const tab = [...tabStore.values()].find((candidate) => candidate.groupId === groupId);
          if (!tab) throw new Error("No such group");
          return { id: groupId, windowId: tab.windowId };
        },
        async update() { },
        onRemoved: {
          addListener(listener: TabGroupRemovedListener) {
            tabGroupRemovedListeners.push(listener);
          },
        },
      },
      downloads: { async search() { return clone(completedDownloads); } },
      notifications: {
        async create(notificationId: string, options: Record<string, unknown>) {
          shownNotifications.set(notificationId, clone(options));
          return notificationId;
        },
        async clear(notificationId: string) {
          return shownNotifications.delete(notificationId);
        },
        async getAll() {
          return Object.fromEntries([...shownNotifications.keys()].map((notificationId) => [notificationId, true]));
        },
        onClicked: {
          addListener(listener: (notificationId: string) => void) {
            notificationClickListeners.push(listener);
          },
        },
      },
      alarms: {
        create(name: string, options: { when: number }) {
          alarmCreates.push({ name, when: options.when });
        },
        async clear(name: string) {
          alarmClears.push(name);
          return true;
        },
        onAlarm: {
          addListener(listener: AlarmListener) {
            alarmListeners.push(listener);
          },
        },
      },
      action: {
        async setBadgeText() { },
        async setBadgeBackgroundColor() { },
        async openPopup() { },
      },
      permissions: {
        async contains() { return automationPermission; },
        async request(request: Record<string, unknown>) {
          permissionRequests.push(clone(request));
          automationPermission = permissionRequestResult;
          return permissionRequestResult;
        },
        onAdded: {
          addListener(listener: PermissionAddedListener) {
            permissionAddedListeners.push(listener);
          },
        },
        onRemoved: {
          addListener(listener: PermissionRemovedListener) {
            permissionRemovedListeners.push(listener);
          },
        },
      },
      runtime: {
        id: EXTENSION_ID,
        getManifest() { return { version: "2.0.0" }; },
        getURL(path: string) { return `chrome-extension://${EXTENSION_ID}/${path}`; },
        connectNative() {
          if (!nativePort) throw new Error("native host unavailable");
          return nativePort;
        },
        async sendMessage(message: unknown) {
          if (!isRecord(message)) throw new Error("popup message must be a record");
          return popupRuntimeHandler(message);
        },
        onMessage: {
          addListener(listener: PopupMessageListener) {
            popupMessageListeners.push(listener);
          },
        },
        onStartup: { addListener() { } },
        onInstalled: { addListener() { } },
      },
    },
  });
  resetStateForTest();
}

function enableSessionStorage(): void {
  const data: Record<string, unknown> = {};
  Object.assign(chrome.storage, {
    session: {
      async get(key: string) {
        return Object.hasOwn(data, key) ? { [key]: clone(data[key]) } : {};
      },
      async set(values: Record<string, unknown>) {
        Object.assign(data, clone(values));
      },
      async remove(key: string) {
        delete data[key];
      },
    },
  });
}

async function seedTask(taskId: string, tabIds: number[], groupId = 5): Promise<void> {
  for (const tabId of tabIds) {
    tabStore.set(tabId, {
      id: tabId,
      windowId: 1,
      groupId,
      url: "https://example.test/",
      status: "complete",
    });
  }
  await mutateState((state) => {
    state.tasks[taskId] = {
      taskId,
      name: `Task ${taskId.slice(0, 8)}`,
      groupId,
      tabIds: [...tabIds],
      createdTabIds: [],
      color: "purple",
      state: "working",
      createdAt: 1,
      updatedAt: 1,
    };
  });
}
const NATIVE_CONNECTION_ID = "018f47b8-2f80-7c20-9c77-f8a38c9e6220";

async function sendNativeCommand(
  requestId: string,
  taskId: string,
  method: string,
  params: Record<string, unknown>,
  originPolicy?: NativeOriginPolicy,
): Promise<Record<string, unknown>> {
  const port = nativePort;
  if (!port) throw new Error("native port is unavailable");
  port.receive({
    protocol: "agenttab.native",
    version: 1,
    kind: "command",
    request_id: requestId,
    task_id: taskId,
    connection_id: NATIVE_CONNECTION_ID,
    method,
    params,
    ...(originPolicy === undefined ? {} : { origin_policy: originPolicy }),
  });
  await waitForCondition(() =>
    port.posted.some(
      (message) =>
        message !== null &&
        typeof message === "object" &&
        (message as Record<string, unknown>).kind === "response" &&
        (message as Record<string, unknown>).request_id === requestId,
    ),
  );
  const response = port.posted.findLast(
    (message) =>
      message !== null &&
      typeof message === "object" &&
      (message as Record<string, unknown>).kind === "response" &&
      (message as Record<string, unknown>).request_id === requestId,
  );
  if (!response || typeof response !== "object") throw new Error("native command did not produce a response");
  return response as Record<string, unknown>;
}

async function sendNativeCloseTask(
  requestId: string,
  taskId: string,
): Promise<Record<string, unknown>> {
  const port = nativePort;
  if (!port) throw new Error("native port is unavailable");
  port.receive({
    protocol: "agenttab.native",
    version: 1,
    kind: "close_task",
    request_id: requestId,
    task_id: taskId,
  });
  await waitForCondition(() =>
    port.posted.some(
      (message) =>
        message !== null &&
        typeof message === "object" &&
        (message as Record<string, unknown>).kind === "response" &&
        (message as Record<string, unknown>).request_id === requestId,
    ),
  );
  const response = port.posted.findLast(
    (message) =>
      message !== null &&
      typeof message === "object" &&
      (message as Record<string, unknown>).kind === "response" &&
      (message as Record<string, unknown>).request_id === requestId,
  );
  if (!response || typeof response !== "object") throw new Error("native close_task did not produce a response");
  return response as Record<string, unknown>;
}

async function sendNativeKeep(
  requestId: string, taskId: string, reattachScope: string,
): Promise<Record<string, unknown>> {
  const port = nativePort;
  if (!port) throw new Error("native port is unavailable");
  port.receive({
    protocol: "agenttab.native",
    version: 1,
    kind: "finish_task",
    request_id: requestId,
    task_id: taskId,
    disposition: "keep",
    keep_tab_ids: [],
    reattach_scope: reattachScope,
  });
  let response: Record<string, unknown> | undefined;
  await waitForCondition(() => port.posted.some((message) => {
    if (!isRecord(message) || message.kind !== "response" || message.request_id !== requestId) return false;
    response = message;
    return true;
  }));
  if (!response) throw new Error("native finish_task did not produce a response");
  return response;
}

async function sendPopupMessage(message: unknown, sender: PopupMessageSender = POPUP_SENDER): Promise<unknown> {
  const listener = popupMessageListeners.at(-1);
  if (!listener) throw new Error("popup message listener is unavailable");
  return new Promise((resolve) => {
    let settled = false;
    const keepChannelOpen = listener(message, sender, (response) => {
      settled = true;
      resolve(response);
    });
    if (keepChannelOpen !== true && !settled) resolve(undefined);
  });
}

beforeEach(installChromeMock);

describe("popup background responses", () => {
  test("accepts successful popup response records", async () => {
    let paused = false;
    popupRuntimeHandler = (message) => {
      if (message.kind === "get_ui_state") return popupUiState(paused);
      if (message.kind === "pause") {
        paused = true;
        return { paused: true };
      }
      throw new Error(`unexpected popup message ${String(message.kind)}`);
    };

    const popup = await loadPopup();
    expect(popup.get("automation-detail").textContent).toBe("Agents can open task tabs and act inside them.");
    popup.get("pause").dispatch("click");
    await flushPromiseQueue();

    expect(popup.get("status").textContent).toBe("Paused");
    expect(popup.get("runtime-error").hidden).toBe(true);
  });

  test("persists YOLO mode from the settings toggle", async () => {
    let enabled = false;
    popupRuntimeHandler = (message) => {
      if (message.kind === "get_ui_state") {
        return { ...popupUiState(), skip_commit_review: enabled };
      }
      if (message.kind === "set_skip_commit_review" && typeof message.enabled === "boolean") {
        enabled = message.enabled;
        return { enabled };
      }
      throw new Error(`unexpected popup message ${String(message.kind)}`);
    };

    const popup = await loadPopup();
    const toggle = popup.get("yolo");
    toggle.checked = true;
    toggle.dispatch("change");
    await flushPromiseQueue();

    expect(enabled).toBe(true);
    expect(toggle.checked).toBe(true);
    expect(popup.get("settings-error").hidden).toBe(true);
  });
  test("an attention notice keeps admission available without acknowledgement", async () => {
    let paused = false;
    popupRuntimeHandler = (message) => {
      if (message.kind === "pause") {
        paused = true;
        return { paused };
      }
      if (message.kind !== "get_ui_state") throw new Error("Unexpected popup mutation");
      return {
        ...popupUiState(),
        paused,
        notices: [{
          notice_id: "notice-fixture", task_id: TASK_A, tab_id: 100,
          prompt: "Complete the step, then tell the agent in chat.", status: "open",
          started_at_ms: Date.now(), expires_at_ms: Date.now() + 300_000,
        }],
      };
    };
    const popup = await loadPopup();
    expect(popup.get("status").textContent).toBe("Needs your attention");
    expect(popup.get("automation-detail").textContent).toBe("Agents keep working while you finish the step above.");
    expect(popup.get("pause").disabled).toBe(false);
    popup.get("pause").dispatch("click");
    await flushPromiseQueue();
    expect(popup.get("status").textContent).toBe("Paused");
    expect(popup.get("automation-detail").textContent).toBe("Queued agent work is refused. Work already dispatched still finishes.");
    expect(popup.get("handoff").hidden).toBe(false);
  });

  test("displays background error records through the popup guard", async () => {
    popupRuntimeHandler = (message) => {
      if (message.kind === "get_ui_state") return popupUiState();
      if (message.kind === "pause") return { error: "Native host disconnected." };
      throw new Error(`unexpected popup message ${String(message.kind)}`);
    };

    const popup = await loadPopup();
    popup.get("pause").dispatch("click");
    await flushPromiseQueue();

    expect(popup.get("runtime-error").hidden).toBe(false);
    expect(popup.get("runtime-error").textContent).toBe("Native host disconnected.");
  });

  test("developer-off sends the developer-mode disable message", async () => {
    const messages: Array<Record<string, unknown>> = [];
    popupRuntimeHandler = (message) => {
      messages.push(message);
      if (message.kind === "get_ui_state") return { ...popupUiState(), developer_mode: true };
      if (message.kind === "developer_mode") return { enabled: false };
      throw new Error(`unexpected popup message ${String(message.kind)}`);
    };

    const popup = await loadPopup();
    expect(popup.get("developer").hidden).toBe(false);
    popup.get("developer-off").dispatch("click");
    await flushPromiseQueue();

    expect(messages).toContainEqual({ kind: "developer_mode", enabled: false });
    expect(popup.get("runtime-error").hidden).toBe(true);
  });

  test("rejects a pointer change while a popup action is in flight", async () => {
    const messages: Array<Record<string, unknown>> = [];
    let stateCalls = 0;
    const gate = Promise.withResolvers<void>();
    popupRuntimeHandler = (message) => {
      messages.push(message);
      if (message.kind !== "get_ui_state") return { enabled: true };
      stateCalls += 1;
      return stateCalls === 1 ? popupUiState() : gate.promise.then(() => popupUiState());
    };

    const popup = await loadPopup();
    const pointer = popup.get("pointer");
    pointer.checked = true;
    pointer.dispatch("change");
    await flushPromiseQueue();
    expect(messages).toContainEqual({ kind: "set_pointer", enabled: true });

    pointer.checked = false;
    pointer.dispatch("change");
    await flushPromiseQueue();
    expect(pointer.checked).toBe(true);
    expect(messages.filter((message) => message.kind === "set_pointer")).toHaveLength(1);
    expect(popup.get("settings-error").hidden).toBe(true);

    gate.resolve();
    await flushPromiseQueue();
    expect(pointer.checked).toBe(false);
  });

  test("turning YOLO mode off sends the setting and reflects reloaded state", async () => {
    let skip = true;
    const messages: Array<Record<string, unknown>> = [];
    popupRuntimeHandler = (message) => {
      if (message.kind === "set_skip_commit_review") {
        messages.push(message);
        skip = message.enabled === true;
        return { enabled: skip };
      }
      if (message.kind === "get_ui_state") return { ...popupUiState(), skip_commit_review: skip };
      throw new Error(`unexpected popup message ${String(message.kind)}`);
    };

    const popup = await loadPopup();
    expect(popup.get("yolo").checked).toBe(true);
    popup.get("yolo").checked = false;
    popup.get("yolo").dispatch("change");
    await flushPromiseQueue();

    expect(messages).toContainEqual({ kind: "set_skip_commit_review", enabled: false });
    expect(popup.get("yolo").checked).toBe(false);
    expect(popup.get("settings-error").hidden).toBe(true);
  });
});

describe("native protocol", () => {
  test("accepts only strict versioned Core commands", () => {
    const command = parseCommand({
      protocol: "agenttab.native",
      version: 1,
      kind: "command",
      request_id: "018f47b8-2f80-7c20-9c77-f8a38c9e621d",
      task_id: "018f47b8-2f80-7c20-9c77-f8a38c9e621e",
      connection_id: "018f47b8-2f80-7c20-9c77-f8a38c9e621f",
      method: "browser_tabs",
      params: {},
    });
    expect(command.method).toBe("browser_tabs");
    expect(() => parseCommand({ ...command, extra: true })).toThrow("unknown fields");
    expect(() => parseCommand({ ...command, version: 2 })).toThrow("mismatch");
    expect(() => parseCommand({ ...command, task_id: "not-a-uuid" })).toThrow("UUIDs");
    expect(parseCommand({
      ...command,
      origin_policy: {
        tab_id: 42,
        allowed_origins: ["https://example.test"],
        denied_origins: ["*.blocked.test"],
      },
    }).origin_policy).toEqual({
      tab_id: 42,
      allowed_origins: ["https://example.test"],
      denied_origins: ["*.blocked.test"],
    });
    expect(() => parseCommand({
      ...command,
      origin_policy: {
        tab_id: 42,
        allowed_origins: [""],
        denied_origins: [],
      },
    })).toThrow("non-empty strings");
  });

  test("accepts only background creation for a dedicated task window", () => {
    const command = {
      protocol: "agenttab.native",
      version: 1,
      kind: "command",
      request_id: "018f47b8-2f80-7c20-9c77-f8a38c9e621d",
      task_id: TASK_A,
      connection_id: NATIVE_CONNECTION_ID,
      method: "browser_open",
      params: {
        mode: "create",
        url: "https://example.test/workspace",
        placement: "new_window",
        background: true,
      },
    };

    expect(parseCommand(command).params).toEqual(command.params);
    expect(() => parseCommand({
      ...command,
      params: { ...command.params, background: false },
    })).toThrow("background must be true");
    expect(() => parseCommand({
      ...command,
      params: { ...command.params, placement: "unowned_window" },
    })).toThrow("placement must be task or new_window");
  });

  test("validates bounded screenshot encoding parameters", () => {
    const command = {
      protocol: "agenttab.native",
      version: 1,
      kind: "command",
      request_id: "018f47b8-2f80-7c20-9c77-f8a38c9e621d",
      task_id: TASK_A,
      connection_id: NATIVE_CONNECTION_ID,
      method: "browser_snapshot",
      params: {
        tab_id: 42,
        mode: "screenshot",
        format: "webp",
        quality: 72,
        max_width: 1280,
        max_height: 720,
        max_bytes: 500_000,
      },
    };

    expect(parseCommand(command).params).toEqual(command.params);
    expect(() => parseCommand({
      ...command,
      params: { ...command.params, format: "png", quality: 72 },
    })).toThrow("quality requires format jpeg or webp");
    expect(() => parseCommand({
      ...command,
      params: { ...command.params, max_bytes: 750_001 },
    })).toThrow("max_bytes must be between 1 and 750000");
    expect(() => parseCommand({
      ...command,
      params: { ...command.params, selector: "main", full_page: true },
    })).toThrow("screenshot cannot combine selector and full_page");
    expect(() => parseCommand({
      ...command,
      params: { tab_id: 42, mode: "html", max_bytes: 1_000_001 },
    })).toThrow("max_bytes must be between 1 and 1000000");
  });

  test("accepts last-match snapshots and selector-addressed uploads", () => {
    const envelope = {
      protocol: "agenttab.native",
      version: 1,
      kind: "command",
      request_id: "018f47b8-2f80-7c20-9c77-f8a38c9e621d",
      task_id: TASK_A,
      connection_id: "018f47b8-2f80-7c20-9c77-f8a38c9e621f",
    };
    expect(parseCommand({
      ...envelope,
      method: "browser_snapshot",
      params: {
        tab_id: 42,
        mode: "html",
        selector: '[data-message-author-role="assistant"]',
        match: "last",
      },
    }).params).toMatchObject({ match: "last" });
    expect(parseCommand({
      ...envelope,
      method: "agenttab.close",
      params: {},
    }).method).toBe("agenttab.close");
    const upload = {
      ...envelope,
      method: "browser_act",
      params: {
        tab_id: 42,
        expected_page_revision: 1,
        actions: [{ kind: "upload_file", selector: 'input[type="file"]', files: ["/tmp/a.png"] }],
      },
    };
    expect(parseCommand(upload).params).toEqual(upload.params);
    expect(() => parseCommand({
      ...upload,
      params: {
        ...upload.params,
        actions: [{
          kind: "upload_file",
          ref: "opaque-ref",
          selector: 'input[type="file"]',
          files: ["/tmp/a.png"],
        }],
      },
    })).toThrow("exactly one of ref or selector");
    expect(() => parseCommand({
      ...upload,
      params: {
        ...upload.params,
        actions: [{ kind: "upload_file", files: ["/tmp/a.png"] }],
      },
    })).toThrow("exactly one of ref or selector");
  });

  test("accepts selector-addressed click, type, and fill actions", () => {
    const envelope = {
      protocol: "agenttab.native",
      version: 1,
      kind: "command",
      request_id: "018f47b8-2f80-7c20-9c77-f8a38c9e621d",
      task_id: "018f47b8-2f80-7c20-9c77-f8a38c9e621e",
      connection_id: "018f47b8-2f80-7c20-9c77-f8a38c9e621f",
      method: "browser_act",
      params: {
        tab_id: 42,
        expected_page_revision: 1,
        actions: [
          { kind: "click", selector: "button.submit" },
          { kind: "type", selector: "input.search", text: "query" },
          { kind: "fill", selector: "input.email", text: "user@example.com" },
        ],
      },
    };
    expect(parseCommand(envelope).params).toEqual(envelope.params);

    // Both ref and selector
    expect(() => parseCommand({
      ...envelope,
      params: { ...envelope.params, actions: [{ kind: "click", ref: "e1", selector: "button" }] },
    })).toThrow("click requires exactly one of ref or selector");
    expect(() => parseCommand({
      ...envelope,
      params: { ...envelope.params, actions: [{ kind: "type", ref: "e1", selector: "input", text: "hi" }] },
    })).toThrow("type requires exactly one of ref or selector");
    expect(() => parseCommand({
      ...envelope,
      params: { ...envelope.params, actions: [{ kind: "fill", ref: "e1", selector: "input", text: "hi" }] },
    })).toThrow("fill requires exactly one of ref or selector");

    // Missing both ref and selector
    expect(() => parseCommand({
      ...envelope,
      params: { ...envelope.params, actions: [{ kind: "click" }] },
    })).toThrow("click requires exactly one of ref or selector");
    expect(() => parseCommand({
      ...envelope,
      params: { ...envelope.params, actions: [{ kind: "type", text: "hi" }] },
    })).toThrow("type requires exactly one of ref or selector");
    expect(() => parseCommand({
      ...envelope,
      params: { ...envelope.params, actions: [{ kind: "fill", text: "hi" }] },
    })).toThrow("fill requires exactly one of ref or selector");
  });

  test("rejects removed focus actions", () => {
    const command = {
      protocol: "agenttab.native",
      version: 1,
      kind: "command",
      request_id: "018f47b8-2f80-7c20-9c77-f8a38c9e621d",
      task_id: "018f47b8-2f80-7c20-9c77-f8a38c9e621e",
      connection_id: "018f47b8-2f80-7c20-9c77-f8a38c9e621f",
      method: "browser_act",
      params: {
        tab_id: 42,
        expected_page_revision: 1,
        actions: [{ kind: "dialog", decision: "accept" }],
      },
    };
    expect(() => parseCommand({
      ...command,
      params: { ...command.params, actions: [{ kind: "focus" }] },
    })).toThrow();
  });

  test("accepts only the strict native close_task lifecycle command", () => {
    const closeTask = parseInboundNativeMessage({
      protocol: "agenttab.native",
      version: 1,
      kind: "close_task",
      request_id: "018f47b8-2f80-7c20-9c77-f8a38c9e621d",
      task_id: TASK_A,
    });
    expect(closeTask).toMatchObject({ kind: "close_task", task_id: TASK_A });
    expect(() => parseInboundNativeMessage({
      protocol: "agenttab.native",
      version: 1,
      kind: "close_task",
      request_id: "018f47b8-2f80-7c20-9c77-f8a38c9e621d",
      task_id: TASK_A,
      connection_id: NATIVE_CONNECTION_ID,
    })).toThrow("unknown fields");
  });
});

describe("automation route classification", () => {
  test("reserves browser-restricted origins for tab lifecycle controls", () => {
    for (const url of [
      "chrome://settings/",
      "chrome-extension://abcdefghijklmnop/options.html",
      "devtools://devtools/bundled/inspector.html",
      "https://chromewebstore.google.com/detail/example",
      "https://chrome.google.com/webstore/devconsole/example",
    ]) {
      expect(automationRoute(url)).toBe("tab_only");
    }
    expect(automationRoute("https://example.test/workspace")).toBe("full");
    expect(normalizeRestrictedOriginError(
      new Error("Cannot access a chrome:// URL"),
      "capture a text snapshot",
    )).toMatchObject({
      code: "browser_restricted_origin",
      outcome: "not_started",
    });
  });
});

describe("mutation scheduler", () => {
  test("serializes one tab while allowing another tab to progress", async () => {
    const scheduler = new MutationScheduler();
    const firstGate = Promise.withResolvers<void>();
    const order: string[] = [];
    const first = scheduler.enqueueTab("task-a", 1, async () => {
      order.push("first-start");
      await firstGate.promise;
      order.push("first-end");
    });
    const second = scheduler.enqueueTab("task-a", 1, async () => { order.push("second"); });
    const other = scheduler.enqueueTab("task-b", 2, async () => { order.push("other"); });
    await other;
    expect(order).toEqual(["first-start", "other"]);
    firstGate.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(["first-start", "other", "first-end", "second"]);
  });

  test("global mutations exclude tab writers admitted on either side", async () => {
    const scheduler = new MutationScheduler();
    const firstGate = Promise.withResolvers<void>();
    const firstStarted = Promise.withResolvers<void>();
    const order: string[] = [];
    const first = scheduler.enqueueTab("task-a", 1, async () => {
      order.push("tab-start");
      firstStarted.resolve();
      await firstGate.promise;
      order.push("tab-end");
    });
    const global = scheduler.enqueueGlobal(async () => {
      order.push("global");
    });
    const later = scheduler.enqueueTab("task-b", 2, async () => {
      order.push("later-tab");
    });

    await firstStarted.promise;
    expect(order).toEqual(["tab-start"]);
    firstGate.resolve();
    await Promise.all([first, global, later]);
    expect(order).toEqual(["tab-start", "tab-end", "global", "later-tab"]);
  });

  test("holds an observation behind its tab writer without blocking another tab", async () => {
    const scheduler = new MutationScheduler();
    const writerGate = Promise.withResolvers<void>();
    const writerStarted = Promise.withResolvers<void>();
    const order: string[] = [];
    const writer = scheduler.enqueueTab(TASK_A, 41, async () => {
      order.push("writer-start");
      writerStarted.resolve();
      await writerGate.promise;
      order.push("writer-end");
    });
    const sameTabRead = scheduler.readAfterWrites(41, async () => {
      order.push("same-tab-read");
    });
    const otherTabRead = scheduler.readAfterWrites(42, async () => {
      order.push("other-tab-read");
    });

    await writerStarted.promise;
    await otherTabRead;
    expect(order).toEqual(["writer-start", "other-tab-read"]);

    writerGate.resolve();
    await Promise.all([writer, sameTabRead]);
    expect(order).toEqual(["writer-start", "other-tab-read", "writer-end", "same-tab-read"]);
  });

  test("prunes idle tab generations and invalidation reasons", async () => {
    const scheduler = new MutationScheduler();
    const internal = scheduler as unknown as {
      generations: Map<number, number>;
      generationReasons: Map<number, { code: string; message: string }>;
    };

    scheduler.invalidateTab(404);
    expect(internal.generations.size).toBe(0);
    expect(internal.generationReasons.size).toBe(0);

    const activeGate = Promise.withResolvers<void>();
    const activeStarted = Promise.withResolvers<void>();
    const active = scheduler.enqueueTab(TASK_A, 41, async () => {
      activeStarted.resolve();
      await activeGate.promise;
    });
    const stale = scheduler.enqueueTab(TASK_A, 41, async () => "must not run");
    const staleOutcome = stale.then(
      () => null,
      (error: unknown) => error,
    );
    await activeStarted.promise;

    scheduler.invalidateTab(41);
    expect(internal.generations.get(41)).toBe(1);
    expect(internal.generationReasons.get(41)?.code).toBe("stale_revision");

    activeGate.resolve();
    await active;
    expect(await staleOutcome).toMatchObject({ code: "stale_revision" });
    await flushPromiseQueue();
    expect(internal.generations.size).toBe(0);
    expect(internal.generationReasons.size).toBe(0);
  });

  test("navigation rejects an admitted mutation before it starts", async () => {
    const scheduler = new MutationScheduler();
    const firstGate = Promise.withResolvers<void>();
    const firstStarted = Promise.withResolvers<void>();
    const first = scheduler.enqueueTab("task-a", 4, () => {
      firstStarted.resolve();
      return firstGate.promise;
    });
    const stale = scheduler.enqueueTab("task-a", 4, async () => "should not run");
    const staleOutcome = stale.then(
      () => null,
      (error: unknown) => error,
    );
    await firstStarted.promise;
    scheduler.invalidateTab(4);
    firstGate.resolve();
    await first;
    expect(await staleOutcome).toMatchObject({ code: "stale_revision" });
  });

  test("pause lets the active write finish and rejects queued and new writes", async () => {
    const scheduler = new MutationScheduler();
    const activeGate = Promise.withResolvers<void>();
    const activeStarted = Promise.withResolvers<void>();
    const active = scheduler.enqueueTab(TASK_A, 4, async () => {
      activeStarted.resolve();
      await activeGate.promise;
      return "finished";
    });
    const queued = scheduler.enqueueTab(TASK_A, 4, async () => "must not run");
    const queuedOutcome = queued.then(
      () => null,
      (error: unknown) => error,
    );
    await activeStarted.promise;

    const paused = scheduler.pause();
    await expect(scheduler.enqueueTab(TASK_B, 5, async () => "must not run")).rejects.toMatchObject({
      code: "paused",
    });
    activeGate.resolve();

    expect(await active).toBe("finished");
    await paused;
    expect(await queuedOutcome).toMatchObject({ code: "paused" });
    expect(scheduler.isAccepting()).toBe(false);
  });

  test("permission revocation rejects an admitted queued tabs action before it can run", async () => {
    const scheduler = new MutationScheduler();
    const activeGate = Promise.withResolvers<void>();
    const activeStarted = Promise.withResolvers<void>();
    let queriedTabs = false;
    const active = scheduler.enqueueTab(TASK_A, 4, async () => {
      activeStarted.resolve();
      await activeGate.promise;
    });
    const queuedTabs = scheduler.enqueueGlobal(async () => {
      queriedTabs = true;
      await chrome.tabs.query({});
    });
    await activeStarted.promise;

    scheduler.revokePermissions();
    activeGate.resolve();
    await active;

    await expect(queuedTabs).rejects.toMatchObject({
      code: "permissions_required",
    });
    expect(queriedTabs).toBe(false);
  });

  test("restoring permissions does not bypass pause or disconnect", async () => {
    const scheduler = new MutationScheduler();

    await scheduler.pause();
    scheduler.revokePermissions();
    scheduler.restorePermissions();
    await expect(scheduler.enqueueGlobal(async () => "must not run")).rejects.toMatchObject({
      code: "paused",
    });

    scheduler.resume();
    expect(await scheduler.enqueueGlobal(async () => "resumed")).toBe("resumed");

    scheduler.disconnect();
    scheduler.revokePermissions();
    scheduler.restorePermissions();
    await expect(scheduler.enqueueGlobal(async () => "must not run")).rejects.toMatchObject({
      code: "paused",
      message: "AgentTab connection is unavailable",
    });
  });

  test("reapplying an unpaused initial state recovers a partial startup attempt", () => {
    const scheduler = new MutationScheduler();
    scheduler.setInitialPaused(true);
    expect(scheduler.isAccepting()).toBe(false);

    scheduler.setInitialPaused(false);
    expect(scheduler.isAccepting()).toBe(true);

    scheduler.revokePermissions();
    scheduler.setInitialPaused(false);
    expect(scheduler.isAccepting()).toBe(false);
    scheduler.restorePermissions();
    expect(scheduler.isAccepting()).toBe(true);
  });
});

describe("durable extension state", () => {
  test("migrates legacy task ownership and verifies the persisted replacement", async () => {
    persisted[LEGACY_TASKS_KEY] = {
      "018f47b8-2f80-7c20-9c77-f8a38c9e621e": {
        name: "Imported task",
        groupId: 9,
        tabIds: [41],
        color: "cyan",
        state: "working",
      },
    };
    persisted[LEGACY_PREFERENCES_KEY] = { showAgentPointer: false };
    const state = await readState();
    expect(Object.values(state.tasks)[0]).toMatchObject({ groupId: 9, tabIds: [41], legacyImported: true });
    expect(state.showAgentPointer).toBe(false);
    expect(persisted[STATE_KEY]).toBeDefined();
    expect(persisted[LEGACY_TASKS_KEY]).toBeUndefined();
    expect(persisted[LEGACY_PREFERENCES_KEY]).toBeUndefined();
    expect(storageSetCount).toBe(1);
    expect(storageGetCount).toBe(3);
    expect(storageRemoveCount).toBe(1);
  });

  test("enables direct consequential actions by default and preserves an explicit opt-out", async () => {
    expect((await readState()).skipCommitReview).toBe(true);
    await mutateState((state) => {
      state.skipCommitReview = false;
    });
    resetStateForTest();
    expect((await readState()).skipCommitReview).toBe(false);
  });

  test("skips no-op persistence and avoids hot-path write verification reads", async () => {
    await readState();
    const initialGets = storageGetCount;
    const initialSets = storageSetCount;

    await mutateState(() => undefined);
    expect(storageGetCount).toBe(initialGets);
    expect(storageSetCount).toBe(initialSets);

    await mutateState((state) => {
      state.showAgentPointer = false;
    });
    expect(storageGetCount).toBe(initialGets);
    expect(storageSetCount).toBe(initialSets + 1);

    resetStateForTest();
    expect((await readState()).showAgentPointer).toBe(false);
    expect(storageGetCount).toBe(initialGets + 1);
  });

  test("accepts normalized persisted object-key order after restart", async () => {
    normalizeStoredObjectKeys = true;
    await mutateState((state) => {
      state.tasks[TASK_A] = {
        taskId: TASK_A,
        name: "Key-order-safe task",
        groupId: 9,
        tabIds: [41],
        createdTabIds: [41],
        color: "cyan",
        state: "working",
        createdAt: 1,
        updatedAt: 2,
      };
    });
    resetStateForTest();

    expect((await readState()).tasks[TASK_A]).toMatchObject({
      name: "Key-order-safe task",
      groupId: 9,
      tabIds: [41],
    });
  });

  test("sanitizes legacy createdTabIds that outlived task membership instead of failing startup", async () => {
    const base = await readState();
    base.tasks[TASK_A] = {
      taskId: TASK_A,
      name: "Legacy ledger task",
      groupId: null,
      tabIds: [],
      createdTabIds: [77, 77],
      color: "pink",
      state: "working",
      createdAt: 1,
      updatedAt: 2,
    };
    persisted[STATE_KEY] = JSON.parse(JSON.stringify(base));
    resetStateForTest();

    const restored = await readState();
    expect(restored.tasks[TASK_A]).toMatchObject({ tabIds: [], createdTabIds: [] });
  });

  test("still rejects malformed persisted state during startup", async () => {
    await readState();
    persisted[STATE_KEY] = { schemaVersion: 1, paused: "not-a-boolean" };
    resetStateForTest();

    await expect(readState()).rejects.toThrow("Persisted AgentTab state is malformed");
  });
});

describe("page revision monotonicity", () => {
  test("persists the revision floor across service-worker restarts", async () => {
    await mutateState((state) => {
      state.revisions["5"] = { floor: 10, current: 10, documentId: "document-a", loaderId: "loader-a" };
    });
    resetStateForTest();

    const restored = new RevisionTracker();
    expect(await restored.ensure(5)).toBe(10);
    expect(await restored.observeDocument(5, "document-a", "loader-a")).toBe(10);
    expect(await restored.observeDocument(5, "document-b", "loader-b")).toBe(11);

    resetStateForTest();
    expect(await new RevisionTracker().ensure(5)).toBe(11);
    expect((await readState()).revisions["5"]).toMatchObject({ floor: 11, current: 11 });
  });

  test("rejects an old page revision after navigation", async () => {
    const revisions = new RevisionTracker();
    const original = await revisions.ensure(6);
    expect(await revisions.markNavigation(6)).toBe(original + 1);
    await expect(revisions.assertExpected(6, original)).rejects.toMatchObject({
      code: "stale_revision",
      currentPageRevision: original + 1,
    });
  });

  test("does not persist unchanged revision observations", async () => {
    const revisions = new RevisionTracker();
    expect(await revisions.observeDocument(7, "document-a", "loader-a")).toBe(1);
    const initialGets = storageGetCount;
    const initialSets = storageSetCount;

    expect(await revisions.ensure(7)).toBe(1);
    expect(await revisions.observeDocument(7, "document-a", "loader-a")).toBe(1);
    expect(await revisions.observeDocument(7, "document-a", "loader-a")).toBe(1);
    expect(storageGetCount).toBe(initialGets);
    expect(storageSetCount).toBe(initialSets);

    expect(await revisions.markNavigation(7)).toBe(2);
    expect(storageGetCount).toBe(initialGets);
    expect(storageSetCount).toBe(initialSets + 1);
  });

  test("keeps a snapshot revision stable until Chrome reports a new document", async () => {
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const first = await runtime.snapshot(TASK_A, 61, { mode: "accessibility" });
    const second = await runtime.snapshot(TASK_A, 61, { mode: "accessibility" });

    expect(first.page_revision).toBe(1);
    expect(second.page_revision).toBe(1);
    expect((await readState()).revisions["61"]).toMatchObject({ floor: 1, current: 1 });
    await runtime.detach(61);
  });

  test("refuses an upload that becomes ambiguous between staging and Commit", async () => {
    await mutateState((state) => { state.skipCommitReview = false; });
    tabStore.set(65, {
      id: 65,
      windowId: 1,
      groupId: -1,
      url: "https://example.test/",
      status: "complete",
    });
    let selectorResolutions = 0;
    debuggerCommandOverride = (method) => {
      if (method === "DOM.querySelectorAll") {
        selectorResolutions += 1;
        return { nodeIds: selectorResolutions === 1 ? [77] : [77, 78] };
      }
      if (method === "DOM.describeNode") return { node: { backendNodeId: 88 } };
      if (method === "Runtime.callFunctionOn") {
        return { result: { value: { tag: "INPUT", type: "file", text: "Choose file" } } };
      }
      return undefined;
    };
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );
    const execution = await runtime.act(TASK_A, 65, 1, [{
      kind: "upload_file",
      selector: 'input[type="file"]',
      files: ["/tmp/a.png"],
    }]);
    expect(execution.staged).toBeDefined();

    await expect(runtime.commit(TASK_A, {
      native_token: execution.staged?.native_token,
    })).rejects.toMatchObject({ code: "staged_commit_mismatch" });
    expect(debuggerCommands.some((command) => command.method === "DOM.setFileInputFiles")).toBe(false);
    await runtime.detach(65);
  });

  test("selector actions reject ambiguous and missing element targets", async () => {
    tabStore.set(70, {
      id: 70,
      windowId: 1,
      groupId: -1,
      url: "https://example.test/",
      status: "complete",
    });
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );

    // Ambiguous selector (matches >1 elements)
    debuggerCommandOverride = (method) => {
      if (method === "DOM.querySelectorAll") return { nodeIds: [101, 102] };
      return undefined;
    };
    await expect(runtime.act(TASK_A, 70, 1, [{
      kind: "click",
      selector: "button.duplicate",
    }])).rejects.toMatchObject({
      code: "ambiguous_selector",
    });

    // Missing selector (matches 0 elements)
    debuggerCommandOverride = (method) => {
      if (method === "DOM.querySelectorAll") return { nodeIds: [] };
      return undefined;
    };
    await expect(runtime.act(TASK_A, 70, 1, [{
      kind: "click",
      selector: "#not-found",
    }])).rejects.toMatchObject({
      code: "selector_not_found",
    });

    await runtime.detach(70);
  });

  test("selector actions reject sensitive fields and stage consequential controls with replacement check", async () => {
    await mutateState((state) => { state.skipCommitReview = false; });
    tabStore.set(71, {
      id: 71,
      windowId: 1,
      groupId: -1,
      url: "https://example.test/",
      status: "complete",
    });
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );

    // 1. Sensitive field via selector is rejected
    debuggerCommandOverride = (method) => {
      if (method === "DOM.querySelectorAll") return { nodeIds: [80] };
      if (method === "DOM.describeNode") return { node: { backendNodeId: 880 } };
      if (method === "Runtime.callFunctionOn") {
        return { result: { value: { agenttab_sensitive_field: true } } };
      }
      return undefined;
    };
    await expect(runtime.act(TASK_A, 71, 1, [{
      kind: "fill",
      selector: 'input[name="password"]',
      text: "secret123",
    }])).rejects.toMatchObject({
      code: "sensitive_field_requires_handoff",
    });

    // 2. Consequential control via selector stages for commit review
    let currentBackendNodeId = 881;
    debuggerCommandOverride = (method) => {
      if (method === "DOM.querySelectorAll") return { nodeIds: [81] };
      if (method === "DOM.describeNode") return { node: { backendNodeId: currentBackendNodeId } };
      if (method === "Runtime.callFunctionOn") {
        return {
          result: {
            value: {
              tag: "BUTTON",
              role: "button",
              text: "Place order now",
            },
          },
        };
      }
      return undefined;
    };

    const execution = await runtime.act(TASK_A, 71, 1, [{
      kind: "click",
      selector: "button.checkout",
    }]);
    expect(execution.staged).toBeDefined();
    expect(execution.staged?.effect).toContain("Place order");
    expect(execution.staged?.preview).toMatchObject({
      kind: "click",
      selector: "button.checkout",
    });

    // 3. If target is replaced before commit, commit rejects with staged_commit_mismatch
    currentBackendNodeId = 999; // node was replaced in DOM
    await expect(runtime.commit(TASK_A, {
      native_token: execution.staged?.native_token,
    })).rejects.toMatchObject({
      code: "staged_commit_mismatch",
    });
    // Staged commit was cleaned up
    expect((await readState()).stagedCommits[String(execution.staged?.native_token)]).toBeUndefined();

    await runtime.detach(71);
  });

  test("pins resolved backend node id between describe and execution preventing replacement races", async () => {
    tabStore.set(72, {
      id: 72,
      windowId: 1,
      groupId: -1,
      url: "https://example.test/",
      status: "complete",
    });
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );

    let queryCount = 0;
    const executedObjectIds: string[] = [];
    debuggerCommandOverride = (method, params) => {
      if (method === "DOM.querySelectorAll") {
        queryCount++;
        // First query returns node 50; a replacement in DOM would be node 99
        return { nodeIds: [queryCount === 1 ? 50 : 99] };
      }
      if (method === "DOM.describeNode") {
        return { node: { backendNodeId: params.nodeId === 50 ? 500 : 990 } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: `obj-${params.backendNodeId}` } };
      }
      if (method === "Runtime.callFunctionOn") {
        executedObjectIds.push(String(params.objectId));
        return { result: { value: { role: "button", text: "Submit" } } };
      }
      return undefined;
    };

    // 1. Selector is resolved once; same backendNodeId is classified and executed
    await runtime.act(TASK_A, 72, 1, [{
      kind: "click",
      selector: "button.submit",
    }]);
    expect(queryCount).toBe(1);
    // Classification, the agent pointer cue, and execution all bind the pinned node.
    expect(executedObjectIds).toContain("obj-500");
    expect(new Set(executedObjectIds)).toEqual(new Set(["obj-500"]));

    // 2. If node is removed between describe and execution, DOM.resolveNode fails with stale_ref
    let describedOnce = false;
    debuggerCommandOverride = (method, params) => {
      if (method === "DOM.querySelectorAll") return { nodeIds: [51] };
      if (method === "DOM.describeNode") return { node: { backendNodeId: 510 } };
      if (method === "DOM.resolveNode") {
        // First resolveNode during consequence classification succeeds
        if (!describedOnce) {
          describedOnce = true;
          return { object: { objectId: "obj-510" } };
        }
        // Node removed from DOM before execution
        return {};
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { value: { role: "button", text: "Submit" } } };
      }
      return undefined;
    };

    await expect(runtime.act(TASK_A, 72, 1, [{
      kind: "click",
      selector: "button.replaced",
    }])).rejects.toMatchObject({
      code: "stale_ref",
    });

    await runtime.detach(72);
  });

  test("filters AX role and accessible name before the node budget and preserves actionable refs", async () => {
    const axNode = (id: number, role: string, name: string, description?: string) => ({
      nodeId: String(id),
      backendDOMNodeId: id,
      role: { value: role },
      name: { value: name },
      ...(description !== undefined ? { description: { value: description } } : {}),
    });
    const nodes = [
      axNode(1, "RootWebArea", "Inbox"),
      ...Array.from({ length: 80 }, (_, index) => axNode(index + 10, "generic", `Message ${index}`)),
      axNode(201, "button", "More message options"),
      axNode(202, "BUTTON", "More MESSAGE options for thread"),
      axNode(203, "button", "Archive", "More message options"),
      axNode(204, "link", "More message options"),
      axNode(205, "menuitembutton", "More message options"),
    ];
    debuggerCommandOverride = (method, params) => {
      if (method === "Accessibility.getFullAXTree") return { nodes };
      if (method === "DOM.querySelectorAll") return { nodeIds: [300] };
      if (method === "DOM.describeNode" && params.nodeId === 300) {
        return { node: { backendNodeId: 300, localName: "textarea", attributes: ["placeholder", "Message"] } };
      }
      if (method === "Runtime.callFunctionOn" && String(params.functionDeclaration).includes("const f=this.form")) {
        return { result: { value: { tag: "BUTTON", text: "More message options" } } };
      }
      return undefined;
    };
    const runtime = new StandardBrowserRuntime(new RevisionTracker(), async () => undefined, () => undefined, async () => undefined);
    const query = { role: "BuTtOn", name: "MESSAGE OPTIONS" };
    const snapshot = await runtime.snapshot(TASK_A, 70, { mode: "accessibility", query, max_nodes: 2 });
    const matches = snapshot.nodes as Array<Record<string, unknown>>;
    expect(matches.map((node) => node.name)).toEqual(["More message options", "More MESSAGE options for thread"]);
    expect(snapshot.truncated).toBe(false);
    expect(snapshot.dom_fallback_nodes).toBeUndefined();
    for (const [index, node] of matches.entries()) {
      expect(node.frame_id).toBe("top");
      expect(await targetRefs.lookup(node.ref)).toMatchObject({
        backendNodeId: 201 + index, frameId: "top", tabId: 70, taskId: TASK_A,
      });
    }
    const action = await runtime.act(TASK_A, 70, snapshot.page_revision, [{ kind: "click", ref: matches[0]!.ref }]);
    expect(action.result?.actions).toEqual([{ kind: "click", completed: true }]);
    expect(debuggerCommands.some(({ method, params }) => method === "DOM.resolveNode" && params.backendNodeId === 201)).toBe(true);

    const limited = await runtime.snapshot(TASK_A, 70, { mode: "accessibility", query, max_nodes: 1 });
    expect(limited.nodes).toEqual([expect.objectContaining({
      role: "button", name: "More message options", ref: expect.any(String), frame_id: "top",
    })]);
    expect(limited.truncated).toBe(true);
    const absent = await runtime.snapshot(TASK_A, 70, {
      mode: "accessibility", query: { name: "not present" }, max_nodes: 1,
    });
    expect(absent.nodes).toEqual([]);
    expect(absent.truncated).toBe(false);
    const fallback = await runtime.snapshot(TASK_A, 70, {
      mode: "accessibility", query: { role: "TEXTBOX", name: "message" }, max_nodes: 1,
    });
    expect(fallback.nodes).toEqual([expect.objectContaining({ role: "textbox", name: "Message", dom_fallback: true })]);
    expect(fallback.truncated).toBe(false);
    await runtime.detach(70);
  });

  test("combines an AX query with a frame-scoped root ref without widening the capture", async () => {
    const rootRef = mintedRef(TASK_A, 71, 1, 90);
    debuggerCommandOverride = (method, params) => {
      if (method === "Accessibility.getPartialAXTree") {
        expect(params).toEqual({ backendNodeId: 90, fetchRelatives: true });
        return { nodes: [
          { nodeId: "90", backendDOMNodeId: 90, role: { value: "group" }, name: { value: "Message" } },
          { nodeId: "91", backendDOMNodeId: 91, role: { value: "button" }, name: { value: "More message options" } },
        ] };
      }
      return undefined;
    };
    const runtime = new StandardBrowserRuntime(new RevisionTracker(), async () => undefined, () => undefined, async () => undefined);
    const snapshot = await runtime.snapshot(TASK_A, 71, {
      mode: "accessibility", root_ref: rootRef, frame_id: "top", query: { role: "button", name: "options" }, max_nodes: 1,
    });
    expect(snapshot.nodes).toEqual([expect.objectContaining({ role: "button", name: "More message options", frame_id: "top" })]);
    expect(snapshot.truncated).toBe(false);
    const [node] = snapshot.nodes as Array<Record<string, unknown>>;
    expect(await targetRefs.lookup(node!.ref)).toMatchObject({ backendNodeId: 91, frameId: "top" });
    expect(debuggerCalls).not.toContain("Accessibility.getFullAXTree");
    expect(debuggerCalls).not.toContain("DOM.querySelectorAll");
    await runtime.detach(71);
  });

  test("filters a child-frame AX snapshot and keeps refs bound to that frame", async () => {
    debuggerCommandOverride = (method) => {
      if (method === "Runtime.enable") {
        emitDebuggerEvent(73, "Runtime.executionContextCreated", {
          context: { id: 42, auxData: { frameId: "child" } },
        });
      }
      if (method === "Page.getFrameTree") return { frameTree: {
        frame: { id: "top", loaderId: "loader-default" },
        childFrames: [{ frame: { id: "child", loaderId: "child-loader" } }],
      } };
      if (method === "Runtime.evaluate") return { result: { objectId: "child-document" } };
      if (method === "DOM.requestNode") return { nodeId: 400 };
      if (method === "DOM.describeNode") return { node: { backendNodeId: 400 } };
      if (method === "Accessibility.getFullAXTree") return { nodes: [
        { nodeId: "401", backendDOMNodeId: 401, role: { value: "StaticText" }, name: { value: "Message" } },
        { nodeId: "402", backendDOMNodeId: 402, role: { value: "button" }, name: { value: "More message options" } },
      ] };
      return undefined;
    };
    const runtime = new StandardBrowserRuntime(new RevisionTracker(), async () => undefined, () => undefined, async () => undefined);
    const result = await runtime.snapshot(TASK_A, 73, {
      mode: "accessibility", frame_id: "child", query: { role: "button", name: "options" }, max_nodes: 1,
    });
    expect(result.nodes).toEqual([expect.objectContaining({
      role: "button", name: "More message options", frame_id: "child", ref: expect.any(String),
    })]);
    const [node] = result.nodes as Array<Record<string, unknown>>;
    expect(await targetRefs.lookup(node!.ref)).toMatchObject({
      backendNodeId: 402, frameId: "child", documentId: "child:child-loader:400",
    });
    expect(result.truncated).toBe(false);
    expect(debuggerCommands).toContainEqual({
      method: "Accessibility.getFullAXTree", params: { depth: 50, frameId: "child" },
    });
    await runtime.detach(73);
  });

  test("appends DOM fallback refs for editables missing from the accessibility tree", async () => {
    tabStore.set(66, {
      id: 66,
      windowId: 1,
      groupId: -1,
      url: "https://example.test/",
      status: "complete",
    });
    debuggerCommandOverride = (method, params) => {
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [{
            nodeId: "1",
            backendDOMNodeId: 1,
            role: { value: "WebArea" },
            name: { value: "Example" },
          }],
        };
      }
      if (method === "DOM.querySelectorAll") {
        expect(params.selector).toBe("textarea,input,[contenteditable]");
        return { nodeIds: [11, 12, 13] };
      }
      if (method === "DOM.describeNode") {
        if (params.nodeId === 11) {
          return {
            node: {
              backendNodeId: 110,
              localName: "textarea",
              attributes: ["placeholder", "Message Composer"],
              value: "",
            },
          };
        }
        if (params.nodeId === 12) {
          return { node: { backendNodeId: 1, localName: "input", attributes: ["type", "text"] } };
        }
        if (params.nodeId === 13) {
          return { node: { backendNodeId: 130, localName: "input", attributes: ["type", "checkbox"] } };
        }
      }
      return undefined;
    };
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );

    const result = await runtime.snapshot(TASK_A, 66, { mode: "accessibility" });

    expect(result.nodes).toEqual([
      expect.objectContaining({
        role: "textbox",
        name: "Message Composer",
        dom_fallback: true,
        frame_id: expect.any(String),
      }),
      expect.objectContaining({ role: "WebArea", frame_id: expect.any(String) }),
    ]);
    expect(result.dom_fallback_nodes).toBe(1);
    await runtime.detach(66);
  });

  test("keeps scanning DOM matches for eligible editables beyond filtered ones", async () => {
    tabStore.set(68, {
      id: 68,
      windowId: 1,
      groupId: -1,
      url: "https://example.test/",
      status: "complete",
    });
    const filteredMatches = Array.from({ length: 45 }, (_unused, index) => 1000 + index);
    debuggerCommandOverride = (method, params) => {
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [{
            nodeId: "1",
            backendDOMNodeId: 1,
            role: { value: "WebArea" },
            name: { value: "Example" },
          }],
        };
      }
      if (method === "DOM.querySelectorAll") {
        return { nodeIds: [...filteredMatches, 21] };
      }
      if (method === "DOM.describeNode") {
        if (typeof params.nodeId === "number" && params.nodeId >= 1000) {
          return { node: { backendNodeId: params.nodeId, localName: "input", attributes: ["type", "checkbox"] } };
        }
        if (params.nodeId === 21) {
          return {
            node: { backendNodeId: 210, localName: "textarea", attributes: ["placeholder", "Message"] },
          };
        }
      }
      return undefined;
    };
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );

    const result = await runtime.snapshot(TASK_A, 68, { mode: "accessibility" });

    expect(result.nodes).toEqual([
      expect.objectContaining({ role: "textbox", name: "Message", dom_fallback: true, frame_id: expect.any(String) }),
      expect.objectContaining({ role: "WebArea", frame_id: expect.any(String) }),
    ]);
    expect(result.truncated).toBe(false);
    await runtime.detach(68);
  });

  test("applies the node budget to fallback and accessibility nodes together", async () => {
    tabStore.set(69, {
      id: 69,
      windowId: 1,
      groupId: -1,
      url: "https://example.test/",
      status: "complete",
    });
    debuggerCommandOverride = (method, params) => {
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "1",
              backendDOMNodeId: 1,
              role: { value: "WebArea" },
              name: { value: "Example" },
            },
            {
              nodeId: "2",
              backendDOMNodeId: 2,
              role: { value: "button" },
              name: { value: "Send" },
            },
          ],
        };
      }
      if (method === "DOM.querySelectorAll") return { nodeIds: [31] };
      if (method === "DOM.describeNode" && params.nodeId === 31) {
        return {
          node: { backendNodeId: 310, localName: "textarea", attributes: ["placeholder", "Message"] },
        };
      }
      return undefined;
    };
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );

    const result = await runtime.snapshot(TASK_A, 69, { mode: "accessibility", max_nodes: 2 });

    expect(result.nodes).toEqual([
      expect.objectContaining({ dom_fallback: true, frame_id: expect.any(String) }),
      expect.objectContaining({ role: "WebArea", frame_id: expect.any(String) }),
    ]);
    expect(result.truncated).toBe(true);
    expect(result.dom_fallback_nodes).toBe(1);
    await runtime.detach(69);
  });

  test("fills a DOM fallback ref through the standard fill path", async () => {
    tabStore.set(67, {
      id: 67,
      windowId: 1,
      groupId: -1,
      url: "https://example.test/",
      status: "complete",
    });
    let fillValue: unknown;
    debuggerCommandOverride = (method, params) => {
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [{
            nodeId: "1",
            backendDOMNodeId: 1,
            role: { value: "WebArea" },
            name: { value: "Example" },
          }],
        };
      }
      if (method === "DOM.querySelectorAll") return { nodeIds: [21] };
      if (method === "DOM.describeNode" && params.nodeId === 21) {
        return {
          node: {
            backendNodeId: 210,
            localName: "textarea",
            attributes: ["placeholder", "Message"],
          },
        };
      }
      if (method === "DOM.resolveNode" && params.backendNodeId === 210) {
        return { object: { objectId: "composer-node" } };
      }
      if (method === "Runtime.callFunctionOn" && params.objectId === "composer-node") {
        const declaration = String(params.functionDeclaration);
        if (declaration.includes("const f=this.form")) {
          return { result: { value: { tag: "TEXTAREA", aria_label: "Message" } } };
        }
        const args = params.arguments as Array<{ value?: unknown }> | undefined;
        fillValue = args?.[0]?.value;
        return { result: { value: null } };
      }
      return undefined;
    };
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );
    const snapshot = await runtime.snapshot(TASK_A, 67, { mode: "accessibility" });
    const composerRef = (snapshot.nodes as Array<Record<string, unknown>>)
      .find((node) => node.dom_fallback === true)?.ref;
    expect(typeof composerRef).toBe("string");

    await runtime.act(TASK_A, 67, snapshot.page_revision, [{
      kind: "fill",
      ref: composerRef,
      text: "hello composer",
    }]);

    expect(fillValue).toBe("hello composer");
    await runtime.detach(67);
  });

  test("retries a content match when navigation replaces the probed document", async () => {
    tabStore.set(61, {
      id: 61,
      windowId: 1,
      groupId: -1,
      url: "https://example.test/",
      status: "complete",
    });
    let documentReads = 0;
    debuggerCommandOverride = (method, params) => {
      if (method === "DOM.getDocument") {
        documentReads += 1;
        const backendNodeId = documentReads >= 3 ? 2 : 1;
        return { root: { nodeId: backendNodeId, backendNodeId } };
      }
      if (method === "DOM.querySelectorAll") return { nodeIds: [23] };
      if (method === "DOM.describeNode" && params.nodeId === 23) {
        return { node: { backendNodeId: 230 } };
      }
      if (
        method === "Runtime.callFunctionOn" &&
        String(params.functionDeclaration).includes("getComputedStyle")
      ) {
        return {
          result: {
            value: { connected: true, visible: true, enabled: true, value: "ready" },
          },
        };
      }
      return undefined;
    };
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );

    // The wait resolves as soon as the retried probe matches (about 100 ms unloaded). The deadline
    // only bounds a regression, so it is generous enough that a loaded runner's slower polling
    // cannot expire it before the retries this test proves.
    const result = await runtime.wait(61, {
      condition: { kind: "selector", value: "#ready" },
      timeout_ms: 4_000,
    });

    expect(documentReads).toBeGreaterThanOrEqual(7);
    expect(scriptingCallCount).toBe(0);
    expect(result).toMatchObject({ matched: true, page_revision: 2 });
    await runtime.detach(61);
  });

  test("serializes concurrent attachment and keeps a failed detach recoverable", async () => {
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
    );

    await Promise.all([
      runtime.snapshot(TASK_A, 62, { mode: "accessibility" }),
      runtime.snapshot(TASK_A, 62, { mode: "accessibility" }),
    ]);
    expect(debuggerCalls.filter((call) => call === "attach")).toHaveLength(1);

    debuggerDetachFailures = 1;
    await expect(runtime.detach(62)).rejects.toThrow("debugger detach failed");
    await expect(runtime.detach(62)).resolves.toBeUndefined();
    expect(debuggerCalls.filter((call) => call === "detach")).toHaveLength(2);
  });

  test("waits for a page load already active when network tracking attaches", async () => {
    vi.useFakeTimers();
    try {
      const flushPromiseQueue = async (): Promise<void> => {
        for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
      };
      const advanceTimers = async (milliseconds: number): Promise<void> => {
        for (let elapsed = 0; elapsed < milliseconds; elapsed += 50) {
          vi.advanceTimersByTime(Math.min(50, milliseconds - elapsed));
          await flushPromiseQueue();
        }
        if (milliseconds === 0) {
          vi.advanceTimersByTime(0);
          await flushPromiseQueue();
        }
      };
      let releaseAttach!: () => void;
      debuggerAttachGate = new Promise<void>((resolve) => {
        releaseAttach = resolve;
      });
      debuggerCommandOverride = (method) => {
        if (method === "Network.enable") {
          setTimeout(() => {
            emitDebuggerEvent(61, "Network.requestWillBeSent", { requestId: "racing-enable" });
          }, 0);
        }
        return undefined;
      };
      tabStore.set(61, {
        id: 61,
        windowId: 1,
        groupId: -1,
        url: "https://example.test/",
        status: "loading",
      });
      const runtime = new StandardBrowserRuntime(
        new RevisionTracker(),
        async () => undefined,
        () => undefined,
      );

      emitDebuggerEvent(61, "Network.requestWillBeSent", { requestId: "already-active" });
      let settled = false;
      const waiting = runtime.wait(61, {
        condition: { kind: "network_idle" },
        timeout_ms: 3_000,
      }).then((result) => {
        settled = true;
        return result;
      });
      for (let turn = 0; turn < 20 && !debuggerCalls.includes("attach"); turn += 1) {
        await Promise.resolve();
      }
      expect(debuggerCalls).toContain("attach");
      releaseAttach();
      for (let turn = 0; turn < 20 && !debuggerCalls.includes("Network.enable"); turn += 1) {
        await Promise.resolve();
      }
      expect(debuggerCalls).toContain("Network.enable");
      await advanceTimers(0);
      emitDebuggerEvent(61, "Network.loadingFinished", { requestId: "racing-enable" });

      await advanceTimers(550);
      expect(settled).toBe(false);

      const tab = tabStore.get(61);
      if (!tab) throw new Error("missing task tab");
      tab.status = "complete";
      const completedAt = Date.now();
      emitDebuggerEvent(61, "Network.loadingFinished", { requestId: "already-active" });

      await advanceTimers(450);
      expect(settled).toBe(false);
      for (let elapsed = 0; elapsed < 1_000 && !settled; elapsed += 50) {
        await advanceTimers(50);
      }
      expect(settled).toBe(true);
      await expect(waiting).resolves.toMatchObject({
        tab_id: 61,
        condition: "network_idle",
        matched: true,
      });
      expect(Date.now() - completedAt).toBeGreaterThanOrEqual(500);
      await runtime.detach(61);
    } finally {
      vi.useRealTimers();
    }
  });

  test("retains a partially initialized debugger session until cleanup succeeds", async () => {
    const recorded: number[] = [];
    const forgotten: number[] = [];
    let failEnable = true;
    debuggerCommandOverride = (method) => {
      if (method === "Page.enable" && failEnable) {
        failEnable = false;
        throw new Error("debugger initialization failed");
      }
      return undefined;
    };
    debuggerDetachFailures = 1;
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
      async (tabId) => {
        recorded.push(tabId);
      },
      async (tabId) => {
        forgotten.push(tabId);
      },
    );

    await expect(runtime.snapshot(TASK_A, 63, { mode: "accessibility" })).rejects.toThrow(
      "Debugger initialization and cleanup both failed",
    );
    expect(recorded).toEqual([63]);
    expect(debuggerAttachedTabIds.has(63)).toBe(true);
    expect(forgotten).toEqual([]);

    await runtime.detach(63);
    expect(debuggerAttachedTabIds.has(63)).toBe(false);
    expect(forgotten).toEqual([63]);
    expect(debuggerCalls.filter((call) => call === "detach")).toHaveLength(2);
  });

  test("recovers a persisted debugger candidate after the runtime restarts", async () => {
    debuggerAttachedTabIds.add(64);
    const forgotten: number[] = [];
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
      async () => undefined,
      async (tabId) => {
        forgotten.push(tabId);
      },
    );

    await runtime.scrubForHandoff([64]);

    expect(debuggerAttachedTabIds.has(64)).toBe(false);
    expect(forgotten).toEqual([64]);
    expect(debuggerCalls.filter((call) => call === "detach")).toHaveLength(1);
  });

  test("retains a debugger candidate across external detach and reattachment", async () => {
    const recorded: number[] = [];
    const forgotten: number[] = [];
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
      async (tabId) => {
        recorded.push(tabId);
      },
      async (tabId) => {
        forgotten.push(tabId);
      },
    );

    await runtime.snapshot(TASK_A, 65, { mode: "accessibility" });
    debuggerAttachedTabIds.delete(65);
    emitDebuggerDetach(65);
    await Promise.resolve();

    expect(runtime.debuggerTabIds()).toEqual([65]);
    expect(forgotten).toEqual([]);
    await runtime.snapshot(TASK_A, 65, { mode: "accessibility" });
    expect(recorded).toEqual([65, 65]);
    expect(debuggerCalls.filter((call) => call === "attach")).toHaveLength(2);

    await runtime.detach(65);
    expect(forgotten).toEqual([65]);
  });

  test("reattaches once when Chrome reports a stale debugger session", async () => {
    let detachedFailure = true;
    debuggerCommandOverride = (method) => {
      if (method === "DOM.getDocument" && detachedFailure) {
        detachedFailure = false;
        debuggerAttachedTabIds.delete(65);
        throw new Error("Debugger is not attached to the tab with id: 65");
      }
      return undefined;
    };
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );

    await expect(runtime.snapshot(TASK_A, 65, { mode: "accessibility" })).resolves.toMatchObject({
      tab_id: 65,
      mode: "accessibility",
    });
    expect(debuggerCalls.filter((call) => call === "attach")).toHaveLength(2);

    await runtime.detach(65);
  });

  test("detaches a restored debugger candidate during ownership revocation", async () => {
    debuggerAttachedTabIds.add(66);
    const forgotten: number[] = [];
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
      async () => undefined,
      async (tabId) => {
        forgotten.push(tabId);
      },
    );
    runtime.restoreDebuggerCandidates([66]);

    await runtime.detach(66);

    expect(debuggerAttachedTabIds.has(66)).toBe(false);
    expect(runtime.debuggerTabIds()).toEqual([]);
    expect(forgotten).toEqual([66]);
  });

  test("authorizes every debugger initialization command", async () => {
    let authorizationChecks = 0;
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => {
        authorizationChecks += 1;
        if (authorizationChecks === 5) {
          throw Object.assign(new Error("ownership changed during debugger initialization"), {
            code: "ownership_revoked",
          });
        }
      },
    );

    await expect(runtime.snapshot(TASK_A, 67, { mode: "accessibility" })).rejects.toMatchObject({
      code: "ownership_revoked",
    });

    expect(debuggerCommands.map(({ method }) => method)).toEqual(["Page.enable"]);
    expect(debuggerAttachedTabIds.has(67)).toBe(false);
  });

  test("rejects an accessibility snapshot when the document changes during capture", async () => {
    let frameTreeReads = 0;
    debuggerCommandOverride = (method) => {
      if (method === "Page.getFrameTree") {
        frameTreeReads += 1;
        return {
          frameTree: {
            frame: { loaderId: frameTreeReads === 1 ? "loader-before" : "loader-after" },
          },
        };
      }
      return undefined;
    };
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);

    await expect(runtime.snapshot(TASK_A, 61, { mode: "accessibility" })).rejects.toMatchObject({
      code: "stale_revision",
      currentPageRevision: 2,
    });
    expect((await readState()).revisions["61"]).toMatchObject({ floor: 2, current: 2 });
  });

  test("rejects a full-page screenshot when the document changes during capture", async () => {
    let frameTreeReads = 0;
    debuggerCommandOverride = (method) => {
      if (method === "Page.getFrameTree") {
        frameTreeReads += 1;
        return {
          frameTree: {
            frame: { loaderId: frameTreeReads === 1 ? "loader-before" : "loader-after" },
          },
        };
      }
      if (method === "Page.captureScreenshot") return { data: "captured-stale-page" };
      return undefined;
    };
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);

    await expect(runtime.snapshot(TASK_A, 61, { mode: "screenshot", full_page: true })).rejects.toMatchObject({
      code: "stale_revision",
      currentPageRevision: 2,
    });
    expect(debuggerCalls).toContain("Page.getLayoutMetrics");
    expect(debuggerCalls.filter((call) => call === "Page.captureScreenshot")).toHaveLength(1);
    expect((await readState()).revisions["61"]).toMatchObject({ floor: 2, current: 2 });
  });

  test("passes bounded screenshot encoding and scaling controls to Chrome", async () => {
    debuggerCommandOverride = (method) => {
      if (method === "Page.getLayoutMetrics") {
        return {
          cssVisualViewport: {
            pageX: 10,
            pageY: 20,
            clientWidth: 2000,
            clientHeight: 1000,
          },
        };
      }
      if (method === "Page.captureScreenshot") return { data: "AAAA" };
      return undefined;
    };
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );

    const result = await runtime.snapshot(TASK_A, 62, {
      mode: "screenshot",
      format: "jpeg",
      quality: 68,
      max_width: 1000,
      max_height: 800,
      max_bytes: 10,
    });

    expect(result).toMatchObject({
      mode: "screenshot",
      format: "jpeg",
      media_type: "image/jpeg",
      encoding: "base64",
      data: "AAAA",
      byte_length: 3,
    });
    const capture = debuggerCommands.find((command) => command.method === "Page.captureScreenshot");
    expect(capture?.params).toMatchObject({
      format: "jpeg",
      quality: 68,
      clip: { x: 10, y: 20, width: 2000, height: 1000, scale: 0.5 },
    });
  });

  test("returns a small actionable error before an oversized screenshot reaches Core", async () => {
    debuggerCommandOverride = (method) => {
      if (method === "Page.captureScreenshot") return { data: "A".repeat(1_000_004) };
      return undefined;
    };
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );

    await expect(runtime.snapshot(TASK_A, 63, { mode: "screenshot" })).rejects.toMatchObject({
      code: "snapshot_too_large",
      recovery: expect.stringContaining("jpeg or webp"),
    });
  });

  test("truncates JSON-expanding text snapshots to the deliverable Core budget", async () => {
    scriptResult = "\u0000".repeat(300_000);
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );

    const result = await runtime.snapshot(TASK_A, 64, { mode: "html", max_bytes: 300_000 });

    expect(result.truncated).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(1_032_000);
  });

  test("excludes the agent pointer overlay from HTML snapshots", async () => {
    scriptResult = "<html><head></head><body><main>page</main></body><agenttab-pointer></agenttab-pointer></html>";
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );

    const result = await runtime.snapshot(TASK_A, 65, { mode: "html" });

    expect(result.content).toBe("<html><head></head><body><main>page</main></body></html>");
    expect(result.truncated).toBe(false);
  });

  test("rejects text and HTML snapshots when the document changes during capture", async () => {
    for (const [index, mode] of (["text", "html"] as const).entries()) {
      const tabId = 68 + index;
      let frameTreeReads = 0;
      scriptResult = mode === "text" ? "captured text" : "<main>captured html</main>";
      debuggerCommandOverride = (method) => {
        if (method === "Page.getFrameTree") {
          frameTreeReads += 1;
          return {
            frameTree: {
              frame: { loaderId: frameTreeReads === 1 ? "loader-before" : "loader-after" },
            },
          };
        }
        return undefined;
      };
      const runtime = new StandardBrowserRuntime(
        new RevisionTracker(),
        async () => undefined,
        () => undefined,
        async () => undefined,
      );
      const scriptCalls = scriptingCallCount;

      await expect(runtime.snapshot(TASK_A, tabId, { mode })).rejects.toMatchObject({
        code: "stale_revision",
        currentPageRevision: 2,
      });

      expect(scriptingCallCount).toBe(scriptCalls + 1);
      expect((await readState()).revisions[String(tabId)]).toMatchObject({ floor: 2, current: 2 });
      await runtime.detach(tabId);
    }
  });

  test("matches only tab-scoped downloads completed after the wait starts", async () => {
    vi.useFakeTimers();
    try {
      const flushPromiseQueue = async (): Promise<void> => {
        for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
      };
      const advanceTimers = async (milliseconds: number): Promise<void> => {
        for (let elapsed = 0; elapsed < milliseconds; elapsed += 50) {
          vi.advanceTimersByTime(Math.min(50, milliseconds - elapsed));
          await flushPromiseQueue();
        }
      };
      const runtime = new StandardBrowserRuntime(
        new RevisionTracker(),
        async () => undefined,
        () => undefined,
        async () => undefined,
      );
      await runtime.snapshot(TASK_A, 61, { mode: "accessibility" });

      completedDownloads = [{
        id: 1,
        state: "complete",
        endTime: new Date(Date.now() - 60_000).toISOString(),
      }];
      emitDebuggerEvent(61, "Page.downloadWillBegin", { guid: "stale" });
      emitDebuggerEvent(61, "Page.downloadProgress", { guid: "stale", state: "completed" });
      vi.advanceTimersByTime(1);
      const staleWait = runtime.wait(61, {
        condition: { kind: "download" },
        timeout_ms: 1,
      });
      await flushPromiseQueue();
      await advanceTimers(200);
      await expect(staleWait).rejects.toMatchObject({ code: "wait_timeout" });

      let settled = false;
      const waiting = runtime.wait(61, {
        condition: { kind: "download" },
        timeout_ms: 1_000,
      }).then((result) => {
        settled = true;
        return result;
      });
      await flushPromiseQueue();
      completedDownloads = [{
        id: 2,
        state: "complete",
        endTime: new Date().toISOString(),
      }];
      emitDebuggerEvent(62, "Page.downloadWillBegin", { guid: "other-tab" });
      emitDebuggerEvent(62, "Page.downloadProgress", { guid: "other-tab", state: "completed" });
      await advanceTimers(100);
      expect(settled).toBe(false);

      emitDebuggerEvent(61, "Page.downloadWillBegin", { guid: "target-tab" });
      emitDebuggerEvent(61, "Page.downloadProgress", { guid: "target-tab", state: "completed" });
      await advanceTimers(100);
      await expect(waiting).resolves.toMatchObject({
        tab_id: 61,
        condition: "download",
        matched: true,
      });
      await runtime.detach(61);
    } finally {
      vi.useRealTimers();
    }
  });

  test("diagnoses Chrome's multiple-download throttle when a second armed download never begins", async () => {
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );
    await runtime.snapshot(TASK_A, 61, { mode: "accessibility" });
    const firstCursor = await runtime.armDownload(TASK_A, 61);
    emitDebuggerEvent(61, "Page.downloadWillBegin", {
      guid: "first-download",
      url: "https://example.test/first.bin",
      suggestedFilename: "first.bin",
    });
    emitDebuggerEvent(61, "Page.downloadProgress", { guid: "first-download", state: "completed" });
    await runtime.wait(61, { condition: { kind: "download", after: firstCursor }, timeout_ms: 1_000 }, undefined, TASK_A);
    // Product code orders downloads by Date.now() millisecond stamps; cross
    // one boundary so the completed download predates the next wait (real
    // clocks, no injectable time source here).
    await Bun.sleep(5);

    const throttledCursor = await runtime.armDownload(TASK_A, 61);
    await expect(runtime.wait(
      61,
      { condition: { kind: "download", after: throttledCursor }, timeout_ms: 10 },
      undefined,
      TASK_A,
    )).rejects.toMatchObject({ code: "multiple_download_throttle" });

    const freshCursor = await runtime.armDownload(TASK_A, 62);
    await runtime.snapshot(TASK_A, 62, { mode: "accessibility" });
    await expect(runtime.wait(
      62,
      { condition: { kind: "download", after: freshCursor }, timeout_ms: 10 },
      undefined,
      TASK_A,
    )).rejects.toMatchObject({ code: "wait_timeout" });
    await runtime.detach(61);
    await runtime.detach(62);
  });

  test("retains a correlated fast download after its debugger session detaches", async () => {
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );
    await runtime.snapshot(TASK_A, 61, { mode: "accessibility" });
    const cursor = await runtime.armDownload(TASK_A, 61);

    emitDebuggerEvent(61, "Page.downloadWillBegin", {
      guid: "fast-download",
      url: "https://example.test/report.csv",
      suggestedFilename: "report.csv",
    });
    emitDebuggerEvent(61, "Page.downloadProgress", { guid: "fast-download", state: "completed" });
    await runtime.detach(61);

    await expect(runtime.wait(
      61,
      { condition: { kind: "download", after: cursor }, timeout_ms: 1_000 },
      undefined,
      TASK_A,
    )).resolves.toMatchObject({
      matched: true,
      download: {
        guid: "fast-download",
        status: "completed",
        url: "https://example.test/report.csv",
        suggested_filename: "report.csv",
      },
    });
  });

  test("refuses overlapping download arms whose event provenance is ambiguous", async () => {
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );
    await runtime.snapshot(TASK_A, 61, { mode: "accessibility" });
    const first = await runtime.armDownload(TASK_A, 61);
    const second = await runtime.armDownload(TASK_A, 61);
    emitDebuggerEvent(61, "Page.downloadWillBegin", { guid: "ambiguous-download" });

    await expect(runtime.wait(
      61,
      { condition: { kind: "download", after: first }, timeout_ms: 1_000 },
      undefined,
      TASK_A,
    )).rejects.toMatchObject({ code: "download_attribution_lost" });
    await expect(runtime.wait(
      61,
      { condition: { kind: "download", after: second }, timeout_ms: 1_000 },
      undefined,
      TASK_A,
    )).rejects.toMatchObject({ code: "download_attribution_lost" });
    await runtime.detach(61);
  });

  test("reports canceled and detached download cursors without a success result", async () => {
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );
    await runtime.snapshot(TASK_A, 61, { mode: "accessibility" });
    const canceled = await runtime.armDownload(TASK_A, 61);
    emitDebuggerEvent(61, "Page.downloadWillBegin", { guid: "canceled-download" });
    emitDebuggerEvent(61, "Page.downloadProgress", { guid: "canceled-download", state: "canceled" });

    await expect(runtime.wait(
      61,
      { condition: { kind: "download", after: canceled }, timeout_ms: 1_000 },
      undefined,
      TASK_A,
    )).rejects.toMatchObject({ code: "download_canceled" });

    const detached = await runtime.armDownload(TASK_A, 61);
    emitDebuggerEvent(61, "Page.downloadWillBegin", { guid: "detached-download" });
    await runtime.detach(61);
    await expect(runtime.wait(
      61,
      { condition: { kind: "download", after: detached }, timeout_ms: 1_000 },
      undefined,
      TASK_A,
    )).rejects.toMatchObject({ code: "download_attribution_lost" });
  });

  test("waits for typed selector state and form value through unique resolution", async () => {
    debuggerCommandOverride = (method, params) => {
      if (method === "DOM.querySelectorAll") return { nodeIds: [2] };
      if (method === "DOM.describeNode" && params.nodeId === 2) {
        return { node: { backendNodeId: 202 } };
      }
      if (
        method === "Runtime.callFunctionOn" &&
        String(params.functionDeclaration).includes("getComputedStyle")
      ) {
        return {
          result: {
            value: { connected: true, visible: true, enabled: true, value: "ready" },
          },
        };
      }
      return undefined;
    };
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );
    await runtime.snapshot(TASK_A, 61, { mode: "accessibility" });

    await expect(runtime.wait(61, {
      condition: { kind: "selector", value: "#ready", state: "enabled" },
      timeout_ms: 1_000,
    })).resolves.toMatchObject({ matched: true, condition: "selector" });
    await expect(runtime.wait(61, {
      condition: { kind: "value", selector: "#ready", value: "ready" },
      timeout_ms: 1_000,
    })).resolves.toMatchObject({ matched: true, condition: "value" });
    expect(debuggerCalls).toContain("DOM.querySelectorAll");
    await runtime.detach(61);
  });

  test("holds an existing debugger session through a network-idle wait", async () => {
    vi.useFakeTimers();
    try {
      const runtime = new StandardBrowserRuntime(
        new RevisionTracker(),
        async () => undefined,
        () => undefined,
        async () => undefined,
      );
      await runtime.snapshot(TASK_A, 61, { mode: "accessibility" });
      emitDebuggerEvent(61, "Network.requestWillBeSent", { requestId: "still-loading" });

      let settled = false;
      const waiting = runtime.wait(61, {
        condition: { kind: "network_idle" },
        timeout_ms: 31_000,
      }).then((result) => {
        settled = true;
        return result;
      });
      await flushPromiseQueue();

      await advanceTimers(30_000);
      expect(debuggerCalls.filter((call) => call === "detach")).toHaveLength(0);
      expect(debuggerAttachedTabIds.has(61)).toBe(true);
      expect(settled).toBe(false);

      emitDebuggerEvent(61, "Network.loadingFinished", { requestId: "still-loading" });
      await advanceTimers(600);
      await expect(waiting).resolves.toMatchObject({
        tab_id: 61,
        condition: "network_idle",
        matched: true,
      });
      await runtime.detach(61);
    } finally {
      vi.useRealTimers();
    }
  });

  test("schedules idle detach after a newly attached network-idle wait completes", async () => {
    vi.useFakeTimers();
    try {
      const runtime = new StandardBrowserRuntime(
        new RevisionTracker(),
        async () => undefined,
        () => undefined,
        async () => undefined,
      );
      const waiting = runtime.wait(61, {
        condition: { kind: "network_idle" },
        timeout_ms: 1_000,
      });
      await flushPromiseQueue();
      await advanceTimers(600);
      await expect(waiting).resolves.toMatchObject({
        tab_id: 61,
        condition: "network_idle",
        matched: true,
      });
      expect(debuggerAttachedTabIds.has(61)).toBe(true);

      await advanceTimers(30_000);
      expect(debuggerCalls.filter((call) => call === "detach")).toHaveLength(1);
      expect(debuggerAttachedTabIds.has(61)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test("schedules idle detach after network-idle timeout and revalidation failure", async () => {
    vi.useFakeTimers();
    try {
      tabStore.set(61, {
        id: 61,
        windowId: 1,
        groupId: -1,
        url: "https://example.test/",
        status: "loading",
      });
      const runtime = new StandardBrowserRuntime(
        new RevisionTracker(),
        async () => undefined,
        () => undefined,
        async () => undefined,
      );

      const timedOut = runtime.wait(61, {
        condition: { kind: "network_idle" },
        timeout_ms: 100,
      });
      await flushPromiseQueue();
      await advanceTimers(200);
      await expect(timedOut).rejects.toMatchObject({ code: "wait_timeout", outcome: "unknown" });
      expect(debuggerAttachedTabIds.has(61)).toBe(true);

      await advanceTimers(30_000);
      expect(debuggerAttachedTabIds.has(61)).toBe(false);

      const revalidationError = Object.assign(new Error("ownership changed"), { code: "ownership_revoked" });
      await expect(runtime.wait(
        62,
        { condition: { kind: "network_idle" }, timeout_ms: 1_000 },
        async () => {
          throw revalidationError;
        },
      )).rejects.toBe(revalidationError);
      expect(debuggerAttachedTabIds.has(62)).toBe(true);

      await advanceTimers(30_000);
      expect(debuggerCalls.filter((call) => call === "detach")).toHaveLength(2);
      expect(debuggerAttachedTabIds.has(62)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test("stops a browser wait after the user moves its tab out of the task group", async () => {
    await seedTask(TASK_A, [61], 5);
    scriptResult = false;
    const scheduler = new MutationScheduler();
    const revisions = new RevisionTracker();
    const ownership = new OwnershipLedger(scheduler, revisions, () => undefined);
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    let ownershipChecks = 0;
    const waiting = runtime.wait(
      61,
      {
        condition: { kind: "selector", value: "#never" },
        timeout_ms: 1_000,
      },
      async () => {
        ownershipChecks += 1;
        await ownership.assertOwned(TASK_A, 61);
      },
    );
    await waitForCondition(() => ownershipChecks >= 2);
    const tab = tabStore.get(61);
    if (!tab) throw new Error("missing task tab");
    tab.groupId = 9;

    await expect(waiting).rejects.toMatchObject({ code: "ownership_revoked" });
    expect(ownershipChecks).toBeGreaterThan(2);
  });
  test("stops a page-content wait before probing a newly restricted route", async () => {
    await seedTask(TASK_A, [61], 5);
    scriptResult = false;
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );
    const waiting = runtime.wait(61, {
      condition: { kind: "selector", value: "#never" },
      timeout_ms: 1_000,
    });
    await waitForCondition(() => debuggerCalls.includes("DOM.querySelectorAll"));
    const probesBeforeNavigation = debuggerCalls.filter((method) => method === "DOM.querySelectorAll").length;
    const tab = tabStore.get(61);
    if (!tab) throw new Error("missing task tab");
    tab.pendingUrl = "chrome://settings/";

    await expect(waiting).rejects.toMatchObject({ code: "browser_restricted_origin" });
    expect(debuggerCalls.filter((method) => method === "DOM.querySelectorAll")).toHaveLength(
      probesBeforeNavigation,
    );
  });
  test("rejects download waits on browser-restricted routes before debugger attachment", async () => {
    await seedTask(TASK_A, [61], 5);
    const tab = tabStore.get(61);
    if (!tab) throw new Error("missing task tab");
    tab.pendingUrl = "chrome://settings/";
    const runtime = new StandardBrowserRuntime(
      new RevisionTracker(),
      async () => undefined,
      () => undefined,
      async () => undefined,
    );
    const debuggerCallsBeforeWait = debuggerCalls.length;
    const scriptingCallsBeforeWait = scriptingCallCount;

    await expect(runtime.wait(61, {
      condition: { kind: "download" },
      timeout_ms: 1_000,
    })).rejects.toMatchObject({ code: "browser_restricted_origin" });
    expect(debuggerCalls).toHaveLength(debuggerCallsBeforeWait);
    expect(scriptingCallCount).toBe(scriptingCallsBeforeWait);
  });



  test("uses native setters for fill and type", async () => {
    class SyntheticEvent {
      readonly bubbles: boolean;

      constructor(
        readonly type: string,
        init: Record<string, unknown> = {},
      ) {
        this.bubbles = init.bubbles === true;
      }
    }
    class NativeElement {
      hasAttribute(): boolean {
        return false;
      }
    }
    class NativeInput extends NativeElement {
      type = "text";
      nativeValue = "before";
      focused = 0;
      readonly events: Array<{ type: string; bubbles: boolean }> = [];
      selectionStart = 2;
      selectionEnd = 4;
      readonly selectionUpdates: Array<[number, number]> = [];

      get value(): string {
        return this.nativeValue;
      }

      set value(value: string) {
        this.nativeValue = value;
      }

      getAttribute(): null {
        return null;
      }

      focus(): void {
        this.focused += 1;
      }

      setSelectionRange(start: number, end: number): void {
        this.selectionStart = start;
        this.selectionEnd = end;
        this.selectionUpdates.push([start, end]);
      }

      dispatchEvent(event: SyntheticEvent): boolean {
        this.events.push({ type: event.type, bubbles: event.bubbles });
        return true;
      }
    }
    const input = new NativeInput();
    const typedInput = new NativeInput();
    const interceptedDirectAssignments: string[] = [];
    for (const target of [input, typedInput]) {
      Object.defineProperty(target, "value", {
        configurable: true,
        set(value: string) {
          interceptedDirectAssignments.push(value);
        },
      });
    }
    const globals: Record<string, PropertyDescriptor | undefined> = {
      Event: Object.getOwnPropertyDescriptor(globalThis, "Event"),
      InputEvent: Object.getOwnPropertyDescriptor(globalThis, "InputEvent"),
      HTMLInputElement: Object.getOwnPropertyDescriptor(globalThis, "HTMLInputElement"),
      HTMLTextAreaElement: Object.getOwnPropertyDescriptor(globalThis, "HTMLTextAreaElement"),
      HTMLElement: Object.getOwnPropertyDescriptor(globalThis, "HTMLElement"),
    };
    Object.defineProperties(globalThis, {
      Event: { configurable: true, writable: true, value: SyntheticEvent },
      InputEvent: { configurable: true, writable: true, value: SyntheticEvent },
      HTMLInputElement: { configurable: true, writable: true, value: NativeInput },
      HTMLTextAreaElement: { configurable: true, writable: true, value: class { } },
      HTMLElement: { configurable: true, writable: true, value: NativeElement },
    });
    debuggerCommandOverride = (method, params) => {
      if (
        method === "Runtime.callFunctionOn" &&
        String(params.functionDeclaration).includes("const f=this.form")
      ) {
        return {
          result: {
            value: {
              tag: "INPUT",
              role: "textbox",
              aria_label: "Profile note",
              name: "note",
              form_action: "https://example.test/profile",
              form_method: "get",
            },
          },
        };
      }
      if (
        method === "Runtime.callFunctionOn" &&
        String(params.functionDeclaration).includes("agenttab_sensitive_field")
      ) {
        const target = String(params.objectId).endsWith("-23") ? input : typedInput;
        const declaration = Function(`return (${String(params.functionDeclaration)})`)() as (
          this: NativeInput,
          value: string,
        ) => unknown;
        const args = Array.isArray(params.arguments) ? params.arguments : [];
        const argument = args[0];
        const value =
          argument !== null && typeof argument === "object" && "value" in argument
            ? String(argument.value ?? "")
            : "";
        return { result: { value: declaration.call(target, value) } };
      }
      return undefined;
    };
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(63);

    try {
      await runtime.act(TASK_A, 63, pageRevision, [
        { kind: "fill", ref: mintedRef(TASK_A, 63, pageRevision, 23), text: "native setter" },
        { kind: "type", ref: mintedRef(TASK_A, 63, pageRevision, 24), text: "X" },
      ]);
    } finally {
      for (const [key, descriptor] of Object.entries(globals)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }

    expect(input.nativeValue).toBe("native setter");
    expect(typedInput.nativeValue).toBe("beXre");
    expect(typedInput.selectionUpdates).toEqual([[3, 3]]);
    expect(interceptedDirectAssignments).toEqual([]);
    expect(input.focused).toBe(1);
    expect(input.events).toEqual([
      { type: "input", bubbles: true },
      { type: "change", bubbles: true },
    ]);
    expect(typedInput.focused).toBe(1);
    expect(typedInput.events).toEqual([
      { type: "input", bubbles: true },
    ]);
  });

  test("routes password and payment fields through a human handoff before staging", async () => {
    let mutationCalls = 0;
    debuggerCommandOverride = (method, params) => {
      if (
        method === "Runtime.callFunctionOn" &&
        String(params.functionDeclaration).includes("const f=this.form")
      ) {
        const objectId = String(params.objectId);
        const attributes: Record<string, string> = objectId.endsWith("-22")
          ? { type: "password" }
          : objectId.endsWith("-23")
            ? { autocomplete: "section-checkout billing cc-number" }
            : objectId.endsWith("-24")
              ? { autocomplete: "cc-exp-month" }
              : objectId.endsWith("-25")
                ? { name: "card-number", "aria-label": "Card number", inputmode: "numeric" }
                : objectId.endsWith("-26")
                  ? { name: "otp", "aria-label": "Verification code", inputmode: "numeric" }
                  : objectId.endsWith("-27")
                    ? { type: "number", name: "pin" }
                    : objectId.endsWith("-28")
                      ? { "aria-label": "Passcode" }
                      : objectId.endsWith("-29")
                        ? { type: "text", name: "password" }
                        : objectId.endsWith("-30")
                          ? { name: "totp" }
                          : objectId.endsWith("-31")
                            ? { "aria-label": "2FA code" }
                            : objectId.endsWith("-32")
                              ? { placeholder: "Two-factor code" }
                              : objectId.endsWith("-33")
                                ? { "aria-label": "Card expiration month" }
                                : objectId.endsWith("-34")
                                  ? { name: "cardExpiryYear" }
                                  : objectId.endsWith("-35")
                                    ? { type: "text", name: "security_code" }
                                    : objectId.endsWith("-36")
                                      ? { name: "cvv2" }
                                      : objectId.endsWith("-37")
                                        ? { name: "cid" }
                                        : objectId.endsWith("-38")
                                          ? { name: "cardVerificationValue" }
                                          : objectId.endsWith("-39")
                                            ? { name: "mfaCode" }
                                            : objectId.endsWith("-40")
                                              ? { "aria-label": "MFA token" }
                                              : objectId.endsWith("-41")
                                                ? { name: "multiFactorAuthenticationCode" }
                                                : objectId.endsWith("-42")
                                                  ? { name: "captcha", "aria-label": "Enter CAPTCHA" }
                                                  : objectId.endsWith("-43")
                                                    ? { name: "h-captcha-response" }
                                                    : { name: "g-recaptcha-response" };
        const target = {
          form: null,
          labels: [],
          options: [],
          ownerDocument: { getElementById() { return null; } },
          tagName: objectId.endsWith("-24") || objectId.endsWith("-33") || objectId.endsWith("-34") ? "SELECT" : "INPUT",
          innerText: "",
          textContent: "",
          id: "",
          getAttribute(name: string) {
            return attributes[name] ?? "";
          },
        };
        const declaration = Function(`return (${String(params.functionDeclaration)})`)() as (
          this: typeof target,
          value: string,
        ) => unknown;
        const args = Array.isArray(params.arguments) ? params.arguments : [];
        const argument = args[0];
        const value =
          argument !== null && typeof argument === "object" && "value" in argument
            ? String(argument.value ?? "")
            : "";
        return { result: { value: declaration.call(target, value) } };
      }
      if (
        method === "Runtime.callFunctionOn" &&
        String(params.functionDeclaration).includes("agenttab_sensitive_field")
      ) {
        mutationCalls += 1;
      }
      return undefined;
    };
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(63);

    for (const action of [
      { kind: "type", ref: mintedRef(TASK_A, 63, pageRevision, 22), text: "password" },
      { kind: "fill", ref: mintedRef(TASK_A, 63, pageRevision, 23), text: "4111111111111111" },
      { kind: "select", ref: mintedRef(TASK_A, 63, pageRevision, 24), value: "08" },
      { kind: "fill", ref: mintedRef(TASK_A, 63, pageRevision, 25), text: "4111111111111111" },
      { kind: "type", ref: mintedRef(TASK_A, 63, pageRevision, 26), text: "123456" },
      { kind: "fill", ref: mintedRef(TASK_A, 63, pageRevision, 27), text: "1234" },
      { kind: "type", ref: mintedRef(TASK_A, 63, pageRevision, 28), text: "123456" },
      { kind: "fill", ref: mintedRef(TASK_A, 63, pageRevision, 29), text: "password" },
      { kind: "type", ref: mintedRef(TASK_A, 63, pageRevision, 30), text: "123456" },
      { kind: "fill", ref: mintedRef(TASK_A, 63, pageRevision, 31), text: "123456" },
      { kind: "type", ref: mintedRef(TASK_A, 63, pageRevision, 32), text: "123456" },
      { kind: "select", ref: mintedRef(TASK_A, 63, pageRevision, 33), value: "08" },
      { kind: "fill", ref: mintedRef(TASK_A, 63, pageRevision, 35), text: "123" },
      { kind: "select", ref: mintedRef(TASK_A, 63, pageRevision, 34), value: "2030" },
      { kind: "fill", ref: mintedRef(TASK_A, 63, pageRevision, 36), text: "123" },
      { kind: "fill", ref: mintedRef(TASK_A, 63, pageRevision, 37), text: "123" },
      { kind: "fill", ref: mintedRef(TASK_A, 63, pageRevision, 38), text: "123" },
      { kind: "fill", ref: mintedRef(TASK_A, 63, pageRevision, 39), text: "123456" },
      { kind: "fill", ref: mintedRef(TASK_A, 63, pageRevision, 40), text: "123456" },
      { kind: "fill", ref: mintedRef(TASK_A, 63, pageRevision, 41), text: "123456" },
      { kind: "fill", ref: mintedRef(TASK_A, 63, pageRevision, 42), text: "human-response" },
      { kind: "fill", ref: mintedRef(TASK_A, 63, pageRevision, 43), text: "human-response" },
      { kind: "fill", ref: mintedRef(TASK_A, 63, pageRevision, 44), text: "human-response" },
    ]) {
      await expect(runtime.act(TASK_A, 63, pageRevision, [action])).rejects.toMatchObject({
        code: "sensitive_field_requires_handoff",
        recovery: "Start browser_handoff for this tab and let the human enter the sensitive value.",
      });
    }

    expect(mutationCalls).toBe(0);
    expect((await readState()).stagedCommits).toEqual({});
  });

  test("allow_sensitive permits agent-supplied text into sensitive fields on the debugger route", async () => {
    const mutationDeclarations: string[] = [];
    const sensitiveAllows: boolean[] = [];
    debuggerCommandOverride = (method, params) => {
      const declaration = String(params.functionDeclaration ?? "");
      if (
        method === "Runtime.callFunctionOn" &&
        declaration.includes("const f=this.form")
      ) {
        const target = {
          form: null,
          labels: [],
          options: [],
          ownerDocument: { getElementById() { return null; } },
          tagName: "INPUT",
          innerText: "",
          textContent: "",
          id: "",
          getAttribute(name: string) {
            return name === "type" ? "password" : "";
          },
        };
        const fn = Function(`return (${declaration})`)() as (
          this: typeof target,
          requestedValue: string | null,
          allowSensitive: boolean,
        ) => unknown;
        const args = Array.isArray(params.arguments) ? params.arguments : [];
        const requestedValue = isRecord(args[0]) ? args[0].value ?? null : null;
        const allowSensitive = isRecord(args[1]) && args[1].value === true;
        sensitiveAllows.push(allowSensitive);
        return { result: { value: fn.call(target, requestedValue === null ? null : String(requestedValue), allowSensitive) } };
      }
      if (method === "Runtime.callFunctionOn") {
        mutationDeclarations.push(declaration);
        return { result: { value: undefined } };
      }
      return undefined;
    };
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(63);
    const ref = mintedRef(TASK_A, 63, pageRevision, 22);

    await expect(
      runtime.act(TASK_A, 63, pageRevision, [{ kind: "fill", ref, text: "secret" }]),
    ).rejects.toMatchObject({ code: "sensitive_field_requires_handoff" });
    expect(sensitiveAllows).toEqual([false]);
    expect(mutationDeclarations).toEqual([]);

    const acted = await runtime.act(TASK_A, 63, pageRevision, [
      { kind: "fill", ref, text: "secret", allow_sensitive: true },
    ]);
    expect(acted.result?.actions).toMatchObject([{ kind: "fill", completed: true }]);
    expect(sensitiveAllows).toEqual([false, true]);
    expect(mutationDeclarations.some((declaration) => !declaration.includes("agenttab_sensitive_field"))).toBe(true);
  });

  test("does not treat autofill-suppressed or merely similar fields as sensitive", () => {
    const field = (attributes: Record<string, string>, label = "") => ({
      tagName: "INPUT",
      id: attributes.id ?? "",
      labels: label ? [{ innerText: label }] : [],
      ownerDocument: { getElementById() { return null; } },
      getAttribute(name: string) { return attributes[name] ?? null; },
    }) as unknown as Element;
    const sensitive = (element: Element) => sensitiveFieldState.call(element).sensitiveField;

    // Portals put autocomplete="new-password" on plain text inputs to stop browser autofill.
    expect(sensitive(field({ type: "text", autocomplete: "new-password", id: "field-r5__control" }, "City"))).toBe(false);
    // Secret words embedded in ordinary words are not secrets.
    expect(sensitive(field({ type: "text", name: "residualValue" }, "Residual value"))).toBe(false);
    expect(sensitive(field({ type: "text", name: "incidentId" }, "Incident"))).toBe(false);
    expect(sensitive(field({ type: "text", name: "shipping" }, "Shipping"))).toBe(false);

    // Hard signals, secret names, and secret names joined to other words or digits still require a handoff.
    expect(sensitive(field({ type: "password", autocomplete: "new-password" }))).toBe(true);
    expect(sensitive(field({ type: "text", autocomplete: "current-password" }))).toBe(true);
    expect(sensitive(field({ type: "text", autocomplete: "new-password", name: "password" }))).toBe(true);
    expect(sensitive(field({ type: "text", name: "cardnumber" }))).toBe(true);
    expect(sensitive(field({ type: "text" }, "CID"))).toBe(true);
    // A revealed password field: "show password" switches the type to text.
    expect(sensitive(field({ type: "text", autocomplete: "new-password", name: "password2" }))).toBe(true);
    expect(sensitive(field({ type: "text", id: "confirmpassword" }))).toBe(true);
    expect(sensitive(field({ type: "text", name: "captchacode" }))).toBe(true);
    expect(sensitive(field({ type: "text", name: "smsverificationcode" }))).toBe(true);
    expect(sensitive(field({ type: "text", name: "cid2" }))).toBe(true);
    expect(sensitive(field({ type: "text", name: "totpcode" }))).toBe(true);
    expect(sensitive(field({ type: "text", name: "2fatoken" }))).toBe(true);
  });

  test("rechecks inferred sensitivity immediately before mutation", async () => {
    let assignments = 0;
    let dispatchedEvents = 0;
    debuggerCommandOverride = (method, params) => {
      if (
        method === "Runtime.callFunctionOn" &&
        String(params.functionDeclaration).includes("const f=this.form")
      ) {
        return {
          result: {
            value: {
              tag: "INPUT",
              role: "textbox",
              aria_label: "Account reference",
              autocomplete: "",
              form_action: "https://example.test/profile",
              form_method: "get",
            },
          },
        };
      }
      if (
        method === "Runtime.callFunctionOn" &&
        String(params.functionDeclaration).includes("agenttab_sensitive_field")
      ) {
        const target = {
          tagName: "INPUT",
          id: "",
          labels: [],
          ownerDocument: { getElementById() { return null; } },
          getAttribute(name: string) {
            if (name === "aria-label") return "Passcode";
            return "";
          },
          set value(_value: string) {
            assignments += 1;
          },
          dispatchEvent() {
            dispatchedEvents += 1;
          },
        };
        const declaration = Function(`return (${String(params.functionDeclaration)})`)() as (
          this: typeof target,
          value: string,
        ) => unknown;
        const args = Array.isArray(params.arguments) ? params.arguments : [];
        const argument = args[0];
        const value =
          argument !== null && typeof argument === "object" && "value" in argument
            ? String(argument.value ?? "")
            : "";
        return { result: { value: declaration.call(target, value) } };
      }
      return undefined;
    };
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(63);

    await expect(
      runtime.act(TASK_A, 63, pageRevision, [
        { kind: "fill", ref: mintedRef(TASK_A, 63, pageRevision, 24), text: "4111111111111111" },
      ]),
    ).rejects.toMatchObject({
      code: "sensitive_field_requires_handoff",
      recovery: "Start browser_handoff for this tab and let the human enter the sensitive value.",
    });
    expect(assignments).toBe(0);
    expect(dispatchedEvents).toBe(0);
  });

  test("rejects a page action that raises in the target document", async () => {
    debuggerCommandOverride = (method, params) => {
      if (
        method === "Runtime.callFunctionOn" &&
        String(params.functionDeclaration).includes("const f=this.form")
      ) {
        return {
          result: {
            value: {
              tag: "INPUT",
              role: "textbox",
              aria_label: "Search query",
              name: "query",
              form_action: "https://example.test/search",
              form_method: "get",
            },
          },
        };
      }
      return undefined;
    };
    callFunctionException = true;
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(64);

    await expect(
      runtime.act(TASK_A, 64, pageRevision, [
        { kind: "type", ref: mintedRef(TASK_A, 64, pageRevision), text: "x" },
      ]),
    ).rejects.toMatchObject({ code: "action_failed" });
  });

  test("names the failing batch step and returns the results of the steps that ran", async () => {
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(64);

    const failure = await runtime.act(TASK_A, 64, pageRevision, [
      { kind: "scroll", delta_x: 0, delta_y: 100 },
      { kind: "click" },
    ]).then(() => null, (error: unknown) => error);
    expect(failure).toMatchObject({
      code: "invalid_request",
      message: "Action 2 of 2 (click) failed after 1 earlier action completed: click requires exactly one of ref or selector",
      failedActionIndex: 1,
      completedActions: [{ kind: "scroll" }],
      outcome: "unknown",
    });

    const firstStepFailure = await runtime.act(TASK_A, 64, pageRevision, [
      { kind: "click" },
      { kind: "scroll", delta_x: 0, delta_y: 100 },
    ]).then(() => null, (error: unknown) => error);
    expect(firstStepFailure).toMatchObject({ failedActionIndex: 0, completedActions: [] });
    expect(firstStepFailure).not.toHaveProperty("outcome");
  });

  test("advances a tab revision past its generation floor after revocation and re-adoption", async () => {
    await seedTask(TASK_A, [62]);
    const tab = tabStore.get(62);
    if (!tab) throw new Error("missing test tab");
    tab.active = true;
    const scheduler = new MutationScheduler();
    const revisions = new RevisionTracker();
    const ownership = new OwnershipLedger(scheduler, revisions, () => undefined);
    await revisions.ensure(62);
    const beforeRevocation = await revisions.markNavigation(62);

    await ownership.revoke(62, "ownership_revoked");
    const adopted = await ownership.adoptActive(TASK_A);

    expect(adopted).toMatchObject({ tab_id: 62 });
    expect(Number(adopted.page_revision)).toBeGreaterThan(beforeRevocation);
    expect(await revisions.current(62)).toBeGreaterThan(beforeRevocation);
    expect((await readState()).revisions["62"]?.floor).toBeGreaterThan(beforeRevocation);
  });
});

describe("ownership and task isolation", () => {
  test("removes a newly created tab when visible grouping fails", async () => {
    const scheduler = new MutationScheduler();
    const revisions = new RevisionTracker();
    const ownership = new OwnershipLedger(scheduler, revisions, () => undefined);
    failGrouping = true;

    await expect(ownership.open(TASK_A, { mode: "create", url: "https://example.test/new" }))
      .rejects.toMatchObject({ code: "grouping_failed" });

    expect(removedTabIds).toEqual([100]);
    expect((await readState()).tasks).toEqual({});
  });

  test("groups a new task tab in its own window when the current window is not normal", async () => {
    const ownership = new OwnershipLedger(new MutationScheduler(), new RevisionTracker(), () => undefined);
    currentWindowType = "popup";

    const opened = await ownership.open(TASK_A, { mode: "create", url: "https://example.test/new" });

    const tab = tabStore.get(opened.tab_id as number);
    expect(tab?.windowId).toBe(1);
    expect(tab?.groupId).toBe((await readState()).tasks[TASK_A]?.groupId ?? undefined);
    expect(removedTabIds).toEqual([]);
  });

  test("creates an unfocused normal window only for an empty task", async () => {
    const ownership = new OwnershipLedger(
      new MutationScheduler(),
      new RevisionTracker(),
      () => undefined,
    );

    const opened = await ownership.open(TASK_A, {
      mode: "create",
      url: "https://example.test/workspace",
      placement: "new_window",
    });

    expect(opened).toMatchObject({ window_id: 2, group_id: 50, tab_count: 1 });
    expect(createdWindowOptions).toEqual([{
      url: "https://example.test/workspace",
      focused: false,
      type: "normal",
      state: "normal",
    }]);
    expect(windowUpdates).toEqual([{
      windowId: 2,
      changes: { focused: false, state: "normal" },
    }]);
    expect(focusedWindowUpdates).toEqual([]);
    expect(tabStore.get(100)).toMatchObject({ windowId: 2, groupId: 50, active: false });

    await expect(ownership.open(TASK_A, {
      mode: "create",
      placement: "new_window",
    })).rejects.toMatchObject({
      code: "task_window_conflict",
      recovery: "Use placement task for this task, or create a new task for a separate window.",
    });
    expect(createdWindowOptions).toHaveLength(1);
  });
  test("creates additional task tabs in the existing task window", async () => {
    await seedTask(TASK_A, [31], 7);
    const taskTab = tabStore.get(31);
    if (!taskTab) throw new Error("missing task tab");
    taskTab.active = true;
    taskTab.lastAccessed = 1;
    tabStore.set(90, {
      id: 90,
      windowId: 2,
      groupId: -1,
      active: true,
      lastAccessed: 100,
      url: "https://human.example/",
      status: "complete",
    });
    Object.assign(chrome.windows, {
      async getAll() {
        return [
          { id: 1, tabs: clone([...tabStore.values()].filter((tab) => tab.windowId === 1)) },
          { id: 2, tabs: clone([...tabStore.values()].filter((tab) => tab.windowId === 2)) },
        ];
      },
    });
    const ownership = new OwnershipLedger(
      new MutationScheduler(),
      new RevisionTracker(),
      () => undefined,
    );

    const opened = await ownership.open(TASK_A, {
      mode: "create",
      url: "https://example.test/additional",
      background: true,
    });

    expect(opened).toMatchObject({ window_id: 1, group_id: 7, tab_count: 2 });
    expect(tabStore.get(100)).toMatchObject({ windowId: 1, groupId: 7 });
    expect(tabStore.get(90)).toMatchObject({ windowId: 2, active: true });
  });


  test("publishes a loading tab's pending URL instead of its previous URL", async () => {
    await seedTask(TASK_A, [31], 7);
    const tab = tabStore.get(31);
    if (!tab) throw new Error("missing test tab");
    tab.url = "https://example.test/previous";
    tab.pendingUrl = "https://example.test/loading";
    const ownership = new OwnershipLedger(
      new MutationScheduler(),
      new RevisionTracker(),
      () => undefined,
    );

    expect(await ownership.inventory()).toEqual([{
      tab_id: 31,
      window_id: 1,
      group_id: 7,
      url: "https://example.test/loading",
      page_revision: 1,
      task_id: TASK_A,
    }]);
  });

  test("does not persist a matching ownership reconciliation", async () => {
    await seedTask(TASK_A, [31], 7);
    const revisions = new RevisionTracker();
    await revisions.ensure(31);
    const ownership = new OwnershipLedger(
      new MutationScheduler(),
      revisions,
      () => undefined,
    );
    const initialGets = storageGetCount;
    const initialSets = storageSetCount;

    expect(await ownership.reconcile()).toEqual([]);
    expect(storageGetCount).toBe(initialGets);
    expect(storageSetCount).toBe(initialSets);
  });

  test("reconciliation revokes a moved tab and its queued mutation", async () => {
    await seedTask(TASK_A, [11, 12]);
    const moved = tabStore.get(12);
    if (!moved) throw new Error("missing test tab");
    moved.groupId = 9;

    const scheduler = new MutationScheduler();
    const revisions = new RevisionTracker();
    const events: string[] = [];
    const ownership = new OwnershipLedger(scheduler, revisions, (event) => events.push(event));
    const activeGate = Promise.withResolvers<void>();
    const activeStarted = Promise.withResolvers<void>();
    const active = scheduler.enqueueTab(TASK_A, 12, async () => {
      activeStarted.resolve();
      await activeGate.promise;
    });
    const queued = scheduler.enqueueTab(TASK_A, 12, async () => "must not run");
    const queuedOutcome = queued.then(
      () => null,
      (error: unknown) => error,
    );
    await activeStarted.promise;

    await ownership.reconcile();
    activeGate.resolve();
    await active;

    expect((await readState()).tasks[TASK_A]?.tabIds).toEqual([11]);
    expect(await queuedOutcome).toMatchObject({ code: "ownership_revoked" });
    expect(events).toContain("ownership_revoked");
  });

  test("inherits opener ownership across popup windows without changing the active Chrome window", async () => {
    await seedTask(TASK_A, [21]);
    tabStore.set(20, {
      id: 20,
      windowId: 1,
      groupId: -1,
      active: true,
      url: "https://example.test/active",
    });
    tabStore.set(30, {
      id: 30,
      windowId: 3,
      groupId: -1,
      active: true,
      url: "https://example.test/user",
    });
    activeWindowId = 3;
    const scheduler = new MutationScheduler();
    const revisions = new RevisionTracker();
    const ownership = new OwnershipLedger(scheduler, revisions, () => undefined);
    tabStore.set(22, {
      id: 22,
      windowId: 2,
      groupId: -1,
      active: true,
      openerTabId: 21,
      url: "https://example.test/child",
    });

    await ownership.adoptOwnedChild(tabStore.get(22) ?? {});
    expect((await readState()).tasks[TASK_A]?.tabIds).toEqual([21, 22]);
    expect(tabStore.get(22)).toMatchObject({ windowId: 1, groupId: 5, active: false });
    expect(tabStore.get(20)?.active).toBe(true);
    expect(focusedWindowUpdates).toEqual([]);
    expect(activeWindowId).toBe(3);
    let taskDeletedBeforeRemove = false;
    tabRemovalProbe = async () => {
      taskDeletedBeforeRemove = (await readState()).tasks[TASK_A] === undefined;
    };
    await ownership.closeTask(TASK_A);

    expect(taskDeletedBeforeRemove).toBe(true);
    expect(removedTabIds).toEqual([21, 22]);
    expect((await readState()).tasks[TASK_A]).toBeUndefined();
  });

  test("keeps ownership deleted when one Chrome tab is already unavailable", async () => {
    await seedTask(TASK_A, [21, 22]);
    const scheduler = new MutationScheduler();
    const ownership = new OwnershipLedger(
      scheduler,
      new RevisionTracker(),
      () => undefined,
    );
    const removeTab = chrome.tabs.remove.bind(chrome.tabs);
    chrome.tabs.remove = (async (tabIds: number | number[]) => {
      const tabId = Array.isArray(tabIds) ? tabIds[0] : tabIds;
      if (tabId === 22) throw new Error("tab already closed");
      await removeTab(tabId);
    }) as typeof chrome.tabs.remove;

    expect(await ownership.closeTask(TASK_A)).toEqual([21]);
    expect(removedTabIds).toEqual([21]);
    expect((await readState()).tasks[TASK_A]).toBeUndefined();
  });

  test("finishes a task whose tab is held open by a leave-page prompt", async () => {
    vi.useFakeTimers();
    try {
      await seedTask(TASK_A, [21, 22]);
      await seedTask(TASK_B, [23], 6);
      await mutateState((state) => {
        state.tasks[TASK_A].createdTabIds = [21, 22];
        state.cleanupPolicy = "automatic";
      });
      const ownership = new OwnershipLedger(
        new MutationScheduler(),
        new RevisionTracker(),
        () => undefined,
      );
      const removeTab = chrome.tabs.remove.bind(chrome.tabs);
      chrome.tabs.remove = ((tabIds: number | number[]) => {
        const tabId = Array.isArray(tabIds) ? tabIds[0] : tabIds;
        // Chrome settles tabs.remove only once the tab is destroyed, which a beforeunload prompt defers.
        if (tabId === 22) return new Promise<void>(() => undefined);
        return removeTab(tabId);
      }) as typeof chrome.tabs.remove;

      let result: Record<string, unknown> | undefined;
      void ownership.finishTask(TASK_A, "auto").then((finished) => {
        result = finished;
      });
      for (let elapsed = 0; elapsed <= TAB_REMOVAL_WAIT_MS + 1_000 && !result; elapsed += 50) {
        await advanceTimers(50);
      }

      expect(result).toEqual({
        task_id: TASK_A,
        finished: true,
        closed_tab_ids: [21],
        retained_tab_ids: [],
      });
      expect((await readState()).tasks[TASK_A]).toBeUndefined();
      let closedOtherTask: number[] | undefined;
      void ownership.closeTask(TASK_B).then((closed) => {
        closedOtherTask = closed;
      });
      for (let turn = 0; turn < 20 && !closedOtherTask; turn += 1) await advanceTimers(0);
      expect(closedOtherTask).toEqual([23]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("moves the ownership chain past a transition that never settles", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await seedTask(TASK_A, [21]);
      await seedTask(TASK_B, [23], 6);
      const ownership = new OwnershipLedger(
        new MutationScheduler(),
        new RevisionTracker(),
        () => undefined,
      );
      const getTab = chrome.tabs.get.bind(chrome.tabs);
      chrome.tabs.get = ((tabId: number) => (
        tabId === 21 ? new Promise(() => undefined) : getTab(tabId)
      )) as typeof chrome.tabs.get;

      void ownership.finishTask(TASK_A, "auto");
      let closedOtherTask: number[] | undefined;
      void ownership.closeTask(TASK_B).then((closed) => {
        closedOtherTask = closed;
      });
      await advanceTimers(OWNERSHIP_OPERATION_HOLD_MS - 100);
      expect(closedOtherTask).toBeUndefined();
      for (let elapsed = 0; elapsed < 1_000 && !closedOtherTask; elapsed += 50) await advanceTimers(50);

      expect(closedOtherTask).toEqual([23]);
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.stringContaining("ownership operation still running"),
      }));
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  test("starts operations queued behind a stuck one one at a time", async () => {
    vi.useFakeTimers();
    try {
      const overruns: Error[] = [];
      const chain = new BoundedChain("test", 1_000, (error) => overruns.push(error));
      const started: string[] = [];
      const { promise: secondHeld, resolve: releaseSecond } = Promise.withResolvers<void>();
      void chain.run(() => new Promise<void>(() => undefined));
      void chain.run(async () => {
        started.push("second");
        await secondHeld;
      });
      void chain.run(() => {
        started.push("third");
      });

      await advanceTimers(0);
      await advanceTimers(1_000);
      expect(started).toEqual(["second"]);
      await advanceTimers(900);
      expect(started).toEqual(["second"]);

      releaseSecond();
      await advanceTimers(0);
      expect(started).toEqual(["second", "third"]);
      expect(overruns).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("an open that overran its hold cannot recreate a task that finished past it", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const create = chrome.tabs.create.bind(chrome.tabs);
    try {
      const ownership = new OwnershipLedger(
        new MutationScheduler(),
        new RevisionTracker(),
        () => undefined,
      );
      const { promise: creationReleased, resolve: releaseCreation } = Promise.withResolvers<void>();
      chrome.tabs.create = (async (options: Parameters<typeof chrome.tabs.create>[0]) => {
        await creationReleased;
        return create(options);
      }) as typeof chrome.tabs.create;

      const opening = ownership.open(TASK_B, { mode: "create", url: "https://example.test/late" });
      opening.catch(() => undefined);
      let finished: Record<string, unknown> | undefined;
      void ownership.finishTask(TASK_B, "close").then((result) => {
        finished = result;
      });
      await advanceTimers(0);
      await advanceTimers(OWNERSHIP_OPERATION_HOLD_MS + 100);
      expect(finished).toMatchObject({ task_id: TASK_B, finished: true });

      releaseCreation();
      await advanceTimers(0);
      await expect(opening).rejects.toMatchObject({ code: "ownership_denied" });
      expect((await readState()).tasks[TASK_B]).toBeUndefined();
      expect(removedTabIds).toHaveLength(1);
    } finally {
      chrome.tabs.create = create as typeof chrome.tabs.create;
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  test("explicit close preserves a tab that left its task group", async () => {
    await seedTask(TASK_A, [21, 22]);
    tabStore.get(22)!.groupId = -1;
    const ownership = new OwnershipLedger(
      new MutationScheduler(),
      new RevisionTracker(),
      () => undefined,
    );

    expect(await ownership.closeTask(TASK_A)).toEqual([21]);
    expect(removedTabIds).toEqual([21]);
    expect(tabStore.has(22)).toBe(true);
    expect((await readState()).tasks[TASK_A]).toBeUndefined();
  });

  test("automatic finish closes created tabs and releases adopted tabs", async () => {
    await seedTask(TASK_A, [21, 22]);
    await mutateState((state) => {
      state.tasks[TASK_A].createdTabIds = [22];
      state.cleanupPolicy = "automatic";
    });
    const ownership = new OwnershipLedger(
      new MutationScheduler(),
      new RevisionTracker(),
      () => undefined,
    );

    const result = await ownership.finishTask(TASK_A, "auto");

    expect(result).toEqual({
      task_id: TASK_A,
      finished: true,
      closed_tab_ids: [22],
      retained_tab_ids: [21],
    });
    expect(removedTabIds).toEqual([22]);
    expect(tabStore.get(21)?.groupId).toBe(-1);
    expect((await readState()).tasks[TASK_A]).toBeUndefined();
  });

  test("automatic finish preserves a created tab that left its task group", async () => {
    await seedTask(TASK_A, [21, 22]);
    await mutateState((state) => {
      state.tasks[TASK_A].createdTabIds = [21, 22];
      state.cleanupPolicy = "automatic";
    });
    tabStore.get(22)!.groupId = -1;
    const ownership = new OwnershipLedger(
      new MutationScheduler(),
      new RevisionTracker(),
      () => undefined,
    );

    const result = await ownership.finishTask(TASK_A, "auto");

    expect(result).toMatchObject({
      finished: true,
      closed_tab_ids: [21],
      retained_tab_ids: [22],
    });
    expect(removedTabIds).toEqual([21]);
    expect(tabStore.has(22)).toBe(true);
    expect((await readState()).tasks[TASK_A]).toBeUndefined();
  });

  test("explicit finish keep list overrides close disposition", async () => {
    await seedTask(TASK_A, [21, 22]);
    await mutateState((state) => {
      state.tasks[TASK_A].createdTabIds = [21, 22];
    });
    const ownership = new OwnershipLedger(
      new MutationScheduler(),
      new RevisionTracker(),
      () => undefined,
    );

    const result = await ownership.finishTask(TASK_A, "close", [22]);

    expect(result).toMatchObject({
      finished: true,
      closed_tab_ids: [21],
      retained_tab_ids: [22],
    });
    expect(removedTabIds).toEqual([21]);
    expect(tabStore.get(22)?.groupId).toBe(-1);
  });

  test("ask cleanup policy defers without releasing ownership", async () => {
    await seedTask(TASK_A, [21]);
    await mutateState((state) => {
      state.tasks[TASK_A].createdTabIds = [21];
      state.cleanupPolicy = "ask";
    });
    const ownership = new OwnershipLedger(
      new MutationScheduler(),
      new RevisionTracker(),
      () => undefined,
    );

    const result = await ownership.finishTask(TASK_A, "auto");

    expect(result).toMatchObject({
      finished: false,
      deferred: "user_confirmation",
      retained_tab_ids: [21],
    });
    expect(removedTabIds).toEqual([]);
    expect((await readState()).tasks[TASK_A]?.state).toBe("completed");
  });

  test("does not adopt a tab opened by an unowned opener even when Chrome groups it with a task", async () => {
    await seedTask(TASK_A, [21]);
    tabStore.set(99, {
      id: 99,
      windowId: 1,
      groupId: -1,
      active: true,
      url: "chrome-extension://agenttab/popup.html",
    });
    tabStore.set(22, {
      id: 22,
      windowId: 1,
      groupId: 5,
      active: false,
      openerTabId: 99,
      url: "https://example.test/child",
    });
    const ownership = new OwnershipLedger(
      new MutationScheduler(),
      new RevisionTracker(),
      () => undefined,
    );

    await ownership.adoptOwnedChild(tabStore.get(22) ?? {});

    expect((await readState()).tasks[TASK_A]?.tabIds).toEqual([21]);
    expect(tabStore.get(22)).toMatchObject({ windowId: 1, groupId: 5, active: false });
    expect(removedTabIds).toEqual([]);
  });

  test("adopts a debugger-correlated popup despite Chrome's wrong opener and inherited group", async () => {
    await seedTask(TASK_A, [21]);
    tabStore.set(99, {
      id: 99,
      windowId: 1,
      groupId: 9,
      active: true,
      url: "chrome-extension://agenttab/popup.html",
    });
    tabStore.set(22, {
      id: 22,
      windowId: 1,
      groupId: 9,
      active: false,
      openerTabId: 99,
      url: "https://example.test/child",
    });
    const ownership = new OwnershipLedger(
      new MutationScheduler(),
      new RevisionTracker(),
      () => undefined,
    );

    await ownership.adoptOwnedChild(tabStore.get(22) ?? {}, 21);

    expect((await readState()).tasks[TASK_A]?.tabIds).toEqual([21, 22]);
    expect(tabStore.get(22)).toMatchObject({ windowId: 1, groupId: 5, active: false });
  });

  test("opens a page-requested window as an inactive tab in the requesting task", async () => {
    await seedTask(TASK_A, [21]);
    tabStore.set(20, { id: 20, windowId: 1, groupId: -1, active: true });
    const ownership = new OwnershipLedger(
      new MutationScheduler(),
      new RevisionTracker(),
      () => undefined,
    );

    const childTabId = await ownership.openRequestedChild(21, "https://example.test/report");

    expect((await readState()).tasks[TASK_A]?.tabIds).toEqual([21, childTabId]);
    expect(tabStore.get(childTabId)).toMatchObject({
      windowId: 1,
      groupId: 5,
      active: false,
      url: "https://example.test/report",
    });
    expect(tabStore.get(20)?.active).toBe(true);
    await expect(ownership.openRequestedChild(20, "https://example.test/other")).rejects.toMatchObject({
      code: "ownership_denied",
    });
  });

  test("preserves a child in a foreign tab group despite its owned opener", async () => {
    await seedTask(TASK_A, [21]);
    tabStore.set(22, {
      id: 22,
      windowId: 1,
      groupId: 9,
      active: false,
      openerTabId: 21,
      url: "https://example.test/child",
    });
    const ownership = new OwnershipLedger(
      new MutationScheduler(),
      new RevisionTracker(),
      () => undefined,
    );

    await ownership.adoptOwnedChild(tabStore.get(22) ?? {});

    expect((await readState()).tasks[TASK_A]?.tabIds).toEqual([21]);
    expect(tabStore.get(22)).toMatchObject({ windowId: 1, groupId: 9, active: false });
    expect(removedTabIds).toEqual([]);
  });

  test("closes a task before a queued tab mutation can execute", async () => {
    await seedTask(TASK_A, [23]);
    const scheduler = new MutationScheduler();
    const ownership = new OwnershipLedger(scheduler, new RevisionTracker(), () => undefined);
    const activeGate = Promise.withResolvers<void>();
    const activeStarted = Promise.withResolvers<void>();
    const active = scheduler.enqueueTab(TASK_A, 23, async () => {
      activeStarted.resolve();
      await activeGate.promise;
    });
    const queued = scheduler.enqueueTab(TASK_A, 23, async () => "must not run");
    const queuedOutcome = queued.then(
      () => null,
      (error: unknown) => error,
    );

    await activeStarted.promise;
    await ownership.closeTask(TASK_A);
    activeGate.resolve();
    await active;

    expect(await queuedOutcome).toMatchObject({ code: "ownership_revoked" });
    expect(removedTabIds).toEqual([23]);
    expect((await readState()).tasks[TASK_A]).toBeUndefined();
  });
});

describe("advisory handoff notices", () => {
  test("creates a task-scoped notice without pausing, task-state changes, or focus", async () => {
    await seedTask(TASK_A, [31]);
    const scheduler = new MutationScheduler();
    const revisions = new RevisionTracker();
    const ownership = new OwnershipLedger(scheduler, revisions, () => undefined);
    const handoff = new HandoffController(scheduler, revisions, ownership);
    const pageRevision = await revisions.ensure(31);
    const scrubbed: number[] = [];
    handoff.setScrubber(async (tabId) => {
      scrubbed.push(tabId);
    });

    const notice = await handoff.request(TASK_A, {
      operation: "request",
      tab_id: 31,
      expected_page_revision: pageRevision,
      prompt: "Complete authentication",
      timeout_ms: 60_000,
    });

    expect(notice).toMatchObject({
      task_id: TASK_A,
      tab_id: 31,
      status: "open",
      prompt: "Complete authentication",
    });
    expect(typeof notice.notice_id).toBe("string");
    expect(scheduler.isAccepting()).toBe(true);
    expect((await readState()).tasks[TASK_A]?.state).toBe("working");
    expect(scrubbed).toEqual([31]);
  });

  test("keeps a notice without timeout_ms open and arms expiry only for a timed notice", async () => {
    await seedTask(TASK_A, [32, 33]);
    const scheduler = new MutationScheduler();
    const revisions = new RevisionTracker();
    const ownership = new OwnershipLedger(scheduler, revisions, () => undefined);
    const handoff = new HandoffController(scheduler, revisions, ownership);

    const lasting = await handoff.request(TASK_A, {
      operation: "request",
      tab_id: 32,
      expected_page_revision: await revisions.ensure(32),
      prompt: "Create the API key",
    });
    expect(lasting).not.toHaveProperty("expires_at_ms");
    expect(alarmCreates.filter((alarm) => alarm.name === HANDOFF_ALARM)).toEqual([]);

    const timed = await handoff.request(TASK_A, {
      operation: "request",
      tab_id: 33,
      expected_page_revision: await revisions.ensure(33),
      prompt: "Approve the sign-in",
      timeout_ms: 60_000,
    });
    expect(timed.expires_at_ms).toBe(Number(timed.started_at_ms) + 60_000);
    expect(alarmCreates.filter((alarm) => alarm.name === HANDOFF_ALARM).at(-1)?.when).toBe(Number(timed.expires_at_ms));

    await mutateState((state) => {
      const stored = state.notices[String(timed.notice_id)];
      if (stored) stored.expiresAtMs = stored.startedAtMs;
    });
    await handoff.expire();
    expect((await handoff.status(TASK_A, String(timed.notice_id))).status).toBe("expired");
    expect(await handoff.status(TASK_A, String(lasting.notice_id))).toMatchObject({ status: "open" });
    expect(shownNotifications.has(`agenttab-handoff:${lasting.notice_id}`)).toBe(true);
  });

  test("waits for admitted same-tab work before detaching for human interaction", async () => {
    await seedTask(TASK_A, [37]);
    const scheduler = new MutationScheduler();
    const revisions = new RevisionTracker();
    const ownership = new OwnershipLedger(scheduler, revisions, () => undefined);
    const handoff = new HandoffController(scheduler, revisions, ownership);
    const pageRevision = await revisions.ensure(37);
    const activeGate = Promise.withResolvers<void>();
    const activeStarted = Promise.withResolvers<void>();
    const active = scheduler.enqueueTab(TASK_A, 37, async () => {
      activeStarted.resolve();
      await activeGate.promise;
    });
    const scrubbed: number[] = [];
    handoff.setScrubber(async (tabId) => {
      scrubbed.push(tabId);
    });

    await activeStarted.promise;
    const requested = handoff.request(TASK_A, {
      operation: "request",
      tab_id: 37,
      expected_page_revision: pageRevision,
      prompt: "Wait",
    });
    await Promise.resolve();
    expect(scrubbed).toEqual([]);
    activeGate.resolve();
    await active;
    await requested;
    expect(scrubbed).toEqual([37]);
  });

  test("publishes independent pause transitions without notice events", async () => {
    const scheduler = new MutationScheduler();
    const revisions = new RevisionTracker();
    const ownership = new OwnershipLedger(scheduler, revisions, () => undefined);
    const events: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const handoff = new HandoffController(scheduler, revisions, ownership, (event, payload) => {
      events.push({ event, payload });
    });

    await handoff.pause();
    await handoff.resume();

    expect(events).toEqual([
      { event: "pause_changed", payload: { paused: true } },
      { event: "pause_changed", payload: { paused: false } },
    ]);
  });

  test("does not record a notice when ownership is revoked during privacy cleanup", async () => {
    await seedTask(TASK_A, [36]);
    const scheduler = new MutationScheduler();
    const revisions = new RevisionTracker();
    const ownership = new OwnershipLedger(scheduler, revisions, () => undefined);
    const handoff = new HandoffController(scheduler, revisions, ownership);
    const pageRevision = await revisions.ensure(36);
    handoff.setScrubber(async () => {
      await ownership.revoke(36, "tab_removed");
    });

    await expect(handoff.request(TASK_A, {
      operation: "request",
      tab_id: 36,
      expected_page_revision: pageRevision,
      prompt: "Race",
    })).rejects.toMatchObject({ code: "ownership_denied" });
    expect(Object.values((await readState()).notices)).toEqual([]);
  });

  test("keeps delayed IDs terminal, enforces task isolation, and resolves only after inspection", async () => {
    await seedTask(TASK_A, [33]);
    await seedTask(TASK_B, [34], 6);
    const scheduler = new MutationScheduler();
    const revisions = new RevisionTracker();
    const ownership = new OwnershipLedger(scheduler, revisions, () => undefined);
    const handoff = new HandoffController(scheduler, revisions, ownership);
    const pageRevision = await revisions.ensure(33);
    scriptResult = false;

    const first = await handoff.request(TASK_A, {
      operation: "request",
      tab_id: 33,

      expected_page_revision: pageRevision,
      prompt: "First",
      completion: { kind: "selector", value: "#signed-in" },
    });
    const second = await handoff.request(TASK_A, {
      operation: "request",
      tab_id: 33,
      expected_page_revision: pageRevision,
      prompt: "Replacement",
      completion: { kind: "selector", value: "#signed-in" },
    });
    const firstId = String(first.notice_id);
    const secondId = String(second.notice_id);

    expect((await handoff.status(TASK_A, firstId)).status).toBe("dismissed");
    await expect(handoff.status(TASK_B, secondId)).rejects.toMatchObject({ code: "ownership_denied" });
    await expect(handoff.resolve(TASK_A, secondId)).rejects.toMatchObject({ code: "completion_not_met" });
    expect((await handoff.status(TASK_A, secondId)).status).toBe("open");

    scriptResult = true;
    expect((await handoff.resolve(TASK_A, secondId)).status).toBe("resolved");
    expect((await handoff.resolve(TASK_A, secondId)).status).toBe("resolved");
    expect(scheduler.isAccepting()).toBe(true);
  });

  test("expires notices without unpausing, cancelling tasks, or reporting success", async () => {
    await seedTask(TASK_A, [32]);
    const scheduler = new MutationScheduler();
    const revisions = new RevisionTracker();
    const ownership = new OwnershipLedger(scheduler, revisions, () => undefined);
    const handoff = new HandoffController(scheduler, revisions, ownership);
    const pageRevision = await revisions.ensure(32);
    await mutateState((state) => {
      state.paused = true;
      state.notices.expired = {
        noticeId: "expired",
        taskId: TASK_A,
        tabId: 32,
        expectedRevision: pageRevision,
        prompt: "Expired",
        status: "open",
        startedAtMs: 1,
        expiresAtMs: 2,
      };
    });
    scheduler.setInitialPaused(true);

    await handoff.restore();

    expect((await handoff.status(TASK_A, "expired")).status).toBe("expired");
    expect((await readState()).paused).toBe(true);
    expect((await readState()).tasks[TASK_A]?.state).toBe("working");
    expect(scheduler.isAccepting()).toBe(false);
  });

  test("clears all notices only when the owning task finishes", async () => {
    await seedTask(TASK_A, [35]);
    const scheduler = new MutationScheduler();
    const revisions = new RevisionTracker();
    const ownership = new OwnershipLedger(scheduler, revisions, () => undefined);
    const handoff = new HandoffController(scheduler, revisions, ownership);
    const pageRevision = await revisions.ensure(35);
    await handoff.request(TASK_A, {
      operation: "request",
      tab_id: 35,
      expected_page_revision: pageRevision,
      prompt: "Complete payment",
    });

    expect(await handoff.clearForTask(TASK_A)).toBe(true);
    expect(Object.values((await readState()).notices)).toEqual([]);
  });

  test("shows a system notification that focuses the noticed tab only when the user clicks it", async () => {
    await seedTask(TASK_A, [38]);
    const scheduler = new MutationScheduler();
    const revisions = new RevisionTracker();
    const ownership = new OwnershipLedger(scheduler, revisions, () => undefined);
    const handoff = new HandoffController(scheduler, revisions, ownership);
    const notice = await handoff.request(TASK_A, {
      operation: "request",
      tab_id: 38,
      expected_page_revision: await revisions.ensure(38),
      prompt: "Approve the sign-in on your phone",
    });
    const noticeId = String(notice.notice_id);
    const notificationId = `agenttab-handoff:${noticeId}`;

    expect(shownNotifications.get(notificationId)).toMatchObject({
      message: "Approve the sign-in on your phone",
      contextMessage: "Click to open the example.test tab",
      requireInteraction: true,
    });
    expect(handoffNoticeIdFromNotification(notificationId)).toBe(noticeId);
    expect(handoffNoticeIdFromNotification("agenttab-handoff:")).toBeUndefined();
    expect(handoffNoticeIdFromNotification("other-extension-notice")).toBeUndefined();
    expect(focusedWindowUpdates).toEqual([]);
    expect(tabStore.get(38)?.active).not.toBe(true);

    expect(await handoff.openFromNotification(noticeId)).toMatchObject({ status: "open", focused: true });
    expect(tabStore.get(38)?.active).toBe(true);
    expect(focusedWindowUpdates).toEqual([1]);
    expect(shownNotifications.has(notificationId)).toBe(false);
    expect((await handoff.status(TASK_A, noticeId)).status).toBe("open");
  });

  test("retires the notification of every notice that stops being open", async () => {
    await seedTask(TASK_A, [39, 40, 41, 42]);
    const scheduler = new MutationScheduler();
    const revisions = new RevisionTracker();
    const ownership = new OwnershipLedger(scheduler, revisions, () => undefined);
    const handoff = new HandoffController(scheduler, revisions, ownership);
    const request = async (tabId: number) =>
      String((await handoff.request(TASK_A, {
        operation: "request",
        tab_id: tabId,
        expected_page_revision: await revisions.ensure(tabId),
        prompt: `Tab ${tabId}`,
      })).notice_id);
    const shown = () => [...shownNotifications.keys()].sort();

    const replaced = await request(39);
    const replacement = await request(39);
    expect(shown()).toEqual([`agenttab-handoff:${replacement}`]);
    expect((await handoff.status(TASK_A, replaced)).status).toBe("dismissed");

    await handoff.dismiss(TASK_A, replacement);
    expect(shown()).toEqual([]);

    const resolved = await request(40);
    await handoff.resolve(TASK_A, resolved);
    const cancelled = await request(41);
    await handoff.cancelForTab(41);
    expect((await handoff.status(TASK_A, cancelled)).status).toBe("dismissed");
    expect(shown()).toEqual([]);

    const expiring = await request(42);
    await mutateState((state) => {
      const stored = state.notices[expiring];
      if (stored) stored.expiresAtMs = stored.startedAtMs;
    });
    await handoff.expire();
    expect((await handoff.status(TASK_A, expiring)).status).toBe("expired");
    expect(shown()).toEqual([]);

    const finished = await request(40);
    expect(shown()).toEqual([`agenttab-handoff:${finished}`]);
    await handoff.clearForTask(TASK_A);
    expect(shown()).toEqual([]);
  });

  test("clicking an ended notice's notification retires it without focusing anything", async () => {
    await seedTask(TASK_A, [43]);
    const scheduler = new MutationScheduler();
    const revisions = new RevisionTracker();
    const ownership = new OwnershipLedger(scheduler, revisions, () => undefined);
    const handoff = new HandoffController(scheduler, revisions, ownership);
    const noticeId = String((await handoff.request(TASK_A, {
      operation: "request",
      tab_id: 43,
      expected_page_revision: await revisions.ensure(43),
      prompt: "Solve the puzzle",
    })).notice_id);
    await mutateState((state) => {
      const stored = state.notices[noticeId];
      if (stored) stored.status = "dismissed";
    });

    expect(await handoff.openFromNotification(noticeId)).toMatchObject({ status: "dismissed" });
    expect(focusedWindowUpdates).toEqual([]);
    expect(shownNotifications.size).toBe(0);
  });
});

describe("tab removal", () => {
  test("treats a concurrently removed tab as closed without hiding other failures", async () => {
    tabStore.set(77, {
      id: 77,
      windowId: 1,
      groupId: 5,
      url: "https://example.test/",
    });
    Object.assign(chrome.tabs, {
      async remove(tabId: number | number[]) {
        tabStore.delete(Array.isArray(tabId) ? tabId[0] : tabId);
        throw new Error("No tab with given id");
      },
      async get(tabId: number) {
        const tab = tabStore.get(tabId);
        if (!tab) throw new Error("No tab with given id");
        return clone(tab);
      },
    });

    await expect(removeTabIfPresent(77)).resolves.toBe(true);

    tabStore.set(78, {
      id: 78,
      windowId: 1,
      groupId: 5,
      url: "https://example.test/",
    });
    Object.assign(chrome.tabs, {
      async remove() {
        throw new Error("Tabs cannot be edited");
      },
    });
    await expect(removeTabIfPresent(78)).rejects.toThrow("Tabs cannot be edited");
  });

  test("returns a close action while a leave-page prompt holds the tab open", async () => {
    await mutateState((state) => {
      state.skipCommitReview = true;
    });
    const revisions = new RevisionTracker();
    const released: number[] = [];
    const runtime = new StandardBrowserRuntime(
      revisions,
      async (tabId) => {
        released.push(tabId);
      },
      () => undefined,
    );
    const pageRevision = await revisions.ensure(7);
    // Chrome settles tabs.remove only once the tab is destroyed, which a beforeunload prompt defers.
    Object.assign(chrome.tabs, { remove: () => new Promise<void>(() => undefined) });
    vi.useFakeTimers();
    try {
      let actions: unknown;
      void runtime.act(TASK_A, 7, pageRevision, [{ kind: "close" }]).then((execution) => {
        actions = execution.result?.actions;
      });
      for (let elapsed = 0; elapsed <= TAB_REMOVAL_WAIT_MS + 1_000 && actions === undefined; elapsed += 50) {
        await advanceTimers(50);
      }

      expect(actions).toEqual([{ kind: "close", started: true, close_pending: true }]);
      expect(released).toEqual([7]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("native bridge transport", () => {
  test("reconciles hello, resets backoff only after ready, and pauses on disconnect", async () => {
    const scheduler = new MutationScheduler();
    const revisions = new RevisionTracker();
    const ownership = new OwnershipLedger(scheduler, revisions, () => undefined);
    await seedTask(TASK_A, [44], 12);
    const port = new MockNativePort();
    nativePort = port;
    scheduler.disconnect();
    const bridge = new NativeBridge(scheduler, ownership, async (command) => ({
      protocol: "agenttab.native",
      version: 1,
      kind: "response",
      request_id: command.request_id,
      outcome: "completed",
      result: {},
    }));

    await bridge.connect();
    expect(port.posted[0]).toMatchObject({
      protocol: "agenttab.native",
      version: 1,
      kind: "hello",
      extension_version: "2.0.0+kept-tab-reattach-v1",
      inventory: [{
        tab_id: 44,
        window_id: 1,
        group_id: 12,
        url: "https://example.test/",
        page_revision: 1,
        task_id: TASK_A,
      }],
      paused: false,
      staged_commits: [],
    });
    expect(scheduler.isAccepting()).toBe(false);

    port.receive({
      protocol: "agenttab.native",
      version: 1,
      kind: "ready",
      host_version: "0.2.0",
      state: "ready",
    });
    await waitForCondition(() => scheduler.isAccepting());
    expect(scheduler.isAccepting()).toBe(true);
    expect(alarmClears).toContain(RECONNECT_ALARM);

    let lastErrorReads = 0;
    Object.defineProperty(chrome.runtime, "lastError", {
      configurable: true,
      get() {
        lastErrorReads += 1;
        return { message: "Native host has exited." };
      },
    });
    const disconnectedAt = Date.now();
    port.disconnect();
    expect(scheduler.isAccepting()).toBe(false);
    expect(alarmCreates.at(-1)).toMatchObject({ name: RECONNECT_ALARM });
    expect(alarmCreates.at(-1)?.when).toBeGreaterThanOrEqual(disconnectedAt + 30_000);
    expect(alarmCreates.at(-1)?.when).toBeLessThanOrEqual(Date.now() + 30_000);
    expect(lastErrorReads).toBe(1);

    const reconnectPort = new MockNativePort();
    nativePort = reconnectPort;
    await bridge.reconnectFromAlarm(RECONNECT_ALARM);
    reconnectPort.receive({
      protocol: "agenttab.native",
      version: 1,
      kind: "ready",
      host_version: "0.2.0",
      state: "ready",
    });
    await waitForCondition(() => scheduler.isAccepting());
  });

  test("uses an in-worker timer for fast reconnects with a 30-second alarm fallback", async () => {
    const scheduler = new MutationScheduler();
    const ownership = new OwnershipLedger(scheduler, new RevisionTracker(), () => undefined);
    const scheduled: Array<{ callback: () => void; delayMs: number; cancelled: boolean }> = [];
    const disconnectedAt = 123_000;
    const bridge = new NativeBridge(
      scheduler,
      ownership,
      async () => {
        throw new Error("command handler must not run");
      },
      undefined,
      undefined,
      {
        now: () => disconnectedAt,
        schedule: (callback, delayMs) => {
          const timer = { callback, delayMs, cancelled: false };
          scheduled.push(timer);
          return () => {
            timer.cancelled = true;
          };
        },
      },
    );

    await bridge.connect();

    expect(alarmCreates).toEqual([{
      name: RECONNECT_ALARM,
      when: disconnectedAt + 30_000,
    }]);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.delayMs).toBe(1_000);

    scheduled[0]?.callback();
    await waitForCondition(() => scheduled.length === 2);
    expect(scheduled[1]?.delayMs).toBe(2_000);
    expect(alarmCreates).toHaveLength(1);

    const recoveredPort = new MockNativePort();
    nativePort = recoveredPort;

    scheduled[1]?.callback();
    await waitForCondition(() => recoveredPort.posted.length > 0);
    expect(recoveredPort.posted[0]).toMatchObject({ kind: "hello" });
    expect(alarmCreates).toHaveLength(1);

    recoveredPort.receive({
      protocol: "agenttab.native",
      version: 1,
      kind: "ready",
      host_version: "0.2.0",
      state: "ready",
    });
    await waitForCondition(() => alarmClears.includes(RECONNECT_ALARM));
  });

  test("recycles a connected native port that never completes its ready handshake", async () => {
    const scheduler = new MutationScheduler();
    const ownership = new OwnershipLedger(scheduler, new RevisionTracker(), () => undefined);
    const hangingPort = new MockNativePort();
    nativePort = hangingPort;
    const scheduled: Array<{ callback: () => void; delayMs: number }> = [];
    const now = 456_000;
    const bridge = new NativeBridge(
      scheduler,
      ownership,
      async () => {
        throw new Error("command handler must not run");
      },
      undefined,
      undefined,
      {
        now: () => now,
        schedule: (callback, delayMs) => {
          scheduled.push({ callback, delayMs });
          return () => undefined;
        },
      },
    );

    await bridge.connect();
    expect(hangingPort.posted[0]).toMatchObject({ kind: "hello" });
    expect(alarmCreates).toEqual([{
      name: RECONNECT_ALARM,
      when: now + 30_000,
    }]);

    await bridge.reconnectFromAlarm(RECONNECT_ALARM);

    expect(hangingPort.disconnectCount).toBe(1);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.delayMs).toBe(1_000);
    expect(alarmCreates).toHaveLength(2);

    const recoveredPort = new MockNativePort();
    nativePort = recoveredPort;
    scheduled[0]?.callback();
    await waitForCondition(() => recoveredPort.posted.length > 0);
    recoveredPort.receive({
      protocol: "agenttab.native",
      version: 1,
      kind: "ready",
      host_version: "0.2.0",
      state: "ready",
    });
    await waitForCondition(() => scheduler.isAccepting());
  });

  test("serializes commands behind ready reconciliation", async () => {
    const scheduler = new MutationScheduler();
    const ownership = new OwnershipLedger(scheduler, new RevisionTracker(), () => undefined);
    const port = new MockNativePort();
    nativePort = port;
    const reconciliationStarted = Promise.withResolvers<void>();
    const allowReconciliation = Promise.withResolvers<void>();
    const handledRequests: string[] = [];
    const bridge = new NativeBridge(
      scheduler,
      ownership,
      async (command) => {
        handledRequests.push(command.request_id);
        return {
          protocol: "agenttab.native",
          version: 1,
          kind: "response",
          request_id: command.request_id,
          outcome: "completed",
          result: {},
        };
      },
      undefined,
      async () => {
        reconciliationStarted.resolve();
        await allowReconciliation.promise;
      },
    );
    await bridge.connect();

    port.receive({
      protocol: "agenttab.native",
      version: 1,
      kind: "ready",
      host_version: "0.2.0",
      state: "ready",
      discard_staged_tokens: [],
    });
    port.receive({
      protocol: "agenttab.native",
      version: 1,
      kind: "command",
      request_id: "018f47b8-2f80-7c20-9c77-f8a38c9e6230",
      task_id: TASK_A,
      connection_id: NATIVE_CONNECTION_ID,
      method: "browser_tabs",
      params: {},
    });
    await reconciliationStarted.promise;
    expect(handledRequests).toEqual([]);
    expect(port.disconnectCount).toBe(0);

    allowReconciliation.resolve();
    await waitForCondition(() => handledRequests.length === 1);
    expect(handledRequests).toEqual(["018f47b8-2f80-7c20-9c77-f8a38c9e6230"]);
    expect(port.posted.at(-1)).toMatchObject({
      kind: "response",
      request_id: "018f47b8-2f80-7c20-9c77-f8a38c9e6230",
      outcome: "completed",
    });
  });

  test("omits oversized URLs from inventory events without disconnecting", async () => {
    const scheduler = new MutationScheduler();
    const ownership = new OwnershipLedger(scheduler, new RevisionTracker(), () => undefined);
    const port = new MockNativePort();
    nativePort = port;
    const bridge = new NativeBridge(scheduler, ownership, async () => {
      throw new Error("command handler must not run");
    });
    await bridge.connect();
    port.receive({
      protocol: "agenttab.native",
      version: 1,
      kind: "ready",
      host_version: "0.2.0",
      state: "ready",
    });
    await waitForCondition(() => alarmClears.includes(RECONNECT_ALARM));

    bridge.sendEvent("inventory", {
      inventory: [{
        tab_id: 44,
        window_id: 1,
        group_id: 12,
        url: `https://example.test/${"x".repeat(16_384)}`,
        page_revision: 1,
      }],
    });

    expect(port.posted.at(-1)).toMatchObject({
      kind: "event",
      event: "inventory",
      payload: { inventory: [{ tab_id: 44, url: "" }] },
    });
    expect(port.disconnectCount).toBe(0);
  });

  test("serializes inventory snapshots so a slow older snapshot cannot publish last", async () => {
    const scheduler = new MutationScheduler();
    const revisions = new RevisionTracker();
    const events: Array<Record<string, unknown>> = [];
    const ownership = new OwnershipLedger(scheduler, revisions, (event, payload) => {
      if (event === "inventory") events.push(payload);
    });
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let inventoryCalls = 0;
    ownership.inventory = async () => {
      inventoryCalls += 1;
      const revision = inventoryCalls;
      if (revision === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      return [{
        tab_id: 44,
        window_id: 1,
        group_id: 12,
        url: "https://example.test/",
        page_revision: revision,
        task_id: TASK_A,
      }];
    };

    const firstPublication = ownership.publishInventory();
    await firstStarted.promise;
    const secondPublication = ownership.publishInventory();
    await flushPromiseQueue();
    expect(inventoryCalls).toBe(1);

    releaseFirst.resolve();
    await Promise.all([firstPublication, secondPublication]);

    expect(inventoryCalls).toBe(2);
    expect(events.map((payload) => {
      const inventory = payload.inventory as Array<Record<string, unknown>>;
      return inventory[0]?.page_revision;
    })).toEqual([1, 2]);
  });


  test("processes event acknowledgments while a command remains in flight", async () => {
    const scheduler = new MutationScheduler();
    scheduler.disconnect();
    const ownership = new OwnershipLedger(scheduler, new RevisionTracker(), () => undefined);
    const port = new MockNativePort();
    nativePort = port;
    const commandStarted = Promise.withResolvers<void>();
    const releaseCommand = Promise.withResolvers<void>();
    const requestId = "018f47b8-2f80-7c20-9c77-f8a38c9e6231";
    const bridge = new NativeBridge(scheduler, ownership, async (command) => {
      commandStarted.resolve();
      await releaseCommand.promise;
      return {
        protocol: "agenttab.native",
        version: 1,
        kind: "response",
        request_id: command.request_id,
        outcome: "completed",
        result: {},
      };
    });
    await bridge.connect();
    port.receive({
      protocol: "agenttab.native",
      version: 1,
      kind: "ready",
      host_version: "0.2.0",
      state: "ready",
    });
    await waitForCondition(() => alarmClears.includes(RECONNECT_ALARM));

    port.receive({
      protocol: "agenttab.native",
      version: 1,
      kind: "command",
      request_id: requestId,
      task_id: TASK_A,
      connection_id: NATIVE_CONNECTION_ID,
      method: "browser_wait",
      params: { tab_id: 44, condition: { kind: "load" } },
    });
    await commandStarted.promise;
    const approval = bridge.approvePopupCommit("review-handle-while-waiting", TASK_A, 44);
    const event = port.posted.at(-1) as Record<string, unknown>;
    const eventId = event.event_id;
    if (typeof eventId !== "string") throw new Error("popup approval event id is missing");
    let approvalSettled = false;
    const settledApproval = approval.then((result) => {
      approvalSettled = true;
      return result;
    });
    port.receive({
      protocol: "agenttab.native",
      version: 1,
      kind: "event_ack",
      event: "popup_commit_approved",
      event_id: eventId,
      outcome: "completed",
      result: { receipt_id: "receipt-while-waiting" },
    });

    await waitForCondition(() => approvalSettled);
    await expect(settledApproval).resolves.toEqual({ receipt_id: "receipt-while-waiting" });
    expect(port.posted.some(
      (message) =>
        message !== null &&
        typeof message === "object" &&
        (message as Record<string, unknown>).kind === "response" &&
        (message as Record<string, unknown>).request_id === requestId,
    )).toBe(false);

    releaseCommand.resolve();
    await waitForCondition(() =>
      port.posted.some(
        (message) =>
          message !== null &&
          typeof message === "object" &&
          (message as Record<string, unknown>).kind === "response" &&
          (message as Record<string, unknown>).request_id === requestId,
      ),
    );
  });

  test("sends a popup approval by opaque review handle and requires a host acknowledgment", async () => {
    const scheduler = new MutationScheduler();
    const ownership = new OwnershipLedger(scheduler, new RevisionTracker(), () => undefined);
    const port = new MockNativePort();
    nativePort = port;
    const bridge = new NativeBridge(scheduler, ownership, async () => {
      throw new Error("command handler must not run");
    });
    await bridge.connect();
    port.receive({
      protocol: "agenttab.native",
      version: 1,
      kind: "ready",
      host_version: "0.2.0",
      state: "ready",
    });
    await waitForCondition(() => alarmClears.includes(RECONNECT_ALARM));

    const approval = bridge.approvePopupCommit("review-handle-opaque", TASK_A, 44);
    const event = port.posted.at(-1) as Record<string, unknown>;
    expect(event).toMatchObject({
      kind: "event",
      event: "popup_commit_approved",
      payload: { review_handle: "review-handle-opaque", task_id: TASK_A, tab_id: 44 },
    });
    expect(JSON.stringify(event)).not.toContain("native_token");
    const eventId = event.event_id;
    if (typeof eventId !== "string") throw new Error("popup approval event id is missing");
    port.receive({
      protocol: "agenttab.native",
      version: 1,
      kind: "event_ack",
      event: "popup_commit_approved",
      event_id: eventId,
      outcome: "completed",
      result: { receipt_id: "receipt-popup-approval" },
    });
    await expect(approval).resolves.toEqual({ receipt_id: "receipt-popup-approval" });
  });
  test("disconnects on a malformed ready frame", async () => {
    const scheduler = new MutationScheduler();
    const ownership = new OwnershipLedger(scheduler, new RevisionTracker(), () => undefined);
    const port = new MockNativePort();
    nativePort = port;
    const bridge = new NativeBridge(scheduler, ownership, async () => {
      throw new Error("command handler must not run");
    });
    await bridge.connect();

    port.receive({
      protocol: "agenttab.native",
      version: 1,
      kind: "ready",
      host_version: "0.2.0",
      state: "ready",
      unexpected: true,
    });

    await waitForCondition(() => port.disconnectCount === 1);
    expect(scheduler.isAccepting()).toBe(false);
  });
});

describe("startup lifecycle", () => {
  test("shares concurrent initialization and retries after a rejected attempt", async () => {
    let attempts = 0;
    const startup = new IdempotentStartup(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient startup failure");
    });

    const first = startup.start();
    const concurrent = startup.start();
    expect(first).toBe(concurrent);
    expect(startup.phase).toBe("starting");
    await expect(first).rejects.toThrow("transient startup failure");
    expect(startup.phase).toBe("idle");

    await expect(startup.start()).resolves.toBeUndefined();
    expect(startup.phase).toBe("ready");
    await expect(startup.start()).resolves.toBeUndefined();
    expect(attempts).toBe(2);
  });

  test("replays queued Chrome event work after a later event retries startup", async () => {
    let attempts = 0;
    const startupErrors: unknown[] = [];
    const completed = Promise.withResolvers<void>();
    const operations: string[] = [];
    const startup = new IdempotentStartup(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("storage temporarily unavailable");
    });
    const queue = new StartupOperationQueue(
      startup,
      (error) => startupErrors.push(error),
    );

    queue.enqueue(() => {
      operations.push("tab-created");
    });
    await waitForCondition(() => startupErrors.length === 1);
    expect(operations).toEqual([]);

    queue.enqueue(() => {
      operations.push("tab-updated");
      completed.resolve();
    });
    await completed.promise;

    expect(attempts).toBe(2);
    expect(operations).toEqual(["tab-created", "tab-updated"]);
  });

  test("drains retained Chrome event work when a direct caller retries startup", async () => {
    let attempts = 0;
    const startupFailed = Promise.withResolvers<void>();
    const operationCompleted = Promise.withResolvers<void>();
    const startup = new IdempotentStartup(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("storage temporarily unavailable");
    });
    const queue = new StartupOperationQueue(
      startup,
      () => startupFailed.resolve(),
    );

    queue.enqueue(() => operationCompleted.resolve());
    await startupFailed.promise;
    await startup.start();
    await operationCompleted.promise;

    expect(attempts).toBe(2);
  });

  test("moves past a queued operation that never settles", async () => {
    vi.useFakeTimers();
    try {
      const operationErrors: unknown[] = [];
      const queue = new StartupOperationQueue(
        new IdempotentStartup(async () => undefined),
        () => undefined,
        (error) => operationErrors.push(error),
      );
      let ranNext = false;

      queue.enqueue(() => new Promise<void>(() => undefined));
      queue.enqueue(() => {
        ranNext = true;
      });
      await advanceTimers(STARTUP_OPERATION_TIMEOUT_MS - 50);
      expect(ranNext).toBe(false);
      await advanceTimers(100);

      expect(ranNext).toBe(true);
      expect(operationErrors).toHaveLength(1);
      expect(String(operationErrors[0])).toContain(`still running after ${STARTUP_OPERATION_TIMEOUT_MS} ms`);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("consequential action staging", () => {
  beforeEach(async () => {
    await mutateState((state) => {
      state.skipCommitReview = false;
    });
  });

  test.each([
    { tag: "INPUT", type: "text", key: "Enter" },
    { tag: "BUTTON", type: "submit", key: "Space" },
  ])("requires review before $key can activate a generic $tag form control", async ({ tag, type, key }) => {
    debuggerCommandOverride = (method, params) => {
      if (method !== "Runtime.callFunctionOn") return undefined;
      if (String(params.functionDeclaration).includes("const f=this.form")) {
        return { result: { value: { tag, type, text: "Continue", form_action: "https://example.test/step" } } };
      }
      throw new Error("Keyboard input reached the page before approval");
    };
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const revision = await revisions.ensure(7);
    const ref = mintedRef(TASK_A, 7, revision);
    const prepared = await runtime.act(TASK_A, 7, revision, [{ kind: "press", ref, key }]);
    expect(prepared.result?.actions).toEqual([]);
    expect(prepared.staged?.action).toEqual({ action: { kind: "press", ref, key } });
    expect(prepared.staged?.approved).not.toBe(true);
  });

  test("stages a purchase-like click, commits it once, and consumes the token", async () => {
    tabStore.set(90, { id: 90, windowId: 1, groupId: -1, active: true });
    tabStore.set(7, { id: 7, windowId: 1, groupId: -1, active: false });
    focusStealOnClickTabId = 7;
    const revisions = new RevisionTracker();
    const events: string[] = [];
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, (event) => events.push(event), async () => undefined);
    const pageRevision = await revisions.ensure(7);
    const prepared = await runtime.act(
      "018f47b8-2f80-7c20-9c77-f8a38c9e621e",
      7,
      pageRevision,
      [{ kind: "click", ref: mintedRef(TASK_A, 7, pageRevision) }],
    );
    expect(prepared.staged?.effect).toContain("Place order");
    expect(debuggerCalls.filter((call) => call === "Runtime.callFunctionOn")).toHaveLength(1);
    const token = prepared.staged?.native_token;
    expect(typeof token).toBe("string");
    const result = await runtime.commit("018f47b8-2f80-7c20-9c77-f8a38c9e621e", { native_token: token });
    expect(result.actions).toHaveLength(1);
    expect(tabStore.get(90)?.active).toBe(true);
    expect(tabStore.get(7)?.active).toBe(false);
    expect(focusedWindowUpdates).toEqual([1]);
    expect(
      debuggerCommands.filter(
        ({ method, params }) =>
          method === "Runtime.callFunctionOn" &&
          params.userGesture === true,
      ),
    ).toHaveLength(1);
    await expect(
      runtime.commit("018f47b8-2f80-7c20-9c77-f8a38c9e621e", { native_token: token }),
    ).rejects.toMatchObject({ code: "invalid_staged_token" });
    await runtime.detach(7);
    expect(events).toEqual([]);
  });
  test("classifies page-owned target semantics without treating caller-entered values as consequences", async () => {
    debuggerCommandOverride = (method, params) => {
      if (
        method !== "Runtime.callFunctionOn" ||
        !String(params.functionDeclaration).includes("const f=this.form")
      ) {
        return undefined;
      }
      const objectId = String(params.objectId);
      const firstArgument = Array.isArray(params.arguments) ? params.arguments[0] : undefined;
      const requestedValue = (
        firstArgument !== null &&
        typeof firstArgument === "object" &&
        typeof (firstArgument as Record<string, unknown>).value === "string"
      )
        ? (firstArgument as Record<string, string>).value
        : null;
      const expectedValue = objectId.endsWith("-22")
        ? "Remove filter"
        : objectId.endsWith("-23")
          ? "Post title"
          : objectId.endsWith("-24")
            ? "please send the report"
            : objectId.endsWith("-25")
              ? "account-ending-1234"
              : null;
      expect(requestedValue).toBe(expectedValue);
      return {
        result: {
          value: {
            tag: objectId.endsWith("-22") || objectId.endsWith("-25")
              ? "SELECT"
              : objectId.endsWith("-26")
                ? "BUTTON"
                : "INPUT",
            role: objectId.endsWith("-22") || objectId.endsWith("-25")
              ? "combobox"
              : objectId.endsWith("-26")
                ? "button"
                : "textbox",
            text: objectId.endsWith("-26") ? "Submit order" : "Editor control",
            aria_label: objectId.endsWith("-26") ? "Submit order" : "Editor control",
            name: "editor-control",
            associated_labels: ["Editor control"],
            accessible_labels: ["Editor control"],
            requested_value: requestedValue,
            requested_option_label: objectId.endsWith("-25")
              ? "Delete account"
              : objectId.endsWith("-22")
                ? "Keep current filter"
                : null,
            form_action: "https://example.test/profile",
            form_method: "get",
          },
        },
      };
    };
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(8);

    for (const action of [
      { kind: "select", ref: mintedRef(TASK_A, 8, pageRevision, 22), value: "Remove filter" },
      { kind: "fill", ref: mintedRef(TASK_A, 8, pageRevision, 23), text: "Post title" },
      { kind: "type", ref: mintedRef(TASK_A, 8, pageRevision, 24), text: "please send the report" },
    ] as const) {
      const completed = await runtime.act(TASK_A, 8, pageRevision, [action]);
      expect(completed).toMatchObject({
        result: {
          tab_id: 8,
          page_revision: pageRevision,
          actions: [{ kind: action.kind, completed: true }],
        },
      });
      expect(completed.staged).toBeUndefined();
    }

    expect(
      debuggerCommands.filter(
        ({ method, params }) =>
          method === "Runtime.callFunctionOn" &&
          /this\.value=|dispatchEvent/.test(String(params.functionDeclaration)),
      ),
    ).toHaveLength(3);

    const destructiveSelection = await runtime.act(TASK_A, 8, pageRevision, [
      { kind: "select", ref: mintedRef(TASK_A, 8, pageRevision, 25), value: "account-ending-1234" },
    ]);
    expect(destructiveSelection).toMatchObject({
      result: {
        tab_id: 8,
        page_revision: pageRevision,
        actions: [],
        staged_index: 0,
      },
      staged: {
        effect: expect.stringContaining("Delete account"),
        preview: { kind: "select" },
      },
    });

    const submitOrder = await runtime.act(TASK_A, 8, pageRevision, [
      { kind: "click", ref: mintedRef(TASK_A, 8, pageRevision, 26) },
    ]);
    expect(submitOrder).toMatchObject({
      result: {
        tab_id: 8,
        page_revision: pageRevision,
        actions: [],
        staged_index: 0,
      },
      staged: {
        effect: expect.stringContaining("Submit order"),
        preview: { kind: "click" },
      },
    });

    const consequentialDispatches = debuggerCommands.filter(
      ({ method, params }) =>
        method === "Runtime.callFunctionOn" &&
        /this\.value=|dispatchEvent/.test(String(params.functionDeclaration)),
    );
    expect(consequentialDispatches).toHaveLength(3);
  });
  test("retains an approved popup review until Commit and clears an abandoned review", async () => {
    tabStore.set(7, { id: 7, windowId: 1, groupId: -1, active: false });
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(7);
    const prepared = await runtime.act(TASK_A, 7, pageRevision, [
      { kind: "click", ref: mintedRef(TASK_A, 7, pageRevision, 22) },
    ]);
    const nativeToken = prepared.staged?.native_token;
    if (typeof nativeToken !== "string") throw new Error("consequential action did not stage");

    await runtime.bindReview(TASK_A, {
      native_token: nativeToken,
      review_handle: "popup-review-handle",
      tab_id: 7,
    });
    expect(await runtime.reviewBinding("popup-review-handle")).toEqual({
      task_id: TASK_A,
      tab_id: 7,
    });
    expect(await runtime.approveReview("popup-review-handle")).toBe(true);
    expect((await readState()).stagedCommits[nativeToken]).toMatchObject({
      review_handle: "popup-review-handle",
      approved: true,
    });
    await expect(runtime.reviewBinding("popup-review-handle")).rejects.toMatchObject({
      code: "invalid_staged_token",
    });
    await expect(runtime.commit(TASK_A, { native_token: nativeToken })).resolves.toMatchObject({
      actions: [{ kind: "click", completed: true }],
    });
    expect((await readState()).stagedCommits[nativeToken]).toBeUndefined();

    const abandoned = await runtime.act(TASK_A, 7, pageRevision, [
      { kind: "click", ref: mintedRef(TASK_A, 7, pageRevision, 23) },
    ]);
    const abandonedToken = abandoned.staged?.native_token;
    if (typeof abandonedToken !== "string") throw new Error("consequential action did not stage");
    await runtime.bindReview(TASK_A, {
      native_token: abandonedToken,
      review_handle: "popup-review-handle-abandoned",
      tab_id: 7,
    });
    expect(await runtime.abandonReview("popup-review-handle-abandoned")).toBe(true);
    await expect(runtime.stagedTabId(TASK_A, abandonedToken)).rejects.toMatchObject({
      code: "invalid_staged_token",
    });
  });
  test("preserves a concurrent human tab selection during a task click", async () => {
    tabStore.set(90, { id: 90, windowId: 1, groupId: -1, active: true });
    tabStore.set(7, { id: 7, windowId: 1, groupId: -1, active: false });
    tabStore.set(91, { id: 91, windowId: 1, groupId: -1, active: false });
    focusStealOnClickTabId = 91;
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(7);
    const prepared = await runtime.act(TASK_A, 7, pageRevision, [
      { kind: "click", ref: mintedRef(TASK_A, 7, pageRevision, 22) },
    ]);

    await runtime.commit(TASK_A, { native_token: prepared.staged?.native_token });

    expect(tabStore.get(90)?.active).toBe(false);
    expect(tabStore.get(91)?.active).toBe(true);
    expect(focusedWindowUpdates).toEqual([]);
  });

  test("correlates a background popup with its task source when Chrome reports the active tab as opener", async () => {
    const popupUrl = "https://example.test/popup";
    tabStore.set(90, { id: 90, windowId: 1, groupId: -1, active: true });
    tabStore.set(7, { id: 7, windowId: 1, groupId: -1, active: false });
    const adopted: Array<{ parentTabId: number; childTabId: number }> = [];
    debuggerCommandOverride = (method, params) => {
      if (method === "Runtime.callFunctionOn" && params.userGesture === true) {
        for (const tab of tabStore.values()) {
          if (tab.windowId === 1) tab.active = false;
        }
        tabStore.set(91, {
          id: 91,
          windowId: 1,
          groupId: -1,
          active: true,
          openerTabId: 90,
          url: popupUrl,
        });
        emitDebuggerEvent(7, "Page.windowOpen", { url: popupUrl, userGesture: true });
      }
      return undefined;
    };
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(
      revisions,
      async () => undefined,
      () => undefined,
      async () => undefined,
      async () => undefined,
      async () => undefined,
      async (parentTabId, childTabId) => {
        adopted.push({ parentTabId, childTabId });
      },
    );
    const pageRevision = await revisions.ensure(7);
    const prepared = await runtime.act(TASK_A, 7, pageRevision, [
      { kind: "click", ref: mintedRef(TASK_A, 7, pageRevision, 22) },
    ]);

    await runtime.commit(TASK_A, { native_token: prepared.staged?.native_token });
    await waitForCondition(() => adopted.length === 1 && tabStore.get(90)?.active === true);

    expect(adopted).toEqual([{ parentTabId: 7, childTabId: 91 }]);
    expect(tabStore.get(90)?.active).toBe(true);
    expect(tabStore.get(91)?.active).toBe(false);
    expect(focusedWindowUpdates).toEqual([1]);
  });

  test("opens page-requested windows as background task tabs and reports each outcome", async () => {
    tabStore.set(90, { id: 90, windowId: 1, groupId: -1, active: true });
    tabStore.set(7, { id: 7, windowId: 1, groupId: -1, active: false });
    const requested: Array<{ parentTabId: number; url: string }> = [];
    debuggerCommandOverride = (method, params) => {
      if (method === "Runtime.callFunctionOn" && params.userGesture === true) {
        expect(String(params.functionDeclaration)).toContain("captureWindowRequests(this,");
        return {
          result: {
            value: {
              agenttab_window_requests: [
                { url: "https://example.test/report", opener_severed: true },
                { url: "https://example.test/denied", opener_severed: false },
                { url: "about:blank", opener_severed: true, refused: "script_written_window" },
              ],
            },
          },
        };
      }
      return undefined;
    };
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(
      revisions,
      async () => undefined,
      () => undefined,
      async () => undefined,
      async () => undefined,
      async () => undefined,
      async () => undefined,
      async (parentTabId, url) => {
        requested.push({ parentTabId, url });
        if (url.endsWith("/denied")) throw Object.assign(new Error("denied"), { code: "ownership_denied" });
        return 91;
      },
    );
    const pageRevision = await revisions.ensure(7);
    const prepared = await runtime.act(TASK_A, 7, pageRevision, [
      { kind: "click", ref: mintedRef(TASK_A, 7, pageRevision, 22) },
    ]);
    const committed = await runtime.commit(TASK_A, { native_token: prepared.staged?.native_token });

    expect(requested).toEqual([
      { parentTabId: 7, url: "https://example.test/report" },
      { parentTabId: 7, url: "https://example.test/denied" },
    ]);
    const action = (committed.actions as Array<Record<string, unknown>>)[0];
    expect(action.opened_tabs).toEqual([
      { tab_id: 91, url: "https://example.test/report", outcome: "opened", opener_severed: true },
      { url: "https://example.test/denied", outcome: "failed", reason: "ownership_denied" },
      { url: "about:blank", outcome: "refused", reason: "script_written_window" },
    ]);
    expect(tabStore.get(90)?.active).toBe(true);
    expect(focusedWindowUpdates).toEqual([]);
  });

  test("rejects dialog acceptance staging when no JavaScript dialog is open", async () => {
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(12);

    await expect(runtime.act(TASK_A, 12, pageRevision, [{ kind: "dialog", decision: "accept" }])).rejects
      .toMatchObject({ code: "invalid_request" });
    expect(debuggerCalls).not.toContain("Page.handleJavaScriptDialog");
  });

  test("answers a leave-page dialog directly when commit review is off", async () => {
    await mutateState((state) => { state.skipCommitReview = true; });
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(18);
    await runtime.snapshot(TASK_A, 18, { mode: "accessibility" });
    emitDebuggerEvent(18, "Page.javascriptDialogOpening", { type: "beforeunload", message: "" });
    expect(runtime.openDialog(18)).toEqual({ status: "open", type: "beforeunload", message: "" });

    await expect(runtime.act(TASK_A, 18, pageRevision, [{ kind: "dialog", decision: "accept" }])).resolves
      .toMatchObject({ result: { actions: [{ kind: "dialog", completed: true, dialog_type: "beforeunload" }] } });
    expect(debuggerCommands.findLast(({ method }) => method === "Page.handleJavaScriptDialog")).toEqual({
      method: "Page.handleJavaScriptDialog",
      params: { accept: true },
    });
    expect(runtime.openDialog(18)).toBeUndefined();
    // The answered dialog no longer blocks page work, even before Chrome's closed event arrives.
    await expect(runtime.snapshot(TASK_A, 18, { mode: "accessibility" })).resolves.toMatchObject({ tab_id: 18 });
  });

  test("fails page work fast while a dialog is open and releases a command the dialog interrupts", async () => {
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(19);
    await runtime.snapshot(TASK_A, 19, { mode: "accessibility" });
    debuggerCommandOverride = (method) =>
      method === "Accessibility.getFullAXTree" ? { result: { value: new Promise(() => undefined) } } : undefined;
    const stalled = runtime.snapshot(TASK_A, 19, { mode: "accessibility" });
    await waitForCondition(() => debuggerCalls.filter((call) => call === "Accessibility.getFullAXTree").length === 2);

    emitDebuggerEvent(19, "Page.javascriptDialogOpening", { type: "confirm", message: "Discard changes?" });
    const dialog = { status: "open", type: "confirm", message: "Discard changes?" };
    await expect(stalled).rejects.toMatchObject({ code: "dialog_open", dialog });
    debuggerCommandOverride = null;
    const sent = debuggerCalls.length;
    await expect(runtime.snapshot(TASK_A, 19, { mode: "text" })).rejects.toMatchObject({ code: "dialog_open", dialog });
    await expect(runtime.act(TASK_A, 19, pageRevision, [{ kind: "navigate", url: "https://example.test/next" }]))
      .rejects.toMatchObject({ code: "dialog_open", outcome: "not_started", dialog });
    await expect(runtime.wait(19, { condition: { kind: "url", value: "https://example.test/next" }, timeout_ms: 5_000 }))
      .rejects.toMatchObject({ code: "dialog_open", dialog });
    expect(debuggerCalls.slice(sent)).toEqual([]);

    await runtime.act(TASK_A, 19, pageRevision, [{ kind: "dialog", decision: "dismiss" }]);
    expect(debuggerCalls.slice(sent)).toEqual(["Page.handleJavaScriptDialog"]);
    expect(runtime.openDialog(19)).toBeUndefined();
  });

  test("attaches before navigating and stays attached while the leave-page dialog is open", async () => {
    vi.useFakeTimers();
    try {
      const revisions = new RevisionTracker();
      const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
      const pageRevision = await revisions.ensure(20);
      const navigating = runtime.act(TASK_A, 20, pageRevision, [{ kind: "navigate", url: "https://example.test/next" }]);
      await advanceTimers(0);
      await navigating;
      expect(debuggerAttachedTabIds.has(20)).toBe(true);

      emitDebuggerEvent(20, "Page.javascriptDialogOpening", { type: "beforeunload", message: "" });
      await advanceTimers(90_000);
      expect(debuggerAttachedTabIds.has(20)).toBe(true);

      emitDebuggerEvent(20, "Page.javascriptDialogClosed", { result: true });
      await advanceTimers(30_000);
      expect(debuggerAttachedTabIds.has(20)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test("fails an attach the paused page never answers instead of holding the tab", async () => {
    vi.useFakeTimers();
    try {
      const revisions = new RevisionTracker();
      const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
      const pageRevision = await revisions.ensure(21);
      debuggerCommandOverride = (method) =>
        method === "Page.enable" ? { result: { value: new Promise(() => undefined) } } : undefined;
      const snapshot = runtime.snapshot(TASK_A, 21, { mode: "accessibility" });
      snapshot.catch(() => undefined);
      await waitForCondition(() => debuggerCalls.includes("Page.enable"));
      await advanceTimers(10_000);
      await expect(snapshot).rejects.toMatchObject({ code: "page_unresponsive" });
      expect(debuggerAttachedTabIds.has(21)).toBe(false);

      // An action that never reached the page did not run, so retrying it is safe.
      await mutateState((state) => { state.skipCommitReview = true; });
      const acting = runtime.act(TASK_A, 21, pageRevision, [{ kind: "click", selector: "button" }]);
      acting.catch(() => undefined);
      await waitForCondition(() => debuggerCalls.filter((call) => call === "Page.enable").length === 2);
      await advanceTimers(10_000);
      await expect(acting).rejects.toMatchObject({ code: "page_unresponsive", outcome: "not_started" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("keeps a session whose initialization a dialog interrupts so the dialog can be answered", async () => {
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(22);
    debuggerCommandOverride = (method) =>
      method === "DOM.enable" ? { result: { value: new Promise(() => undefined) } } : undefined;
    const snapshot = runtime.snapshot(TASK_A, 22, { mode: "accessibility" });
    await waitForCondition(() => debuggerCalls.includes("DOM.enable"));
    emitDebuggerEvent(22, "Page.javascriptDialogOpening", { type: "alert", message: "Saved" });
    await expect(snapshot).rejects.toMatchObject({ code: "dialog_open" });
    expect(debuggerAttachedTabIds.has(22)).toBe(true);

    await runtime.act(TASK_A, 22, pageRevision, [{ kind: "dialog", decision: "dismiss" }]);
    expect(debuggerCommands.findLast(({ method }) => method === "Page.handleJavaScriptDialog")).toEqual({
      method: "Page.handleJavaScriptDialog",
      params: { accept: false },
    });
  });

  test("forgets a dialog Chrome no longer shows so page work resumes", async () => {
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(23);
    await runtime.snapshot(TASK_A, 23, { mode: "accessibility" });
    emitDebuggerEvent(23, "Page.javascriptDialogOpening", { type: "alert", message: "Saved" });
    debuggerCommandOverride = (method) => {
      if (method === "Page.handleJavaScriptDialog") throw new Error("No dialog is showing");
      return undefined;
    };

    await expect(runtime.act(TASK_A, 23, pageRevision, [{ kind: "dialog", decision: "dismiss" }])).rejects
      .toMatchObject({ code: "invalid_request", outcome: "not_started" });
    expect(runtime.openDialog(23)).toBeUndefined();
    await expect(runtime.snapshot(TASK_A, 23, { mode: "accessibility" })).resolves.toMatchObject({ tab_id: 23 });
  });

  test("initializes a child frame that attaches during a dialog once the dialog closes", async () => {
    const runtime = new StandardBrowserRuntime(new RevisionTracker(), async () => undefined, () => undefined, async () => undefined);
    await runtime.snapshot(TASK_A, 24, { mode: "accessibility" });
    emitDebuggerEvent(24, "Page.javascriptDialogOpening", { type: "beforeunload", message: "" });
    const sent = debuggerCalls.length;
    emitDebuggerEvent(24, "Target.attachedToTarget", {
      sessionId: "child-1",
      targetInfo: { type: "iframe", targetId: "frame-1" },
    });
    await flushPromiseQueue();
    expect(debuggerCalls.slice(sent)).toEqual([]);

    emitDebuggerEvent(24, "Page.javascriptDialogClosed", { result: false });
    await waitForCondition(() => debuggerCalls.slice(sent).includes("Target.setAutoAttach"));
    expect(debuggerCalls.slice(sent)).toEqual([
      "Page.enable",
      "DOM.enable",
      "Accessibility.enable",
      "Runtime.enable",
      "Target.setAutoAttach",
    ]);
  });

  test("accepts a staged dialog only while the same dialog remains open", async () => {
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(13);
    await runtime.snapshot(TASK_A, 13, { mode: "accessibility" });
    emitDebuggerEvent(13, "Page.javascriptDialogOpening", {
      type: "prompt",
      message: "Enter the confirmation phrase",
      defaultPrompt: "draft",
    });

    const prepared = await runtime.act(TASK_A, 13, pageRevision, [
      { kind: "dialog", decision: "accept" },
    ]);
    const token = prepared.staged?.native_token;
    if (!token) throw new Error("expected staged dialog token");
    expect(prepared.staged?.dialog).toMatchObject({ generation: 1, fingerprint: expect.any(String) });

    await expect(runtime.commit(TASK_A, { native_token: token })).resolves.toMatchObject({
      actions: [{ kind: "dialog", completed: true }],
    });
    expect(
      debuggerCommands.findLast(({ method }) => method === "Page.handleJavaScriptDialog"),
    ).toEqual({
      method: "Page.handleJavaScriptDialog",
      params: { accept: true },
    });
  });

  test("binds prompt text to the staged dialog and rejects token replay", async () => {
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(17);
    await runtime.snapshot(TASK_A, 17, { mode: "accessibility" });
    emitDebuggerEvent(17, "Page.javascriptDialogOpening", {
      type: "prompt",
      message: "Enter the confirmation phrase",
      defaultPrompt: "draft",
    });

    const prepared = await runtime.act(TASK_A, 17, pageRevision, [{
      kind: "dialog",
      decision: "accept",
      prompt_text: "approved phrase",
    }]);
    const token = prepared.staged?.native_token;
    if (!token) throw new Error("expected staged dialog token");

    await expect(runtime.commit(TASK_A, { native_token: token })).resolves.toMatchObject({
      actions: [{ kind: "dialog", completed: true }],
    });
    expect(
      debuggerCommands.findLast(({ method }) => method === "Page.handleJavaScriptDialog"),
    ).toEqual({
      method: "Page.handleJavaScriptDialog",
      params: { accept: true, promptText: "approved phrase" },
    });
    await expect(runtime.commit(TASK_A, { native_token: token })).rejects.toMatchObject({
      code: "invalid_staged_token",
    });
  });

  test("invalidates a staged dialog token when the dialog is replaced", async () => {
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(14);
    await runtime.snapshot(TASK_A, 14, { mode: "accessibility" });
    emitDebuggerEvent(14, "Page.javascriptDialogOpening", {
      type: "confirm",
      message: "First confirmation",
    });
    const prepared = await runtime.act(TASK_A, 14, pageRevision, [
      { kind: "dialog", decision: "accept" },
    ]);
    const token = prepared.staged?.native_token;
    if (!token) throw new Error("expected staged dialog token");

    emitDebuggerEvent(14, "Page.javascriptDialogClosed");
    emitDebuggerEvent(14, "Page.javascriptDialogOpening", {
      type: "confirm",
      message: "Replacement confirmation",
    });
    await waitForCondition(() => persisted[STATE_KEY] !== undefined);
    await waitForCondition(() => {
      const state = persisted[STATE_KEY] as { stagedCommits?: Record<string, unknown> };
      return state.stagedCommits?.[token] === undefined;
    });

    await expect(runtime.commit(TASK_A, { native_token: token })).rejects.toMatchObject({
      code: "invalid_staged_token",
    });
    expect(debuggerCalls).not.toContain("Page.handleJavaScriptDialog");
  });

  test("invalidates a staged dialog token when page revision changes", async () => {
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(15);
    await runtime.snapshot(TASK_A, 15, { mode: "accessibility" });
    emitDebuggerEvent(15, "Page.javascriptDialogOpening", {
      type: "confirm",
      message: "Navigate away?",
    });
    const prepared = await runtime.act(TASK_A, 15, pageRevision, [
      { kind: "dialog", decision: "accept" },
    ]);
    const token = prepared.staged?.native_token;
    if (!token) throw new Error("expected staged dialog token");

    await revisions.markNavigation(15);
    expect((await readState()).stagedCommits[token]).toBeUndefined();
    await expect(runtime.commit(TASK_A, { native_token: token })).rejects.toMatchObject({
      code: "invalid_staged_token",
    });
    expect(debuggerCalls).not.toContain("Page.handleJavaScriptDialog");
  });

  test("invalidates a staged dialog token when its document identity changes", async () => {
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(16);
    await runtime.snapshot(TASK_A, 16, { mode: "accessibility" });
    emitDebuggerEvent(16, "Page.javascriptDialogOpening", {
      type: "confirm",
      message: "Replace document?",
    });
    const prepared = await runtime.act(TASK_A, 16, pageRevision, [
      { kind: "dialog", decision: "accept" },
    ]);
    const token = prepared.staged?.native_token;
    if (!token) throw new Error("expected staged dialog token");

    await revisions.observeDocument(16, "backend:replacement", "replacement-loader");
    expect((await readState()).stagedCommits[token]).toBeUndefined();
    await expect(runtime.commit(TASK_A, { native_token: token })).rejects.toMatchObject({
      code: "invalid_staged_token",
    });
    expect(debuggerCalls).not.toContain("Page.handleJavaScriptDialog");
  });
  test("rejects and deletes an expired staged token", async () => {
    const revisions = new RevisionTracker();
    const events: string[] = [];
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, (event) => events.push(event), async () => undefined);
    const pageRevision = await revisions.ensure(8);
    const prepared = await runtime.act(TASK_A, 8, pageRevision, [
      { kind: "click", ref: mintedRef(TASK_A, 8, pageRevision, 22) },
    ]);
    const token = prepared.staged?.native_token;
    if (!token) throw new Error("expected staged token");
    await mutateState((state) => {
      state.stagedCommits[token].expires_at_ms = 0;
    });

    await expect(runtime.commit(TASK_A, { native_token: token })).rejects.toMatchObject({
      code: "staged_commit_expired",
    });
    expect((await readState()).stagedCommits[token]).toBeUndefined();
    expect(events).toEqual(["commit_expired"]);
  });

  test("rejects a tampered staged action before dispatch", async () => {
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(9);
    const prepared = await runtime.act(TASK_A, 9, pageRevision, [
      { kind: "click", ref: mintedRef(TASK_A, 9, pageRevision, 22) },
    ]);
    const token = prepared.staged?.native_token;
    if (!token) throw new Error("expected staged token");
    await mutateState((state) => {
      state.stagedCommits[token].action = {
        actions: [{ kind: "type", ref: mintedRef(TASK_A, 9, pageRevision, 22), text: "tampered" }],
      };
    });

    await expect(runtime.commit(TASK_A, { native_token: token })).rejects.toMatchObject({
      code: "staged_commit_mismatch",
    });
    expect(debuggerCalls.filter((call) => call === "Runtime.callFunctionOn")).toHaveLength(1);
  });

  test("binds staged actions to their original task and page revision", async () => {
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const pageRevision = await revisions.ensure(10);
    const prepared = await runtime.act(TASK_A, 10, pageRevision, [
      { kind: "click", ref: mintedRef(TASK_A, 10, pageRevision, 22) },
    ]);
    const token = prepared.staged?.native_token;
    if (!token) throw new Error("expected staged token");

    await expect(runtime.commit(TASK_B, { native_token: token })).rejects.toMatchObject({
      code: "invalid_staged_token",
    });
    expect((await readState()).stagedCommits[token]).toBeDefined();

    await revisions.markNavigation(10);
    await expect(runtime.commit(TASK_A, { native_token: token })).rejects.toMatchObject({
      code: "stale_revision",
    });
    expect(debuggerCalls.filter((call) => call === "Runtime.callFunctionOn")).toHaveLength(1);
  });

  test("prunes expired staged commits while preserving valid ones", async () => {
    const revisions = new RevisionTracker();
    const events: string[] = [];
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, (event) => events.push(event), async () => undefined);
    const pageRevision = await revisions.ensure(11);
    const first = await runtime.act(TASK_A, 11, pageRevision, [
      { kind: "click", ref: mintedRef(TASK_A, 11, pageRevision, 22) },
    ]);
    const second = await runtime.act(TASK_A, 11, pageRevision, [
      { kind: "click", ref: mintedRef(TASK_A, 11, pageRevision, 23) },
    ]);
    const expiredToken = first.staged?.native_token;
    const validToken = second.staged?.native_token;
    if (!expiredToken || !validToken) throw new Error("expected staged tokens");
    await mutateState((state) => {
      state.stagedCommits[expiredToken].expires_at_ms = 0;
    });

    await runtime.expireCommits();

    const state = await readState();
    expect(state.stagedCommits[expiredToken]).toBeUndefined();
    expect(state.stagedCommits[validToken]).toBeDefined();
    expect(events).toEqual(["commit_expired"]);
  });
});

describe("kept-tab reattach ownership", () => {
  const ledger = () => new OwnershipLedger(new MutationScheduler(), new RevisionTracker(), () => undefined);
  const reattach = (tabId: number, scope = REATTACH_SCOPE) => ({
    mode: "reattach", tab_id: tabId, reattach_scope: scope,
  });
  const unavailable = { code: "reattach_unavailable", outcome: "not_started" };

  test("kept-tab reattach survives a worker restart, preserves focus, and consumes proof", async () => {
    enableSessionStorage();
    await seedTask(TASK_A, [21]);
    tabStore.set(20, { id: 20, windowId: 1, groupId: -1, active: true });
    topDocumentIds.set(21, "same-top-level-document");
    expect(await ledger().finishTask(TASK_A, "keep", [], REATTACH_SCOPE)).toEqual({
      task_id: TASK_A, finished: true, closed_tab_ids: [], retained_tab_ids: [21],
    });
    expect(tabStore.get(21)?.groupId).toBe(5);
    expect(JSON.stringify(persisted)).not.toContain(REATTACH_SCOPE);

    const ownership = ledger();
    const getFrame = vi.spyOn(chrome.webNavigation, "getFrame");
    const group = vi.spyOn(chrome.tabs, "group");
    const create = vi.spyOn(chrome.tabs, "create");
    const update = vi.spyOn(chrome.tabs, "update");
    const move = vi.spyOn(chrome.tabs, "move");
    const ungroup = vi.spyOn(chrome.tabs, "ungroup");
    const restyle = vi.spyOn(chrome.tabGroups, "update");
    const reload = vi.spyOn(chrome.tabs, "reload");
    await expect(ownership.open(TASK_B, reattach(21, "b".repeat(64)))).rejects.toMatchObject(unavailable);
    await expect(ownership.open(TASK_B, reattach(999))).rejects.toMatchObject(unavailable);
    expect(getFrame).not.toHaveBeenCalled();
    expect(group).not.toHaveBeenCalled();

    expect(await ownership.open(TASK_B, reattach(21))).toMatchObject({
      tab_id: 21, window_id: 1, group_id: 5, page_revision: expect.any(Number), tab_count: 1,
    });
    expect(await ownership.taskIdForTab(21)).toBe(TASK_B);
    expect(await ownership.inventory()).toMatchObject([{ tab_id: 21, group_id: 5, task_id: TASK_B }]);
    expect(group).not.toHaveBeenCalled();
    expect(ungroup).not.toHaveBeenCalled();
    expect(restyle).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(move).not.toHaveBeenCalled();
    expect(createdWindowOptions).toEqual([]);
    expect(focusedWindowUpdates).toEqual([]);
    expect(tabStore.get(20)?.active).toBe(true);
    expect(await ownership.finishTask(TASK_B, "auto")).toMatchObject({ retained_tab_ids: [21], closed_tab_ids: [] });
    expect(tabStore.get(21)?.groupId).toBe(-1);
    await expect(ledger().open(TASK_C, reattach(21))).rejects.toMatchObject(unavailable);
  });

  test("kept-tab reattach rejects changed documents, groups, windows, pending navigation, and tabs already moved at finish", async () => {
    enableSessionStorage();
    const ownership = ledger();
    const group = vi.spyOn(chrome.tabs, "group");
    for (const [index, field] of ["document", "group", "window", "pending", "movedBeforeKeep"].entries()) {
      const tabId = 21 + index;
      const groupId = 5 + index;
      const originalTask = crypto.randomUUID();
      await seedTask(originalTask, [tabId], groupId);
      const tab = tabStore.get(tabId)!;
      topDocumentIds.set(tabId, `document-${tabId}`);
      if (field === "movedBeforeKeep") tab.groupId = -1;
      expect(await ownership.finishTask(originalTask, "keep", [], REATTACH_SCOPE))
        .toMatchObject({ retained_tab_ids: [tabId] });
      if (field === "document") topDocumentIds.set(tabId, "changed-document-at-the-same-url");
      if (field === "group") tab.groupId = 99;
      if (field === "window") tab.windowId = 2;
      if (field === "pending") tab.pendingUrl = "https://example.test/pending";
      await expect(ownership.open(TASK_B, reattach(tabId))).rejects.toMatchObject(unavailable);
    }
    expect(group).not.toHaveBeenCalled();
    expect(tabStore.get(22)?.groupId).toBe(99);
    expect(tabStore.get(23)?.windowId).toBe(2);
  });

  test("kept-tab reattach never joins a task group in another window", async () => {
    enableSessionStorage();
    await seedTask(TASK_A, [21]);
    await seedTask(TASK_B, [22], 6);
    tabStore.get(22)!.windowId = 2;
    topDocumentIds.set(21, "document-21");
    const ownership = ledger();
    await ownership.finishTask(TASK_A, "keep", [], REATTACH_SCOPE);
    const group = vi.spyOn(chrome.tabs, "group");
    await expect(ownership.open(TASK_B, reattach(21))).rejects.toMatchObject(unavailable);
    expect(group).not.toHaveBeenCalled();
    expect(tabStore.get(22)?.groupId).toBe(6);
    expect(await ownership.open(TASK_C, reattach(21))).toMatchObject({ tab_id: 21, window_id: 1 });
  });

  test("kept-tab reattach only grants the exact requested tab within a kept cohort", async () => {
    enableSessionStorage();
    await seedTask(TASK_A, [21, 22]);
    topDocumentIds.set(21, "document-21");
    topDocumentIds.set(22, "document-22");
    const ownership = ledger();
    await ownership.finishTask(TASK_A, "keep", [], REATTACH_SCOPE);
    const group = vi.spyOn(chrome.tabs, "group");
    expect(await ownership.open(TASK_B, reattach(21))).toMatchObject({ tab_id: 21, group_id: 5, tab_count: 1 });
    expect(await ownership.inventory()).toMatchObject([{ tab_id: 21, task_id: TASK_B }]);
    await expect(ownership.assertOwned(TASK_B, 22)).rejects.toMatchObject({ code: "ownership_denied" });
    await expect(ownership.open(TASK_C, reattach(22))).rejects.toMatchObject(unavailable);
    expect(await ownership.open(TASK_B, reattach(22))).toMatchObject({ tab_id: 22, group_id: 5, tab_count: 2 });
    expect(group).not.toHaveBeenCalled();
  });

  test("kept-tab reattach supports explicit re-keep of part of a cohort by the same scope", async () => {
    enableSessionStorage();
    await seedTask(TASK_A, [21, 22]);
    topDocumentIds.set(21, "document-21");
    topDocumentIds.set(22, "document-22");
    const ownership = ledger();
    await ownership.finishTask(TASK_A, "keep", [], REATTACH_SCOPE);
    await ownership.open(TASK_B, reattach(21));
    const ungroup = vi.spyOn(chrome.tabs, "ungroup");
    await ownership.finishTask(TASK_B, "keep", [], REATTACH_SCOPE);
    await expect(ledger().open(TASK_C, reattach(22, "b".repeat(64)))).rejects.toMatchObject(unavailable);
    const resumed = ledger();
    expect(await resumed.open(TASK_C, reattach(22))).toMatchObject({ tab_id: 22, group_id: 5, tab_count: 1 });
    expect(await resumed.open(TASK_C, reattach(21))).toMatchObject({ tab_id: 21, group_id: 5, tab_count: 2 });
    expect(ungroup).not.toHaveBeenCalled();
  });

  test("kept-tab reattach rejects a Split View peer outside the exact cohort without editing Chrome", async () => {
    enableSessionStorage();
    await seedTask(TASK_A, [21]);
    topDocumentIds.set(21, "document-21");
    const ownership = ledger();
    await ownership.finishTask(TASK_A, "keep", [], REATTACH_SCOPE);
    tabStore.get(21)!.splitViewId = 1;
    tabStore.set(22, { id: 22, groupId: -1, windowId: 1, splitViewId: 1, active: true });
    const partner = clone(tabStore.get(22));
    const group = vi.spyOn(chrome.tabs, "group");
    const ungroup = vi.spyOn(chrome.tabs, "ungroup");
    await expect(ownership.open(TASK_B, reattach(21))).rejects.toMatchObject(unavailable);
    expect(tabStore.get(22)).toEqual(partner);
    expect(group).not.toHaveBeenCalled();
    expect(ungroup).not.toHaveBeenCalled();
    expect(await ownership.inventory()).toEqual([]);
  });

  test("kept-tab reattach does not move or focus a tab moved to another window during claim", async () => {
    enableSessionStorage();
    await seedTask(TASK_A, [21]);
    topDocumentIds.set(21, "document-21");
    const ownership = ledger();
    await ownership.finishTask(TASK_A, "keep", [], REATTACH_SCOPE);
    const group = vi.spyOn(chrome.tabs, "group");
    const ungroup = vi.spyOn(chrome.tabs, "ungroup");
    const move = vi.spyOn(chrome.tabs, "move");
    const update = vi.spyOn(chrome.tabs, "update");
    const store = chrome.storage.local.set.bind(chrome.storage.local);
    const set = vi.spyOn(chrome.storage.local, "set").mockImplementation(async (values) => {
      const state = (values as Partial<Record<typeof STATE_KEY, ExtensionState>>)[STATE_KEY];
      if (state?.tasks[TASK_B]?.pendingReattachTabId === 21) {
        Object.assign(tabStore.get(21)!, { windowId: 2, groupId: -1, active: true });
        activeWindowId = 2;
      }
      await store(values);
    });
    await expect(ownership.open(TASK_B, reattach(21))).rejects.toMatchObject(unavailable);
    expect(set).toHaveBeenCalled();
    expect(tabStore.get(21)).toMatchObject({ windowId: 2, groupId: -1, active: true });
    expect(activeWindowId).toBe(2);
    expect(focusedWindowUpdates).toEqual([]);
    expect(group).not.toHaveBeenCalled();
    expect(ungroup).not.toHaveBeenCalled();
    expect(move).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(await ownership.taskIdForTab(21)).toBeNull();
  });

  test("kept-tab reattach rechecks after persistence and hides interrupted claims from cleanup and restart", async () => {
    enableSessionStorage();
    await seedTask(TASK_A, [21]);
    topDocumentIds.set(21, "kept-document");
    const ownership = ledger();
    await ownership.finishTask(TASK_A, "keep", [], REATTACH_SCOPE);
    const store = chrome.storage.local.set.bind(chrome.storage.local);
    let interruptedState: ExtensionState | undefined;
    let concurrentInventory: ReturnType<OwnershipLedger["inventory"]> | undefined;
    vi.spyOn(chrome.storage.local, "set").mockImplementation(async (values) => {
      const state = (values as Partial<Record<typeof STATE_KEY, ExtensionState>>)[STATE_KEY];
      await store(values);
      if (state?.tasks[TASK_B]?.pendingReattachTabId === 21) {
        interruptedState = structuredClone(state);
        concurrentInventory = ledger().inventory();
        topDocumentIds.set(21, "different-document-same-group");
      }
    });
    await expect(ownership.open(TASK_B, reattach(21))).rejects.toMatchObject(unavailable);
    expect(interruptedState).toBeDefined();
    expect(await concurrentInventory).toEqual([]);
    await store({ [STATE_KEY]: interruptedState! });
    resetStateForTest();
    const restarted = ledger();
    expect(await restarted.reconcile()).toEqual([]);
    expect(await restarted.inventory()).toEqual([]);
    expect(await restarted.taskIdForTab(21)).toBeNull();
    await restarted.closeTask(TASK_B);
    expect(removedTabIds).not.toContain(21);
    expect(tabStore.has(21)).toBe(true);
  });

  test("kept-tab reattach cannot mint proof from automatic or global keep-policy retention", async () => {
    enableSessionStorage();
    await seedTask(TASK_A, [21, 22]);
    await seedTask(TASK_B, [23], 6);
    await mutateState((state) => { state.tasks[TASK_A].createdTabIds = [22]; });
    for (const tabId of [21, 22, 23]) topDocumentIds.set(tabId, `document-${tabId}`);
    const ownership = ledger();
    expect(await ownership.finishTask(TASK_A, "auto", [], REATTACH_SCOPE))
      .toMatchObject({ retained_tab_ids: [21], closed_tab_ids: [22] });
    await mutateState((state) => {
      state.cleanupPolicy = "keep";
      state.tasks[TASK_B].createdTabIds = [23];
    });
    expect(await ownership.finishTask(TASK_B, "auto", [], REATTACH_SCOPE))
      .toMatchObject({ retained_tab_ids: [23], closed_tab_ids: [] });
    for (const tabId of [21, 23]) {
      expect(tabStore.get(tabId)?.groupId).toBe(-1);
      await expect(ownership.open(TASK_C, reattach(tabId))).rejects.toMatchObject(unavailable);
    }
  });

  test("kept-tab reattach named keep only authorizes that tab after ordinary cleanup", async () => {
    enableSessionStorage();
    await seedTask(TASK_A, [21, 22, 23]);
    await mutateState((state) => { state.tasks[TASK_A].createdTabIds = [23]; });
    for (const tabId of [21, 22, 23]) topDocumentIds.set(tabId, `document-${tabId}`);
    const ownership = ledger();
    expect(await ownership.finishTask(TASK_A, "auto", [21], REATTACH_SCOPE))
      .toMatchObject({ retained_tab_ids: [21, 22], closed_tab_ids: [23] });
    expect(tabStore.get(21)?.groupId).toBe(5);
    expect(tabStore.get(22)?.groupId).toBe(-1);
    await expect(ownership.open(TASK_B, reattach(22))).rejects.toMatchObject(unavailable);
    expect(await ownership.open(TASK_B, reattach(21))).toMatchObject({ tab_id: 21, group_id: 5 });
  });

  test("kept-tab reattach partial implicit cleanup leaves parked siblings untouched and does not mint proof", async () => {
    enableSessionStorage();
    await seedTask(TASK_A, [21, 22]);
    topDocumentIds.set(21, "document-21");
    topDocumentIds.set(22, "document-22");
    tabStore.get(21)!.splitViewId = 1;
    tabStore.get(22)!.splitViewId = 1;
    const ownership = ledger();
    await ownership.finishTask(TASK_A, "keep", [], REATTACH_SCOPE);
    await ownership.open(TASK_B, reattach(21));
    const ungroup = vi.spyOn(chrome.tabs, "ungroup");
    const sibling = clone(tabStore.get(22));
    expect(await ownership.finishTask(TASK_B, "auto", [], REATTACH_SCOPE))
      .toMatchObject({ retained_tab_ids: [21], closed_tab_ids: [] });
    expect(ungroup).not.toHaveBeenCalled();
    expect(tabStore.get(21)?.groupId).toBe(5);
    expect(tabStore.get(22)).toEqual(sibling);
    await expect(ownership.open(TASK_C, reattach(21))).rejects.toMatchObject(unavailable);
    // The unproven retained tab blocks the cohort from being claimed.
    await expect(ownership.open(TASK_C, reattach(22))).rejects.toMatchObject(unavailable);
  });

  test("kept-tab reattach partial close removes only owned tabs and leaves siblings claimable", async () => {
    enableSessionStorage();
    await seedTask(TASK_A, [21, 22]);
    topDocumentIds.set(21, "document-21");
    topDocumentIds.set(22, "document-22");
    const ownership = ledger();
    await ownership.finishTask(TASK_A, "keep", [], REATTACH_SCOPE);
    await ownership.open(TASK_B, reattach(21));
    const sibling = clone(tabStore.get(22));
    expect(await ownership.finishTask(TASK_B, "close"))
      .toMatchObject({ retained_tab_ids: [], closed_tab_ids: [21] });
    expect(removedTabIds).toEqual([21]);
    expect(tabStore.get(22)).toEqual(sibling);
    expect(await ownership.open(TASK_C, reattach(22))).toMatchObject({ tab_id: 22, group_id: 5 });
  });

  test("kept-tab reattach proof is revoked by group membership drift, pruning, and lifecycle reset", async () => {
    enableSessionStorage();
    const ownership = ledger();
    await seedTask(TASK_A, [21, 22]);
    await seedTask(TASK_B, [23], 6);
    const otherTask = crypto.randomUUID();
    await seedTask(otherTask, [24], 7);
    for (const tabId of [21, 22, 23, 24]) topDocumentIds.set(tabId, `document-${tabId}`);
    await ownership.finishTask(TASK_A, "keep", [], REATTACH_SCOPE);
    await ownership.finishTask(TASK_B, "keep", [], REATTACH_SCOPE);
    await ownership.finishTask(otherTask, "keep", [], REATTACH_SCOPE);
    // An unrelated tab briefly joins the parked group.
    tabStore.set(99, { id: 99, groupId: 5, windowId: 1 });
    await expect(ownership.open(TASK_C, reattach(21))).rejects.toMatchObject(unavailable);
    ownership.invalidateKeptGroup(5);
    tabStore.get(99)!.groupId = -1;
    await expect(ownership.open(TASK_C, reattach(21))).rejects.toMatchObject(unavailable);
    await expect(ownership.open(TASK_C, reattach(22))).rejects.toMatchObject(unavailable);
    const closed = tabStore.get(23)!;
    tabStore.delete(23);
    await ownership.reconcile();
    tabStore.set(23, closed);
    await expect(ownership.open(TASK_C, reattach(23))).rejects.toMatchObject(unavailable);
    await ownership.clearKeptTabs();
    await expect(ledger().open(TASK_C, reattach(24))).rejects.toMatchObject(unavailable);
  });

  test("kept-tab reattach proof does not survive a normal adoption followed by a manual keep", async () => {
    enableSessionStorage();
    await seedTask(TASK_A, [21]);
    const tab = tabStore.get(21)!;
    tab.active = true;
    topDocumentIds.set(21, "document-21");
    const ownership = ledger();
    await ownership.finishTask(TASK_A, "keep", [], REATTACH_SCOPE);
    expect(await ownership.open(TASK_B, { mode: "adopt_active" })).toMatchObject({ tab_id: 21 });
    expect(await ownership.finishTask(TASK_B, "keep")).toMatchObject({ retained_tab_ids: [21] });
    await expect(ledger().open(TASK_C, reattach(21))).rejects.toMatchObject(unavailable);
  });
});

describe("extension entrypoint admission boundaries", () => {
  test("enforces popup sender, permission, pause, handoff, commit, developer, and cleanup gates", async () => {
    const port = new MockNativePort();
    nativePort = port;
    // The background entrypoint must load after the Chrome mock is installed.
    await import("../src/background");
    await waitForCondition(() =>
      port.posted.some(
        (message) =>
          message !== null &&
          typeof message === "object" &&
          (message as Record<string, unknown>).kind === "hello",
      ),
    );
    port.receive({
      protocol: "agenttab.native",
      version: 1,
      kind: "ready",
      host_version: "0.2.0",
      state: "ready",
    });
    await waitForCondition(() => alarmClears.includes(RECONNECT_ALARM));

    const writesBeforeUnrelatedEvents = storageSetCount;
    const queriesBeforeUnrelatedEvents = tabQueryCount;
    for (const listener of tabCreatedListeners) {
      listener({ id: 900 });
      listener({ id: 901, openerTabId: 902 });
    }
    for (const listener of tabRemovedListeners) listener(900);
    for (const listener of tabUpdatedListeners) listener(900, { favIconUrl: "https://example.test/icon.png" });
    for (const listener of tabAttachedListeners) listener(900);
    for (const listener of tabDetachedListeners) listener(900);
    for (const listener of tabGroupRemovedListeners) listener({ id: 900 });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await flushPromiseQueue();
    expect(storageSetCount).toBe(writesBeforeUnrelatedEvents);
    expect(tabQueryCount).toBe(queriesBeforeUnrelatedEvents);

    const popupListener = popupMessageListeners.at(-1);
    if (!popupListener) throw new Error("popup message listener is unavailable");
    expect(await sendPopupMessage({ kind: "runtime_instance" })).toMatchObject({
      runtime_instance: expect.any(String),
    });
    expect(
      popupListener({ kind: "get_ui_state" }, { id: "other-extension" }, () => undefined),
    ).toBeUndefined();

    const opened = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6221",
      TASK_A,
      "browser_open",
      { mode: "create", url: "https://example.test/workspace" },
    );
    expect(opened).toMatchObject({
      outcome: "completed",
      result: {
        tab_id: 100,
        group_id: 50,
        page_revision: 1,
        tab_count: 1,
      },
    });
    expect(await sendPopupMessage({ kind: "get_ui_state" })).toMatchObject({
      automation_enabled: true,
      paused: false,
      developer_mode: false,
      notices: [],
      tasks: [{ task_id: TASK_A, state: "working", tab_count: 1 }],
    });

    const currentOriginPolicy: NativeOriginPolicy = {
      tab_id: 100,
      allowed_origins: ["https://example.test"],
      denied_origins: [],
    };
    const allowedAtExecution = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6237",
      TASK_A,
      "browser_snapshot",
      { tab_id: 100, mode: "text" },
      currentOriginPolicy,
    );
    expect(allowedAtExecution).toMatchObject({ outcome: "completed" });
    const openedTab = tabStore.get(100);
    if (!openedTab) throw new Error("opened task tab is unavailable");
    openedTab.url = "https://redirected.test/account";
    const commandsBeforeRedirectRejection = debuggerCommands.length;
    const redirectedOrigin = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6238",
      TASK_A,
      "browser_snapshot",
      { tab_id: 100, mode: "accessibility" },
      currentOriginPolicy,
    );
    expect(redirectedOrigin).toMatchObject({
      outcome: "not_started",
      error: { code: "origin_not_allowed" },
    });
    expect(debuggerCommands).toHaveLength(commandsBeforeRedirectRejection);
    openedTab.url = "https://checkout.example.test/cart";
    const deniedMutation = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6239",
      TASK_A,
      "browser_act",
      {
        tab_id: 100,
        expected_page_revision: 1,
        actions: [{ kind: "scroll", delta_x: 0, delta_y: 1 }],
      },
      {
        tab_id: 100,
        allowed_origins: ["*.example.test"],
        denied_origins: ["https://checkout.example.test"],
      },
    );
    expect(deniedMutation).toMatchObject({
      outcome: "not_started",
      error: { code: "origin_denied" },
    });
    expect(debuggerCommands).toHaveLength(commandsBeforeRedirectRejection);
    openedTab.url = "https://example.test/workspace";
    const historyDestinationUnverified = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6400",
      TASK_A,
      "browser_act",
      {
        tab_id: 100,
        expected_page_revision: 1,
        actions: [{ kind: "go_back" }],
      },
      currentOriginPolicy,
    );
    expect(historyDestinationUnverified).toMatchObject({
      outcome: "not_started",
      error: {
        code: "history_origin_unverified",
        recovery: expect.stringContaining("Navigate explicitly"),
      },
    });

    automationPermission = false;
    const deniedBeforePermission = debuggerCommands.length;
    const permissionDenied = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6222",
      TASK_A,
      "browser_snapshot",
      { tab_id: 100, mode: "accessibility" },
    );
    expect(permissionDenied).toMatchObject({
      outcome: "not_started",
      error: {
        code: "permissions_required",
        recovery: "Open the AgentTab popup and choose Enable automation.",
      },
    });
    expect(debuggerCommands).toHaveLength(deniedBeforePermission);

    // The popup calls chrome.permissions.request directly inside the user click.
    automationPermission = true;
    expect(permissionRequests).toEqual([]);

    expect(await sendPopupMessage({ kind: "pause" })).toEqual({ paused: true });
    expect((await readState()).paused).toBe(true);
    const deniedWhilePaused = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6223",
      TASK_A,
      "browser_act",
      {
        tab_id: 100,
        expected_page_revision: 1,
        actions: [{ kind: "click", ref: mintedRef(TASK_A, 100) }],
      },
    );
    expect(deniedWhilePaused).toMatchObject({
      outcome: "not_started",
      error: { code: "paused" },
    });
    expect(debuggerCommands).toHaveLength(deniedBeforePermission);
    expect(await sendPopupMessage({ kind: "resume" })).toEqual({ paused: false });

    const press = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6240",
      TASK_A,
      "browser_act",
      {
        tab_id: 100,
        expected_page_revision: 1,
        actions: [{ kind: "press", ref: mintedRef(TASK_A, 100), key: "F12" }],
      },
    );
    expect(press).toMatchObject({
      outcome: "not_started",
      error: { code: "invalid_request" },
    });
    expect(debuggerCommands).toHaveLength(deniedBeforePermission);


    const staleRevision = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6224",
      TASK_A,
      "browser_act",
      {
        tab_id: 100,
        expected_page_revision: 0,
        actions: [{ kind: "click", ref: mintedRef(TASK_A, 100) }],
      },
    );
    expect(staleRevision).toMatchObject({
      outcome: "not_started",
      error: {
        code: "stale_revision",
        details: { current_page_revision: 1 },
      },
    });
    expect(debuggerCommands).toHaveLength(deniedBeforePermission);

    const handoff = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6225",
      TASK_A,
      "browser_handoff",
      {
        operation: "request",
        tab_id: 100,
        expected_page_revision: 1,
        prompt: "Complete the sign-in yourself",
      },
    );
    expect(handoff).toMatchObject({
      outcome: "completed",
      result: { task_id: TASK_A, tab_id: 100, status: "open" },
    });
    const noticeId = (handoff.result as Record<string, unknown>).notice_id;
    if (typeof noticeId !== "string") throw new Error("handoff request did not return a notice id");
    expect(Object.values((await readState()).notices)).toContainEqual(
      expect.objectContaining({ noticeId, taskId: TASK_A, tabId: 100, status: "open" }),
    );
    expect(focusedWindowUpdates).toEqual([]);
    expect(shownNotifications.has(`agenttab-handoff:${noticeId}`)).toBe(true);
    for (const listener of notificationClickListeners) listener("unrelated-notification");
    await flushPromiseQueue();
    expect(focusedWindowUpdates).toEqual([]);
    for (const listener of notificationClickListeners) listener(`agenttab-handoff:${noticeId}`);
    await waitForCondition(() => !shownNotifications.has(`agenttab-handoff:${noticeId}`));
    expect(focusedWindowUpdates).toEqual([1]);
    expect(tabStore.get(100)?.active).toBe(true);
    const allowedDuringHandoff = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6226",
      TASK_A,
      "browser_snapshot",
      { tab_id: 100, mode: "accessibility" },
    );
    expect(allowedDuringHandoff).toMatchObject({ outcome: "completed" });
    expect(
      await sendNativeCommand(
        "018f47b8-2f80-7c20-9c77-f8a38c9e6327",
        TASK_A,
        "browser_handoff",
        { operation: "resolve", notice_id: noticeId },
      ),
    ).toMatchObject({ outcome: "completed", result: { notice_id: noticeId, status: "resolved" } });
    const commandsBeforeDeveloperDenied = debuggerCommands.length;

    const developerDenied = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6227",
      TASK_A,
      "browser_developer",
      { action: "Runtime.evaluate", params: { tab_id: 100, expression: "document.title" } },
    );
    expect(developerDenied).toMatchObject({
      outcome: "not_started",
      error: { code: "developer_mode_required" },
    });
    expect(debuggerCommands).toHaveLength(commandsBeforeDeveloperDenied);
    expect(await sendPopupMessage({ kind: "developer_mode", enabled: true })).toEqual({ enabled: true });
    const developerEnabled = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6228",
      TASK_A,
      "browser_developer",
      { action: "Runtime.evaluate", params: { tab_id: 100, expression: "document.title" } },
    );
    expect(developerEnabled).toMatchObject({ outcome: "completed" });
    expect(
      debuggerCommands.some(
        ({ method, params }) => method === "Runtime.evaluate" && params.expression === "document.title",
      ),
    ).toBe(true);


    expect(await sendPopupMessage({ kind: "get_ui_state" })).toMatchObject({
      skip_commit_review: true,
    });
    expect(await sendPopupMessage({ kind: "set_skip_commit_review", enabled: false })).toEqual({
      enabled: false,
    });
    expect((await readState()).skipCommitReview).toBe(false);

    const staged = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6229",
      TASK_A,
      "browser_act",
      {
        tab_id: 100,
        expected_page_revision: 1,
        actions: [
          { kind: "scroll", delta_x: 3, delta_y: 4 },
          { kind: "click", ref: mintedRef(TASK_A, 100) },
          { kind: "type", ref: mintedRef(TASK_A, 100), text: "after staged click" },
        ],
      },
    );
    expect(staged).toMatchObject({
      outcome: "commit_required",
      result: {
        tab_id: 100,
        page_revision: 1,
        actions: [{ kind: "scroll", completed: true }],
        staged_index: 1,
      },
      staged: { task_id: TASK_A, tab_id: 100, page_revision: 1 },
    });
    const stagedMetadata = staged.staged;
    if (
      stagedMetadata === null ||
      typeof stagedMetadata !== "object" ||
      typeof (stagedMetadata as Record<string, unknown>).native_token !== "string"
    ) {
      throw new Error("consequential action did not return a staged token");
    }
    const stagedToken = (stagedMetadata as Record<string, string>).native_token;
    const reviewHandle = "opaque-popup-review-handle";
    await expect(
      sendNativeCommand(
        "018f47b8-2f80-7c20-9c77-f8a38c9e6250",
        TASK_A,
        "commit_review_bind",
        { native_token: stagedToken, review_handle: reviewHandle, tab_id: 100 },
      ),
    ).resolves.toMatchObject({ outcome: "completed", result: { review_bound: true } });
    expect(await sendPopupMessage({ kind: "get_ui_state" })).toMatchObject({
      reviews: [{
        review_handle: reviewHandle,
        task_id: TASK_A,
        tab_id: 100,
      }],
    });
    // Only the popup page itself decides a review: never a tab, another extension page, or another extension.
    const eventsBeforeForgedDecisions = port.posted.length;
    for (const sender of [
      { id: EXTENSION_ID, url: POPUP_SENDER.url, tab: { id: 100 } },
      { id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/wake.html` },
      { id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/popup.html?forged=1` },
      { id: EXTENSION_ID, url: "https://example.test/workspace", tab: { id: 100 } },
      { id: EXTENSION_ID },
    ]) {
      for (const kind of ["approve_popup_commit", "abandon_popup_commit"]) {
        expect(await sendPopupMessage({ kind, review_handle: reviewHandle }, sender)).toEqual({
          error: "Commit reviews can only be decided in the AgentTab popup",
        });
      }
    }
    expect(
      popupListener(
        { kind: "approve_popup_commit", review_handle: reviewHandle },
        { id: "other-extension", url: "chrome-extension://other-extension/popup.html" },
        () => undefined,
      ),
    ).toBeUndefined();
    await flushPromiseQueue();
    expect(port.posted.slice(eventsBeforeForgedDecisions)).toEqual([]);
    expect((await readState()).stagedCommits[stagedToken]).toMatchObject({ review_handle: reviewHandle });
    expect((await readState()).stagedCommits[stagedToken]?.approved).not.toBe(true);
    const approval = sendPopupMessage({
      kind: "approve_popup_commit",
      review_handle: reviewHandle,
    });
    await waitForCondition(() =>
      port.posted.some(
        (message) =>
          isRecord(message) &&
          message.kind === "event" &&
          message.event === "popup_commit_approved" &&
          isRecord(message.payload) &&
          message.payload.review_handle === reviewHandle,
      ),
    );
    const approvalEvent = port.posted.findLast(
      (message) =>
        isRecord(message) &&
        message.kind === "event" &&
        message.event === "popup_commit_approved" &&
        isRecord(message.payload) &&
        message.payload.review_handle === reviewHandle,
    );
    if (!isRecord(approvalEvent) || typeof approvalEvent.event_id !== "string") {
      throw new Error("popup approval event is missing");
    }
    port.receive({
      protocol: "agenttab.native",
      version: 1,
      kind: "event_ack",
      event: "popup_commit_approved",
      event_id: approvalEvent.event_id,
      outcome: "completed",
      result: { approved: true },
    });
    await expect(approval).resolves.toEqual({ approved: true });
    expect((await readState()).stagedCommits[stagedToken]).toMatchObject({
      review_handle: reviewHandle,
      approved: true,
    });
    expect(await sendPopupMessage({ kind: "get_ui_state" })).toMatchObject({ reviews: [] });
    expect(
      debuggerCommands.filter(
        ({ method, params }) =>
          method === "Runtime.callFunctionOn" &&
          params.userGesture === true,
      ),
    ).toHaveLength(0);
    expect(debuggerCommands.filter(({ method }) => method === "Input.dispatchKeyEvent")).toHaveLength(0);

    const committed = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6230",
      TASK_A,
      "browser_commit",
      { native_token: stagedToken },
    );
    expect(committed).toMatchObject({
      outcome: "completed",
      result: { tab_id: 100, actions: [{ kind: "click", completed: true }] },
    });
    expect(
      debuggerCommands.filter(
        ({ method, params }) =>
          method === "Runtime.callFunctionOn" &&
          params.userGesture === true,
      ),
    ).toHaveLength(1);
    expect(debuggerCommands.filter(({ method }) => method === "Input.dispatchKeyEvent")).toHaveLength(0);
    const replayed = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6231",
      TASK_A,
      "browser_commit",
      { native_token: stagedToken },
    );
    expect(replayed).toMatchObject({
      outcome: "not_started",
      error: { code: "invalid_staged_token" },
    });

    expect(await sendPopupMessage({ kind: "set_skip_commit_review", enabled: true })).toEqual({
      enabled: true,
    });
    expect(await sendPopupMessage({ kind: "get_ui_state" })).toMatchObject({
      skip_commit_review: true,
    });
    const deniedYoloAction = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6252",
      TASK_A,
      "browser_act",
      { tab_id: 100, expected_page_revision: 1, actions: [{ kind: "click", ref: mintedRef(TASK_A, 100) }] },
      { tab_id: 100, allowed_origins: ["https://other.example"], denied_origins: [] },
    );
    expect(deniedYoloAction).toMatchObject({
      outcome: "not_started",
      error: { code: "origin_not_allowed" },
    });
    const yoloAction = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6251",
      TASK_A,
      "browser_act",
      { tab_id: 100, expected_page_revision: 1, actions: [{ kind: "click", ref: mintedRef(TASK_A, 100) }] },
    );
    expect(yoloAction).toMatchObject({
      outcome: "completed",
      result: { actions: [{ kind: "click", completed: true }] },
    });
    expect((await readState()).stagedCommits).toEqual({});
    expect(
      debuggerCommands.filter(
        ({ method, params }) =>
          method === "Runtime.callFunctionOn" &&
          params.userGesture === true,
      ),
    ).toHaveLength(2);
    expect(await sendPopupMessage({ kind: "set_skip_commit_review", enabled: false })).toEqual({
      enabled: false,
    });

    const abandoned = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6232",
      TASK_A,
      "browser_act",
      { tab_id: 100, expected_page_revision: 1, actions: [{ kind: "close" }] },
    );
    expect(abandoned).toMatchObject({ outcome: "commit_required" });
    expect(Object.values((await readState()).stagedCommits)).toContainEqual(
      expect.objectContaining({ task_id: TASK_A, tab_id: 100 }),
    );
    const closingHandoff = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6241",
      TASK_A,
      "browser_handoff",
      {
        operation: "request",
        tab_id: 100,
        expected_page_revision: 1,
        prompt: "Finish before closing",
      },
    );
    expect(closingHandoff).toMatchObject({ outcome: "completed", result: { status: "open" } });
    let taskDeletedBeforeRemove = false;
    tabRemovalProbe = async () => {
      taskDeletedBeforeRemove = (await readState()).tasks[TASK_A] === undefined;
    };
    const closedByHost = await sendNativeCloseTask(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6234",
      TASK_A,
    );
    expect(closedByHost).toMatchObject({
      outcome: "completed",
      result: { task_id: TASK_A, closed_tab_ids: [100] },
    });
    expect(removedTabIds).toContain(100);
    expect(Object.values((await readState()).notices)).toEqual([]);
    expect((await readState()).tasks[TASK_A]).toBeUndefined();
    expect(Object.values((await readState()).stagedCommits)).not.toContainEqual(
      expect.objectContaining({ task_id: TASK_A }),
    );
    const deniedAfterCleanup = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6233",
      TASK_A,
      "browser_snapshot",
      { tab_id: 100, mode: "accessibility" },
    );
    expect(deniedAfterCleanup).toMatchObject({
      outcome: "not_started",
      error: { code: "ownership_denied" },
    });
    expect(taskDeletedBeforeRemove).toBe(true);
    expect(await sendPopupMessage({ kind: "automation_revocation_state" })).toEqual({ generation: 0 });
    debuggerAttachedTabIds.add(101);
    await mutateState((state) => {
      state.automationCleanup.tabIds = [101];
    });
    const detachCountBeforeRevocation = debuggerCalls.filter((call) => call === "detach").length;
    debuggerDetachFailures = 2;
    automationPermission = false;
    for (const listener of permissionRemovedListeners) listener({ permissions: ["scripting"] });
    const tabsDeniedSynchronously = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6236",
      TASK_A,
      "browser_tabs",
      {},
    );
    expect(tabsDeniedSynchronously).toMatchObject({
      outcome: "not_started",
      error: { code: "permissions_required" },
    });
    await waitForCondition(
      () => debuggerCalls.filter((call) => call === "detach").length === detachCountBeforeRevocation + 1,
    );
    expect(await sendPopupMessage({ kind: "automation_revocation_state" })).toEqual({ generation: 0 });
    const cleanupAlarm = alarmCreates.find((alarm) => alarm.name === "agenttabAutomationCleanup");
    expect(cleanupAlarm).toBeDefined();
    if (!cleanupAlarm) throw new Error("cleanup alarm was not scheduled");
    automationPermission = true;
    for (const listener of permissionAddedListeners) listener({ permissions: ["scripting"] });
    await waitForCondition(
      () => debuggerCalls.filter((call) => call === "detach").length === detachCountBeforeRevocation + 2,
    );
    expect(await sendPopupMessage({ kind: "get_ui_state" })).toMatchObject({
      automation_enabled: false,
    });
    expect((await readState()).automationCleanup).toMatchObject({
      pending: true,
      generation: 0,
    });
    const deniedDuringRegrantCleanup = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6301",
      TASK_A,
      "browser_tabs",
      {},
    );
    expect(deniedDuringRegrantCleanup).toMatchObject({
      outcome: "not_started",
      error: { code: "permissions_required" },
    });
    for (const listener of alarmListeners) listener({ name: cleanupAlarm.name });
    await waitForCondition(
      () => debuggerCalls.filter((call) => call === "detach").length === detachCountBeforeRevocation + 3,
    );
    await waitForCondition(() => alarmClears.includes(cleanupAlarm.name));
    expect(await sendPopupMessage({ kind: "automation_revocation_state" })).toEqual({ generation: 1 });
    expect(await sendPopupMessage({ kind: "get_ui_state" })).toMatchObject({
      automation_enabled: true,
    });
    expect((await readState()).automationCleanup).toEqual({
      pending: false,
      tabIds: [],
      generation: 1,
      epoch: 1,
    });
    expect(await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6302",
      TASK_A,
      "browser_tabs",
      {},
    )).toMatchObject({ outcome: "completed" });

    const reopened = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6303",
      TASK_B,
      "browser_open",
      { mode: "create", url: "https://example.test/moved" },
    );
    expect(reopened).toMatchObject({
      outcome: "completed",
      result: { tab_id: 101, group_id: 51 },
    });
    expect(await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6304",
      TASK_B,
      "browser_snapshot",
      { tab_id: 101, mode: "accessibility" },
    )).toMatchObject({ outcome: "completed" });
    expect((await readState()).automationCleanup.tabIds).toEqual([101]);

    const restricted = await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6305",
      TASK_C,
      "browser_open",
      { mode: "create", url: "https://chromewebstore.google.com/devconsole/example" },
    );
    expect(restricted).toMatchObject({
      outcome: "completed",
      result: {
        tab_id: 102,
        automation_route: "tab_only",
        route_reason: "browser_restricted_origin",
      },
    });
    if (!isRecord(restricted.result) || typeof restricted.result.page_revision !== "number") {
      throw new Error("restricted task tab did not return a page revision");
    }
    const restrictedPageRevision = restricted.result.page_revision;
    expect(await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6306",
      TASK_C,
      "browser_tabs",
      {},
    )).toMatchObject({
      outcome: "completed",
      result: {
        tabs: [{
          tab_id: 102,
          automation_route: "tab_only",
          route_reason: "browser_restricted_origin",
        }],
      },
    });
    const debuggerCommandsBeforeRestrictedSnapshot = debuggerCommands.length;
    const scriptingCallsBeforeRestrictedSnapshot = scriptingCallCount;
    expect(await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6307",
      TASK_C,
      "browser_snapshot",
      { tab_id: 102, mode: "text" },
    )).toMatchObject({
      outcome: "not_started",
      error: {
        code: "browser_restricted_origin",
        recovery: expect.stringContaining("Do not retry"),
      },
    });
    expect(debuggerCommands).toHaveLength(debuggerCommandsBeforeRestrictedSnapshot);
    expect(scriptingCallCount).toBe(scriptingCallsBeforeRestrictedSnapshot);
    expect(await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6308",
      TASK_C,
      "browser_handoff",
      {
        operation: "request",
        tab_id: 102,
        expected_page_revision: restrictedPageRevision,
        prompt: "Complete the browser-owned form",
        completion: { kind: "selector", value: "#complete" },
        timeout_ms: 1_000,
      },
    )).toMatchObject({
      outcome: "not_started",
      error: { code: "browser_restricted_origin" },
    });
    expect(Object.values((await readState()).notices)).toEqual([]);
    expect(scriptingCallCount).toBe(scriptingCallsBeforeRestrictedSnapshot);
    expect(await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e63a0",
      TASK_C,
      "browser_handoff",
      {
        operation: "request",
        tab_id: 102,
        expected_page_revision: restrictedPageRevision,
        prompt: "Complete the challenge",
        completion: { kind: "challenge_cleared", value: "chl_3k9w2m7q8x1v5b0n4c6z" },
        timeout_ms: 1_000,
      },
    )).toMatchObject({
      outcome: "not_started",
      error: { code: "browser_restricted_origin" },
    });
    expect(Object.values((await readState()).notices)).toEqual([]);
    expect(scriptingCallCount).toBe(scriptingCallsBeforeRestrictedSnapshot);
    const restrictedTab = tabStore.get(102);
    if (!restrictedTab) throw new Error("restricted task tab is unavailable");
    restrictedTab.url = "chrome://settings/";
    expect(await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6309",
      TASK_C,
      "browser_snapshot",
      { tab_id: 102, mode: "text" },
      { tab_id: 102, allowed_origins: [], denied_origins: [] },
    )).toMatchObject({
      outcome: "not_started",
      error: { code: "browser_restricted_origin" },
    });
    expect(debuggerCommands).toHaveLength(debuggerCommandsBeforeRestrictedSnapshot);
    expect(scriptingCallCount).toBe(scriptingCallsBeforeRestrictedSnapshot);
    expect(await sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6310",
      TASK_C,
      "browser_act",
      {
        tab_id: 102,
        expected_page_revision: restrictedPageRevision,
        actions: [{ kind: "navigate", url: "https://example.test/supported" }],
      },
    )).toMatchObject({ outcome: "completed" });
    const detachCountBeforeMove = debuggerCalls.filter((call) => call === "detach").length;
    const movedTab = tabStore.get(101);
    if (!movedTab) throw new Error("task tab for move test is unavailable");
    movedTab.groupId = 99;
    for (const listener of tabUpdatedListeners) listener(101, { groupId: 99 });
    await waitForCondition(
      () => debuggerCalls.filter((call) => call === "detach").length === detachCountBeforeMove + 1,
    );
    expect(debuggerAttachedTabIds.has(101)).toBe(false);
    expect((await readState()).automationCleanup.tabIds).toEqual([]);
    expect((await readState()).tasks[TASK_B]).toMatchObject({ groupId: null, tabIds: [] });

    // Chrome can report a created tab as complete before it delivers the initial `loading` event;
    // open reports the revision only after the queue has processed that load's `complete` event.
    autoCompleteCreatedTabs = false;
    const loadingOpen = sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6311",
      TASK_C,
      "browser_open",
      { mode: "create", url: "https://example.test/slow" },
    );
    await waitForCondition(() => JSON.stringify(port.posted).includes('"tab_id":103'));
    await flushPromiseQueue();
    expect(JSON.stringify(port.posted)).not.toContain("018f47b8-2f80-7c20-9c77-f8a38c9e6311");
    const loadingTab = tabStore.get(103);
    if (!loadingTab) throw new Error("loading task tab is unavailable");
    loadingTab.url = "https://example.test/slow/landed";
    for (const listener of tabUpdatedListeners) listener(103, { status: "loading" });
    for (const listener of tabUpdatedListeners) listener(103, { status: "complete" });
    expect(await loadingOpen).toMatchObject({
      outcome: "completed",
      result: { tab_id: 103, page_revision: 2, url: "https://example.test/slow/landed" },
    });

    // A batch that ends in a navigation reports the page it reached once that page's load settles,
    // not the revision of the document it left. Chrome reports the tab `loading` as soon as
    // `tabs.update` starts the navigation; the mock's update leaves status alone, so set it here.
    const navigationRequestId = "018f47b8-2f80-7c20-9c77-f8a38c9e6320";
    loadingTab.status = "loading";
    const navigated = sendNativeCommand(navigationRequestId, TASK_C, "browser_act", {
      tab_id: 103,
      expected_page_revision: 2,
      actions: [{ kind: "navigate", url: "https://example.test/next" }],
    });
    await waitForCondition(() => tabStore.get(103)?.url === "https://example.test/next");
    for (const listener of tabUpdatedListeners) listener(103, { status: "loading" });
    await flushPromiseQueue();
    expect(JSON.stringify(port.posted)).not.toContain(navigationRequestId);
    loadingTab.status = "complete";
    for (const listener of tabUpdatedListeners) listener(103, { status: "complete" });
    expect(await navigated).toMatchObject({
      outcome: "completed",
      result: { tab_id: 103, page_revision: 3, actions: [{ kind: "navigate", started: true }] },
    });

    // A tab closed while its first load is pending fails the open instead of reporting a dead tab.
    const closedOpen = sendNativeCommand(
      "018f47b8-2f80-7c20-9c77-f8a38c9e6312",
      TASK_C,
      "browser_open",
      { mode: "create", url: "https://example.test/abandoned" },
    );
    await waitForCondition(() => JSON.stringify(port.posted).includes('"tab_id":104'));
    tabStore.delete(104);
    for (const listener of tabRemovedListeners) listener(104);
    expect(await closedOpen).toMatchObject({
      outcome: "not_started",
      error: { code: "ownership_revoked", recovery: "Call browser_open again." },
    });

    // A load that never completes releases the open at the deadline with the tab's current state.
    const stuckRequestId = "018f47b8-2f80-7c20-9c77-f8a38c9e6313";
    const stuckResponse = () => port.posted.find((message) =>
      isRecord(message) && message.kind === "response" && message.request_id === stuckRequestId);
    vi.useFakeTimers();
    try {
      port.receive({
        protocol: "agenttab.native",
        version: 1,
        kind: "command",
        request_id: stuckRequestId,
        task_id: TASK_C,
        connection_id: NATIVE_CONNECTION_ID,
        method: "browser_open",
        params: { mode: "create", url: "https://example.test/stuck" },
      });
      for (let turn = 0; turn < 20 && !JSON.stringify(port.posted).includes('"tab_id":105'); turn += 1) {
        await advanceTimers(0);
      }
      await advanceTimers(9_500);
      expect(stuckResponse()).toBeUndefined();
      await advanceTimers(1_000);
      expect(stuckResponse()).toMatchObject({
        outcome: "completed",
        result: { tab_id: 105, page_revision: 1, url: "https://example.test/stuck" },
      });
    } finally {
      vi.useRealTimers();
    }

    // Exercise trusted native envelopes all the way through dispatch, not just the ledger.
    enableSessionStorage();
    topDocumentIds.set(102, "kept-sibling-document");
    topDocumentIds.set(103, "kept-native-document");
    topDocumentIds.set(105, "kept-until-pause-document");
    expect(await sendNativeKeep(crypto.randomUUID(), TASK_C, REATTACH_SCOPE)).toMatchObject({
      outcome: "completed", result: { retained_tab_ids: expect.arrayContaining([103]) },
    });
    const keptOpen = { mode: "reattach", tab_id: 103, reattach_scope: REATTACH_SCOPE };
    expect(await sendNativeCommand(crypto.randomUUID(), TASK_B, "browser_open", keptOpen, {
      tab_id: 103, allowed_origins: ["https://example.test"], denied_origins: [],
    })).toMatchObject({ outcome: "not_started", error: { code: "reattach_unavailable" } });
    expect(await sendNativeCommand(crypto.randomUUID(), TASK_B, "browser_open", keptOpen)).toMatchObject({
      outcome: "completed", result: { tab_id: 103, url: "https://example.test/next" },
    });
    expect(await sendPopupMessage({ kind: "keep_task", task_id: TASK_B, reattach_scope: REATTACH_SCOPE })).toMatchObject({
      finished: true, retained_tab_ids: [103],
    });
    const freshTaskId = crypto.randomUUID();
    expect(await sendNativeCommand(crypto.randomUUID(), freshTaskId, "browser_open", keptOpen)).toMatchObject({
      outcome: "not_started", error: { code: "reattach_unavailable" },
    });
    expect(await sendPopupMessage({ kind: "pause" })).toMatchObject({ paused: true });
    expect(await sendPopupMessage({ kind: "resume" })).toMatchObject({ paused: false });
    expect(await sendNativeCommand(crypto.randomUUID(), freshTaskId, "browser_open", {
      ...keptOpen, tab_id: 105,
    })).toMatchObject({ outcome: "not_started", error: { code: "reattach_unavailable" } });
    expect(JSON.stringify(port.posted)).not.toContain(REATTACH_SCOPE);
  });
});

describe("scripting route when Chrome refuses the debugger", () => {
  const REFUSAL = "Cannot access a chrome-extension:// URL of different extension";

  function refusedRuntime(): { runtime: StandardBrowserRuntime; revisions: RevisionTracker } {
    debuggerAttachError = REFUSAL;
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    return { runtime, revisions };
  }

  test("the scripting outline filters before truncation and retains stable element ids under a root", async () => {
    class OutlineElement {
      readonly localName = "div";
      readonly isConnected = true;
      readonly shadowRoot = null;
      constructor(readonly role: string, readonly name: string, readonly children: OutlineElement[] = []) {}
      getAttribute(name: string): string | null {
        return name === "role" ? this.role : name === "aria-label" ? this.name : null;
      }
      hasAttribute(): boolean { return false; }
      checkVisibility(): boolean { return true; }
      matches(): boolean { return false; }
      getRootNode(): unknown { return Reflect.get(globalThis, "document"); }
    }
    const root = new OutlineElement("main", "Message", [
      ...Array.from({ length: 80 }, () => new OutlineElement("button", "Archive")),
      new OutlineElement("button", "More message options"),
      new OutlineElement("button", "More MESSAGE options for thread"),
      new OutlineElement("link", "More message options"),
    ]);
    const previousDocument = Reflect.get(globalThis, "document");
    const previousAgent = Reflect.get(globalThis, PAGE_AGENT_GLOBAL);
    Reflect.set(globalThis, "document", { documentElement: { children: [root] }, activeElement: null });
    Reflect.deleteProperty(globalThis, PAGE_AGENT_GLOBAL);
    try {
      installPageAgent();
      const capture = async (query: { role?: string; name?: string }, max_nodes: number, root_id?: number) =>
        await runPageAgentRequest({ op: "snapshot", max_nodes, max_depth: 50, query, root_id }, PAGE_AGENT_VERSION, PAGE_AGENT_GLOBAL) as {
          nodes: Array<{ id: number; role: string; name: string }>; truncated: boolean;
        };
      const query = { role: "BUTTON", name: "message OPTIONS" };
      const full = await capture(query, 2);
      expect(full).toMatchObject({ truncated: false, nodes: [
        { id: 1, role: "button", name: "More message options" },
        { id: 2, role: "button", name: "More MESSAGE options for thread" },
      ] });
      expect(await capture(query, 1)).toMatchObject({ nodes: [full.nodes[0]], truncated: true });
      const scoped = await capture({ role: "main" }, 1);
      expect(await capture(query, 2, scoped.nodes[0]!.id)).toEqual(full);
    } finally {
      if (previousDocument === undefined) Reflect.deleteProperty(globalThis, "document");
      else Reflect.set(globalThis, "document", previousDocument);
      if (previousAgent === undefined) Reflect.deleteProperty(globalThis, PAGE_AGENT_GLOBAL);
      else Reflect.set(globalThis, PAGE_AGENT_GLOBAL, previousAgent);
    }
  });

  test.each(["same-origin", "cross-origin", "unreadable-parent"] as const)(
    "credential fills enforce the pinned document's origin before writing (%s)",
    async (scope) => {
      const origin = "https://login.example.com";
      const doc = {
        location: { origin },
        defaultView: {
          get top() {
            if (scope === "unreadable-parent") throw new Error("Blocked cross-origin parent access");
            return { location: { origin: scope === "cross-origin" ? "https://other.example.com" : origin } };
          },
        },
        querySelectorAll: () => [input],
      };
      class CredentialInput extends EventTarget {
        readonly ownerDocument = doc;
        readonly isConnected = true;
        readonly type = "password";
        readonly events: string[] = [];
        focused = false;
        stored = "";
        get value(): string { return this.stored; }
        set value(value: string) { this.stored = value; }
        getAttribute(name: string): string | null { return name === "autocomplete" ? "current-password" : null; }
        focus(): void { this.focused = true; }
        override dispatchEvent(event: Event): boolean {
          this.events.push(event.type);
          return super.dispatchEvent(event);
        }
      }
      const input = new CredentialInput();
      const globals = new Map(
        ["document", "HTMLInputElement", "HTMLTextAreaElement", PAGE_AGENT_GLOBAL]
          .map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const),
      );
      Reflect.set(globalThis, "document", doc);
      Reflect.set(globalThis, "HTMLInputElement", CredentialInput);
      Reflect.set(globalThis, "HTMLTextAreaElement", class {});
      Reflect.deleteProperty(globalThis, PAGE_AGENT_GLOBAL);
      try {
        installPageAgent();
        const selected = await runPageAgentRequest({ op: "select", selector: "input" }, PAGE_AGENT_VERSION, PAGE_AGENT_GLOBAL) as { id: number };
        const result = await runPageAgentRequest({
          op: "fill_credential", id: selected.id, kind: "password", value: "fixture-password",
        }, PAGE_AGENT_VERSION, PAGE_AGENT_GLOBAL);
        if (scope === "same-origin") {
          expect(result).toBeUndefined();
          expect(input.value).toBe("fixture-password");
          expect(input.focused).toBe(true);
          expect(input.events).toEqual(["input", "change"]);
        } else {
          expect(result).toMatchObject({ agenttab_error: { code: "cross_origin_credentials_forbidden" } });
          expect(input.value).toBe("");
          expect(input.focused).toBe(false);
          expect(input.events).toEqual([]);
        }
      } finally {
        for (const [key, descriptor] of globals) {
          if (descriptor === undefined) Reflect.deleteProperty(globalThis, key);
          else Object.defineProperty(globalThis, key, descriptor);
        }
      }
    },
  );

  test("snapshots and acts through the page agent without re-attaching", async () => {
    const { runtime, revisions } = refusedRuntime();
    tabStore.set(7, { id: 7, windowId: 1, groupId: -1, active: true });
    pageAgentReply = (request) => {
      if (request.op === "snapshot") return { nodes: [{ id: 3, role: "button", name: "Next" }], truncated: false };
      if (request.op === "describe") return { tag: "BUTTON", type: "button", text: "Next" };
      if (request.op === "act") return { agenttab_window_requests: [] };
      return { id: 3 };
    };
    const revision = await revisions.ensure(7);
    const snapshot = await runtime.snapshot(TASK_A, 7, { mode: "accessibility", query: { role: "BUTTON", name: "next" }, max_nodes: 1 });
    expect(pageAgentRequests.filter((request) => request.op === "snapshot")).toEqual([{
      op: "snapshot", max_nodes: 1, max_depth: 50, query: { role: "BUTTON", name: "next" },
    }]);
    expect(snapshot).toMatchObject({
      page_revision: revision,
      page_route: "scripting",
      debugger_unavailable_reason: REFUSAL,
      nodes: [{ role: "button", name: "Next" }],
    });
    const nodes = snapshot.nodes as Array<Record<string, unknown>>;
    const ref = String(nodes[0]?.ref);
    expect(nodes[0]).not.toHaveProperty("frame_id");
    const acted = await runtime.act(TASK_A, 7, revision, [{ kind: "click", ref }]);
    expect(acted.result?.actions).toEqual([{ kind: "click", completed: true, page_route: "scripting" }]);
    expect(pageAgentRequests.filter((request) => request.op === "act")).toEqual([{ op: "act", id: 3, kind: "click" }]);
    expect(debuggerCalls.filter((call) => call === "attach")).toHaveLength(1);
    expect(debuggerCalls).not.toContain("Runtime.callFunctionOn");
  });

  test("discovers web iframes and uses their own controls while a foreign extension blocks CDP", async () => {
    const { runtime, revisions } = refusedRuntime();
    const childDocument = "login-document-1";
    webNavigationFrames = [
      { frameId: 0, parentFrameId: -1, url: "https://example.com/", documentId: PAGE_AGENT_DOCUMENT },
      { frameId: 3, parentFrameId: 0, url: "https://login.example.com/", documentId: childDocument },
      { frameId: 4, parentFrameId: 0, url: "chrome-extension://foreignpasswordmgr/private", documentId: "foreign" },
    ];
    let selected = false;
    pageAgentReply = (request, documentId) => {
      if (request.op === "snapshot") return {
        nodes: [{ id: 3, role: "button", name: documentId === childDocument ? "Email sign-in" : "Play" }],
      };
      if (request.op === "describe") return { tag: "BUTTON", type: "button", text: "Email sign-in" };
      if (request.op === "act") selected = documentId === childDocument;
      if (request.op === "inspect_selector") return {
        count: selected && documentId === childDocument ? 1 : 0,
        state: selected && documentId === childDocument ? { connected: true, visible: true } : undefined,
      };
      return { id: 3 };
    };
    const revision = await revisions.ensure(7);
    const top = await runtime.snapshot(TASK_A, 7, { mode: "accessibility" });
    expect(top.frames).toEqual([
      { frame_id: "scripting:top", url: "https://example.com/" },
      { frame_id: "scripting:3", parent_frame_id: "scripting:top", url: "https://login.example.com/" },
    ]);
    const child = await runtime.snapshot(TASK_A, 7, { mode: "accessibility", frame_id: "scripting:3" });
    expect(child).toMatchObject({ frame_id: "scripting:3", nodes: [{ name: "Email sign-in" }] });
    const ref = String((child.nodes as Array<Record<string, unknown>>)[0]?.ref);
    await runtime.act(TASK_A, 7, revision, [{ kind: "click", ref }]);
    expect(await runtime.wait(7, {
      condition: { kind: "selector", frame_id: "scripting:3", value: "#email", state: "visible" },
      timeout_ms: 1_000,
    })).toMatchObject({ matched: true });
    selected = false;
    await runtime.act(TASK_A, 7, revision, [{ kind: "click", selector: "#email", frame_id: "scripting:3" }]);
    expect(selected).toBe(true);
    expect(focusedWindowUpdates).toEqual([]);
  });

  test("keeps iframe refs pinned across child navigation and refuses cross-frame or foreign-frame use", async () => {
    const { runtime, revisions } = refusedRuntime();
    webNavigationFrames = [
      { frameId: 3, parentFrameId: 0, url: "https://login.example.com/", documentId: "login-before" },
      { frameId: 4, parentFrameId: 0, url: "chrome-extension://foreignpasswordmgr/private", documentId: "foreign" },
    ];
    pageAgentReply = () => ({ nodes: [{ id: 3, role: "button", name: "Email sign-in" }] });
    const revision = await revisions.ensure(7);
    const snapshot = await runtime.snapshot(TASK_A, 7, { mode: "accessibility", frame_id: "scripting:3" });
    const ref = String((snapshot.nodes as Array<Record<string, unknown>>)[0]?.ref);
    await expect(runtime.act(TASK_A, 7, revision, [{ kind: "click", ref, frame_id: "scripting:top" }]))
      .rejects.toMatchObject({ code: "stale_ref" });
    webNavigationFrames[0]!.documentId = "login-after";
    await expect(runtime.act(TASK_A, 7, revision, [{ kind: "click", ref }]))
      .rejects.toMatchObject({ code: "stale_ref" });
    await expect(runtime.snapshot(TASK_A, 7, { mode: "accessibility", frame_id: "scripting:4" }))
      .rejects.toMatchObject({ code: "frame_not_found" });
    expect(pageAgentRequests.some((request) => request.op === "act")).toBe(false);
  });

  test("rejects an iframe outline if the document changes during capture", async () => {
    const { runtime } = refusedRuntime();
    webNavigationFrames = [
      { frameId: 3, parentFrameId: 0, url: "https://login.example.com/", documentId: "login-before" },
    ];
    pageAgentReply = (request) => {
      if (request.op === "snapshot") webNavigationFrames[0]!.documentId = "login-after";
      return { nodes: [{ id: 3, role: "button", name: "Email sign-in" }] };
    };
    await expect(runtime.snapshot(TASK_A, 7, { mode: "accessibility", frame_id: "scripting:3" }))
      .rejects.toMatchObject({ code: "stale_ref" });
  });

  test("keeps a foreign-frame debugger error distinct from a restricted top-level origin", () => {
    expect(normalizeRestrictedOriginError(new Error(REFUSAL), "inspect the page"))
      .toMatchObject({ code: "debugger_unavailable", reason: REFUSAL });
    expect(normalizeRestrictedOriginError(new Error("Cannot access a chrome:// URL"), "inspect the page"))
      .toMatchObject({ code: "browser_restricted_origin" });
    const interrupted = Object.assign(new Error(REFUSAL), {
      outcome: "unknown", failedActionIndex: 1, completedActions: [{ kind: "click", completed: true }],
    });
    expect(normalizeRestrictedOriginError(interrupted, "interact with the page"))
      .toMatchObject({
        code: "debugger_unavailable", outcome: "unknown", failedActionIndex: 1,
        completedActions: [{ kind: "click", completed: true }],
      });
  });

  test("rejects a canvas-relative click instead of discarding its fractions", async () => {
    const { runtime, revisions } = refusedRuntime();
    pageAgentReply = (request) => request.op === "describe" ? { tag: "CANVAS" } : { id: 9 };
    const revision = await revisions.ensure(7);
    await expect(runtime.act(TASK_A, 7, revision, [{ kind: "click", selector: "canvas", x: 0.25, y: 0.75 }]))
      .rejects.toMatchObject({ code: "debugger_unavailable" });
    expect(pageAgentRequests.filter((request) => request.op === "act")).toEqual([]);
  });

  test("names only the origin of the embedded foreign extension frame blocking the debugger", async () => {
    webNavigationFrames.push(
      { frameId: 1, url: `chrome-extension://foreignpasswordmgr/inline/menu.html?token=secret#field` },
      { frameId: 2, url: `chrome-extension://foreignpasswordmgr/inject.html` },
    );
    const { runtime, revisions } = refusedRuntime();
    pageAgentReply = () => ({ nodes: [], truncated: false });
    await revisions.ensure(7);
    const snapshot = await runtime.snapshot(TASK_A, 7, { mode: "accessibility" });
    expect(snapshot.debugger_unavailable_reason).toBe(
      `${REFUSAL} (blocked by embedded extension frame: chrome-extension://foreignpasswordmgr)`,
    );
  });

  test("reattaches immediately once the foreign extension frame disappears", async () => {
    webNavigationFrames.push({ frameId: 1, url: `chrome-extension://foreignpasswordmgr/inject.html` });
    const { runtime, revisions } = refusedRuntime();
    pageAgentReply = () => ({ nodes: [], truncated: false });
    await revisions.ensure(7);
    await runtime.snapshot(TASK_A, 7, { mode: "accessibility" });
    expect(debuggerCalls.filter((call) => call === "attach")).toHaveLength(1);

    webNavigationFrames.length = 0;
    debuggerAttachError = null;
    debuggerCommandOverride = (method) =>
      method === "Accessibility.getFullAXTree" ? { nodes: [] } : undefined;

    const second = await runtime.snapshot(TASK_A, 7, { mode: "accessibility" });
    expect(debuggerCalls.filter((call) => call === "attach")).toHaveLength(2);
    expect(second).not.toHaveProperty("debugger_unavailable_reason");
  });

  test("removes the blocking foreign extension frame and attaches on the retry", async () => {
    webNavigationFrames.push({ frameId: 1, url: `chrome-extension://foreignpasswordmgr/inline/menu.html` });
    const { runtime, revisions } = refusedRuntime();
    foreignFrameRemoval = () => {
      webNavigationFrames.length = 0;
      debuggerAttachError = null;
      return 1;
    };
    debuggerCommandOverride = (method) =>
      method === "Accessibility.getFullAXTree" ? { nodes: [] } : undefined;
    await revisions.ensure(7);
    const snapshot = await runtime.snapshot(TASK_A, 7, { mode: "accessibility" });
    expect(debuggerCalls.filter((call) => call === "attach")).toHaveLength(2);
    expect(snapshot).not.toHaveProperty("debugger_unavailable_reason");
  });

  test("removes other extensions' frames inside closed shadow roots and keeps its own and web frames", () => {
    class FakeElement {
      removed = false;
      constructor(readonly children: FakeElement[] = [], readonly closedRoot: FakeRoot | null = null) {}
      get shadowRoot(): null { return null; }
      remove(): void { this.removed = true; }
    }
    class FakeFrame extends FakeElement {
      constructor(readonly src: string) { super(); }
    }
    class FakeRoot {
      constructor(readonly children: FakeElement[]) {}
      querySelectorAll(): FakeElement[] {
        const all: FakeElement[] = [];
        const walk = (elements: FakeElement[]) => {
          for (const element of elements) {
            all.push(element);
            walk(element.children);
          }
        };
        walk(this.children);
        return all;
      }
    }
    const own = "chrome-extension://agenttabid";
    const menu = new FakeFrame("chrome-extension://foreignpasswordmgr/inline/menu.html");
    const ownFrame = new FakeFrame(`${own}/overlay.html`);
    const webFrame = new FakeFrame("https://checkout.example/frame");
    const topLevelForeign = new FakeFrame("chrome-extension://otherext/inject.html");
    const host = new FakeElement([], new FakeRoot([new FakeElement([menu])]));
    const page = new FakeRoot([host, ownFrame, webFrame, topLevelForeign]);
    const globals = { HTMLElement: FakeElement, HTMLIFrameElement: FakeFrame, HTMLFrameElement: class {}, document: page };
    const previous = Object.fromEntries(Object.keys(globals).map((key) => [key, Reflect.get(globalThis, key)]));
    const chromeGlobal = Reflect.get(globalThis, "chrome") as Record<string, unknown>;
    const previousDom = chromeGlobal.dom;
    Object.assign(globalThis, globals);
    chromeGlobal.dom = { openOrClosedShadowRoot: (element: FakeElement) => element.closedRoot };
    try {
      expect(removeForeignExtensionFrames(own)).toBe(2);
    } finally {
      Object.assign(globalThis, previous);
      chromeGlobal.dom = previousDom;
    }
    expect([menu.removed, topLevelForeign.removed, ownFrame.removed, webFrame.removed]).toEqual([true, true, false, false]);
  });

  test("does not reattach for a caller whose frame check outlived another caller's failed reattach", async () => {
    webNavigationFrames.push({ frameId: 1, url: `chrome-extension://foreignpasswordmgr/inject.html` });
    const { runtime, revisions } = refusedRuntime();
    pageAgentReply = () => ({ nodes: [], truncated: false });
    await revisions.ensure(7);
    await runtime.snapshot(TASK_A, 7, { mode: "accessibility" });

    webNavigationFrames.length = 0;
    debuggerAttachError = "Another debugger is already attached to the tab with id: 7.";
    let frameReads = 0;
    const secondRead = Promise.withResolvers<void>();
    webNavigationFramesGate = () => (++frameReads === 2 ? secondRead.promise : undefined);
    const first = runtime.snapshot(TASK_A, 7, { mode: "accessibility" });
    const second = runtime.snapshot(TASK_A, 7, { mode: "accessibility" });
    expect((await first).debugger_unavailable_reason).toBe(debuggerAttachError);

    secondRead.resolve();
    expect((await second).debugger_unavailable_reason).toBe(debuggerAttachError);
    expect(debuggerCalls.filter((call) => call === "attach")).toHaveLength(2);
  });

  test("keeps a refusal without a foreign extension frame for the full retry interval", async () => {
    const { runtime, revisions } = refusedRuntime();
    debuggerAttachError = "Another debugger is already attached to the tab with id: 7.";
    pageAgentReply = () => ({ nodes: [], truncated: false });
    await revisions.ensure(7);
    await runtime.snapshot(TASK_A, 7, { mode: "accessibility" });

    debuggerAttachError = null;
    const second = await runtime.snapshot(TASK_A, 7, { mode: "accessibility" });
    expect(debuggerCalls.filter((call) => call === "attach")).toHaveLength(1);
    expect(second.debugger_unavailable_reason).toBe("Another debugger is already attached to the tab with id: 7.");
  });

  test("does not keep a refusal Chrome answered after the tab navigated", async () => {
    const { runtime, revisions } = refusedRuntime();
    debuggerAttachError = "Another debugger is already attached to the tab with id: 7.";
    const attachGate = Promise.withResolvers<void>();
    debuggerAttachGate = attachGate.promise;
    pageAgentReply = () => ({ nodes: [], truncated: false });
    await revisions.ensure(7);
    const first = runtime.snapshot(TASK_A, 7, { mode: "accessibility" });
    for (let turn = 0; turn < 50 && !debuggerCalls.includes("attach"); turn += 1) await flushPromiseQueue();
    expect(debuggerCalls).toContain("attach");

    await revisions.markNavigation(7);
    attachGate.resolve();
    await first;

    debuggerAttachGate = null;
    debuggerAttachError = null;
    debuggerCommandOverride = (method) =>
      method === "Accessibility.getFullAXTree" ? { nodes: [] } : undefined;
    const second = await runtime.snapshot(TASK_A, 7, { mode: "accessibility" });
    expect(debuggerCalls.filter((call) => call === "attach")).toHaveLength(2);
    expect(second).not.toHaveProperty("debugger_unavailable_reason");
  });

  test("refuses debugger-only actions before touching the page", async () => {
    const { runtime, revisions } = refusedRuntime();
    pageAgentReply = () => ({ id: 3 });
    const revision = await revisions.ensure(7);
    await expect(
      runtime.act(TASK_A, 7, revision, [{ kind: "upload_file", selector: "#file", paths: ["/tmp/a.txt"] }]),
    ).rejects.toMatchObject({ code: "debugger_unavailable", outcome: "not_started", reason: REFUSAL });
    expect(pageAgentRequests.map((request) => request.op)).toEqual(["select"]);
  });

  test("keeps the page agent's error codes", async () => {
    const { runtime, revisions } = refusedRuntime();
    pageAgentReply = (request) =>
      request.op === "select"
        ? { agenttab_error: { code: "ambiguous_selector", message: "Selector matched 2 elements: input" } }
        : {};
    const revision = await revisions.ensure(7);
    await expect(
      runtime.act(TASK_A, 7, revision, [{ kind: "fill", selector: "input", text: "hello" }]),
    ).rejects.toMatchObject({ code: "ambiguous_selector" });
  });

  test("refuses sensitive fields on the scripting route", async () => {
    const { runtime, revisions } = refusedRuntime();
    pageAgentReply = (request) => (request.op === "describe" ? { agenttab_sensitive_field: true } : { id: 4 });
    const revision = await revisions.ensure(7);
    await expect(
      runtime.act(TASK_A, 7, revision, [{ kind: "fill", selector: "#card", text: "4242" }]),
    ).rejects.toMatchObject({ code: "sensitive_field_requires_handoff" });
    expect(pageAgentRequests.some((request) => request.op === "act")).toBe(false);
  });

  test("allow_sensitive flows to the page agent on the scripting route", async () => {
    const { runtime, revisions } = refusedRuntime();
    pageAgentReply = (request) => {
      if (request.op === "describe") {
        return request.allow_sensitive === true
          ? { tag: "INPUT", type: "password" }
          : { agenttab_sensitive_field: true };
      }
      if (request.op === "act") return { applied: request.allow_sensitive === true };
      return { id: 3 };
    };
    const revision = await revisions.ensure(7);

    await expect(
      runtime.act(TASK_A, 7, revision, [{ kind: "fill", selector: "input", text: "secret" }]),
    ).rejects.toMatchObject({ code: "sensitive_field_requires_handoff" });
    expect(pageAgentRequests.some((request) => request.op === "act")).toBe(false);

    const acted = await runtime.act(TASK_A, 7, revision, [
      { kind: "fill", selector: "input", text: "secret", allow_sensitive: true },
    ]);
    expect(acted.result?.actions).toMatchObject([{ kind: "fill", completed: true }]);
    expect(pageAgentRequests).toEqual(expect.arrayContaining([
      expect.objectContaining({ op: "describe", allow_sensitive: true }),
      expect.objectContaining({ op: "act", kind: "fill", allow_sensitive: true }),
    ]));
  });

  test("the page agent fills a sensitive field only when allow_sensitive is set", async () => {
    const doc = {
      location: { origin: "https://signup.example.com" },
      querySelectorAll: () => [input],
      documentElement: { children: [] },
      activeElement: null,
      getElementById: () => null,
    };
    class PasswordInput extends EventTarget {
      readonly localName = "input";
      readonly ownerDocument = doc;
      readonly isConnected = true;
      readonly type = "password";
      readonly tagName = "INPUT";
      readonly id = "";
      readonly innerText = "";
      readonly textContent = "";
      readonly labels: never[] = [];
      readonly form = null;
      readonly events: string[] = [];
      stored = "";
      get value(): string { return this.stored; }
      set value(value: string) { this.stored = value; }
      getAttribute(name: string): string | null { return name === "type" ? "password" : null; }
      hasAttribute(): boolean { return false; }
      checkVisibility(): boolean { return true; }
      focus(): void { /* no-op */ }
      override dispatchEvent(event: Event): boolean {
        this.events.push(event.type);
        return super.dispatchEvent(event);
      }
    }
    const input = new PasswordInput();
    class FakeInputEvent extends Event {
      constructor(type: string, init?: EventInit) { super(type, init); }
    }
    const globals = new Map(
      ["document", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "InputEvent", PAGE_AGENT_GLOBAL]
        .map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const),
    );
    Reflect.set(globalThis, "document", doc);
    Reflect.set(globalThis, "HTMLInputElement", PasswordInput);
    Reflect.set(globalThis, "HTMLTextAreaElement", class {});
    Reflect.set(globalThis, "HTMLElement", PasswordInput);
    Reflect.set(globalThis, "InputEvent", FakeInputEvent);
    Reflect.deleteProperty(globalThis, PAGE_AGENT_GLOBAL);
    try {
      installPageAgent();
      const selected = await runPageAgentRequest({ op: "select", selector: "input" }, PAGE_AGENT_VERSION, PAGE_AGENT_GLOBAL) as { id: number };
      expect(typeof selected.id).toBe("number");

      const refused = await runPageAgentRequest({
        op: "act", id: selected.id, kind: "fill", text: "secret",
      }, PAGE_AGENT_VERSION, PAGE_AGENT_GLOBAL);
      expect(refused).toEqual({ agenttab_sensitive_field: true });
      expect(input.value).toBe("");

      const filled = await runPageAgentRequest({
        op: "act", id: selected.id, kind: "fill", text: "secret", allow_sensitive: true,
      }, PAGE_AGENT_VERSION, PAGE_AGENT_GLOBAL);
      expect(filled).toBeUndefined();
      expect(input.value).toBe("secret");
      expect(input.events).toEqual(["input", "change"]);

      const describedRefused = await runPageAgentRequest({
        op: "describe", id: selected.id, requested_value: "secret",
      }, PAGE_AGENT_VERSION, PAGE_AGENT_GLOBAL);
      expect(describedRefused).toEqual({ agenttab_sensitive_field: true });
      const described = await runPageAgentRequest({
        op: "describe", id: selected.id, requested_value: "secret", allow_sensitive: true,
      }, PAGE_AGENT_VERSION, PAGE_AGENT_GLOBAL);
      expect(described).toMatchObject({ tag: "INPUT", type: "password" });
    } finally {
      for (const [key, descriptor] of globals) {
        if (descriptor === undefined) Reflect.deleteProperty(globalThis, key);
        else Object.defineProperty(globalThis, key, descriptor);
      }
    }
  });

  test("evaluates selector waits through the page agent", async () => {
    const { runtime } = refusedRuntime();
    pageAgentReply = () => ({ count: 1, state: { connected: true, visible: true, enabled: true, value: "" } });
    const result = await runtime.wait(7, {
      condition: { kind: "selector", value: "#ready", state: "visible" },
      timeout_ms: 1_000,
    });
    expect(result).toMatchObject({ condition: "selector", matched: true });
    expect(pageAgentRequests).toEqual([{ op: "inspect_selector", selector: "#ready" }]);
  });

  test("refuses non-web window requests a page forges into the main-world trap", async () => {
    const { runtime, revisions } = refusedRuntime();
    pageAgentReply = (request) =>
      request.op === "describe" ? { tag: "BUTTON", type: "button", text: "Open" } : { id: 3 };
    mainWorldResult = [{ url: "chrome://settings/" }, { url: "file:///etc/hosts" }];
    const tabsBefore = tabStore.size;
    const revision = await revisions.ensure(7);
    const acted = await runtime.act(TASK_A, 7, revision, [{ kind: "click", selector: "#open" }]);
    expect(acted.result?.actions).toEqual([{
      kind: "click",
      completed: true,
      page_route: "scripting",
      opened_tabs: [
        { url: "chrome://settings/", outcome: "refused", reason: "unsupported_scheme" },
        { url: "file:///etc/hosts", outcome: "refused", reason: "unsupported_scheme" },
      ],
    }]);
    expect(tabStore.size).toBe(tabsBefore);
  });

  test("reports a refusal after a gesture's first input event as unknown", async () => {
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    debuggerCommandOverride = (method, params) => {
      if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
        debuggerAttachError = REFUSAL;
        throw new Error("Debugger is not attached to the tab with id: 7.");
      }
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 22 };
      if (method === "Runtime.callFunctionOn" && String(params.functionDeclaration).includes("isConnected")) {
        return { result: { value: true } };
      }
      return undefined;
    };
    const revision = await revisions.ensure(7);
    await expect(
      runtime.act(TASK_A, 7, revision, [{ kind: "double_click", ref: mintedRef(TASK_A, 7, revision) }]),
    ).rejects.toMatchObject({ code: "debugger_unavailable", outcome: "unknown" });
  });
});

describe("gestures interrupted after the first input event", () => {
  test.each(["double_click", "context_click", "drag"])(
    "reports %s as unknown when authorization is revoked mid-gesture",
    async (kind) => {
      let revoked = false;
      const revisions = new RevisionTracker();
      const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => {
        if (revoked) throw Object.assign(new Error("ownership changed"), { code: "ownership_revoked" });
      });
      let pressed = 0;
      debuggerCommandOverride = (method, params) => {
        if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
          pressed += 1;
          revoked = true;
          return {};
        }
        if (method === "DOM.getNodeForLocation") return { backendNodeId: 22 };
        if (method === "Runtime.callFunctionOn" && String(params.functionDeclaration).includes("isConnected")) {
          return { result: { value: true } };
        }
        return undefined;
      };
      const revision = await revisions.ensure(7);
      const ref = mintedRef(TASK_A, 7, revision);
      await expect(
        runtime.act(TASK_A, 7, revision, [{ kind, ref, ...(kind === "drag" ? { target_ref: ref } : {}) }]),
      ).rejects.toMatchObject({ code: "ownership_revoked", outcome: "unknown" });
      expect(pressed).toBe(1);
    },
  );
});

describe("mouse gestures on targets outside the viewport", () => {
  // The default box model centers the target at viewport (20, 30).
  const SCROLL = { pageX: 5, pageY: 400 };

  function offscreenRuntime(scrolls: boolean) {
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const calls: string[] = [];
    const mousePoints: Array<[unknown, unknown]> = [];
    let revealed = false;
    debuggerCommandOverride = (method, params) => {
      if (method === "DOM.scrollIntoViewIfNeeded") {
        calls.push(method);
        revealed = scrolls;
        return {};
      }
      if (method === "Page.getLayoutMetrics") {
        return { cssLayoutViewport: revealed ? SCROLL : { pageX: 0, pageY: 0 } };
      }
      if (method === "DOM.getBoxModel" && params.backendNodeId === 23) {
        // A drop target 900px below the source, beyond any one viewport.
        return { model: { content: [10, 890, 30, 890, 30, 910, 10, 910] } };
      }
      if (method === "Input.dispatchMouseEvent") {
        calls.push(`${method}:${String(params.type)}`);
        mousePoints.push([params.x, params.y]);
        return {};
      }
      if (method === "DOM.getNodeForLocation") {
        // Chrome hit-tests in document coordinates: viewport point plus scroll.
        if (revealed && params.x === 20 + SCROLL.pageX && params.y === 30 + SCROLL.pageY) return { backendNodeId: 22 };
        throw new Error(JSON.stringify({ code: -32000, message: "No node found at given location" }));
      }
      if (method === "Runtime.callFunctionOn" && String(params.functionDeclaration).includes("isConnected")) {
        return { result: { value: true } };
      }
      return undefined;
    };
    return { runtime, revisions, calls, mousePoints };
  }

  test.each(["hover", "double_click", "context_click", "drag"])("scrolls the %s target into view first", async (kind) => {
    const { runtime, revisions, calls, mousePoints } = offscreenRuntime(true);
    const revision = await revisions.ensure(7);
    const ref = mintedRef(TASK_A, 7, revision);
    const acted = await runtime.act(TASK_A, 7, revision, [{ kind, ref, ...(kind === "drag" ? { target_ref: ref } : {}) }]);
    expect(acted.result?.actions).toEqual([expect.objectContaining({ kind, completed: true })]);
    expect(calls[0]).toBe("DOM.scrollIntoViewIfNeeded");
    expect(mousePoints.length).toBeGreaterThan(0);
    // Mouse input stays in viewport coordinates.
    expect(mousePoints.every(([x, y]) => x === 20 && y === 30)).toBe(true);
  });

  test("reports a target that stays outside the viewport without dispatching input", async () => {
    const { runtime, revisions, calls } = offscreenRuntime(false);
    const revision = await revisions.ensure(7);
    await expect(
      runtime.act(TASK_A, 7, revision, [{ kind: "hover", ref: mintedRef(TASK_A, 7, revision) }]),
    ).rejects.toMatchObject({ code: "action_failed", message: expect.stringContaining("outside the visible viewport") });
    expect(calls).toEqual(["DOM.scrollIntoViewIfNeeded"]);
  });

  test("refuses a drag whose drop target cannot share the viewport with its source", async () => {
    const { runtime, revisions, calls } = offscreenRuntime(true);
    const revision = await revisions.ensure(7);
    await expect(
      runtime.act(TASK_A, 7, revision, [{
        kind: "drag",
        ref: mintedRef(TASK_A, 7, revision),
        target_ref: mintedRef(TASK_A, 7, revision, 23),
      }]),
    ).rejects.toMatchObject({ code: "action_failed", message: expect.stringContaining("do not fit in the viewport together") });
    expect(calls.some((call) => call.startsWith("Input.dispatchMouseEvent"))).toBe(false);
  });
});

describe("normalized selector-point clicks", () => {
  function pointRuntime(content = [10, 20, 30, 20, 30, 40, 10, 40], onRelease?: () => void) {
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const dispatched: Array<number | string | undefined> = [];
    let syntheticClicks = 0;
    let obscured = false;
    debuggerCommandOverride = (method, params) => {
      if (method === "DOM.querySelectorAll") return { nodeIds: [22] };
      if (method === "DOM.getBoxModel") return { model: { content } };
      if (method === "Page.getLayoutMetrics") return { cssLayoutViewport: { clientWidth: 200, clientHeight: 150, pageX: 10, pageY: 40 } };
      if (method === "DOM.describeNode") return { node: { backendNodeId: 22 } };
      if (method === "Input.dispatchMouseEvent") {
        dispatched.push(String(params.type), params.x as number, params.y as number);
        if (params.type === "mouseReleased") onRelease?.();
        return {};
      }
      if (method === "Runtime.callFunctionOn" && String(params.functionDeclaration).includes(".click()")) syntheticClicks += 1;
      if (method === "DOM.getNodeForLocation") return { backendNodeId: obscured ? 23 : 22 };
      if (method === "Runtime.callFunctionOn" && String(params.functionDeclaration).includes("isConnected")) return { result: { value: true } };
      return undefined;
    };
    return { runtime, revisions, dispatched, syntheticClicks: () => syntheticClicks, obscure: () => { obscured = true; } };
  }

  test("maps CSS content fractions to trusted input without a synthetic DOM click", async () => {
    const { runtime, revisions, dispatched } = pointRuntime();
    const revision = await revisions.ensure(7);
    await runtime.act(TASK_A, 7, revision, [{ kind: "click", selector: "canvas", x: 0.25, y: 0.75 }]);
    expect(dispatched).toEqual(["mouseMoved", 15, 35, "mousePressed", 15, 35, "mouseReleased", 15, 35]);
  });

  test("maps fractions along a reflected content box's own edges", async () => {
    const { runtime, revisions, dispatched } = pointRuntime([30, 20, 10, 20, 10, 40, 30, 40]);
    const revision = await revisions.ensure(7);
    await runtime.act(TASK_A, 7, revision, [{ kind: "click", selector: "canvas", x: 0.25, y: 0.75 }]);
    expect(dispatched).toEqual(["mouseMoved", 25, 35, "mousePressed", 25, 35, "mouseReleased", 25, 35]);
  });

  test("restores the human's tab when a relative click opens a foreground popup", async () => {
    const popupUrl = "https://example.test/popup";
    tabStore.set(90, { id: 90, windowId: 1, groupId: -1, active: true });
    tabStore.set(7, { id: 7, windowId: 1, groupId: -1, active: false });
    const { runtime, revisions } = pointRuntime(undefined, () => {
      for (const tab of tabStore.values()) {
        if (tab.windowId === 1) tab.active = false;
      }
      tabStore.set(91, { id: 91, windowId: 1, groupId: -1, active: true, openerTabId: 7, url: popupUrl });
      emitDebuggerEvent(7, "Page.windowOpen", { url: popupUrl, userGesture: true });
    });
    const revision = await revisions.ensure(7);
    await runtime.act(TASK_A, 7, revision, [{ kind: "click", selector: "canvas", x: 0.25, y: 0.75 }]);
    expect(tabStore.get(90)?.active).toBe(true);
    expect(tabStore.get(91)?.active).toBe(false);
    expect(focusedWindowUpdates).toEqual([1]);
  });

  test("refuses an obscured point before dispatching mouse input", async () => {
    const { runtime, revisions, dispatched, obscure } = pointRuntime();
    const revision = await revisions.ensure(7);
    obscure();
    await expect(runtime.act(TASK_A, 7, revision, [{ kind: "click", selector: "canvas", x: 0.25, y: 0.75 }]))
      .rejects.toMatchObject({ code: "action_failed", message: expect.stringContaining("obscures") });
    expect(dispatched).toEqual([]);
  });

  test("refuses a child-frame point rather than mis-mapping its coordinates", async () => {
    const { runtime, revisions, dispatched } = pointRuntime();
    const revision = await revisions.ensure(7);
    await expect(runtime.act(TASK_A, 7, revision, [{ kind: "click", selector: "canvas", frame_id: "frame-1", x: 0.5, y: 0.5 }]))
      .rejects.toMatchObject({ code: "invalid_request", message: expect.stringContaining("top frame") });
    expect(dispatched).toEqual([]);
  });
});

describe("context clicks", () => {
  test("suppress the browser's native menu once, without relying on the extension to clean up", async () => {
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const calls: string[] = [];
    let suppress = "";
    debuggerCommandOverride = (method, params) => {
      if (method === "Runtime.callFunctionOn" && String(params.functionDeclaration).includes("contextmenu")) {
        calls.push("suppress");
        suppress = String(params.functionDeclaration);
        return { result: { type: "function", objectId: "restore-1" } };
      }
      if (method === "Runtime.callFunctionOn" && params.objectId === "restore-1") {
        calls.push("restore");
        return { result: { type: "undefined" } };
      }
      if (method === "Input.dispatchMouseEvent") {
        calls.push(String(params.type));
        return {};
      }
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 22 };
      if (method === "Runtime.callFunctionOn" && String(params.functionDeclaration).includes("isConnected")) {
        return { result: { value: true } };
      }
      return undefined;
    };
    const revision = await revisions.ensure(7);
    await runtime.act(TASK_A, 7, revision, [{ kind: "context_click", ref: mintedRef(TASK_A, 7, revision) }]);
    expect(calls).toEqual(["mouseMoved", "suppress", "mousePressed", "mouseReleased", "restore"]);

    // Run the installed listener against a stand-in window whose timer is driven by hand.
    const install = () => {
      const view = Object.assign(new EventTarget(), {
        expire: () => undefined as void,
        setTimeout(callback: () => void) { view.expire = callback; return 1; },
        clearTimeout() {},
      });
      const restore = new Function(`return (${suppress})`)().call({ ownerDocument: { defaultView: view } }) as () => void;
      const rightClick = () => {
        const event = new Event("contextmenu", { cancelable: true });
        view.dispatchEvent(event);
        return event.defaultPrevented;
      };
      return { view, restore, rightClick };
    };

    // A page handler that stops propagation cannot keep the native menu open, and the
    // listener fires only for the gesture's own right click.
    const stopping = install();
    let pageHandlerRan = false;
    stopping.view.addEventListener("contextmenu", (event) => { pageHandlerRan = true; event.stopImmediatePropagation(); });
    expect(stopping.rightClick()).toBe(true);
    expect(pageHandlerRan).toBe(true);
    expect(stopping.rightClick()).toBe(false);

    // Unconsumed listeners go away through the extension's cleanup or, failing that, their own timer.
    const restored = install();
    restored.restore();
    expect(restored.rightClick()).toBe(false);
    const expired = install();
    expired.view.expire();
    expect(expired.rightClick()).toBe(false);
  });
});

describe("email code fill runtime", () => {
  const CODE = "7K3Q9Z";
  const ATLASSIAN_URL = `${ATLASSIAN.origin}${ATLASSIAN.path}`;

  function request(tabId: number, pageRevision: number, refs: string[]): EmailCodeFillRequest {
    return {
      tab_id: tabId,
      expected_page_revision: pageRevision,
      expected_origin: ATLASSIAN.origin,
      expected_path: ATLASSIAN.path,
      recipient: ATLASSIAN.recipient,
      purpose: "signup",
      fields: refs.map((ref, index) => ({ kind: "otp", ref, value: CODE.charAt(index) })),
    };
  }

  /** Runs the debugger declaration against the fake inputs the way Chrome would. */
  function emulateDebuggerPage(inputs: FakeInput[], firstBackendNodeId: number): void {
    debuggerCommandOverride = (method, params) => {
      if (method !== "Runtime.callFunctionOn" || !String(params.functionDeclaration).includes("agenttab_email_code")) {
        return undefined;
      }
      const elementFor = (objectId: unknown): FakeInput => {
        const element = inputs[Number(String(objectId).replace("node-", "")) - firstBackendNodeId];
        if (element === undefined) throw new Error("unknown remote object");
        return element;
      };
      const declaration: unknown = Function(`return (${String(params.functionDeclaration)})`)();
      if (typeof declaration !== "function") throw new Error("email code declaration is not a function");
      const args = (Array.isArray(params.arguments) ? params.arguments : []).map((argument: unknown) => {
        if (!isRecord(argument)) return undefined;
        return "objectId" in argument ? elementFor(argument.objectId) : argument.value;
      });
      return { result: { value: Reflect.apply(declaration, elementFor(params.objectId), args) } };
    };
  }

  test("fills Atlassian's split code boxes through the debugger without submitting", async () => {
    tabStore.set(70, { id: 70, windowId: 1, groupId: -1, active: true, url: ATLASSIAN_URL });
    const { inputs } = atlassianSplitPage();
    emulateDebuggerPage(inputs, 31);
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const revision = await revisions.ensure(70);
    const refs = inputs.map((_input, index) => mintedRef(TASK_A, 70, revision, 31 + index));

    const result = await runtime.fillEmailCode(TASK_A, 70, request(70, revision, refs));

    expect(result).toEqual({ tab_id: 70, page_revision: revision, filled_fields: 6 });
    expect(inputs.map((input) => input.stored).join("")).toBe(CODE);
    const calls = debuggerCommands.filter((command) =>
      command.method === "Runtime.callFunctionOn" &&
      String(command.params.functionDeclaration).includes("agenttab_email_code"));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toMatchObject({ objectId: "node-31", returnByValue: true, userGesture: false });
    expect(debuggerCommands.filter((command) => command.method === "DOM.resolveNode" &&
      command.params.objectGroup === "agenttab-email-code")).toHaveLength(6);
    expect(debuggerCommands).toContainEqual({
      method: "Runtime.releaseObjectGroup",
      params: { objectGroup: "agenttab-email-code" },
    });
  });

  test("refuses a redirected tab and a stale ref before touching the page", async () => {
    const { inputs } = atlassianSplitPage();
    emulateDebuggerPage(inputs, 31);
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);

    tabStore.set(71, { id: 71, windowId: 1, groupId: -1, active: true, url: `${ATLASSIAN.origin}/login` });
    const redirectedRevision = await revisions.ensure(71);
    const redirectedRefs = inputs.map((_input, index) => mintedRef(TASK_A, 71, redirectedRevision, 31 + index));
    await expect(runtime.fillEmailCode(TASK_A, 71, request(71, redirectedRevision, redirectedRefs)))
      .rejects.toMatchObject({ code: "email_code_page_mismatch", outcome: "not_started" });

    tabStore.set(72, { id: 72, windowId: 1, groupId: -1, active: true, url: ATLASSIAN_URL });
    const revision = await revisions.ensure(72);
    const staleRefs = inputs.map((_input, index) => mintedRef(TASK_A, 72, revision + 1, 31 + index));
    await expect(runtime.fillEmailCode(TASK_A, 72, request(72, revision, staleRefs)))
      .rejects.toMatchObject({ code: "stale_ref", outcome: "not_started", message: "A code field ref no longer resolves" });

    expect(debuggerCommands.some((command) =>
      String(command.params.functionDeclaration ?? "").includes("agenttab_email_code"))).toBe(false);
    untouchedInputs(inputs);
  });

  test("replaces a page exception that echoes the code with fixed text", async () => {
    tabStore.set(73, { id: 73, windowId: 1, groupId: -1, active: true, url: ATLASSIAN_URL });
    debuggerCommandOverride = (method, params) =>
      method === "Runtime.callFunctionOn" && String(params.functionDeclaration).includes("agenttab_email_code")
        ? { exceptionDetails: { text: `Uncaught Error: rejected ${CODE}`, exception: { description: CODE } } }
        : undefined;
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const revision = await revisions.ensure(73);
    const refs = [...CODE].map((_character, index) => mintedRef(TASK_A, 73, revision, 31 + index));

    const failure: unknown = await runtime.fillEmailCode(TASK_A, 73, request(73, revision, refs)).catch((error) => error);

    expect(failure).toMatchObject({ code: "email_code_fill_failed", outcome: "unknown" });
    expect(failure instanceof Error ? failure.message : "").not.toContain(CODE);
    expect(JSON.stringify(failure)).not.toContain(CODE);
  });

  test("fills through the page agent when Chrome refuses the debugger", async () => {
    debuggerAttachError = "Cannot access a chrome-extension:// URL of different extension";
    tabStore.set(74, { id: 74, windowId: 1, groupId: -1, active: true, url: ATLASSIAN_URL });
    const { inputs } = atlassianSplitPage();
    pageAgentReply = (agentRequest) => {
      if (agentRequest.op !== "email_code_fill") return {};
      return fillEmailCodeInPage(
        agentRequest.ids.map((id) => inputs[id - 1]),
        agentRequest.values,
        agentRequest.expectation,
        sensitiveFieldState,
      );
    };
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const revision = await revisions.ensure(74);
    const refs = inputs.map((_input, index) => targetRefs.mint({
      backendNodeId: index + 1,
      documentId: PAGE_AGENT_DOCUMENT,
      frameId: "scripting:top",
      pageRevision: revision,
      taskId: TASK_A,
      tabId: 74,
      route: "scripting",
    }));

    const result = await runtime.fillEmailCode(TASK_A, 74, request(74, revision, refs));

    expect(result).toEqual({ tab_id: 74, page_revision: revision, filled_fields: 6 });
    expect(inputs.map((input) => input.stored).join("")).toBe(CODE);
    expect(pageAgentRequests.filter((agentRequest) => agentRequest.op === "email_code_fill")).toEqual([{
      op: "email_code_fill",
      ids: [1, 2, 3, 4, 5, 6],
      values: [...CODE],
      expectation: { ...ATLASSIAN },
    }]);
    expect(debuggerCalls).not.toContain("Runtime.callFunctionOn");
  });

  /** A verification page that names its recipient only by a compatible mask. */
  const MASKED_TEXT = "To complete your account setup, enter the code we've sent to: a***t@e***m";

  test("fills a compatible masked recipient directly through the debugger", async () => {
    tabStore.set(75, { id: 75, windowId: 1, groupId: -1, active: true, url: ATLASSIAN_URL });
    const { inputs } = atlassianSplitPage({ title: "We've emailed you a code", text: MASKED_TEXT });
    emulateDebuggerPage(inputs, 31);
    const events: string[] = [];
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(
      revisions,
      async () => undefined,
      (event: string) => {
        events.push(event);
      },
      async () => undefined,
    );
    const revision = await revisions.ensure(75);
    const refs = inputs.map((_input, index) => mintedRef(TASK_A, 75, revision, 31 + index));

    const result = await runtime.fillEmailCode(TASK_A, 75, request(75, revision, refs));

    expect(result).toEqual({ tab_id: 75, page_revision: revision, filled_fields: 6 });
    expect(inputs.map((input) => input.stored).join("")).toBe(CODE);
    const calls = debuggerCommands.filter((command) =>
      command.method === "Runtime.callFunctionOn" &&
      String(command.params.functionDeclaration).includes("agenttab_email_code"));
    expect(calls).toHaveLength(1);
    // The page receives only the exact scope: no approval, mask, or stage rides along.
    expect(Array.isArray(calls[0]?.params.arguments) ? calls[0]?.params.arguments[0] : undefined)
      .toEqual({ value: { ...ATLASSIAN } });
    expect((await readState()).stagedCommits).toEqual({});
    expect(JSON.stringify(await readState())).not.toContain(CODE);
    expect(events).toEqual([]);
  });

  test("fills a compatible masked recipient directly through the page agent", async () => {
    debuggerAttachError = "Cannot access a chrome-extension:// URL of different extension";
    tabStore.set(76, { id: 76, windowId: 1, groupId: -1, active: true, url: ATLASSIAN_URL });
    const { inputs } = atlassianSplitPage({ title: "We've emailed you a code", text: MASKED_TEXT });
    pageAgentReply = (agentRequest) => {
      if (agentRequest.op !== "email_code_fill") return {};
      return fillEmailCodeInPage(
        agentRequest.ids.map((id) => inputs[id - 1]),
        agentRequest.values,
        agentRequest.expectation,
        sensitiveFieldState,
      );
    };
    const revisions = new RevisionTracker();
    const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
    const revision = await revisions.ensure(76);
    const refs = inputs.map((_input, index) => targetRefs.mint({
      backendNodeId: index + 1,
      documentId: PAGE_AGENT_DOCUMENT,
      frameId: "scripting:top",
      pageRevision: revision,
      taskId: TASK_A,
      tabId: 76,
      route: "scripting",
    }));

    const result = await runtime.fillEmailCode(TASK_A, 76, request(76, revision, refs));

    expect(result).toEqual({ tab_id: 76, page_revision: revision, filled_fields: 6 });
    expect(inputs.map((input) => input.stored).join("")).toBe(CODE);
    expect(pageAgentRequests.filter((agentRequest) => agentRequest.op.startsWith("email_code"))).toEqual([{
      op: "email_code_fill",
      ids: [1, 2, 3, 4, 5, 6],
      values: [...CODE],
      expectation: { ...ATLASSIAN },
    }]);
    expect(debuggerCalls).not.toContain("Runtime.callFunctionOn");
  });

  test("refuses an incompatible or changed mask and keeps every page guard without writing", async () => {
    const cases: Array<[string, (page: { doc: FakeDocument; inputs: FakeInput[] }) => void, string]> = [
      ["incompatible", (page) => { page.doc.body.innerText = "We've emailed you a verification code to b***t@e***m"; }, "email_code_recipient_unverified"],
      ["changed", (page) => { page.doc.body.innerText = "Enter the code we've emailed to: ag***@example.com or a***t@e***m"; }, "email_code_recipient_unverified"],
      ["contradicted", (page) => { page.doc.body.innerText = `${MASKED_TEXT} (ant@exam.com)`; }, "email_code_recipient_unverified"],
      ["absent", (page) => { page.doc.body.innerText = "Enter the verification code we emailed you."; }, "email_code_recipient_unverified"],
      ["password", (page) => { page.doc.input({ type: "password", name: "password" }); }, "email_code_target_invalid"],
      ["mfa", (page) => { page.doc.body.innerText = `${MASKED_TEXT}. Or use your authenticator app.`; }, "email_code_context_forbidden"],
      ["human", (page) => { page.doc.body.innerText = `${MASKED_TEXT}. Please verify you are human.`; }, "email_code_context_forbidden"],
    ];
    let tabId = 80;
    for (const [_label, mutate, code] of cases) {
      tabId += 1;
      tabStore.set(tabId, { id: tabId, windowId: 1, groupId: -1, active: true, url: ATLASSIAN_URL });
      const page = atlassianSplitPage({ title: "Check your email", text: MASKED_TEXT });
      mutate(page);
      emulateDebuggerPage(page.inputs, 31);
      const revisions = new RevisionTracker();
      const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
      const revision = await revisions.ensure(tabId);
      const refs = page.inputs.map((_input, index) => mintedRef(TASK_A, tabId, revision, 31 + index));
      const failure: unknown = await runtime.fillEmailCode(TASK_A, tabId, request(tabId, revision, refs))
        .catch((error) => error);
      expect(failure).toMatchObject({ code, outcome: "not_started" });
      expect(JSON.stringify(failure)).not.toContain(CODE);
      untouchedInputs(page.inputs);
    }
  });

  function untouchedInputs(inputs: FakeInput[]): void {
    for (const input of inputs) {
      expect(input.stored).toBe("");
      expect(input.events).toEqual([]);
    }
  }
});

describe("session credential capture runtime", () => {
  const PAGE_ORIGIN = "https://console.example";
  const API_ORIGIN = "https://api.console.example";
  const TOKEN = "Bearer $$SESSIONTOKEN_0123456789abcdef$$";

  /** Resolves queued microtasks so timer advances reach the pending awaits. */
  async function flush(): Promise<void> {
    for (let turn = 0; turn < 40; turn += 1) await Promise.resolve();
  }

  async function advance(milliseconds: number): Promise<void> {
    vi.advanceTimersByTime(milliseconds);
    await flush();
  }

  function request(tabId: number, pageRevision: number, origins = [API_ORIGIN, PAGE_ORIGIN]) {
    return {
      tab_id: tabId,
      expected_page_revision: pageRevision,
      allowed_origins: origins,
      timeout_ms: 5_000,
    };
  }

  /** Emits the app's own request while the reload command runs, as a live tab would. */
  function emitOnReload(tabId: number, requestUrl: string, headers: Record<string, string>): string[] {
    const reloads: string[] = [];
    debuggerCommandOverride = (method) => {
      if (method === "Page.reload") {
        reloads.push(method);
        emitDebuggerEvent(tabId, "Network.requestWillBeSent", {
          requestId: `req-session-${tabId}`,
          request: { url: requestUrl, method: "GET", headers },
        });
      }
      return undefined;
    };
    return reloads;
  }

  test("captures the API origin's header after reloading a quiet page once", async () => {
    vi.useFakeTimers();
    try {
      tabStore.set(77, { id: 77, windowId: 1, groupId: -1, active: true, url: `${PAGE_ORIGIN}/session` });
      const reloads = emitOnReload(77, `${API_ORIGIN}/api/session`, {
        Authorization: TOKEN,
        Accept: "application/json",
      });
      const revisions = new RevisionTracker();
      const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
      const revision = await revisions.ensure(77);

      const pending = runtime.readSessionSecret(TASK_A, 77, request(77, revision));
      await advance(0);
      await advance(1_100);

      expect(await pending).toEqual({
        value: TOKEN,
        header: "authorization",
        origin: API_ORIGIN,
        page_revision: revision,
      });
      expect(reloads).toEqual(["Page.reload"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("times out when the tab sends only unlisted or unauthenticated requests", async () => {
    vi.useFakeTimers();
    try {
      tabStore.set(78, { id: 78, windowId: 1, groupId: -1, active: true, url: `${PAGE_ORIGIN}/session` });
      const unauthenticated = emitOnReload(78, `${API_ORIGIN}/api/session`, { Accept: "application/json" });
      const revisions = new RevisionTracker();
      const runtime = new StandardBrowserRuntime(revisions, async () => undefined, () => undefined, async () => undefined);
      const revision = await revisions.ensure(78);

      const failure: unknown = runtime.readSessionSecret(TASK_A, 78, request(78, revision))
        .catch((error: unknown) => error);
      await advance(0);
      await advance(1_100);
      await advance(5_000);
      expect(await failure).toMatchObject({ code: "session_capture_not_observed" });
      expect(unauthenticated).toEqual(["Page.reload"]);

      const unlisted = emitOnReload(78, "https://elsewhere.example/api/session", { Authorization: TOKEN });
      const second: unknown = runtime.readSessionSecret(
        TASK_A, 78, request(78, await revisions.current(78), [API_ORIGIN]),
      ).catch((error: unknown) => error);
      await advance(0);
      await advance(1_100);
      await advance(5_000);
      expect(await second).toMatchObject({ code: "session_capture_not_observed" });
      expect(unlisted).toEqual(["Page.reload"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
