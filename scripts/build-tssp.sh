#!/bin/bash
#
# Install the pinned tssp gateway the ebb_server image ships.
#
# tssp is a static Go reverse proxy that owns the embedded Tailscale node and
# injects tailnet identity headers for the BEAM. It is built without cgo so the
# runtime image needs no libc, and `ts_omit_logtail` turns Tailscale's log
# uploader into a no-op: an embedded node must not phone home.
#
# Usage:
#   bash scripts/build-tssp.sh
#   EBB_TSSP_VERSION=v0.5.0 EBB_TSSP_OUT=/tmp/tssp bash scripts/build-tssp.sh
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="${EBB_TSSP_VERSION:-v0.5.0}"
OUT="${EBB_TSSP_OUT:-ebb_server/priv/tssp/tssp}"
case "$OUT" in
  /*) ;;
  *) OUT="$REPO_ROOT/$OUT" ;;
esac

if ! GO="$(command -v go)"; then
  echo "Error: the Go toolchain is required to build tssp;" >&2
  echo "install Go 1.27.4 or newer and put it on PATH." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

mkdir -p "$(dirname "$OUT")"

CGO_ENABLED=0 GOBIN="$TMP_DIR" "$GO" install \
  -tags ts_omit_logtail \
  -trimpath \
  -ldflags="-s -w" \
  "github.com/drewlyton/tssp/cmd/tssp@${VERSION}"

mv "$TMP_DIR/tssp" "$OUT"
chmod 0755 "$OUT"

echo "wrote ${OUT#"$REPO_ROOT"/} (tssp ${VERSION})"
