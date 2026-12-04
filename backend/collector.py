#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
home-dashboard — the original home-system status dashboard (v1, 2026-10-27)

Single file, standard library only. Serves HTTP by default (port 8787), allowlisted by source IP:
  127.0.0.1 / ::1 (localhost) + 100.64.0.0/10 (Tailscale private net, incl. the Windows laptop)

Panels:
  - Omen 30L: CPU temp (Tctl/TCcd2), NVMe, load, memory, disks, uptime,
              3090 GPU, CPU-temp sparkline over the last ~90 minutes (~/.templog.csv)
  - Asustor NAS: SSH reachability, uptime, load, volume usage, SMART temp
              (background thread pulls once every ~20min via the admin API, results timestamped)
  - Alienware laptop: tailnet ssh probe; shows Tailscale last seen when offline
  - Subscription quota: sample data only in this build
    (11-02 replaced the retired Galaxy Tab adb card; the tablet itself stays in the phone toolchain and L3 twin)
  - Hermes engine: 8090/8080 health, backend/model, VRAM usage
  - Task board: active todo.md entries + cron jobs (last/next run)
  - Network: Tailscale device list

Usage:
  home-dashboard            # serve (systemd user: home-dashboard.service)
  home-dashboard --once OUT # collect + render once to OUT (default: print to stdout)
  home-dashboard --port N
"""
import argparse
import base64
import html
import ipaddress
import json
import os
import re
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOME = os.path.expanduser("~")
DEFAULT_PORT = 8787
CACHE_TTL = 20          # seconds: cache TTL for Omen local collection sources (11-02 ② TTL tiering, originally 60)
REMOTE_TTL = 30         # seconds: cache for remote sources (Alienware/NAS) — throttles SSH frequency so multiple clients don't amplify it (11-02 ②)
NAS_SMART_INTERVAL = 1200  # seconds: NAS SMART background-fetch interval
ALIENWARE_SSH = os.environ.get("DASH_ALIENWARE_SSH", "lab-laptop")   # ~/.ssh/config -> tailnet
QWEN35_9B_URL = os.environ.get("DASH_AUX_LLM_URL", "http://192.0.2.40:8091")  # Qwen3.5-9B @ lab laptop (3070L)
# 10-29 router DHCP reshuffle: NAS .2→.3 (ssh/API verified: .3 reachable, .2 closed)
NAS_SSH = os.environ.get("DASH_NAS_SSH", "demo-user@192.0.2.30")
NAS_IP = os.environ.get("DASH_NAS_IP", "192.0.2.30")
NAS_API = os.environ.get("DASH_NAS_API", "http://192.0.2.30:8000/portal/apis")
NAS_PW_FILE = os.environ.get("DASH_NAS_PW_FILE", os.path.join(HOME, ".dashboard", "credentials", "nas_api_password"))
NAS_SMART_CACHE = os.path.join(HOME, ".dashboard", "cache", "nas_smart.json")
NAS_VOLUME_CACHE = os.path.join(HOME, ".dashboard", "cache", "nas_volume.json")
TODO_FILE = os.environ.get("DASH_TODO_FILE", os.path.join(HOME, ".dashboard", "todo.md"))
CRON_JOBS = os.environ.get("DASH_CRON_JOBS", os.path.join(HOME, ".dashboard", "jobs.json"))
CRON_EXEC = os.environ.get("DASH_CRON_EXEC", os.path.join(HOME, ".dashboard", "executions.db"))
TEMPLOG = os.path.join(HOME, ".templog.csv")
PRINTER_IP = os.environ.get("DASH_PRINTER_IP", "192.0.2.20")   # 11-03 moved off .4 (the project owner pinned it with a DHCP reservation on the WiFi AP, no more drift; JetDirect 9100/IPP 631 verified open on .2, .4 unreachable)
PRINTER_NAME = "HP-ENVY-4520"
TODOIST_API = "https://api.todoist.com/api/v1/tasks?limit=200"
HERMES_ENV = os.environ.get("DASH_AGENT_ENV", os.path.join(HOME, ".dashboard", ".env"))
STATE_DB = os.environ.get("DASH_AGENT_STATE_DB", os.path.join(HOME, ".dashboard", "state.db"))
NINFER_LOG = os.path.join(HOME, "ai", "ninfer", "ninfer-server.log")
ROUTEA_LOG = os.path.join(HOME, "ai", "ninfer", "routeA", "serve-8124.log")
STRATA_LOG = os.path.join(HOME, "ai", "Strata", "strata-server.out")
try:
    import yaml
except ImportError:  # noqa: SIM105
    yaml = None

POOL = ThreadPoolExecutor(max_workers=12)
_cache: dict = {}
_cache_lock = threading.Lock()


def now_str():
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S %Z").strip()


def sh(cmd, timeout=15):
    """Run a shell command; return (rc, stdout, stderr). rc=-1 on timeout."""
    try:
        r = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout)
        return r.returncode, r.stdout or "", r.stderr or ""
    except subprocess.TimeoutExpired:
        return -1, "", "timeout"


def cached(key, ttl, fn):
    with _cache_lock:
        e = _cache.get(key)
        if e and time.time() - e[0] < ttl:
            return e[1]
    v = fn()
    with _cache_lock:
        _cache[key] = (time.time(), v)
    return v


def curl_json(url, timeout=4):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except Exception:
        return None


def esc(s):
    return html.escape(str(s if s is not None else ""))


# ---------------------------------------------------------------- collectors

def _parse_sensors(out):
    """Parse sensor output block-by-block per adapter: CPU/motherboard temps + each NVMe's Composite."""
    temps = {}
    nvme = []
    cur = None
    for ln in out.splitlines():
        m = re.match(r"^([a-z0-9][a-z0-9_\-]*)\s*$", ln)
        if m:  # adapter header (bare-name line, e.g. nvme-pci-0100)
            cur = m.group(1)
            continue
        m = re.match(r"^([A-Za-z0-9_]+):\s+\+?([\d.]+)°C", ln)
        if m:
            key, val = m.group(1), float(m.group(2))
            if cur and cur.startswith("nvme") and key == "Composite":
                if not any(n["dev"] == cur for n in nvme):
                    nvme.append(dict(dev=cur, c=val))
            elif key in ("Tctl", "Tccd2", "temp1") and key not in temps:
                temps[key] = val
    return temps, nvme


def collect_omen_raw():
    rc, out, _ = sh("sensors 2>/dev/null", timeout=10)
    temps, nvme = _parse_sensors(out)
    # templog sparkline: last 90 Tctl points
    pts, load_pts = [], []
    try:
        lines = open(TEMPLOG, errors="ignore").read().splitlines()[-90:]
        for ln in lines:
            p = ln.split(",")
            if len(p) >= 6:
                try:
                    pts.append(float(p[1].replace("°C", "")))
                    load_pts.append(float(p[4]))
                except ValueError:
                    pass
    except OSError:
        pass
    rc, out, _ = sh("cat /proc/loadavg", timeout=5)
    load = out.split()[:3] if rc == 0 and out else ["?", "?", "?"]
    rc, out, _ = sh("free -h | awk '/^Mem:/{print $2,$3}'", timeout=5)
    ram = out.split() if rc == 0 and out else ["?", "?"]
    # all block-device mounts (system disk + 3.6T LUKS data partition)
    rc, out, _ = sh(
        "df -h --output=source,size,used,pcent,target "
        "-x tmpfs -x devtmpfs -x squashfs -x efivarfs 2>/dev/null | tail -n +2", timeout=5)
    disks = []
    for ln in out.strip().splitlines():
        p = ln.split()
        if len(p) >= 5 and p[0].startswith("/dev"):
            disks.append(dict(dev=p[0], target=p[-1], size=p[1], used=p[2], pct=p[3]))
    rc, out, _ = sh(
        "nvidia-smi --query-gpu=temperature.gpu,utilization.gpu,power.draw,"
        "memory.used,memory.total,driver_version --format=csv,noheader 2>/dev/null", timeout=8)
    gpu = None
    if rc == 0 and out.strip():
        p = [x.strip() for x in out.strip().split(",")]
        gpu = dict(temp=float(p[0]), util=float(p[1].split()[0]),
                   power=float(p[2].split()[0]),
                   vram_used=float(p[3].split()[0]), vram_total=float(p[4].split()[0]),
                   driver=p[5])
    # NIC link state (carrier=1 ⇔ connected; wifi reports 1 only when attached to an AP)
    net = {}
    rc, out, _ = sh("ls /sys/class/net 2>/dev/null", timeout=5)
    for iface in out.split():
        if iface in ("lo", "docker0") or iface.startswith(("veth", "wg", "tailscale")):
            continue
        try:
            with open(f"/sys/class/net/{iface}/carrier") as f:
                net[iface] = "up" if f.read().strip() == "1" else "down"
        except OSError:
            net[iface] = "unknown"
    rc, out, _ = sh("uptime -p", timeout=5)
    uptime = out.strip() if rc == 0 else "?"
    return dict(temps=temps, nvme=nvme, tctl_hist=pts, load_hist=load_pts,
                load=load, ram=ram, disks=disks, gpu=gpu, net=net, uptime=uptime)


def get_engine_proc():
    rc, out, _ = sh("pgrep -af 'ninfer-rtx3090|llama-server|Strata/engine/|routeA/build-3090/apps/ninfer-serve' | grep -v grep", timeout=5)
    return out.strip() if rc == 0 and out.strip() else None


# Engine startup params (L2 v55): extracted from the proc regex; all keys optional — flags are not hardcoded.
# When an engine changes flags (migration/version), the corresponding key simply goes missing; the frontend renders '—'/omits — no crash, no staleness.
_ENGINE_PARAM_PATTERNS = (
    (r"(?:^|\s)--?max?-concurrency (\d+)", "concurrency"),
    (r"(?:^|\s)(?:--max-context|--kv-capacity) (\d+)", "ctx_cap"),
    (r"(?:^|\s)--fit-context (\d+)", "ctx_fit"),
    (r"(?:^|\s)--kv-dtype (\w+)", "kv_dtype"),
    (r"(?:^|\s)--spec (\w+)", "spec"),
    # 11-14: Strata variant — concurrency is --batch (no --max-concurrency), KV quantization is --kv
    # (no --kv-dtype). Listed after the main variant + _engine_params first-match-wins: when NInfer
    # is present the main names take priority; Strata only fills in when it is the engine running,
    # so neither engine's subs line misses nc/kv.
    (r"(?:^|\s)--batch (\d+)", "concurrency"),
    (r"(?:^|\s)--kv (\w+)", "kv_dtype"),
)


