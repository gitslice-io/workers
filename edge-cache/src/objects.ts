// HTTP `/v1/objects/*` data plane for immutable content-addressed blobs & trees.
//
// Serves authorized single-object and batched reads from Cloudflare's
// zone-scoped, slice-scoped edge cache (caches.default), direct R2 reads when
// pre-allowlisted, or origin fallback with cache population.

import {
  claimsAllowKind,
  claimsAllowObjectID,
  extractCapabilityToken,
  isValidObjectID,
  objectStorageKey,
  verifyReadToken,
} from "./token.ts";
import {
  defaultEdgeCache,
  type EdgeCacheLike,
  type Env,
  type ExecutionContextLike,
  type HandlerDeps,
} from "./types.ts";

// Internal Cache-Control used strictly when storing into the worker's
// synthetic, verified-slice-ID-scoped caches.default key. Client-facing
// responses always emit CLIENT_IMMUTABLE_CACHE_CONTROL + CLIENT_VARY_HEADER so
// shared external proxies never cache authenticated objects across callers.
const INTERNAL_CACHE_CONTROL = "public, max-age=31536000, immutable";
const CLIENT_IMMUTABLE_CACHE_CONTROL = "private, max-age=31536000, immutable";
const CLIENT_VARY_HEADER = "Authorization, X-Gitslice-Edge-Token, Accept-Encoding";

export const BATCH_BINARY_MIME = "application/vnd.gitslice.batch.v1";
const BATCH_BINARY_MAGIC = [0x47, 0x53, 0x42, 0x31] as const; // "GSB1"
const EDGE_BATCH_MAX_ITEMS = 256;
const EDGE_BATCH_MAX_BYTES = 32 * 1024 * 1024;
const MAX_BATCH_REQ_BODY_BYTES = 1024 * 1024;
const BATCH_CACHE_CONCURRENCY = 32;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface BatchObjectItem {
  id: string;
  found: boolean;
  data: Uint8Array<ArrayBuffer>;
}

export function jsonError(status: number, message: string, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify({ error: message }), { status, headers });
}

function etagMatches(headerValue: string | null, etag: string): boolean {
  if (!headerValue) return false;
  return headerValue
    .split(",")
    .map((s) => s.trim())
    .some((c) => c === "*" || c === etag || c === `W/${etag}`);
}

function acceptsMediaType(acceptHeader: string | null, target: string): boolean {
  if (!acceptHeader) return false;
  const lowerTarget = target.toLowerCase();
  for (const part of acceptHeader.split(",")) {
    const media = part.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    if (media === lowerTarget) {
      return true;
    }
  }
  return false;
}

// Scope edge cache key under the Worker's own Cloudflare zone origin and
// verified SliceID so caches.default stores/matches in production and private
// objects cached for one slice can never be served to a different slice.
function objectCacheKey(
  requestOrigin: string,
  kind: "blobs" | "trees",
  sid: string,
  objectID: string,
): Request {
  return new Request(
    `${requestOrigin}/__edge-cache/v1/objects/${kind}/${encodeURIComponent(sid)}/${objectID}`,
    { method: "GET" },
  );
}

async function matchCacheSafe(cache: EdgeCacheLike, key: Request): Promise<Response | undefined> {
  try {
    return await cache.match(key);
  } catch (err) {
    console.warn(`[edge-cache] cache.match failed for ${key.url}:`, err);
    return undefined;
  }
}

function putCacheSafe(
  ctx: ExecutionContextLike,
  cache: EdgeCacheLike,
  key: Request,
  response: Response,
): void {
  ctx.waitUntil(
    cache.put(key, response).catch((err) => {
      console.warn(`[edge-cache] cache.put failed for ${key.url}:`, err);
    }),
  );
}

