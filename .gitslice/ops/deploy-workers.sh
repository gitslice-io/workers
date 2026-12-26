#!/usr/bin/env bash
# Cloudflare Workers runbook for //gitslice/workers (.gitslice/automations.yaml).
# Runs on @gitslice/prod-vm-runners with checkout: folder (cwd is //gitslice/workers).
set -euo pipefail

op="${OP:?OP names the operation}"
account="02fa014ee5c259f9cb1e01cf224ae197"
export CLOUDFLARE_ACCOUNT_ID="$account" WRANGLER_SEND_METRICS=false CI=1
CACHE_ROOT="${HOME:-/tmp}/.cache/gitslice-deploy"
PNPM_VERSION="11.5.0"
export pnpm_config_store_dir="$CACHE_ROOT/pnpm-store"
export pnpm_config_verify_deps_before_run=false
mkdir -p "$pnpm_config_store_dir"

if ! command -v pnpm >/dev/null 2>&1; then
  pnpm_tool="$CACHE_ROOT/pnpm-tool-$PNPM_VERSION"
  if [ ! -x "$pnpm_tool/node_modules/.bin/pnpm" ]; then
    echo "[cache] installing pnpm@$PNPM_VERSION into $pnpm_tool"
    rm -rf "$pnpm_tool"
    mkdir -p "$pnpm_tool"
    npm --prefix "$pnpm_tool" install --no-audit --no-fund --loglevel=error "pnpm@$PNPM_VERSION"
  fi
  export PATH="$pnpm_tool/node_modules/.bin:$PATH"
fi

copy_tree() {
  local src="$1" dst="$2"
  local dst_parent src_dev dst_dev
  dst_parent="$(dirname "$dst")"
  mkdir -p "$dst_parent"
  rm -rf "$dst"
  src_dev="$(stat -c '%d' "$src" 2>/dev/null || stat -f '%d' "$src" 2>/dev/null || true)"
  dst_dev="$(stat -c '%d' "$dst_parent" 2>/dev/null || stat -f '%d' "$dst_parent" 2>/dev/null || true)"
  if [ -n "$src_dev" ] && [ "$src_dev" = "$dst_dev" ]; then
    if cp -al "$src" "$dst" 2>/dev/null; then
      return 0
    fi
    rm -rf "$dst"
  fi
  cp -a "$src" "$dst"
}

ensure_node_modules() {
  local dir="$1" name="$2"
  local lock_hash cache_nm tmp_nm
  lock_hash="$(cat "$dir/pnpm-lock.yaml" "$dir/pnpm-workspace.yaml" 2>/dev/null | sha256sum | awk '{print substr($1,1,16)}')"
  cache_nm="$CACHE_ROOT/nm-${name}-${lock_hash}"
  if [ -d "$cache_nm" ]; then
    if [ -f "$cache_nm/.modules.yaml" ]; then
      echo "[cache] node_modules hit ($name/$lock_hash)"
      if copy_tree "$cache_nm" "$dir/node_modules" && [ -f "$dir/node_modules/.modules.yaml" ]; then
        return 0
      fi
      echo "[cache] node_modules restore failed ($name/$lock_hash); rebuilding"
    else
      echo "[cache] node_modules invalid ($name/$lock_hash); rebuilding"
    fi
    rm -rf "$cache_nm" "$dir/node_modules"
  fi
  echo "[cache] node_modules miss ($name/$lock_hash); running pnpm install"
  (cd "$dir" && pnpm install --frozen-lockfile --prefer-offline)
  tmp_nm="$CACHE_ROOT/.nm-${name}-${lock_hash}.$$"
  if copy_tree "$dir/node_modules" "$tmp_nm" && [ -f "$tmp_nm/.modules.yaml" ]; then
    if [ ! -d "$cache_nm" ]; then
      mv "$tmp_nm" "$cache_nm" || rm -rf "$tmp_nm"
    else
      rm -rf "$tmp_nm"
    fi
    ls -dt "$CACHE_ROOT"/nm-"${name}"-* 2>/dev/null | tail -n +3 | xargs -r rm -rf
  else
    rm -rf "$tmp_nm"
  fi
}

deploy_config() {
  node -e '
    const fs = require("fs");
    const [dir, edit] = process.argv.slice(1);
    const src = fs.readFileSync(dir + "/wrangler.jsonc", "utf8").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    const cfg = JSON.parse(src);
    delete cfg["$schema"];
    eval(edit);
    fs.writeFileSync(dir + "/wrangler.automation.json", JSON.stringify(cfg, null, 2));
  ' "$1" "$2"
}

