import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { sign, validAlarmTimestamp, validRingBody, verifyAlarm, verifyRing, verifyToken } from "../src/auth.ts";

// Canonical Go-verified golden vectors from server/internal/doorbell/wire_contract_test.go.
const GOLDEN_SECRET = "golden-doorbell-secret-v1";
const GOLDEN_NOW_SEC = 1_900_000_000;
const GOLDEN_NOW_MS = GOLDEN_NOW_SEC * 1000;

describe("doorbell Go <-> TS wire-contract golden vectors", () => {
  it("verifies Go-signed gsdb1 daemon token byte-for-byte", async () => {
    const token =
      "gsdb1.runner_01.1900000000.023fd91235663ba1307e57cb9d9b705adf7cd9ec650b3a4f8b8eb10138ca3751";
    assert.equal(
      await sign(GOLDEN_SECRET, "doorbell-token", "runner_01", "1900000000"),
      "023fd91235663ba1307e57cb9d9b705adf7cd9ec650b3a4f8b8eb10138ca3751",
    );
    assert.equal(await verifyToken(GOLDEN_SECRET, token, GOLDEN_NOW_MS - 1_000), "runner_01");
    assert.equal(await verifyToken(GOLDEN_SECRET, token, GOLDEN_NOW_MS + 1_000), null);
    assert.equal(await verifyToken("wrong-secret", token, GOLDEN_NOW_MS - 1_000), null);
  });

  it("verifies Go-signed X-Gitslice-Doorbell-Signature for /ring", async () => {
    const body =
      '{"daemon_id":"runner_01","eligible_queued":3,"queued":3,"runner_id":"runner_01","ts":1900000000}';
    const expectedSig = "cd9a2a1751646fd31832904f81919b466acabe6f72e220ebb3ef5901fff705f1";

    assert.equal(await sign(GOLDEN_SECRET, "ring", body), expectedSig);
    assert.equal(await verifyRing(GOLDEN_SECRET, body, expectedSig), true);
    assert.equal(await verifyRing(GOLDEN_SECRET, body, expectedSig.replace(/^c/, "d")), false);
    assert.deepEqual(validRingBody(body, GOLDEN_NOW_MS), { daemonId: "runner_01", queued: 3 });
  });

  it("verifies Go-signed X-Gitslice-Doorbell-Signature for /alarm/pending, /alarm/resolve, and /alarm/seed", async () => {
    const cases = [
      {
        name: "/alarm/pending",
        body: '{"hold_ms":30000,"ts":1900000000,"wake_at_ms":1900000060000}',
        sig: "9346a3393f3ddd447764e4a00d4c86f21e25a7fe91b1395ed076a32de198eb9a",
      },
      {
        name: "/alarm/resolve",
        body: '{"committed":true,"pending_seq":42,"ts":1900000000,"wake_at_ms":1900000060000}',
        sig: "f8deafb4fff057fffec0852333094ffd4224db73c0f82ad9143608a9a170d56e",
      },
      {
        name: "/alarm/seed",
        body: '{"floor_seq":100,"ts":1900000000}',
        sig: "a7f0fd6f04f8e65ae46d19986248ca071e204c66bdfead4e9f6c772f99763ca0",
      },
    ];

    for (const tc of cases) {
      assert.equal(await sign(GOLDEN_SECRET, "alarm", tc.body), tc.sig, tc.name);
      assert.equal(await verifyAlarm(GOLDEN_SECRET, tc.body, tc.sig), true, tc.name);
      assert.equal(await verifyRing(GOLDEN_SECRET, tc.body, tc.sig), false, `${tc.name} must not verify as ring`);
      const parsed = JSON.parse(tc.body) as { ts: number };
      assert.equal(validAlarmTimestamp(parsed.ts, GOLDEN_NOW_MS), true, tc.name);
    }
  });

  it("matches Go-verified X-Gitslice-Scheduler-Signature for scheduler-tick", async () => {
    const body = '{"expired_seqs":[3,7],"min_active_seq":8,"ts":1900000000}';
    const expectedSig = "ab1f7cde1c70e4bbb1713dab2d07d8c113e695a35c72c0a7a609832eaf7176e6";

    assert.equal(await sign(GOLDEN_SECRET, "scheduler-tick", body), expectedSig);
    assert.equal(await verifyAlarm(GOLDEN_SECRET, body, expectedSig), false);
    assert.equal(await verifyRing(GOLDEN_SECRET, body, expectedSig), false);
  });
});
