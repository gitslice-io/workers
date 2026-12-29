// The automation dispatcher (design/34_automations.md). The Gitslice server posts it
// run ids; it claims each run with the server, loads the trigger's script as
// a Dynamic Worker (one isolate per script, keyed by its code hash), and calls
// onEvent. Outside systems call runs back at /cb/<run>/<signature>, which
// calls onCallback. Scripts reach the internet only through the Gate, which
// allows the trigger's network hosts and opens secret placeholders there.

import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";

import {
  Api,
  ApiError,
  WorkflowRunService,
  loaderIsolateKey,
  normalizeAnnotations,
  workflowScope,
  type Annotation,
  type CheckVerdict,
  type DiffChangesetOptions,
  type DiffChangesetResult,
  type StartResponse,
  type WorkflowRunMethod,
  type WorkflowRunMethodName,
} from "./api.ts";
import { PlaceholderError, seal, sealKey, verifyDispatch } from "./crypto.ts";
import { ENTRY_MODULE, entrySource, MAX_RUN_LOG_LINE_CHARS, MAX_RUN_LOG_LINES } from "./entry.ts";
import {
  buildGateFetchInit,
  formatGateUpstreamFailure,
  GatePolicyError,
  prepareGateRequest,
  readGateFailureSnippet,
  type PreparedGateRequest,
} from "./gate.ts";
import { expandSecretVariants, maskRpcPayload, maskSecrets, sanitizeForLog } from "./mask.ts";
import { BashRunner, GsBridge } from "./bash_runner.ts";

export { BashRunner, GsBridge };

export interface Env {
  LOADER: WorkerLoader;
  BASH_RUNNER: DurableObjectNamespace<BashRunner>;
  GITSLICE_API: string;
  DISPATCH_SECRET: string;
}

// The dispatch request's own deadline: waitUntil gets 30 s after the
// response, so a script call must end before that.
const SCRIPT_TIMEOUT_MS = 25_000;
const MAX_CALLBACK_BODY = 1 << 20;
const COMPATIBILITY_DATE = "2026-10-01";

interface GateProps {
  network: string[];
  scope: string;
  secretValues?: string[];
}

// Gate is every dynamic Worker's globalOutbound and BashRunner's http-gate.
export class Gate extends WorkerEntrypoint<Env, GateProps> {
  async fetch(request: Request): Promise<Response> {
    const { network, scope, secretValues = [] } = this.ctx.props;
    const key = await sealKey(this.env.DISPATCH_SECRET);
    let prepared: PreparedGateRequest | undefined;
    try {
      prepared = await prepareGateRequest(request, key, scope, network);
      const response = await fetch(prepared.target, buildGateFetchInit(prepared));
      if (response.status >= 400) {
        const secrets = [...secretValues, ...prepared.openedSecrets];
        const snippet = await readGateFailureSnippet(response, secrets);
        console.warn(
          formatGateUpstreamFailure(prepared.method, prepared.logTarget, response.status, snippet, secrets),
        );
      }
      return response;
    } catch (err) {
      const secrets = [...secretValues, ...(prepared?.openedSecrets ?? [])];
      if (err instanceof GatePolicyError || err instanceof PlaceholderError) {
        return new Response(sanitizeForLog(err.message, secrets, "[REDACTED]"), { status: 403 });
      }
      if (secrets.length > 0) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(sanitizeForLog(msg, secrets, "[REDACTED]"));
      }
      throw err;
    }
  }
}

interface RunContext {
  runId: string;
  secrets: Record<string, string>;
  callbackUrl: string;
}

// Gs is the gs object of one call of a script, passed to it over RPC. Every
// call goes to the server with the run's token.
export class Gs extends RpcTarget {
  waiting = false;
  finished = false;
  failed = false;
  failMessage = "";

  private readonly api: Api;
  private readonly start: StartResponse;
  private readonly secretVariants: readonly string[];

  constructor(
    api: Api,
    start: StartResponse,
    secretVariants: readonly string[] = [],
  ) {
    super();
    this.api = api;
    this.start = start;
    this.secretVariants = secretVariants;
  }

  private call<T>(method: WorkflowRunMethod | WorkflowRunMethodName, body: Record<string, unknown>): Promise<T> {
    return this.api.call<T>(method, { runToken: this.start.runToken, ...body });
  }

