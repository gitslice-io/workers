# Gitslice Workers (`gitslice/workers`)

The hosted edge Workers and container execution helper for [gitslice.io](https://gitslice.io), packaged in its own disjoint slice with per-worker CI and self-contained deploy runbooks.

- **Public slice:** [`gitslice/workers`](https://gitslice.io/slices/gitslice/workers) (`//gitslice/workers`)
- **Package manager:** `pnpm` (`11.5.0`) for TypeScript Workers, plus Go `1.24+` (stdlib only) for `automation-dispatch/gs-exec`.

## Workers Included

| Directory | Purpose | Details |
| --- | --- | --- |
| [`agents/`](agents/) | Hosted coding-agent Worker, durable sessions, and swarm orchestration | [agents/README.md](agents/README.md) |
| [`automation-dispatch/`](automation-dispatch/) | Automation execution dispatcher (`triggers.gitslice.io`), BashRunner container images (`base`, `node`, `python`, `go`, `cloud`), and the pure-stdlib Go `gs-exec` container helper | [automation-dispatch/package.json](automation-dispatch/package.json) |
| [`doorbell/`](doorbell/) | Low-latency CI runner wake-up doorbell (`doorbell.gitslice.io`) | [doorbell/package.json](doorbell/package.json) |
| [`edge-cache/`](edge-cache/) | Signed immutable blob and tree edge object cache (`objects.gitslice.io`) | [edge-cache/README.md](edge-cache/README.md) |

## Quick Start

Check out only the workers slice:

```bash
gs init gitslice/workers ./gitslice-workers
cd gitslice-workers/gitslice/workers
```

Run type-checks and unit tests for any Worker:

```bash
# TypeScript Workers (agents, automation-dispatch, doorbell)
cd automation-dispatch
pnpm install --frozen-lockfile
pnpm run check
pnpm test

# Edge cache Worker
cd ../edge-cache
pnpm install --frozen-lockfile
pnpm test
```

### Testing & Building `gs-exec`

`automation-dispatch/gs-exec` is a standalone, pure-stdlib Go module (`gitslice.io/gitslice/workers/automation-dispatch/gs-exec`) compiled into the BashRunner container images. Its `boundary_test.go` enforces zero third-party or Gitslice core dependencies:

```bash
cd automation-dispatch/gs-exec
GOWORK=off go vet ./...
GOWORK=off go test -count=1 ./...

# Cross-compile Linux amd64 binary into automation-dispatch/containers/gs-exec:
cd .. && pnpm run build:exec
```

## CI & Deployment Automations

- **Per-worker CI:** Each subdirectory (`agents/`, `automation-dispatch/`, `doorbell/`, `edge-cache/`) has its own `.gitslice/automations.yaml` and `ci/Dockerfile`, so changes to one Worker only run that Worker's checks.
- **Production deploys (`.gitslice/automations.yaml`):** `deploy-dispatcher`, `deploy-dispatcher-images`, `deploy-doorbell`, and `deploy-edge-cache` live directly in `//gitslice/workers/.gitslice/automations.yaml`.

## Related Public Slices

- [`gitslice/gitslice`](https://gitslice.io/slices/gitslice/gitslice) — Go core, protobuf schemas, server, and CLI
- [`gitslice/automations`](https://gitslice.io/slices/gitslice/automations) — Official reusable first-party Gitslice automation templates
- [`gitslice/web`](https://gitslice.io/slices/gitslice/web) — TanStack Start / React web app, docs, and blog
