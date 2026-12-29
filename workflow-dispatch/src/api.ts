// A client for the server's WorkflowRunService over Connect's JSON protocol
// (proto/core/v1/workflow.proto) and companion /v1/runs/* HTTP endpoints.
//
// Service/method descriptors and protobuf wire schemas are generated from
// `src/proto/core/v1/*.proto` via `buf generate --template buf.gen.workers.yaml`.

import {
  create,
  fromJsonString,
  isMessage,
  toJson,
  toJsonString,
  type DescMessage,
  type DescMethod,
  type DescService,
  type MessageInitShape,
  type MessageShape,
} from "@bufbuild/protobuf";
import { ChangesetSchema, DiffChangesetResponseSchema } from "./gen/proto/core/v1/changeset_pb.ts";
import { CheckAnnotationSchema, CheckVerdictSchema } from "./gen/proto/core/v1/check_pb.ts";
import { EmptySchema } from "./gen/proto/core/v1/common_pb.ts";
import {
  AppendWorkflowRunLogRequestSchema,
  FinishWorkflowRunRequestSchema,
  ReportWorkflowCheckRequestSchema,
  SetWorkflowRunDetailsUrlRequestSchema,
  SetWorkflowRunOutputRequestSchema,
  SetWorkflowRunStateRequestSchema,
  StartWorkflowCallbackRequestSchema,
  StartWorkflowRunRequestSchema,
  StartWorkflowRunResponseSchema,
  WorkflowDiffChangesetRequestSchema,
  WorkflowListDirectoryRequestSchema,
  WorkflowListDirectoryResponseSchema,
  WorkflowReadFileRequestSchema,
  WorkflowReadFileResponseSchema,
  WorkflowRunSchema,
  WorkflowRunService,
  WorkflowRunStateSchema,
  WorkflowRunTokenRequestSchema,
} from "./gen/proto/core/v1/workflow_pb.ts";

export {
  AppendWorkflowRunLogRequestSchema,
  ChangesetSchema,
  CheckAnnotationSchema,
  CheckVerdictSchema,
  DiffChangesetResponseSchema,
  EmptySchema,
  FinishWorkflowRunRequestSchema,
  ReportWorkflowCheckRequestSchema,
  SetWorkflowRunDetailsUrlRequestSchema,
  SetWorkflowRunOutputRequestSchema,
  SetWorkflowRunStateRequestSchema,
  StartWorkflowCallbackRequestSchema,
  StartWorkflowRunRequestSchema,
  StartWorkflowRunResponseSchema,
  WorkflowDiffChangesetRequestSchema,
  WorkflowListDirectoryRequestSchema,
  WorkflowListDirectoryResponseSchema,
  WorkflowReadFileRequestSchema,
  WorkflowReadFileResponseSchema,
  WorkflowRunSchema,
  WorkflowRunService,
  WorkflowRunStateSchema,
  WorkflowRunTokenRequestSchema,
  create,
  fromJsonString,
  toJson,
  toJsonString,
};

export function rpcMethodPath(method: DescMethod): string {
  return `/${method.parent.typeName}/${method.name}`;
}

export function rpcServicePrefix(service: DescService): string {
  return `/${service.typeName}/`;
}

export type WorkflowRunMethod = (typeof WorkflowRunService.method)[keyof typeof WorkflowRunService.method];

const WORKFLOW_RUN_METHODS: ReadonlyMap<string, WorkflowRunMethod> = new Map(
  Object.values(WorkflowRunService.method).map((method) => [method.name, method]),
);

// Compile-time type-safe RPC procedure paths derived directly from generated
// proto/core/v1/workflow.proto descriptors.
export const WORKFLOW_RUN_SERVICE_PREFIX = rpcServicePrefix(WorkflowRunService);

