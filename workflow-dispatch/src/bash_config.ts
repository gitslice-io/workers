// Pure bootstrap, egress policy, and GsBridge HTTP routing helpers for bash
// automations running inside Cloudflare Containers.

import { WorkflowRunService, rpcMethodName, type Api, type StartResponse, type WorkflowRunMethodName } from "./api.ts";
import { sameString, seal, sealKey } from "./crypto.ts";
import { expandSecretVariants, maskRpcPayload, maskSecrets } from "./mask.ts";

export type BashRuntime = "base" | "node" | "python" | "go" | "cloud";
export type BashSize = "lite" | "basic" | "standard-1" | "standard-2";
export type BashEgress = "offline" | "http-gate" | "direct";
export type BashCheckoutLayout = "folder_relative" | "account_relative";

export interface BashBootstrapPayload {
  script: string;
  event_json: string;
  env: Record<string, string>;
  secret_files: Record<string, string>;
  checkout: string;
  checkout_layout?: BashCheckoutLayout;
  checkout_prefixes?: string[];
  pinned_commit_id?: string;
  folder_rel: string;
  working_dir: string;
  timeout_ms: number;
}

export interface PreparedBashRun {
  bootstrap: BashBootstrapPayload;
  runtime: BashRuntime;
  size: BashSize;
  egress: BashEgress;
  enableInternet: boolean;
  network: string[];
  scope: string;
  timeoutMs: number;
  secretValues: string[];
}

const VALID_RUNTIMES = new Set<BashRuntime>(["base", "node", "python", "go", "cloud"]);
const VALID_SIZES = new Set<BashSize>(["lite", "basic", "standard-1", "standard-2"]);

const DEFAULT_BASH_TIMEOUT_MS = 5 * 60_000;
const MAX_BASH_TIMEOUT_MS = 15 * 60_000;

export function inputEnvName(name: string): string {
  return "INPUT_" + name.trim().replace(/-/g, "_").toUpperCase();
}

export function folderRelFromCanonical(account: string, folder: string): string {
  const prefix = "/" + account.replace(/^\/+|\/+$/g, "");
  const clean = folder.replace(/\/+$/, "");
  if (clean === prefix) return "";
  if (clean.startsWith(prefix + "/")) return clean.slice(prefix.length + 1);
  return clean.replace(/^\/+/, "");
}

function prefixRelFromAccount(account: string, rawPrefix: string): string | null {
  const trimmed = rawPrefix.trim().replace(/\/+/g, "/").replace(/\/+$/, "");
  if (!trimmed || trimmed === "/") return null;
  const acct = account.trim().replace(/^\/+|\/+$/g, "");
  if (trimmed.startsWith("/")) {
    if (!acct) return null;
    const acctLower = "/" + acct.toLowerCase();
    const trimmedLower = trimmed.toLowerCase();
    if (trimmedLower === acctLower) return "";
    if (trimmedLower.startsWith(acctLower + "/")) {
      return trimmed.slice(acctLower.length + 1);
    }
    return null;
  }
  const clean = trimmed.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (clean === "" || clean === ".") return "";
  for (const seg of clean.split("/")) {
    if (seg === "..") return null;
  }
  return clean;
}

export function resolveCheckoutLayout(
  start: Pick<StartResponse, "checkoutLayout" | "checkoutPrefixes" | "run">,
): BashCheckoutLayout {
  const explicit = (start.checkoutLayout ?? "").trim().toLowerCase();
  if (explicit === "account_relative") return "account_relative";
  if (explicit === "folder_relative") return "folder_relative";
  const hasTargetSlice = Boolean(start.run.targetSliceId?.trim() || start.run.targetSliceHandle?.trim());
  const hasPrefixes = (start.checkoutPrefixes?.length ?? 0) > 0 || (start.run.checkoutPrefixes?.length ?? 0) > 0;
  return hasTargetSlice || hasPrefixes ? "account_relative" : "folder_relative";
}

