#!/usr/bin/env bash
# Upload documents to a running wilkes-server and open its uploads folder as
# the library root, so they show in the file tree.
#
#   scripts/ui-screenshot/seed.sh <port> <file>...
#
# Copying files into <data-dir>/workspaces/<id>/uploads is not enough: the
# server only lists what came through /api/upload, and the UI only shows a
# folder once settings name it as the last directory.
set -euo pipefail

port="${1:?usage: seed.sh <port> <file>...}"
shift
[ "$#" -gt 0 ] || { echo "usage: seed.sh <port> <file>..." >&2; exit 2; }

form=()
for f in "$@"; do
  form+=(-F "file=@${f};filename=$(basename "$f")")
done

root=$(curl -sf "${form[@]}" "http://127.0.0.1:${port}/api/upload" \
  | python3 -c 'import json, sys; print(json.load(sys.stdin)["root"])')

python3 - "$root" <<'EOF' | curl -sf -o /dev/null -X PATCH -H 'Content-Type: application/json' -d @- "http://127.0.0.1:${port}/api/settings"
import json, sys
root = sys.argv[1]
print(json.dumps({"last_directory": root, "recent_dirs": [root]}))
EOF

echo "seeded $# file(s) into ${root}"
