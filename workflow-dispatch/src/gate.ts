// What an automation script may reach (design/34_automations.md): https, to the hosts
// its trigger lists in network, by public DNS name.

import { openPlaceholders } from "./crypto.ts";
import { expandSecretVariants, maskSecrets, sanitizeForLog } from "./mask.ts";

const BLOCKED_HOST_SUFFIXES = ["localhost", "internal", "local", "home.arpa"];

// Hop-by-hop headers (RFC 9110 §7.6.1) and internal Cloudflare edge headers
// must not be forwarded upstream from interceptOutboundHttps / Gate; leaking
// them across an egress proxy can trigger upstream 400s or framing mismatches.
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function reservedHost(host: string): boolean {
  if (!host || !host.includes(".") || host.startsWith(".") || host.includes("..") || /\s/.test(host)) {
    return true;
  }
  for (const suffix of BLOCKED_HOST_SUFFIXES) {
    if (host === suffix || host.endsWith("." + suffix)) return true;
  }
  return false;
}

// hostAllowed matches a host against network entries: an exact name, or
// "*.example.com" for any name under example.com (not example.com itself).
// Loopback, internal/mDNS suffixes, single-label hosts, and IP literals are
// never allowed even if listed in network.
export function hostAllowed(host: string, network: readonly string[]): boolean {
  host = host.toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (reservedHost(host) || isAddress(host)) return false;
  for (const entry of network) {
    let e = entry.trim().toLowerCase();
    if (e.endsWith(".")) e = e.slice(0, -1);
    if (!e) continue;
    if (e.startsWith("*.")) {
      const base = e.slice(2);
      if (!base.includes(".") || reservedHost(base) || isAddress(base)) continue;
      if (host.endsWith("." + base) && host.length > base.length + 1) return true;
    } else if (host === e) {
      return true;
    }
  }
  return false;
}

// isAddress reports an IPv4/IPv6 literal (including shorthand, decimal, hex,
// or octal forms), which network never allows.
export function isAddress(host: string): boolean {
  if (!host) return false;
  if (host.startsWith("[") || host.endsWith("]") || host.includes(":")) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  const lastDot = host.lastIndexOf(".");
  const lastLabel = lastDot >= 0 ? host.slice(lastDot + 1) : host;
  if (/^\d+$/.test(lastLabel) || /^0x[0-9a-f]+$/i.test(lastLabel)) return true;
  return false;
}

// textual says whether a body is worth searching for placeholders.
export function textual(contentType: string | null): boolean {
  if (!contentType) return true;
  const t = contentType.toLowerCase();
  return t.startsWith("text/") || t.includes("json") || t.includes("x-www-form-urlencoded") || t.includes("xml");
}

export class GatePolicyError extends Error {}

export interface PreparedGateRequest {
  target: string;
  logTarget: string;
  method: string;
  headers: Headers;
  body: BodyInit | null;
  openedSecrets: string[];
}

export type GateRequestLike = Pick<Request, "url" | "method" | "headers" | "body" | "text">;

// prepareGateRequest validates outbound request URL policy both before and
// after expanding secret placeholders so secrets cannot rewrite URL scheme,
// credentials, or origin/authority.
export async function prepareGateRequest(
  request: GateRequestLike,
  key: CryptoKey,
  scope: string,
  network: readonly string[],
): Promise<PreparedGateRequest> {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    throw new GatePolicyError("invalid outbound URL");
  }
  if (url.protocol !== "https:") {
    throw new GatePolicyError(`automation scripts may only use https (${url.protocol})`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new GatePolicyError("automation scripts may not send URL credentials");
  }
  if (!hostAllowed(url.hostname, network)) {
    throw new GatePolicyError(`${url.hostname} is not in the automation's network`);
  }

  const logTarget = sanitizeGateUrl(`${url.origin}${url.pathname}`);
  const openedSecrets = new Set<string>();

  const target = await openPlaceholders(key, request.url, scope, undefined, openedSecrets);
  let finalUrl: URL;
  try {
    finalUrl = new URL(target);
  } catch {
    throw new GatePolicyError("secret placeholder produced an invalid URL");
  }
  if (finalUrl.protocol !== "https:") {
    throw new GatePolicyError("secret placeholders may not change the request scheme");
  }
  if (finalUrl.username !== "" || finalUrl.password !== "") {
    throw new GatePolicyError("automation scripts may not send URL credentials");
  }
  if (finalUrl.origin !== url.origin) {
    throw new GatePolicyError("secret placeholders may not change the request origin");
  }
  if (!hostAllowed(finalUrl.hostname, network)) {
    throw new GatePolicyError("secret placeholders may not change the request host");
  }

  const rawHeaders: Array<[string, string]> = [];
  const connectionNominated = new Set<string>();
  for (const [name, value] of request.headers) {
    const expanded = await openPlaceholders(key, value, scope, undefined, openedSecrets);
    if (/[\r\n]/.test(expanded)) {
      throw new GatePolicyError(`invalid header value for ${name}`);
    }
    const lower = name.toLowerCase();
    if (lower === "connection") {
      for (const token of expanded.split(",")) {
        const trimmed = token.trim().toLowerCase();
        if (trimmed) connectionNominated.add(trimmed);
      }
    }
    rawHeaders.push([name, expanded]);
  }

  const headers = new Headers();
  for (const [name, expanded] of rawHeaders) {
    const lower = name.toLowerCase();
    if (lower === "host") {
      if (expanded.toLowerCase() !== finalUrl.host.toLowerCase()) {
        throw new GatePolicyError("host header does not match target host");
      }
      continue;
    }
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionNominated.has(lower) || lower.startsWith("cf-")) {
      continue;
    }
    headers.set(name, expanded);
  }

  let body: BodyInit | null = null;
  if (request.body && !["GET", "HEAD"].includes(request.method.toUpperCase())) {
    if (textual(request.headers.get("content-type"))) {
      body = await openPlaceholders(key, await request.text(), scope, undefined, openedSecrets);
    } else {
      body = request.body;
    }
  }

  return {
    target: finalUrl.toString(),
    logTarget,
    method: request.method,
    headers,
    body,
    openedSecrets: [...openedSecrets],
  };
}

