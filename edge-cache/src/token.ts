// HMAC-SHA256 edge read capability token ("gse1.<payload>.<sig>") verification,
// key derivation, and immutable object ID / R2 storage key helpers.

import type { Env } from "./types.ts";

export type EdgeObjectKind = "all" | "blobs" | "trees";

export interface EdgeReadClaims {
  v: number;
  sub?: string;
  acct: string;
  slc?: string;
  sid: string;
  cid?: string;
  rtid?: string;
  kind: EdgeObjectKind;
  objs?: string[];
  iat: number;
  exp: number;
}

export type TokenVerifyResult =
  | { ok: true; claims: EdgeReadClaims }
  | { ok: false; status: 401 | 503; reason: string };

const TOKEN_PREFIX = "gse1";
const TOKEN_KEY_DOMAIN = "gitslice edge read tokens v1";
const MAX_TOKEN_PAYLOAD_BYTES = 32 * 1024;
const MAX_TOKEN_TTL_SEC = 15 * 60;
const MAX_CLOCK_SKEW_SEC = 60;
const MAX_ALLOWED_OBJECTS = 256;
const OBJECT_ID_RE = /^sha256:[0-9a-f]{64}$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const derivedKeyCache = new Map<string, Promise<CryptoKey>>();
const MAX_CACHED_KEYS = 8;

export function isValidObjectID(id: string): boolean {
  return OBJECT_ID_RE.test(id);
}

export function objectStorageKey(kind: "blobs" | "trees", id: string, prefix = ""): string {
  const hex = id.slice("sha256:".length);
  const shard = `${hex.slice(0, 2)}/${hex.slice(2, 4)}`;
  const rel =
    kind === "blobs"
      ? `blobs/sha256/${shard}/${hex}`
      : `trees/sha256/${shard}/${hex}.json`;
  const cleanPrefix = prefix.trim().replace(/^\/+|\/+$/g, "");
  return cleanPrefix ? `${cleanPrefix}/${rel}` : rel;
}

function decodeBase64Url(input: string): Uint8Array<ArrayBuffer> | null {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) {
    return null;
  }
  const padded = input + "=".repeat((4 - (input.length % 4)) % 4);
  const std = padded.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const bin = atob(std);
    const out = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function decodeBase64Flexible(input: string): Uint8Array<ArrayBuffer> | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function encodeBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

// Derive the exact same 32-byte HMAC-SHA256 subkey as Go's service.DeriveEdgeTokenKey.
export async function deriveEdgeTokenKeyBytes(secretsKey: string): Promise<Uint8Array<ArrayBuffer> | null> {
  const trimmed = secretsKey.trim();
  if (!trimmed) return null;
  const masterKey = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(trimmed),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const derived = await crypto.subtle.sign("HMAC", masterKey, textEncoder.encode(TOKEN_KEY_DOMAIN));
  return new Uint8Array(derived);
}

async function resolveVerifyKey(env: Env): Promise<CryptoKey | null> {
  const b64 = (env.EDGE_TOKEN_KEY_B64 ?? "").trim();
  const secrets = (env.SECRETS_KEY ?? "").trim();
  if (!b64 && !secrets) return null;

  const cacheKey = b64 ? `b64:${b64}` : `sec:${secrets}`;
  let cached = derivedKeyCache.get(cacheKey);
  if (!cached) {
    if (derivedKeyCache.size >= MAX_CACHED_KEYS) {
      const oldest = derivedKeyCache.keys().next().value;
      if (oldest !== undefined) derivedKeyCache.delete(oldest);
    }
    cached = (async () => {
      let rawKey: Uint8Array<ArrayBuffer> | null = null;
      if (b64) {
        rawKey = decodeBase64Flexible(b64);
      } else {
        rawKey = await deriveEdgeTokenKeyBytes(secrets);
      }
      if (!rawKey || rawKey.byteLength === 0) {
        throw new Error("invalid edge token signing key");
      }
      return crypto.subtle.importKey(
        "raw",
        rawKey,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["verify", "sign"],
      );
    })().catch((err) => {
      derivedKeyCache.delete(cacheKey);
      throw err;
    });
    derivedKeyCache.set(cacheKey, cached);
  }
  return cached;
}

