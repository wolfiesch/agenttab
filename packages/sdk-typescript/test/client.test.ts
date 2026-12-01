import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, Socket, type Server } from "node:net";
import {
  AgentTabClient,
  AgentTabError,
  AgentTabTransportError,
  DEFAULT_BROWSER_CREDENTIALS_TIMEOUT_MS,
  DEFAULT_BROWSER_HANDOFF_TIMEOUT_MS,
  DEFAULT_BROWSER_WAIT_TIMEOUT_MS,
  FrameDecoder,
  LONG_OPERATION_TRANSPORT_GRACE_MS,
  PROFILE_WRITE_OPERATIONS,
  createUuidV7,
  requiresIdempotencyKey,
  createResumeCapabilityStore,
  encodeFrame,
  resolveTransportTimeoutMs,
  CHALLENGE_GUIDANCE,
  type BrowserAction,
  type BrowserHandoffParams,
  type ChallengeBearingResult,
  type ChallengeEvent,
} from "../src/index";

const servers: Server[] = [];
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function listen(handler: (socket: Socket) => void): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "agenttab-sdk-"));
  roots.push(root);
  const endpoint = join(root, "agenttab.sock");
  const server = createServer(handler);
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () => resolve(endpoint));
  });
}

for (const supportsReattach of [false, true]) {
  test(`negotiates reattach with a ${supportsReattach ? "supporting" : "legacy strict"} host`, async () => {
    const wire: Array<Record<string, unknown>> = [];
    const capability = "a".repeat(64);
    const connectionId = "018f22b2-4126-7c1a-8c31-3f45a783da43";
    const endpoint = await listen((socket) => {
      const decoder = new FrameDecoder();
      socket.on("data", (chunk) => {
        for (const frame of decoder.push(chunk) as Array<Record<string, unknown>>) {
          wire.push(frame);
          const header = { protocol: "agenttab.rpc", version: 1 };
          if (frame.kind === "connect") {
            if (Object.keys(frame).sort().join(",") !== "kind,protocol,version") {
              socket.end();
              return;
            }
            socket.write(encodeFrame({
              ...header, kind: "connected", connection_id: connectionId, resumed: false, state: "ready",
            }));
          } else if (frame.kind === "reattach_bind" && supportsReattach) {
            socket.write(encodeFrame({ ...header, kind: "reattach_bound", connection_id: connectionId }));
          } else {
            const params = frame.params as Record<string, unknown> | undefined;
            const result = frame.method === "agenttab.status"
              ? { state: "ready", ...(supportsReattach ? { reattach_binding: true } : {}) }
              : frame.method === "agenttab.finish"
                ? { finished: true, closed_tab_ids: [], retained_tab_ids: [1] }
                : frame.method === "browser_open" && (supportsReattach || params?.mode === "create")
                  ? { tab_id: 1 }
                  : undefined;
            if (!result) {
              socket.end();
              return;
            }
            socket.write(encodeFrame({
              ...header, request_id: frame.request_id, ok: true, outcome: "completed", result,
            }));
          }
        }
      });
    });
    const client = await AgentTabClient.connect({ endpoint, reattachCapability: capability });
    try {
      await expect(client.call("browser_open", { mode: "create" })).resolves.toEqual({ tab_id: 1 });
      const reattached = await client.request("browser_open", { mode: "reattach", tab_id: 1 });
      if (supportsReattach) {
        expect(reattached.result).toEqual({ tab_id: 1 });
        expect(wire[2]).toEqual({
          protocol: "agenttab.rpc", version: 1, kind: "reattach_bind",
          connection_id: connectionId, reattach_capability: capability,
        });
      } else {
        expect(reattached).toMatchObject({
          ok: false, outcome: "not_started", error: { code: "reattach_unavailable" },
        });
        expect(JSON.stringify(wire)).not.toContain(capability);
      }
      await expect(client.finishTask({ disposition: "keep" })).resolves.toMatchObject({ retained_tab_ids: [1] });
      expect(wire.map((frame) => frame.kind ?? frame.method)).toEqual(supportsReattach
        ? ["connect", "agenttab.status", "reattach_bind", "browser_open", "browser_open", "agenttab.finish"]
        : ["connect", "agenttab.status", "browser_open", "agenttab.finish"]);
    } finally {
      client.close();
    }
  });
}

describe("Core RPC framing", () => {
  test("decodes fragmented and coalesced frames", () => {
    const decoder = new FrameDecoder();
    const first = encodeFrame({ value: 1 });
    const second = encodeFrame({ value: 2 });
    expect(decoder.push(first.subarray(0, 3))).toEqual([]);
    expect(decoder.push(Buffer.concat([first.subarray(3), second]))).toEqual([{ value: 1 }, { value: 2 }]);
  });

  test("rejects an oversize declaration before payload allocation", () => {
    const decoder = new FrameDecoder(8);
    const header = Buffer.alloc(4);
    header.writeUInt32LE(9, 0);
    expect(() => decoder.push(header)).toThrow("declares 9 bytes; limit is 8");
  });

  test("encodes a schema-valid 64-action UTF-8 request above 64 KiB within the 1 MiB client limit", () => {
    const actions: BrowserAction[] = Array.from({ length: 64 }, () => ({
      kind: "type",
      ref: "e1@1",
      text: "🧪".repeat(2048),
    }));
    const frame = encodeFrame({
      protocol: "agenttab.rpc",
      version: 1,
      request_id: "00000000-0000-7000-8000-000000000001",
      idempotency_key: "00000000-0000-7000-8000-000000000002",
      method: "browser_act",
      params: { tab_id: 1, expected_page_revision: 1, actions },
    });

    expect(frame.readUInt32LE(0)).toBeGreaterThan(64 * 1024);
    expect(frame.readUInt32LE(0)).toBeLessThanOrEqual(1024 * 1024);
  });

  test("rejects a UTF-8 client frame above 1 MiB", () => {
    expect(() => encodeFrame({ text: "🧪".repeat(262_145) })).toThrow(
      "limit is 1048576",
    );
  });

  test("caps host response frames at 1 MiB", () => {
    const header = Buffer.alloc(4);
    header.writeUInt32LE(1024 * 1024 + 1, 0);
    expect(() => new FrameDecoder().push(header)).toThrow("declares 1048577 bytes; limit is 1048576");
  });

  test("UUIDv7 keys carry the timestamp and RFC variant", () => {
    const value = createUuidV7(1_787_524_800_000);
    expect(value).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(Number.parseInt(value.replaceAll("-", "").slice(0, 12), 16)).toBe(1_787_524_800_000);
  });
});

