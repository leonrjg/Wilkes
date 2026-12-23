#!/usr/bin/env bash
# Run a freshly built native image without downloading any models.
set -euo pipefail
# --visit-page also opens the web UI in headless Chrome, which GitHub's arm64
# machines do not have; the page is the same in both images.
image="${1:?usage: smoke-container.sh IMAGE [--visit-page]}"
visit_page() {
  if [[ "$option" == --visit-page ]]; then
    node "$(dirname "$0")/visit_page.mjs" "http://$address/" "$@"
  fi
}
option="${2:-}"
if [[ -n "$option" && "$option" != --visit-page ]]; then
  echo "unknown option: $option" >&2
  exit 2
fi
container=""
cleanup() {
  if [[ -n "$container" ]]; then
    docker logs "$container"
    docker rm --force "$container" > /dev/null
  fi
}
trap cleanup EXIT

# Exercise the bundled executable and its dynamic libraries; EOF shuts it down.
docker run --rm --entrypoint /bin/sh "$image" -c '/app/wilkes-rust-worker </dev/null && /app/uv --version'
container="$(docker run --detach --publish 127.0.0.1::2000 \
  --tmpfs /data:uid=1001,gid=1001 "$image")"
address="$(docker port "$container" 2000/tcp)"
curl --silent --show-error --fail --retry 60 --retry-delay 1 --retry-all-errors \
  --output /dev/null "http://$address/health"
# As a first visitor finds it: nothing uploaded, nothing indexed.
visit_page
python3 - "$address" <<'PY'
import json
import sys
from urllib.request import Request, urlopen

base = f"http://{sys.argv[1]}"
with urlopen(f"{base}/api/settings", timeout=3) as response:
    settings = json.load(response)
assert isinstance(settings, dict) and "image_analysis" in settings, settings
with urlopen(base, timeout=3) as response:
    html = response.read().decode()
assert 'id="root"' in html, "Packaged frontend is missing"
needle = "wilkes-container-smoke-needle"
boundary = "wilkes-container-smoke"
body = (
    f"--{boundary}\r\n"
    'Content-Disposition: form-data; name="file"; filename="smoke.txt"\r\n'
    "Content-Type: text/plain\r\n\r\n"
    f"{needle}\r\n--{boundary}--\r\n"
).encode()
request = Request(f"{base}/api/upload", data=body, headers={
    "Content-Type": f"multipart/form-data; boundary={boundary}",
})
with urlopen(request, timeout=10) as response:
    upload = json.load(response)
assert upload["file_count"] == 1, upload
request = Request(f"{base}/api/search", data=json.dumps({
    "pattern": needle, "root": upload["root"], "is_regex": False,
    "case_sensitive": False, "max_results": 10,
}).encode(), headers={"Content-Type": "application/json"})
with urlopen(request, timeout=10) as response:
    events = response.read().decode()
assert "event: error" not in events, events
assert "event: result" in events and needle in events, events
# As the page does after an upload, so that it opens on the document.
request = Request(f"{base}/api/settings", data=json.dumps({"last_directory": upload["root"]}).encode(),
                  headers={"Content-Type": "application/json"}, method="PATCH")
with urlopen(request, timeout=10):
    pass
print("Packaged worker launches; fresh server serves its UI and settings, uploads a document, and finds its text without models.")
PY
visit_page smoke.txt