export function validateAccountRelativeWorkingDir(
  account: string,
  rawWorkingDir: string | undefined,
  checkoutPrefixes: readonly string[] = [],
): string {
  const raw = (rawWorkingDir ?? "").trim();
  if (raw === "" || raw === ".") {
    return ".";
  }
  if (raw.includes("\0")) {
    throw new Error(`invalid working_dir ${JSON.stringify(rawWorkingDir)}: contains NUL byte`);
  }
  if (raw.includes("\\")) {
    throw new Error(`invalid working_dir ${JSON.stringify(rawWorkingDir)}: backslashes are not allowed`);
  }
  if (raw.startsWith("/")) {
    throw new Error(`invalid working_dir ${JSON.stringify(rawWorkingDir)}: must be relative to account checkout root`);
  }
  const normalized: string[] = [];
  for (const seg of raw.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      throw new Error(`invalid working_dir ${JSON.stringify(rawWorkingDir)}: path traversal ("..") is not allowed`);
    }
    normalized.push(seg);
  }
  if (normalized.length === 0) {
    return ".";
  }
  const rel = normalized.join("/");

  if (checkoutPrefixes.length > 0) {
    const allowed = checkoutPrefixes
      .map((prefix) => prefixRelFromAccount(account, prefix))
      .filter((prefix): prefix is string => prefix !== null);
    const permitted = allowed.some((prefix) => prefix === "" || rel === prefix || rel.startsWith(prefix + "/"));
    if (!permitted) {
      throw new Error(`invalid working_dir ${JSON.stringify(rawWorkingDir)}: outside authorized checkout_prefixes`);
    }
  }
  return rel;
}

export function normalizeRuntime(raw?: string): BashRuntime {
  const val = (raw ?? "").trim().toLowerCase() as BashRuntime;
  return VALID_RUNTIMES.has(val) ? val : "base";
}

export function normalizeSize(raw?: string): BashSize {
  const val = (raw ?? "").trim().toLowerCase() as BashSize;
  return VALID_SIZES.has(val) ? val : "basic";
}

export function normalizeEgress(raw?: string, network: readonly string[] = []): BashEgress {
  const val = (raw ?? "").trim().toLowerCase();
  if (val === "direct" || val === "http-gate" || val === "offline") {
    return val;
  }
  return network.length > 0 ? "http-gate" : "offline";
}

