import type { EdgeCacheLike, ExecutionContextLike } from "../src/types.ts";

export class MemoryCache implements EdgeCacheLike {
  private entries = new Map<string, { status: number; headers: [string, string][]; body: ArrayBuffer }>();

  keys(): string[] {
    return [...this.entries.keys()];
  }

  async match(request: RequestInfo | URL): Promise<Response | undefined> {
    const key = typeof request === "string" ? request : request instanceof URL ? request.toString() : request.url;
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    return new Response(hit.body.slice(0), { status: hit.status, headers: hit.headers });
  }

  async put(request: RequestInfo | URL, response: Response): Promise<void> {
    const key = typeof request === "string" ? request : request instanceof URL ? request.toString() : request.url;
    const body = await response.arrayBuffer();
    const headers: [string, string][] = [];
    response.headers.forEach((value, name) => {
      headers.push([name, value]);
    });
    this.entries.set(key, { status: response.status, headers, body });
  }
}

export function makeCtx(): { ctx: ExecutionContextLike; drain: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil(p: Promise<unknown>) {
        pending.push(p);
      },
    },
    async drain() {
      await Promise.all(pending.splice(0));
    },
  };
}