  async reportCheck(fields: { check?: string; checkKey?: string; name?: string; status: string; summary?: string; detailsUrl?: string; annotations?: Annotation[] }): Promise<CheckVerdict> {
    const checkKey = fields.checkKey ?? fields.check ?? fields.name ?? "";
    const annotations = normalizeAnnotations(fields.annotations);
    const payload = maskRpcPayload(
      WorkflowRunService.method.reportCheck.name,
      {
        checkKey,
        status: fields.status,
        summary: fields.summary,
        detailsUrl: fields.detailsUrl,
        ...(annotations ? { annotations } : {}),
      },
      this.secretVariants,
    );
    return this.call(WorkflowRunService.method.reportCheck, payload);
  }

  async readFile(path: string, at: string): Promise<string | null> {
    const res = await this.call<{ found?: boolean; content?: string }>(WorkflowRunService.method.readFile, { path, at });
    if (!res.found) return null;
    const bytes = Uint8Array.from(atob(res.content ?? ""), (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }

  async listDirectory(path: string, at: string): Promise<{ name: string; path: string; kind: string }[] | null> {
    const res = await this.call<{ found?: boolean; entries?: { name: string; path: string; kind: string }[] }>(
      WorkflowRunService.method.listDirectory,
      { path, at },
    );
    return res.found ? (res.entries ?? []) : null;
  }

  async getChangeset(): Promise<unknown> {
    return this.call(WorkflowRunService.method.getChangeset, {});
  }

  async diffChangeset(options: DiffChangesetOptions = {}): Promise<DiffChangesetResult> {
    const body: Record<string, unknown> = {};
    if (Array.isArray(options.paths) && options.paths.length > 0) {
      body.paths = options.paths;
    }
    if (options.fromPatchset) {
      body.fromPatchset = options.fromPatchset;
    }
    const res = await this.call<Partial<DiffChangesetResult>>(WorkflowRunService.method.diffChangeset, body);
    return {
      changesetId: res.changesetId ?? "",
      fromPatchsetId: res.fromPatchsetId ?? "",
      toPatchsetId: res.toPatchsetId ?? "",
      changedPaths: res.changedPaths ?? [],
      diff: res.diff ?? "",
    };
  }

  async getState(): Promise<unknown> {
    const res = await this.call<{ stateJson?: string }>(WorkflowRunService.method.getRunState, {});
    return res.stateJson ? JSON.parse(res.stateJson) : null;
  }

  async setState(value: unknown): Promise<void> {
    const stateJson = value === undefined || value === null ? "" : JSON.stringify(value);
    await this.call(
      WorkflowRunService.method.setRunState,
      maskRpcPayload(WorkflowRunService.method.setRunState.name, { stateJson }, this.secretVariants),
    );
  }

  async revealSecret(name: string): Promise<string> {
    if (!(this.start.reveal ?? []).includes(name)) {
      throw new Error(`secret ${name} is not in the automation's reveal`);
    }
    const value = this.start.secrets?.[name];
    if (value === undefined) throw new Error(`no secret ${name}`);
    return value;
  }

  async runToken(): Promise<string> {
    if (!(this.start.reveal ?? []).includes("RUN_TOKEN")) {
      throw new Error("RUN_TOKEN is not in the automation's reveal");
    }
    return this.start.runToken;
  }

  async log(lines: { stream: string; text: string }[]): Promise<void> {
    const capped = lines.slice(0, MAX_RUN_LOG_LINES + 1).map((line) => ({
      stream: line.stream === "stderr" ? "stderr" : "stdout",
      text: maskSecrets(String(line.text ?? "").slice(0, MAX_RUN_LOG_LINE_CHARS), this.secretVariants),
    }));
    for (let i = 0; i < capped.length; i += 200) {
      await this.call(WorkflowRunService.method.appendRunLog, { lines: capped.slice(i, i + 200) });
    }
  }

  waitForCallback(): void {
    this.waiting = true;
  }

  finish(): void {
    this.finished = true;
  }

  // fail ends the run as failed (not errored) with the script's own message
  // and no stack trace, once the current call returns.
  fail(message: string): void {
    this.failed = true;
    this.failMessage = maskSecrets(String(message), this.secretVariants).slice(0, 2000);
  }

  // setDetailsUrl links the run to a page outside Gitslice, such as the
  // external build it started; the run's page and gs automation show it.
  async setDetailsUrl(url: string): Promise<void> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`details URL ${JSON.stringify(maskSecrets(String(url ?? ""), this.secretVariants))} is not a URL`);
    }
    if (parsed.protocol !== "https:") throw new Error("a details URL must use https");
    await this.call(
      WorkflowRunService.method.setRunDetailsUrl,
      maskRpcPayload(WorkflowRunService.method.setRunDetailsUrl.name, { detailsUrl: parsed.href }, this.secretVariants),
    );
  }

  // setOutput records a named output key/value on the run for downstream
  // pipeline steps (steps.<id>.outputs.<key>) and run inspection.
  async setOutput(key: string, value: string): Promise<void> {
    await this.call(WorkflowRunService.method.setRunOutput, {
      key: String(key ?? ""),
      value: maskSecrets(String(value ?? ""), this.secretVariants),
    });
  }
}

