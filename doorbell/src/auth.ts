// Signatures shared with the Go server (service/doorbell.go).

const encoder = new TextEncoder();
const MAX_CACHED_KEYS = 8;
const hmacKeys = new Map<string, Promise<CryptoKey>>();

export const MAX_RING_SKEW_S = 60;

function hmacKey(secret: string): Promise<CryptoKey> {
  let cached = hmacKeys.get(secret);
  if (!cached) {
    if (hmacKeys.size >= MAX_CACHED_KEYS) {
      const oldest = hmacKeys.keys().next().value;
      if (oldest !== undefined) hmacKeys.delete(oldest);
    }
    cached = crypto.subtle
      .importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
      .catch((err) => {
        hmacKeys.delete(secret);
        throw err;
      });
    hmacKeys.set(secret, cached);
  }
  return cached;
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// sign is HMAC-SHA256 of the purpose, then each part after a zero byte, in
// hex, as the server's Doorbell.mac.
export async function sign(secret: string, purpose: string, ...parts: string[]): Promise<string> {
  const key = await hmacKey(secret);
  const data = encoder.encode([purpose, ...parts].join("\0"));
  return hex(await crypto.subtle.sign("HMAC", key, data));
}

// sameString compares in constant time for equal lengths.
export function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// verifyToken checks a daemon's doorbell token
// (gsdb1.<daemon>.<expiry unix>.<mac>) and returns its daemon id, or null.
export async function verifyToken(secret: string, token: string | null, nowMs = Date.now()): Promise<string | null> {
  if (!secret || !token) return null;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "gsdb1" || !/^[A-Za-z0-9_-]+$/.test(parts[1]) || !/^\d+$/.test(parts[2])) {
    return null;
  }
  const [, daemon, exp, mac] = parts;
  if (Number(exp) * 1000 < nowMs) return null;
  return sameString(await sign(secret, "doorbell-token", daemon, exp), mac) ? daemon : null;
}

// verifyRing checks the server's signature on a POST /ring body.
export async function verifyRing(secret: string, body: string, signature: string | null): Promise<boolean> {
  if (!secret || !signature) return false;
  return sameString(await sign(secret, "ring", body), signature);
}

// verifyAlarm checks the server's signature on a POST /alarm/* body.
export async function verifyAlarm(secret: string, body: string, signature: string | null): Promise<boolean> {
  if (!secret || !signature) return false;
  return sameString(await sign(secret, "alarm", body), signature);
}

// validRingBody checks that a verified /ring JSON payload names a runner/daemon
// and carries a timestamp within MAX_RING_SKEW_S of nowMs.
// Prefers capacity-aware `eligible_queued` (H25) when present, falling back to `queued`.
export function validRingBody(body: string, nowMs = Date.now()): { daemonId: string; queued: number } | null {
  let msg: {
    daemon_id?: unknown;
    runner_id?: unknown;
    ts?: unknown;
    eligible_queued?: unknown;
    queued?: unknown;
  };
  try {
    msg = JSON.parse(body) as typeof msg;
  } catch {
    return null;
  }
  const rawID = typeof msg.runner_id === "string" && msg.runner_id ? msg.runner_id : msg.daemon_id;
  if (typeof rawID !== "string" || !rawID) return null;
  if (typeof msg.ts !== "number" || !Number.isFinite(msg.ts) || msg.ts <= 0) return null;
  if (Math.abs(nowMs / 1000 - msg.ts) > MAX_RING_SKEW_S) return null;
  const rawDemand = msg.eligible_queued !== undefined ? msg.eligible_queued : msg.queued;
  return { daemonId: rawID, queued: Math.max(0, Number(rawDemand) || 0) };
}

export function validAlarmTimestamp(ts: unknown, nowMs = Date.now()): boolean {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return false;
  return Math.abs(nowMs / 1000 - ts) <= MAX_RING_SKEW_S;
}
