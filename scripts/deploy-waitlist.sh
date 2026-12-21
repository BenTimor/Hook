#!/usr/bin/env bash
#
# Deploy the Hook landing page + waitlist API.
#
#   ./scripts/deploy-waitlist.sh
#
# What it does:
#   1. builds the site locally (tsc + vite → dist-waitlist/), unless SKIP_BUILD=1
#      (GitHub Actions builds once in the verify job and passes the artifact on)
#   2. fingerprints what the server container runs (scripts/site-source-hash.mjs)
#      and streams the source into /opt/hook-web/app only when that changed
#   3. streams dist-waitlist/ into /opt/hook-web/site (served by Caddy)
#   4. syncs docker-compose.yml + hookcode.caddy, reloads Caddy only if changed
#   5. rebuilds and restarts the hook-waitlist container only when the image
#      changed; a site-only deploy leaves the API running untouched
#   6. probes the live routes
#
# REBUILD_IMAGE=1 forces step 5 and records the new fingerprint afterwards.
#
# HOOK_CREDITS=enforce turns metering on: a request through Hook's own models is
# refused unless the account's prepaid balance covers it, so an account either
# brings its own model provider or spends credits. Pass HOOK_CREDITS= (empty) to
# stop enforcing; leaving the variable unset changes nothing on the server,
# because the switch is the server's `.env` and not a build input.
#
#   HOOK_CREDITS=enforce ./scripts/deploy-waitlist.sh
#
# Secrets never leave the server: /opt/hook-web/.env is created once with a
# generated session secret and left alone on later deploys. Add your Google
# OAuth client ID/secret there, then `cd /opt/hook-web && docker compose up -d`.
#
# SSH uses your agent (Bitwarden) when it is available and falls back to
# ~/.ssh/hetzner_root. Override the target with DEPLOY_HOST / DEPLOY_DIR /
# DEPLOY_DOMAIN / DEPLOY_KEY if the server moves.
#
set -euo pipefail

HOST="${DEPLOY_HOST:-root@162.55.185.23}"
DIR="${DEPLOY_DIR:-/opt/hook-web}"
DOMAIN="${DEPLOY_DOMAIN:-hookcode.io}"
CADDY_CONTAINER="${CADDY_CONTAINER:-hook-web-caddy-1}"
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=10)

# Use a local key when one exists; the agent still works as a second identity
# (Bitwarden's agent is not always running).
SSH_KEY="${DEPLOY_KEY:-$HOME/.ssh/hetzner_root}"
if [ -f "$SSH_KEY" ]; then SSH_OPTS+=(-i "$SSH_KEY"); fi

# On Windows/git-bash, the Bitwarden agent is exposed as a named pipe
# (SSH_AUTH_SOCK=//./pipe/openssh-ssh-agent) which only the Windows OpenSSH
# binary can talk to. Prefer it when it exists.
if [ -z "${SSH_BIN:-}" ]; then
  for candidate in /c/Windows/System32/OpenSSH/ssh.exe ssh; do
    if command -v "$candidate" >/dev/null 2>&1; then SSH_BIN="$candidate"; break; fi
  done
fi

cd "$(dirname "$0")/.."

step() { printf '\n\033[1m→ %s\033[0m\n' "$1"; }
ssh_do() { "$SSH_BIN" "${SSH_OPTS[@]}" "$HOST" "$@"; }

if [ "${SKIP_BUILD:-0}" = 1 ]; then
  step "Using prebuilt dist-waitlist/ and apps/web/dist (SKIP_BUILD=1)"
  if [ ! -f dist-waitlist/index.html ]; then
    echo "  !! dist-waitlist/index.html missing — run pnpm waitlist:build first" >&2
    exit 1
  fi
  if [ ! -f apps/web/dist/index.html ]; then
    echo "  !! apps/web/dist/index.html missing — run pnpm web:build first" >&2
    exit 1
  fi
  if [ ! -f apps/workspace-web/dist/index.html ]; then
    echo "  !! apps/workspace-web/dist/index.html missing — run pnpm workspace-web:build first" >&2
    exit 1
  fi