describe("Core RPC transport deadlines", () => {
  test("derives bounded long-operation deadlines from requested and protocol-default timeouts", () => {
    expect(resolveTransportTimeoutMs(
      "browser_wait",
      { tab_id: 1, condition: { kind: "load" } },
    )).toBe(DEFAULT_BROWSER_WAIT_TIMEOUT_MS + LONG_OPERATION_TRANSPORT_GRACE_MS);
    expect(resolveTransportTimeoutMs(
      "browser_wait",
      { tab_id: 1, condition: { kind: "load" }, timeout_ms: 120_000 },
    )).toBe(120_000 + LONG_OPERATION_TRANSPORT_GRACE_MS);
    expect(resolveTransportTimeoutMs(
      "browser_handoff",
      {
        operation: "request",
        tab_id: 1,
        expected_page_revision: 1,
        prompt: "Complete MFA",
        completion: { kind: "selector", value: "body" },
      },
    )).toBe(DEFAULT_BROWSER_HANDOFF_TIMEOUT_MS + LONG_OPERATION_TRANSPORT_GRACE_MS);
    expect(resolveTransportTimeoutMs(
      "browser_handoff",
      { operation: "status", notice_id: "notice-1" },
    )).toBe(30_000);
    expect(resolveTransportTimeoutMs(
      "browser_credentials",
      { action: "prepare", tab_id: 1, expected_page_revision: 1 },
    )).toBe(DEFAULT_BROWSER_CREDENTIALS_TIMEOUT_MS + LONG_OPERATION_TRANSPORT_GRACE_MS);
    expect(resolveTransportTimeoutMs(
      "browser_credentials",
      {
        action: "fill_email",
        tab_id: 1,
        expected_page_revision: 1,
        message_id: "abc123",
        recipient: "user@service.example",
        purpose: "signup",
        otp_refs: ["e1@1"],
      },
    )).toBe(150_000 + LONG_OPERATION_TRANSPORT_GRACE_MS);
    expect(resolveTransportTimeoutMs(
      "browser_commit",
      { staged_token: "s".repeat(32) },
    )).toBe(30_000);
    expect(resolveTransportTimeoutMs("browser_tabs", {}, 45_000)).toBe(45_000);
    expect(resolveTransportTimeoutMs(
      "browser_wait",
      { tab_id: 1, condition: { kind: "load" }, timeout_ms: 1 },
      45_000,
    )).toBe(45_000);
  });

  test("lets broker operations and requested waits outlive a shorter generic client timeout", async () => {
    const endpoint = await listen((socket) => {
      const decoder = new FrameDecoder(1024 * 1024);
      socket.on("data", (chunk) => {
        for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
          if (value.kind === "connect") {
            socket.write(encodeFrame({
              protocol: "agenttab.rpc",
              version: 1,
              kind: "connected",
              connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da42",
              resumed: false,
              state: "ready",
            }, 1024 * 1024));
            continue;
          }
          setTimeout(() => socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            request_id: value.request_id,
            ok: true,
            outcome: "completed",
            result: { matched: true },
          }, 1024 * 1024)), 30);
        }
      });
    });

    const client = await AgentTabClient.connect({ endpoint, requestTimeoutMs: 10 });
    await expect(client.call("browser_wait", {
      tab_id: 1,
      condition: { kind: "load" },
      timeout_ms: 1,
    })).resolves.toEqual({ matched: true });
    await expect(client.call("browser_credentials", {
      action: "fill_email",
      tab_id: 1,
      expected_page_revision: 1,
      message_id: "abc123",
      recipient: "user@service.example",
      purpose: "signup",
      otp_refs: ["e1@1"],
    })).resolves.toEqual({ matched: true });
    client.close();
  });
});

if (false) {
  const validPressAction: BrowserAction = { kind: "press", ref: "e1@1", key: "Enter" };
  const validEditorChord: BrowserAction = { kind: "press", selector: "input", key: "z", modifiers: ["Control", "Shift"] };
  const frameScopedGesture: BrowserAction = { kind: "double_click", ref: "e1@1", frame_id: "frame-1" };
  void validPressAction;
  void validEditorChord;
  void frameScopedGesture;
  // @ts-expect-error Standard browser actions never expose an agent-controlled focus transition.
  const forbiddenFocusAction: BrowserAction = { kind: "focus" };
  // @ts-expect-error Press actions require exactly one target.
  const pressWithoutTarget: BrowserAction = { kind: "press", key: "Enter" };
  // @ts-expect-error Press actions accept only the Standard key allowlist.
  const pressWithUnsupportedKey: BrowserAction = { kind: "press", ref: "e1@1", key: "Shift" };
  // @ts-expect-error Prompt text is permitted only for dialog acceptance.
  const dismissWithPrompt: BrowserAction = { kind: "dialog", decision: "dismiss", prompt_text: "forbidden" };
  void forbiddenFocusAction;
  void pressWithoutTarget;
  void pressWithUnsupportedKey;
  void dismissWithPrompt;
}