export const WORKFLOW_RUN_PATHS = {
  StartRun: rpcMethodPath(WorkflowRunService.method.startRun),
  StartCallback: rpcMethodPath(WorkflowRunService.method.startCallback),
  FinishRun: rpcMethodPath(WorkflowRunService.method.finishRun),
  AppendRunLog: rpcMethodPath(WorkflowRunService.method.appendRunLog),
  GetRunState: rpcMethodPath(WorkflowRunService.method.getRunState),
  SetRunState: rpcMethodPath(WorkflowRunService.method.setRunState),
  SetRunDetailsUrl: rpcMethodPath(WorkflowRunService.method.setRunDetailsUrl),
  SetRunOutput: rpcMethodPath(WorkflowRunService.method.setRunOutput),
  ReportCheck: rpcMethodPath(WorkflowRunService.method.reportCheck),
  ReadFile: rpcMethodPath(WorkflowRunService.method.readFile),
  ListDirectory: rpcMethodPath(WorkflowRunService.method.listDirectory),
  GetChangeset: rpcMethodPath(WorkflowRunService.method.getChangeset),
  DiffChangeset: rpcMethodPath(WorkflowRunService.method.diffChangeset),
} as const;

export type WorkflowRunMethodName = keyof typeof WORKFLOW_RUN_PATHS;

export function rpcMethodName(method: WorkflowRunMethod): WorkflowRunMethodName {
  return method.name as WorkflowRunMethodName;
}

export function resolveWorkflowRunMethod(method: WorkflowRunMethod | WorkflowRunMethodName): WorkflowRunMethod {
  if (typeof method !== "string") {
    return method;
  }
  const desc = WORKFLOW_RUN_METHODS.get(method);
  if (!desc) {
    throw new Error(`unknown ${WorkflowRunService.typeName} RPC method: ${method}`);
  }
  return desc;
}

export interface ConnectErrorDetail {
  type?: string;
  value?: string;
  debug?: unknown;
  [key: string]: unknown;
}

export interface ConnectErrorEnvelope {
  code: string;
  message: string;
  details: ConnectErrorDetail[];
}

export function parseConnectErrorEnvelope(text: string, fallbackMessage: string): ConnectErrorEnvelope {
  const trimmed = text.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as { code?: unknown; message?: unknown; details?: unknown };
        const code = typeof record.code === "string" && record.code.trim() ? record.code.trim() : "unknown";
        const message = typeof record.message === "string" && record.message.trim() ? record.message : fallbackMessage;
        const details = Array.isArray(record.details)
          ? record.details.filter((d): d is ConnectErrorDetail => Boolean(d && typeof d === "object" && !Array.isArray(d)))
          : [];
        return { code, message, details };
      }
    } catch {
      // not a Connect error body
    }
  }
  return {
    code: "unknown",
    message: trimmed || fallbackMessage,
    details: [],
  };
}

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: readonly ConnectErrorDetail[];

  constructor(code: string, message: string, status: number, details: readonly ConnectErrorDetail[] = []) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    this.details = details;
  }

  static fromResponse(status: number, text: string, fallbackMessage = `HTTP ${status}`): ApiError {
    const env = parseConnectErrorEnvelope(text, fallbackMessage);
    return new ApiError(env.code, env.message, status, env.details);
  }
}

export interface WorkflowRun {
  id: string;
  account?: string;
  workflowId: string;
  folder?: string;
  phase: string;
  conclusion?: string;
  eventKind?: string;
  commitId?: string;
  definitionCommitId?: string;
  targetRef?: string;
  targetSliceId?: string;
  targetSliceHandle?: string;
  targetSliceVersion?: string | number;
  checkoutPrefixes?: string[];
  checkoutScopeHash?: string;
  pinnedCommitId?: string;
  executionEpoch?: number;
}

const scopeEncoder = new TextEncoder();

// workflowScope binds isolate reuse and sealed secret placeholders to a single
// tenant account, folder, and script code hash.
export function workflowScope(start: Pick<StartResponse, "codeHash"> & { run?: Pick<WorkflowRun, "account" | "folder"> }): string {
  return `${start.run?.account ?? ""}:${start.run?.folder ?? ""}:${start.codeHash}`;
}

// loaderIsolateKey hashes the tenant scope and sorted network allowlist into a
// safe WorkerLoader key so isolates never cross account/folder boundaries or
// retain stale Gate network rules.
export async function loaderIsolateKey(scope: string, network: readonly string[] = []): Promise<string> {
  const normalizedNet = [...network].map((entry) => entry.trim().toLowerCase()).sort().join(",");
  const digest = await crypto.subtle.digest("SHA-256", scopeEncoder.encode(`${scope}\0${normalizedNet}`));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `workflow-${hex}`;
}