else
  step "Building the landing page"
  pnpm waitlist:build
  # The tab is the engine compiled to wasm, so this needs the wasm32 target and
  # `wasm-bindgen-cli` (pinned to Cargo.lock's version) on the machine that
  # deploys, not on the server: the output is static files.
  step "Building the tab (wasm + vite)"
  pnpm web:build
  # Workspace is the desktop product's own UI in a page: no wasm, no engine, so
  # this is a Vite build and nothing else.
  step "Building the workspace tab (vite)"
  pnpm workspace-web:build
fi

# The container only has to be rebuilt when something it runs changed. The
# fingerprint is recorded on the server by the last rebuild, so a copy, layout
# or stylesheet change ships the static build alone: twenty seconds instead of
# a cold `pnpm install` on the box.
IMAGE_HASH="$(node scripts/site-source-hash.mjs)"
REMOTE_HASH="$(ssh_do "cat '$DIR/.image-hash' 2>/dev/null || true" | tr -d '\r\n')"
if [ "${REBUILD_IMAGE:-0}" = 1 ] || [ "$IMAGE_HASH" != "$REMOTE_HASH" ]; then
  IMAGE_CHANGED=1
  step "Uploading source → $HOST:$DIR/app (image ${IMAGE_HASH:0:11})"
  # Only tracked / gitignore-visible files: src-tauri is 11 GB locally and none
  # of it is needed for the waitlist image.
  FILES="$(mktemp)"
  trap 'rm -f "$FILES"' EXIT
  git ls-files --cached --others --exclude-standard \
    | grep -v -e '^src-tauri/' -e '^harness\.config' > "$FILES"
  tar --owner=0 --group=0 --numeric-owner -czf - -T "$FILES" |
    ssh_do "rm -rf '$DIR/app' && mkdir -p '$DIR/app' && tar -xzf - -C '$DIR/app'"
  echo "  $(wc -l < "$FILES") files"
else
  IMAGE_CHANGED=0
  step "Server image unchanged (${IMAGE_HASH:0:11})"
fi
step "Uploading dist-waitlist/ → $HOST:$DIR/site"
# Unpacked beside the live tree and then moved into it, never by replacing
# $DIR/site itself. Caddy bind-mounts that directory and a mount holds the inode
# it was created with, so `rm -rf site && mkdir site` leaves the container
# serving the old, emptied one: /api keeps answering (that is a container) while
# every static path 404s. The same trap as the site blocks below, one level up.
tar --owner=0 --group=0 --numeric-owner -czf - -C dist-waitlist . |
  ssh_do "rm -rf '$DIR/site.new' && mkdir -p '$DIR/site.new' && tar -xzf - -C '$DIR/site.new' &&
          mkdir -p '$DIR/site' &&
          find '$DIR/site' -mindepth 1 -maxdepth 1 -exec rm -rf {} + &&
          find '$DIR/site.new' -mindepth 1 -maxdepth 1 -exec mv -t '$DIR/site/' {} + &&
          rmdir '$DIR/site.new'"

step "Uploading apps/web/dist → $HOST:$DIR/chat"
# Same shape as the site, and for the same reason: `$DIR/chat` is a bind mount, so
# it is filled rather than replaced.
tar --owner=0 --group=0 --numeric-owner -czf - -C apps/web/dist . |
  ssh_do "rm -rf '$DIR/chat.new' && mkdir -p '$DIR/chat.new' && tar -xzf - -C '$DIR/chat.new' &&
          mkdir -p '$DIR/chat' &&
          find '$DIR/chat' -mindepth 1 -maxdepth 1 -exec rm -rf {} + &&
          find '$DIR/chat.new' -mindepth 1 -maxdepth 1 -exec mv -t '$DIR/chat/' {} + &&
          rmdir '$DIR/chat.new'"

step "Uploading apps/workspace-web/dist → $HOST:$DIR/workspace"
# Filled, never replaced: `$DIR/workspace` is a bind mount, and a mount holds the
# inode it was created with.
tar --owner=0 --group=0 --numeric-owner -czf - -C apps/workspace-web/dist . |
  ssh_do "rm -rf '$DIR/workspace.new' && mkdir -p '$DIR/workspace.new' && tar -xzf - -C '$DIR/workspace.new' &&
          mkdir -p '$DIR/workspace' &&
          find '$DIR/workspace' -mindepth 1 -maxdepth 1 -exec rm -rf {} + &&
          find '$DIR/workspace.new' -mindepth 1 -maxdepth 1 -exec mv -t '$DIR/workspace/' {} + &&
          rmdir '$DIR/workspace.new'"

