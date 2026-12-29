// Scale-to-zero Scheduler Alarm state machine (docs/design/34_workflows_and_checks.md §3.3, H26).
// Mirrors Go's server/internal/workflows/scheduler.go AlarmCoordinator byte-for-byte:
//   1. POST /alarm/pending  -> monotonic pending_seq, alarm_gen++, pending hold with hold_until
//   2. Writer commits DB tx (inserting pending_seq='committed' under watermark lock)
//   3. POST /alarm/resolve  -> clears pending hold; if committed, alarm_gen++ and armedWakeAt = min(...)
//   4. DO alarm()           -> snapshots observedGen + expiredSeqs + minActiveSeq,
//                              POSTs /internal/scheduler-tick, reconciles with CAS on alarm_gen,
//                              NEVER disarms while pendingHolds is non-empty, and disarms to zero
//                              idle DB queries ONLY when armedWakeAt == null && pendingHolds empty.

export interface PendingHold {
  pendingSeq: number;
  wakeAtMs: number;
  holdUntilMs: number;
}

export interface SchedulerAlarmState {
  nextPendingSeq: number;
  alarmGen: number;
  armedWakeAtMs: number | null;
  pendingHolds: Record<string, PendingHold>;
}

export interface TickRequestPayload {
  expired_seqs: number[];
  min_active_seq: number;
  ts: number;
}

export interface TickResponsePayload {
  next_wake_at_ms: number | null;
  fenced_seqs: number[];
}

export const DEFAULT_HOLD_MS = 30_000;
export const MIN_HOLD_MS = 1_000;
export const MAX_HOLD_MS = 300_000;
export const DEFAULT_RETRY_BACKOFF_MS = 5_000;

export function emptyAlarmState(): SchedulerAlarmState {
  return {
    nextPendingSeq: 0,
    alarmGen: 0,
    armedWakeAtMs: null,
    pendingHolds: {},
  };
}

export function cloneAlarmState(state: SchedulerAlarmState): SchedulerAlarmState {
  const pendingHolds: Record<string, PendingHold> = {};
  for (const [k, v] of Object.entries(state.pendingHolds)) {
    pendingHolds[k] = { ...v };
  }
  return {
    nextPendingSeq: state.nextPendingSeq,
    alarmGen: state.alarmGen,
    armedWakeAtMs: state.armedWakeAtMs,
    pendingHolds,
  };
}

export function clampHoldMs(holdMs?: number): number {
  if (typeof holdMs !== "number" || !Number.isFinite(holdMs) || holdMs <= 0) {
    return DEFAULT_HOLD_MS;
  }
  return Math.max(MIN_HOLD_MS, Math.min(MAX_HOLD_MS, Math.floor(holdMs)));
}

export function computeNextAlarmMs(state: SchedulerAlarmState): number | null {
  let earliest: number | null = null;
  const consider = (ts: number) => {
    if (!Number.isFinite(ts)) return;
    if (earliest === null || ts < earliest) {
      earliest = ts;
    }
  };
  if (state.armedWakeAtMs !== null) {
    consider(state.armedWakeAtMs);
  }
  for (const hold of Object.values(state.pendingHolds)) {
    consider(hold.wakeAtMs);
    consider(hold.holdUntilMs);
  }
  return earliest;
}

export function seedNextPendingSeq(state: SchedulerAlarmState, floorSeq: number): SchedulerAlarmState {
  const next = cloneAlarmState(state);
  if (Number.isInteger(floorSeq) && floorSeq > next.nextPendingSeq) {
    next.nextPendingSeq = floorSeq;
  }
  return next;
}

export function applyPreArm(
  state: SchedulerAlarmState,
  wakeAtMs: number,
  nowMs: number,
  holdMs?: number,
): { state: SchedulerAlarmState; pendingSeq: number; alarmGen: number; nextAlarmMs: number | null } {
  const next = cloneAlarmState(state);
  const clampedHold = clampHoldMs(holdMs);
  next.nextPendingSeq += 1;
  next.alarmGen += 1;
  const seq = next.nextPendingSeq;
  next.pendingHolds[String(seq)] = {
    pendingSeq: seq,
    wakeAtMs: Math.floor(wakeAtMs),
    holdUntilMs: Math.floor(nowMs) + clampedHold,
  };
  return {
    state: next,
    pendingSeq: seq,
    alarmGen: next.alarmGen,
    nextAlarmMs: computeNextAlarmMs(next),
  };
}

