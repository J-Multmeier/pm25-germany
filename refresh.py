#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Refresh PM2.5/PM10 data for the Feinstaub-Map Deutschland static site.

Source: UBA Air Data API v4 (https://luftdaten.umweltbundesamt.de/api/air-data/v4)
  - no API key required
  - license: Datenlizenz Deutschland – Namensnennung – 2.0 (dl-de-by-2.0) / § 12a EGovG
  - attribution: "Umweltbundesamt mit Daten der Messnetze der Länder und des Bundes"

The API serves ONE station per request and only hourly averages (1SMW scope).
Current-year values are provisional and may contain gaps.

Modes:
  - sweep (first run, then at most every 20 h): query ALL active stations to
    discover which ones measure PM10 (component 1) / PM2.5 (component 9).
  - incremental (every run afterwards): query only known PM stations.

Outputs (static JSON consumed by site/js/app.js):
  site/data/stations.json  – all active stations + coordinates + PM flags
  site/data/history.json   – rolling window of hourly frames (default 78 h)

State:   state/state.json
Logs:    logs/refresh.log, logs/freshness.jsonl
Lock:    state/refresh.lock (concurrent runs skip instead of overlapping)
"""
import argparse
import fcntl
import json
import os
import random
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta

BASE = "https://luftdaten.umweltbundesamt.de/api/air-data/v4"
HERE = os.path.dirname(os.path.abspath(__file__))
STATE_DIR = os.path.join(HERE, "state")
STATE = os.path.join(STATE_DIR, "state.json")
LOCK = os.path.join(STATE_DIR, "refresh.lock")
DATA_DIR = os.path.join(HERE, "site", "data")
STATIONS_OUT = os.path.join(DATA_DIR, "stations.json")
HISTORY_OUT = os.path.join(DATA_DIR, "history.json")
LOG_DIR = os.path.join(HERE, "logs")
LOG = os.path.join(LOG_DIR, "refresh.log")
FRESH = os.path.join(LOG_DIR, "freshness.jsonl")

WORKERS = 5          # polite concurrency; no documented rate limit on the API
TIMEOUT = 30
RETRIES = 2
WINDOW_HOURS = 78    # slider window (~3.25 days)
SWEEP_MAX_AGE_H = 20 # full station rediscovery at most every 20 h
COMP_PM10, COMP_PM25 = 1, 9
UA = "pm25-germany-static-map/1.0 (personal open-data project)"


def log(msg):
    line = "%s %s" % (datetime.now().strftime("%Y-%m-%d %H:%M:%S"), msg)
    print(line, flush=True)
    try:
        os.makedirs(LOG_DIR, exist_ok=True)
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def get_json(path, params=None):
    url = BASE + path
    if params:
        url += "?" + urllib.parse.urlencode(params)
    last_err = None
    for attempt in range(RETRIES + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                return json.load(resp)
        except urllib.error.HTTPError as e:
            last_err = e
            if e.code == 404:
                return None
            if e.code == 429:
                time.sleep(30)
            elif 500 <= e.code < 600:
                time.sleep(2 * (attempt + 1))
            else:
                raise
        except (urllib.error.URLError, OSError, ValueError) as e:
            last_err = e
            time.sleep(2 * (attempt + 1))
    raise last_err


def atomic_write(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path)


def fetch_stations():
    d = get_json("/stations/json")
    out, id2code = {}, {}
    for row in (d.get("data") or {}).values():
        code = row[1]
        out[code] = {
            "id": row[0], "code": code, "name": row[2], "city": row[3],
            "active_from": row[5], "active_to": row[6],
            "lon": float(row[7]), "lat": float(row[8]),
            "network": row[12], "network_name": row[13], "type": row[16],
        }
        id2code[str(row[0])] = code
    return out, id2code


def fetch_station_hours(code, date_from, date_to, id2code):
    time.sleep(random.uniform(0.0, 0.15))  # jitter, be polite
    d = get_json("/airquality/json", {
        "station": code, "date_from": date_from, "date_to": date_to,
        "time_from": 1, "time_to": 24,
    })
    rows = {}
    if not d:
        return rows
    for sid, hours in (d.get("data") or {}).items():
        c = id2code.get(str(sid), code)
        for hk, row in hours.items():
            # row = [end-ts, LQI, incomplete-flag, [compId, conc, idx, yval], ...]
            pm10 = pm25 = None
            for t in row[3:]:
                if t[0] == COMP_PM10:
                    pm10 = t[1]
                elif t[0] == COMP_PM25:
                    pm25 = t[1]
            rows[hk] = {"end": row[0], "lqi": row[1], "inc": row[2],
                        "pm10": pm10, "pm25": pm25}
    return rows


def run(args):
    state = {}
    if os.path.exists(STATE):
        try:
            with open(STATE, encoding="utf-8") as f:
                state = json.load(f)
        except (OSError, ValueError):
            state = {}

    now = datetime.now()  # local time (CET/CEST) – matches the API timestamps
    win_start = (now - timedelta(hours=args.window)).replace(
        minute=0, second=0, microsecond=0)
    win_start_key = win_start.strftime("%Y-%m-%d %H:%M:%S")
    date_from = win_start.strftime("%Y-%m-%d")
    date_to = now.strftime("%Y-%m-%d")

    stations, id2code = fetch_stations()
    active = {c: s for c, s in stations.items() if not s.get("active_to")}

    last_sweep = None
    raw_sweep = state.get("last_sweep")
    if raw_sweep:
        try:
            last_sweep = datetime.fromisoformat(raw_sweep)
        except ValueError:
            last_sweep = None
    need_sweep = (args.sweep or not state or last_sweep is None
                  or (now - last_sweep).total_seconds() > SWEEP_MAX_AGE_H * 3600)

    pm_state = state.get("pm") or {}
    if args.pm_list:
        with open(args.pm_list, encoding="utf-8") as f:
            pm_state = {c: {} for c in json.load(f)}
        targets = sorted(c for c in pm_state if c in active)
        mode = "pm-list"
    elif need_sweep:
        targets = sorted(active)
        mode = "sweep"
    else:
        targets = sorted(c for c in pm_state if c in active)
        mode = "incremental"

    log("%s: %d stations, window %s .. %s" % (mode, len(targets), date_from, date_to))

    results, errors, done = {}, 0, 0
    with ThreadPoolExecutor(max_workers=WORKERS) as ex:
        futs = {ex.submit(fetch_station_hours, c, date_from, date_to, id2code): c
                for c in targets}
        for fut in as_completed(futs):
            c = futs[fut]
            try:
                results[c] = fut.result()
            except Exception as e:  # noqa: BLE001
                errors += 1
                results[c] = {}
                log("  %s: ERROR %s" % (c, e))
            done += 1
            if done % 150 == 0:
                log("  progress %d/%d" % (done, len(targets)))

    # ---- aggregate hourly frames ----
    all_hours = {hk for rows in results.values() for hk in rows
                 if hk >= win_start_key}
    hours = sorted(all_hours)

    pm_flags = {}
    for c in active:
        prev = pm_state.get(c) or {}
        pm_flags[c] = {"pm25": bool(prev.get("pm25")),
                       "pm10": bool(prev.get("pm10"))}
    latest_end = None
    for c, rows in results.items():
        has25 = has10 = False
        for hk, r in rows.items():
            if hk < win_start_key:
                continue
            if r["pm25"] is not None:
                has25 = True
            if r["pm10"] is not None:
                has10 = True
            if latest_end is None or r["end"] > latest_end:
                latest_end = r["end"]
        if need_sweep:
            pm_flags[c] = {"pm25": has25, "pm10": has10}
        elif has25 or has10:
            # keep previous flags on transient gaps of a known PM station
            pm_flags[c]["pm25"] = pm_flags[c]["pm25"] or has25
            pm_flags[c]["pm10"] = pm_flags[c]["pm10"] or has10

    frames = []
    for hk in hours:
        vals = {}
        for c, rows in results.items():
            r = rows.get(hk)
            if not r or (r["pm25"] is None and r["pm10"] is None):
                continue
            vals[c] = [r["pm25"], r["pm10"], r["lqi"], r["inc"]]
        if vals:
            frames.append({"hour": hk, "values": vals})

    latest_hour = hours[-1] if hours else None
    lag_hours = None
    if latest_end:
        try:
            lag_hours = round(
                (now - datetime.strptime(
                    latest_end, "%Y-%m-%d %H:%M:%S")).total_seconds() / 3600.0, 1)
        except ValueError:
            pass

    pm25_n = sum(1 for c in active if pm_flags.get(c, {}).get("pm25"))
    pm10_n = sum(1 for c in active if pm_flags.get(c, {}).get("pm10"))

    # ---- write static outputs ----
    os.makedirs(DATA_DIR, exist_ok=True)
    atomic_write(STATIONS_OUT, {
        "generated_at": now.isoformat(timespec="seconds"),
        "count": len(active),
        "stations": [
            {"code": c, "name": s["name"], "city": s["city"],
             "network": s["network"], "network_name": s["network_name"],
             "type": s["type"], "lat": s["lat"], "lon": s["lon"],
             "pm25": pm_flags.get(c, {}).get("pm25", False),
             "pm10": pm_flags.get(c, {}).get("pm10", False)}
            for c, s in sorted(active.items())
        ],
    })
    atomic_write(HISTORY_OUT, {
        "generated_at": now.isoformat(timespec="seconds"),
        "window": {"from": win_start.isoformat(timespec="seconds"),
                   "to": now.isoformat(timespec="seconds")},
        "latest_hour": latest_hour,
        "latest_end": latest_end,
        "lag_hours": lag_hours,
        "unit": "µg/m³",
        "components": {"pm25": COMP_PM25, "pm10": COMP_PM10},
        "station_count_pm": {"pm25": pm25_n, "pm10": pm10_n},
        "frames": frames,
    })
    # ---- append-only archive (one JSON line per hour) ----
    # history.json is a rolling window; this file keeps every hour seen,
    # so animations (e.g. a GIF over New Year's Eve) can be built later.
    archive_path = os.path.join(HERE, "data", "archive.jsonl")
    os.makedirs(os.path.join(HERE, "data"), exist_ok=True)
    last_hour = state.get("archive_last_hour")
    new_frames = [f for f in frames if last_hour is None or f["hour"] > last_hour]
    if new_frames:
        with open(archive_path, "a", encoding="utf-8") as f:
            for fr in new_frames:
                f.write(json.dumps(fr, ensure_ascii=False,
                                   separators=(",", ":")) + "\n")
    archive_last = new_frames[-1]["hour"] if new_frames else last_hour

    atomic_write(STATE, {
        "last_sweep": now.isoformat(timespec="seconds") if need_sweep
                     else state.get("last_sweep"),
        "last_run": now.isoformat(timespec="seconds"),
        "latest_hour": latest_hour,
        "archive_last_hour": archive_last,
        "pm": {c: {"pm25": pm_flags[c]["pm25"], "pm10": pm_flags[c]["pm10"]}
               for c in pm_flags if pm_flags[c]["pm25"] or pm_flags[c]["pm10"]},
    })

    os.makedirs(LOG_DIR, exist_ok=True)
    with open(FRESH, "a", encoding="utf-8") as f:
        f.write(json.dumps({
            "ts": now.isoformat(timespec="seconds"), "mode": mode,
            "queried": len(targets), "errors": errors,
            "latest_hour": latest_hour, "lag_hours": lag_hours,
            "frames": len(frames), "pm25_stations": pm25_n,
            "pm10_stations": pm10_n,
        }, ensure_ascii=False) + "\n")

    log("done: %d frames, latest %s (lag %s h), pm25 %d / pm10 %d stations, errors %d"
        % (len(frames), latest_hour, lag_hours, pm25_n, pm10_n, errors))


def main():
    ap = argparse.ArgumentParser(description="Refresh UBA PM data for the static site")
    ap.add_argument("--sweep", action="store_true",
                    help="force a full station sweep (rediscover PM stations)")
    ap.add_argument("--window", type=int, default=WINDOW_HOURS,
                    help="hours of history to keep (default %d)" % WINDOW_HOURS)
    ap.add_argument("--pm-list",
                    help="JSON file with known PM station codes; skips discovery")
    args = ap.parse_args()

    os.makedirs(STATE_DIR, exist_ok=True)
    lockf = open(LOCK, "w")
    try:
        fcntl.flock(lockf, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        log("skip: another run holds the lock")
        return 0
    try:
        run(args)
        return 0
    except Exception as e:  # noqa: BLE001
        log("FATAL: %s" % e)
        return 1
    finally:
        lockf.close()


if __name__ == "__main__":
    sys.exit(main())