test("routes concurrent out-of-order responses by request id", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const endpoint = await listen((socket) => {
    const decoder = new FrameDecoder(64 * 1024);
    socket.on("data", (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind === "connect") {
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "connected",
            connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da42",
            resumed: false,
            state: "ready",
          }, 1024 * 1024));
          continue;
        }
        requests.push(value);
        if (requests.length === 2) {
          for (const request of [requests[1], requests[0]]) {
            socket.write(encodeFrame({
              protocol: "agenttab.rpc",
              version: 1,
              request_id: request.request_id,
              ok: true,
              outcome: "completed",
              result: { method: request.method },
            }, 1024 * 1024));
          }
        }
      }
    });
  });

  const client = await AgentTabClient.connect({ endpoint });
  const open = client.call("browser_open", { mode: "create", url: "https://example.com" });
  const tabs = client.call("browser_tabs", {});
  await expect(open).resolves.toEqual({ method: "browser_open" });
  await expect(tabs).resolves.toEqual({ method: "browser_tabs" });
  expect(requests[0].idempotency_key).toMatch(/-7[0-9a-f]{3}-/);
  expect(requests[1]).not.toHaveProperty("idempotency_key");
  client.close();
});

test("requiresIdempotencyKey covers method mutations and browser_profile writes only", () => {
  expect(requiresIdempotencyKey("browser_act", {})).toBe(true);
  expect(requiresIdempotencyKey("browser_tabs", {})).toBe(false);
  for (const operation of PROFILE_WRITE_OPERATIONS) {
    expect(requiresIdempotencyKey("browser_profile", { operation })).toBe(true);
  }
  for (const operation of [
    "bookmarks_search",
    "bookmarks_tree",
    "history_search",
    "sessions_recent",
    "sessions_devices",
    "downloads_search",
  ]) {
    expect(PROFILE_WRITE_OPERATIONS.has(operation)).toBe(false);
    expect(requiresIdempotencyKey("browser_profile", { operation })).toBe(false);
  }
  expect(requiresIdempotencyKey("browser_profile", {})).toBe(false);
  expect(requiresIdempotencyKey("browser_profile", null)).toBe(false);
});

test("browser_profile sends an idempotency key for writes and never for reads", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const endpoint = await listen((socket) => {
    const decoder = new FrameDecoder(64 * 1024);
    socket.on("data", (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind === "connect") {
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "connected",
            connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da42",
            resumed: false,
            state: "ready",
          }, 1024 * 1024));
          continue;
        }
        requests.push(value);
        socket.write(encodeFrame({
          protocol: "agenttab.rpc",
          version: 1,
          request_id: value.request_id,
          ok: true,
          outcome: "completed",
          result: { method: value.method },
        }, 1024 * 1024));
      }
    });
  });

  const suppliedKey = "019a0000-0000-7000-8000-000000000042";
  const client = await AgentTabClient.connect({ endpoint });
  await client.call("browser_profile", { operation: "bookmarks_search", query: "docs" });
  await client.call("browser_profile", { operation: "history_search", text: "", limit: 5 }, {
    idempotencyKey: suppliedKey,
  });
  await client.call("browser_profile", { operation: "bookmarks_remove", id: "42" });
  await client.call("browser_profile", { operation: "downloads_pause", id: 7 }, {
    idempotencyKey: suppliedKey,
  });
  expect(requests).toHaveLength(4);
  expect(requests[0]).not.toHaveProperty("idempotency_key");
  expect(requests[1]).not.toHaveProperty("idempotency_key");
  expect(requests[2].idempotency_key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(requests[3].idempotency_key).toBe(suppliedKey);
  client.close();
});

test("exposes a generated key after a timeout so callers can retry without automatic replay", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const endpoint = await listen((socket) => {
    const decoder = new FrameDecoder(1024 * 1024);
    socket.on("data", (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind === "connect") {
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "connected",
            connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da42",
            resumed: false,
            state: "ready",
          }, 1024 * 1024));
          continue;
        }
        requests.push(value);
        if (requests.length === 2) {
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            request_id: value.request_id,
            ok: true,
            outcome: "completed",
            result: { retried: true },
          }, 1024 * 1024));
        }
      }
    });
  });

  const client = await AgentTabClient.connect({ endpoint });
  let failure: unknown;
  try {
    await client.call("browser_open", { mode: "create", url: "https://example.com" }, { timeoutMs: 100 });
  } catch (error) {
    failure = error;
  }

  expect(failure).toBeInstanceOf(AgentTabTransportError);
  const transportError = failure as AgentTabTransportError;
  expect(transportError.code).toBe("request_timeout");
  expect(transportError.method).toBe("browser_open");
  expect(transportError.outcome).toBe("unknown");
  expect(transportError.idempotencyKey).toMatch(/-7[0-9a-f]{3}-/);
  expect(transportError.cause).toBeInstanceOf(Error);
  expect(client.closed).toBe(false);
  await expect(client.call(
    "browser_open",
    { mode: "create", url: "https://example.com" },
    { idempotencyKey: transportError.idempotencyKey },
  )).resolves.toEqual({ retried: true });
  expect(requests).toHaveLength(2);
  expect(requests[0].idempotency_key).toBe(transportError.idempotencyKey);
  expect(requests[1].idempotency_key).toBe(transportError.idempotencyKey);
  client.close();
});