export function applyResolve(
  state: SchedulerAlarmState,
  pendingSeq: number,
  committed: boolean,
  wakeAtMs?: number | null,
): { state: SchedulerAlarmState; alarmGen: number; nextAlarmMs: number | null } {
  const next = cloneAlarmState(state);
  delete next.pendingHolds[String(pendingSeq)];
  if (committed && typeof wakeAtMs === "number" && Number.isFinite(wakeAtMs)) {
    next.alarmGen += 1;
    const w = Math.floor(wakeAtMs);
    next.armedWakeAtMs = next.armedWakeAtMs === null ? w : Math.min(next.armedWakeAtMs, w);
  }
  return {
    state: next,
    alarmGen: next.alarmGen,
    nextAlarmMs: computeNextAlarmMs(next),
  };
}

export function snapshotForTick(
  state: SchedulerAlarmState,
  nowMs: number,
): { observedGen: number; payload: TickRequestPayload } {
  const expiredSeqs: number[] = [];
  let minActiveSeq = state.nextPendingSeq + 1;
  for (const hold of Object.values(state.pendingHolds)) {
    if (hold.holdUntilMs <= nowMs) {
      expiredSeqs.push(hold.pendingSeq);
    } else if (hold.pendingSeq < minActiveSeq) {
      minActiveSeq = hold.pendingSeq;
    }
  }
  expiredSeqs.sort((a, b) => a - b);
  return {
    observedGen: state.alarmGen,
    payload: {
      expired_seqs: expiredSeqs,
      min_active_seq: minActiveSeq,
      ts: Math.floor(nowMs / 1000),
    },
  };
}

// Reconcile server tick response against CURRENT state (which may have been
// mutated by interleaved /alarm/pending or /alarm/resolve calls while fetch() was in flight).
export function reconcileTickResponse(
  currentState: SchedulerAlarmState,
  observedGen: number,
  resp: TickResponsePayload,
): { state: SchedulerAlarmState; nextAlarmMs: number | null } {
  const next = cloneAlarmState(currentState);
  for (const seq of resp.fenced_seqs ?? []) {
    delete next.pendingHolds[String(seq)];
  }
  const respWake =
    typeof resp.next_wake_at_ms === "number" && Number.isFinite(resp.next_wake_at_ms)
      ? Math.floor(resp.next_wake_at_ms)
      : null;

  if (next.alarmGen === observedGen) {
    next.armedWakeAtMs = respWake;
  } else if (respWake !== null) {
    next.armedWakeAtMs = next.armedWakeAtMs === null ? respWake : Math.min(next.armedWakeAtMs, respWake);
  }

  return {
    state: next,
    nextAlarmMs: computeNextAlarmMs(next),
  };
}

export function parseTickResponse(raw: unknown): TickResponsePayload | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as { next_wake_at_ms?: unknown; fenced_seqs?: unknown };
  let nextWake: number | null = null;
  if (rec.next_wake_at_ms !== undefined && rec.next_wake_at_ms !== null) {
    if (typeof rec.next_wake_at_ms !== "number" || !Number.isFinite(rec.next_wake_at_ms)) {
      return null;
    }
    nextWake = Math.floor(rec.next_wake_at_ms);
  }
  const fencedSeqs: number[] = [];
  if (rec.fenced_seqs !== undefined) {
    if (!Array.isArray(rec.fenced_seqs)) return null;
    for (const item of rec.fenced_seqs) {
      if (typeof item !== "number" || !Number.isInteger(item) || item <= 0) return null;
      fencedSeqs.push(item);
    }
  }
  return { next_wake_at_ms: nextWake, fenced_seqs: fencedSeqs };
}
