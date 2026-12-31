# Workers Agent Guide (`workers/`)

Scoped rules for Gitslice's Cloudflare Workers (`workflow-dispatch/`, `doorbell/`, `edge-cache/`) and `workflow-dispatch/gs-exec`.

- **Per-worker isolation & verification:** each worker owns its own `package.json`, `pnpm-lock.yaml`, and `.gitslice/config.yaml`. Always run `pnpm run check && pnpm test` in every modified worker (including `edge-cache`), and `GOWORK=off go vet ./... && GOWORK=off go test -count=1 ./...` in `workflow-dispatch/gs-exec`.
- **Container `node_modules` cleanup:** whenever a CI container symlinks `/deps/node_modules`, clean it up on exit (`trap '[ "$created_nm" = 1 ] && rm -f node_modules' EXIT`) so `gs ci` never leaves a dirty symlink in the workspace.
- **Node TypeScript runner split:** `workflow-dispatch` and `doorbell` run `node --experimental-strip-types` (forbids TS `enum`s and constructor parameter properties); `edge-cache` uses `node --experimental-transform-types`.
- **Generated files:** never hand-edit `edge-cache/src/gen/` or `workflow-dispatch/src/gen/` — regenerate via `make proto` from sibling `../src/`.
- **2-step worker retirement:** remove a retiring worker's `.gitslice/config.yaml` on `main` first, then delete its directory in a follow-up changeset (CI reads required checks from `main`).
- **Edge & Node stream traps:**
  - Never set fixed `Content-Length` on streamed gRPC-Web responses (`edge-cache/src/grpc.ts` / `grpc_proxy.ts`).
  - Cancel both branches of `tee()` / `clone()` on error or early exit to avoid Worker deadlock warnings.
  - Pass `duplex: "half"` when sending a `ReadableStream` body to `fetch()`.
  - Check each worker's `wrangler.*` `name` for deployed Worker names (`gitslice-trigger-dispatch` in `workflow-dispatch/`, `gitslice-doorbell`, `gitslice-edge-cache`).