test("exposes a caller-supplied key after connection close so callers can retry it", async () => {
  const requests: Array<Record<string, unknown>> = [];
  let connections = 0;
  const endpoint = await listen((socket) => {
    const connection = connections++;
    const decoder = new FrameDecoder(1024 * 1024);
    socket.on("data", (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind === "connect") {
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "connected",
            connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da42",
            resumed: false,
            state: "ready",
          }, 1024 * 1024));
          continue;
        }
        requests.push(value);
        if (connection === 0) {
          socket.end();
        } else {
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            request_id: value.request_id,
            ok: true,
            outcome: "completed",
            result: { retried: true },
          }, 1024 * 1024));
        }
      }
    });
  });

  const suppliedKey = "caller-supplied-idempotency-key";
  const client = await AgentTabClient.connect({ endpoint });
  let failure: unknown;
  try {
    await client.call(
      "browser_open",
      { mode: "create", url: "https://example.com" },
      { idempotencyKey: suppliedKey },
    );
  } catch (error) {
    failure = error;
  }

  expect(failure).toBeInstanceOf(AgentTabTransportError);
  const transportError = failure as AgentTabTransportError;
  expect(transportError.code).toBe("connection_closed");
  expect(transportError.method).toBe("browser_open");
  expect(transportError.outcome).toBe("unknown");
  expect(transportError.idempotencyKey).toBe(suppliedKey);
  expect(transportError.cause).toBeInstanceOf(Error);
  expect(client.closed).toBe(true);
  expect(connections).toBe(1);

  const retry = await AgentTabClient.connect({ endpoint });
  await expect(retry.call(
    "browser_open",
    { mode: "create", url: "https://example.com" },
    { idempotencyKey: transportError.idempotencyKey },
  )).resolves.toEqual({ retried: true });
  expect(requests).toHaveLength(2);
  expect(requests[0].idempotency_key).toBe(suppliedKey);
  expect(requests[1].idempotency_key).toBe(suppliedKey);
  retry.close();
});

test("does not create a new task when a stored resume capability is rejected", async () => {
  let connections = 0;
  const endpoint = await listen((socket) => {
    connections += 1;
    const decoder = new FrameDecoder(1024 * 1024);
    socket.on("data", (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind !== "connect") continue;
        socket.write(encodeFrame({
          protocol: "agenttab.rpc",
          version: 1,
          kind: "connected",
          connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da42",
          resumed: false,
          state: "ready",
        }, 1024 * 1024));
      }
    });
  });

  const capability = "a".repeat(32);
  const store = {
    path: "memory",
    load: async () => capability,
    loadPending: async () => undefined,
    save: async () => undefined,
    prepareReplacement: async () => undefined,
    activateReplacement: async () => undefined,
    clear: async () => undefined,
  };
  await expect(AgentTabClient.connect({
    endpoint,
    capabilityStore: store,
  })).rejects.toThrow("rejected the stored resume capability");
  expect(connections).toBe(1);
});

test("starts a fresh task when the host reports the stored capability's task closed", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "agenttab-sdk-state-"));
  roots.push(stateDir);
  const store = createResumeCapabilityStore("mcp", { scope: "closed-task", stateDir });
  const closedCapability = "a".repeat(32);
  const freshCapability = "b".repeat(32);
  await store.save(closedCapability);
  const connects: Array<Record<string, unknown>> = [];
  let clearedBeforeFreshConnect = false;
  let confirmed = false;

  const endpoint = await listen((socket) => {
    socket.on("error", () => {});
    const decoder = new FrameDecoder(1024 * 1024);
    socket.on("data", async (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind === "connect") {
          connects.push(value);
          if (value.resume_capability !== undefined) {
            socket.end(encodeFrame({
              protocol: "agenttab.rpc",
              version: 1,
              kind: "connected",
              connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da50",
              resumed: false,
              state: "ready",
              resume_rejection: "task_closed",
            }, 1024 * 1024));
            continue;
          }
          clearedBeforeFreshConnect = await store.load() === undefined;
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "connected",
            connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da51",
            resumed: false,
            state: "ready",
          }, 1024 * 1024));
        } else if (value.kind === "resume_confirm") {
          confirmed = value.resume_capability === freshCapability;
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "resume_confirmed",
            connection_id: value.connection_id,
          }, 1024 * 1024));
        } else {
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            request_id: value.request_id,
            ok: true,
            outcome: "completed",
            result: { task: "created" },
            task: {
              task_id: "018f22b2-4126-7c1a-8c31-3f45a783da52",
              resume_capability: freshCapability,
            },
          }, 1024 * 1024));
        }
      }
    });
  });

  const client = await AgentTabClient.connect({ endpoint, capabilityStore: store });
  expect(client.connection.resumed).toBe(false);
  expect(client.connection.connection_id).toBe("018f22b2-4126-7c1a-8c31-3f45a783da51");
  expect(connects).toHaveLength(2);
  expect(connects[0].resume_capability).toBe(closedCapability);
  expect("resume_capability" in connects[1]).toBe(false);
  expect(clearedBeforeFreshConnect).toBe(true);

  await expect(client.call("browser_open", { mode: "create" })).resolves.toEqual({ task: "created" });
  expect(confirmed).toBe(true);
  expect(client.resumeCapability).toBe(freshCapability);
  expect(await store.load()).toBe(freshCapability);
  client.close();
});

test("starts a fresh task when the pending capability's task closed after an interrupted rotation", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "agenttab-sdk-state-"));
  roots.push(stateDir);
  const store = createResumeCapabilityStore("mcp", { scope: "closed-pending", stateDir });
  const rotatedAway = "a".repeat(32);
  const confirmedPending = "c".repeat(32);
  await store.save(rotatedAway);
  await store.prepareReplacement(rotatedAway, confirmedPending);
  const connects: Array<Record<string, unknown>> = [];

  const endpoint = await listen((socket) => {
    socket.on("error", () => {});
    const decoder = new FrameDecoder(1024 * 1024);
    socket.on("data", (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind !== "connect") continue;
        connects.push(value);
        const ack = {
          protocol: "agenttab.rpc",
          version: 1,
          kind: "connected",
          connection_id: `018f22b2-4126-7c1a-8c31-3f45a783da6${connects.length}`,
          resumed: false,
          state: "ready",
        };
        if (value.resume_capability === confirmedPending) {
          socket.end(encodeFrame({ ...ack, resume_rejection: "task_closed" }, 1024 * 1024));
        } else if (value.resume_capability !== undefined) {
          socket.end(encodeFrame({ ...ack, resume_rejection: "unknown_capability" }, 1024 * 1024));
        } else {
          socket.write(encodeFrame(ack, 1024 * 1024));
        }
      }
    });
  });

  const client = await AgentTabClient.connect({ endpoint, capabilityStore: store });
  expect(client.connection.resumed).toBe(false);
  expect(connects.map((connect) => connect.resume_capability)).toEqual([confirmedPending, undefined]);
  expect(await store.load()).toBeUndefined();
  expect(await store.loadPending()).toBeUndefined();
  client.close();
});

