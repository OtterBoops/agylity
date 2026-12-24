#!/bin/sh
# Refresh the baked agy at boot; the installer has no version flag, so an image is only as
# current as its build date. Fail-soft: no network must not stop the container starting.
# AGY_UPDATE_ON_BOOT=blocking (default) | background | off (skip|false|0).
set -e

MODE="${AGY_UPDATE_ON_BOOT:-blocking}"

run_agy_update() {
  attempt=1
  while [ "$attempt" -le 3 ]; do
    if timeout 300 agy update >/tmp/agy-update.log 2>&1; then
      return 0
    fi
    if grep -qi "already in progress" /tmp/agy-update.log 2>/dev/null && [ "$attempt" -lt 3 ]; then
      echo "[entrypoint] agy update lock busy; retrying in 5s (${attempt}/3)"
      attempt=$((attempt + 1))
      sleep 5
      continue
    fi
    return 1
  done
  return 1
}

update_agy() {
  before=$(agy --version 2>/dev/null || echo unknown)
  lock_dir="${HOME:-/home/node}/.gemini"
  if command -v flock >/dev/null 2>&1 && [ -d "$lock_dir" ] && [ -w "$lock_dir" ]; then
    # Multiple runners can share ~/.gemini while each keeps its own binary, so serialize updates.
    if (
      flock -w 300 9 || exit 1
      run_agy_update
    ) 9>"${lock_dir}/.agy-update.lock"; then
      ok=1
    else
      ok=0
    fi
  else
    if run_agy_update; then
      ok=1
    else
      ok=0
    fi
  fi

  if [ "$ok" -eq 1 ]; then
    after=$(agy --version 2>/dev/null || echo unknown)
    if [ "$before" = "$after" ]; then
      echo "[entrypoint] agy ${after} (already current)"
    else
      echo "[entrypoint] agy updated ${before} -> ${after}"
    fi
  else
    echo "[entrypoint] agy update failed; continuing on ${before}"
    tail -5 /tmp/agy-update.log 2>/dev/null | sed 's/^/[entrypoint]   /' || true
  fi
}

if ! command -v agy >/dev/null 2>&1; then
  echo "[entrypoint] WARNING: agy not found on PATH; quota polling via CLI will fail"
else
  case "$MODE" in
    off|skip|false|0)
      echo "[entrypoint] agy $(agy --version 2>/dev/null || echo unknown); boot update skipped (AGY_UPDATE_ON_BOOT=${MODE})"
      ;;
    background)
      echo "[entrypoint] agy $(agy --version 2>/dev/null || echo unknown); refreshing in background"
      update_agy &
      ;;
    *)
      update_agy
      ;;
  esac
fi

exec "$@"