// prepareBashRun computes the container boot configuration and one-time
// bootstrap payload. Secrets not in reveal are AES-GCM sealed for Gate;
// secrets in reveal are passed verbatim (and still scrubbed from all logs).
export async function prepareBashRun(
  dispatchSecret: string,
  start: StartResponse,
  scope: string,
): Promise<PreparedBashRun> {
  const network = start.network ?? [];
  const egress = normalizeEgress(start.egress, network);
  const enableInternet = egress === "direct";
  const runtime = normalizeRuntime(start.bashRuntime);
  const size = normalizeSize(start.bashSize);

  const rawTimeout = Number(start.timeoutMs) || DEFAULT_BASH_TIMEOUT_MS;
  const timeoutMs = Math.min(Math.max(rawTimeout, 1_000), MAX_BASH_TIMEOUT_MS);

  const revealSet = new Set(start.reveal ?? []);
  const key = await sealKey(dispatchSecret);
  const exp = Number(start.deadlineUnixMs) || Date.now() + timeoutMs + 60_000;

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(start.bashEnv ?? {})) {
    env[k] = v;
  }

  const checkoutLayout = resolveCheckoutLayout(start);
  const checkoutPrefixes = (start.checkoutPrefixes ?? start.run.checkoutPrefixes ?? [])
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const pinnedCommitId = (start.pinnedCommitId ?? start.run.pinnedCommitId ?? "").trim();

  // Standard Gitslice metadata env vars.
  env.GITSLICE_RUN_ID = start.run.id;
  env.GITSLICE_ACCOUNT = start.run.account ?? "";
  env.GITSLICE_WORKFLOW_ID = start.run.workflowId;
  env.GITSLICE_FOLDER = start.run.folder ?? "";
  env.GITSLICE_EVENT = start.run.eventKind ?? "";
  if (start.run.commitId || pinnedCommitId) env.GITSLICE_COMMIT = start.run.commitId || pinnedCommitId;
  if (start.run.definitionCommitId) env.GITSLICE_DEFINITION_COMMIT = start.run.definitionCommitId;
  if (pinnedCommitId) env.GITSLICE_PINNED_COMMIT = pinnedCommitId;
  if (start.run.targetRef) env.GITSLICE_REF = start.run.targetRef;
  if (start.run.targetSliceHandle) env.GITSLICE_TARGET_SLICE = start.run.targetSliceHandle;
  if (start.run.targetSliceId) env.GITSLICE_TARGET_SLICE_ID = start.run.targetSliceId;
  if (checkoutLayout === "account_relative") env.GITSLICE_CHECKOUT_LAYOUT = checkoutLayout;

  // Typed manual inputs passed strictly as data env vars.
  for (const [name, value] of Object.entries(start.inputs ?? {})) {
    env[inputEnvName(name)] = value;
  }

  // Secrets: sealed placeholders unless explicitly listed in reveal.
  const secretFiles: Record<string, string> = {};
  const secretValues: string[] = [];
  for (const [name, value] of Object.entries(start.secrets ?? {})) {
    secretValues.push(value);
    const exposed = revealSet.has(name) ? value : await seal(key, { v: value, code: scope, exp });
    env[name] = exposed;
    secretFiles[name] = exposed;
  }
  if (revealSet.has("RUN_TOKEN") && start.runToken) {
    env.RUN_TOKEN = start.runToken;
    secretFiles.RUN_TOKEN = start.runToken;
    secretValues.push(start.runToken);
  }

  let folderRel: string;
  let workingDir: string;
  if (checkoutLayout === "account_relative") {
    // Account-rooted checkout: never cd into a disjoint defining folder.
    folderRel = "";
    workingDir = validateAccountRelativeWorkingDir(start.run.account ?? "", start.bashWorkingDir, checkoutPrefixes);
  } else {
    folderRel = folderRelFromCanonical(start.run.account ?? "", start.run.folder ?? "");
    workingDir = start.bashWorkingDir || ".";
  }

  const bootstrap: BashBootstrapPayload = {
    script: start.bashScript ?? "",
    event_json: start.eventJson || "{}",
    env,
    secret_files: secretFiles,
    checkout: start.bashCheckout || "none",
    folder_rel: folderRel,
    working_dir: workingDir,
    timeout_ms: timeoutMs,
  };
  if (checkoutLayout === "account_relative") {
    bootstrap.checkout_layout = "account_relative";
    if (checkoutPrefixes.length > 0) {
      bootstrap.checkout_prefixes = checkoutPrefixes;
    }
  }
  if (pinnedCommitId) {
    bootstrap.pinned_commit_id = pinnedCommitId;
  }

  return {
    bootstrap,
    runtime,
    size,
    egress,
    enableInternet,
    network,
    scope,
    timeoutMs,
    secretValues,
  };
}

export interface BridgeBackend {
  consumeBootstrap(nonce: string): Promise<BashBootstrapPayload | null>;
  finishContainer(): Promise<void>;
}

export interface BridgeContext {
  api: { call<T>(method: WorkflowRunMethodName, body: unknown): Promise<T> } &
    Pick<Api, "fetchArchive"> &
    Partial<Pick<Api, "listArtifacts" | "fetchArtifact" | "putArtifact" | "fetchCachePlan" | "fetchCache" | "putCache" | "uploadCodeIntel">>;
  runToken: string;
  secretValues: readonly string[];
  backend: BridgeBackend;
}