def _engine_params(proc: str | None) -> dict:
    """Extract startup params from the engine command line (all keys optional; empty/missing returns {})."""
    if not proc:
        return {}
    out = {}
    for pat, key in _ENGINE_PARAM_PATTERNS:
        if key in out:  # 11-14 first-match-wins: main variant (NInfer names) listed first, Strata variant is fallback only
            continue
        m = re.search(pat, proc)
        if m:
            v = m.group(1)
            out[key] = int(v) if key in ("concurrency", "ctx_fit", "ctx_cap") else v
    return out


def _collect_engines():
    h90 = curl_json("http://127.0.0.1:8090/health")
    h80 = curl_json("http://127.0.0.1:8080/health")
    h124 = curl_json("http://127.0.0.1:8124/health")
    proc = get_engine_proc()
    backend, model, ctx = "unknown", "—", "—"
    if proc:
        if "routeA" in proc:  # Check 8124 Route-A (multi-task main engine) before generic ninfer to avoid misreporting it as 8090 NInfer
            backend = "Bonsai 27B (Route-A)"
            m = re.search(r"([\w.]+)\.ninfer", proc)
            model = m.group(1) if m else "Bonsai 27B"
            m = re.search(r"--max-context (\d+)", proc)
            ctx = m.group(1) + " ctx" if m else "—"
        elif "ninfer" in proc:
            backend = "NInfer"
            # Prefer the actually-loaded model file (ninfer-serve command line: models/<name>.ninfer).
            # run.sh args are often stale aliases (e.g. qwen38-27b while bonsai2_27b.ninfer is what's installed),
            # used only when no real model file is found — avoids the card showing an outdated model name.
            model = ""
            m = re.search(r"models/([\w.\-]+)\.ninfer\b", proc)
            if m:
                model = m.group(1)
            if not model:
                m = re.search(r"[^/\s]+\.ninfer\b", proc)
                if m:
                    model = m.group(0).rsplit("/", 1)[-1][:-len(".ninfer")]
            if not model:
                m = re.search(r"run\.sh\s+([\w.\-]+)", proc)
                if m:
                    model = m.group(1)
            model = model or "—"
            m = re.search(r"--fit-context (\d+)", proc)
            ctx = m.group(1) + " ctx" if m else "—"
        elif "llama-server" in proc:
            backend = "llama-server"
            model = "Qwen3.8-27B (MTP)"
        elif "Strata" in proc:
            backend = "Strata"
            model = "Qwen3.8-Flash-Next 125B"
    return dict(h90=h90, h80=h80, h124=h124, backend=backend, model=model, ctx=ctx,
                proc=proc)


_last_omen = {}


def collect_engines():
    return cached("engines", 12, _collect_engines)


def collect_omen():
    """Omen local machine: 60s TTL cache (shared across endpoints, never re-collected)."""
    return cached("omen", CACHE_TTL, collect_omen_raw)


def _main_engine_win(e):
    """Pick the main engine's 1m speed window by Hermes model_base port (used for task detection; 11-14).
    8080→Strata / 8124→Route-A / other 8090→NInfer. Falls back to speed_1m (old behavior) when base is unavailable."""
    base = ""
    try:
        base = (collect_hermes() or {}).get("model_base") or ""
    except Exception:  # noqa: BLE001
        base = ""
    if ":8080" in base:
        return e.get("speed_strata")
    if ":8124" in base:
        return e.get("speed_routea_1m")
    return e.get("speed_1m")


def collect_ninfer():
    """NInfer(8090)/Route-A(8124) local engine + 3090 VRAM + engine uptime + average speed (§2.8 dynamic engine card)."""
    e = collect_engines()
    g = (collect_omen() or {}).get("gpu")
    e["gpu"] = g
    proc = e.get("proc") or ""
    m = re.match(r"^\s*(\d+)", proc)
    if m:
        rc, out, _ = sh(f"ps -o etime= -p {m.group(1)} 2>/dev/null", timeout=5)
        if rc == 0 and out.strip():
            e["engine_uptime"] = out.strip()
    e.update(_engine_params(proc))  # L2 v55: startup params (nc/fit/cap/kv-dtype/spec, all optional)
    e["speed_1m"], e["speed_1h"] = _ninfer_speed()
    e["speed_routea_1m"], e["speed_routea_1h"] = _routea_speed()
    e["speed_strata"] = _strata_speed_session(proc)
    e["task"] = _ninfer_task(_main_engine_win(e))
    e["consolidation"] = _hindsight_consolidation()
    return e


def _strata_speed_log_fallback():
    """Old version (11-02): scan the last 500KB of strata-server.out for done lines; token-weighted mean per-request speed.
    The log has no timestamps → session-window basis only. Since 11-14 used only as fallback when /metrics is unreachable."""
    try:
        size = os.path.getsize(STRATA_LOG)
        with open(STRATA_LOG, "rb") as f:
            f.seek(max(0, size - 500_000))
            blob = f.read().decode("utf-8", "replace")
    except OSError:
        return {"tps": None, "req_done": 0, "note": "no strata-server.out log"}
    num = den = 0.0
    reqs = 0
    for m in re.finditer(r"done: (\d+) tokens in \d+ s \((\d+(?:\.\d+)?) tok/s\)", blob):
        tok, rate = int(m.group(1)), float(m.group(2))
        num += tok * rate
        den += tok
        reqs += 1
    if not reqs:
        return {"tps": None, "req_done": 0, "note": "no completed requests"}
    return {"tps": round(num / den, 1), "req_done": reqs, "note": "fallback: per-request avg speed from log tail (no 1m window)"}


def _hermes_model_base():
    """Hermes main-engine base_url (static config.yaml read, millisecond-level; extracted 11-27 for the lightweight
    live routing — collect_hermes includes a journalctl scan, 16s-level, cannot run in the fast loop). Same structural
    pitfall as §2.8: newer config's model section has no base_url, go model.provider → providers.<name>.api."""
    if not yaml:
        return None
    try:
        cfg = yaml.safe_load(open(os.environ.get("DASH_AGENT_CONFIG", os.path.join(HOME, ".dashboard", "config.yaml")))) or {}
        mc = cfg.get("model") or {}
        base = mc.get("base_url")
        if not base:
            prov = mc.get("provider")
            if prov:
                base = ((cfg.get("providers") or {}).get(prov) or {}).get("api")
        return base
    except Exception:  # noqa: BLE001
        return None


def _strata_metrics_rows():
    """Strata serve GET /metrics?requests=all → completed-request rows (wall-clock time/decode_ms/
    output_tokens/decode_tok_s). origin follows Hermes model_base (same source as the main engine, auto-follows engine
    switches); failure returns (None, None, None) (caller falls back to the log); success returns (rows, live, meta),
    meta = engine/totals/conversation_cache blocks (11-27 KPI state expansion)."""
    base = _hermes_model_base()
    m = re.match(r"https?://[^/]+", base or "")
    if not m:
        return None, None, None
    try:
        with urllib.request.urlopen(m.group(0) + "/metrics?requests=all", timeout=6) as r:
            mm = json.loads(r.read().decode("utf-8", "replace"))
        rows = mm.get("requests")
        if isinstance(rows, dict):
            rows = rows.get("requests") or []
        meta = {
            "engine": mm.get("engine") or {},
            "totals": mm.get("totals") or {},
            "conv": mm.get("conversation_cache") or {},
            "origin": m.group(0),
        }
        return (rows or None), (mm.get("live") or {}), meta
    except Exception:
        return None, None, None


def _speed_aggregate(rows, now, window_s):
    """Aggregate throughput = generated tokens / busy wall-clock seconds of merged decode intervals (overlapping concurrent-slot intervals counted once, never doubled);
    also a token-weighted mean per-request speed (done-line basis). Returns (aggregate throughput, per-request mean, request count in window, busy seconds)."""
    sel = [r for r in rows if now - (r.get("time") or 0) <= window_s]
    iv, tok, num, den = [], 0, 0.0, 0.0
    for r in sel:
        n, dec, rate = r.get("output_tokens") or 0, r.get("decode_ms") or 0, r.get("decode_tok_s")
        if not n or not dec:
            continue
        iv.append((r["time"] - dec / 1000.0, r["time"]))
        tok += n
        if rate:
            num += n * rate
            den += n
    iv.sort()
    busy, prev = 0.0, 0.0
    for s, e2 in iv:
        if s > prev:
            busy += e2 - s
            prev = e2
        elif e2 > prev:
            busy += e2 - prev
            prev = e2
    agg = round(tok / busy, 1) if busy > 0 else None
    per = round(num / den, 1) if den > 0 else None
    return agg, per, len(sel), round(busy)


def _strata_speed_session(proc=None):
    """Strata engine-card speed (§2.8; changed 11-14 to the /metrics real-timestamp basis).

    Big number = 1m aggregate throughput (merged decode busy-wall-clock aggregation; concurrency doesn't double);
    an empty 1m window → None → the frontend shows faded "idle" (same rule as NInfer; the 11-03 "don't fabricate a
    1m" premise "log has no timestamps" vanished once /metrics existed).
    subs = 1h-window aggregate throughput + per-request mean as reference. The old basis (log-tail 500KB
    single-request weighted mean) is kept as fallback.
    11-14 case: the project owner "when concurrent the card sits at 50-70, should show aggregate throughput" — the old number
    was the per-request mean; under concurrency each lane genuinely slows (measured: 1h per-request mean 63.4,
    aggregate throughput 78.4, overlap 8/12)."""
    if "strata" not in (proc or "").lower():
        return {"tps": None, "req_done": 0, "note": "current main engine is not Strata"}
    rows, live, meta = _strata_metrics_rows()
    if rows is None or meta is None:
        return _strata_speed_log_fallback()
    return _strata_live_fields(rows, live, meta)


