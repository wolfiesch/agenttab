import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentTabTransportError,
  FrameDecoder,
  encodeFrame,
  type AgentTabClient,
} from "../../sdk-typescript/src/index";
import { Value } from "typebox/value";
import { makeExtension, type AgentApi } from "../src/index";
import { piSchema } from "../src/pi-schema";

const originalDeveloper = process.env.AGENTTAB_DEVELOPER;
afterEach(() => {
  if (originalDeveloper === undefined) delete process.env.AGENTTAB_DEVELOPER;
  else process.env.AGENTTAB_DEVELOPER = originalDeveloper;
});

/** What a tool schema accepts: field names, string values, per-field upper bounds, and unique-item fields. */
interface Vocabulary {
  names: Set<string>;
  values: Set<string>;
  limits: Map<string, number>;
  unique: Set<string>;
}

function emptyVocabulary(): Vocabulary {
  return { names: new Set(), values: new Set(), limits: new Map(), unique: new Set() };
}

function limit(vocabulary: Vocabulary, field: string, bound: number) {
  vocabulary.limits.set(field, Math.max(vocabulary.limits.get(field) ?? bound, bound));
}

function absorb(target: Vocabulary, source: Vocabulary) {
  for (const name of source.names) target.names.add(name);
  for (const value of source.values) target.values.add(value);
  for (const [field, bound] of source.limits) limit(target, field, bound);
  for (const field of source.unique) target.unique.add(field);
}

/** The same vocabulary read from a JSON Schema tree, as the Pi adapter registers it. */
function jsonSchemaVocabulary(node: unknown, vocabulary = emptyVocabulary()): Vocabulary {
  if (Array.isArray(node)) {
    for (const item of node) jsonSchemaVocabulary(item, vocabulary);
  } else if (node !== null && typeof node === "object") {
    const record = node as Record<string, unknown>;
    if (record.properties !== null && typeof record.properties === "object") {
      for (const [field, value] of Object.entries(record.properties as Record<string, Record<string, unknown>>)) {
        vocabulary.names.add(field);
        const bound = value.maximum ?? value.maxLength ?? value.maxItems;
        if (typeof bound === "number") limit(vocabulary, field, bound);
        if (value.uniqueItems === true) vocabulary.unique.add(field);
      }
    }
    if (typeof record.const === "string") vocabulary.values.add(record.const);
    if (Array.isArray(record.enum)) for (const value of record.enum) if (typeof value === "string") vocabulary.values.add(value);
    for (const child of Object.values(record)) jsonSchemaVocabulary(child, vocabulary);
  }
  return vocabulary;
}

interface StubState {
  vocabulary: Vocabulary;
  max?: number;
  refined?: boolean;
  strict?: boolean;
}

/**
 * Methods OMP's injected `pi.zod` (omptype's Zod-like builder, `ZodLikeSchema`) implements.
 * Real Zod has more (`lt`, `gt`, `length`, ...); calling one of those throws at extension load in
 * OMP, so the stub refuses them too.
 */
const OMP_SCHEMA_METHODS: Record<string, true> = {
  parse: true, safeParse: true, min: true, max: true, int: true, positive: true, nonnegative: true,
  regex: true, url: true, optional: true, nullable: true, default: true, describe: true, refine: true,
  superRefine: true, trim: true, transform: true, catch: true, strict: true, passthrough: true,
  strip: true, partial: true,
};

function stubSchema(kind: string, state: StubState): Record<string, unknown> {
  return new Proxy({ kind, state }, {
    get: (target, property) => {
      if (property in target) return Reflect.get(target, property);
      if (typeof property === "string" && !Object.hasOwn(OMP_SCHEMA_METHODS, property)) {
        throw new TypeError(`OMP's pi.zod has no .${property}(); use a method from OMP_SCHEMA_METHODS`);
      }
      return (...args: unknown[]) => stubSchema(kind, {
        ...state,
        ...(property === "max" ? { max: Number(args[0]) } : {}),
        ...(property === "refine" ? { refined: true } : {}),
        ...(property === "strict" ? { strict: true } : {}),
      });
    },
  });
}

function stubState(schema: unknown): StubState {
  if (schema !== null && typeof schema === "object" && "state" in schema) {
    const { state } = schema;
    if (state !== null && typeof state === "object" && "vocabulary" in state) {
      // Only stubSchema builds objects carrying `state.vocabulary`.
      const stub: StubState = state as StubState;
      return stub;
    }
  }
  throw new Error("Expected a schema built by the Zod stub.");
}

/** A fluent stand-in for the Zod API that records what each built schema accepts. */
const zod: Record<string, unknown> = new Proxy({}, {
  get: (_target, property) => (...args: unknown[]) => {
    const vocabulary = emptyVocabulary();
    const [first, second] = args;
    if (property === "literal" && typeof first === "string") vocabulary.values.add(first);
    if (property === "enum" && Array.isArray(first)) for (const value of first) vocabulary.values.add(String(value));
    if (property === "object" && first !== null && typeof first === "object") {
      for (const [field, child] of Object.entries(first)) {
        const state = stubState(child);
        vocabulary.names.add(field);
        absorb(vocabulary, state.vocabulary);
        if (state.max !== undefined) limit(vocabulary, field, state.max);
        if (state.refined === true) vocabulary.unique.add(field);
      }
    }
    if (property === "union" && Array.isArray(first)) for (const child of first) absorb(vocabulary, stubState(child).vocabulary);
    if (property === "array" || property === "record") {
      for (const child of [first, second]) if (child !== undefined) absorb(vocabulary, stubState(child).vocabulary);
    }
    return stubSchema(String(property), { vocabulary });
  },
});

function register(developer: boolean, runtime: "omp" | "pi" = "omp") {
  if (developer) process.env.AGENTTAB_DEVELOPER = "1";
  else delete process.env.AGENTTAB_DEVELOPER;
  const tools: Array<Record<string, unknown>> = [];
  const calls: unknown[] = [];
  const client = {
    connection: { task_id: "task-test-1234" },
    request: async (method: string, params: unknown) => {
      calls.push({ method, params });
      return {
        ok: true,
        outcome: "committed",
        request_id: "request-test",
        result: { tabs: [] },
      };
    },
    finishTask: async (params: Record<string, unknown>) => {
      calls.push({ method: "agenttab.finish", params });
      return {
        finished: true,
        disposition: params.disposition ?? "auto",
        closed_tab_ids: [31],
        retained_tab_ids: [],
      };
    },
  } as unknown as AgentTabClient;
  const api = {
    ...(runtime === "omp" ? { zod } : {}),
    registerTool: (tool: Record<string, unknown>) => tools.push(tool),
  };
  // The fluent Proxy implements the exact schema calls under test; the production runtime injects concrete Zod.
  const compatibleApi = api as unknown as AgentApi;
  makeExtension(async () => client)(compatibleApi);
  return { tools, calls };
}