COMPOSE_CHANGED=0
step "Syncing $DIR/docker-compose.yml"
ssh_do "cat > '$DIR/docker-compose.yml.new'" < infra/docker-compose.yml
if ssh_do "cmp -s '$DIR/docker-compose.yml' '$DIR/docker-compose.yml.new'"; then
  ssh_do "rm -f '$DIR/docker-compose.yml.new'"
  echo "  unchanged"
else
  ssh_do "mv '$DIR/docker-compose.yml.new' '$DIR/docker-compose.yml'"
  echo "  updated"
  COMPOSE_CHANGED=1
fi

CADDY_CHANGED=0
# The site blocks live in their own directory so the Caddy container can mount
# it as a whole: the swap below replaces each file's inode, which a single-file
# bind mount would not see.
step "Preparing $DIR/caddy"
ssh_do "mkdir -p '$DIR/caddy'"
for CADDY_FILE in Caddyfile hookcode.caddy preview.caddy chat.caddy workspace.caddy byok.caddy; do
  step "Syncing $DIR/caddy/$CADDY_FILE"
  ssh_do "cat > '$DIR/caddy/$CADDY_FILE.new'" < "infra/$CADDY_FILE"
  if ssh_do "cmp -s '$DIR/caddy/$CADDY_FILE' '$DIR/caddy/$CADDY_FILE.new'"; then
    ssh_do "rm -f '$DIR/caddy/$CADDY_FILE.new'"
    echo "  unchanged"
  else
    ssh_do "mv '$DIR/caddy/$CADDY_FILE.new' '$DIR/caddy/$CADDY_FILE'"
    echo "  updated"
    CADDY_CHANGED=1
  fi
done

# The wildcard certificate for *.preview.hookcode.io is renewed by certbot's
# Cloudflare DNS-01 plugin, outside Caddy, and Caddy is reloaded afterwards.
step "Installing the preview certificate renewal"
ssh_do "cat > /etc/cron.d/hook-preview-cert" < infra/hook-preview-cert.cron
ssh_do "chmod 644 /etc/cron.d/hook-preview-cert"

step "Bootstrapping $DIR/.env + data volume"
ssh_do "DIR='$DIR' DOMAIN='$DOMAIN' bash -s" <<'REMOTE'
set -euo pipefail
mkdir -p "$DIR/site" "$DIR/data" "$DIR/data/releases"
# The container runs as uid 1000 (node) and writes the SQLite file here.
chown 1000:1000 "$DIR/data" "$DIR/data/releases"
if [ ! -s "$DIR/.env" ]; then
  cat > "$DIR/.env" <<ENV
WAITLIST_ORIGIN=https://$DOMAIN
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
WAITLIST_SESSION_SECRET=$(openssl rand -hex 32)
HOOK_PROVIDER_SECRET=$(openssl rand -hex 32)
WAITLIST_DB_PATH=/data/signups.sqlite
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_MODEL=deepseek-flash
DEEPSEEK_API_KEY=
DEEPSEEK_SESSION_HEADER=
DEEPSEEK_SEARCH_BASE_URL=
DEEPSEEK_SEARCH_API_KEY=
OPENCODE_GO_API_KEY=
HOOK_MODEL_ID=hook
HOOK_CREDITS=
OPENROUTER_BASE_URL=https://openrouter.ai/api/v1
OPENROUTER_IMAGE_MODEL=meta/muse-image
OPENROUTER_IMAGE_FORMAT=png
OPENROUTER_API_KEY=
DOWNLOAD_DIR=/data/releases
PORT=5173
ENV
  chmod 600 "$DIR/.env"
  echo "  created .env — Google credentials are still empty"