// buildGateFetchInit builds the outbound fetch() options for Gate, keeping
// manual redirects (so cross-origin hops re-enter Gate policy) and bypassing
// Cloudflare's edge cache via standard `cache: "no-store"` (never combined
// with `cf.cacheTtl`, which workerd rejects as mutually exclusive) so
// short-lived 302 redirects (e.g. GCS signed URLs from proxy.golang.org) are
// never served stale.
export function buildGateFetchInit(prepared: PreparedGateRequest): RequestInit {
  return {
    method: prepared.method,
    headers: prepared.headers,
    body: prepared.body,
    redirect: "manual",
    cache: "no-store",
  };
}

const MAX_GATE_DIAGNOSTIC_BYTES = 4096;

// sanitizeGateUrl returns origin + pathname with query/fragment/credentials
// removed and any secret placeholders, resolved secret values, or token
// patterns redacted.
export function sanitizeGateUrl(target: string, secretValues: readonly string[] = []): string {
  try {
    const parsed = new URL(target);
    // Mask across pathname + search + hash before stripping query/fragment so
    // a secret value containing "?" or "#" cannot leave an unmasked prefix in
    // the pathname.
    const maskedSuffix = sanitizeForLog(
      `${parsed.pathname}${parsed.search}${parsed.hash}`,
      secretValues,
      "[REDACTED]",
    );
    const cut = maskedSuffix.search(/[?#]/);
    const safePath = cut >= 0 ? maskedSuffix.slice(0, cut) : maskedSuffix;
    return `${parsed.origin}${safePath}`;
  } catch {
    return "(invalid-url)";
  }
}

// readGateFailureSnippet reads a bounded prefix of an upstream error response
// body and masks resolved secrets before returning it, dropping a small tail
// window when truncated so a secret split across the read boundary cannot leak.
export async function readGateFailureSnippet(
  response: Response,
  secretValues: readonly string[] = [],
  maxBytes = MAX_GATE_DIAGNOSTIC_BYTES,
): Promise<string> {
  try {
    const reader = response.clone().body?.getReader();
    if (!reader) return "";
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = false;
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const remaining = maxBytes - total;
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          truncated = true;
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
      if (!truncated && total >= maxBytes) {
        const { done } = await reader.read();
        if (!done) truncated = true;
      }
    } finally {
      // Do not await cancel() on a cloned/teed Response branch: per WHATWG
      // Streams, tee'd cancel waits for the sibling branch (still unconsumed
      // until Gate.fetch returns) to cancel or close.
      void reader.cancel().catch(() => {});
    }
    if (total === 0) return "";
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    let text = new TextDecoder().decode(combined);
    const variants = expandSecretVariants(secretValues);
    text = maskSecrets(text, variants, "[REDACTED]");
    if (truncated) {
      const maxVariantLen = variants.reduce((m, v) => Math.max(m, v.length), 0);
      if (maxVariantLen > 0) {
        if (text.length <= maxVariantLen) {
          return "";
        }
        text = text.slice(0, text.length - maxVariantLen);
      }
    }
    return text;
  } catch {
    return "";
  }
}

// formatGateUpstreamFailure formats a concise diagnostic line for non-2xx/3xx
// upstream responses without logging query parameters, credentials, or
// resolved secrets from either the URL or the upstream body excerpt.
export function formatGateUpstreamFailure(
  method: string,
  target: string,
  status: number,
  bodySnippet = "",
  secretValues: readonly string[] = [],
): string {
  const safeUrl = sanitizeGateUrl(target, secretValues);
  const maskedRaw = sanitizeForLog(bodySnippet, secretValues, "[REDACTED]");
  const collapsed = maskedRaw.replace(/\s+/g, " ").trim();
  const cleanSnippet = sanitizeForLog(collapsed, secretValues, "[REDACTED]").slice(0, 300);
  return cleanSnippet
    ? `gate upstream ${method} ${safeUrl} -> ${status}: ${cleanSnippet}`
    : `gate upstream ${method} ${safeUrl} -> ${status}`;
}