for (const [label, rejection] of [
  ["unknown_capability", { resume_rejection: "unknown_capability" }],
  ["an absent rejection from an older host", {}],
  ["an unrecognized rejection value", { resume_rejection: "future_reason" }],
] as const) {
  test(`refuses a fresh task and keeps the stored capability for ${label}`, async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "agenttab-sdk-state-"));
    roots.push(stateDir);
    const store = createResumeCapabilityStore("mcp", { scope: "rejected-capability", stateDir });
    const capability = "a".repeat(32);
    await store.save(capability);
    let connections = 0;
    const endpoint = await listen((socket) => {
      connections += 1;
      socket.on("error", () => {});
      const decoder = new FrameDecoder(1024 * 1024);
      socket.on("data", (chunk) => {
        for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
          if (value.kind !== "connect") continue;
          socket.end(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "connected",
            connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da53",
            resumed: false,
            state: "ready",
            ...rejection,
          }, 1024 * 1024));
        }
      });
    });

    await expect(AgentTabClient.connect({ endpoint, capabilityStore: store })).rejects.toThrow(
      "AgentTab rejected the stored resume capability; remove that client state only when starting a new task is intended",
    );
    expect(connections).toBe(1);
    expect(await store.load()).toBe(capability);
  });
}

test("treats a non-string resume_rejection as an invalid connection acknowledgement", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "agenttab-sdk-state-"));
  roots.push(stateDir);
  const store = createResumeCapabilityStore("mcp", { scope: "invalid-rejection", stateDir });
  const capability = "a".repeat(32);
  await store.save(capability);
  let connections = 0;
  const endpoint = await listen((socket) => {
    connections += 1;
    socket.on("error", () => {});
    const decoder = new FrameDecoder(1024 * 1024);
    socket.on("data", (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind !== "connect") continue;
        socket.end(encodeFrame({
          protocol: "agenttab.rpc",
          version: 1,
          kind: "connected",
          connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da54",
          resumed: false,
          state: "ready",
          resume_rejection: 1,
        }, 1024 * 1024));
      }
    });
  });

  await expect(AgentTabClient.connect({ endpoint, capabilityStore: store })).rejects.toThrow(
    "AgentTab sent a response before connection negotiation completed",
  );
  expect(connections).toBe(1);
  expect(await store.load()).toBe(capability);
});

test("retries the active capability after a pending replacement is rejected", async () => {
  const activeCapability = "a".repeat(32);
  const pendingCapability = "b".repeat(32);
  const replacementCapability = "c".repeat(32);
  const attempted: string[] = [];
  let activated: string | undefined;
  let connectionIndex = 0;
  const endpoint = await listen((socket) => {
    const index = connectionIndex++;
    const decoder = new FrameDecoder(1024 * 1024);
    socket.on("data", (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind === "connect") {
          attempted.push(String(value.resume_capability));
          if (index === 0) {
            socket.end(encodeFrame({
              protocol: "agenttab.rpc",
              version: 1,
              kind: "connected",
              connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da41",
              resumed: false,
              state: "ready",
            }, 1024 * 1024));
          } else {
            socket.write(encodeFrame({
              protocol: "agenttab.rpc",
              version: 1,
              kind: "connected",
              connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da42",
              resumed: true,
              task_id: "018f22b2-4126-7c1a-8c31-3f45a783da43",
              resume_capability: replacementCapability,
              state: "ready",
            }, 1024 * 1024));
          }
        } else if (value.kind === "resume_confirm") {
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "resume_confirmed",
            connection_id: value.connection_id,
          }, 1024 * 1024));
        }
      }
    });
  });
  const store = {
    path: "memory",
    load: async () => activeCapability,
    loadPending: async () => pendingCapability,
    save: async () => undefined,
    prepareReplacement: async () => undefined,
    activateReplacement: async (capability: string) => { activated = capability; },
    clear: async () => undefined,
  };

  const client = await AgentTabClient.connect({ endpoint, capabilityStore: store });
  expect(attempted).toEqual([pendingCapability, activeCapability]);
  expect(activated).toBe(replacementCapability);
  client.close();
});

test("durably saves and confirms initial and resumed capability delivery", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "agenttab-sdk-state-"));
  roots.push(stateDir);
  const store = createResumeCapabilityStore("mcp", { scope: "conversation-1", stateDir });
  const initialCapability = "a".repeat(32);
  const replacementCapability = "b".repeat(32);
  let initialConfirmed = false;

  const firstEndpoint = await listen((socket) => {
    const decoder = new FrameDecoder(1024 * 1024);
    socket.on("data", async (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind === "connect") {
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "connected",
            connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da43",
            resumed: false,
            state: "ready",
          }, 1024 * 1024));
        } else if (value.kind === "resume_confirm") {
          initialConfirmed = value.resume_capability === initialCapability
            && await store.load() === initialCapability;
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "resume_confirmed",
            connection_id: value.connection_id,
          }, 1024 * 1024));
        } else {
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            request_id: value.request_id,
            ok: true,
            outcome: "completed",
            result: { task: "created" },
            task: {
              task_id: "018f22b2-4126-7c1a-8c31-3f45a783da44",
              resume_capability: initialCapability,
            },
          }, 1024 * 1024));
        }
      }
    });
  });
  const firstClient = await AgentTabClient.connect({ endpoint: firstEndpoint, capabilityStore: store });
  await expect(firstClient.call("browser_open", { mode: "create" })).resolves.toEqual({ task: "created" });
  expect(initialConfirmed).toBe(true);
  expect(await store.load()).toBe(initialCapability);
  firstClient.close();

  let resumedWith: unknown;
  let confirmed = false;
  const secondEndpoint = await listen((socket) => {
    const decoder = new FrameDecoder(1024 * 1024);
    socket.on("data", (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind === "connect") {
          resumedWith = value.resume_capability;
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "connected",
            connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da45",
            resumed: true,
            task_id: "018f22b2-4126-7c1a-8c31-3f45a783da44",
            resume_capability: replacementCapability,
            state: "ready",
          }, 1024 * 1024));
        } else if (value.kind === "resume_confirm") {
          confirmed = value.resume_capability === replacementCapability;
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "resume_confirmed",
            connection_id: value.connection_id,
          }, 1024 * 1024));
        }
      }
    });
  });
  const secondClient = await AgentTabClient.connect({ endpoint: secondEndpoint, capabilityStore: store });
  expect(resumedWith).toBe(initialCapability);
  expect(confirmed).toBe(true);
  expect(await store.load()).toBe(replacementCapability);
  expect(await store.loadPending()).toBeUndefined();
  if (process.platform !== "win32") expect(statSync(store.path).mode & 0o077).toBe(0);
  secondClient.close();
});

