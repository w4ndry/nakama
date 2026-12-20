import json
import subprocess
import sys
import time
from pathlib import Path

state_path, report_path = map(Path, sys.argv[1:])
observations = []


def wait_for(key, expected, seconds=2):
    deadline = time.monotonic() + seconds
    state = {}
    while time.monotonic() < deadline:
        try:
            state = json.loads(state_path.read_text())
        except FileNotFoundError:
            pass
        if state.get(key) == expected:
            break
        time.sleep(0.05)
    return state


def check(action, payload, key, expected):
    start = time.monotonic()
    result = subprocess.run(
        ["./bridge.sh", action, json.dumps(payload)],
        text=True,
        capture_output=True,
        timeout=15,
    )
    state = wait_for(key, expected)
    observations.append({
        "action": action,
        "command_exit": result.returncode,
        "expected": expected,
        "observed": state.get(key),
        "elapsed_ms": round((time.monotonic() - start) * 1000),
        "stderr": result.stderr[-500:],
    })
    return state.get(key) == expected and result.returncode == 0


wait_for("focused", "no", 8)
focused = check("tap", [0.38, 0.203], "focused", "yes")
ascii_ok = check("text", "Nakama 53", "text", "Nakama 53")
delete_ok = check("backspace", None, "text", "Nakama 5")
unicode_ok = check("text", "é", "text", "Nakama 5é")
status = "blocked: fixture did not confirm field focus" if not focused else (
    "pass" if ascii_ok and delete_ok and unicode_ok else "fail"
)
report_path.write_text(json.dumps({"status": status, "checks": observations}, indent=2))
