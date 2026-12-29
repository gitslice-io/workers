# Gitslice Workers (`gitslice/workers`)

The hosted edge Workers and container execution helper for [gitslice.io](https://gitslice.io), packaged in its own disjoint slice with per-worker CI and self-contained deploy runbooks.

- **Public slice:** [`gitslice/workers`](https://gitslice.io/slices/gitslice/workers) (`//gitslice/workers`)
- **Package manager:** `pnpm` (`11.5.0`) for TypeScript Workers, plus Go `1.24+` (stdlib only) for `workflow-dispatch/gs-exec`.

## Workers Included

| Directory | Purpose | Details |
| --- | --- | --- |
| [`workflow-dispatch/`](workflow-dispatch/) | Workflow execution dispatcher (`workflows.gitslice.io`), BashRunner container images (`base`, `node`, `python`, `go`, `cloud`), and the pure-stdlib Go `gs-exec` / `gs-run` container helper | [workflow-dispatch/package.json](workflow-dispatch/package.json) |
| [`doorbell/`](doorbell/) | Low-latency CI runner wake-up doorbell & PK-fenced scheduler alarm (`doorbell.gitslice.io`) | [doorbell/package.json](doorbell/package.json) |
| [`edge-cache/`](edge-cache/) | Signed immutable blob and tree edge object cache (`objects.gitslice.io`) | [edge-cache/README.md](edge-cache/README.md) |

## Quick Start

Check out only the workers slice:

```bash
gs init gitslice/workers ./gitslice-workers
cd gitslice-workers/gitslice/workers
```

Run type-checks and unit tests for any Worker:

```bash
# TypeScript Workers (workflow-dispatch, doorbell)
cd workflow-dispatch
pnpm install --frozen-lockfile
pnpm run check
pnpm test

# Edge cache Worker
cd ../edge-cache
pnpm install --frozen-lockfile
pnpm run check
pnpm test
```

### Testing & Building `gs-exec`

`workflow-dispatch/gs-exec` is a standalone, pure-stdlib Go module (`gitslice.io/gitslice/workers/workflow-dispatch/gs-exec`) compiled into the BashRunner container images (also symlinked as `gs-run`). Its `boundary_test.go` enforces zero third-party or Gitslice core dependencies:

```bash
cd workflow-dispatch/gs-exec
GOWORK=off go vet ./...
GOWORK=off go test -count=1 ./...

# Cross-compile Linux amd64 binary into workflow-dispatch/containers/gs-exec:
cd .. && pnpm run build:exec
```

## CI & Deployment Workflows

- **Per-worker CI:** Each subdirectory (`workflow-dispatch/`, `doorbell/`, `edge-cache/`) has its own `version: 2` `.gitslice/config.yaml` and `ci/Dockerfile`, so changes to one Worker only run that Worker's checks.
- **Production deploys & teardown (`.gitslice/workflows/*.yaml`):** `deploy-dispatcher`, `deploy-dispatcher-images`, `deploy-doorbell`, `deploy-edge-cache`, and `delete-worker` live in `//gitslice/workers/.gitslice/workflows/`.

## Related Public Slices

- [`gitslice/gitslice`](https://gitslice.io/slices/gitslice/gitslice) — Go core, protobuf schemas, server, and CLI
- [`gitslice/templates`](https://gitslice.io/slices/gitslice/templates) — Official reusable first-party Gitslice workflow templates
- [`gitslice/web`](https://gitslice.io/slices/gitslice/web) — TanStack Start / React web app, docs, and blog
