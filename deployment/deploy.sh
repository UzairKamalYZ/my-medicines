#!/usr/bin/env bash
#
# deployment/deploy.sh — run my-medicines (in Docker) and keep it on the latest main.
#
# Starts the container (docker compose), then every DEPLOY_POLL_SECONDS:
#   - starts the container again if it is not running;
#   - asks GitHub whether main has moved; if it has: fast-forwards the checkout,
#     builds the new image, swaps the container and waits for /api/health.
# A commit whose image does not build is rolled back and skipped; the old container
# never stopped. A commit that builds but does not answer /api/health is rolled back
# and the previous image is started again. Either way the commit is skipped until
# main moves again.
#
# Runs in the foreground until stopped (Ctrl-C / SIGTERM stops the container too).
# See deployment/README.md.

# Everything lives in main() so bash has read the whole file before running any of
# it — the script may be replaced on disk by the very pull it performs.
main() {
    set -uo pipefail
    # Nothing here reads the keyboard (keeps `nohup … &` from being suspended).
    exec </dev/null

    REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
    SELF="$REPO_DIR/deployment/deploy.sh"
    REMOTE="${DEPLOY_REMOTE:-origin}"
    BRANCH="${DEPLOY_BRANCH:-main}"
    POLL_SECONDS="${DEPLOY_POLL_SECONDS:-60}"
    HEALTH_TIMEOUT="${DEPLOY_HEALTH_TIMEOUT:-30}"
    STOP_TIMEOUT="${DEPLOY_STOP_TIMEOUT:-20}"
    DOCKER_WAIT="${DEPLOY_DOCKER_WAIT:-120}"
    # docker-compose.yml publishes the app on 127.0.0.1:$MEDICINES_PORT (Cloudflare Tunnel)
    export MEDICINES_PORT="${MEDICINES_PORT:-8052}"
    IMAGE="my-medicines:latest"   # the `image:` in docker-compose.yml
    SERVICE="medicines"           # the service in docker-compose.yml
    LOG_DIR="$REPO_DIR/deployment/.logs"

    cd "$REPO_DIR" || exit 1
    mkdir -p "$LOG_DIR"

    preflight
    trap 'log "stopping"; stop; exit 0' INT TERM

    if checkout_ok >/dev/null && fetch && behind; then
        log "checkout is behind $REMOTE/$BRANCH — updating before the first start"
        pull || die "could not fast-forward to $REMOTE/$BRANCH (see above)"
    fi
    # Build for what is checked out (a cache hit after a deploy, so this does not
    # recreate the container that deploy just started).
    if build; then
        up
    elif image_id >/dev/null; then
        log "WARNING: image does not build — starting the last image built"
        up
    else
        die "image does not build and there is no earlier image (see deployment/.logs/build.log)"
    fi
    healthy || log "WARNING: app does not answer http://127.0.0.1:$MEDICINES_PORT/api/health — see: docker logs my-medicines"
    local deployed   # the commit the container is running
    deployed="$(git rev-parse HEAD)"
    log "running $(git rev-parse --short HEAD) on 127.0.0.1:$MEDICINES_PORT; checking $REMOTE/$BRANCH every ${POLL_SECONDS}s"

    local skipped=""   # a commit that could not be deployed — not retried until main moves again
    local paused=""    # why the checkout can't be updated right now (logged once)
    while true; do
        sleep "$POLL_SECONDS" &
        wait $!        # an interruptible sleep: the trap runs at once
        if ! is_running; then
            log "container is not running — starting it (see: docker logs my-medicines)"
            up
        fi
        fetch || continue
        local target previous old_image why
        target="$(git rev-parse "$REMOTE/$BRANCH")"
        [ "$target" = "$deployed" ] && continue
        [ "$target" = "$skipped" ] && continue
        if ! why="$(checkout_ok)"; then
            [ "$why" != "$paused" ] && log "NOT deploying yet — $why"
            paused="$why"
            continue
        fi
        paused=""
        previous="$(git rev-parse HEAD)"
        log "new commit on $BRANCH: $(git log -1 --format='%h %s' "$target")"
        if [ "$previous" != "$target" ] && ! behind; then
            log "NOT deployed — this checkout has commits that $REMOTE/$BRANCH doesn't"
            skipped="$target"
            continue
        fi
        old_image="$(image_id)"
        if pull && build; then
            log "deploying $(git rev-parse --short HEAD)"
            up --force-recreate
            if healthy; then
                log "deployed $(git rev-parse --short HEAD)"
                prune
                exec "$SELF"   # carry on as the new version of this script
            fi
            log "new version does not answer /api/health — rolling back (see: docker logs my-medicines)"
            git reset --quiet --keep "$previous" || log "WARNING: could not roll the checkout back"
            if [ -n "$old_image" ]; then
                docker tag "$old_image" "$IMAGE"
                up --force-recreate
                healthy || log "WARNING: the previous version does not answer /api/health either"
            fi
        else
            # The build failed before the container was touched: it still runs the old image.
            git reset --quiet --keep "$previous" || log "WARNING: could not roll the checkout back"
        fi
        log "NOT deployed — staying on $(git rev-parse --short "$previous")"
        skipped="$target"
    done
}