def _strata_live_fields(rows, live, meta, now=None):
    """Full Strata KPI set (§2.8, 11-27 state expansion; shared by the batch payload speed_strata and /api/engine/live).

    Big number still = 1m aggregate throughput (window basis, concurrency-safe); new live-basis fields:
    - inst = Σ live.slots[].tok_s (decoding lanes) = machine-wide real-time instantaneous throughput
      (measured two lanes: 42.4+34.4=76.8). live.tok_s is the coarse global 2s-window rate and undercounts
      under concurrency (measured: slot sum 101.5 while it reported only 53.6) — single-lane fallback only.
      Slot instantaneous rates include MTP/speculative bursts and read high, so the big number uses the window
      basis and inst is the live secondary reading (11-19: fallback switched to the slot sum instead of live.tok_s).
    - ctx_used = in-flight (prompt+generated) or the most recent completed request (prompt+output); ctx_cap=engine.max_context
    - reuse_pct/spec_pct = cumulative totals basis; conv = conversation cache parked/slots/evictions
    - reading_pct = progress of prompt_read/prompt_total during the reading phase
    """
    now = now or time.time()
    a1, _p1, c1, _b1 = _speed_aggregate(rows, now, 60)
    a6, p6, c6, _b6 = _speed_aggregate(rows, now, 3600)
    asess, _ps, csess, bsess = _speed_aggregate(rows, now, float("inf"))
    lv = live or {}
    busy = lv.get("state") == "generating" or any(
        (lv.get(k) or 0) > 0 for k in ("running", "queued", "waiting", "admitting"))
    slots = lv.get("slots") or []
    dec = [s for s in slots if s.get("state") == "decoding"]
    inst = round(sum((s.get("tok_s") or 0) for s in dec), 1) if dec else None
    tps = a1
    if tps is None and busy:
        tk = lv.get("tok_s")
        tps = inst or (round(tk, 1) if tk else None)
    totals = meta.get("totals") or {}
    conv = meta.get("conv") or {}
    eng = meta.get("engine") or {}
    pt = totals.get("prompt_tokens") or 0
    d_off = totals.get("drafts_offered") or 0
    ctx_cap = eng.get("max_context")
    if busy:
        ctx_used = (lv.get("prompt_tokens") or 0) + (lv.get("generated") or 0)
    elif rows:
        last = max(rows, key=lambda r: r.get("time") or 0)
        ctx_used = (last.get("prompt_tokens") or 0) + (last.get("output_tokens") or 0)
    else:
        ctx_used = None
    reading_pct = None
    if lv.get("state") == "reading" and lv.get("prompt_total"):
        reading_pct = round((lv.get("prompt_read") or 0) / lv["prompt_total"] * 100)
    return {"tps": tps, "req_done": csess, "req_1m": c1, "tps_1h": a6, "req_1h": c6,
            "per_req_1h": p6, "tps_session": asess, "busy_s": bsess, "busy": busy,
            "phase": lv.get("phase") or lv.get("state"),
            "inst": inst, "tok_s": round(lv["tok_s"], 1) if lv.get("tok_s") else None,
            "running": lv.get("running") or 0, "queued": lv.get("queued") or 0,
            "waiting": lv.get("waiting") or 0, "admitting": lv.get("admitting") or 0,
            "slots": [{"state": s.get("state"), "tok_s": s.get("tok_s")} for s in slots],
            "reading_pct": reading_pct, "ctx_used": ctx_used, "ctx_cap": ctx_cap,
            "prefill": lv.get("prefill_tok_s_mean") or lv.get("prefill_tok_s"),
            "reuse_pct": round((totals.get("reused") or 0) / pt * 100) if pt else None,
            "spec_pct": round((totals.get("drafts_accepted") or 0) / d_off * 100) if d_off else None,
            "conv": {k: conv.get(k) for k in ("parked", "slots", "evictions", "requests_reused", "requests")},
            "note": "total throughput = generated tokens / merged decode busy time · 1m window empty but in-flight -> inferring (big = sum of slots)"}


def collect_engine_live():
    """Desktop-side 2s fast-poll live payload (§2.8, 11-27, the project owner "his real-time one is also nice"):
    only three probes — config read + /metrics + nvidia-smi — no journalctl/task detection;
    task/consolidation still come from the batch payload, and the frontend merge overrides only speed/gpu.
    Returns None when Strata isn't running."""
    rows, live, meta = _strata_metrics_rows()
    if rows is None or meta is None or ":8080" not in (meta.get("origin") or ""):
        return None
    speed = _strata_live_fields(rows, live, meta)
    rc, out, _ = sh(
        "nvidia-smi --query-gpu=temperature.gpu,utilization.gpu,power.draw "
        "--format=csv,noheader 2>/dev/null", timeout=4)
    gpu = None
    if rc == 0 and out.strip():
        p = [x.strip() for x in out.strip().split(",")]
        try:
            gpu = dict(temp=float(p[0].split()[0]), util=float(p[1].split()[0]),
                       power=float(p[2].split()[0]))
        except ValueError:
            gpu = None
    return {"ts": time.time(), "engine": "strata", "origin": meta.get("origin"),
            "speed": speed, "gpu": gpu}


def _gateway_marker_recent(pattern: str, seconds: int) -> bool:
    """Did pattern (ERE regex) appear in the hermes-gateway log within the last seconds seconds?
    Used to tell which role currently occupies the engine: compaction has its own markers ("Compacting context" /
    "Session compressed"); agent runs are the default state with no dedicated marker, so marker presence distinguishes them."""
    cutoff = int(time.time() - seconds)
    rc, out, _ = sh(
        f"journalctl --user -u hermes-gateway --since '@{cutoff}' --no-pager -q "
        f"2>/dev/null | grep -qiE '{pattern}'", timeout=8)
    return rc == 0


def _ninfer_task(win):
    """Current task of the 3090 main engine (11-14: follows the main engine's 1m window instead of fixedly reading
    8090 speed_1m — after the main engine switched to Strata the old window is always empty and the task line always
    reads "standby"). Recent compaction marker → compaction, otherwise agent Q&A; idle → None. Window uses req_1m
    (Strata); if absent, req_done (NInfer 1m window).
    11-17 added hindsight consolidation status — consolidation hits the 8080 main engine directly
    (scope=consolidation), bypassing gateway sessions, so the 1m window can't detect it; judged independently via
    the hindsight-api log, priority above Q&A (compaction markers still highest priority)."""
    if _gateway_marker_recent("(Compact|compress)", 90):
        if _win_busy(win):
            return "compacting context"
    if _hindsight_consolidation().get("active"):
        return "hindsight consolidation"
    if not win:
        return None
    if not _win_busy(win):
        return None
    return "Q&A · agent inference"


def _win_busy(win):
    if not win:
        return False
    if win.get("busy"):  # 11-19: long in-flight requests also count as busy (task line no longer reads "standby")
        return True
    recent = win.get("req_1m") if "req_1m" in win else win.get("req_done")
    return bool(recent or 0)


# 11-17 add hindsight consolidation status detection to the main card (3090).
# consolidation hits the 8080 main engine directly (scope=consolidation); log markers appear in pairs:
# worker poller `[WORKER_TASK] ... type=consolidation` (30s heartbeat), consolidator
# `[CONSOLIDATION] bank=` (batch progress), `scope=consolidation` (engine slow-call records).
# Poller idle heartbeat lines carry only `consolidation=0/2`; type=/scope= match precisely to exclude them.
# Window is 120s > the 30s heartbeat interval so there are no gaps between batches; grep counts filtered by journal time.
def _hindsight_consolidation():
    rc, out, _ = sh(
        "journalctl --user -u hindsight-api --since '120 seconds ago' --no-pager -q 2>/dev/null"
        " | grep -c 'type=consolidation\\|scope=consolidation'", timeout=10)
    v = out.strip()
    if not v.isdigit():
        return dict(active=False, note="scan failed")
    if int(v):
        rc2, last, _ = sh(
            "journalctl --user -u hindsight-api --since '120 seconds ago' --no-pager -q 2>/dev/null"
            " | grep 'type=consolidation\\|scope=consolidation' | tail -1 | tail -c 200", timeout=10)
        line = (last.strip() or "")
        m = re.search(r"stage=\S+|scope=\S+", line)
        return dict(active=True, marks=int(v), stage=(m.group(0) if m else "")[:60] or None)
    rc3, pend, _ = sh(
        "journalctl --user -u hindsight-api --since '10 minutes ago' --no-pager -q 2>/dev/null"
        " | grep -oE 'pending=[0-9]+' | tail -1", timeout=10)
    p = pend.strip().split("=")[-1]
    pending = int(p) if p.isdigit() else 0
    return dict(active=False, pending=pending,
                note="queued" if pending > 0 else "idle")


def collect_hermes():
    """Hermes status: gateway service details + version + session store + model/fallback chain."""
    rc, out, _ = sh(
        "systemctl --user show hermes-gateway "
        "--property=ActiveState,NRestarts,MainPID,ExecMainStartTimestamp 2>/dev/null", timeout=8)
    gw: dict = dict(state="unknown", restarts=None, pid=None, since=None, starts_24h=None)
    for ln in out.splitlines():
        k, _, v = ln.partition("=")
        if k == "ActiveState":
            gw["state"] = v
        elif k == "NRestarts":
            gw["restarts"] = int(v) if v.isdigit() else v
        elif k == "MainPID":
            gw["pid"] = int(v) if v.isdigit() and v != "0" else None
        elif k == "ExecMainStartTimestamp":
            gw["since"] = v
    # Start counts in the 24h window (decided 11-03 by the project owner): NRestarts is cumulative and never decays
    # (one deliberate restart stays yellow forever) → instead count journalctl systemd Started events within 24h as the amber core signal:
    # ≥3 warn (crash loop / repeated restarts), 1–2 ok (normal maintenance); a failed scan stays None (frontend treats as ok, no false alarm).
    # grep -c with zero matches returns rc=1 but stdout="0", so only numeric validity is checked, not rc.
    rc, out, _ = sh("journalctl --user -u hermes-gateway --since '24 hours ago' --no-pager 2>/dev/null"
                    " | grep -c 'Started hermes-gateway'", timeout=10)
    v = out.strip()
    if v.isdigit():
        gw["starts_24h"] = int(v)
    rc, out, _ = sh("hermes --version 2>/dev/null | head -1", timeout=15)
    ver = out.strip() if rc == 0 else "?"
    # session store (read-only URI, doesn't lock the writer DB)
    sess = dict(total=None, active24h=None, last_activity=None)
    try:
        con = sqlite3.connect(f"file:{STATE_DB}?mode=ro", uri=True, timeout=5)
        sess["total"] = con.execute("select count(*) from sessions").fetchone()[0]
        sess["active24h"] = con.execute(
            "select count(*) from sessions where last_activity_at > ?",
            (time.time() - 86400,)).fetchone()[0]
        r = con.execute("select max(last_activity_at) from sessions").fetchone()
        if r and r[0]:
            sess["last_activity"] = datetime.fromtimestamp(r[0]).strftime("%m-%d %H:%M")
        con.close()
    except Exception:  # noqa: BLE001
        pass
    # main model + fallback chain (static config.yaml read)
    model, base_url, fallback = "?", None, []
    if yaml:
        try:
            cfg = yaml.safe_load(open(os.environ.get("DASH_AGENT_CONFIG", os.path.join(HOME, ".dashboard", "config.yaml")))) or {}
            mc = cfg.get("model") or {}
            model = mc.get("default", "?")
            base_url = mc.get("base_url")
            # 11-13: newer config structure's model section has no base_url, so the main-engine address goes
            # model.provider → providers.<name>.api (local-8080=Strata etc.);
            # reading base_url directly is always None → the engine card misjudges the live main engine as "not main".
            if not base_url:
                prov = mc.get("provider")
                if prov:
                    prov_cfg = (cfg.get("providers") or {}).get(prov) or {}
                    base_url = prov_cfg.get("api")
            fallback = [f"{(f.get('provider') or '?')}/{(f.get('model') or '?')}"
                        for f in (cfg.get("fallback_providers") or [])]
        except Exception:  # noqa: BLE001
            pass
    return dict(gateway=gw, version=ver, sessions=sess,
                model=model, model_base=base_url, fallback=fallback)


