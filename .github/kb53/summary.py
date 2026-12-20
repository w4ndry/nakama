import json, math, statistics, sys
from pathlib import Path
def pct(data,p):
    return round(sorted(data)[max(0,math.ceil(len(data)*p)-1)],1) if data else None
for file in sys.argv[1:]:
    data=json.loads(Path(file).read_text())
    frames=data.get("frames",[])
    e=lambda row:sum(x["rssMiB"] for x in row["electron"])
    h=lambda row:sum(x["rssMiB"] for x in row["native"] if x["name"]!="idb companion")
    c=lambda row:sum(x["rssMiB"] for x in row["native"] if x["name"]=="idb companion")
    idle=[r for r in data["resources"] if r["stage"]=="idle"]
    active=[r for r in data["resources"] if r["stage"]=="active"]
    taps=[row for row in data.get("inputs",[]) if row["action"]=="tap" and "visibleMs" in row]
    cycles=data.get("cycles",[])
    print(json.dumps({
        "mode":data["mode"],
        "error":data.get("error"),"first_frame_ms":data.get("firstFrameMs"),
        "samples":len(active),"elapsed":data.get("elapsed"),
        "frames":len(frames),"unique":sum(f.get("unique",False) for f in frames),
        "capture_p50_ms":pct([f["capture"] for f in frames],.5),
        "capture_p95_ms":pct([f["capture"] for f in frames],.95),
        "frame_p95_KiB":pct([f["bytes"]/1024 for f in frames],.95),
        "throughput_MiB_s":round(sum(f["bytes"] for f in frames)/(1024**2*data.get("elapsed",1)),3),
        "peak_minus_idle_mib":round(max(e(r)+h(r)+c(r) for r in active)-statistics.median(e(r) for r in idle),1) if active and idle else None,
        "idle_electron_median_mib":round(statistics.median(e(r) for r in idle),1) if idle else None,
        "peak_electron_active_mib":pct([e(r) for r in active],1),
        "peak_electron_child_active_without_companion_mib":pct([e(r)+h(r) for r in active],1),
        "peak_electron_child_active_with_companion_mib":pct([e(r)+h(r)+c(r) for r in active],1),
        "peak_companion_mib":pct([c(r) for r in active],1),
        "peak_other_child_mib":pct([h(r) for r in active],1),
        "median_cpu_electron_pct":pct([sum(p["cpu"] for p in r["electron"]) for r in active],.5),
        "median_cpu_native_pct":pct([sum(p["cpu"] for p in r["native"]) for r in active],.5),
        "closed_electron_rss_mib":pct([e(r) for r in data["resources"] if r["stage"]=="closed"],1),
        "taps":len(taps),"tap_flips":sum(row.get("visibleMs") is not None for row in taps),
        "tap_focused":sum(row["reply"].get("focused",False) for row in taps),
        "tap_p50_ms":pct([row["visibleMs"] for row in taps if row.get("visibleMs") is not None],.5),
        "tap_p95_ms":pct([row["visibleMs"] for row in taps if row.get("visibleMs") is not None],.95),
        "input_replies":[row for row in data.get("inputs",[]) if "visibleMs" not in row],
        "cycles":len(cycles),
        "cycle_p95_ms":pct([row["ms"] for row in cycles],.95),
        "cycle_max_ms":pct([row["ms"] for row in cycles],1),
        "cycle_running":sum(row.get("nativeRunning",False) for row in cycles),
        "late_frames":sum(row.get("lateFrames",0) for row in cycles if "framesBefore" in row)
    },indent=2))