upload_and_deploy() {
  local dir="$1" out version
  out="$(cd "$dir" && pnpm exec wrangler versions upload -c wrangler.automation.json --message "gitslice automation $op" 2>&1)" || { echo "$out"; return 1; }
  echo "$out" | grep -v -i token | tail -4
  version="$(echo "$out" | sed -n 's/.*Worker Version ID: *\([0-9a-f-]\{36\}\).*/\1/p' | tail -1)"
  [ -n "$version" ] || { echo "no version id in wrangler's output" >&2; return 1; }
  echo "deploying version $version"
  (cd "$dir" && pnpm exec wrangler versions deploy "$version@100%" -c wrangler.automation.json -y 2>&1 | grep -v -i token | tail -3)
}

cf_curl() {
  local token="${CLOUDFLARE_API_TOKEN:-}"
  case "$token" in
    *$'\n'*|*$'\r'*)
      echo "CLOUDFLARE_API_TOKEN contains invalid control characters" >&2
      return 1
      ;;
  esac
  local cfg escaped rc=0
  cfg="$(mktemp)"
  chmod 0600 "$cfg"
  escaped="${token//\\/\\\\}"
  escaped="${escaped//\"/\\\"}"
  printf 'header = "Authorization: Bearer %s"\n' "$escaped" > "$cfg"
  curl -K "$cfg" "$@" || rc=$?
  rm -f "$cfg"
  return "$rc"
}

cf_api_status() {
  local method="$1" path="$2" out_file="$3"
  cf_curl -sS -o "$out_file" -w '%{http_code}' -X "$method" \
    -H 'Content-Type: application/json' \
    "https://api.cloudflare.com/client/v4/accounts/$account/$path"
}