async function executeTool(
  tool: Record<string, unknown> | undefined,
  args: Record<string, unknown> = {},
  invocationId = "call-1",
  context?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const execute = tool?.execute;
  if (typeof execute !== "function") throw new Error("Registered tool has no execute function.");
  const value: unknown = await execute(invocationId, args, undefined, undefined, context);
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Registered tool returned a non-object result.");
  }
  return value as Record<string, unknown>;
}

test("Standard OMP mode registers the complete Core RPC tool surface", () => {
  expect(register(false).tools.map((tool) => tool.name)).toEqual([
    "browser_open",
    "browser_snapshot",
    "browser_act",
    "browser_wait",
    "browser_tabs",
    "browser_handoff",
    "browser_credentials",
    "browser_profile",
    "browser_commit",
    "browser_finish",
  ]);
});


test("every OMP tool exposes a provider-compatible root object schema", () => {
  const registered = register(true);
  for (const tool of registered.tools) {
    expect({ tool: tool.name, parameters: tool.parameters }).toMatchObject({ tool: tool.name, parameters: { kind: "object" } });
  }
  const open = registered.tools.find((tool) => tool.name === "browser_open");
  expect(stubState(open?.parameters).vocabulary.values).toContain("new_window");
  expect(stubState(open?.parameters).vocabulary.values).toContain("reattach");
});

test("OMP schemas accept every field, value, and bound the Pi schemas accept", () => {
  const omp = new Map(register(false).tools.map((tool) => [tool.name, stubState(tool.parameters).vocabulary]));
  for (const tool of register(false, "pi").tools) {
    const pi = jsonSchemaVocabulary(JSON.parse(JSON.stringify(tool.parameters)));
    const ours = omp.get(String(tool.name)) ?? emptyVocabulary();
    expect({
      tool: tool.name,
      missingNames: [...pi.names].filter((name) => !ours.names.has(name)),
      missingValues: [...pi.values].filter((value) => !ours.values.has(value)),
      stricterBounds: [...pi.limits].filter(([field, bound]) => (ours.limits.get(field) ?? Infinity) < bound),
      missingUnique: [...pi.unique].filter((field) => !ours.unique.has(field)),
    }).toEqual({ tool: tool.name, missingNames: [], missingValues: [], stricterBounds: [], missingUnique: [] });
  }
});

test("developer mode adds only browser_developer", () => {
  expect(register(true).tools.map((tool) => tool.name)).toEqual([
    "browser_open",
    "browser_snapshot",
    "browser_act",
    "browser_wait",
    "browser_tabs",
    "browser_handoff",
    "browser_credentials",
    "browser_profile",
    "browser_commit",
    "browser_finish",
    "browser_developer",
  ]);
});

test("registered tools call Core RPC without TCP or lease verbs", async () => {
  const { tools, calls } = register(false);
  const result = await executeTool(tools.find((tool) => tool.name === "browser_tabs"));
  expect(calls).toEqual([{ method: "browser_tabs", params: {} }]);
  expect(result.structuredContent).toEqual({
    tabs: [],
    _agenttab: { outcome: "committed", task_id: "task-test-1234" },
  });
  expect(result.details).toEqual({
    tabs: [],
    _agenttab: { outcome: "committed", task_id: "task-test-1234" },
  });
});


test("browser_finish finalizes the current AgentTab task", async () => {
  const { tools, calls } = register(false);
  const result = await executeTool(
    tools.find((tool) => tool.name === "browser_finish"),
    { disposition: "auto", keep_tab_ids: [41] },
  );
  expect(calls).toEqual([{
    method: "agenttab.finish",
    params: { disposition: "auto", keep_tab_ids: [41] },
  }]);
  expect(result.details).toMatchObject({
    finished: true,
    closed_tab_ids: [31],
  });
});

test("browser_finish preserves its result shape when the task was not started", async () => {
  const tools: Array<Record<string, unknown>> = [];
  const client = {
    closed: true,
    connection: { task_id: "task-not-started" },
  } as unknown as AgentTabClient;
  const api = {
    zod,
    registerTool: (tool: Record<string, unknown>) => tools.push(tool),
  } as unknown as AgentApi;
  makeExtension(async () => client)(api);

  const result = await executeTool(tools.find((tool) => tool.name === "browser_finish"));

  expect(result.details).toMatchObject({
    finished: false,
    disposition: "auto",
    deferred: "not_started",
    closed_tab_ids: [],
    retained_tab_ids: [],
  });
});

test("OMP session switch finalizes the current browser task", async () => {
  const tools: Array<Record<string, unknown>> = [];
  const handlers = new Map<string, (event: Record<string, unknown>) => void | Promise<void>>();
  const finishes: unknown[] = [];
  let closed = false;
  const client = {
    connection: { task_id: "task-session-switch" },
    get closed() {
      return closed;
    },
    request: async () => ({
      ok: true,
      outcome: "completed",
      request_id: "request-session-switch",
      result: { tabs: [] },
    }),
    finishTask: async (params: unknown) => {
      finishes.push(params);
      closed = true;
      return {
        finished: true,
        disposition: "auto",
        closed_tab_ids: [31],
        retained_tab_ids: [41],
      };
    },
    close: () => {
      closed = true;
    },
  } as unknown as AgentTabClient;
  makeExtension(async () => client)({
    zod,
    registerTool: (tool: Record<string, unknown>) => tools.push(tool),
    on: (
      event: "session_before_switch" | "session_shutdown" | "agent_end",
      handler: (event: Record<string, unknown>) => void | Promise<void>,
    ) => handlers.set(event, handler),
  } as unknown as AgentApi);
  await executeTool(tools.find((tool) => tool.name === "browser_tabs"));

  await handlers.get("session_before_switch")?.({});

  expect(finishes).toEqual([{ disposition: "auto", keep_tab_ids: [] }]);
  expect(closed).toBe(true);
});