export async function verifyReadToken(
  env: Env,
  token: string,
  nowMs = Date.now(),
): Promise<TokenVerifyResult> {
  const key = await resolveVerifyKey(env).catch(() => null);
  if (!key) {
    return { ok: false, status: 503, reason: "edge read token signing key is not configured" };
  }
  if (!token) {
    return { ok: false, status: 401, reason: "missing edge read token" };
  }

  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX || !parts[1] || !parts[2]) {
    return { ok: false, status: 401, reason: "invalid edge read token" };
  }
  // Reject oversized payloads before decoding.
  if (Math.ceil((parts[1].length * 3) / 4) > MAX_TOKEN_PAYLOAD_BYTES) {
    return { ok: false, status: 401, reason: "invalid edge read token" };
  }

  const sigBytes = decodeBase64Url(parts[2]);
  if (!sigBytes || sigBytes.byteLength !== 32) {
    return { ok: false, status: 401, reason: "invalid edge read token" };
  }

  const signingInput = `${parts[0]}.${parts[1]}`;
  const validSig = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes,
    textEncoder.encode(signingInput),
  );
  if (!validSig) {
    return { ok: false, status: 401, reason: "invalid edge read token" };
  }

  const payloadBytes = decodeBase64Url(parts[1]);
  if (!payloadBytes || payloadBytes.byteLength > MAX_TOKEN_PAYLOAD_BYTES) {
    return { ok: false, status: 401, reason: "invalid edge read token" };
  }

  let claims: EdgeReadClaims;
  try {
    claims = JSON.parse(textDecoder.decode(payloadBytes)) as EdgeReadClaims;
  } catch {
    return { ok: false, status: 401, reason: "invalid edge read token" };
  }

  if (
    claims.v !== 1 ||
    typeof claims.acct !== "string" ||
    !claims.acct.trim() ||
    typeof claims.sid !== "string" ||
    !claims.sid.trim() ||
    (claims.kind !== "all" && claims.kind !== "blobs" && claims.kind !== "trees") ||
    typeof claims.iat !== "number" ||
    typeof claims.exp !== "number" ||
    !Number.isFinite(claims.iat) ||
    !Number.isFinite(claims.exp) ||
    claims.iat <= 0 ||
    claims.exp <= claims.iat ||
    claims.exp - claims.iat > MAX_TOKEN_TTL_SEC
  ) {
    return { ok: false, status: 401, reason: "invalid edge read token" };
  }

  if (claims.objs !== undefined) {
    if (!Array.isArray(claims.objs) || claims.objs.length > MAX_ALLOWED_OBJECTS) {
      return { ok: false, status: 401, reason: "invalid edge read token" };
    }
    for (const id of claims.objs) {
      if (typeof id !== "string" || !isValidObjectID(id)) {
        return { ok: false, status: 401, reason: "invalid edge read token" };
      }
    }
  }

  const nowSec = Math.floor(nowMs / 1000);
  if (claims.iat > nowSec + MAX_CLOCK_SKEW_SEC) {
    return { ok: false, status: 401, reason: "invalid edge read token" };
  }
  if (nowSec >= claims.exp) {
    return { ok: false, status: 401, reason: "edge read token has expired" };
  }

  return { ok: true, claims };
}

// Helper for tests and tooling: signs a token in the exact gse1 format.
export async function mintReadToken(
  keyBytes: Uint8Array<ArrayBuffer>,
  claims: EdgeReadClaims,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const payload = encodeBase64Url(textEncoder.encode(JSON.stringify(claims)));
  const signingInput = `${TOKEN_PREFIX}.${payload}`;
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, textEncoder.encode(signingInput)));
  return `${signingInput}.${encodeBase64Url(sig)}`;
}

export function extractCapabilityToken(request: Request): string {
  const auth = request.headers.get("Authorization")?.trim() ?? "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return request.headers.get("X-Gitslice-Edge-Token")?.trim() ?? "";
}

export function claimsAllowKind(claims: EdgeReadClaims, kind: "blobs" | "trees"): boolean {
  return claims.kind === "all" || claims.kind === kind;
}

export function claimsAllowObjectID(claims: EdgeReadClaims, id: string): boolean {
  if (!claims.objs || claims.objs.length === 0) {
    return true;
  }
  return claims.objs.includes(id);
}