test("closeTask requests task cleanup and clears the durable capability", async () => {
  const capability = "c".repeat(32);
  const methods: unknown[] = [];
  let persisted: string | undefined;
  let clears = 0;
  const store = {
    path: "memory",
    load: async () => persisted,
    loadPending: async () => undefined,
    save: async (value: string) => { persisted = value; },
    prepareReplacement: async () => undefined,
    activateReplacement: async () => undefined,
    clear: async () => {
      clears += 1;
      persisted = undefined;
    },
  };
  const endpoint = await listen((socket) => {
    const decoder = new FrameDecoder(1024 * 1024);
    socket.on("data", (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind === "connect") {
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "connected",
            connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da48",
            resumed: false,
            state: "ready",
          }, 1024 * 1024));
        } else if (value.kind === "resume_confirm") {
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "resume_confirmed",
            connection_id: value.connection_id,
          }, 1024 * 1024));
        } else {
          methods.push(value.method);
          const createsTask = value.method === "browser_tabs";
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            request_id: value.request_id,
            ok: true,
            outcome: "completed",
            result: createsTask ? { tabs: [] } : { closed: true },
            ...(createsTask ? {
              task: {
                task_id: "018f22b2-4126-7c1a-8c31-3f45a783da49",
                resume_capability: capability,
              },
            } : {}),
          }, 1024 * 1024));
        }
      }
    });
  });

  const client = await AgentTabClient.connect({ endpoint, capabilityStore: store });
  await client.call("browser_tabs", {});
  expect(persisted).toBe(capability);

  await client.closeTask();

  expect(methods).toEqual(["browser_tabs", "agenttab.close"]);
  expect(clears).toBe(1);
  expect(persisted).toBeUndefined();
  expect(client.closed).toBe(true);
});

test("finishTask preserves resumability while deferred and closes after finalization", async () => {
  const capability = "f".repeat(32);
  const methods: unknown[] = [];
  let persisted: string | undefined;
  let clears = 0;
  let finishCalls = 0;
  const store = {
    path: "memory",
    load: async () => persisted,
    loadPending: async () => undefined,
    save: async (value: string) => { persisted = value; },
    prepareReplacement: async () => undefined,
    activateReplacement: async () => undefined,
    clear: async () => {
      clears += 1;
      persisted = undefined;
    },
  };
  const endpoint = await listen((socket) => {
    const decoder = new FrameDecoder(1024 * 1024);
    socket.on("data", (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind === "connect") {
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "connected",
            connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da48",
            resumed: false,
            state: "ready",
          }, 1024 * 1024));
        } else if (value.kind === "resume_confirm") {
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "resume_confirmed",
            connection_id: value.connection_id,
          }, 1024 * 1024));
        } else {
          methods.push(value.method);
          const createsTask = value.method === "browser_tabs";
          if (value.method === "agenttab.finish") finishCalls += 1;
          const finished = finishCalls > 1;
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            request_id: value.request_id,
            ok: true,
            outcome: finished ? "completed" : createsTask ? "completed" : "needs_user",
            result: createsTask
              ? { tabs: [] }
              : {
                finished,
                disposition: "auto",
                closed_tab_ids: finished ? [31] : [],
                retained_tab_ids: finished ? [] : [31],
                ...(finished ? {} : { deferred: "user_confirmation" }),
              },
            ...(createsTask ? {
              task: {
                task_id: "018f22b2-4126-7c1a-8c31-3f45a783da49",
                resume_capability: capability,
              },
            } : {}),
          }, 1024 * 1024));
        }
      }
    });
  });

  const client = await AgentTabClient.connect({ endpoint, capabilityStore: store });
  await client.call("browser_tabs", {});

  expect(await client.finishTask()).toMatchObject({
    finished: false,
    deferred: "user_confirmation",
  });
  expect(client.closed).toBe(false);
  expect(persisted).toBe(capability);

  expect(await client.finishTask({ disposition: "close" })).toMatchObject({
    finished: true,
    closed_tab_ids: [31],
  });
  expect(methods).toEqual(["browser_tabs", "agenttab.finish", "agenttab.finish"]);
  expect(clears).toBe(1);
  expect(persisted).toBeUndefined();
  expect(client.closed).toBe(true);
});

