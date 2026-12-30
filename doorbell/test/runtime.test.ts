import assert from "node:assert/strict";
import http from "node:http";
import { register } from "node:module";
import { after, before, describe, it } from "node:test";

import { sign } from "../src/auth.ts";
import { DEFAULT_RETRY_BACKOFF_MS } from "../src/scheduler_alarm.ts";

// Register a faithful workerd shim for cloudflare:workers and @cloudflare/containers
// BEFORE dynamically importing ../src/index.ts so the real unmodified router and
// Durable Object classes (Bell, Runner, SchedulerAlarm) execute directly in Node 22.
const CF_SHIM_HOOK = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "cloudflare:workers") {
    return { url: "cf-doorbell-shim:workers", shortCircuit: true };
  }
  if (specifier === "@cloudflare/containers") {
    return { url: "cf-doorbell-shim:containers", shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
export async function load(url, context, nextLoad) {
  if (url === "cf-doorbell-shim:workers") {
    return {
      format: "module",
      shortCircuit: true,
      source: \`
        export class DurableObject {
          constructor(ctx, env) { this.ctx = ctx; this.env = env; }
          async alarm() {}
        }
        export class WorkerEntrypoint {
          constructor(ctx, env) { this.ctx = ctx; this.env = env; }
        }
      \`,
    };
  }
  if (url === "cf-doorbell-shim:containers") {
    return {
      format: "module",
      shortCircuit: true,
      source: \`
        export class Container {
          constructor(ctx, env) {
            this.ctx = ctx;
            this.env = env;
            this._status = "stopped";
            this._startCalls = [];
            this._stopCalls = 0;
          }
          async getState() { return { status: this._status }; }
          async start(opts) { this._status = "running"; this._startCalls.push(opts); }
          async stop() { this._status = "stopped"; this._stopCalls += 1; }
          async onActivityExpired() {}
          onStop() {}
        }
      \`,
    };
  }
  return nextLoad(url, context);
}
`;

register("data:text/javascript," + encodeURIComponent(CF_SHIM_HOOK));

interface FakeSocket {
  sent: string[];
  closed: { code?: number; reason?: string } | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

function makeSocket(): FakeSocket {
  const sock: FakeSocket = {
    sent: [],
    closed: null,
    send(data: string) {
      if (sock.closed) throw new Error("socket closed");
      sock.sent.push(data);
    },
    close(code?: number, reason?: string) {
      sock.closed = { code, reason };
    },
  };
  return sock;
}

class FakeWebSocketPair {
  0: FakeSocket;
  1: FakeSocket;
  constructor() {
    this[0] = makeSocket();
    this[1] = makeSocket();
  }
}

class FakeWebSocketRequestResponsePair {
  request: string;
  response: string;
  constructor(request: string, response: string) {
    this.request = request;
    this.response = response;
  }
}

// Persistent Durable Object storage backing a single DO id across restarts/evictions.
class PersistentDOStorage {
  private readonly data: Map<string, unknown>;
  alarmAtMs: number | null;
  alarmHistory: (number | null)[];

  constructor() {
    this.data = new Map();
    this.alarmAtMs = null;
    this.alarmHistory = [];
  }

  async get<T>(key: string): Promise<T | undefined> {
    if (!this.data.has(key)) return undefined;
    return structuredClone(this.data.get(key)) as T;
  }

  async put(key: string, value: unknown): Promise<void> {
    this.data.set(key, structuredClone(value));
  }

  async delete(key: string): Promise<boolean> {
    return this.data.delete(key);
  }

  async setAlarm(ts: number | Date): Promise<void> {
    const ms = ts instanceof Date ? ts.getTime() : ts;
    this.alarmAtMs = ms;
    this.alarmHistory.push(ms);
  }

  async deleteAlarm(): Promise<void> {
    this.alarmAtMs = null;
    this.alarmHistory.push(null);
  }
}

class FakeDOState {
  storage: PersistentDOStorage;
  autoResponse: FakeWebSocketRequestResponsePair | null;
  private sockets: FakeSocket[];

  constructor(storage: PersistentDOStorage) {
    this.storage = storage;
    this.autoResponse = null;
    this.sockets = [];
  }

  setWebSocketAutoResponse(pair: FakeWebSocketRequestResponsePair): void {
    this.autoResponse = pair;
  }

  acceptWebSocket(ws: FakeSocket): void {
    this.sockets.push(ws);
  }

  getWebSockets(): FakeSocket[] {
    return this.sockets.filter((s) => s.closed === null);
  }
}

interface DOInstance {
  ctx: FakeDOState;
  alarm(): Promise<void>;
}

class FakeDONamespace<T extends DOInstance> {
  private readonly ctor: new (ctx: FakeDOState, env: unknown) => T;
  private readonly getEnv: () => unknown;
  private readonly storages: Map<string, PersistentDOStorage>;
  private readonly instances: Map<string, T>;

  constructor(ctor: new (ctx: FakeDOState, env: unknown) => T, getEnv: () => unknown) {
    this.ctor = ctor;
    this.getEnv = getEnv;
    this.storages = new Map();
    this.instances = new Map();
  }

  idFromName(name: string): { name: string; toString(): string } {
    return { name, toString: () => name };
  }

  storageFor(name: string): PersistentDOStorage {
    let storage = this.storages.get(name);
    if (!storage) {
      storage = new PersistentDOStorage();
      this.storages.set(name, storage);
    }
    return storage;
  }

  get(id: { name: string }): T {
    let inst = this.instances.get(id.name);
    if (!inst) {
      const ctx = new FakeDOState(this.storageFor(id.name));
      inst = new this.ctor(ctx, this.getEnv());
      this.instances.set(id.name, inst);
    }
    return inst;
  }

  // Evict in-memory DO instance while preserving its persistent storage (simulates hibernation/restart).
  evict(name: string): void {
    this.instances.delete(name);
  }
}

interface DoorbellModule {
  Bell: new (ctx: FakeDOState, env: unknown) => DOInstance & {
    fetch(request: Request): Promise<Response & { webSocket?: FakeSocket }>;
    ring(daemon: string, queued: number): Promise<number>;
    webSocketMessage(ws: FakeSocket, message: string | ArrayBuffer): Promise<void>;
    webSocketClose(ws: FakeSocket, code: number, reason: string): Promise<void>;
    webSocketError(ws: FakeSocket): Promise<void>;
  };
  Runner: new (ctx: FakeDOState, env: unknown) => DOInstance & {
    isRunning(): Promise<boolean>;
    begin(): Promise<boolean>;
    _status: string;
  };
  SchedulerAlarm: new (ctx: FakeDOState, env: unknown) => DOInstance & {
    seed(floorSeq: number): Promise<{ next_pending_seq: number }>;
    preArm(wakeAtMs: number, holdMs?: number): Promise<{ pending_seq: number; alarm_gen: number; next_alarm_at_ms: number | null }>;
    resolve(pendingSeq: number, committed: boolean, wakeAtMs?: number | null): Promise<{ alarm_gen: number; next_alarm_at_ms: number | null }>;
    status(): Promise<{
      next_pending_seq: number;
      alarm_gen: number;
      armed_wake_at_ms: number | null;
      pending_hold_count: number;
      next_alarm_at_ms: number | null;
    }>;
  };
  default: {
    fetch(request: Request, env: unknown): Promise<Response & { webSocket?: FakeSocket }>;
  };
}

let doorbellMod: DoorbellModule;
const NativeResponse = globalThis.Response;
const origWebSocketPair = (globalThis as Record<string, unknown>).WebSocketPair;
const origWSRRPair = (globalThis as Record<string, unknown>).WebSocketRequestResponsePair;

class WorkerdResponse extends NativeResponse {
  constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: WebSocket | null }) {
    if (init?.status === 101) {
      super(null, { status: 200, headers: init.headers });
      Object.defineProperty(this, "status", { value: 101, enumerable: true, configurable: true });
      Object.defineProperty(this, "ok", { value: false, enumerable: true, configurable: true });
      Object.defineProperty(this, "webSocket", { value: init.webSocket ?? null, enumerable: true, configurable: true });
      return;
    }
    super(body, init);
  }
}

before(async () => {
  (globalThis as Record<string, unknown>).WebSocketPair = FakeWebSocketPair;
  (globalThis as Record<string, unknown>).WebSocketRequestResponsePair = FakeWebSocketRequestResponsePair;
  globalThis.Response = WorkerdResponse as unknown as typeof Response;
  doorbellMod = (await import("../src/index.ts")) as unknown as DoorbellModule;
});

after(() => {
  globalThis.Response = NativeResponse;
  if (origWebSocketPair === undefined) delete (globalThis as Record<string, unknown>).WebSocketPair;
  else (globalThis as Record<string, unknown>).WebSocketPair = origWebSocketPair;
  if (origWSRRPair === undefined) delete (globalThis as Record<string, unknown>).WebSocketRequestResponsePair;
  else (globalThis as Record<string, unknown>).WebSocketRequestResponsePair = origWSRRPair;
});

const SECRET = "doorbell-runtime-test-secret";

function makeTestEnv(overrides: Record<string, unknown> = {}) {
  const env: Record<string, unknown> = {
    DOORBELL_SECRET: SECRET,
    GITSLICE_SERVER_ADDR: "api.gitslice.io:443",
    SCHEDULER_TICK_URL: "https://origin.test/internal/scheduler-tick",
    RUNNER_DAEMON_ID: "agent_cf_pool",
    RUNNER_NAME: "cf-ci",
    MAX_RUNNERS: "2",
    RUNNER_TOKEN: "gsrt_test",
    RUNNER_SUBJECT: "agent_cf_pool",
    ...overrides,
  };
  const bellNs = new FakeDONamespace(doorbellMod.Bell, () => env);
  const runnerNs = new FakeDONamespace(doorbellMod.Runner, () => env);
  const alarmNs = new FakeDONamespace(doorbellMod.SchedulerAlarm, () => env);
  env.BELL = bellNs;
  env.RUNNER = runnerNs;
  env.SCHEDULER_ALARM = alarmNs;
  return { env, bellNs, runnerNs, alarmNs };
}

async function mintDaemonToken(daemon: string, expUnixSec = Math.floor(Date.now() / 1000) + 300): Promise<string> {
  const mac = await sign(SECRET, "doorbell-token", daemon, String(expUnixSec));
  return `gsdb1.${daemon}.${expUnixSec}.${mac}`;
}

async function signedPost(path: string, purpose: "ring" | "alarm", payload: Record<string, unknown>): Promise<Request> {
  const body = JSON.stringify(payload);
  const sig = await sign(SECRET, purpose, body);
  return new Request(`https://doorbell.gitslice.io${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-gitslice-doorbell-signature": sig,
    },
    body,
  });
}

describe("doorbell default.fetch() router and Bell DO runtime", () => {
  it("serves GET / and rejects unknown routes", async () => {
    const { env } = makeTestEnv();
    const root = await doorbellMod.default.fetch(new Request("https://doorbell.gitslice.io/"), env);
    assert.equal(root.status, 200);
    assert.equal(await root.text(), "Gitslice CI doorbell\n");

    const missing = await doorbellMod.default.fetch(new Request("https://doorbell.gitslice.io/nope"), env);
    assert.equal(missing.status, 404);

    const getAlarm = await doorbellMod.default.fetch(new Request("https://doorbell.gitslice.io/alarm/status"), env);
    assert.equal(getAlarm.status, 404);
  });

  it("enforces /wait WebSocket upgrade + bearer token and delivers pending rings on reconnect after DO eviction", async () => {
    const { env, bellNs } = makeTestEnv();

    // Missing Upgrade header -> 426.
    const noUpgrade = await doorbellMod.default.fetch(new Request("https://doorbell.gitslice.io/wait"), env);
    assert.equal(noUpgrade.status, 426);

    // Missing/bad/expired token -> 401.
    const noTok = await doorbellMod.default.fetch(
      new Request("https://doorbell.gitslice.io/wait", { headers: { upgrade: "websocket" } }),
      env,
    );
    assert.equal(noTok.status, 401);

    const expiredTok = await mintDaemonToken("agent_pending", Math.floor(Date.now() / 1000) - 10);
    const expiredRes = await doorbellMod.default.fetch(
      new Request("https://doorbell.gitslice.io/wait", {
        headers: { upgrade: "websocket", authorization: `Bearer ${expiredTok}` },
      }),
      env,
    );
    assert.equal(expiredRes.status, 401);

    // Bad /ring signature -> 401; stale /ring body -> 400.
    const badRing = await doorbellMod.default.fetch(
      new Request("https://doorbell.gitslice.io/ring", {
        method: "POST",
        headers: { "x-gitslice-doorbell-signature": "deadbeef" },
        body: JSON.stringify({ daemon_id: "agent_pending", ts: Math.floor(Date.now() / 1000), queued: 1 }),
      }),
      env,
    );
    assert.equal(badRing.status, 401);

    const staleRing = await doorbellMod.default.fetch(
      await signedPost("/ring", "ring", { daemon_id: "agent_pending", ts: Math.floor(Date.now() / 1000) - 120, queued: 1 }),
      env,
    );
    assert.equal(staleRing.status, 400);

    // 1. Ring while daemon has no socket open -> returns listening=0 and persists pending marker in Bell DO storage.
    const ringOffline = await doorbellMod.default.fetch(
      await signedPost("/ring", "ring", { daemon_id: "agent_pending", ts: Math.floor(Date.now() / 1000), queued: 2 }),
      env,
    );
    assert.equal(ringOffline.status, 200);
    assert.deepEqual(await ringOffline.json(), { listening: 0 });
    const storedPending = await bellNs.storageFor("agent_pending").get<number>("pending");
    assert.equal(typeof storedPending, "number");

    // 2. Evict Bell DO from memory (simulates hibernation/restart); reconnect via /wait must immediately deliver "wake".
    bellNs.evict("agent_pending");
    const validTok = await mintDaemonToken("agent_pending");
    const waitRes = await doorbellMod.default.fetch(
      new Request("https://doorbell.gitslice.io/wait", {
        headers: { upgrade: "websocket", authorization: `Bearer ${validTok}` },
      }),
      env,
    );
    assert.equal(waitRes.status, 101);
    assert.ok(waitRes.webSocket);
    const bellInst = bellNs.get(bellNs.idFromName("agent_pending"));
    assert.equal(bellInst.ctx.autoResponse?.request, "ping");
    assert.equal(bellInst.ctx.autoResponse?.response, "pong");
    const serverSockets = bellInst.ctx.getWebSockets();
    assert.equal(serverSockets.length, 1);
    assert.deepEqual(serverSockets[0].sent, ["wake"]);
    assert.equal(await bellNs.storageFor("agent_pending").get("pending"), undefined);

    // 3. Subsequent ring while connected delivers "wake" directly and reports listening=1.
    const ringLive = await doorbellMod.default.fetch(
      await signedPost("/ring", "ring", { daemon_id: "agent_pending", ts: Math.floor(Date.now() / 1000), queued: 1 }),
      env,
    );
    assert.equal(ringLive.status, 200);
    assert.deepEqual(await ringLive.json(), { listening: 1 });
    assert.deepEqual(serverSockets[0].sent, ["wake", "wake"]);

    // 4. WebSocket ping frame answered with pong; unexpected frame closes socket with 1008.
    await bellInst.webSocketMessage(serverSockets[0], "ping");
    assert.deepEqual(serverSockets[0].sent, ["wake", "wake", "pong"]);
    await bellInst.webSocketMessage(serverSockets[0], "bogus");
    assert.deepEqual(serverSockets[0].closed, { code: 1008, reason: "unexpected message" });

    // 5. Expired pending timestamp (> 1 hour) is cleared on reconnect without delivering stale "wake".
    await bellNs.storageFor("agent_pending").put("pending", Date.now() - 2 * 60 * 60 * 1000);
    const waitAfterExpired = await doorbellMod.default.fetch(
      new Request("https://doorbell.gitslice.io/wait", {
        headers: { upgrade: "websocket", authorization: `Bearer ${validTok}` },
      }),
      env,
    );
    assert.equal(waitAfterExpired.status, 101);
    assert.deepEqual(bellInst.ctx.getWebSockets()[0].sent, []);
    assert.equal(await bellNs.storageFor("agent_pending").get("pending"), undefined);
  });

  it("dispatches /ring for RUNNER_DAEMON_ID to the RUNNER container pool", async () => {
    const { env, runnerNs } = makeTestEnv({ MAX_RUNNERS: "2" });
    const ringRes = await doorbellMod.default.fetch(
      await signedPost("/ring", "ring", {
        runner_id: "agent_cf_pool",
        eligible_queued: 3,
        queued: 5,
        ts: Math.floor(Date.now() / 1000),
      }),
      env,
    );
    assert.equal(ringRes.status, 200);
    assert.deepEqual(await ringRes.json(), { listening: 2 });
    assert.equal(runnerNs.get(runnerNs.idFromName("runner-0"))._status, "running");
    assert.equal(runnerNs.get(runnerNs.idFromName("runner-1"))._status, "running");
  });
});

describe("doorbell /alarm/* router and SchedulerAlarm DO persistence + retry backoff", () => {
  it("validates signatures, timestamps, fields, and persists state across DO restart", async () => {
    const { env, alarmNs } = makeTestEnv();
    const nowSec = Math.floor(Date.now() / 1000);

    // Unauthenticated /alarm/status -> 401.
    const badSig = await doorbellMod.default.fetch(
      new Request("https://doorbell.gitslice.io/alarm/status", {
        method: "POST",
        body: JSON.stringify({ ts: nowSec }),
      }),
      env,
    );
    assert.equal(badSig.status, 401);

    // Malformed JSON with valid signature -> 400.
    const rawBad = "{not-json";
    const badJsonSig = await sign(SECRET, "alarm", rawBad);
    const badJson = await doorbellMod.default.fetch(
      new Request("https://doorbell.gitslice.io/alarm/status", {
        method: "POST",
        headers: { "x-gitslice-doorbell-signature": badJsonSig },
        body: rawBad,
      }),
      env,
    );
    assert.equal(badJson.status, 400);

    // Stale timestamp -> 400.
    const stale = await doorbellMod.default.fetch(
      await signedPost("/alarm/status", "alarm", { ts: nowSec - 120 }),
      env,
    );
    assert.equal(stale.status, 400);

    // Invalid fields -> 400; unknown /alarm/nope -> 404.
    const badPending = await doorbellMod.default.fetch(
      await signedPost("/alarm/pending", "alarm", { wake_at_ms: -5, ts: nowSec }),
      env,
    );
    assert.equal(badPending.status, 400);

    const badResolve = await doorbellMod.default.fetch(
      await signedPost("/alarm/resolve", "alarm", { pending_seq: 0, committed: true, ts: nowSec }),
      env,
    );
    assert.equal(badResolve.status, 400);

    const badSeed = await doorbellMod.default.fetch(
      await signedPost("/alarm/seed", "alarm", { floor_seq: -1, ts: nowSec }),
      env,
    );
    assert.equal(badSeed.status, 400);

    const unknownAlarm = await doorbellMod.default.fetch(
      await signedPost("/alarm/unknown", "alarm", { ts: nowSec }),
      env,
    );
    assert.equal(unknownAlarm.status, 404);

    // Seed -> pending -> status -> DO restart -> status -> resolve -> status.
    const seedRes = await doorbellMod.default.fetch(
      await signedPost("/alarm/seed", "alarm", { floor_seq: 40, ts: nowSec }),
      env,
    );
    assert.equal(seedRes.status, 200);
    assert.deepEqual(await seedRes.json(), { next_pending_seq: 40 });

    const wakeAtMs = Date.now() + 20_000;
    const preRes = await doorbellMod.default.fetch(
      await signedPost("/alarm/pending", "alarm", { wake_at_ms: wakeAtMs, hold_ms: 30_000, ts: nowSec }),
      env,
    );
    assert.equal(preRes.status, 200);
    const preJson = (await preRes.json()) as { pending_seq: number; alarm_gen: number; next_alarm_at_ms: number };
    assert.equal(preJson.pending_seq, 41);
    assert.equal(preJson.alarm_gen, 1);
    assert.equal(preJson.next_alarm_at_ms, wakeAtMs);
    assert.equal(alarmNs.storageFor("default").alarmAtMs, wakeAtMs);

    // Simulate Durable Object eviction & cold restart from storage.
    alarmNs.evict("default");
    const statusAfterRestart = await doorbellMod.default.fetch(
      await signedPost("/alarm/status", "alarm", { ts: nowSec }),
      env,
    );
    assert.equal(statusAfterRestart.status, 200);
    assert.deepEqual(await statusAfterRestart.json(), {
      next_pending_seq: 41,
      alarm_gen: 1,
      armed_wake_at_ms: null,
      pending_hold_count: 1,
      next_alarm_at_ms: wakeAtMs,
    });

    // Resolve commits wake_at_ms and clears pending hold.
    const resolvedWake = Date.now() + 15_000;
    const resolveRes = await doorbellMod.default.fetch(
      await signedPost("/alarm/resolve", "alarm", {
        pending_seq: 41,
        committed: true,
        wake_at_ms: resolvedWake,
        ts: nowSec,
      }),
      env,
    );
    assert.equal(resolveRes.status, 200);
    assert.deepEqual(await resolveRes.json(), { alarm_gen: 2, next_alarm_at_ms: resolvedWake });

    // Persist across another DO restart.
    alarmNs.evict("default");
    const finalStatus = await doorbellMod.default.fetch(
      await signedPost("/alarm/status", "alarm", { ts: nowSec }),
      env,
    );
    assert.deepEqual(await finalStatus.json(), {
      next_pending_seq: 41,
      alarm_gen: 2,
      armed_wake_at_ms: resolvedWake,
      pending_hold_count: 0,
      next_alarm_at_ms: resolvedWake,
    });
  });

  it("SchedulerAlarm.alarm() signs scheduler-tick, reconciles concurrent mutations, and retries on 5xx / invalid JSON / network error", async () => {
    const origFetch = globalThis.fetch;
    const origWarn = console.warn;
    console.warn = () => {};

    try {
      const { env, alarmNs } = makeTestEnv({ SCHEDULER_TICK_URL: "" });
      const nowSec = Math.floor(Date.now() / 1000);
      const wakeAtMs = Date.now() + 10_000;

      // Arm via router.
      const preRes = await doorbellMod.default.fetch(
        await signedPost("/alarm/pending", "alarm", { wake_at_ms: wakeAtMs, hold_ms: 30_000, ts: nowSec }),
        env,
      );
      const pre = (await preRes.json()) as { pending_seq: number };
      await doorbellMod.default.fetch(
        await signedPost("/alarm/resolve", "alarm", {
          pending_seq: pre.pending_seq,
          committed: true,
          wake_at_ms: wakeAtMs,
          ts: nowSec,
        }),
        env,
      );

      // 1. Non-2xx response schedules retry backoff (~DEFAULT_RETRY_BACKOFF_MS).
      let seenUrl = "";
      let seenSig = "";
      let seenBody = "";
      globalThis.fetch = async (input, init) => {
        seenUrl = String(input);
        seenSig = new Headers(init?.headers).get("x-gitslice-scheduler-signature") ?? "";
        seenBody = String(init?.body ?? "");
        return new Response("upstream error", { status: 503 });
      };
      const before503 = Date.now();
      await alarmNs.get(alarmNs.idFromName("default")).alarm();
      assert.equal(seenUrl, "https://api.gitslice.io/internal/scheduler-tick");
      assert.equal(seenSig, await sign(SECRET, "scheduler-tick", seenBody));
      const retryAfter503 = alarmNs.storageFor("default").alarmAtMs;
      assert.ok(retryAfter503 !== null && retryAfter503 >= before503 + DEFAULT_RETRY_BACKOFF_MS - 50);

      // 2. Invalid JSON body (parse throws) schedules retry backoff.
      globalThis.fetch = async () => new Response("not-valid-json", { status: 200 });
      const beforeBadJson = Date.now();
      await alarmNs.get(alarmNs.idFromName("default")).alarm();
      const retryAfterBadJson = alarmNs.storageFor("default").alarmAtMs;
      assert.ok(retryAfterBadJson !== null && retryAfterBadJson >= beforeBadJson + DEFAULT_RETRY_BACKOFF_MS - 50);

      // 3. Invalid tick schema schedules retry backoff.
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ next_wake_at_ms: "wrong-type", fenced_seqs: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      const beforeBadSchema = Date.now();
      await alarmNs.get(alarmNs.idFromName("default")).alarm();
      const retryAfterBadSchema = alarmNs.storageFor("default").alarmAtMs;
      assert.ok(retryAfterBadSchema !== null && retryAfterBadSchema >= beforeBadSchema + DEFAULT_RETRY_BACKOFF_MS - 50);

      // 4. Network error schedules retry backoff.
      globalThis.fetch = async () => {
        throw new TypeError("fetch failed: ECONNRESET");
      };
      const beforeNetErr = Date.now();
      await alarmNs.get(alarmNs.idFromName("default")).alarm();
      const retryAfterNetErr = alarmNs.storageFor("default").alarmAtMs;
      assert.ok(retryAfterNetErr !== null && retryAfterNetErr >= beforeNetErr + DEFAULT_RETRY_BACKOFF_MS - 50);

      // 5. Concurrent /alarm/pending arriving while alarm() fetch is in-flight is preserved by CAS.
      const concurrentWake = Date.now() + 25_000;
      globalThis.fetch = async () => {
        await doorbellMod.default.fetch(
          await signedPost("/alarm/pending", "alarm", {
            wake_at_ms: concurrentWake,
            hold_ms: 30_000,
            ts: Math.floor(Date.now() / 1000),
          }),
          env,
        );
        return new Response(JSON.stringify({ next_wake_at_ms: null, fenced_seqs: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };
      await alarmNs.get(alarmNs.idFromName("default")).alarm();
      const afterConcurrent = await alarmNs.get(alarmNs.idFromName("default")).status();
      assert.equal(afterConcurrent.pending_hold_count, 1);
      assert.notEqual(alarmNs.storageFor("default").alarmAtMs, null);

      // 6. Resolve concurrent hold as uncommitted and tick returning null -> disarms completely!
      await doorbellMod.default.fetch(
        await signedPost("/alarm/resolve", "alarm", {
          pending_seq: afterConcurrent.next_pending_seq,
          committed: false,
          ts: Math.floor(Date.now() / 1000),
        }),
        env,
      );
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ next_wake_at_ms: null, fenced_seqs: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      await alarmNs.get(alarmNs.idFromName("default")).alarm();
      const disarmedStatus = await alarmNs.get(alarmNs.idFromName("default")).status();
      assert.equal(disarmedStatus.armed_wake_at_ms, null);
      assert.equal(disarmedStatus.pending_hold_count, 0);
      assert.equal(alarmNs.storageFor("default").alarmAtMs, null);
    } finally {
      globalThis.fetch = origFetch;
      console.warn = origWarn;
    }
  });
});

describe("doorbell post-deploy smoke HTTP contract", () => {
  it("satisfies GET / (200) and unauthenticated POST /alarm/status (401) over loopback HTTP", async () => {
    const { env } = makeTestEnv();
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
      const webReq = new Request(`http://127.0.0.1${req.url ?? "/"}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      });
      const webRes = await doorbellMod.default.fetch(webReq, env);
      res.statusCode = webRes.status;
      webRes.headers.forEach((v, k) => res.setHeader(k, v));
      res.end(Buffer.from(await webRes.arrayBuffer()));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const rootRes = await fetch(`${baseUrl}/`);
      assert.equal(rootRes.status, 200);
      assert.match(await rootRes.text(), /Gitslice CI doorbell/);

      const alarmStatusRes = await fetch(`${baseUrl}/alarm/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(alarmStatusRes.status, 401);
    } finally {
      server.close();
    }
  });
});