test("OMP terminal agent turn leaves the browser task and its tabs open", async () => {
  const tools: Array<Record<string, unknown>> = [];
  const handlers = new Map<string, (event: Record<string, unknown>) => void | Promise<void>>();
  const finishes: unknown[] = [];
  let closed = false;
  const client = {
    connection: { task_id: "task-turn-end" },
    get closed() {
      return closed;
    },
    request: async () => ({
      ok: true,
      outcome: "completed",
      request_id: "request-turn-end",
      result: { tabs: [] },
    }),
    finishTask: async (params: unknown) => {
      finishes.push(params);
      return { finished: true, disposition: "auto", closed_tab_ids: [31], retained_tab_ids: [] };
    },
    close: () => {
      closed = true;
    },
  } as unknown as AgentTabClient;
  makeExtension(async () => client)({
    zod,
    registerTool: (tool: Record<string, unknown>) => tools.push(tool),
    on: (event: string, handler: (event: Record<string, unknown>) => void | Promise<void>) =>
      handlers.set(event, handler),
  } as unknown as AgentApi);
  await executeTool(tools.find((tool) => tool.name === "browser_tabs"));

  // A turn that ends while waiting on the user (handoff, copy, review) must not close its tabs,
  // now or after any delay the adapter schedules.
  const scheduled: Array<() => void> = [];
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((callback: () => void) => {
    scheduled.push(callback);
    return { unref() { } } as NodeJS.Timeout;
  }) as typeof setTimeout;
  try {
    await handlers.get("agent_end")?.({ willContinue: false });
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  for (const callback of scheduled) callback();
  await Promise.resolve();

  expect(finishes).toEqual([]);
  expect(closed).toBe(false);
});
test("OMP forwards long-operation timeouts for SDK deadline selection", async () => {
  const { tools, calls } = register(false);
  await executeTool(tools.find((tool) => tool.name === "browser_wait"), {
    tab_id: 7,
    condition: { kind: "load" },
    timeout_ms: 120_000,
  });
  await executeTool(tools.find((tool) => tool.name === "browser_handoff"), {
    operation: "request",
    tab_id: 7,
    expected_page_revision: 3,
    prompt: "Complete MFA",
    completion: { kind: "url", value: "https://example.test/done" },
    timeout_ms: 900_000,
  });
  expect(calls).toEqual([
    {
      method: "browser_wait",
      params: {
        tab_id: 7,
        condition: { kind: "load" },
        timeout_ms: 120_000,
      },
    },
    {
      method: "browser_handoff",
      params: {
        operation: "request",
        tab_id: 7,
        expected_page_revision: 3,
        prompt: "Complete MFA",
        completion: { kind: "url", value: "https://example.test/done" },
        timeout_ms: 900_000,
      },
    },
  ]);
});

test("OMP forwards challenge_cleared handoff completions and documents the challenge contract", async () => {
  const { tools, calls } = register(false);
  const handoff = tools.find((tool) => tool.name === "browser_handoff");
  const completion = { kind: "challenge_cleared", value: "chl_3k9w2m7q8x1v5b0n4c6z" };
  await executeTool(handoff, {
    operation: "request",
    tab_id: 7,
    expected_page_revision: 3,
    prompt: "Complete the verification",
    completion,
  });
  expect(calls).toEqual([{
    method: "browser_handoff",
    params: { operation: "request", tab_id: 7, expected_page_revision: 3, prompt: "Complete the verification", completion },
  }]);
  for (const name of ["browser_open", "browser_snapshot", "browser_act"]) {
    const description = String(tools.find((tool) => tool.name === name)?.description);
    expect(description).toContain("challenge.next");
    expect(description).toContain("Never act inside the challenge surface");
  }
  expect(String(tools.find((tool) => tool.name === "browser_wait")?.description)).toContain("wait_budget_ms");
  expect(String(handoff?.description)).toContain("completion_not_met");
});

test("OMP forwards handoff notice status, resolve, and dismiss operations", async () => {
  const { tools, calls } = register(false);
  const handoff = tools.find((tool) => tool.name === "browser_handoff");
  await executeTool(handoff, { operation: "status", notice_id: "notice-1" });
  await executeTool(handoff, { operation: "resolve", notice_id: "notice-1" });
  await executeTool(handoff, { operation: "dismiss", notice_id: "notice-1" });
  expect(calls).toEqual([
    { method: "browser_handoff", params: { operation: "status", notice_id: "notice-1" } },
    { method: "browser_handoff", params: { operation: "resolve", notice_id: "notice-1" } },
    { method: "browser_handoff", params: { operation: "dismiss", notice_id: "notice-1" } },
  ]);
});

test("default OMP and Pi sessions confirm task capability and keep reattach scope across finish", async () => {
  for (const runtime of ["omp", "pi"] as const) {
    const root = mkdtempSync(join(tmpdir(), `agenttab-${runtime}-`));
    const endpoint = join(root, "agenttab.sock");
    const previousSocket = process.env.AGENTTAB_SOCKET;
    const previousStateDir = process.env.AGENTTAB_STATE_DIR;
    const previousConversationId = process.env.AGENTTAB_CONVERSATION_ID;
    const sessionId = runtime === "omp"
      ? "018f22b2-4126-7c1a-8c31-3f45a783da45"
      : "018f22b2-4126-7c1a-8c31-3f45a783da46";
    const conversationIds: unknown[] = [];
    const reattachCapabilities: unknown[] = [];
    const methods: string[] = [];
    let confirmed = false;
    let activeSocket: Socket | undefined;
    const nativeServer = createServer((socket) => {
      activeSocket = socket;
      const decoder = new FrameDecoder();
      socket.on("data", (chunk) => {
        for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
          if (value.kind === "connect") {
            conversationIds.push(value.conversation_id);
            expect(value).not.toHaveProperty("reattach_capability");
            socket.write(encodeFrame({
              protocol: "agenttab.rpc",
              version: 1,
              kind: "connected",
              connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da43",
              resumed: false,
              state: "ready",
            }));
          } else if (value.kind === "resume_confirm") {
            confirmed = value.resume_capability === "a".repeat(32);
            socket.write(encodeFrame({
              protocol: "agenttab.rpc",
              version: 1,
              kind: "resume_confirmed",
              connection_id: value.connection_id,
            }));
          } else if (value.method === "agenttab.status") {
            socket.write(encodeFrame({
              protocol: "agenttab.rpc",
              version: 1,
              request_id: value.request_id,
              ok: true,
              outcome: "completed",
              result: { reattach_binding: true },
            }));
          } else if (value.kind === "reattach_bind") {
            reattachCapabilities.push(value.reattach_capability);
            socket.write(encodeFrame({
              protocol: "agenttab.rpc",
              version: 1,
              kind: "reattach_bound",
              connection_id: value.connection_id,
            }));
          } else {
            methods.push(String(value.method));
            socket.write(encodeFrame({
              protocol: "agenttab.rpc",
              version: 1,
              request_id: value.request_id,
              ok: true,
              outcome: "completed",
              result: value.method === "browser_tabs" ? { tabs: [] }
                : value.method === "agenttab.finish" ? { finished: true, closed_tab_ids: [], retained_tab_ids: [1] }
                : { tab_id: 1 },
              ...(methods.length === 1
                ? {
                  task: {
                    task_id: "018f22b2-4126-7c1a-8c31-3f45a783da44",
                    resume_capability: "a".repeat(32),
                  },
                }
                : {}),
            }));
          }
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      nativeServer.once("error", reject);
      nativeServer.listen(endpoint, resolve);
    });

    try {
      process.env.AGENTTAB_SOCKET = endpoint;
      process.env.AGENTTAB_STATE_DIR = join(root, "state");
      delete process.env.AGENTTAB_CONVERSATION_ID;
      const tools: Array<Record<string, unknown>> = [];
      let switchSession: (() => void | Promise<void>) | undefined;
      const api = {
        ...(runtime === "omp" ? { zod } : {}),
        registerTool: (tool: Record<string, unknown>) => tools.push(tool),
        on: (event: string, handler: () => void | Promise<void>) => {
          if (event === "session_before_switch") switchSession = handler;
        },
      };
      makeExtension()(api as unknown as AgentApi);
      const first = await executeTool(
        tools.find((tool) => tool.name === "browser_open"),
        { mode: "create" },
        "call-open",
        { sessionManager: { getSessionId: () => sessionId } },
      );
      expect(first.details).toMatchObject({ tab_id: 1 });
      expect(confirmed).toBe(true);
      const second = await executeTool(tools.find((tool) => tool.name === "browser_tabs"));
      expect(second.details).toMatchObject({ tabs: [] });
      const finish = await executeTool(tools.find((tool) => tool.name === "browser_finish"), { disposition: "keep" });
      expect(finish.details).toMatchObject({ retained_tab_ids: [1] });
      const reattached = await executeTool(
        tools.find((tool) => tool.name === "browser_open"),
        { mode: "reattach", tab_id: 1 },
        "call-reattach",
        { sessionManager: { getSessionId: () => sessionId } },
      );
      expect(reattached.details).toMatchObject({ tab_id: 1 });
      await switchSession?.();
      const switched = await executeTool(
        tools.find((tool) => tool.name === "browser_tabs"),
        {},
        "call-tabs-after-switch",
        { sessionManager: { getSessionId: () => sessionId } },
      );
      expect(switched.details).toMatchObject({ tabs: [] });
      expect(methods).toEqual(["browser_open", "browser_tabs", "agenttab.finish", "browser_open", "agenttab.finish", "browser_tabs"]);
      expect(conversationIds).toEqual([sessionId, sessionId, sessionId]);
      expect(reattachCapabilities.length).toBe(3);
      const [firstScope, secondScope, switchedScope] = reattachCapabilities;
      expect(typeof firstScope === "string" && /^[0-9a-f]{64}$/.test(firstScope)).toBe(true);
      expect(secondScope === firstScope).toBe(true);
      expect(typeof switchedScope === "string" && /^[0-9a-f]{64}$/.test(switchedScope) && switchedScope !== firstScope).toBe(true);
    } finally {
      activeSocket?.destroy();
      await new Promise<void>((resolve) => nativeServer.close(() => resolve()));
      if (previousSocket === undefined) delete process.env.AGENTTAB_SOCKET;
      else process.env.AGENTTAB_SOCKET = previousSocket;
      if (previousStateDir === undefined) delete process.env.AGENTTAB_STATE_DIR;
      else process.env.AGENTTAB_STATE_DIR = previousStateDir;
      if (previousConversationId === undefined) delete process.env.AGENTTAB_CONVERSATION_ID;
      else process.env.AGENTTAB_CONVERSATION_ID = previousConversationId;
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("default OMP reconnect resumes the same task against a legacy Core host", async () => {
  const root = mkdtempSync(join(tmpdir(), "agenttab-omp-reconnect-"));
  const endpoint = join(root, "agenttab.sock");
  const previousSocket = process.env.AGENTTAB_SOCKET;
  const previousStateDir = process.env.AGENTTAB_STATE_DIR;
  const previousConversationId = process.env.AGENTTAB_CONVERSATION_ID;
  const sessionId = "018f22b2-4126-7c1a-8c31-3f45a783da47";
  const taskId = "018f22b2-4126-7c1a-8c31-3f45a783da48";
  const capabilities: unknown[] = [];
  const confirmations: unknown[] = [];
  const sockets: Socket[] = [];
  let connectionCount = 0;
  const nativeServer = createServer((socket) => {
    sockets.push(socket);
    const connectionNumber = ++connectionCount;
    const decoder = new FrameDecoder();
    socket.on("data", (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind === "connect") {
          expect(value).not.toHaveProperty("reattach_capability");
          capabilities.push(value.resume_capability);
          socket.write(encodeFrame(connectionNumber === 1
            ? {
              protocol: "agenttab.rpc",
              version: 1,
              kind: "connected",
              connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da49",
              resumed: false,
              state: "ready",
            }
            : {
              protocol: "agenttab.rpc",
              version: 1,
              kind: "connected",
              connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da4a",
              resumed: true,
              task_id: taskId,
              resume_capability: "b".repeat(32),
              state: "ready",
            }));
        } else if (value.kind === "resume_confirm") {
          confirmations.push(value.resume_capability);
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "resume_confirmed",
            connection_id: value.connection_id,
          }));
        } else if (value.method === "agenttab.status") {
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            request_id: value.request_id,
            ok: true,
            outcome: "completed",
            result: { state: "ready" },
          }));
        } else {
          expect(value.kind).toBeUndefined();
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            request_id: value.request_id,
            ok: true,
            outcome: "completed",
            result: connectionNumber === 1 ? { tab_id: 1 } : { tabs: [{ tab_id: 1 }] },
            ...(connectionNumber === 1
              ? { task: { task_id: taskId, resume_capability: "a".repeat(32) } }
              : {}),
          }));
        }
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    nativeServer.once("error", reject);
    nativeServer.listen(endpoint, resolve);
  });

  try {
    process.env.AGENTTAB_SOCKET = endpoint;
    process.env.AGENTTAB_STATE_DIR = join(root, "state");
    delete process.env.AGENTTAB_CONVERSATION_ID;
    const tools: Array<Record<string, unknown>> = [];
    makeExtension()({
      zod,
      registerTool: (tool: Record<string, unknown>) => tools.push(tool),
    } as unknown as AgentApi);
    const context = { sessionManager: { getSessionId: () => sessionId } };
    const opened = await executeTool(
      tools.find((tool) => tool.name === "browser_open"),
      { mode: "create" },
      "call-open",
      context,
    );
    expect(opened.details).toMatchObject({ tab_id: 1 });

    const firstSocket = sockets[0];
    if (!firstSocket) throw new Error("Expected the initial OMP socket");
    const closed = new Promise<void>((resolve) => firstSocket.once("close", resolve));
    firstSocket.destroy();
    await closed;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));

    const tabs = await executeTool(
      tools.find((tool) => tool.name === "browser_tabs"),
      {},
      "call-tabs",
      context,
    );
    expect(tabs.details).toMatchObject({
      tabs: [{ tab_id: 1 }],
      _agenttab: { task_id: taskId },
    });
    expect(capabilities).toEqual([undefined, "a".repeat(32)]);
    expect(confirmations).toEqual(["a".repeat(32), "b".repeat(32)]);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => nativeServer.close(() => resolve()));
    if (previousSocket === undefined) delete process.env.AGENTTAB_SOCKET;
    else process.env.AGENTTAB_SOCKET = previousSocket;
    if (previousStateDir === undefined) delete process.env.AGENTTAB_STATE_DIR;
    else process.env.AGENTTAB_STATE_DIR = previousStateDir;
    if (previousConversationId === undefined) delete process.env.AGENTTAB_CONVERSATION_ID;
    else process.env.AGENTTAB_CONVERSATION_ID = previousConversationId;
    rmSync(root, { recursive: true, force: true });
  }
});