test("retains an unconfirmed initial capability after durable save failure", async () => {
  const capability = "i".repeat(32);
  const methods: unknown[] = [];
  let confirmations = 0;
  let saves = 0;
  let persisted: string | undefined;
  const store = {
    path: "memory",
    load: async () => persisted,
    loadPending: async () => undefined,
    save: async (value: string) => {
      saves += 1;
      if (saves === 1) throw new Error("fsync failed");
      persisted = value;
    },
    prepareReplacement: async () => undefined,
    activateReplacement: async () => undefined,
    clear: async () => undefined,
  };
  const endpoint = await listen((socket) => {
    const decoder = new FrameDecoder(1024 * 1024);
    socket.on("data", (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind === "connect") {
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "connected",
            connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da46",
            resumed: false,
            state: "ready",
          }, 1024 * 1024));
        } else if (value.kind === "resume_confirm") {
          confirmations += 1;
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "resume_confirmed",
            connection_id: value.connection_id,
          }, 1024 * 1024));
        } else {
          methods.push(value.method);
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            request_id: value.request_id,
            ok: true,
            outcome: "completed",
            result: { method: value.method },
            ...(methods.length === 1 ? {
              task: {
                task_id: "018f22b2-4126-7c1a-8c31-3f45a783da47",
                resume_capability: capability,
              },
            } : {}),
          }, 1024 * 1024));
        }
      }
    });
  });

  const client = await AgentTabClient.connect({ endpoint, capabilityStore: store });
  let failure: unknown;
  try {
    await client.call("browser_open", { mode: "create" });
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(AgentTabError);
  expect((failure as AgentTabError).code).toBe("capability_persistence_failed");
  expect(confirmations).toBe(0);
  expect(client.pendingResumeCapability).toBe(capability);
  expect(client.resumeCapability).toBeUndefined();

  await store.save(capability);
  await client.confirmResumeCapability();
  expect(confirmations).toBe(1);
  expect(client.resumeCapability).toBe(capability);
  expect(client.pendingResumeCapability).toBeUndefined();
  await expect(client.call("browser_tabs", {})).resolves.toEqual({ method: "browser_tabs" });
  expect(methods).toEqual(["browser_open", "browser_tabs"]);
  client.close();
});

test("published SDK dist completes durable resume confirmation", async () => {
  const publishedEntry = new URL("../dist/index.js", import.meta.url);
  const published = await import(publishedEntry.href);
  const stateDir = mkdtempSync(join(tmpdir(), "agenttab-sdk-dist-state-"));
  roots.push(stateDir);
  const store = published.createResumeCapabilityStore("mcp", {
    scope: "published-dist",
    stateDir,
  });
  const activeCapability = "g".repeat(32);
  const replacementCapability = "h".repeat(32);
  await store.save(activeCapability);
  let confirmed = false;
  const endpoint = await listen((socket) => {
    const decoder = new FrameDecoder(1024 * 1024);
    socket.on("data", (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind === "connect") {
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "connected",
            connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da47",
            resumed: true,
            task_id: "018f22b2-4126-7c1a-8c31-3f45a783da44",
            resume_capability: replacementCapability,
            state: "ready",
          }, 1024 * 1024));
        } else if (value.kind === "resume_confirm") {
          confirmed = value.resume_capability === replacementCapability;
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "resume_confirmed",
            connection_id: value.connection_id,
          }, 1024 * 1024));
        }
      }
    });
  });

  const client = await published.AgentTabClient.connect({
    endpoint,
    capabilityStore: store,
    connectTimeoutMs: 500,
  });
  expect(confirmed).toBe(true);
  expect(await store.load()).toBe(replacementCapability);
  expect(await store.loadPending()).toBeUndefined();
  client.close();
});

test("retains the active capability while a replacement is awaiting host confirmation", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "agenttab-sdk-state-"));
  roots.push(stateDir);
  const store = createResumeCapabilityStore("mcp", { scope: "conversation-2", stateDir });
  const active = "c".repeat(32);
  const candidate = "d".repeat(32);
  await store.save(active);
  await store.prepareReplacement(active, candidate);
  expect(await store.load()).toBe(active);
  expect(await store.loadPending()).toBe(candidate);
  await store.activateReplacement(candidate);
  expect(await store.load()).toBe(candidate);
  expect(await store.loadPending()).toBeUndefined();
});

test("does not confirm a replacement when durable staging fails", async () => {
  let confirmations = 0;
  const endpoint = await listen((socket) => {
    const decoder = new FrameDecoder(1024 * 1024);
    socket.on("data", (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind === "connect") {
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "connected",
            connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da46",
            resumed: true,
            task_id: "018f22b2-4126-7c1a-8c31-3f45a783da44",
            resume_capability: "f".repeat(32),
            state: "ready",
          }, 1024 * 1024));
        } else if (value.kind === "resume_confirm") {
          confirmations += 1;
        }
      }
    });
  });
  const store = {
    path: "memory",
    load: async () => "e".repeat(32),
    loadPending: async () => undefined,
    save: async () => undefined,
    prepareReplacement: async () => { throw new Error("fsync failed"); },
    activateReplacement: async () => undefined,
    clear: async () => undefined,
  };
  await expect(AgentTabClient.connect({ endpoint, capabilityStore: store })).rejects.toThrow("fsync failed");
  expect(confirmations).toBe(0);
});