else
  # Existing deployments predate the API proxy. Add any missing keys without
  # touching values that are already configured.
  ensure_env() {
    key="$1"; value="$2"
    if ! grep -q "^$key=" "$DIR/.env"; then
      printf '%s=%s\n' "$key" "$value" >> "$DIR/.env"
      echo "  added $key to .env"
    fi
  }
  ensure_env DEEPSEEK_BASE_URL https://api.deepseek.com
  ensure_env DEEPSEEK_MODEL deepseek-flash
  ensure_env DEEPSEEK_API_KEY ""
  # A gateway that routes each request by a session header (OpenCode Go answers
  # 400 MissingSessionID without one) names it here. Empty sends none, which is
  # what DeepSeek wants.
  ensure_env DEEPSEEK_SESSION_HEADER ""
  # The search tool is a second upstream. Empty means "same as the chat
  # provider", so a deployment that moves the chat to a gateway without a
  # search API keeps a DeepSeek base and key here.
  ensure_env DEEPSEEK_SEARCH_BASE_URL ""
  ensure_env DEEPSEEK_SEARCH_API_KEY ""
  # OpenCode Go's own key (server/providers/opencode-go.json). Each catalogue
  # provider names its vendor's key, so two providers can be served at once; the
  # migration below fills it on a deployment that predates the split.
  ensure_env OPENCODE_GO_API_KEY ""
  ensure_env HOOK_MODEL_ID hook
  # Prepaid credits (server/credits.mjs). Empty is the default and refuses
  # nothing: an account that has not been given credits is still served. The
  # switch below sets it deliberately; add credits first (--credits-add), or
  # every request through Hook's own models starts failing.
  ensure_env HOOK_CREDITS ""
  # Picture generation (server/images.mjs). The key stays here and never reaches
  # a build; empty means the tools answer "not set up" instead of failing later.
  ensure_env OPENROUTER_BASE_URL https://openrouter.ai/api/v1
  ensure_env OPENROUTER_IMAGE_MODEL meta/muse-image
  ensure_env OPENROUTER_IMAGE_FORMAT png
  ensure_env OPENROUTER_API_KEY ""
  ensure_env DOWNLOAD_DIR /data/releases
  # Encrypts the personal model keys a paid account syncs (server/provider.mjs).
  # Generated once; rotating it makes saved keys unreadable, which the app heals
  # by the user saving the endpoint again.
  ensure_env HOOK_PROVIDER_SECRET "$(openssl rand -hex 32)"

  # One-time split of the two credentials a two-vendor deployment needs.
  # `DEEPSEEK_API_KEY` used to hold whatever the chat upstream's key was, so on a
  # deployment pointed at OpenCode Go it holds an `oc_` key — and the DeepSeek
  # provider then had no key of its own, which is why picking its models reached
  # the wrong gateway. The `oc_` key moves to OPENCODE_GO_API_KEY, and
  # DEEPSEEK_API_KEY takes the DeepSeek platform key the same deployment already
  # has for its search tool. Runs only on that old shape, once; a deployment with
  # both keys already set is untouched. Values never leave the server.
  key_of() { grep -m1 "^$1=" "$DIR/.env" 2>/dev/null | cut -d= -f2- | tr -d '\r\n'; }
  split_keys() {
    [ -z "$(key_of OPENCODE_GO_API_KEY)" ] || return 0
    case "$(key_of DEEPSEEK_API_KEY)" in oc_?*) : ;; *) return 0 ;; esac
    case "$(key_of DEEPSEEK_SEARCH_API_KEY)" in sk-?*) : ;; *) return 0 ;; esac
    opencode_key="$(key_of DEEPSEEK_API_KEY)"
    deepseek_key="$(key_of DEEPSEEK_SEARCH_API_KEY)"
    sed -i "s|^DEEPSEEK_API_KEY=.*|DEEPSEEK_API_KEY=$deepseek_key|" "$DIR/.env"
    printf 'OPENCODE_GO_API_KEY=%s\n' "$opencode_key" >> "$DIR/.env"
    echo "  split keys: OpenCode Go -> OPENCODE_GO_API_KEY, DeepSeek -> DEEPSEEK_API_KEY"
  }
  split_keys
  echo "  kept existing .env"
fi
if docker ps --format '{{.Names}}' | grep -qx scout-caddy-1; then
  if ! grep -q 'import /srv/hook-web' /opt/scout/Caddyfile 2>/dev/null; then
    echo "  !! /opt/scout/Caddyfile lost its 'import /srv/hook-web/*.caddy' line"
    echo "     (a scout redeploy resets it — re-add the import + the caddy volume)"
  fi
fi
REMOTE

