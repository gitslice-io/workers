import assert from "node:assert/strict";
import { test } from "node:test";

import { sign, validAlarmTimestamp, validRingBody, verifyAlarm } from "../src/auth.ts";
import {
  applyPreArm,
  applyResolve,
  computeNextAlarmMs,
  emptyAlarmState,
  parseTickResponse,
  reconcileTickResponse,
  seedNextPendingSeq,
  snapshotForTick,
} from "../src/scheduler_alarm.ts";

test("alarm signature verification and capacity-aware eligible_queued ring parsing", async () => {
  const body = JSON.stringify({ wake_at_ms: 1_700_000_005_000, ts: 1_700_000_000 });
  const sig = await sign("secret", "alarm", body);
  assert.equal(await verifyAlarm("secret", body, sig), true);
  assert.equal(await verifyAlarm("wrong", body, sig), false);
  assert.equal(validAlarmTimestamp(1_700_000_000, 1_700_000_030_000), true);
  assert.equal(validAlarmTimestamp(1_700_000_000, 1_700_000_090_000), false);

  const nowMs = 1_700_000_000_000;
  const nowS = nowMs / 1000;
  assert.deepEqual(
    validRingBody(JSON.stringify({ runner_id: "runner_1", eligible_queued: 2, queued: 9, ts: nowS }), nowMs),
    { daemonId: "runner_1", queued: 2 },
  );
  assert.deepEqual(
    validRingBody(JSON.stringify({ runner_id: "runner_1", eligible_queued: 0, queued: 5, ts: nowS }), nowMs),
    { daemonId: "runner_1", queued: 0 },
  );
});

test("interleaving 1: early tick after /alarm/pending before DB commit cannot disarm", () => {
  const t0 = 1_700_000_000_000;
  let state = emptyAlarmState();
  const pre = applyPreArm(state, t0 + 10_000, t0, 30_000);
  state = pre.state;
  assert.equal(pre.pendingSeq, 1);
  assert.equal(pre.nextAlarmMs, t0 + 10_000);

  // Tick fires at t0 + 1s (hold_until is t0 + 30s -> NOT expired).
  const snap = snapshotForTick(state, t0 + 1_000);
  assert.deepEqual(snap.payload.expired_seqs, []);
  assert.equal(snap.payload.min_active_seq, 1);

  // Server DB scan sees no committed deadlines yet -> next_wake_at_ms = null.
  const rec = reconcileTickResponse(state, snap.observedGen, { next_wake_at_ms: null, fenced_seqs: [] });
  state = rec.state;
  assert.notEqual(rec.nextAlarmMs, null, "unexpired pending_hold must prevent disarm");
  assert.equal(rec.nextAlarmMs, t0 + 10_000);
});

test("interleaving 2: /alarm/resolve racing between tick DB scan and reconciliation is preserved by alarm_gen CAS", () => {
  const t0 = 1_700_000_000_000;
  let state = emptyAlarmState();
  const pre = applyPreArm(state, t0 + 5_000, t0, 30_000);
  state = pre.state;

  // Tick snapshots observedGen before writer resolves.
  const snap = snapshotForTick(state, t0 + 1_000);

  // Writer commits and calls /alarm/resolve while tick fetch() is in flight.
  const res = applyResolve(state, pre.pendingSeq, true, t0 + 5_000);
  state = res.state;
  assert.equal(state.alarmGen, snap.observedGen + 1);
  assert.equal(state.armedWakeAtMs, t0 + 5_000);

  // Stale tick returns next_wake_at_ms=null (it scanned DB before commit).
  const rec = reconcileTickResponse(state, snap.observedGen, { next_wake_at_ms: null, fenced_seqs: [] });
  assert.equal(rec.state.armedWakeAtMs, t0 + 5_000, "stale tick must NOT overwrite newer armedWakeAtMs");
  assert.equal(rec.nextAlarmMs, t0 + 5_000);
});

test("interleaving 3: expired stalled hold is fenced and removed; zero-idle disarms cleanly", () => {
  const t0 = 1_700_000_000_000;
  let state = seedNextPendingSeq(emptyAlarmState(), 100);
  const pre = applyPreArm(state, t0 + 120_000, t0, 30_000);
  state = pre.state;
  assert.equal(pre.pendingSeq, 101);
  assert.equal(pre.nextAlarmMs, t0 + 30_000); // holdUntilMs < wakeAtMs

  // Writer stalls past hold_until (t0 + 30s).
  const snap = snapshotForTick(state, t0 + 31_000);
  assert.deepEqual(snap.payload.expired_seqs, [101]);
  assert.equal(snap.payload.min_active_seq, 102);

  // Server fences seq 101 as aborted and returns no remaining deadlines.
  const rec = reconcileTickResponse(state, snap.observedGen, { next_wake_at_ms: null, fenced_seqs: [101] });
  assert.equal(rec.nextAlarmMs, null, "empty pendingHolds + null armedWakeAtMs must disarm completely");
  assert.equal(computeNextAlarmMs(rec.state), null);
});

test("parseTickResponse validates strict schema", () => {
  assert.deepEqual(parseTickResponse({ next_wake_at_ms: 12345, fenced_seqs: [1, 2] }), {
    next_wake_at_ms: 12345,
    fenced_seqs: [1, 2],
  });
  assert.deepEqual(parseTickResponse({ next_wake_at_ms: null, fenced_seqs: [] }), {
    next_wake_at_ms: null,
    fenced_seqs: [],
  });
  assert.equal(parseTickResponse({ next_wake_at_ms: "bad" }), null);
  assert.equal(parseTickResponse({ next_wake_at_ms: null, fenced_seqs: [0] }), null);
});
