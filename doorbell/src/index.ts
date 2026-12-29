// The CI doorbell (design/32_ci_dispatch_on_cloudflare.md, layer 1). A
// detached CI daemon opens a WebSocket at /wait with its doorbell token, and
// the Gitslice server POSTs /ring when a check is queued for it; the daemon's
// Bell sends "wake" down every socket it holds, and the daemon connects to
// the server for its runs. Messages carry ids only: runs, specs and secrets
// travel between the daemon and the server as before.

import { Container } from "@cloudflare/containers";
import { DurableObject } from "cloudflare:workers";

import { sign, validAlarmTimestamp, validRingBody, verifyAlarm, verifyRing, verifyToken } from "./auth.ts";
import { evictOldestSockets, handleBellFrame, startRunnerPool } from "./runners.ts";
import {
  applyPreArm,
  applyResolve,
  computeNextAlarmMs,
  DEFAULT_RETRY_BACKOFF_MS,
  emptyAlarmState,
  parseTickResponse,
  reconcileTickResponse,
  seedNextPendingSeq,
  snapshotForTick,
  type SchedulerAlarmState,
} from "./scheduler_alarm.ts";

export interface Env {
  BELL: DurableObjectNamespace<Bell>;
  RUNNER: DurableObjectNamespace<Runner>;
  SCHEDULER_ALARM: DurableObjectNamespace<SchedulerAlarm>;
  DOORBELL_SECRET: string;
  // Cloudflare-hosted runners (design/32 layer 2).
  GITSLICE_SERVER_ADDR: string;
  // Optional HTTP endpoint for scale-to-zero scheduler ticks (POST /internal/scheduler-tick).
  SCHEDULER_TICK_URL?: string;
  RUNNER_DAEMON_ID: string;
  RUNNER_NAME: string;
  MAX_RUNNERS: string;
  RUNNER_TOKEN: string;
  RUNNER_SUBJECT: string;
}

// Hard ceiling on any single runner instance lifetime even if activity is renewed.
const MAX_RUNNER_MS = 2 * 60 * 60 * 1000;

// Runner is one Cloudflare-hosted CI runner (runner/): a container running a
// checks-only daemon that takes queued runs one at a time and exits once
// idle (gs runner start --idle-timeout). Its processes register as the
// daemon RUNNER_NAME of the RUNNER_TOKEN agent account.
export class Runner extends Container<Env> {
  // Default check timeout is 10m and the daemon exits after 90s idle; stop
  // idle or wedged standard-4 containers when the activity window expires.
  sleepAfter = "15m";
  enableInternet = true;

  async isRunning(): Promise<boolean> {
    const state = await this.getState();
    if (state.status !== "running" && state.status !== "healthy") return false;
    const startedAt = (await this.ctx.storage.get<number>("startedAt")) ?? 0;
    if (startedAt > 0 && Date.now() - startedAt > MAX_RUNNER_MS) {
      console.warn("stopping a runner that exceeded MAX_RUNNER_MS");
      await this.ctx.storage.delete("startedAt");
      await this.stop();
      return false;
    }
    return true;
  }

  // begin starts the runner unless it is running; it says whether it did.
  async begin(): Promise<boolean> {
    if (await this.isRunning()) return false;
    await this.ctx.storage.put("startedAt", Date.now());
    await this.start({
      envVars: {
        GITSLICE_SERVER_ADDR: this.env.GITSLICE_SERVER_ADDR,
        GITSLICE_RUNNER_TOKEN: this.env.RUNNER_TOKEN,
        GITSLICE_RUNNER_SUBJECT: this.env.RUNNER_SUBJECT,
        GITSLICE_RUNNER_NAME: this.env.RUNNER_NAME || "cf-ci",
      },
    });
    return true;
  }

  // Stop the container when its activity window expires so hung or idle
  // standard-4 VMs do not stay alive for hours.
  override async onActivityExpired(): Promise<void> {
    const startedAt = (await this.ctx.storage.get<number>("startedAt")) ?? 0;
    console.warn("stopping idle runner after activity expired", JSON.stringify({ ageMs: startedAt ? Date.now() - startedAt : 0 }));
    await this.ctx.storage.delete("startedAt");
    await this.stop();
  }

  override onStop(params: { exitCode?: number; reason?: string }): void {
    this.ctx.storage.delete("startedAt").catch(() => {});
    console.log("runner stopped", JSON.stringify(params));
  }
}

// startRunners checks all slots in parallel and starts up to queued runners,
// at most MAX_RUNNERS running, returning how many are running or starting.
async function startRunners(env: Env, queued: number): Promise<number> {
  const count = Math.max(1, Number(env.MAX_RUNNERS) || 1);
  const slots = Array.from({ length: count }, (_, i) => env.RUNNER.get(env.RUNNER.idFromName(`runner-${i}`)));
  return startRunnerPool(slots, queued);
}