# The enforcement switch is server state, not a build input, so it is set here
# rather than uploaded: a deploy that does not name it leaves it alone.
ENV_CHANGED=0
if [ -n "${HOOK_CREDITS+set}" ]; then
  case "$HOOK_CREDITS" in
    "" | enforce) ;;
    *)
      echo "  !! HOOK_CREDITS must be 'enforce' or empty, not '$HOOK_CREDITS'" >&2
      exit 1
      ;;
  esac
  step "Credits enforcement → ${HOOK_CREDITS:-off}"
  CURRENT_CREDITS="$(ssh_do "grep -m1 '^HOOK_CREDITS=' '$DIR/.env' 2>/dev/null | cut -d= -f2- | tr -d '\r\n'" || true)"
  if [ "$CURRENT_CREDITS" = "$HOOK_CREDITS" ]; then
    echo "  unchanged"
  else
    ssh_do "touch '$DIR/.env'
            if grep -q '^HOOK_CREDITS=' '$DIR/.env'; then
              sed -i 's|^HOOK_CREDITS=.*|HOOK_CREDITS=$HOOK_CREDITS|' '$DIR/.env'
            else
              printf 'HOOK_CREDITS=%s\n' '$HOOK_CREDITS' >> '$DIR/.env'
            fi"
    echo "  set (was ${CURRENT_CREDITS:-unset})"
    ENV_CHANGED=1
  fi
fi

if [ "$IMAGE_CHANGED" = 1 ]; then
  step "Rebuilding hook-waitlist"
  BUILD_LOG="$(mktemp)"
  if ssh_do "cd '$DIR' && docker compose --progress plain build waitlist" > "$BUILD_LOG" 2>&1; then
    tail -6 "$BUILD_LOG"
    rm -f "$BUILD_LOG"
  else
    cat "$BUILD_LOG" >&2
    rm -f "$BUILD_LOG"
    exit 1
  fi
elif [ "$COMPOSE_CHANGED" = 1 ]; then
  step "Recreating hook-waitlist (docker-compose.yml changed)"
elif [ "$ENV_CHANGED" = 1 ]; then
  step "Recreating hook-waitlist (enforcement switch changed)"
else
  step "Container left alone"
fi

if [ "$IMAGE_CHANGED" = 1 ] || [ "$COMPOSE_CHANGED" = 1 ] || [ "$ENV_CHANGED" = 1 ]; then
  if ssh_do "grep -q '^GOOGLE_CLIENT_ID=.' '$DIR/.env'"; then
    ssh_do "cd '$DIR' && docker compose up -d --no-deps waitlist caddy" 2>&1 | tail -4
  else
    # Without OAuth credentials the API deliberately refuses to boot (that is what
    # stops a half-configured production deploy from going live). Create/replace the
    # container but leave it stopped instead of letting it crash-loop.
    ssh_do "cd '$DIR' && docker compose up -d --no-deps --no-start waitlist >/dev/null 2>&1 || true
            cd '$DIR' && docker compose up -d --no-deps caddy >/dev/null 2>&1 || true
            cd '$DIR' && docker compose stop waitlist >/dev/null 2>&1 || true"
    echo "  API left stopped: GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are empty in $DIR/.env"
    echo "  Landing page serves fine; the signup button reports sign-in unavailable."
  fi
else
  echo "  site updated, API untouched (nothing it runs changed)"
fi

step "Checking that Caddy can see the site"
# A bind mount keeps the directory it was created with, so a Caddy container
# that started before this $DIR/site serves an empty tree. Recreating it is also
# the repair for a box whose pages went missing while the API stayed up.
if ! ssh_do "test -f '$DIR/site/index.html'"; then
  echo "  !! $DIR/site has no index.html — the build did not upload" >&2
  exit 1
fi
if ssh_do "docker exec $CADDY_CONTAINER ls /srv/hook-web/site/index.html >/dev/null 2>&1"; then
  echo "  in sync"
else
  echo "  container is serving a different directory — recreating caddy"
  ssh_do "cd '$DIR' && docker compose up -d --force-recreate --no-deps caddy" 2>&1 | tail -4
fi

# Only a rebuild that actually happened may claim the fingerprint; a failed
# deploy retries the rebuild on the next run instead of shipping a stale image.
if [ "$IMAGE_CHANGED" = 1 ]; then
  ssh_do "printf '%s\n' '$IMAGE_HASH' > '$DIR/.image-hash' && chmod 644 '$DIR/.image-hash'"
fi

if [ "$CADDY_CHANGED" = 1 ]; then
  step "Reloading Caddy"
  ssh_do "docker exec $CADDY_CONTAINER caddy reload --config /srv/hook-web/caddy/Caddyfile" 2>&1 | tail -3