test("OMP reconnects after a closed client fails without replaying and reports the new task id", async () => {
  const tools: Array<Record<string, unknown>> = [];
  const calls: Array<{ client: string; method: string }> = [];
  const firstClient = {
    connection: { task_id: "task-old" },
    get closed() {
      return true;
    },
    request: async (method: string) => {
      calls.push({ client: "first", method });
      throw new Error("transport closed");
    },
  } as unknown as AgentTabClient;
  const secondClient = {
    connection: { task_id: "task-new" },
    get closed() {
      return false;
    },
    request: async (method: string) => {
      calls.push({ client: "second", method });
      return {
        ok: true,
        outcome: "committed",
        request_id: "request-new",
        result: { tabs: ["tab-new"] },
      };
    },
  } as unknown as AgentTabClient;
  let connections = 0;
  const api = {
    zod,
    registerTool: (tool: Record<string, unknown>) => tools.push(tool),
  };
  makeExtension(async () => {
    connections += 1;
    return connections === 1 ? firstClient : secondClient;
  })(api as unknown as AgentApi);
  const tool = tools.find((candidate) => candidate.name === "browser_tabs");
  const first = await executeTool(tool);
  expect(first).toMatchObject({
    content: [{ type: "text", text: "transport closed" }],
    isError: true,
  });
  expect(calls).toEqual([{ client: "first", method: "browser_tabs" }]);
  const second = await executeTool(tool);
  expect(second.details).toEqual({
    tabs: ["tab-new"],
    _agenttab: { outcome: "committed", task_id: "task-new" },
  });
  expect(connections).toBe(2);
  expect(calls).toEqual([
    { client: "first", method: "browser_tabs" },
    { client: "second", method: "browser_tabs" },
  ]);
});