function makeCacheableObjectResponse(
  kind: "blobs" | "trees",
  objectID: string,
  body: Uint8Array<ArrayBuffer>,
): Response {
  const contentType =
    kind === "trees" ? "application/json; charset=utf-8" : "application/octet-stream";
  return new Response(body, {
    status: 200,
    headers: new Headers({
      "Content-Type": contentType,
      "Cache-Control": INTERNAL_CACHE_CONTROL,
      ETag: `"${objectID}"`,
      "Content-Length": String(body.byteLength),
      Vary: "Accept-Encoding",
      "X-Content-Type-Options": "nosniff",
    }),
  });
}

function encodeBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += CHUNK) {
    const sub = bytes.subarray(i, Math.min(i + CHUNK, bytes.byteLength));
    parts.push(String.fromCharCode(...sub));
  }
  return btoa(parts.join(""));
}

function decodeBase64(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

// Encodes objects in Gitslice's exact GSB1 length-framed binary batch format:
//   [4B magic "GSB1"][4B uint32 count]
//   repeat count:
//     [2B uint16 idLen][idLen B utf-8 id][1B status: 0=ok, 1=missing][4B uint32 dataLen][dataLen B data]
export function encodeBinaryBatch(items: readonly BatchObjectItem[]): Uint8Array<ArrayBuffer> {
  const encodedIDs: Uint8Array[] = new Array(items.length);
  let total = 8;
  for (let i = 0; i < items.length; i++) {
    const idBytes = textEncoder.encode(items[i].id);
    encodedIDs[i] = idBytes;
    total += 2 + idBytes.byteLength + 1 + 4 + (items[i].found ? items[i].data.byteLength : 0);
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  const view = new DataView(out.buffer);
  out[0] = BATCH_BINARY_MAGIC[0];
  out[1] = BATCH_BINARY_MAGIC[1];
  out[2] = BATCH_BINARY_MAGIC[2];
  out[3] = BATCH_BINARY_MAGIC[3];
  view.setUint32(4, items.length, false);
  let pos = 8;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const idBytes = encodedIDs[i];
    view.setUint16(pos, idBytes.byteLength, false);
    pos += 2;
    out.set(idBytes, pos);
    pos += idBytes.byteLength;
    if (item.found) {
      out[pos++] = 0;
      view.setUint32(pos, item.data.byteLength, false);
      pos += 4;
      if (item.data.byteLength > 0) {
        out.set(item.data, pos);
        pos += item.data.byteLength;
      }
    } else {
      out[pos++] = 1;
      view.setUint32(pos, 0, false);
      pos += 4;
    }
  }
  return out;
}

export function decodeBinaryBatch(raw: Uint8Array): BatchObjectItem[] {
  if (
    raw.byteLength < 8 ||
    raw[0] !== BATCH_BINARY_MAGIC[0] ||
    raw[1] !== BATCH_BINARY_MAGIC[1] ||
    raw[2] !== BATCH_BINARY_MAGIC[2] ||
    raw[3] !== BATCH_BINARY_MAGIC[3]
  ) {
    throw new Error("invalid GSB1 magic");
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const count = view.getUint32(4, false);
  if (count > EDGE_BATCH_MAX_ITEMS * 4) {
    throw new Error(`GSB1 item count ${count} exceeds safe bound`);
  }
  const items: BatchObjectItem[] = [];
  let pos = 8;
  for (let i = 0; i < count; i++) {
    if (pos + 2 > raw.byteLength) {
      throw new Error("unexpected EOF reading GSB1 id length");
    }
    const idLen = view.getUint16(pos, false);
    pos += 2;
    if (pos + idLen + 1 + 4 > raw.byteLength) {
      throw new Error("unexpected EOF reading GSB1 item header");
    }
    const id = textDecoder.decode(raw.subarray(pos, pos + idLen));
    pos += idLen;
    const statusByte = raw[pos++];
    const dataLen = view.getUint32(pos, false);
    pos += 4;
    if (pos + dataLen > raw.byteLength) {
      throw new Error("unexpected EOF reading GSB1 item data");
    }
    const found = statusByte === 0;
    const data = new Uint8Array(new ArrayBuffer(found ? dataLen : 0));
    if (found && dataLen > 0) {
      data.set(raw.subarray(pos, pos + dataLen));
    }
    pos += dataLen;
    items.push({ id, found, data });
  }
  if (pos !== raw.byteLength) {
    throw new Error("trailing bytes in GSB1 batch response");
  }
  return items;
}

function encodeJsonBatch(items: readonly BatchObjectItem[], kind: "blobs" | "trees"): Uint8Array<ArrayBuffer> {
  if (kind === "blobs") {
    const objects: Array<{ id: string; found: boolean; size?: number; data_base64?: string }> = [];
    const missing: string[] = [];
    for (const item of items) {
      if (!item.found) {
        missing.push(item.id);
        objects.push({ id: item.id, found: false });
        continue;
      }
      const entry: { id: string; found: boolean; size?: number; data_base64?: string } = {
        id: item.id,
        found: true,
      };
      if (item.data.byteLength > 0) {
        entry.size = item.data.byteLength;
        entry.data_base64 = encodeBase64(item.data);
      }
      objects.push(entry);
    }
    const payload = missing.length > 0 ? { objects, missing } : { objects };
    const encoded = textEncoder.encode(JSON.stringify(payload));
    const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
    out.set(encoded);
    return out;
  }

  const objectParts: string[] = [];
  const missing: string[] = [];
  for (const item of items) {
    if (!item.found) {
      missing.push(item.id);
      objectParts.push(`{"id":${JSON.stringify(item.id)},"found":false}`);
      continue;
    }
    const rawTree = textDecoder.decode(item.data).trim();
    // Validate tree JSON before embedding verbatim as raw JSON (matches Go's json.RawMessage).
    JSON.parse(rawTree);
    objectParts.push(`{"id":${JSON.stringify(item.id)},"found":true,"tree":${rawTree}}`);
  }
  const missingPart = missing.length > 0 ? `,"missing":${JSON.stringify(missing)}` : "";
  const encoded = textEncoder.encode(`{"objects":[${objectParts.join(",")}]${missingPart}}`);
  const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  out.set(encoded);
  return out;
}

function decodeJsonBatch(raw: Uint8Array, kind: "blobs" | "trees"): BatchObjectItem[] {
  const parsed = JSON.parse(textDecoder.decode(raw)) as {
    objects?: Array<{
      id?: unknown;
      found?: unknown;
      data_base64?: unknown;
      tree?: unknown;
    }>;
  };
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.objects)) {
    throw new Error("invalid json batch response");
  }
  const items: BatchObjectItem[] = [];
  for (const obj of parsed.objects) {
    if (!obj || typeof obj !== "object" || typeof obj.id !== "string" || typeof obj.found !== "boolean") {
      throw new Error("invalid json batch item");
    }
    if (!obj.found) {
      items.push({ id: obj.id, found: false, data: new Uint8Array(new ArrayBuffer(0)) });
      continue;
    }
    if (kind === "blobs") {
      const b64 = typeof obj.data_base64 === "string" ? obj.data_base64 : "";
      const data = b64 ? decodeBase64(b64) : new Uint8Array(new ArrayBuffer(0));
      items.push({ id: obj.id, found: true, data });
    } else {
      if (obj.tree === undefined) {
        throw new Error(`missing tree payload for ${obj.id}`);
      }
      const encoded = textEncoder.encode(JSON.stringify(obj.tree));
      const data = new Uint8Array(new ArrayBuffer(encoded.byteLength));
      data.set(encoded);
      items.push({ id: obj.id, found: true, data });
    }
  }
  return items;
}