// A ring for a daemon with no socket open waits this long for it.
const PENDING_FOR_MS = 60 * 60 * 1000;

// Bell holds one daemon's waiting sockets. It hibernates between rings:
// "ping" is answered without waking it.
export class Bell extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // fetch takes a daemon's WebSocket. A ring that came while it had none
  // open is delivered at once.
  async fetch(_request: Request): Promise<Response> {
    evictOldestSockets(this.ctx.getWebSockets());
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    const pending = await this.ctx.storage.get<number>("pending");
    if (pending !== undefined) {
      await this.ctx.storage.delete("pending");
      if (Date.now() - pending < PENDING_FOR_MS) server.send("wake");
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  // ring wakes every waiting socket and returns how many there were, or for
  // the runners' daemon starts runners for the queued runs. With none, the
  // ring waits for the daemon's next socket.
  async ring(daemon: string, queued: number): Promise<number> {
    if (daemon && daemon === this.env.RUNNER_DAEMON_ID) {
      return startRunners(this.env, queued);
    }
    let listening = 0;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send("wake");
        listening++;
      } catch {
        // closing already
      }
    }
    if (listening === 0) await this.ctx.storage.put("pending", Date.now());
    return listening;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    handleBellFrame(ws, message);
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // closed already
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, "websocket error");
    } catch {
      // closed already
    }
  }
}

const SCHEDULER_STATE_KEY = "scheduler_alarm_state_v1";

// SchedulerAlarm is the singleton Durable Object implementing the scale-to-zero
// monotonic-sequence, CAS-guarded two-phase deadline alarm protocol (H26).
export class SchedulerAlarm extends DurableObject<Env> {
  private async loadState(): Promise<SchedulerAlarmState> {
    const stored = await this.ctx.storage.get<SchedulerAlarmState>(SCHEDULER_STATE_KEY);
    return stored ?? emptyAlarmState();
  }

  private async saveAndSyncAlarm(state: SchedulerAlarmState): Promise<number | null> {
    await this.ctx.storage.put(SCHEDULER_STATE_KEY, state);
    const nextAlarmMs = computeNextAlarmMs(state);
    if (nextAlarmMs !== null) {
      await this.ctx.storage.setAlarm(Math.max(Date.now(), nextAlarmMs));
    } else {
      await this.ctx.storage.deleteAlarm();
    }
    return nextAlarmMs;
  }

  async seed(floorSeq: number): Promise<{ next_pending_seq: number }> {
    const next = seedNextPendingSeq(await this.loadState(), floorSeq);
    await this.ctx.storage.put(SCHEDULER_STATE_KEY, next);
    return { next_pending_seq: next.nextPendingSeq };
  }

  async preArm(wakeAtMs: number, holdMs?: number): Promise<{ pending_seq: number; alarm_gen: number; next_alarm_at_ms: number | null }> {
    const current = await this.loadState();
    const res = applyPreArm(current, wakeAtMs, Date.now(), holdMs);
    const nextAlarmMs = await this.saveAndSyncAlarm(res.state);
    return { pending_seq: res.pendingSeq, alarm_gen: res.alarmGen, next_alarm_at_ms: nextAlarmMs };
  }

  async resolve(pendingSeq: number, committed: boolean, wakeAtMs?: number | null): Promise<{ alarm_gen: number; next_alarm_at_ms: number | null }> {
    const current = await this.loadState();
    const res = applyResolve(current, pendingSeq, committed, wakeAtMs);
    const nextAlarmMs = await this.saveAndSyncAlarm(res.state);
    return { alarm_gen: res.alarmGen, next_alarm_at_ms: nextAlarmMs };
  }

  async status(): Promise<{
    next_pending_seq: number;
    alarm_gen: number;
    armed_wake_at_ms: number | null;
    pending_hold_count: number;
    next_alarm_at_ms: number | null;
  }> {
    const state = await this.loadState();
    return {
      next_pending_seq: state.nextPendingSeq,
      alarm_gen: state.alarmGen,
      armed_wake_at_ms: state.armedWakeAtMs,
      pending_hold_count: Object.keys(state.pendingHolds).length,
      next_alarm_at_ms: computeNextAlarmMs(state),
    };
  }

  private tickURL(): string {
    const explicit = (this.env.SCHEDULER_TICK_URL ?? "").trim();
    if (explicit) return explicit;
    const addr = (this.env.GITSLICE_SERVER_ADDR ?? "api.gitslice.io:443").trim();
    const host = addr.replace(/:443$/, "");
    return `https://${host}/internal/scheduler-tick`;
  }