log() { printf '%s [deploy] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }
die() { log "ERROR: $*"; exit 1; }

preflight() {
    command -v git >/dev/null || die "git is not installed"
    command -v curl >/dev/null || die "curl is not installed"
    command -v docker >/dev/null || die "docker is not installed"
    docker compose version >/dev/null 2>&1 || die "the docker compose plugin is not installed"
    # At boot this user service can start before the Docker daemon is up.
    local waited=0 err
    until err="$(docker info 2>&1 >/dev/null)"; do
        if [ "$waited" -ge "$DOCKER_WAIT" ]; then
            case "$err" in
                *"permission denied"*) die "no access to Docker — add $(id -un) to the docker group (see deployment/README.md)" ;;
                *) die "Docker is not reachable: ${err##*$'\n'}" ;;
            esac
        fi
        [ "$waited" -eq 0 ] && log "waiting for Docker"
        sleep 2
        waited=$((waited + 2))
    done
}

# Only update the checkout while it is on the branch with no uncommitted changes to
# tracked files. Prints the reason otherwise.
checkout_ok() {
    local current
    current="$(git rev-parse --abbrev-ref HEAD)"
    [ "$current" = "$BRANCH" ] || { echo "checkout is on '$current', not '$BRANCH'"; return 1; }
    [ -z "$(git status --porcelain --untracked-files=no)" ] ||
        { echo "checkout has uncommitted changes"; return 1; }
}

# A failed fetch (GitHub or the network is down) just means "nothing new right now".
fetch() {
    git fetch --quiet "$REMOTE" "+refs/heads/$BRANCH:refs/remotes/$REMOTE/$BRANCH" 2>/dev/null ||
        { log "fetch failed — will retry"; return 1; }
}

# True when the remote branch has commits this checkout doesn't, and nothing the other way.
behind() {
    [ "$(git rev-parse HEAD)" != "$(git rev-parse "$REMOTE/$BRANCH")" ] &&
        git merge-base --is-ancestor HEAD "$REMOTE/$BRANCH"
}

pull() { git merge --quiet --ff-only "$REMOTE/$BRANCH"; }

image_id() { docker image inspect --format '{{.Id}}' "$IMAGE" 2>/dev/null; }

# Builds the image for the checkout. The running container is not touched.
build() {
    docker compose build --quiet "$SERVICE" >"$LOG_DIR/build.log" 2>&1 && return 0
    log "image does not build — see deployment/.logs/build.log"
    return 1
}

# Starts the container from the current image ("up --force-recreate" to replace it).
up() {
    docker compose up --detach --no-build --remove-orphans "$@" "$SERVICE" >>"$LOG_DIR/build.log" 2>&1 ||
        log "WARNING: docker compose up failed — see deployment/.logs/build.log"
}

stop() {
    docker compose stop --timeout "$STOP_TIMEOUT" "$SERVICE" >/dev/null 2>&1
    log "stopped container"
}

is_running() {
    [ -n "$(docker compose ps --quiet --status running "$SERVICE" 2>/dev/null)" ]
}

# Removes this project's untagged images (the ones replaced by earlier deploys) only.
prune() {
    docker image prune --force --filter label=app=my-medicines >/dev/null 2>&1 || true
}

# Waits up to HEALTH_TIMEOUT seconds for the app to answer /api/health.
healthy() {
    local waited=0
    while [ "$waited" -lt "$HEALTH_TIMEOUT" ]; do
        curl -fsS -o /dev/null --max-time 2 "http://127.0.0.1:$MEDICINES_PORT/api/health" 2>/dev/null && return 0
        sleep 1
        waited=$((waited + 1))
    done
    return 1
}

main "$@"
exit