test("OMP reports mutation transport failures as unknown with the reconciliation key", async () => {
  const tools: Array<Record<string, unknown>> = [];
  const client = {
    connection: { task_id: "task-timeout" },
    get closed() {
      return false;
    },
    request: async () => {
      throw new AgentTabTransportError("browser_open", {
        code: "request_timeout",
        idempotencyKey: "00000000-0000-7000-8000-000000000001",
        cause: new Error("request timed out"),
      });
    },
  } as unknown as AgentTabClient;
  const api = {
    zod,
    registerTool: (tool: Record<string, unknown>) => tools.push(tool),
  };
  makeExtension(async () => client)(api as unknown as AgentApi);
  const result = await executeTool(tools.find((candidate) => candidate.name === "browser_open"));
  expect(result).toMatchObject({
    content: [{ type: "text", text: "request timed out" }],
    details: {
      code: "request_timeout",
      outcome: "unknown",
      method: "browser_open",
      idempotency_key: "00000000-0000-7000-8000-000000000001",
    },
    isError: true,
  });
});

test("OMP retains a live client after an RPC error", async () => {
  const tools: Array<Record<string, unknown>> = [];
  const calls: string[] = [];
  const client = {
    connection: { task_id: "task-live" },
    get closed() {
      return false;
    },
    request: async (method: string) => {
      calls.push(method);
      if (calls.length === 1) {
        return {
          ok: false,
          outcome: "denied",
          request_id: "request-denied",
          error: { code: "operation_denied", message: "application rejected" },
        };
      }
      return {
        ok: true,
        outcome: "committed",
        request_id: "request-live",
        result: { tabs: ["tab-live"] },
      };
    },
  } as unknown as AgentTabClient;
  let connections = 0;
  const api = {
    zod,
    registerTool: (tool: Record<string, unknown>) => tools.push(tool),
  };
  makeExtension(async () => {
    connections += 1;
    return client;
  })(api as unknown as AgentApi);
  const tool = tools.find((candidate) => candidate.name === "browser_tabs");
  const first = await executeTool(tool);
  expect(first).toMatchObject({
    details: { code: "operation_denied", outcome: "denied" },
    isError: true,
  });
  const second = await executeTool(tool);
  expect(second.details).toMatchObject({ tabs: ["tab-live"] });
  expect(connections).toBe(1);
  expect(calls).toEqual(["browser_tabs", "browser_tabs"]);
});