// placeholders seals each listed secret for this tenant/folder/script scope,
// until the run's deadline.
async function placeholders(env: Env, start: StartResponse, scope: string): Promise<Record<string, string>> {
  const key = await sealKey(env.DISPATCH_SECRET);
  const exp = Number(start.deadlineUnixMs) || Date.now() + 3_600_000;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(start.secrets ?? {})) {
    out[name] = await seal(key, { v: value, code: scope, exp });
  }
  return out;
}

async function loadScript(env: Env, ctx: ExecutionContext, start: StartResponse, scope: string) {
  const exports = (ctx as unknown as { exports: { Gate: (opts: { props: GateProps }) => Fetcher } }).exports;
  const network = start.network ?? [];
  const key = await loaderIsolateKey(scope, network);
  return env.LOADER.get(key, async () => ({
    compatibilityDate: COMPATIBILITY_DATE,
    compatibilityFlags: ["nodejs_als"],
    mainModule: ENTRY_MODULE,
    modules: { ...start.modules, [ENTRY_MODULE]: entrySource(start.mainModule) },
    globalOutbound: exports.Gate({ props: { network, scope } }),
  }));
}

interface CallbackRequest {
  url: string;
  method: string;
  headers: [string, string][];
  body: string;
}

// execute calls the script once and tells the server how the call ended.
async function execute(env: Env, ctx: ExecutionContext, api: Api, start: StartResponse, kind: "event" | "callback", request?: CallbackRequest): Promise<{ status: number; body: string } | null> {
  const secretValues = [
    ...Object.values(start.secrets ?? {}),
    ...(start.runToken ? [start.runToken] : []),
  ];
  const secretVariants = expandSecretVariants(secretValues);
  const gs = new Gs(api, start, secretVariants);
  const scope = workflowScope(start);
  const run: RunContext = { runId: start.run.id, secrets: await placeholders(env, start, scope), callbackUrl: start.callbackUrl ?? "" };
  let conclusion = "success";
  let error = "";
  let result: { status: number; body: string } | null = null;
  try {
    const worker = await loadScript(env, ctx, start, scope);
    const entrypoint = worker.getEntrypoint() as unknown as {
      run(kind: string, eventJson: string, gs: Gs, run: RunContext, request?: CallbackRequest): Promise<{ status: number; body: string } | null>;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`the script ran longer than ${SCRIPT_TIMEOUT_MS / 1000} s`)), SCRIPT_TIMEOUT_MS);
    });
    try {
      result = await Promise.race([entrypoint.run(kind, start.eventJson, gs, run, request), timeout]);
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    conclusion = "infra_error";
    error = maskSecrets(err instanceof Error ? (err.stack ?? err.message) : String(err), secretVariants);
  }
  if (conclusion === "success" && gs.failed) {
    conclusion = "failure";
    error = gs.failMessage || "the script failed the run";
  }
  try {
    await api.call(WorkflowRunService.method.finishRun, {
      runToken: start.runToken,
      conclusion,
      error,
      waitForCallback: gs.waiting && !gs.finished,
      callback: kind === "callback",
    });
  } catch (err) {
    // The server settles the run when its lease runs out.
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("finish workflow run", start.run.id, sanitizeForLog(msg, secretValues, "[REDACTED]"));
  }
  return result;
}

