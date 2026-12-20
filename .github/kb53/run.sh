#!/bin/bash
set -euo pipefail

source_dir="$(cd "$(dirname "$0")" && pwd)"
scratch="$(mktemp -d /tmp/kb53.XXXXXX)"
out="$RUNNER_TEMP/kb53-results"
mkdir -p "$out"
cp -R "$source_dir"/. "$scratch/"
cd "$scratch"
(
  cd native
  CGO_ENABLED=0 go build -mod=mod -trimpath -ldflags "-s -w" -o ../bridge-native .
) > "$out/native-build.log" 2>&1
wc -c bridge-native | tee "$out/native-size.txt"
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

runtime="$(xcrun simctl list runtimes -j | jq -r '[.runtimes[] | select(.isAvailable and (.identifier | test("SimRuntime[.]iOS(-[0-9]+)+$")))] | sort_by(.version | split(".") | map(tonumber)) | .[-1].identifier // empty')"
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
mkdir idb-native
tar -xzf idb-companion.macos-arm64.tar.gz -C idb-native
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
./bridge-native inspect "$PWD/companion.sock" "$udid"

xcrun simctl launch "$udid" org.nakama.kb53.fixture
export KB53_STATE
KB53_STATE="$(xcrun simctl get_app_container "$udid" org.nakama.kb53.fixture data)/Documents/keyboard.json"

python3 limited.py 60 python3 keyboard-native.py "$PWD" "$udid" "$out/keyboard.json"
