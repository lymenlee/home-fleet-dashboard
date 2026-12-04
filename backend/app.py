#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""home-dashboard backend — FastAPI JSON API (port 8790)

Access control: IP allowlist middleware — loopback + Tailscale private network
(100.64.0.0/10) + the TV static-IP exception (configurable via DASH_TV_IP, L1
TV-wall plan A). All data sources and caching logic live in collector.py; this
file only handles routing.
Startup: uvicorn app:app --host 0.0.0.0 --port 8790
      (systemd user service: home-dashboard-backend.service)
"""
import ipaddress
import json
import os
import threading
import time
from concurrent.futures import wait as futures_wait
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel

import collector

app = FastAPI(title="home-dashboard", version="0.1")

_START = time.time()

# The public build defaults to a synthetic snapshot. Opt in to live collection;
# mixing the two would make demo readings indistinguishable from real ones.
_MODE = os.environ.get("DASH_MODE", "demo")
if _MODE not in {"demo", "live"}:
    raise ValueError("DASH_MODE must be 'demo' or 'live'")
_DEMO = _MODE == "demo"
_SAMPLE = Path(__file__).resolve().parents[1] / "data" / "sample-snapshot.json"

# Production frontend build (frontend/dist, Vite build). A catch-all route was chosen
# over StaticFiles(html=True): html=True only falls back for files that exist, so SPA
# routes like /wall would 404; the catch-all explicitly checks for a real file inside
# dist first, then falls back to index.html, while /api/* routes keep priority (they
# are registered first).
# Invalidation condition: if the frontend moves to multi-entry/sub-app deployment, this
# single fallback must be reworked.
FRONTEND_DIST = (Path(__file__).resolve().parent.parent / "frontend" / "dist").resolve()

# Plan A (TV wall) exception: Samsung smart TV, fixed/reserved address.
# If the TV switches to DHCP and gets a new address, update this accordingly
# (see REQUIREMENTS §8.5).
# The TV has a DHCP reservation on the router; its fixed IP comes from DASH_TV_IP.
_TV_IP = os.environ.get("DASH_TV_IP") if not _DEMO else None
_TV_LAN = {ipaddress.ip_address(_TV_IP)} if _TV_IP else set()


def _is_allowed(ip: str) -> bool:
    try:
        a = ipaddress.ip_address(ip)
    except ValueError:
        return False
    if a.is_loopback:
        return True
    if a.version == 6 and a.ipv4_mapped:
        return _is_allowed(str(a.ipv4_mapped))
    if a in _TV_LAN:
        return True
    return a in ipaddress.ip_network("100.64.0.0/10")


@app.middleware("http")
async def allowlist(req: Request, call_next):
    if not _is_allowed(req.client.host):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    path = req.url.path.rstrip("/")
    if _DEMO and path.startswith("/api/") and (
        req.method != "GET" or path not in {"/api/all", "/api/health"}
    ):
        return JSONResponse({"error": "not available in demo mode"}, status_code=404)
    return await call_next(req)


# ------------------------------------------------------------------ routes

@app.get("/api/health")
def health():
    return {"ok": True, "ts": collector.now_str(), "uptime_s": round(time.time() - _START)}


@app.get("/api/all")
def all_data():
    """Full snapshot: the frontend's primary endpoint. 11 sources collected in parallel
    (11-02 ①, sharing collector.POOL); the whole bundle is bounded at 30s. Per-source
    fault-tolerance semantics unchanged — a single source error/timeout returns its fail
    fallback without dragging down the overall response."""
    if _DEMO:
        return dict(json.loads(_SAMPLE.read_text(encoding="utf-8")), demo=True)
    sources = (
        ("omen", collector.collect_omen, dict(status="error")),
        ("nas", collector.collect_nas, dict(up=False, reason="collection error")),
        ("alienware", collector.collect_alienware, dict(up=False, reason="collection error")),
        ("codex", collector.collect_codex, dict(up=False, reason="collection error")),
        ("printer", collector.collect_printer, dict(up=False, reason="collection error")),
        ("claude", collector.collect_claude, dict(up=False, reason="collection error")),
        ("hermes", collector.collect_hermes, dict(gateway="unknown", version="?")),
        ("ninfer", collector.collect_ninfer, None),
        ("qwen35_9b", collector.collect_qwen35_9b, None),
        ("todo", collector.collect_todo, []),
        ("todoist", collector.collect_todoist, dict(ok=False, error="collection error")),
        ("cron", collector.collect_cron, []),
    )
    futs = {key: collector.POOL.submit(fn) for key, fn, _ in sources}
    futures_wait(set(futs.values()), timeout=30)  # whole-bundle deadline: each source's internal timeout caps at ≤31s, normally far below this
    out = {}
    for key, _fn, fail in sources:
        fut = futs[key]
        if fut.done() and not fut.cancelled():
            try:
                out[key] = fut.result()
            except Exception as e:  # noqa: BLE001 — a single source failure must not drag down the whole response
                # Fallback shape matches the frontend contract (types.ts): dict sources keep their own fail shape; list/ninfer sources return the Down shape
                out[key] = dict(fail, error=str(e)[:120]) if isinstance(fail, dict) \
                    else dict(up=False, status="unreachable", reason=str(e)[:120])
        else:
            fut.cancel()  # queued-but-unstarted futures can be cancelled; already-running ones resolve via their own in-source timeout
            out[key] = dict(fail, error="collection timeout (30s)") if isinstance(fail, dict) \
                else dict(up=False, status="unreachable", reason="collection timeout (30s)")
    out["nas_smart"] = collector.read_nas_smart()
    out["ts"] = collector.now_str()
    return out


@app.get("/api/devices/{name}")
def device(name: str):
    fns = {
        "omen": collector.collect_omen,
        "nas": lambda: dict(collector.collect_nas(), smart=collector.read_nas_smart()),
        "alienware": collector.collect_alienware,
        "codex": collector.collect_codex,
        "printer": collector.collect_printer,
    }
    if name not in fns:
        return JSONResponse({"error": f"unknown device {name}"}, status_code=404)
    try:
        return fns[name]()
    except Exception as e:  # noqa: BLE001
        return JSONResponse({"error": str(e)[:120]}, status_code=502)


@app.get("/api/network/tailscale")
def tailscale():
    return {"devices": collector.collect_tailnet()}


@app.get("/api/hermes")
def hermes():
    return collector.collect_hermes()


@app.get("/api/models/{name}")
def model(name: str):
    fns = {"ninfer": collector.collect_ninfer, "qwen35_9b": collector.collect_qwen35_9b}
    if name not in fns:
        return JSONResponse({"error": f"unknown model {name}"}, status_code=404)
    try:
        return fns[name]()
    except Exception as e:  # noqa: BLE001
        return JSONResponse({"error": str(e)[:120]}, status_code=502)


@app.get("/api/engine/live")
def engine_live():
    """Fast poll for the desktop engine card (§2.8 11-27): /metrics live block + config
    read + nvidia-smi, with no journalctl/task detection (the batch bundle handles
    task/consolidation). If no Strata engine is present → 503."""
    try:
        d = collector.collect_engine_live()
    except Exception as e:  # noqa: BLE001
        return JSONResponse({"error": str(e)[:120]}, status_code=502)
    if d is None:
        return JSONResponse({"error": "engine live unavailable"}, status_code=503)
    return d


@app.get("/api/todoist")
def todoist():
    return collector.collect_todoist()


@app.get("/api/todo")
def todo():
    return {"items": collector.collect_todo()}


@app.get("/api/cron")
def cron():
    return {"jobs": collector.collect_cron()}


# ------------------------------------------------- inference mode switching (11-18 the project owner)
# GET is read-only live status; POST triggers switch-inference-mode.sh apply (the allowlist
# middleware already restricts access to loopback/tailnet/TV IPs; switching stops the engine
# currently being served — the UI provides its own second confirmation).

class ModeSwitchReq(BaseModel):
    mode: str


@app.get("/api/mode")
def mode():
    return collector.mode_status()


@app.post("/api/mode/switch")
def mode_switch(req: ModeSwitchReq):
    return collector.switch_inference_mode(req.mode)


# ------------------------------------------------------------------ static (frontend dist + SPA fallback)

@app.get("/{full_path:path}")
def spa(full_path: str):
    """Non-/api paths: serve the real file found in dist (assets etc.), otherwise fall back to index.html."""
    if full_path.startswith("api/"):  # unknown API paths keep a JSON 404, no HTML fallback
        return JSONResponse({"error": "not found"}, status_code=404)
    if full_path:
        p = (FRONTEND_DIST / full_path).resolve()
        if p.is_file() and str(p).startswith(str(FRONTEND_DIST)):
            # 10-30: TV (Tizen 4.0) caching pitfall — index.html has no version marker, so it gets cached → the old bundle reloads repeatedly (found while debugging the trimStart black screen). Hashed assets (/assets/*) are content-addressed and safe to cache long; everything else (index.html, webgl-test.html and other unhashed files) is always no-cache to force revalidation.
            cc = "max-age=31536000, immutable" if full_path.startswith("assets/") else "no-cache"
            return FileResponse(p, headers={"Cache-Control": cc})
    idx = FRONTEND_DIST / "index.html"
    if idx.is_file():
        return FileResponse(idx, headers={"Cache-Control": "no-cache"})
    return JSONResponse({"error": "frontend not built (frontend/dist missing)"}, status_code=404)


# ------------------------------------------------------------------ startup

@app.on_event("startup")
def _start_background():
    if _DEMO:
        return
    threading.Thread(target=collector.nas_smart_loop, daemon=True,
                     name="nas-smart").start()
    print("home-dashboard backend up; nas-smart thread started", flush=True)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8790)