async function startEvent(env: Env, ctx: ExecutionContext, runId: string): Promise<void> {
  const api = new Api(env.GITSLICE_API);
  let start: StartResponse;
  try {
    start = await api.call<StartResponse>(WorkflowRunService.method.startRun, {
      runId,
      dispatcherKey: env.DISPATCH_SECRET,
    });
  } catch (err) {
    if (err instanceof ApiError && err.code === "failed_precondition") {
      return; // started already, or canceled: a duplicate post
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.error("start trigger run", runId, sanitizeForLog(msg, [env.DISPATCH_SECRET], "[REDACTED]"));
    return; // the server posts it again
  }
  await execute(env, ctx, api, start, "event");
}

async function callback(env: Env, ctx: ExecutionContext, request: Request, runId: string, signature: string): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("callbacks are POSTs", { status: 405 });
  }
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_CALLBACK_BODY) {
    return new Response("callback body too large", { status: 413 });
  }
  const body = await request.text();
  if (body.length > MAX_CALLBACK_BODY) {
    return new Response("callback body too large", { status: 413 });
  }
  const api = new Api(env.GITSLICE_API);
  let start: StartResponse;
  try {
    start = await api.call<StartResponse>(WorkflowRunService.method.startCallback, {
      runId,
      dispatcherKey: env.DISPATCH_SECRET,
      callbackToken: signature,
    });
  } catch (err) {
    if (err instanceof ApiError) {
      // Async wait_for_callback HTTP automations are handled directly by the
      // server's /automation-callback/<run>/<sig> endpoint.
      if (err.code === "failed_precondition" && err.message.includes("has no worker or bash action")) {
        const forwarded = await api.forwardHTTPCallback(runId, signature, body);
        return new Response(await forwarded.text(), {
          status: forwarded.status,
          headers: { "content-type": forwarded.headers.get("content-type") ?? "application/json" },
        });
      }
      const status = err.code === "permission_denied" ? 403 : err.code === "failed_precondition" ? 410 : err.code === "not_found" ? 404 : 502;
      return new Response(err.message, { status });
    }
    throw err;
  }
  const result = await execute(env, ctx, api, start, "callback", {
    url: request.url,
    method: request.method,
    headers: [...request.headers],
    body,
  });
  if (result) return new Response(result.body, { status: result.status });
  return Response.json({ ok: true });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/run") {
      const body = await request.text();
      if (!(await verifyDispatch(env.DISPATCH_SECRET, body, request.headers.get("x-gitslice-dispatch-signature")))) {
        return new Response("bad signature", { status: 401 });
      }
      let msg: { run_id?: string; action?: string; ts?: number };
      try {
        msg = JSON.parse(body);
      } catch {
        return new Response("bad body", { status: 400 });
      }
      if (!msg.run_id || !msg.ts || Math.abs(Date.now() / 1000 - msg.ts) > 300) {
        return new Response("stale or incomplete post", { status: 400 });
      }
      if (msg.action === "bash") {
        const stub = env.BASH_RUNNER.get(env.BASH_RUNNER.idFromName(msg.run_id));
        ctx.waitUntil(stub.startRun(msg.run_id));
      } else {
        ctx.waitUntil(startEvent(env, ctx, msg.run_id));
      }
      return new Response(null, { status: 202 });
    }
    if (request.method === "POST" && url.pathname === "/cancel") {
      const body = await request.text();
      if (!(await verifyDispatch(env.DISPATCH_SECRET, body, request.headers.get("x-gitslice-dispatch-signature")))) {
        return new Response("bad signature", { status: 401 });
      }
      let msg: { run_id?: string; ts?: number };
      try {
        msg = JSON.parse(body);
      } catch {
        return new Response("bad body", { status: 400 });
      }
      if (!msg.run_id || !msg.ts || Math.abs(Date.now() / 1000 - msg.ts) > 300) {
        return new Response("stale or incomplete post", { status: 400 });
      }
      const stub = env.BASH_RUNNER.get(env.BASH_RUNNER.idFromName(msg.run_id));
      ctx.waitUntil(stub.cancelRun());
      return new Response(null, { status: 202 });
    }
    const cb = url.pathname.match(/^\/cb\/(w?run_[A-Za-z0-9]+)\/([A-Za-z0-9_-]{32,128})$/);
    if (cb) {
      return callback(env, ctx, request, cb[1], cb[2]);
    }
    if (url.pathname === "/") {
      return new Response("Gitslice workflow dispatcher\n");
    }
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