async function readBoundedRequestBytes(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array<ArrayBuffer> } | { ok: false; status: 400 | 413; message: string }> {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength && /^\d+$/.test(contentLength.trim()) && Number(contentLength.trim()) > maxBytes) {
    return { ok: false, status: 413, message: "batch request body too large" };
  }
  if (!request.body) {
    return { ok: false, status: 400, message: "invalid json body: empty request body" };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413, message: "batch request body too large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: out };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  const workers: Promise<void>[] = [];
  for (let w = 0; w < workerCount; w++) {
    workers.push(
      (async () => {
        while (true) {
          const i = next++;
          if (i >= items.length) return;
          results[i] = await fn(items[i], i);
        }
      })(),
    );
  }
  await Promise.all(workers);
  return results;
}

export async function handleTokenMint(
  request: Request,
  origin: string,
  fetchFn: typeof fetch,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonError(405, "method not allowed");
  }
  const upstreamHeaders = new Headers();
  const auth = request.headers.get("Authorization");
  if (auth) upstreamHeaders.set("Authorization", auth);
  upstreamHeaders.set("Content-Type", request.headers.get("Content-Type") || "application/json");
  const init: RequestInit & { duplex?: "half" } = {
    method: "POST",
    headers: upstreamHeaders,
    body: request.body,
    ...(request.body ? { duplex: "half" } : {}),
  };
  const resp = await fetchFn(`${origin}/v1/objects/token`, init);
  const outHeaders = new Headers(resp.headers);
  outHeaders.set("Cache-Control", "no-store");
  return new Response(resp.body, { status: resp.status, headers: outHeaders });
}