case "$op" in
  deploy-dispatcher)
    ensure_node_modules automation-dispatch automation-dispatch
    deploy_config automation-dispatch '
      const lock = JSON.parse(fs.readFileSync(dir + "/containers/images.lock.json", "utf8"));
      for (const c of cfg.containers ?? []) {
        c.images = Object.fromEntries(Object.keys(c.images ?? {}).map((name) => {
          if (!lock[name]) throw new Error("containers/images.lock.json has no image " + name);
          return [name, { image: lock[name] }];
        }));
      }'
    echo "deploying the dispatcher from VM runner"
    upload_and_deploy automation-dispatch
    ;;

  deploy-doorbell)
    ensure_node_modules doorbell doorbell
    deploy_config doorbell 'delete cfg.containers; cfg.vars.RUNNER_DAEMON_ID = "";'
    (cd doorbell && pnpm exec wrangler deploy -c wrangler.automation.json 2>&1 | grep -v -i token | tail -6)
    ;;

  deploy-edge-cache)
    ensure_node_modules edge-cache edge-cache
    (cd edge-cache && pnpm exec wrangler deploy --message "gitslice automation $op" 2>&1 | grep -v -i token | tail -6)
    curl -fsS -o /dev/null --retry 3 --retry-all-errors https://objects.gitslice.io/healthz && echo "https://objects.gitslice.io/healthz answers"
    ;;

  delete-worker)
    worker_name="${INPUT_WORKER_NAME:-}"
    queue_name="${INPUT_QUEUE_NAME:-}"
    dry_run="${INPUT_DRY_RUN:-false}"

    if ! [[ "$worker_name" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]]; then
      echo "invalid worker_name: '$worker_name'" >&2
      exit 1
    fi
    if [ -n "$queue_name" ] && ! [[ "$queue_name" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]]; then
      echo "invalid queue_name: '$queue_name'" >&2
      exit 1
    fi

    # Refuse to delete core production Workers or any Worker still declared in //gitslice/workers.
    case "$worker_name" in
      gitslice-web|gitslice-edge-cache|gitslice-doorbell|gitslice-automation-dispatch|gitslice-api)
        echo "refusing to delete protected production Worker '$worker_name'" >&2
        exit 1
        ;;
    esac
    active_match="$(node -e '
      const fs = require("fs");
      const target = process.argv[1];
      for (const file of process.argv.slice(2)) {
        if (!fs.existsSync(file)) continue;
        const raw = fs.readFileSync(file, "utf8").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
        try {
          const cfg = JSON.parse(raw);
          if (cfg && cfg.name === target) {
            process.stdout.write(file);
            process.exit(0);
          }
        } catch {}
      }
    ' "$worker_name" ./*/wrangler.jsonc)"
    if [ -n "$active_match" ]; then
      echo "refusing to delete Worker '$worker_name': still declared in $active_match (remove it from the repo first)" >&2
      exit 1
    fi

    tmp_resp="$(mktemp)"
    trap 'rm -f "$tmp_resp"' EXIT

    echo "==> Checking Worker '$worker_name' (dry_run=$dry_run)"
    code="$(cf_api_status GET "workers/scripts/$worker_name" "$tmp_resp")"
    worker_exists="false"
    if [ "$code" = "200" ]; then
      worker_exists="true"
      echo "found Worker script '$worker_name'"
    elif [ "$code" = "404" ]; then
      echo "Worker script '$worker_name' does not exist (already deleted)"
    else
      echo "GET workers/scripts/$worker_name returned HTTP $code" >&2
      cat "$tmp_resp" >&2
      exit 1
    fi

    # Inspect custom domains attached to this Worker.
    dom_code="$(cf_api_status GET "workers/domains" "$tmp_resp")"
    if [ "$dom_code" = "200" ]; then
      domains="$(node -e '
        const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
        const target = process.argv[2];
        for (const item of d.result || []) {
          if (item.service === target) console.log(item.id + "\t" + item.hostname);
        }
      ' "$tmp_resp" "$worker_name")"
      if [ -n "$domains" ]; then
        echo "custom domains bound to '$worker_name':"
        printf '%s\n' "$domains"
      else
        echo "no custom domains bound to '$worker_name'"
      fi
    fi

    # Optional Queue + Event Subscription lookup.
    queue_id=""
    sub_ids=""
    if [ -n "$queue_name" ]; then
      echo "==> Checking Queue '$queue_name'"
      q_code="$(cf_api_status GET "queues" "$tmp_resp")"
      if [ "$q_code" = "200" ]; then
        queue_id="$(node -e '
          const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
          const target = process.argv[2];
          const hit = (d.result || []).find((q) => q.queue_name === target);
          if (hit) process.stdout.write(hit.queue_id || "");
        ' "$tmp_resp" "$queue_name")"
        if [ -n "$queue_id" ]; then
          echo "found Queue '$queue_name' (id=$queue_id)"
        else
          echo "Queue '$queue_name' does not exist (already deleted)"
        fi
      else
        echo "warning: GET queues returned HTTP $q_code (token may lack Queues permission; continuing)"
      fi

      if [ -n "$queue_id" ]; then
        s_code="$(cf_api_status GET "event_subscriptions/subscriptions" "$tmp_resp")"
        if [ "$s_code" = "200" ]; then
          sub_ids="$(node -e '
            const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
            const qid = process.argv[2];
            for (const sub of d.result || []) {
              const dest = sub.destination || {};
              if (dest.queue_id === qid || dest.id === qid) {
                console.log(sub.id + "\t" + (sub.source?.type || "") + "\t" + (sub.events || []).join(","));
              }
            }
          ' "$tmp_resp" "$queue_id")"
          if [ -n "$sub_ids" ]; then
            echo "event subscriptions targeting Queue '$queue_name':"
            printf '%s\n' "$sub_ids"
          fi
        fi
      fi
    fi

    if [ "$dry_run" = "true" ]; then
      echo "==> dry_run=true: no resources were modified"
      exit 0
    fi

    if [ -n "$sub_ids" ]; then
      while IFS=$'\t' read -r sid _rest; do
        [ -n "$sid" ] || continue
        echo "==> Deleting event subscription $sid"
        dc="$(cf_api_status DELETE "event_subscriptions/subscriptions/$sid" "$tmp_resp")"
        if [ "$dc" -lt 200 ] || [ "$dc" -ge 300 ]; then
          echo "DELETE event_subscriptions/subscriptions/$sid returned HTTP $dc" >&2
          cat "$tmp_resp" >&2
          exit 1
        fi
      done <<< "$sub_ids"
    fi

    if [ "$worker_exists" = "true" ]; then
      echo "==> Deleting Worker '$worker_name' (?force=true)"
      dc="$(cf_api_status DELETE "workers/scripts/$worker_name?force=true" "$tmp_resp")"
      if [ "$dc" -lt 200 ] || [ "$dc" -ge 300 ]; then
        echo "DELETE workers/scripts/$worker_name?force=true returned HTTP $dc" >&2
        cat "$tmp_resp" >&2
        exit 1
      fi
      verify_code="$(cf_api_status GET "workers/scripts/$worker_name" "$tmp_resp")"
      if [ "$verify_code" != "404" ]; then
        echo "expected HTTP 404 after deleting '$worker_name', got $verify_code" >&2
        exit 1
      fi
      echo "deleted Worker '$worker_name' (verified HTTP 404)"
    fi

    if [ -n "$queue_id" ]; then
      echo "==> Deleting Queue '$queue_name' (id=$queue_id)"
      dc="$(cf_api_status DELETE "queues/$queue_id" "$tmp_resp")"
      if [ "$dc" -lt 200 ] || [ "$dc" -ge 300 ]; then
        echo "DELETE queues/$queue_id returned HTTP $dc" >&2
        cat "$tmp_resp" >&2
        exit 1
      fi
      echo "deleted Queue '$queue_name' (id=$queue_id)"
    fi
    ;;

  *)
    echo "not an operation: $op" >&2
    exit 1
    ;;
esac