fi

step "Verifying"
ssh_do "DIR='$DIR' DOMAIN='$DOMAIN' bash -s" <<'REMOTE'
cd "$DIR"
docker compose ps --format '  {{.Name}}: {{.Status}}'
probe() {
  local code
  if code=$(curl -ksS --resolve "$DOMAIN:443:127.0.0.1" -o /dev/null -w '%{http_code}' \
       "https://$DOMAIN$1" 2>/dev/null); then
    printf '  %-28s → HTTP %s\n' "$1" "$code"
  else
    printf '  %-28s → no TLS yet (is %s pointing here?)\n' "$1" "$DOMAIN"
  fi
}
# The two routes a deploy cannot leave broken. A non-200 on `/` is never a
# certificate delay — Caddy answered, so the static tree is not there — which is
# the failure a green "Deployed" line used to hide.
SITE_FAILED=0
check_site() {
  local code
  if code=$(curl -ksS --resolve "$DOMAIN:443:127.0.0.1" -o /dev/null -w '%{http_code}' \
       "https://$DOMAIN$1" 2>/dev/null); then
    printf '  %-28s → HTTP %s\n' "$1" "$code"
    [ "$code" = 200 ] || SITE_FAILED=1
  else
    printf '  %-28s → no TLS yet (is %s pointing here?)\n' "$1" "$DOMAIN"
  fi
}
check_site /
check_site /api/waitlist/status
# The tab is its own host: the shell, and the two files the page fetches before it
# can draw anything — the engine's wasm-bindgen glue and the module itself. A 200
# on `/` alone would pass for a deploy whose engine never uploaded.
# Both web products are hosts of their own. Each is asked for its shell for a few
# seconds first: a certificate for a host this box has never served is not
# instant. After that, a host that resolves but does not answer is a failed
# deploy, while a host with no record at all is a step this box cannot take — it
# says so instead of failing the site with it. The paths after the host are the
# ones a shell fetches before it can draw anything, so a 200 on `/` alone cannot
# pass for a deploy whose assets never uploaded.
web_host() {
  local host="$1"
  shift
  local ready=0 code path
  for _ in $(seq 1 15); do
    if code=$(curl -ksS --resolve "$host:443:127.0.0.1" -o /dev/null -w '%{http_code}'          "https://$host/" 2>/dev/null) && [ "$code" = 200 ]; then
      ready=1
      break
    fi
    sleep 2
  done
  if [ "$ready" != 1 ]; then
    if getent hosts "$host" >/dev/null 2>&1; then
      echo "  !! $host resolves but is not answering 200" >&2
      return 1
    fi
    echo "  $host: no DNS record yet — point an A record at this box to serve the page"
    return 0
  fi
  printf '  %-28s → HTTP 200
' "/"
  for path in "$@"; do
    if code=$(curl -ksS --resolve "$host:443:127.0.0.1" -o /dev/null -w '%{http_code}'          "https://$host$path" 2>/dev/null); then
      printf '  %-28s → HTTP %s
' "$path" "$code"
    else
      printf '  %-28s → no TLS yet
' "$path"
      return 1
    fi
  done
  return 0
}
web_host "chat.$DOMAIN" /wasm/hook_web.js /wasm/hook_web_bg.wasm /api/providers || exit 1
web_host "workspace.$DOMAIN" /favicon.svg /api/ws/projects || exit 1
probe /favicon.svg
probe /api/releases
probe /api/v1/models
if [ ! -s "$DIR/data/releases/Hook-setup.exe" ]; then
  echo "  installer: not uploaded yet (pnpm release fills this)"
fi
if [ ! -s "$DIR/data/signups.sqlite" ]; then
  echo "  signups: none yet"
fi
if ! grep -q '^GOOGLE_CLIENT_ID=.' "$DIR/.env"; then
  echo "  next: put the OAuth client id/secret in $DIR/.env, then: docker compose up -d waitlist"
fi
if [ "$SITE_FAILED" = 1 ]; then
  echo "  !! the site is not answering 200 — not reporting success" >&2
  exit 1
fi
REMOTE

printf '\n\033[32m✓ Deployed to %s\033[0m\n' "$HOST"
echo "  Live URL: https://$DOMAIN/"
