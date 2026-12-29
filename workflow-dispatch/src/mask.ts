// Secret masking for bash container logs and error messages (defense-in-depth
// alongside the Go server's internal/secretmask).

import { PLACEHOLDER } from "./crypto.ts";

const MIN_SECRET_LEN = 4;

const SECRET_TOKEN_PATTERNS: readonly RegExp[] = [
  PLACEHOLDER,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bgstr_[A-Za-z0-9_-]{8,}\b/g,
  /\bgswr_[A-Za-z0-9_.-]{8,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];

function base64Encode(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

// expandVariants collects raw values, multi-line segments, base64, and
// URL-encoded variants of secrets (>= 4 chars), sorted longest-first so longer
// tokens mask before substrings.
export function expandSecretVariants(secretValues: readonly string[]): string[] {
  const seen = new Set<string>();
  const add = (s: string) => {
    if (s.length >= MIN_SECRET_LEN) {
      seen.add(s);
    }
  };
  for (const raw of secretValues) {
    if (!raw) continue;
    add(raw);
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length >= MIN_SECRET_LEN) {
        add(trimmed);
      }
    }
    if (raw.length >= MIN_SECRET_LEN) {
      add(base64Encode(raw));
      const encoded = encodeURIComponent(raw);
      if (encoded !== raw) {
        add(encoded);
      }
      try {
        const uriEncoded = encodeURI(raw);
        if (uriEncoded !== raw) {
          add(uriEncoded);
        }
      } catch {
        // ignore malformed surrogate sequences
      }
    }
  }
  return [...seen].sort((a, b) => b.length - a.length);
}

export function maskSecrets(text: string, variants: readonly string[], replacement = "***"): string {
  if (!text || variants.length === 0) return text;
  let out = text;
  for (const variant of variants) {
    if (out.includes(variant)) {
      out = out.split(variant).join(replacement);
    }
  }
  return out;
}

// redactSecretPatterns scrubs common credential, authorization, URL-credential,
// sensitive query-parameter, JSON secret field, and well-known token patterns
// as defense-in-depth for Worker diagnostic logs.
export function redactSecretPatterns(text: string, replacement = "[REDACTED]"): string {
  if (!text) return text;
  let out = text;
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${replacement}`);
  out = out.replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, `$1${replacement}:${replacement}@`);
  out = out.replace(
    /([?&](?:access_token|api_key|apikey|auth|authorization|client_secret|key|password|passwd|private_key|secret|sig|signature|token|x-amz-credential|x-amz-security-token|x-amz-signature|x-goog-signature)=)([^&#\s"'<>]+)/gi,
    `$1${replacement}`,
  );
  out = out.replace(
    /("(?:access_token|api_key|apikey|authorization|client_secret|password|passwd|private_key|secret|token)"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/gi,
    `$1${replacement}$3`,
  );
  return out;
}

export function sanitizeForLog(
  text: string,
  secretValues: readonly string[] = [],
  replacement = "[REDACTED]",
): string {
  if (!text) return text;
  const variants = expandSecretVariants(secretValues);
  return redactSecretPatterns(maskSecrets(text, variants, replacement), replacement);
}

// maskRpcPayload redacts secret variants from user-controlled text fields in
// automation bridge RPCs before persisting them to the server.
export function maskRpcPayload(
  method: string,
  body: Record<string, unknown>,
  variants: readonly string[],
  replacement = "***",
): Record<string, unknown> {
  if (variants.length === 0) return body;
  const out: Record<string, unknown> = { ...body };
  const maskField = (key: string) => {
    if (typeof out[key] === "string") {
      out[key] = maskSecrets(out[key] as string, variants, replacement);
    }
  };
  switch (method) {
    case "SetRunOutput":
      maskField("value");
      break;
    case "SetRunState":
      maskField("stateJson");
      break;
    case "SetRunDetailsUrl":
      maskField("detailsUrl");
      break;
    case "ReportCheck":
      maskField("summary");
      maskField("detailsUrl");
      if (Array.isArray(out.annotations)) {
        out.annotations = out.annotations.map((item) => {
          if (!item || typeof item !== "object") return item;
          const ann = { ...(item as Record<string, unknown>) };
          if (typeof ann.message === "string") {
            ann.message = maskSecrets(ann.message, variants, replacement);
          }
          if (typeof ann.title === "string") {
            ann.title = maskSecrets(ann.title, variants, replacement);
          }
          return ann;
        });
      }
      break;
  }
  return out;
}
