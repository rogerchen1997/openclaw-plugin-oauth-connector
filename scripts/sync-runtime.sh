#!/usr/bin/env bash
# Sync the built plugin artifacts into the Gateway's runtime extension dir.
#
# Why: the Gateway loads global plugins from ~/.openclaw/extensions/<id>/,
# but the source of truth lives in the coding-agent workspace. This script
# copies the built artifacts across so the two never drift.
#
# Usage:
#   ./scripts/sync-runtime.sh          # build then sync
#   ./scripts/sync-runtime.sh --no-build  # sync existing dist only
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="${OPENCLAW_EXTENSIONS_DIR:-$HOME/.openclaw/extensions}/oauth-connector"

if [[ "${1:-}" != "--no-build" ]]; then
  echo "==> building in $SRC"
  (cd "$SRC" && npm run build)
fi

[[ -f "$SRC/dist/index.js" ]] || { echo "ERROR: $SRC/dist/index.js missing — run a build first" >&2; exit 1; }

echo "==> syncing to $DEST"
mkdir -p "$DEST"
cp "$SRC/openclaw.plugin.json" "$DEST/openclaw.plugin.json"
cp "$SRC/package.json" "$DEST/package.json"
[[ -f "$SRC/README.md" ]] && cp "$SRC/README.md" "$DEST/README.md"

# dist is content-hashed: replace wholesale so stale bundles cannot linger
rm -rf "$DEST/dist"
cp -r "$SRC/dist" "$DEST/dist"

# the manifest points at a content-hash dir; make sure it actually exists
entry=$(python3 -c "import json;print(json.load(open('$DEST/openclaw.plugin.json'))['controlUi']['entry'])")
[[ -f "$DEST/$entry" ]] || { echo "ERROR: controlUi.entry missing from synced dist: $entry" >&2; exit 1; }

echo "==> OK: runtime plugin synced (controlUi.entry = $entry)"
echo "    reload with: openclaw plugins reload oauth-connector"