export interface StartResponse {
  run: WorkflowRun;
  executionEpoch?: number;
  leaseId?: string;
  action?: string;
  eventJson: string;
  modules: Record<string, string>;
  mainModule: string;
  codeHash: string;
  secrets?: Record<string, string>;
  reveal?: string[];
  network?: string[];
  egress?: string;
  runToken: string;
  allowedOps?: string[];
  callbackUrl?: string;
  stateJson?: string;
  deadlineUnixMs: string | number;
  bashScript?: string;
  bashRuntime?: string;
  bashSize?: string;
  bashCheckout?: string;
  bashInclude?: string[];
  bashWorkingDir?: string;
  bashEnv?: Record<string, string>;
  inputs?: Record<string, string>;
  timeoutMs?: string | number;
  checkoutLayout?: string;
  checkoutPrefixes?: string[];
  pinnedCommitId?: string;
}

export interface Annotation {
  path: string;
  line?: number;
  startLine?: number;
  endLine?: number;
  level?: string;
  message: string;
}

export interface DiffChangesetOptions {
  paths?: string[];
  fromPatchset?: string;
}

export interface DiffChangesetResult {
  changesetId: string;
  fromPatchsetId?: string;
  toPatchsetId: string;
  changedPaths: string[];
  diff: string;
}

export function normalizeAnnotations(annotations?: Annotation[]): Annotation[] | undefined {
  if (!annotations) return undefined;
  return annotations.map((a) => {
    const startLine = a.startLine ?? a.line;
    const endLine = a.endLine ?? a.line;
    const out: Annotation = {
      path: a.path,
      level: a.level,
      message: a.message,
    };
    if (startLine !== undefined) out.startLine = startLine;
    if (endLine !== undefined) out.endLine = endLine;
    return out;
  });
}

export interface CheckVerdict {
  checkKey: string;
  requirementSetId?: string;
  subjectId?: string;
  status: string;
  summary?: string;
  detailsUrl?: string;
}