  override async alarm(): Promise<void> {
    const nowMs = Date.now();
    const initial = await this.loadState();
    const { observedGen, payload } = snapshotForTick(initial, nowMs);
    const body = JSON.stringify(payload);
    const sig = await sign(this.env.DOORBELL_SECRET, "scheduler-tick", body);

    let tickResp;
    try {
      const res = await fetch(this.tickURL(), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gitslice-scheduler-signature": sig,
        },
        body,
      });
      if (!res.ok) {
        console.warn("scheduler tick failed", JSON.stringify({ status: res.status }));
        await this.ctx.storage.setAlarm(Date.now() + DEFAULT_RETRY_BACKOFF_MS);
        return;
      }
      tickResp = parseTickResponse(await res.json());
      if (!tickResp) {
        console.warn("scheduler tick returned invalid payload");
        await this.ctx.storage.setAlarm(Date.now() + DEFAULT_RETRY_BACKOFF_MS);
        return;
      }
    } catch (err) {
      console.warn("scheduler tick network error", String(err));
      await this.ctx.storage.setAlarm(Date.now() + DEFAULT_RETRY_BACKOFF_MS);
      return;
    }

    // Re-read current state after await fetch() so concurrent /pending or /resolve
    // mutations are preserved and CAS-reconciled against observedGen.
    const latest = await this.loadState();
    const reconciled = reconcileTickResponse(latest, observedGen, tickResp);
    await this.saveAndSyncAlarm(reconciled.state);
  }
}

function bearer(request: Request): string | null {
  const header = request.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : null;
}

async function handleAlarmRequest(request: Request, env: Env, pathname: string): Promise<Response> {
  const body = await request.text();
  if (!(await verifyAlarm(env.DOORBELL_SECRET, body, request.headers.get("x-gitslice-doorbell-signature")))) {
    return new Response("bad signature", { status: 401 });
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return new Response("invalid json", { status: 400 });
  }
  if (!validAlarmTimestamp(parsed.ts)) {
    return new Response("stale or missing timestamp", { status: 400 });
  }
  const alarm = env.SCHEDULER_ALARM.get(env.SCHEDULER_ALARM.idFromName("default"));
  if (pathname === "/alarm/pending") {
    if (typeof parsed.wake_at_ms !== "number" || !Number.isFinite(parsed.wake_at_ms) || parsed.wake_at_ms <= 0) {
      return new Response("invalid wake_at_ms", { status: 400 });
    }
    const holdMs = typeof parsed.hold_ms === "number" ? parsed.hold_ms : undefined;
    return Response.json(await alarm.preArm(parsed.wake_at_ms, holdMs));
  }
  if (pathname === "/alarm/resolve") {
    if (typeof parsed.pending_seq !== "number" || !Number.isInteger(parsed.pending_seq) || parsed.pending_seq <= 0) {
      return new Response("invalid pending_seq", { status: 400 });
    }
    const committed = Boolean(parsed.committed);
    const wakeAtMs = typeof parsed.wake_at_ms === "number" ? parsed.wake_at_ms : null;
    return Response.json(await alarm.resolve(parsed.pending_seq, committed, wakeAtMs));
  }
  if (pathname === "/alarm/seed") {
    if (typeof parsed.floor_seq !== "number" || !Number.isInteger(parsed.floor_seq) || parsed.floor_seq < 0) {
      return new Response("invalid floor_seq", { status: 400 });
    }
    return Response.json(await alarm.seed(parsed.floor_seq));
  }
  if (pathname === "/alarm/status") {
    return Response.json(await alarm.status());
  }
  return new Response("not found", { status: 404 });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/wait") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return new Response("expected a WebSocket", { status: 426 });
      }
      const daemon = await verifyToken(env.DOORBELL_SECRET, bearer(request));
      if (!daemon) return new Response("bad or expired doorbell token", { status: 401 });
      return env.BELL.get(env.BELL.idFromName(daemon)).fetch(request);
    }
    if (url.pathname === "/ring" && request.method === "POST") {
      const body = await request.text();
      if (!(await verifyRing(env.DOORBELL_SECRET, body, request.headers.get("x-gitslice-doorbell-signature")))) {
        return new Response("bad signature", { status: 401 });
      }
      const ring = validRingBody(body);
      if (!ring) {
        return new Response("stale or incomplete ring", { status: 400 });
      }
      const listening = await env.BELL.get(env.BELL.idFromName(ring.daemonId)).ring(ring.daemonId, ring.queued);
      return Response.json({ listening });
    }
    if (url.pathname.startsWith("/alarm/") && request.method === "POST") {
      return handleAlarmRequest(request, env, url.pathname);
    }
    if (url.pathname === "/") return new Response("Gitslice CI doorbell\n");
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
