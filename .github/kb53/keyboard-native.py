import json
import os
import select
import subprocess
import sys
import time
from pathlib import Path

root, udid, report = sys.argv[1:]
state = Path(os.environ["KB53_STATE"])
results = []


def wait_for(key, expected, seconds):
    deadline = time.monotonic() + seconds
    observed = None
    while time.monotonic() < deadline:
        try:
            observed = json.loads(state.read_text()).get(key)
        except (FileNotFoundError, json.JSONDecodeError):
            pass
        if observed == expected:
            break
        time.sleep(.025)
    return observed


process = subprocess.Popen(
    [str(Path(root) / "bridge-native"), "input", str(Path(root) / "companion.sock"), udid],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
)
try:
    if wait_for("focused", "yes", 20) != "yes":
        results.append({"ok": False, "error": "Fixture did not obtain focus"})
    else:
        expected = ""
        for _ in range(3):
            expected += "Nakama 53"
            steps = [
                ("text", "Nakama 53", expected),
                ("backspace", None, expected[:-1]),
                ("text", "é", expected[:-1] + "é"),
            ]
            expected = steps[-1][-1]
            for action, payload, value in steps:
                before = time.monotonic()
                process.stdin.write(json.dumps([action, payload]) + "\n")
                process.stdin.flush()
                ready, _, _ = select.select([process.stdout], [], [], 10)
                line = process.stdout.readline() if ready else ""
                result = json.loads(line) if line else {"ok": False, "error": "No response"}
                observed = wait_for("text", value, 2)
                results.append({
                    **result, "ok": result["ok"] and observed == value,
                    "action": action, "expected": value, "observed": observed,
                    "observed_ms": round((time.monotonic() - before) * 1000),
                })
                if not results[-1]["ok"]:
                    break
            if not results[-1]["ok"]:
                break
finally:
    process.stdin.close()
    try:
        process.wait(timeout=3)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()
    data = {"pass": len(results) == 9 and all(row["ok"] for row in results), "actions": results}
    Path(report).write_text(json.dumps(data, indent=2))
    print(json.dumps(data, indent=2))
sys.exit(0 if data["pass"] else 1)