export interface ApiRetryOptions {
  /** Backoff delays in milliseconds between retries. Defaults to ~30s total window. */
  delaysMs?: readonly number[];
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000] as const;

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class Api {
  private readonly base: string;
  private readonly retryDelays: readonly number[];
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(base: string, retry: ApiRetryOptions = {}) {
    this.base = base.replace(/\/$/, "");
    this.retryDelays = retry.delaysMs ?? retry.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.sleep = retry.sleep ?? defaultSleep;
  }

  private async fetchWithRetry(url: string, init: RequestInit, retryable: boolean): Promise<Response> {
    const maxAttempts = retryable ? this.retryDelays.length + 1 : 1;
    let lastErr: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const res = await fetch(url, init);
        if (!retryable || !isRetryableStatus(res.status) || attempt === maxAttempts - 1) {
          return res;
        }
        await res.arrayBuffer().catch(() => {});
      } catch (err) {
        lastErr = err;
        if (!retryable || attempt === maxAttempts - 1) {
          throw err;
        }
      }
      const delay = this.retryDelays[attempt] ?? 0;
      if (delay > 0) {
        await this.sleep(delay);
      }
    }
    throw lastErr;
  }

  private async postRpc(desc: WorkflowRunMethod, jsonBody: string): Promise<string> {
    const res = await this.fetchWithRetry(
      `${this.base}${rpcMethodPath(desc)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "Gitslice-Workflow-Dispatch/2.0" },
        body: jsonBody,
      },
      true,
    );
    const text = await res.text();
    if (!res.ok) {
      throw ApiError.fromResponse(res.status, text, `${desc.name}: HTTP ${res.status}`);
    }
    return text;
  }

  async call<T>(method: WorkflowRunMethod | WorkflowRunMethodName, body: unknown): Promise<T> {
    const desc = resolveWorkflowRunMethod(method);
    const reqMsg = isMessage(body, desc.input)
      ? body
      : fromJsonString(desc.input, JSON.stringify(body ?? {}), { ignoreUnknownFields: true });
    const text = await this.postRpc(desc, toJsonString(desc.input, reqMsg));
    const resMsg = fromJsonString(desc.output, text.trim() ? text : "{}", { ignoreUnknownFields: true });
    return toJson(desc.output, resMsg) as T;
  }

  async callProto<M extends WorkflowRunMethod>(
    method: M,
    req: MessageInitShape<M["input"]> | MessageShape<M["input"]>,
  ): Promise<MessageShape<M["output"]>> {
    const inputSchema: DescMessage = method.input;
    const outputSchema: DescMessage = method.output;
    const msg = isMessage(req, inputSchema) ? req : create(inputSchema, req as MessageInitShape<DescMessage>);
    const text = await this.postRpc(method, toJsonString(inputSchema, msg));
    return fromJsonString(outputSchema, text.trim() ? text : "{}", {
      ignoreUnknownFields: true,
    }) as MessageShape<M["output"]>;
  }

  async fetchArchive(runToken: string): Promise<Response> {
    return this.fetchWithRetry(
      `${this.base}/v1/runs/archive`,
      {
        method: "GET",
        headers: {
          authorization: `Bearer ${runToken}`,
          "user-agent": "Gitslice-Workflow-Dispatch/2.0",
        },
      },
      true,
    );
  }

  async listArtifacts(runToken: string, runId?: string): Promise<Response> {
    const qs = runId ? `?run_id=${encodeURIComponent(runId)}` : "";
    return this.fetchWithRetry(
      `${this.base}/v1/runs/artifacts${qs}`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${runToken}`, "user-agent": "Gitslice-Workflow-Dispatch/2.0" },
      },
      true,
    );
  }

  async fetchArtifact(runToken: string, name: string, runId?: string): Promise<Response> {
    const qs = runId ? `?run_id=${encodeURIComponent(runId)}` : "";
    return this.fetchWithRetry(
      `${this.base}/v1/runs/artifacts/${encodeURIComponent(name)}${qs}`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${runToken}`, "user-agent": "Gitslice-Workflow-Dispatch/2.0" },
      },
      true,
    );
  }

  async putArtifact(
    runToken: string,
    name: string,
    body: ArrayBuffer | ReadableStream<Uint8Array> | null,
    contentLength?: string,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${runToken}`,
      "content-type": "application/octet-stream",
      "user-agent": "Gitslice-Workflow-Dispatch/2.0",
    };
    if (contentLength) headers["content-length"] = contentLength;
    return fetch(`${this.base}/v1/runs/artifacts/${encodeURIComponent(name)}`, {
      method: "PUT",
      headers,
      body,
    });
  }

  async fetchCachePlan(runToken: string): Promise<Response> {
    return this.fetchWithRetry(
      `${this.base}/v1/runs/cache/plan`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${runToken}`, "user-agent": "Gitslice-Workflow-Dispatch/2.0" },
      },
      true,
    );
  }

  async fetchCache(runToken: string, queryString: string): Promise<Response> {
    return this.fetchWithRetry(
      `${this.base}/v1/runs/cache${queryString}`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${runToken}`, "user-agent": "Gitslice-Workflow-Dispatch/2.0" },
      },
      true,
    );
  }

  async putCache(
    runToken: string,
    queryString: string,
    body: ArrayBuffer | ReadableStream<Uint8Array> | null,
    contentLength?: string,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${runToken}`,
      "content-type": "application/gzip",
      "user-agent": "Gitslice-Workflow-Dispatch/2.0",
    };
    if (contentLength) headers["content-length"] = contentLength;
    return fetch(`${this.base}/v1/runs/cache${queryString}`, {
      method: "PUT",
      headers,
      body,
    });
  }

  async uploadCodeIntel(
    runToken: string,
    queryString: string,
    body: ArrayBuffer | ReadableStream<Uint8Array> | null,
    contentLength?: string,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${runToken}`,
      "content-type": "application/octet-stream",
      "user-agent": "Gitslice-Workflow-Dispatch/2.0",
    };
    if (contentLength) headers["content-length"] = contentLength;
    return fetch(`${this.base}/v1/runs/codeintel${queryString}`, {
      method: "POST",
      headers,
      body,
    });
  }

  async forwardHTTPCallback(runId: string, token: string, body: string): Promise<Response> {
    return this.fetchWithRetry(
      `${this.base}/v1/runs/callback/${encodeURIComponent(runId)}/${encodeURIComponent(token)}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Gitslice-Workflow-Dispatch/2.0",
        },
        body,
      },
      true,
    );
  }
}