test("OMP reuses one UUIDv7 idempotency key for retries of a mutation invocation", async () => {
  const tools: Array<Record<string, unknown>> = [];
  const keys: unknown[] = [];
  const client = {
    connection: { task_id: "task-idempotent" },
    get closed() {
      return false;
    },
    request: async (_method: string, _params: unknown, options: { idempotencyKey?: string }) => {
      keys.push(options.idempotencyKey);
      return {
        ok: true,
        outcome: "completed",
        request_id: "request-idempotent",
        result: { tab_id: 7 },
      };
    },
  } as unknown as AgentTabClient;
  makeExtension(async () => client)({
    zod,
    registerTool: (tool: Record<string, unknown>) => tools.push(tool),
  } as unknown as AgentApi);
  const tool = tools.find((candidate) => candidate.name === "browser_open");
  await executeTool(tool, { mode: "create" }, "provider-call-a");
  await executeTool(tool, { mode: "create" }, "provider-call-a");
  await executeTool(tool, { mode: "create" }, "provider-call-b");
  expect(keys[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
});

const PROFILE_OPERATION_PARAMS: ReadonlyArray<Record<string, unknown>> = [
  { operation: "bookmarks_search", query: "docs", limit: 10 },
  { operation: "bookmarks_tree", folder_id: "1", depth: 2 },
  { operation: "bookmarks_update", id: "42", title: "Renamed" },
  { operation: "bookmarks_create", parent_id: "1", title: "New", url: "https://example.com/", index: 0 },
  { operation: "bookmarks_move", id: "42", parent_id: "2" },
  { operation: "bookmarks_remove", id: "42" },
  { operation: "history_search", text: "", start_time: 0, limit: 5 },
  { operation: "sessions_recent", limit: 3 },
  { operation: "sessions_devices" },
  { operation: "sessions_restore", session_id: "s-1" },
  { operation: "downloads_search", state: "complete" },
  { operation: "downloads_cancel", id: 7 },
  { operation: "downloads_pause", id: 7 },
  { operation: "downloads_resume", id: 7 },
];

test("OMP registers browser_profile as one strict flat object covering every operation", () => {
  const profile = register(false).tools.find((tool) => tool.name === "browser_profile");
  expect(profile).toMatchObject({ label: "Browser Profile", approval: "write", parameters: { kind: "object" } });
  const state = stubState(profile?.parameters);
  expect(state.strict).toBe(true);
  for (const params of PROFILE_OPERATION_PARAMS) {
    expect(state.vocabulary.values).toContain(String(params.operation));
    for (const field of Object.keys(params)) expect(state.vocabulary.names).toContain(field);
  }
  expect(state.vocabulary.limits.get("limit")).toBe(100);
  expect(state.vocabulary.limits.get("depth")).toBe(5);
});

test("Pi browser_profile schema accepts each operation and rejects unknown fields", () => {
  // piSchema returns the TypeBox schema typed as unknown so the Pi registration map stays uniform.
  const schema = piSchema("browser_profile") as Parameters<typeof Value.Check>[0];
  for (const params of PROFILE_OPERATION_PARAMS) {
    expect({ params, valid: Value.Check(schema, params) }).toEqual({ params, valid: true });
  }
  expect(Value.Check(schema, { operation: "bookmarks_remove", id: "42", tab_id: 1 })).toBe(false);
  expect(Value.Check(schema, { operation: "sessions_recent", limit: 26 })).toBe(false);
  expect(Value.Check(schema, { operation: "bookmarks_update", id: "42" })).toBe(false);
  expect(Value.Check(schema, { operation: "downloads_pause", id: "7" })).toBe(false);
  expect(Value.Check(schema, { operation: "bookmarks_wipe" })).toBe(false);
});

const FILL_EMAIL_PARAMS = {
  action: "fill_email",
  tab_id: 4,
  expected_page_revision: 9,
  message_id: "18f2a9c4b7e1d03a",
  recipient: "member+signup@example.test",
  purpose: "signup",
  otp_refs: ["e1"],
} as const;

test("OMP browser_credentials stays one strict flat object that admits fill_email", () => {
  const credentials = register(false).tools.find((tool) => tool.name === "browser_credentials");
  expect(credentials).toMatchObject({ approval: "write", parameters: { kind: "object" } });
  const state = stubState(credentials?.parameters);
  expect(state.strict).toBe(true);
  for (const action of ["prepare", "fill", "next", "fill_email"]) expect(state.vocabulary.values).toContain(action);
  for (const field of Object.keys(FILL_EMAIL_PARAMS)) expect(state.vocabulary.names).toContain(field);
  expect(state.vocabulary.values).toContain("email_sign_in");
  expect(state.vocabulary.limits.get("otp_refs")).toBe(12);
  expect(state.vocabulary.unique).toContain("otp_refs");
  expect(state.vocabulary.names).not.toContain("code");
  expect(state.vocabulary.names).not.toContain("query");
  expect(state.vocabulary.names).not.toContain("origin");
});

test("Pi browser_credentials schema accepts fill_email routing metadata and rejects secrets or mixed fields", () => {
  // piSchema returns the TypeBox schema typed as unknown so the Pi registration map stays uniform.
  const schema = piSchema("browser_credentials") as Parameters<typeof Value.Check>[0];
  const accepted: ReadonlyArray<Record<string, unknown>> = [
    FILL_EMAIL_PARAMS,
    { ...FILL_EMAIL_PARAMS, purpose: "email_sign_in", otp_refs: ["e1", "e2", "e3", "e4", "e5", "e6"] },
    { ...FILL_EMAIL_PARAMS, message_id: "f".repeat(128), recipient: `${"a".repeat(64)}@${"b".repeat(255)}` },
    { action: "prepare", tab_id: 4, expected_page_revision: 9 },
    { action: "fill", tab_id: 4, expected_page_revision: 9, credential_token: "t".repeat(32), otp_ref: "e3" },
  ];
  for (const params of accepted) expect({ params, valid: Value.Check(schema, params) }).toEqual({ params, valid: true });
  const rejected: ReadonlyArray<Record<string, unknown>> = [
    { ...FILL_EMAIL_PARAMS, credential_token: "t".repeat(32) },
    { ...FILL_EMAIL_PARAMS, password_ref: "e2" },
    { ...FILL_EMAIL_PARAMS, username_ref: "e2" },
    { ...FILL_EMAIL_PARAMS, otp_ref: "e2" },
    { ...FILL_EMAIL_PARAMS, code: "123456" },
    { ...FILL_EMAIL_PARAMS, origin: "https://example.test" },
    { ...FILL_EMAIL_PARAMS, query: "from:example.test" },
    { ...FILL_EMAIL_PARAMS, purpose: "mfa" },
    { ...FILL_EMAIL_PARAMS, message_id: "not-hex" },
    { ...FILL_EMAIL_PARAMS, message_id: "f".repeat(129) },
    { ...FILL_EMAIL_PARAMS, recipient: "member@example.test\r\nBcc: other@example.test" },
    { ...FILL_EMAIL_PARAMS, recipient: "member@one@example.test" },
    { ...FILL_EMAIL_PARAMS, recipient: "Member <member@example.test>" },
    { ...FILL_EMAIL_PARAMS, otp_refs: [] },
    { ...FILL_EMAIL_PARAMS, otp_refs: ["e1", "e1"] },
    { ...FILL_EMAIL_PARAMS, otp_refs: Array.from({ length: 13 }, (_, index) => `e${index}`) },
    { ...FILL_EMAIL_PARAMS, otp_refs: [""] },
    { action: "fill", tab_id: 4, expected_page_revision: 9, credential_token: "t".repeat(32), otp_refs: ["e1"] },
    { action: "prepare", tab_id: 4, expected_page_revision: 9, recipient: "member@example.test" },
  ];
  for (const params of rejected) expect({ params, valid: Value.Check(schema, params) }).toEqual({ params, valid: false });
  const { message_id: _messageId, ...withoutMessage } = FILL_EMAIL_PARAMS;
  expect(Value.Check(schema, withoutMessage)).toBe(false);
});

test("OMP sends an invocation idempotency key for browser_profile writes only", async () => {
  const tools: Array<Record<string, unknown>> = [];
  const requests: Array<{ operation: unknown; key: unknown }> = [];
  const client = {
    connection: { task_id: "task-profile" },
    get closed() {
      return false;
    },
    request: async (_method: string, params: Record<string, unknown>, options: { idempotencyKey?: string }) => {
      requests.push({ operation: params.operation, key: options.idempotencyKey });
      return { ok: true, outcome: "completed", request_id: "request-profile", result: { operation: params.operation } };
    },
  } as unknown as AgentTabClient;
  makeExtension(async () => client)({
    zod,
    registerTool: (tool: Record<string, unknown>) => tools.push(tool),
  } as unknown as AgentApi);
  const tool = tools.find((candidate) => candidate.name === "browser_profile");
  for (const [index, params] of PROFILE_OPERATION_PARAMS.entries()) {
    await executeTool(tool, params, `profile-call-${index}`);
  }
  const writes = [
    "bookmarks_update",
    "bookmarks_create",
    "bookmarks_move",
    "bookmarks_remove",
    "sessions_restore",
    "downloads_cancel",
    "downloads_pause",
    "downloads_resume",
  ];
  expect(requests).toHaveLength(PROFILE_OPERATION_PARAMS.length);
  for (const { operation, key } of requests) {
    if (writes.includes(String(operation))) {
      expect({ operation, key }).toEqual({
        operation,
        key: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      });
    } else {
      expect({ operation, key }).toEqual({ operation, key: undefined });
    }
  }
});

test("OMP returns screenshots as one native image payload", async () => {
  const tools: Array<Record<string, unknown>> = [];
  const client = {
    connection: { task_id: "task-image" },
    get closed() {
      return false;
    },
    request: async () => ({
      ok: true,
      outcome: "completed",
      request_id: "request-image",
      result: {
        mode: "screenshot",
        encoding: "base64",
        data: "aW1hZ2U=",
        media_type: "image/webp",
        format: "webp",
        page_revision: 4,
      },
    }),
  } as unknown as AgentTabClient;
  makeExtension(async () => client)({
    zod,
    registerTool: (tool: Record<string, unknown>) => tools.push(tool),
  } as unknown as AgentApi);
  const result = await executeTool(
    tools.find((candidate) => candidate.name === "browser_snapshot"),
    { tab_id: 1, mode: "screenshot", format: "webp" },
  );
  expect(result.content).toEqual([{ type: "image", data: "aW1hZ2U=", mimeType: "image/webp" }]);
  expect(result.details).toEqual({
    mode: "screenshot",
    media_type: "image/webp",
    format: "webp",
    page_revision: 4,
    _agenttab: { outcome: "completed", task_id: "task-image" },
  });
  expect(JSON.stringify(result.details)).not.toContain("aW1hZ2U=");
  expect(result.structuredContent).toBeUndefined();
});

test("OMP keeps large snapshot content out of duplicate structured fields", async () => {
  const tools: Array<Record<string, unknown>> = [];
  const content = "x".repeat(12_000);
  const client = {
    connection: { task_id: "task-large" },
    get closed() {
      return false;
    },
    request: async () => ({
      ok: true,
      outcome: "completed",
      request_id: "request-large",
      result: { mode: "text", content, page_revision: 5 },
    }),
  } as unknown as AgentTabClient;
  makeExtension(async () => client)({
    zod,
    registerTool: (tool: Record<string, unknown>) => tools.push(tool),
  } as unknown as AgentApi);
  const result = await executeTool(
    tools.find((candidate) => candidate.name === "browser_snapshot"),
    { tab_id: 1, mode: "text" },
  );
  expect(result.content).toEqual([{
    type: "text",
    text: JSON.stringify({ mode: "text", content, page_revision: 5 }, null, 2),
  }]);
  expect(result.details).toMatchObject({
    mode: "text",
    content_characters: 12_000,
    page_revision: 5,
    _agenttab: { outcome: "completed", task_id: "task-large" },
  });
  expect(JSON.stringify(result.details)).not.toContain(content);
  expect(result.structuredContent).toBeUndefined();
});

test("OMP shares one in-flight Core connection across concurrent first calls", async () => {
  const tools: Array<Record<string, unknown>> = [];
  let connections = 0;
  const client = {
    connection: { task_id: "task-shared-connect" },
    get closed() {
      return false;
    },
    request: async () => ({
      ok: true,
      outcome: "completed",
      request_id: "request-shared-connect",
      result: { tabs: [] },
    }),
  } as unknown as AgentTabClient;
  makeExtension(async () => {
    connections += 1;
    await Promise.resolve();
    return client;
  })({
    zod,
    registerTool: (tool: Record<string, unknown>) => tools.push(tool),
  } as unknown as AgentApi);
  const tool = tools.find((candidate) => candidate.name === "browser_tabs");
  await Promise.all([
    executeTool(tool, {}, "call-tabs-1"),
    executeTool(tool, {}, "call-tabs-2"),
  ]);
  expect(connections).toBe(1);
});

test("OMP reconnects and resumes task after transport failure on subsequent tool call", async () => {
  const tools: Array<Record<string, unknown>> = [];
  let client1Closed = false;
  const client1 = {
    connection: { task_id: "task-resumed-42" },
    get closed() {
      return client1Closed;
    },
    request: async () => ({
      ok: true,
      outcome: "completed",
      request_id: "req-1",
      result: { tabs: [{ tab_id: 1, url: "https://example.com" }] },
    }),
  } as unknown as AgentTabClient;

  const client2 = {
    connection: { task_id: "task-resumed-42" },
    get closed() {
      return false;
    },
    request: async () => ({
      ok: true,
      outcome: "completed",
      request_id: "req-2",
      result: { mode: "text", content: "hello resumed", page_revision: 1 },
    }),
  } as unknown as AgentTabClient;

  let connectCount = 0;
  makeExtension(async () => {
    connectCount += 1;
    return connectCount === 1 ? client1 : client2;
  })({
    zod,
    registerTool: (tool: Record<string, unknown>) => tools.push(tool),
  } as unknown as AgentApi);

  const tabsTool = tools.find((t) => t.name === "browser_tabs");
  const snapshotTool = tools.find((t) => t.name === "browser_snapshot");

  const res1 = await executeTool(tabsTool, {}, "call-1");
  expect(res1.details).toMatchObject({
    _agenttab: { outcome: "completed", task_id: "task-resumed-42" },
  });
  expect(connectCount).toBe(1);

  // Simulate transport failure on client1
  client1Closed = true;

  // Next tool call detects closed client, triggers reconnect, resumes task
  const res2 = await executeTool(snapshotTool, { tab_id: 1, mode: "text" }, "call-2");
  expect(res2.details).toMatchObject({
    mode: "text",
    _agenttab: { outcome: "completed", task_id: "task-resumed-42" },
  });
  expect(connectCount).toBe(2);
});

test("OMP tools expose compact and expanded custom renderers", () => {
  for (const tool of register(false).tools) {
    expect(typeof tool.renderCall).toBe("function");
    expect(typeof tool.renderResult).toBe("function");
  }
});

test("Pi accessibility queries validate predicates only in accessibility mode", () => {
  const schema = piSchema("browser_snapshot") as Parameters<typeof Value.Check>[0];
  for (const query of [{}, { role: "button" }, { name: "options" }, { role: "BUTTON", name: "message" }]) {
    expect(Value.Check(schema, {
      tab_id: 1, mode: "accessibility", query, root_ref: "rt1.root", frame_id: "child", max_nodes: 1,
    })).toBe(true);
  }
  for (const query of [null, [], "button", { role: 1 }, { name: "" }, { role: "x".repeat(257) }, { name: "x".repeat(2049) }, { description: "message" }]) {
    expect(Value.Check(schema, { tab_id: 1, mode: "accessibility", query })).toBe(false);
  }
  for (const mode of ["text", "html", "screenshot"]) {
    expect(Value.Check(schema, { tab_id: 1, mode, query: { role: "button" } })).toBe(false);
  }
});

test("Pi mode registers the same tools with TypeBox schemas and Pi metadata", () => {
  const tools = register(false, "pi").tools;
  expect(tools.map((tool) => tool.name)).toEqual([
    "browser_open",
    "browser_snapshot",
    "browser_act",
    "browser_wait",
    "browser_tabs",
    "browser_handoff",
    "browser_credentials",
    "browser_profile",
    "browser_commit",
    "browser_finish",
  ]);
  for (const tool of tools) {
    expect(tool.parameters).toBeObject();
    expect(tool.loadMode).toBeUndefined();
    expect(tool.approval).toBeUndefined();
    expect(tool.strict).toBeUndefined();
    expect(typeof tool.renderCall).toBe("function");
    expect(typeof tool.renderResult).toBe("function");
  }
  const snapshot = tools.find((tool) => tool.name === "browser_snapshot");
  const schema = JSON.stringify(snapshot?.parameters);
  expect(schema).toContain('"webp"');
  expect(schema).toContain('"max_width"');
  expect(schema).toContain('"maximum":750000');
});

test("Pi browser_wait schema carries the challenge_cleared condition with its id pattern", () => {
  const wait = register(false, "pi").tools.find((tool) => tool.name === "browser_wait");
  const schema = JSON.stringify(wait?.parameters);
  expect(schema).toContain('"challenge_cleared"');
  expect(schema).toContain('"challenge_id"');
  expect(schema).toContain("^chl_[0-9a-z]{20}$");
});

test("OMP forwards a challenge_cleared wait unchanged", async () => {
  const { tools, calls } = register(false);
  const condition = { kind: "challenge_cleared", challenge_id: "chl_3k9w2m7q8x1v5b0n4c6z" };
  await executeTool(tools.find((tool) => tool.name === "browser_wait"), { tab_id: 7, condition });
  expect(calls).toEqual([{ method: "browser_wait", params: { tab_id: 7, condition } }]);
});

test("Pi tools call the same Core RPC client", async () => {
  const { tools, calls } = register(false, "pi");
  await executeTool(tools.find((tool) => tool.name === "browser_tabs"));
  expect(calls).toEqual([{ method: "browser_tabs", params: {} }]);
});