// handleBridgeRequest serves http://gitslice.internal/* requests intercepted
// from inside a running bash container.
export async function handleBridgeRequest(request: Request, ctx: BridgeContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const variants = expandSecretVariants(ctx.secretValues);

  if (request.method === "GET" && path === "/bootstrap") {
    const nonce = request.headers.get("x-bootstrap-nonce") ?? "";
    if (!nonce) {
      return new Response("missing bootstrap nonce", { status: 403 });
    }
    const payload = await ctx.backend.consumeBootstrap(nonce);
    if (!payload) {
      return new Response("invalid or already consumed bootstrap nonce", { status: 403 });
    }
    return Response.json(payload);
  }

  if (request.method === "GET" && path === "/archive") {
    const res = await ctx.api.fetchArchive(ctx.runToken);
    if (!res.ok) {
      const text = await res.text();
      return new Response(maskSecrets(text, variants), { status: res.status });
    }
    return new Response(res.body, {
      status: 200,
      headers: { "content-type": res.headers.get("content-type") ?? "application/gzip" },
    });
  }

  if (path === "/artifacts" && request.method === "GET" && ctx.api.listArtifacts) {
    const res = await ctx.api.listArtifacts(ctx.runToken, url.searchParams.get("run_id") ?? undefined);
    const text = await res.text();
    return new Response(maskSecrets(text, variants), {
      status: res.status,
      headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
    });
  }

  if (path.startsWith("/artifacts/")) {
    const name = decodeURIComponent(path.slice("/artifacts/".length));
    if (request.method === "PUT" && ctx.api.putArtifact) {
      const contentLength = request.headers.get("content-length") ?? undefined;
      const res = await ctx.api.putArtifact(ctx.runToken, name, request.body, contentLength);
      const text = await res.text();
      return new Response(maskSecrets(text, variants), {
        status: res.status,
        headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
      });
    }
    if (request.method === "GET" && ctx.api.fetchArtifact) {
      const res = await ctx.api.fetchArtifact(ctx.runToken, name, url.searchParams.get("run_id") ?? undefined);
      if (!res.ok) {
        const text = await res.text();
        return new Response(maskSecrets(text, variants), { status: res.status });
      }
      const headers = new Headers({
        "content-type": res.headers.get("content-type") ?? "application/octet-stream",
      });
      const sha = res.headers.get("x-artifact-sha256");
      if (sha) headers.set("x-artifact-sha256", sha);
      const len = res.headers.get("content-length");
      if (len) headers.set("content-length", len);
      return new Response(res.body, { status: 200, headers });
    }
  }

  if (path === "/cache/plan" && request.method === "GET" && ctx.api.fetchCachePlan) {
    const res = await ctx.api.fetchCachePlan(ctx.runToken);
    const text = await res.text();
    return new Response(maskSecrets(text, variants), {
      status: res.status,
      headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
    });
  }

  if (path === "/cache") {
    if (request.method === "GET" && ctx.api.fetchCache) {
      const res = await ctx.api.fetchCache(ctx.runToken, url.search);
      if (!res.ok) {
        const text = await res.text();
        return new Response(maskSecrets(text, variants), { status: res.status });
      }
      const headers = new Headers({
        "content-type": res.headers.get("content-type") ?? "application/gzip",
      });
      const hit = res.headers.get("x-cache-hit");
      if (hit) headers.set("x-cache-hit", hit);
      const key = res.headers.get("x-cache-key");
      if (key) headers.set("x-cache-key", key);
      return new Response(res.body, { status: 200, headers });
    }
    if (request.method === "PUT" && ctx.api.putCache) {
      const contentLength = request.headers.get("content-length") ?? undefined;
      const res = await ctx.api.putCache(ctx.runToken, url.search, request.body, contentLength);
      const text = await res.text();
      return new Response(maskSecrets(text, variants), {
        status: res.status,
        headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
      });
    }
  }

  if (path === "/codeintel" && request.method === "POST" && ctx.api.uploadCodeIntel) {
    const contentLength = request.headers.get("content-length") ?? undefined;
    const res = await ctx.api.uploadCodeIntel(ctx.runToken, url.search, request.body, contentLength);
    const text = await res.text();
    return new Response(maskSecrets(text, variants), {
      status: res.status,
      headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
    });
  }

  if (request.method === "POST" && path === "/logs") {
    let parsed: { lines?: { stream?: string; text?: string }[] };
    try {
      parsed = (await request.json()) as { lines?: { stream?: string; text?: string }[] };
    } catch {
      return new Response("invalid JSON", { status: 400 });
    }
    const lines = (parsed.lines ?? []).slice(0, 200).map((line) => ({
      stream: line.stream === "stderr" ? "stderr" : "stdout",
      text: maskSecrets(String(line.text ?? "").slice(0, 4096), variants),
    }));
    try {
      await ctx.api.call(rpcMethodName(WorkflowRunService.method.appendRunLog), { runToken: ctx.runToken, lines });
      return Response.json({ ok: true });
    } catch (err) {
      const status = mapApiErrStatus(err);
      return new Response(maskSecrets(err instanceof Error ? err.message : String(err), variants), { status });
    }
  }

  if (request.method === "POST" && path === "/finish") {
    let parsed: { conclusion?: string; outcome?: string; exit_code?: number; error?: string };
    try {
      parsed = (await request.json()) as { conclusion?: string; outcome?: string; exit_code?: number; error?: string };
    } catch {
      return new Response("invalid JSON", { status: 400 });
    }
    const rawConclusion = parsed.conclusion ?? parsed.outcome ?? "infra_error";
    const conclusion =
      rawConclusion === "success" || rawConclusion === "succeeded"
        ? "success"
        : rawConclusion === "failure" || rawConclusion === "failed"
          ? "failure"
          : rawConclusion === "canceled"
            ? "canceled"
            : rawConclusion === "timed_out"
              ? "timed_out"
              : "infra_error";
    const error = maskSecrets(String(parsed.error ?? ""), variants);
    try {
      await ctx.api.call(rpcMethodName(WorkflowRunService.method.finishRun), {
        runToken: ctx.runToken,
        conclusion,
        exitCode: typeof parsed.exit_code === "number" ? parsed.exit_code : 0,
        error,
        waitForCallback: false,
      });
    } catch {
      // Run may already be canceled, timed out, or fenced by stale epoch; still tear down container.
    }
    await ctx.backend.finishContainer();
    return Response.json({ ok: true });
  }

  if (request.method === "POST" && path.startsWith("/gs/")) {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return new Response("invalid JSON", { status: 400 });
    }
    const methodMap: Record<string, WorkflowRunMethodName> = {
      "/gs/check/report": rpcMethodName(WorkflowRunService.method.reportCheck),
      "/gs/state/get": rpcMethodName(WorkflowRunService.method.getRunState),
      "/gs/state/set": rpcMethodName(WorkflowRunService.method.setRunState),
      "/gs/output/set": rpcMethodName(WorkflowRunService.method.setRunOutput),
      "/gs/details-url/set": rpcMethodName(WorkflowRunService.method.setRunDetailsUrl),
    };
    const rpcMethod = methodMap[path];
    if (!rpcMethod) {
      return new Response("unknown bridge endpoint", { status: 404 });
    }
    body = maskRpcPayload(rpcMethod, body, variants);
    try {
      const result = await ctx.api.call(rpcMethod, { ...body, runToken: ctx.runToken });
      return Response.json(result);
    } catch (err) {
      return new Response(maskSecrets(err instanceof Error ? err.message : String(err), variants), {
        status: mapApiErrStatus(err),
      });
    }
  }

  return new Response("not found", { status: 404 });
}

function mapApiErrStatus(err: unknown): number {
  const code = (err as { code?: string })?.code;
  if (code === "failed_precondition") return 412;
  if (code === "permission_denied") return 403;
  if (code === "unauthenticated") return 401;
  if (code === "not_found") return 404;
  if (code === "invalid_argument") return 400;
  return 502;
}

export function verifyBootstrapNonce(expected: string, actual: string): boolean {
  if (!expected || !actual) return false;
  return sameString(expected, actual);
}