export async function handleObjectBatch(
  request: Request,
  url: URL,
  pathname: string,
  origin: string,
  env: Env,
  ctx: ExecutionContextLike,
  deps: HandlerDeps,
  fetchFn: typeof fetch,
  nowFn: () => number,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonError(405, "method not allowed");
  }
  const kind: "blobs" | "trees" = pathname.includes("/blobs:") ? "blobs" : "trees";
  const token = extractCapabilityToken(request);
  const verified = await verifyReadToken(env, token, nowFn());
  if (!verified.ok) {
    return jsonError(
      verified.status,
      verified.reason,
      verified.status === 401 ? { "WWW-Authenticate": 'Bearer realm="gitslice-edge"' } : undefined,
    );
  }
  const claims = verified.claims;
  if (!claimsAllowKind(claims, kind)) {
    return jsonError(403, "token scope does not allow this object kind");
  }

  const bodyRes = await readBoundedRequestBytes(request, MAX_BATCH_REQ_BODY_BYTES);
  if (!bodyRes.ok) {
    return jsonError(bodyRes.status, bodyRes.message);
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(textDecoder.decode(bodyRes.bytes));
  } catch {
    return jsonError(400, "invalid json body");
  }
  if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
    return jsonError(400, "invalid json body");
  }
  const reqObj = parsedBody as { ids?: unknown; blob_ids?: unknown; tree_ids?: unknown };

  let rawIDs: unknown[] = [];
  if (reqObj.ids !== undefined && reqObj.ids !== null) {
    if (!Array.isArray(reqObj.ids)) {
      return jsonError(400, "invalid json body: ids must be an array");
    }
    rawIDs = reqObj.ids;
  }
  if (rawIDs.length === 0) {
    const fallback = kind === "blobs" ? reqObj.blob_ids : reqObj.tree_ids;
    if (fallback !== undefined && fallback !== null) {
      if (!Array.isArray(fallback)) {
        return jsonError(400, "invalid json body: ids must be an array");
      }
      rawIDs = fallback;
    }
  }
  if (rawIDs.length === 0) {
    return jsonError(400, "ids must be non-empty");
  }
  if (rawIDs.length > EDGE_BATCH_MAX_ITEMS) {
    return jsonError(413, `batch request exceeds maximum of ${EDGE_BATCH_MAX_ITEMS} items`);
  }

  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawIDs) {
    if (typeof raw !== "string") {
      return jsonError(400, "invalid object id");
    }
    const id = raw.trim();
    if (!isValidObjectID(id)) {
      return jsonError(400, `invalid object id "${raw}": object id must have format sha256:<64-hex>`);
    }
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }

  // Enforce token's explicit object allowlist BEFORE consulting caches.default
  // so warm slice-cached objects can never be read by an objs-restricted token.
  for (const id of ids) {
    if (!claimsAllowObjectID(claims, id)) {
      return jsonError(403, `object ${id} is not accessible with this token`);
    }
  }

  const cache = deps.cache ?? defaultEdgeCache();
  if (!cache) {
    const upstreamHeaders = new Headers();
    upstreamHeaders.set("Authorization", `Bearer ${token}`);
    upstreamHeaders.set("Content-Type", request.headers.get("Content-Type") || "application/json");
    const accept = request.headers.get("Accept");
    if (accept) upstreamHeaders.set("Accept", accept);
    const acceptEncoding = request.headers.get("Accept-Encoding");
    if (acceptEncoding) upstreamHeaders.set("Accept-Encoding", acceptEncoding);

    return fetchFn(`${origin}${pathname}`, {
      method: "POST",
      headers: upstreamHeaders,
      body: bodyRes.bytes,
    });
  }

  // 1. Check Cloudflare's slice-scoped edge cache in parallel for every requested ID.
  const resolved = new Map<string, BatchObjectItem>();
  await mapWithConcurrency(ids, BATCH_CACHE_CONCURRENCY, async (id) => {
    const key = objectCacheKey(url.origin, kind, claims.sid, id);
    const cached = await matchCacheSafe(cache, key);
    if (!cached) return;
    if (cached.status !== 200 || cached.headers.get("Content-Encoding")) {
      if (cached.body) ctx.waitUntil(cached.body.cancel());
      return;
    }
    const buf = await cached.arrayBuffer();
    resolved.set(id, { id, found: true, data: new Uint8Array(buf) });
  });

  let totalBytes = 0;
  const missedIDs: string[] = [];
  for (const id of ids) {
    const hit = resolved.get(id);
    if (hit) {
      totalBytes += hit.data.byteLength;
      if (totalBytes > EDGE_BATCH_MAX_BYTES) {
        return jsonError(413, `batch response exceeds ${EDGE_BATCH_MAX_BYTES} byte limit`);
      }
    } else {
      missedIDs.push(id);
    }
  }

  const hitCount = ids.length - missedIDs.length;
  const cacheStatus = missedIDs.length === 0 ? "HIT" : hitCount > 0 ? "PARTIAL" : "MISS";

  // 2. Forward ONLY cache misses to origin (skip origin completely on 100% HIT).
  if (missedIDs.length > 0) {
    const upstreamHeaders = new Headers({
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: `${BATCH_BINARY_MIME}, application/json`,
      // Request canonical uncompressed bytes so the Worker can losslessly unpack
      // and cache each item in caches.default.
      "Accept-Encoding": "identity",
    });

    const upstreamResp = await fetchFn(`${origin}${pathname}`, {
      method: "POST",
      headers: upstreamHeaders,
      body: JSON.stringify({ ids: missedIDs }),
    });

    if (upstreamResp.status !== 200) {
      const outHeaders = new Headers(upstreamResp.headers);
      outHeaders.set("X-Gitslice-Cache", cacheStatus);
      return new Response(upstreamResp.body, { status: upstreamResp.status, headers: outHeaders });
    }

    if (upstreamResp.headers.get("Content-Encoding")) {
      if (upstreamResp.body) ctx.waitUntil(upstreamResp.body.cancel());
      return jsonError(502, "unexpected content-encoding from origin batch response");
    }

    const upstreamBytes = new Uint8Array(await upstreamResp.arrayBuffer());
    const upstreamCT = (upstreamResp.headers.get("Content-Type") ?? "").trim().toLowerCase();
    let fetchedItems: BatchObjectItem[];
    try {
      fetchedItems = upstreamCT.startsWith(BATCH_BINARY_MIME)
        ? decodeBinaryBatch(upstreamBytes)
        : decodeJsonBatch(upstreamBytes, kind);
    } catch {
      return jsonError(502, "invalid batch response from origin");
    }

    const missedSet = new Set(missedIDs);
    const seenFetched = new Set<string>();
    const toCache: Array<{ id: string; data: Uint8Array<ArrayBuffer> }> = [];
    for (const item of fetchedItems) {
      if (!missedSet.has(item.id)) {
        return jsonError(502, "unexpected object id in origin batch response");
      }
      seenFetched.add(item.id);
      if (item.found) {
        totalBytes += item.data.byteLength;
        if (totalBytes > EDGE_BATCH_MAX_BYTES) {
          return jsonError(413, `batch response exceeds ${EDGE_BATCH_MAX_BYTES} byte limit`);
        }
        toCache.push({ id: item.id, data: item.data.slice(0) });
      }
      resolved.set(item.id, item);
    }
    if (seenFetched.size !== missedSet.size) {
      return jsonError(502, "incomplete batch response from origin");
    }

    // 3. Populate caches.default asynchronously for newly fetched found items.
    if (toCache.length > 0) {
      ctx.waitUntil(
        mapWithConcurrency(toCache, BATCH_CACHE_CONCURRENCY, async (entry) => {
          const key = objectCacheKey(url.origin, kind, claims.sid, entry.id);
          const cacheResp = makeCacheableObjectResponse(kind, entry.id, entry.data);
          try {
            await cache.put(key, cacheResp);
          } catch (err) {
            console.warn(`[edge-cache] cache.put failed for ${key.url}:`, err);
          }
        }),
      );
    }
  }

  // 4. Assemble exact wire-compatible response in requested order.
  const orderedItems = ids.map((id) => resolved.get(id)!);
  const wantsBinary = acceptsMediaType(request.headers.get("Accept"), BATCH_BINARY_MIME);
  let responseBytes: Uint8Array<ArrayBuffer>;
  let contentType: string;
  if (wantsBinary) {
    responseBytes = encodeBinaryBatch(orderedItems);
    contentType = BATCH_BINARY_MIME;
  } else {
    try {
      responseBytes = encodeJsonBatch(orderedItems, kind);
    } catch {
      return jsonError(502, "failed to encode batch response");
    }
    contentType = "application/json; charset=utf-8";
  }

  return new Response(responseBytes, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(responseBytes.byteLength),
      "Cache-Control": "private, no-store",
      Vary: CLIENT_VARY_HEADER,
      "X-Content-Type-Options": "nosniff",
      "X-Gitslice-Cache": cacheStatus,
    },
  });
}