test("retries transient connection errors during host reload and resumes task", async () => {
  const root = mkdtempSync(join(tmpdir(), "agenttab-sdk-"));
  roots.push(root);
  const endpoint = join(root, "agenttab.sock");
  const store = {
    path: "memory",
    load: async () => "a".repeat(32),
    loadPending: async () => undefined,
    save: async () => undefined,
    prepareReplacement: async () => undefined,
    activateReplacement: async () => undefined,
    clear: async () => undefined,
  };

  const events: string[] = [];
  const server = createServer((socket) => {
    socket.on("error", () => {});
    const decoder = new FrameDecoder();
    socket.on("data", (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind === "connect") {
          events.push("handshake");
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "connected",
            connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da99",
            resumed: true,
            task_id: "018f22b2-4126-7c1a-8c31-3f45a783da44",
            resume_capability: "b".repeat(32),
            state: "ready",
          }, 1024 * 1024));
        } else if (value.kind === "resume_confirm") {
          socket.write(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "resume_confirmed",
            connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da99",
          }, 1024 * 1024));
        }
      }
    });
  });
  servers.push(server);

  let firstFailure: (Error & { code?: string }) | undefined;
  let connectionAttempts = 0;
  const originalConnect = Socket.prototype.connect;
  let client: AgentTabClient | undefined;

  try {
    Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
      let first: unknown = args[0];
      if (Array.isArray(first)) {
        first = first[0];
      }
      let targetPath: string | undefined;
      if (typeof first === "string") {
        targetPath = first;
      } else if (first && typeof first === "object" && "path" in first) {
        const candidate = first.path;
        if (typeof candidate === "string") {
          targetPath = candidate;
        }
      }

      if (targetPath === endpoint) {
        connectionAttempts += 1;
        if (connectionAttempts === 1) {
          this.once("error", (err: Error & { code?: string }) => {
            firstFailure = err;
            const code = "code" in err && typeof err.code === "string" ? err.code : undefined;
            events.push(`failed:${code ?? err.message}`);
            server.listen(endpoint);
          });
        }
      }
      // Re-invoke original connect with preserved arguments
      const connectMethod = originalConnect as (this: Socket, ...connectArgs: unknown[]) => Socket;
      return connectMethod.apply(this, args);
    };

    client = await AgentTabClient.connect({
      endpoint,
      connectTimeoutMs: 1500,
      capabilityStore: store,
    });

    let firstFailureCode: string | undefined;
    if (firstFailure && typeof firstFailure === "object" && "code" in firstFailure) {
      const candidate = firstFailure.code;
      if (typeof candidate === "string") {
        firstFailureCode = candidate;
      }
    }

    expect(firstFailure).toBeDefined();
    expect(["ENOENT", "ECONNREFUSED"]).toContain(firstFailureCode ?? "");
    expect(connectionAttempts).toBeGreaterThanOrEqual(2);
    expect(events[0]).toMatch(/^failed:(ENOENT|ECONNREFUSED)$/);
    expect(events).toEqual([`failed:${firstFailureCode}`, "handshake"]);
    expect(client.connection.resumed).toBe(true);
    expect(client.connection.task_id).toBe("018f22b2-4126-7c1a-8c31-3f45a783da44");
    expect(client.closed).toBe(false);
  } finally {
    Socket.prototype.connect = originalConnect;
    client?.close();
  }
});

test("refuses unauthenticated fallback when stored resume capability is rejected by host", async () => {
  const endpoint = await listen((socket) => {
    socket.on("error", () => {});
    const decoder = new FrameDecoder();
    socket.on("data", (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind === "connect") {
          socket.end(encodeFrame({
            protocol: "agenttab.rpc",
            version: 1,
            kind: "connected",
            connection_id: "018f22b2-4126-7c1a-8c31-3f45a783da99",
            resumed: false,
            state: "ready",
          }, 1024 * 1024));
        }
      }
    });
  });
  const store = {
    path: "memory",
    load: async () => "a".repeat(32),
    loadPending: async () => undefined,
    save: async () => undefined,
    prepareReplacement: async () => undefined,
    activateReplacement: async () => undefined,
    clear: async () => undefined,
  };
  await expect(AgentTabClient.connect({ endpoint, capabilityStore: store })).rejects.toThrow(
    "AgentTab rejected the stored resume capability",
  );
});

test("does not replay connect after reset or close once handshake write is dispatched", async () => {
  let connectAttempts = 0;
  const endpoint = await listen((socket) => {
    socket.on("error", () => {});
    const decoder = new FrameDecoder();
    socket.on("data", (chunk) => {
      for (const value of decoder.push(chunk) as Array<Record<string, unknown>>) {
        if (value.kind === "connect") {
          connectAttempts += 1;
          socket.destroy();
        }
      }
    });
  });
  const store = {
    path: "memory",
    load: async () => "a".repeat(32),
    loadPending: async () => undefined,
    save: async () => undefined,
    prepareReplacement: async () => undefined,
    activateReplacement: async () => undefined,
    clear: async () => undefined,
  };
  await expect(AgentTabClient.connect({
    endpoint,
    connectTimeoutMs: 500,
    capabilityStore: store,
  })).rejects.toThrow();
  expect(connectAttempts).toBe(1);
});

describe("challenge types", () => {
  test("handoff accepts a challenge_cleared completion and results carry a typed challenge event", () => {
    const request: BrowserHandoffParams = {
      operation: "request",
      tab_id: 1,
      expected_page_revision: 1,
      prompt: "Complete the verification",
      completion: { kind: "challenge_cleared", value: "chl_3k9w2m7q8x1v5b0n4c6z" },
    };
    expect(resolveTransportTimeoutMs("browser_handoff", request)).toBe(
      DEFAULT_BROWSER_HANDOFF_TIMEOUT_MS + LONG_OPERATION_TRANSPORT_GRACE_MS,
    );
    const challenge: ChallengeEvent = {
      spec_version: 1,
      challenge_id: "chl_3k9w2m7q8x1v5b0n4c6z",
      tab_id: 1,
      page_revision: 1,
      first_page_revision: 1,
      first_detected_at_ms: 1,
      detected_at_ms: 2,
      page_origin: "https://example.test",
      vendor: "cloudflare",
      product: "challenge_page",
      kind: "interstitial",
      interaction: "automatic",
      state: "active",
      confidence: "high",
      surface: { scope: "document", visible: true },
      signals: ["cloudflare.challenge_page.title"],
      next: "wait",
      wait_budget_ms: 15_000,
      detector: { catalog_version: "2026.10.1", probe: "debugger" },
    };
    const result: ChallengeBearingResult = { status: "challenge_active", challenge };
    expect(result.challenge?.next).toBe("wait");
    expect(CHALLENGE_GUIDANCE.summary).toContain("challenge.next");
  });
});
