import assert from "node:assert/strict";
import test from "node:test";

import {
  deriveEdgeTokenKeyBytes,
  mintReadToken,
  verifyReadToken,
  type EdgeReadClaims,
} from "../src/index.ts";

// Canonical Go-verified golden vectors from server/service/edge_tokens_contract_test.go.
const GOLDEN_SECRETS_KEY = "golden-edge-secrets-key-v1";
const GOLDEN_DERIVED_HEX = "a0b80a8f530a1f6a328b8c084731e25e714a59dd73eaf963cb3e69dd97ac48e2";
const GOLDEN_DERIVED_B64 = "oLgKj1MKH2oyi4wIRzHiXnFKWd1z6vljyz5p3ZesSOI=";

const GOLDEN_NOW_SEC = 1_900_000_000;
const GOLDEN_NOW_MS = GOLDEN_NOW_SEC * 1000;

const GOLDEN_FULL_TOKEN =
  "gse1.eyJ2IjoxLCJzdWIiOiJ1c2VyX2FsaWNlIiwiYWNjdCI6ImFjbWUiLCJzbGMiOiJwYXltZW50Iiwic2lkIjoic2xpY2VfYWNtZV9wYXltZW50IiwiY2lkIjoiY210XzAxIiwicnRpZCI6InNoYTI1NjoxMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExIiwia2luZCI6ImJsb2JzIiwib2JqcyI6WyJzaGEyNTY6MjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMiIsInNoYTI1NjphYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhIl0sImlhdCI6MTkwMDAwMDAwMCwiZXhwIjoxOTAwMDAwNjAwfQ.7Wix2VgPS89c4MjI1a27fku01lQ7XRuLTTz1rCyz6gQ";

const GOLDEN_MINIMAL_TOKEN =
  "gse1.eyJ2IjoxLCJhY2N0IjoiYWNtZSIsInNpZCI6InNsaWNlX2FjbWVfcGF5bWVudCIsImtpbmQiOiJhbGwiLCJpYXQiOjE5MDAwMDAwMDAsImV4cCI6MTkwMDAwMDMwMH0.jqowAbZTaq3bpwjmqPD-XRC8FJlQ57EGBp1PXprfd2k";

test("deriveEdgeTokenKeyBytes matches Go service.DeriveEdgeTokenKey byte-for-byte", async () => {
  const derived = await deriveEdgeTokenKeyBytes(GOLDEN_SECRETS_KEY);
  assert.ok(derived);
  assert.equal(derived.byteLength, 32);

  const hex = [...derived].map((b) => b.toString(16).padStart(2, "0")).join("");
  const b64 = Buffer.from(derived).toString("base64");
  assert.equal(hex, GOLDEN_DERIVED_HEX);
  assert.equal(b64, GOLDEN_DERIVED_B64);
});

test("full Go-signed gse1 capability token verifies with SECRETS_KEY and EDGE_TOKEN_KEY_B64 and round-trips byte-identically", async () => {
  const derived = (await deriveEdgeTokenKeyBytes(GOLDEN_SECRETS_KEY))!;

  const expectedClaims: EdgeReadClaims = {
    v: 1,
    sub: "user_alice",
    acct: "acme",
    slc: "payment",
    sid: "slice_acme_payment",
    cid: "cmt_01",
    rtid: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
    kind: "blobs",
    objs: [
      "sha256:2222222222222222222222222222222222222222222222222222222222222222",
      "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ],
    iat: GOLDEN_NOW_SEC,
    exp: GOLDEN_NOW_SEC + 600,
  };

  // TS minting produces the exact same token string as Go.
  assert.equal(await mintReadToken(derived, expectedClaims), GOLDEN_FULL_TOKEN);

  // Verifies via SECRETS_KEY derivation.
  const viaSecrets = await verifyReadToken(
    { ORIGIN_URL: "https://origin.test", SECRETS_KEY: GOLDEN_SECRETS_KEY },
    GOLDEN_FULL_TOKEN,
    GOLDEN_NOW_MS + 30_000,
  );
  assert.equal(viaSecrets.ok, true);
  if (viaSecrets.ok) {
    assert.deepEqual(viaSecrets.claims, expectedClaims);
  }

  // Verifies via raw EDGE_TOKEN_KEY_B64.
  const viaB64 = await verifyReadToken(
    { ORIGIN_URL: "https://origin.test", EDGE_TOKEN_KEY_B64: GOLDEN_DERIVED_B64 },
    GOLDEN_FULL_TOKEN,
    GOLDEN_NOW_MS + 30_000,
  );
  assert.equal(viaB64.ok, true);
  if (viaB64.ok) {
    assert.deepEqual(viaB64.claims, expectedClaims);
  }

  // Rejects at/after exp and rejects tampered signature.
  const expired = await verifyReadToken(
    { ORIGIN_URL: "https://origin.test", SECRETS_KEY: GOLDEN_SECRETS_KEY },
    GOLDEN_FULL_TOKEN,
    (GOLDEN_NOW_SEC + 600) * 1000,
  );
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.status, 401);

  const parts = GOLDEN_FULL_TOKEN.split(".");
  const tamperedSig = (parts[2][0] === "A" ? "B" : "A") + parts[2].slice(1);
  const tampered = `${parts[0]}.${parts[1]}.${tamperedSig}`;
  const badSig = await verifyReadToken(
    { ORIGIN_URL: "https://origin.test", SECRETS_KEY: GOLDEN_SECRETS_KEY },
    tampered,
    GOLDEN_NOW_MS,
  );
  assert.equal(badSig.ok, false);
  if (!badSig.ok) assert.equal(badSig.status, 401);
});

test("minimal Go-signed gse1 capability token verifies and round-trips byte-identically", async () => {
  const derived = (await deriveEdgeTokenKeyBytes(GOLDEN_SECRETS_KEY))!;

  const minimalClaims: EdgeReadClaims = {
    v: 1,
    acct: "acme",
    sid: "slice_acme_payment",
    kind: "all",
    iat: GOLDEN_NOW_SEC,
    exp: GOLDEN_NOW_SEC + 300,
  };

  assert.equal(await mintReadToken(derived, minimalClaims), GOLDEN_MINIMAL_TOKEN);

  for (const env of [
    { ORIGIN_URL: "https://origin.test", SECRETS_KEY: GOLDEN_SECRETS_KEY },
    { ORIGIN_URL: "https://origin.test", EDGE_TOKEN_KEY_B64: GOLDEN_DERIVED_B64 },
  ]) {
    const res = await verifyReadToken(env, GOLDEN_MINIMAL_TOKEN, GOLDEN_NOW_MS + 10_000);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.deepEqual(res.claims, minimalClaims);
    }
  }
});