export async function handleSingleObjectRead(
  request: Request,
  url: URL,
  kind: "blobs" | "trees",
  objectID: string,
  origin: string,
  env: Env,
  ctx: ExecutionContextLike,
  deps: HandlerDeps,
  fetchFn: typeof fetch,
  nowFn: () => number,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonError(405, "method not allowed");
  }
  if (!isValidObjectID(objectID)) {
    return jsonError(400, "object id must have format sha256:<64-hex>");
  }

  const token = extractCapabilityToken(request);
  const verified = await verifyReadToken(env, token, nowFn());
  if (!verified.ok) {
    return jsonError(
      verified.status,
      verified.reason,
      verified.status === 401 ? { "WWW-Authenticate": 'Bearer realm="gitslice-edge"' } : undefined,
    );
  }
  const claims = verified.claims;
  if (!claimsAllowKind(claims, kind) || !claimsAllowObjectID(claims, objectID)) {
    return jsonError(403, "object is not accessible with this token");
  }

  const etag = `"${objectID}"`;
  const wantsRedirect =
    url.searchParams.get("redirect") === "1" || url.searchParams.get("redirect") === "true";

  const cacheKey = objectCacheKey(url.origin, kind, claims.sid, objectID);
  const cache = deps.cache ?? defaultEdgeCache();

  // Check Cloudflare's edge cache FIRST even when ?redirect=1 is requested:
  // an edge cache HIT serves immutable bytes directly with zero origin load
  // and zero R2 Class B ops. Only honor ?redirect=1 on a cache MISS.
  if (cache) {
    const cached = await matchCacheSafe(cache, cacheKey);
    if (cached) {
      if (etagMatches(request.headers.get("If-None-Match"), etag)) {
        if (cached.body) ctx.waitUntil(cached.body.cancel());
        return new Response(null, {
          status: 304,
          headers: {
            "Cache-Control": CLIENT_IMMUTABLE_CACHE_CONTROL,
            ETag: etag,
            Vary: CLIENT_VARY_HEADER,
            "X-Gitslice-Cache": "HIT",
          },
        });
      }
      const hitHeaders = new Headers(cached.headers);
      hitHeaders.set("Cache-Control", CLIENT_IMMUTABLE_CACHE_CONTROL);
      hitHeaders.set("Vary", CLIENT_VARY_HEADER);
      hitHeaders.set("X-Gitslice-Cache", "HIT");
      if (request.method === "HEAD") {
        if (cached.body) ctx.waitUntil(cached.body.cancel());
        return new Response(null, { status: cached.status, headers: hitHeaders });
      }
      return new Response(cached.body, {
        status: cached.status,
        headers: hitHeaders,
      });
    }
  }

  // Direct R2 lookup is safe when origin pre-verified this exact object ID
  // into claims.objs, or when explicitly opted in for a single-tenant bucket.
  const explicitAllowlisted = Array.isArray(claims.objs) && claims.objs.includes(objectID);
  const allowDirectR2 =
    Boolean(env.OBJECTS_BUCKET) &&
    !wantsRedirect &&
    (explicitAllowlisted || env.ALLOW_DIRECT_R2_UNSCOPED === "true");

  if (allowDirectR2 && env.OBJECTS_BUCKET) {
    const r2Key = objectStorageKey(kind, objectID, env.OBJECTS_PREFIX ?? "");
    const obj = await env.OBJECTS_BUCKET.get(r2Key);
    if (obj) {
      const contentType =
        kind === "trees" ? "application/json; charset=utf-8" : "application/octet-stream";
      const cacheHeaders = new Headers({
        "Content-Type": contentType,
        "Cache-Control": INTERNAL_CACHE_CONTROL,
        ETag: etag,
        "Content-Length": String(obj.size),
        Vary: "Accept-Encoding",
        "X-Content-Type-Options": "nosniff",
      });
      const clientHeaders = new Headers({
        "Content-Type": contentType,
        "Cache-Control": CLIENT_IMMUTABLE_CACHE_CONTROL,
        ETag: etag,
        "Content-Length": String(obj.size),
        Vary: CLIENT_VARY_HEADER,
        "X-Content-Type-Options": "nosniff",
        "X-Gitslice-Cache": "R2",
      });
      if (etagMatches(request.headers.get("If-None-Match"), etag)) {
        if (obj.body instanceof ReadableStream) {
          ctx.waitUntil(obj.body.cancel());
        }
        return new Response(null, { status: 304, headers: clientHeaders });
      }
      const r2Resp = new Response(obj.body, { status: 200, headers: cacheHeaders });
      if (cache) {
        putCacheSafe(ctx, cache, cacheKey, r2Resp.clone());
      }
      if (request.method === "HEAD") {
        if (r2Resp.body) {
          ctx.waitUntil(r2Resp.body.cancel());
        }
        return new Response(null, { status: 200, headers: clientHeaders });
      }
      return new Response(r2Resp.body, {
        status: 200,
        headers: clientHeaders,
      });
    }
    // R2 miss may indicate a packed object; fall through to origin.
  }

  // Cache miss (or redirect requested on miss): fall back to origin server,
  // which enforces full slice-to-object ownership verification.
  const upstreamURL = `${origin}${url.pathname}${url.search}`;
  const upstreamHeaders = new Headers({
    Authorization: `Bearer ${token}`,
    // Fetch canonical uncompressed bytes for edge cache storage so cached
    // entries can serve any client Accept-Encoding safely.
    "Accept-Encoding": wantsRedirect ? request.headers.get("Accept-Encoding") || "identity" : "identity",
  });
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch && wantsRedirect) {
    upstreamHeaders.set("If-None-Match", ifNoneMatch);
  }

  const upstreamResp = await fetchFn(upstreamURL, {
    method: !wantsRedirect && cache ? "GET" : request.method,
    headers: upstreamHeaders,
    redirect: "manual",
  });

  const outHeaders = new Headers(upstreamResp.headers);
  outHeaders.set("X-Gitslice-Cache", "MISS");

  const upstreamCacheControl = (upstreamResp.headers.get("Cache-Control") ?? "").toLowerCase();
  const isImmutableCacheable =
    upstreamCacheControl.includes("immutable") &&
    !upstreamCacheControl.includes("no-store");

  if (
    !wantsRedirect &&
    cache &&
    upstreamResp.status === 200 &&
    !upstreamResp.headers.get("Content-Encoding") &&
    isImmutableCacheable
  ) {
    const contentType =
      upstreamResp.headers.get("Content-Type") ||
      (kind === "trees" ? "application/json; charset=utf-8" : "application/octet-stream");
    const cacheableHeaders = new Headers({
      "Content-Type": contentType,
      "Cache-Control": INTERNAL_CACHE_CONTROL,
      ETag: upstreamResp.headers.get("ETag") || etag,
      Vary: "Accept-Encoding",
      "X-Content-Type-Options": "nosniff",
    });
    outHeaders.set("Cache-Control", CLIENT_IMMUTABLE_CACHE_CONTROL);
    outHeaders.set("Vary", CLIENT_VARY_HEADER);
    const contentLength = upstreamResp.headers.get("Content-Length");
    if (contentLength) {
      cacheableHeaders.set("Content-Length", contentLength);
    }
    const [bodyForCache, bodyForClient] = upstreamResp.body
      ? upstreamResp.body.tee()
      : [null, null];
    putCacheSafe(ctx, cache, cacheKey, new Response(bodyForCache, { status: 200, headers: cacheableHeaders }));
    if (etagMatches(ifNoneMatch, etag)) {
      if (bodyForClient) ctx.waitUntil(bodyForClient.cancel());
      return new Response(null, {
        status: 304,
        headers: {
          "Cache-Control": CLIENT_IMMUTABLE_CACHE_CONTROL,
          ETag: etag,
          Vary: CLIENT_VARY_HEADER,
          "X-Gitslice-Cache": "MISS",
        },
      });
    }
    if (request.method === "HEAD") {
      if (bodyForClient) ctx.waitUntil(bodyForClient.cancel());
      return new Response(null, { status: 200, headers: outHeaders });
    }
    return new Response(bodyForClient, {
      status: 200,
      headers: outHeaders,
    });
  }
  if (upstreamResp.status === 200 && isImmutableCacheable) {
    outHeaders.set("Cache-Control", CLIENT_IMMUTABLE_CACHE_CONTROL);
    outHeaders.set("Vary", CLIENT_VARY_HEADER);
  }

  if (request.method === "HEAD") {
    if (upstreamResp.body) ctx.waitUntil(upstreamResp.body.cancel());
    return new Response(null, {
      status: upstreamResp.status,
      headers: outHeaders,
    });
  }
  return new Response(upstreamResp.body, {
    status: upstreamResp.status,
    headers: outHeaders,
  });
}
