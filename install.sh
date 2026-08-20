#!/bin/sh
# Copy config into place. Deliberately a copy, not a symlink: a dangling symlink
# makes pi load no extension at all, which fails OPEN. A stale copy still enforces.
set -e
DEST="$HOME/.pi/agent"
mkdir -p "$DEST/extensions"
cp extensions/permissions.ts "$DEST/extensions/permissions.ts"
cp permissions.json "$DEST/permissions.json"
cp permissions.test.ts "$DEST/permissions.test.ts"
cp AGENTS.md "$DEST/AGENTS.md"
echo "installed to $DEST"
echo "now run: pnpm dlx jiti $DEST/permissions.test.ts"