def _ninfer_speed():
    """NInfer log dual windows (11-02 ①): token-weighted average decode tok/s + completed request count for the past 1m and 1h.

    Weight denominator = token count (not wall time) — idle periods naturally stay out of the mean (the project owner 11-02: mean excludes idle).
    Throughput lines land in the log when a request completes: the 1m window = mean speed of requests completed in the last minute. One scan yields both windows, no repeated file reads.
    """
    try:
        st = os.stat(NINFER_LOG)
        with open(NINFER_LOG, errors="ignore") as f:
            if st.st_size > 500_000:
                f.seek(st.st_size - 500_000)
                f.readline()  # drop the partial line
            tail = f.read()
    except OSError:
        return None, None
    now = time.time()
    c1m, c1h = now - 60, now - 3600
    ws_m = wt_m = ws_h = wt_h = 0.0
    d_m = d_h = 0
    for ln in tail.splitlines():
        m = re.match(r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\.\d+\s", ln)
        if not m:
            continue
        try:
            ts = datetime.strptime(m.group(1), "%Y-%m-%d %H:%M:%S").timestamp()
        except ValueError:
            continue
        if ts < c1h:
            continue
        m2 = re.search(r"decode ([\d.]+) tok/s \(([\d,]+) tok\)", ln)
        if m2:
            r, n = float(m2.group(1)), int(m2.group(2).replace(",", ""))
            if n > 0:
                ws_h += r * n
                wt_h += n
                if ts >= c1m:
                    ws_m += r * n
                    wt_m += n
        elif " done |" in ln and "req#" in ln:
            d_h += 1
            if ts >= c1m:
                d_m += 1

    def pack(ws, wt, d, label):
        if wt <= 0:
            return dict(tps=None, req_done=d, note=f"no inference activity in the past {label}")
        return dict(tps=round(ws / wt, 1), req_done=d)
    return pack(ws_m, wt_m, d_m, "1 minute"), pack(ws_h, wt_h, d_h, "1 hour")


def _routea_speed():
    """Route-A (8124) log dual windows (§2.8 dynamic engine card): same basis as _ninfer_speed,
    source ROUTEA_LOG (serve-8124.log), past 1m + 1h token-weighted average decode tok/s + completed request count.
    Weight denominator = token count (not wall time) — idle periods naturally stay out of the mean (the project owner 11-02: mean excludes idle)."""
    try:
        st = os.stat(ROUTEA_LOG)
        with open(ROUTEA_LOG, errors="ignore") as f:
            if st.st_size > 500_000:
                f.seek(st.st_size - 500_000)
                f.readline()
            tail = f.read()
    except OSError:
        return None, None
    now = time.time()
    c1m, c1h = now - 60, now - 3600
    ws_m = wt_m = ws_h = wt_h = 0.0
    d_m = d_h = 0
    for ln in tail.splitlines():
        m = re.match(r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\.\d+\s", ln)
        if not m:
            continue
        try:
            ts = datetime.strptime(m.group(1), "%Y-%m-%d %H:%M:%S").timestamp()
        except ValueError:
            continue
        if ts < c1h:
            continue
        m2 = re.search(r"decode ([\d.]+) tok/s \(([0-9,]+) tok\)", ln)
        if m2:
            r, n = float(m2.group(1)), int(m2.group(2).replace(",", ""))
            if n > 0:
                ws_h += r * n
                wt_h += n
                if ts >= c1m:
                    ws_m += r * n
                    wt_m += n
        elif " done |" in ln and "req#" in ln:
            d_h += 1
            if ts >= c1m:
                d_m += 1

    def pack(ws, wt, d, label):
        if wt <= 0:
            return dict(tps=None, req_done=d, note=f"no inference activity in the past {label}")
        return dict(tps=round(ws / wt, 1), req_done=d)
    return pack(ws_m, wt_m, d_m, "1 minute"), pack(ws_h, wt_h, d_h, "1 hour")


def _env_value(name):
    """Read a value from the agent env file (never printed)."""
    try:
        for ln in open(HERMES_ENV, errors="ignore"):
            if ln.startswith(name + "="):
                return ln.split("=", 1)[1].strip().strip('"').strip("'")
    except OSError:
        pass
    return None


# --- 3070L engine card (11-14 multi-engine coverage, REQUIREMENTS §2.9; mode-aware since 11-27) ---------
# Main slot chosen by Hermes mode (§2.9 revision, the project owner 11-27): daily(Strata@8080) shows the embedded
# service bge-m3@8310 (embed-serve, resident outside systemd, probe /healthz — /health is 404);
# only swarm(Bonsai27B@8090) checks whether MoE@8123 is online. CCORE@8125 is an on-demand standby in
# both modes (fills in when the main slot is offline). 8091 is retired (11-19 two-mode regime); the
# candidate table and journal probing were removed.
# 8123 ninfer-serve binds loopback, so the probe must curl 127.0.0.1 on the laptop itself — the whole probe
# collapses into a single ssh script, with no dependency on the Omen tunnel.
_LAPTOP_ENGINES = (
    dict(port=8123, kind="llama-moe", task="memory · hindsight"),
    dict(port=8125, kind="llama", task="3D assets · CCORE"),
)
_EMBED_PORT = 8310
_EMBED_MODEL = "BAAI/bge-m3"
_EMBED_DIM = 1024  # BAAI/bge-m3 fixed 1024 dims (measured /v1/embeddings vector length)
_LAPTOP_HOST = os.environ.get("DASH_LAPTOP_HOST", "192.0.2.40")


def _laptop_mode():
    """Current Hermes mode (11-27): reuse the live detect_inference_mode() (two-mode ground truth,
    8080→daily / 8090 bonsai→swarm). Card main-slot rule (§2.9 revision):
    swarm → MoE@8123; other modes (daily/switching/unknown) → embedding service bge-m3@8310."""
    return detect_inference_mode()


def _llama_log_speed(log_text, mtime_age):
    """Engines with no journal unit (ccore nohup): token-weighted mean of eval-time lines in the log tail.
    Log lines have no timestamps → the 1m window approximates activity via "file mtime ≤90s" (11-14 decision:
    fallback basis, flagged in note); the 1h window uses the whole log tail."""
    speed_re = re.compile(
        r"eval time\s*=\s*([\d.]+)\s*ms\s*/\s*(\d+)\s*tokens\b.*?"
        r"[\d.]+\s*ms per token,\s*([\d.]+)\s*tokens per second")
    tok = secs = 0.0
    n = 0
    for ln in (log_text or "").splitlines():
        if "prompt eval time" in ln:
            continue
        hit = speed_re.search(ln)
        if hit:
            rate = float(hit.group(3))
            count = int(hit.group(2))
            if rate > 0 and count > 0:
                tok += count
                secs += count / rate
                n += 1
    if n == 0:
        empty = dict(tps=None, req_done=0, note="no inference activity in the past 1 hour")
        return dict(empty), dict(empty)
    avg = round(tok / secs, 1) if secs > 0 else None
    fresh = mtime_age is not None and mtime_age <= 90
    m1 = (dict(tps=avg, req_done=n) if fresh
          else dict(tps=None, req_done=0, note="no inference activity in the past 1 minute"))
    return m1, dict(tps=avg, req_done=n,
                    note="fallback metric: per-request avg from log tail (no wall-clock window)")


def _laptop_services_parse(sec: dict) -> tuple[dict, dict, dict, list]:
    """11-17 sub-card service parsing — TTS voice (cosyvoice3@8191) and SD1.5 image generation
    (ComfyUI, v1-5-pruned ckpt, measured on 8189). TTS is a resident systemd unit; ComfyUI is
    launched manually with no unit, judged active via port probe + log mtime (the log refreshes live while generating).
    11-17 added: ===GPU=== section (nvidia-smi) → live gpu state + list of GPU-occupying engine processes."""
    tts_health = None
    tts_state = tts_restarts = None
    tts_act = None
    for ln in sec.get("TTS", []):
        s = ln.strip()
        if s.startswith("{") and "ok" in s:
            tts_health = "ok"
        m = re.match(r"^TTSUNIT\|(.*)$", s)
        if m:
            kv = dict(p.split("=", 1) for p in m.group(1).split(";") if "=" in p)
            tts_state = kv.get("ActiveState")
            r = kv.get("NRestarts", "")
            tts_restarts = int(r) if r.isdigit() else None
        m = re.match(r"^TTSACT\|(\d+)$", s)
        if m:
            tts_act = int(m.group(1))
    tts_on = bool(tts_health) or tts_state == "active"
    tts: dict = dict(
        port=8191, health=tts_health, state=tts_state, restarts=tts_restarts,
        active=bool(tts_act) and tts_on,
        status=("synthesizing" if tts_act and tts_on
                else "online · idle" if tts_on
                else "offline"))

    sd: dict = dict(up=False, port=None, active=False, last_log=None)
    sd_age = None
    for ln in sec.get("SD", []):
        s = ln.strip()
        m = re.match(r"^SD(818[89])\|(.*)\|(\d*)\|(.*)$", s)
        if m:
            if m.group(2).strip():
                sd["up"] = True
                sd["port"] = int(m.group(1))
                sd["unit"] = m.group(4) or None
        m = re.match(r"^SDLOGMT\|(\d+)\|(\d+)$", s)
        if m and int(m.group(1)) > 0:
            sd_age = int(m.group(2))
        m = re.match(r"^SDLAST\|(.*)$", s)
        if m:
            sd["last_log"] = re.sub(r"\x1b\[[0-9;]*m", "", m.group(1)).strip()[:100]
    sd["generating"] = bool(sd["up"]) and sd_age is not None and sd_age <= 120
    sd["active"] = sd["generating"]
    sd["status"] = ("generating" if sd["generating"]
                    else "online · idle" if sd["up"]
                    else "offline · recently used" if (sd_age is not None and sd_age <= 6 * 3600)
                    else "offline")

    # 11-17: ===GPU=== section (nvidia-smi csv + occupying processes) → VRAM/GPU rows on the card + list of running engines.
    # TTS/ComfyUI are resident on the 8G card — when engines are offline, VRAM/process occupancy still has real values, shouldn't be "—".
    gpu: dict = {}
    engines: list = []
    for ln in sec.get("GPU", []):
        s = ln.strip()
        m = re.match(r"^(\d+),\s*(\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)", s)
        if m:
            gpu = dict(temp=int(m.group(1)), util=int(m.group(2)),
                       vram_used=int(m.group(3)), vram_total=int(m.group(4)),
                       power=float(m.group(5)))
            continue
        m = re.match(r"^PROC\|\d+\|([^|]+)\|(\d+)$", s)
        if m:
            engines.append(f"{m.group(1)} {int(m.group(2))} MiB")
    return tts, sd, gpu, engines


def _svc_task_bits(tts: dict, sd: dict) -> list[str]:
    return [
        "TTS synthesizing" if tts["active"] else "TTS idle" if tts["status"] != "offline" else "TTS offline",
        "imggen generating" if sd["generating"] else "imggen idle" if sd["up"] else "imggen offline",
    ]


def _collect_qwen35_9b_raw():
    """Collect the 3070L engine card: show whichever of the three candidate engines is alive (§2.9 multi-engine coverage)."""
    fail = dict(
        up=False, url=f"http://{_LAPTOP_HOST}:8091",
        service=dict(state="unreachable", restarts=None, starts_24h=None),
        reason="endpoint unreachable (service not started / laptop asleep)",
    )
    script = """
for pt in 8123 8125; do
  h=$(curl -s -m 3 "http://127.0.0.1:$pt/health" 2>/dev/null | head -c 200)
  m=$(curl -s -m 3 "http://127.0.0.1:$pt/v1/models" 2>/dev/null | grep -o '"id":"[^"]*"' | head -n1)
  printf 'M%s|%s|%s\\n' "$pt" "$m" "$h"
done
echo ===EMBED===
printf 'EH|%s\\n' "$(curl -s -m 3 http://127.0.0.1:8310/healthz 2>/dev/null | head -c 60)"
printf 'EM|%s\\n' "$(curl -s -m 3 http://127.0.0.1:8310/v1/models 2>/dev/null | grep -o '"id":"[^"]*"' | head -n1)"
epid=$(ss -ltnp 2>/dev/null | grep ":8310 " | grep -o 'pid=[0-9][0-9]*' | cut -d= -f2 | head -n1)
printf 'EU|%s|%s\\n' "${epid:-0}" "$(ps -o etime= -p "$epid" 2>/dev/null | tr -d ' ')"
echo ===CMD===
for pt in 8123 8125; do
  for pid in $(ss -ltnp 2>/dev/null | grep ":$pt " | grep -o 'pid=[0-9][0-9]*' | cut -d= -f2 | sort -un); do
    c=$(cat "/proc/$pid/cmdline" 2>/dev/null | tr '\\0' ' ')
    case "$c" in *llama*|*ninfer-serve*) printf 'C%s:%.900s\\n' "$pt" "$c" ;; esac
  done
done
echo ===UNIT===
for pt in 8123 8125; do
  pid=$(ss -ltnp 2>/dev/null | grep ":$pt " | grep -o 'pid=[0-9][0-9]*' | cut -d= -f2 | head -n1)
  u=$(sed -n 's|.*/||p' "/proc/$pid/cgroup" 2>/dev/null | sed 's|\\.service$||')
  case "$u" in ''|*[.@]*) u='' ;; esac
  printf 'U%s:%s\\n' "$pt" "$u"
  if [ -n "$u" ]; then
    printf 'S%s|%s\\n' "$pt" "$(systemctl --user show "$u" --property=ActiveState,NRestarts 2>/dev/null | tr '\\n' ';')"
    printf 'E%s|%s\\n' "$pt" "$(ps -o etime= -p "$pid" 2>/dev/null | tr -d ' ')"
    printf 'K%s|%s\\n' "$pt" "$(journalctl --user -u "$u" --since='24 hours ago' --no-pager -q 2>/dev/null | grep -c "Started $u")"
  fi
done
echo ===MOEMTIME===
stat -c %Y /tmp/moe-aux.log 2>/dev/null
echo ===MOELOG===
grep -E 'eval time' /tmp/moe-aux.log 2>/dev/null | tail -n 500
echo ===CCMTIME===
stat -c %Y "$HOME/aux-serve.log" 2>/dev/null
echo ===CCLOG===
tail -n 260 "$HOME/aux-serve.log" 2>/dev/null
echo ===TTS===
curl -s -m 2 http://127.0.0.1:8191/health 2>/dev/null | head -c 60
printf '\nTTSUNIT|%s\n' "$(systemctl --user show cosyvoice3-tts --property=ActiveState,NRestarts 2>/dev/null | tr '\n' ';')"
printf 'TTSACT|%s\n' "$(journalctl --user -u cosyvoice3-tts --since='120 seconds ago' --no-pager -q 2>/dev/null | grep -c 'POST ')"
echo ===SD===
for pt in 8188 8189; do
  st=$(curl -s -m 2 "http://127.0.0.1:$pt/system_stats" 2>/dev/null | head -c 40)
  pid=$(ss -ltnp 2>/dev/null | grep ":$pt " | grep -o 'pid=[0-9][0-9]*' | cut -d= -f2 | head -n1)
  u=$(sed -n 's|.*/||p' "/proc/$pid/cgroup" 2>/dev/null | sed 's|[.]service$||')
  case "$u" in ''|*[.@]*) u='' ;; esac
  printf 'SD%s|%s|%s|%s\n' "$pt" "$st" "$pid" "$u"
done
mp=$(stat -c %Y /tmp/comfy8189.log 2>/dev/null)
printf 'SDLOGMT|%s|%s\n' "${mp:-0}" "$(( $(date +%s) - ${mp:-0} ))"
printf 'SDLAST|%s\n' "$(grep -E 'Prompt executed|Executing' /tmp/comfy8189.log 2>/dev/null | tail -1 | head -c 120)"
echo ===GPU===
nvidia-smi --query-gpu=temperature.gpu,utilization.gpu,memory.used,memory.total,power.draw --format=csv,noheader,nounits 2>/dev/null
nvidia-smi --query-compute-apps=pid,used_memory --format=csv,noheader,nounits 2>/dev/null | while IFS=', ' read -r pid mem; do
  [ -n "$pid" ] || continue
  cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | head -c 200)
  case "$cmd" in
    *comfy*|*ComfyUI*) t="imggen · ComfyUI" ;;
    *cosyvoice*|*tts*|*TTS*) t="TTS · CosyVoice3" ;;
    *embed-serve*) t="embedding · bge-m3" ;;
    *ninfer*) t="engine · ninfer-27b" ;;
    *llama*) t="engine · llama" ;;
    *) t="other process" ;;
  esac
  printf 'PROC|%s|%s|%s\n' "$pid" "$t" "$mem"
done
"""
    remote_cmd = base64.b64encode(script.encode()).decode()
    # 11-17: after the probe gained the TTS/SD sections, total runtime grew (curl×3 + journalctl×2);
    # timeout 16/20 would kill the whole card → relaxed to 26/30.
    cmd = (f"timeout 32 ssh -o ConnectTimeout=5 -o BatchMode=yes {ALIENWARE_SSH} "
           f"'echo {remote_cmd} | base64 -d | sh'")
    rc, text, err = sh(cmd, timeout=36)
    if rc != 0 or not text:
        return fail

    sec, cur = {}, "MODELS"
    for ln in text.splitlines():
        s = ln.strip()
        if s.startswith("==="):
            cur = s.strip("=")
            continue
        sec.setdefault(cur, []).append(ln)

    live = {}   # port → dict(model, status)
    for ln in sec.get("MODELS", []):
        m = re.match(r"^M(\d+)\|(.*)\|(.*)$", ln)
        if not m:
            continue
        port = int(m.group(1))
        mm = re.search(r'"id":"([^"]+)"', m.group(2))
        hm = re.search(r'"status":"([^"]+)"', m.group(3))
        model = mm.group(1) if mm else None
        if model:
            model = re.sub(r"\.gguf$", "", model.rsplit("/", 1)[-1])
            model = re.split(r"-UD-", model)[0]   # Qwen3.6-35B-A3B-UD-Q3_K_XL → display name
        status = hm.group(1) if hm else (m.group(3).strip() or None)
        if model or (status and "ok" in str(status).lower()):
            live[port] = dict(model=model, status=status)
    # 11-17: when all engines are down the card no longer fails outright — once SSH succeeds, keep parsing the TTS/SD
    # sections and emit an engine_down payload (engine dot turns yellow "secondary services online"; voice/image-gen state isn't lost on the card).
    tts, sd, gpu, engines = _laptop_services_parse(sec)
    merged_task = " · ".join(["engine down"] + _svc_task_bits(tts, sd))
    mode = _laptop_mode()
    embed: dict = dict(port=_EMBED_PORT, model=None, up=False, dim=_EMBED_DIM, uptime=None)
    for ln in sec.get("EMBED", []):
        m = re.match(r"^EH(.*)$", ln)
        if m and '"ok"' in m.group(1):
            embed["up"] = True
        m = re.match(r"^EM\|(.*)$", ln)
        if m:
            mm = re.search(r'"id":"([^"]+)"', m.group(1))
            if mm:
                embed["model"] = mm.group(1)
        m = re.match(r"^EU\|(\d+)\|(.*)$", ln)
        if m and m.group(1) != "0":
            embed["up"] = True
            embed["uptime"] = m.group(2) or None
    if mode != "swarm" and embed["up"]:
        # §2.9 revision (11-27 the project owner): non-swarm main slot = embedding service bge-m3@8310.
        # Embedding calls are not generation streams, so there's no tok/s rate (counting needs embed-serve /stats, TBD);
        # service.state='active' is a synthesized value from the port probe (daemon lives outside systemd, no unit).
        return dict(fail, up=True, status="ok", reason=None,
                    url=f"http://{_LAPTOP_HOST}:{_EMBED_PORT}", port=_EMBED_PORT,
                    engine="embed", model=embed["model"] or _EMBED_MODEL,
                    mode=mode, embed=embed,
                    engine_uptime=embed["uptime"],
                    service=dict(state="active", restarts=None, starts_24h=0),
                    speed_1m=None, speed_1h=None, speed_6h=None, speed_24h=None,
                    task=" · ".join(_svc_task_bits(tts, sd)),
                    tts=tts, sd15=sd, gpu=gpu or None, engines=engines,
                    ctx=None, np=None, quant=None, mtp=None, cmd=None)
    if not live:
        # 11-17 second fix: downReason() sees up===false/status==='unreachable' and hard-blocks the whole card shell as "offline",
        # so the card layer never gets a chance to render. A successful SSH probe = the "source" is healthy (engines idle,
        # secondary services running), so the payload is emitted in the source-online shape, with engine-down semantics
        # carried by the engine_down key (card-layer yellow dot + secondary-services core slot).
        # 11-17 the project owner added: engine-down also carries live gpu state and the running-engine list (TTS/image-gen GPU-occupying processes).
        # 11-27: daily-mode down slot main = embedding service (when offline it is the thing to check); swarm mode is still MoE@8123.
        off_port = _EMBED_PORT if mode != "swarm" else _LAPTOP_ENGINES[0]["port"]
        off_kind = "embed" if mode != "swarm" else _LAPTOP_ENGINES[0]["kind"]
        return dict(fail, engine_down=True, tts=tts, sd15=sd, task=merged_task,
                    gpu=gpu or None, engines=engines,
                    up=True, status="ok", reason=None,
                    mode=mode, embed=embed,
                    url=f"http://{_LAPTOP_HOST}:{off_port}",
                    port=off_port, engine=off_kind,
                    service=dict(state="standby", restarts=None, starts_24h=0),
                    speed_1m=None, speed_1h=None, speed_6h=None, speed_24h=None)
    engine = next((e for e in _LAPTOP_ENGINES if e["port"] in live), None)
    if engine is None:
        return fail
    port = engine["port"]
    url = f"http://{_LAPTOP_HOST}:{port}"

    cmd = unit = ""
    svc_state = svc_restarts = uptime_s = starts24 = None
    for ln in sec.get("CMD", []):
        m = re.match(r"^C(\d+):(.*)$", ln)
        if m and int(m.group(1)) == port:
            cmd = m.group(2).strip()
            break
    for ln in sec.get("UNIT", []):
        m = re.match(r"^U(\d+):(.*)$", ln)
        if m and int(m.group(1)) == port:
            unit = m.group(2).strip()
    for ln in sec.get("UNIT", []):
        m = re.match(r"^S(\d+)\|(.*)$", ln)
        if m and int(m.group(1)) == port:
            kv = dict(p.split("=", 1) for p in m.group(2).split(";") if "=" in p)
            svc_state = kv.get("ActiveState")
            r = kv.get("NRestarts", "")
            svc_restarts = int(r) if r.isdigit() else None
        m = re.match(r"^E(\d+)\|(.*)$", ln)
        if m and int(m.group(1)) == port:
            uptime_s = m.group(2).strip() or None
        m = re.match(r"^K(\d+)\|(.*)$", ln)
        if m and int(m.group(1)) == port and m.group(2).strip().isdigit():
            starts24 = int(m.group(2).strip())

    moelog = "\n".join(sec.get("MOELOG", []))
    cclog = "\n".join(sec.get("CCLOG", []))
    cc_age = None
    for ln in sec.get("CCMTIME", []):
        if ln.strip().isdigit():
            cc_age = max(0, int(time.time() - int(ln.strip())))
    moe_age = None
    for ln in sec.get("MOEMTIME", []):
        if ln.strip().isdigit():
            moe_age = max(0, int(time.time() - int(ln.strip())))

    speed_1m = speed_1h = None
    if engine["kind"] == "llama-moe":
        speed_1m, speed_1h = _llama_log_speed(moelog, moe_age)
    else:
        speed_1m, speed_1h = _llama_log_speed(cclog, cc_age)
    busy = bool(speed_1m and (speed_1m.get("req_done") or speed_1m.get("tps")))
    engine_task = engine["task"] if busy else None
    # 11-17: merge TTS/image-gen state into the task line (resident services displayed alongside the engine task)
    _svc = [engine_task]
    _svc.append("TTS synthesizing" if tts["active"]
                else "TTS idle" if tts["status"] != "offline" else "TTS offline")
    _svc.append("imggen generating" if sd["generating"]
                else "imggen idle" if sd["up"]
                else "imggen offline")
    merged_task = " · ".join(x for x in _svc if x)

    ctx = np_ = quant = None
    mtp = None
    mm = (re.search(r"(?:^| )-c (\d+)", cmd) or re.search(r"--max-context (\d+)", cmd)
          or re.search(r"--ctx-size (\d+)", cmd))
    if mm:
        ctx = int(mm.group(1))
    mp = (re.search(r"(?:^| )-np (\d+)", cmd) or re.search(r"--max-concurrency (\d+)", cmd)
          or re.search(r"--parallel (\d+)", cmd))
    if mp:
        np_ = int(mp.group(1))
    mq = re.search(r"(Q\d+[_A-Za-z0-9]*)\.gguf", cmd)
    if mq:
        quant = mq.group(1)
    elif engine["kind"] == "ninfer":
        mq = re.search(r"ptq(\d+)", cmd)
        quant = f"PTQ{mq.group(1)}" if mq else None
    if engine["kind"] == "ninfer":
        mtp = "nomtp" not in cmd and bool(re.search(r"MTP", cmd))
    elif "llama" in cmd:
        mtp = bool(re.search(r"draft-mtp|MTP", cmd))

    out = dict(
        up=True, url=url, port=port, engine=engine["kind"],
        status=live[port].get("status"), model=live[port].get("model"),
        mode=mode, embed=embed,
        service=None if not unit else dict(
            state=svc_state, restarts=svc_restarts, starts_24h=starts24),
        gpu=(collect_alienware() or {}).get("gpu"),
        engine_uptime=uptime_s,
        speed_1m=speed_1m, speed_1h=speed_1h,
        task=merged_task,
        tts=tts, sd15=sd, engines=engines,
        ctx=ctx, np=np_, quant=quant, mtp=mtp, cmd=cmd or None,
    )
    return out


def collect_qwen35_9b():
    return cached("qwen35_9b", REMOTE_TTL, _collect_qwen35_9b_raw)
def _todoist_token():
    return _env_value("TODOIST_API_TOKEN")


def _todoist_projects():
    """id -> project name (1-hour cache)."""
    def fetch():
        j = json.loads(urllib.request.urlopen(
            urllib.request.Request("https://api.todoist.com/api/v1/projects",
                                   headers={"Authorization": "Bearer " + _todoist_token()}),
            timeout=15).read().decode())
        return {p["id"]: p.get("name", "?") for p in j.get("results", [])}
    return cached("todoist_projects", 3600, fetch)


def collect_todoist():
    """Outreach collaboration tasks in Todoist (REST API)."""
    tok = _todoist_token()
    if not tok:
        return dict(ok=False, error="TODOIST_API_TOKEN not found")
    try:
        proj = _todoist_projects()
        req = urllib.request.Request(TODOIST_API, headers={"Authorization": "Bearer " + tok})
        with urllib.request.urlopen(req, timeout=15) as r:
            j = json.loads(r.read().decode())
        results = j.get("results", [])
        active = [t for t in results if not t.get("checked")]
        active.sort(key=lambda t: (t.get("priority") or 4,
                                   (t.get("due") or {}).get("date") if isinstance(t.get("due"), dict)
                                   else (t.get("due") or "9999")))
        items = []
        for t in active[:50]:
            due = t.get("due")
            items.append(dict(content=t.get("content"), priority=t.get("priority"),
                              project=proj.get(t.get("project_id"), t.get("project_name")),
                              due=due.get("date") if isinstance(due, dict) else due))
        return dict(ok=True, count=len(active), items=items)
    except Exception as e:  # noqa: BLE001
        return dict(ok=False, error=str(e)[:120])


def _collect_nas_raw():
    # Remote-script rules same as Alienware: no single quotes inside the outer single quotes; echo TAG "" $(...) prevents values sticking to the prefix
    script = (
        "uptime; cat /proc/loadavg; df -h 2>/dev/null; "
        "free -m | sed -n 2p; "
        "echo T \"\" $(cat /sys/class/thermal/thermal_zone*/temp 2>/dev/null); "
        "echo NET \"\" $(ls /sys/class/net 2>/dev/null) $(cat /sys/class/net/*/carrier 2>/dev/null)"
    )
    rc, out, err = sh(
        f"timeout 8 ssh -o ConnectTimeout=5 -o BatchMode=yes {NAS_SSH} '{script}'", timeout=10)
    if rc != 0:
        return dict(up=False, reason=(err.strip().splitlines() or ["unreachable"])[0][:80])
    d = dict(up=True, uptime=None, load=None, cpu_temp=None, mem=None,
             disks=[], net={}, volumes=[])
    seen = set()
    for l in out.splitlines():
        if not l.strip() or l.startswith("Filesystem"):
            continue
        p = l.split()
        if not d["uptime"] and (" up " in l or l.startswith("up ")):
            d["uptime"] = l.strip()
            continue
        if not d["load"] and re.match(r"^\d", l) and len(p) >= 3:
            d["load"] = p[:3]
            continue
        if p and p[0] == "Mem:" and len(p) >= 3:
            d["mem"] = (p[1] + "M", p[2] + "M")
            continue
        if p and p[0] == "T" and len(p) >= 2:
            try:
                d["cpu_temp"] = int(p[1]) / 1000
            except ValueError:
                pass
            continue
        if p and p[0] == "NET" and len(p) >= 3:
            half = (len(p) - 1) // 2
            for i in range(half):
                name = p[1 + i]
                if name in ("lo", "docker0") or name.startswith("veth"):
                    continue
                d["net"][name] = "up" if p[1 + half + i] == "1" else "down"
            continue
        if len(p) >= 6 and (p[0].startswith("/dev/") or p[0] == "rootfs"):
            # df -h is 6 columns: dev size used avail pct target (pct is at p[4]!)
            if ".@" in l:
                continue
            key = (p[1], p[2], p[4])
            if key in seen:
                continue
            seen.add(key)
            d["disks"].append(dict(dev=p[0], target=p[-1], size=p[1],
                                   used=p[2], pct=p[4]))
    d["uptime"] = d["uptime"] or "?"
    d["load"] = d["load"] or ["?", "?", "?"]
    # volume state: read from the cache pulled by the background thread (~20min) via the admin API
    try:
        jv = json.load(open(NAS_VOLUME_CACHE))
        raw = jv.get("volumes", [])
        if isinstance(raw, dict):  # API double wrapping: result.volumes
            raw = raw.get("volumes", [])
        def _human(b):
            try:
                b = float(b)
                for u in ("B", "K", "M", "G", "T", "P"):
                    if b < 1024 or u == "P":
                        return (f"{b:.0f}" if u == "B" else f"{b:.1f}") + u
                    b /= 1024
            except (TypeError, ValueError):
                return "?"
        d["volumes"] = [dict(name=v.get("name") or f"volume{v.get('vid', '?')}",
                             level=v.get("level", "?"), state=v.get("state", "?"),
                             fstype=v.get("fstype", "?"),
                             used=_human(v.get("used")), cap=_human(v.get("capacity")))
                        for v in raw if isinstance(v, dict)][:10]
        d["volumes_ts"] = jv.get("ts")
    except Exception:  # noqa: BLE001
        pass
    return d


def read_nas_smart():
    try:
        return json.load(open(NAS_SMART_CACHE))
    except Exception:
        return None


def collect_nas():
    """NAS card entry: 30s cache (SSH probing throttled by TTL — 11-02 ②)."""
    return cached("nas", REMOTE_TTL, _collect_nas_raw)


def nas_smart_loop():
    """Background: every ~20min, log in to the NAS admin API and pull SMART. Single-session mutex; data usable only after waiting 190s post-login."""
    while True:
        try:
            pw = open(NAS_PW_FILE).read().strip()
            data = urllib.parse.urlencode(
                {"account": os.environ.get("DASH_NAS_ACCOUNT", "admin"), "password": pw, "stay": "yes"}).encode()
            req = urllib.request.Request(NAS_API + "/login.cgi?act=login", data=data)
            with urllib.request.urlopen(req, timeout=30) as r:
                sid = json.loads(r.read().decode()).get("sid")
            if sid:
                time.sleep(190)
                url = f"{NAS_API}/storageManager/disk_smart.cgi?act=list&sid={sid}&_dc={int(time.time()*1000)}"
                with urllib.request.urlopen(url, timeout=30) as r:
                    j = json.loads(r.read().decode())
                os.makedirs(os.path.dirname(NAS_SMART_CACHE), exist_ok=True)
                json.dump({"ts": now_str(), "disks": j.get("result", j)},
                          open(NAS_SMART_CACHE, "w"))
                # same session: fetch volume state too (volume.cgi?act=list)
                try:
                    url_v = f"{NAS_API}/storageManager/volume.cgi?act=list&sid={sid}&_dc={int(time.time()*1000)}"
                    with urllib.request.urlopen(url_v, timeout=30) as r:
                        jv = json.loads(r.read().decode())
                    json.dump({"ts": now_str(), "volumes": jv.get("result", jv)},
                              open(NAS_VOLUME_CACHE, "w"))
                except Exception as e:  # noqa: BLE001
                    json.dump({"ts": now_str(), "error": str(e)[:120]},
                              open(NAS_VOLUME_CACHE, "w"))
        except Exception as e:
            json.dump({"ts": now_str(), "error": str(e)[:120]},
                      open(NAS_SMART_CACHE, "w"))
        time.sleep(max(0, NAS_SMART_INTERVAL - 190))


def _collect_alienware_raw():
    # Remote-script notes: no single quotes inside the outer single quotes (grep patterns use double quotes);
    # no awk $ expansion (§9 pitfall 2); BAT/NET lines are read directly via glob, no shell variables
    script = (
        "uptime -p; cat /proc/loadavg; "
        "nvidia-smi --query-gpu=temperature.gpu,utilization.gpu,power.draw,"
        "memory.used,memory.total --format=csv,noheader 2>/dev/null; "
        # prefix + empty string: avoids $() values sticking to the prefix (no outer quotes → newlines collapse to spaces automatically)
        "echo BAT \"\" $(cat /sys/class/power_supply/BAT*/capacity 2>/dev/null) "
        "$(cat /sys/class/power_supply/BAT*/status 2>/dev/null) "
        "$(cat /sys/class/power_supply/BAT*/health 2>/dev/null); "
        "echo NET \"\" $(ls /sys/class/net 2>/dev/null) $(cat /sys/class/net/*/carrier 2>/dev/null); "
        "free -h | sed -n 2p; "
        "df -h --output=source,size,used,pcent,target -x tmpfs -x devtmpfs -x efivarfs 2>/dev/null | sed 1d; "
        "sensors 2>/dev/null | grep -E \"CPU Fan|Video Fan|^CPU:|Composite\""
    )
    cmd = f"timeout 12 ssh -o ConnectTimeout=5 -o BatchMode=yes {ALIENWARE_SSH} '{script}'"
    rc, out, err = -1, "", ""
    for attempt in (1, 2):
        rc, out, err = sh(cmd, timeout=14)
        if rc == -1 and attempt == 1:
            time.sleep(3)  # after wake, the sshd handshake may take >8s — retry once
            continue
        break
    if rc != 0:
        return dict(up=False, reason="tailnet offline")
    lines = [l for l in out.splitlines() if l.strip()]
    d = dict(up=True, uptime=lines[0] if lines else "?",
             load=lines[1].split()[:3] if len(lines) > 1 else ["?"] * 3,
             gpu=None, mem=None, batt=None, net={}, disks=[],
             cpu_temp=None, fan_cpu=None, fan_gpu=None, nvme_temp=None)
    for l in lines[2:]:
        p = l.split()
        if d["gpu"] is None and "," in l and any(w in l for w in ("MiB", "%")):
            q = [x.strip() for x in l.split(",")]
            if len(q) >= 5:
                d["gpu"] = dict(temp=float(q[0]), util=float(q[1].split()[0]),
                                power=float(q[2].split()[0]),
                                vram_used=float(q[3].split()[0]),
                                vram_total=float(q[4].split()[0]))
        elif l.startswith("BAT") and len(p) >= 4:
            d["batt"] = dict(cap=p[1].rstrip("%"), status=p[2], health=p[3])
        elif l.startswith("NET") and len(p) >= 3:
            # NET <iface x N> <carrier x N> — two equal-length groups (same-order ls/glob)
            half = (len(p) - 1) // 2
            for i in range(half):
                name = p[1 + i]
                if name in ("lo", "docker0", "tailscale0") or name.startswith("veth"):
                    continue
                d["net"][name] = "up" if p[1 + half + i] == "1" else "down"
        elif len(p) == 7 and "Gi" in p[1]:
            d["mem"] = (p[1], p[2])
        elif len(p) >= 5 and p[0].startswith("/dev"):
            d["disks"].append(dict(dev=p[0], target=p[-1], size=p[1],
                                   used=p[2], pct=p[3]))
        else:
            m = re.search(r"(CPU Fan|Video Fan):\s+(\d+)\s*RPM", l)
            if m:
                k = "fan_cpu" if m.group(1) == "CPU Fan" else "fan_gpu"
                d[k] = int(m.group(2))
                continue
            m = re.match(r"^CPU:\s+\+([\d.]+)°C", l)
            if m:
                d["cpu_temp"] = float(m.group(1))
                continue
            m = re.match(r"^Composite:\s+\+([\d.]+)°C", l)
            if m:
                d["nvme_temp"] = float(m.group(1))
    return d


def collect_alienware():
    """Alienware card entry: 30s cache (laptop SSH probing throttled by TTL — 11-02 ②)."""
    return cached("alienware", REMOTE_TTL, _collect_alienware_raw)


# ---------------------------------------------------------------- GPT real usage
# The old Codex card's "5h window used %" only reflected local Codex CLI sessions (snapshots often stale → 0%).
# This block adds GPT's (openai-codex / gpt-5.6-luna) real token usage:
#   the session_model_usage table from local state.db + the remote usage host's state.db (read over SSH),
#   basis = input_tokens+output_tokens, allocated to sessions [first_seen,last_seen] by overlap ratio with the
#   rolling window [now-win, now]. Two windows: 5h/7d. Zero direct OpenAI API calls (§2.4 zero network → SSH).
REMOTE_SSH = os.environ.get("DASH_REMOTE_SSH", "demo-user@192.0.2.50")            # Remote usage host (read-only, over SSH)
REMOTE_STATE_DB = os.environ.get("DASH_REMOTE_STATE_DB", "/var/lib/dashboard-example/state.db")
_GPT_WINS = [("5h", 300), ("7d", 7 * 24 * 3600)]


def _gpt_local(now):
    """Local state.db GPT rolling-window tokens (in+out). Returns {5h:{tokens,last},7d:{tokens,last}}."""
    out = {}
    try:
        con = sqlite3.connect(f"file:{STATE_DB}?mode=ro", uri=True, timeout=5)
        rows = con.execute(
            "select first_seen, last_seen, input_tokens + output_tokens t "
            "from session_model_usage "
            "where lower(model) like '%gpt%' or lower(model) like '%codex%'"
        ).fetchall()
        con.close()
    except Exception:
        return out
    for name, mins in _GPT_WINS:
        lo = now - mins * 60
        tot = 0.0; last = 0
        for f, l, t in rows:
            if l is None or t is None:
                continue
            dur = max(l - f, 60)
            ov = min(l, now) - max(f, lo)
            if ov > 0:
                tot += t * (ov / dur)
            if l:
                last = max(last, l)
        out[name] = dict(tokens=tot, last=last)
    return out


def _gpt_remote(now):
    """Read the remote usage host's state.db GPT rolling-window tokens over SSH (base64+stdin pipe, no sqlite3 CLI needed).
    Returns {5h:{tokens,last},7d:{tokens,last}}; {} on failure/offline."""
    import base64
    import subprocess
    script = """
import sqlite3, time, json, sys
try:
    con = sqlite3.connect(REMOTE_STATE_DB)
    rows = con.execute(
        "select first_seen, last_seen, input_tokens + output_tokens t "
        "from session_model_usage "
        "where lower(model) like '%gpt%' or lower(model) like '%codex%'"
    ).fetchall()
except Exception as e:
    sys.stdout.write(str(e)); sys.exit(1)
now = time.time()
out = {}
for name, mins in [('5h', 300), ('7d', 7 * 24 * 3600)]:
    lo = now - mins * 60
    tot = 0.0; last = 0
    for f, l, t in rows:
        if l is None or t is None:
            continue
        dur = max(l - f, 60)
        ov = min(l, now) - max(f, lo)
        if ov > 0:
            tot += t * (ov / dur)
        last = max(last, l)
    out[name] = dict(tokens=tot, last=last)
sys.stdout.write(json.dumps(out))
"""
    b64 = base64.b64encode(script.encode("utf-8")).decode("ascii")
    cmd = f'ssh -o BatchMode=yes -o ConnectTimeout=8 {REMOTE_SSH} "base64 -d | python3"'
    try:
        r = subprocess.run(cmd, shell=True, input=b64.encode("ascii"),
                           capture_output=True, timeout=20)
    except subprocess.TimeoutExpired:
        return {}
    if r.returncode != 0:
        return {}
    try:
        d = json.loads(r.stdout.decode().strip())
    except Exception:
        return {}
    return d


def _collect_gpt_usage_raw():
    """Merge local + remote GPT usage; returns a service-ready dict."""
    now = time.time()
    local = _gpt_local(now)
    remote = _gpt_remote(now)

    def _t(name):
        la = (local.get(name) or {}).get("tokens") or 0
        lb = (remote.get(name) or {}).get("tokens") or 0
        return la + lb

    def _last(src):
        return src.get("5h", {}).get("last") or src.get("7d", {}).get("last") or 0

    return dict(
        tokens_5h=_t("5h"),
        tokens_7d=_t("7d"),
        local_5h=(local.get("5h") or {}).get("tokens"),
        local_7d=(local.get("7d") or {}).get("tokens"),
        remote_5h=(remote.get("5h") or {}).get("tokens"),
        remote_7d=(remote.get("7d") or {}).get("tokens"),
        last_local=_last(local),
        last_remote=_last(remote),
    )


def collect_gpt_usage():
    """Return the cached (30s) GPT usage dict; no repeat SSH to the remote host within 30s."""
    return cached("gpt_usage", 30, _collect_gpt_usage_raw)


# Public builds do not read subscription credentials or contact private quota APIs.
def collect_codex():
    return {"up": False, "reason": "Subscription quota is not collected by this build"}


def collect_claude():
    return {"up": False, "reason": "Subscription quota is not collected by this build"}


def collect_printer():
    """HP ENVY 4520: ping reachability + CUPS queue state + queued job count."""
    rc, _, _ = sh(f"ping -c1 -W2 {PRINTER_IP} >/dev/null 2>&1", timeout=6)
    if rc != 0:
        return dict(up=False, reason=f"ping failed ({PRINTER_IP})")
    rc, out, _ = sh("systemctl is-active cups 2>/dev/null", timeout=5)
    cups = out.strip() if rc == 0 else "unknown"
    rc, out, _ = sh("lpstat -p 2>/dev/null", timeout=10)
    state, since = None, None
    for l in out.splitlines():
        if PRINTER_NAME not in l:
            continue
        low = l.lower()
        if "is idle" in low or "accepting requests" in low:
            state = "idle"
        elif "is printing" in low:
            state = "printing"
        elif "disabled" in low:
            state = "disabled"
        elif "stopped" in low:
            state = "stopped"
        elif "paused" in low:
            state = "paused"
        m = re.search(r"since (.+)$", l)
        if m:
            since = m.group(1).strip()
        break
    rc, out, _ = sh(f"lpstat -o {PRINTER_NAME} 2>/dev/null | grep -c {PRINTER_NAME}", timeout=10)
    jobs = int(out.strip()) if out.strip().isdigit() else None
    return dict(up=True, ip=PRINTER_IP, cups=cups, state=state or "unknown",
                since=since, jobs=jobs)


def collect_tailnet():
    rc, out, _ = sh("timeout 5 tailscale status 2>/dev/null", timeout=10)
    dev = []
    if rc == 0:
        for line in out.splitlines()[1:]:
            p = line.split()
            if len(p) >= 5 and p[0].startswith("100."):
                if p[4].startswith("offline"):
                    seen = " ".join(p[4:])
                elif p[4].startswith("-"):
                    seen = ""
                else:
                    seen = p[4].rstrip(";")
                dev.append(dict(ip=p[0], name=p[1], os=p[3], lastseen=seen))
    return dev


def collect_todo():
    try:
        txt = open(TODO_FILE, errors="ignore").read()
    except OSError:
        return []
    items = []
    for m in re.finditer(r"^## (\d+)\. (.+?)\n(.*?)(?=^## |\Z)", txt, re.M | re.S):
        title, body = m.group(2), m.group(3)
        sm = re.search(r"\*\*Status:\*\*(.+)$", body, re.M)
        pm = re.search(r"\*\*Priority:\*\*(.+)$", body, re.M)
        items.append(dict(num=m.group(1), title=title.strip(),
                          status=sm.group(1).strip() if sm else "⏳ Pending",
                          priority=pm.group(1).strip() if pm else ""))
    return items


def collect_cron():
    try:
        j = json.load(open(CRON_JOBS))
        jobs = j.get("jobs", [])
    except Exception:
        return []
    last = {}
    try:
        c = sqlite3.connect(f"file:{CRON_EXEC}?mode=ro", uri=True)
        for job_id, status, ts in c.execute(
                "select job_id, status, started_at from executions e "
                "where started_at = (select max(started_at) from executions where job_id = e.job_id)"):
            last[job_id] = (status, ts)
    except Exception:
        pass
    out = []
    for job in jobs:
        st, ts = last.get(job.get("id"), (None, None))
        out.append(dict(name=job.get("name", "?"),
                        sched=(job.get("schedule") or {}).get("display", "?"),
                        enabled=bool(job.get("enabled")),
                        last=st, last_ts=ts,
                        next_=job.get("next_run_at") or "—"))
    out.sort(key=lambda x: (not x["enabled"], x["next_"] or "9999"))
    return out


# ---------------------------------------------------------------- inference mode (11-18 Hermes card mode-switch UI)
#
# Mode = the two tiers of the local engine switch script (daily/swarm, settled 11-19;
# ground truth = ~/agent-tools/LOCAL-MODELS.md). Detection basis = live ports/models; switching = a subprocess running
# `apply`; progress is judged jointly by the ~/agent-tools/.engine-maintenance marker (while the script holds it) and subprocess state.

SWITCH_SH = os.environ.get("DASH_MODE_SWITCH_SCRIPT", os.path.expanduser("~/agent-tools/switch-inference-mode.sh"))
MAINT_MARKER = os.path.expanduser("~/agent-tools/.engine-maintenance")
MODE_LOG_DIR = "/tmp"
_MODE_LOCK = threading.Lock()
_MODE_CACHE: dict = {}
_MODE_CACHE_T = [0.0]
_switch_proc: "subprocess.Popen | None" = None
_switch_info: dict = {}

INFERENCE_MODES = [
    dict(id="daily", label="daily",
         line="3090 Strata Gyro-S@8080 main brain + compression + full Hindsight chain + 3070 bge-m3@8310/reranker@8311 resident, multimedia on demand",
         desc="daily tier (11-19 decision, replaces the old four modes). Gyro-S TQ1_0 131K window x2 slots, vision loaded elastically;"
              "TTS/CCORE start on use, shut down after; rollback engine swift-iq3_xxs."),
    dict(id="swarm", label="Swarm",
         line="3090 Bonsai27B@8090 main brain + Hindsight + 3070 Qwen3.6-35B MoE@8123 subagents (ncmoe36 · single route), multimedia yields",
         desc="coding/swarm tier: Bonsai PTQ1 strong concurrency, smart and fast, lower accuracy needs repeated correction; subagent coding runs on the laptop,"
              "RSS ~13G is mutually exclusive with TTS/CCORE; bge-m3 stays resident."),
]
_MODE_IDS = {m["id"] for m in INFERENCE_MODES}


def _port_listening(port: int) -> bool:
    rc, out, _ = sh(f"ss -tln 2>/dev/null | grep -E ':{port}\\s'", timeout=4)
    return rc == 0 and bool(out.strip())


def _model_on(port: int) -> str:
    """Read /v1/models. Prefers 127.0.0.1; since 11-18 socat-type engines bind only the tailnet port,
    so fall back to retrying once against the local tailnet IP."""
    for host in ("127.0.0.1", os.environ.get("DASH_LOCAL_TAILNET_IP", "192.0.2.10")):
        try:
            req = urllib.request.Request(f"http://{host}:{port}/v1/models")
            req.add_header("User-Agent", "home-dashboard/1.0")
            with urllib.request.urlopen(req, timeout=4) as r:
                d = json.loads(r.read().decode("utf-8", "replace"))
            return ",".join(m.get("id", "") for m in d.get("data", []))
        except Exception:  # noqa: BLE001
            continue
    return ""


def _marker_active() -> bool:
    try:
        return (time.time() - os.path.getmtime(MAINT_MARKER)) / 60.0 <= 25
    except OSError:
        return False


def detect_inference_mode() -> str:
    """Detect the current mode from live state (11-19 two tiers, ~/agent-tools/LOCAL-MODELS.md): 8080 listening → daily;
    8090 serving bonsai → swarm; marker present → switching. The old 8124/GSQ probes were removed with retirement."""
    if is_switching():
        return "switching"
    if _port_listening(8080):
        return "daily"
    mid = _model_on(8090).lower()
    if "bonsai" in mid:
        return "swarm"
    return "unknown"


def is_switching() -> bool:
    if _switch_proc is not None and _switch_proc.poll() is None:
        return True
    if _marker_active():
        return True
    rc, out, _ = sh("pgrep -f '[s]witch-inference-mode' 2>/dev/null", timeout=3)
    return rc == 0 and bool(out.strip())


def mode_status() -> dict:
    with _MODE_LOCK:
        if time.time() - _MODE_CACHE_T[0] > 8:
            try:
                cur = detect_inference_mode()
            except Exception as e:  # noqa: BLE001
                cur = "unknown"
                _MODE_CACHE["error"] = str(e)[:120]
            _MODE_CACHE.update(dict(current=cur,
                                    switching=is_switching(),
                                    log=_switch_info.get("log"),
                                    last=_switch_info.get("last")))
            _MODE_CACHE_T[0] = time.time()
        return dict(_MODE_CACHE, ts=now_str(), modes=INFERENCE_MODES)


def switch_inference_mode(mode: str) -> dict:
    """Ignition = run switch-inference-mode.sh <mode> apply in the background. Doesn't wait for completion;
    the 45s grace period, shutdown, startup, and routing writes are all handled by the script itself (skill red line: the frontend must never bypass the script)."""
    global _switch_proc, _switch_info
    if mode not in _MODE_IDS:
        return dict(ok=False, error=f"unknown mode {mode!r}")
    if is_switching():
        return dict(ok=False, error="a switch is already running; wait for it to land before clicking again")
    ts = time.strftime("%H%M%S")
    log = f"{MODE_LOG_DIR}/mode-switch-{ts}.log"
    try:
        fh = open(log, "ab")
        with _MODE_LOCK:
            _switch_proc = subprocess.Popen(
                [SWITCH_SH, mode, "apply"], stdout=fh, stderr=subprocess.STDOUT,
                start_new_session=True)
            _switch_info = dict(log=log, mode=mode, started=time.time())
        return dict(ok=True, mode=mode, pid=_switch_proc.pid, log=log)
    except Exception as e:  # noqa: BLE001
        return dict(ok=False, error=str(e)[:160])
