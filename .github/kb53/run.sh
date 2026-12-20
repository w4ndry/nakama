#!/bin/bash
set -euo pipefail

source_dir="$(cd "$(dirname "$0")" && pwd)"
scratch="$(mktemp -d /tmp/kb53.XXXXXX)"
out="$RUNNER_TEMP/kb53-results"
mkdir -p "$out"
cp -R "$source_dir"/. "$scratch/"
cd "$scratch"
udid=''
companion_pid=''
cleanup() {
  if [[ -n "$companion_pid" ]]; then kill "$companion_pid" 2>/dev/null || true; fi
  if [[ -n "$udid" ]]; then
    xcrun simctl shutdown "$udid" || true
    xcrun simctl delete "$udid" || true
  fi
}
trap cleanup EXIT

if [[ -d /Applications/Xcode_27.3.0.app/Contents/Developer ]]; then
  export DEVELOPER_DIR=/Applications/Xcode_27.3.0.app/Contents/Developer
fi
{
  uname -m
  sw_vers
  xcodebuild -version
  xcrun simctl list runtimes
} | tee "$out/environment.txt"

runtime="$(xcrun simctl list runtimes -j | jq -r '[.runtimes[] | select(.isAvailable and (.identifier | contains("SimRuntime.iOS")))] | sort_by(.version | split(".") | map(tonumber)) | .[-1].identifier // empty')"
test -n "$runtime"
printf "Selected runtime: %s\n" "$runtime" | tee -a "$out/environment.txt"
device_type=com.apple.CoreSimulator.SimDeviceType.iPhone-17e
udid="$(xcrun simctl create 'KB53 disposable simulator' "$device_type" "$runtime")"
printf '%s\n' "$udid" > device
python3 limited.py 150 xcrun simctl bootstatus "$udid" -b > "$out/boot.log" 2>&1
python3 limited.py 360 xcodebuild build -project Fixture.xcodeproj -scheme Fixture -derivedDataPath Build \
  -destination "platform=iOS Simulator,id=$udid" CODE_SIGNING_ALLOWED=NO COMPILER_INDEX_STORE_ENABLE=NO > "$out/build.log" 2>&1
xcrun simctl install "$udid" Build/Build/Products/Debug-iphonesimulator/Fixture.app

fetch_asset() {
  curl --connect-timeout 15 --max-time 60 --fail --silent --show-error --location --retry 2 \
    "https://github.com/meta/idb/releases/download/v1.8.0/$1" --output "$1"
  printf '%s  %s\n' "$2" "$1" | shasum -a 256 -c -
}
fetch_asset idb-companion.macos-arm64.tar.gz 0c6712efea15926e163160bce2295c02a01dd26b2e488089536e2f18028c4c3a
fetch_asset idb-cli-1.8.0.arm64_tahoe.bottle.tar.gz 118a6f1e7c5e1a8f66ceeebcd2d958ff6c6a4de680d58f5a2303676391f68155
mkdir idb-native idb-client
tar -xzf idb-companion.macos-arm64.tar.gz -C idb-native
tar -xzf idb-cli-1.8.0.arm64_tahoe.bottle.tar.gz -C idb-client
export KB53_PYTHON
KB53_PYTHON="$(command -v python3.15 || command -v python3)"
cat > bridge.sh <<'BRIDGE'
#!/bin/bash
set -e
root="$(cd "$(dirname "$0")" && pwd)"
export PYTHONPATH="$root/idb-client/idb-cli/1.8.0/libexec/lib/python3.14/site-packages"
export PYTHONDONTWRITEBYTECODE=1
exec "$KB53_PYTHON" "$root/bridge.py" "$@"
BRIDGE
chmod +x bridge.sh
umask 077
"$PWD/idb-native/idb_companion" --udid "$udid" --grpc-domain-sock "$PWD/companion.sock" \
  --idle-shutdown-time 600 --terminate-offline YES --log-level info > "$out/companion.log" 2>&1 &
companion_pid=$!
for attempt in {1..30}; do
  [[ -S companion.sock ]] && break
  kill -0 "$companion_pid"
  sleep 1
done
test -S companion.sock
listener="$(lsof -nP -a -p "$companion_pid" -iTCP -sTCP:LISTEN || true)"
test -z "$listener"
./bridge.sh inspect null

xcrun simctl launch "$udid" org.nakama.kb53.fixture
state="$(xcrun simctl get_app_container "$udid" org.nakama.kb53.fixture data)/Documents/keyboard.json"
python3 keyboard.py "$state" "$out/keyboard.json" || printf '{"status":"blocked: keyboard probe interrupted"}\n' > "$out/keyboard.json"
cat "$out/keyboard.json"

xcrun simctl launch --terminate-running-process "$udid" org.nakama.kb53.fixture
sleep 1
./bridge.sh motion null
python3 limited.py 90 npm install --no-audit --no-fund --no-package-lock --prefix electron-deps electron@45.2.1 > "$out/electron-install.log" 2>&1
python3 limited.py 90 node electron-deps/node_modules/electron/install.js >> "$out/electron-install.log" 2>&1
electron="$(node -p 'require("./electron-deps/node_modules/electron")')"
test -x "$electron"
export KB53_STREAM
KB53_STREAM="$(jq -cn --arg tool "$PWD/idb-native/sim-video" --arg udid "$udid" --arg set "$HOME/Library/Developer/CoreSimulator/Devices" '[$tool,"stream","--set",$set,"--udid",$udid,"--fps","15","--scale","0.5","--encoding","mjpeg","--compression-quality","0.65","-"]')"
KB53_MODE=stream KB53_SECONDS=60 KB53_INPUT="$PWD/bridge.sh" KB53_COMPANION_PID="$companion_pid" KB53_INPUT_TRIES=3 \
  python3 limited.py 120 "$electron" main.cjs > "$out/electron.log" 2>&1
cp stream.json "$out/"
python3 summary.py stream.json | tee "$out/memory.json"
python3 - "$out" <<'PY'
import json, sys
from pathlib import Path
out = Path(sys.argv[1])
keys = json.loads((out / "keyboard.json").read_text())
memory = json.loads((out / "memory.json").read_text())
delta = memory["peak_minus_idle_mib"]
if memory["error"] or memory["frames"] == 0 or memory["peak_companion_mib"] <= 0 or delta is None:
    raise SystemExit("Memory test did not collect a complete streaming sample")
print(f"Keyboard: {keys['status']}. Memory: {delta:.1f} MiB above idle (limit 64 MiB).")
raise SystemExit(0 if keys["status"] == "pass" and delta <= 64 else 1)
PY
