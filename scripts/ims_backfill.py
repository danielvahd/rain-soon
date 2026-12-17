#!/usr/bin/env python3
"""One-time pull of past 10-minute rain readings from the Israel Meteorological Service
stations, for the accuracy study (the station job keeps only the last 3 hours).

Usage: ims_backfill.py <out dir> <first date> <last date>   (Israel dates, YYYY-MM-DD)
Writes <out dir>/gauge-backfill.csv (t,sid,mm; t = unix time of the reading) and
<out dir>/gauge-stations.json (id, name, lat, lon). Needs the IMS_TOKEN secret.
"""
import csv, json, os, sys, time, urllib.request, urllib.error
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta

API = "https://api.ims.gov.il/v1/envista/stations"
TOKEN = os.environ.get("IMS_TOKEN", "").strip()
if TOKEN.lower().startswith("apitoken"):
    TOKEN = TOKEN[8:].strip()
OUT, FIRST, LAST = sys.argv[1], date.fromisoformat(sys.argv[2]), date.fromisoformat(sys.argv[3])
STATS = {"ok": 0, "empty": 0, "fail": 0}


def get(url, tries=3, timeout=40):
    req = urllib.request.Request(url, headers={"Accept": "application/json", "Authorization": f"ApiToken {TOKEN}"})
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                body = r.read()
                if not body.strip():
                    STATS["empty"] += 1
                    return None
                STATS["ok"] += 1
                return json.loads(body)
        except urllib.error.HTTPError as e:
            if e.code in (204, 404):
                STATS["empty"] += 1
                return None
            if e.code in (401, 403):
                sys.exit(f"IMS refused the token (HTTP {e.code})")
        except Exception:
            pass
        time.sleep(2 * (attempt + 1))
    STATS["fail"] += 1
    print(f"skip {url}", file=sys.stderr)
    return None


def rain_series(payload):
    out = []
    for rec in (payload or {}).get("data") or []:
        for ch in rec.get("channels") or []:
            if ch.get("name") == "Rain" and ch.get("valid", True) and ch.get("status", 1) == 1 and ch.get("value") is not None:
                try:
                    t = datetime.fromisoformat(rec["datetime"].replace("Z", "+00:00"))
                    out.append((int(t.timestamp()), max(0.0, float(ch["value"]))))
                except (KeyError, ValueError):
                    pass
    return out


def main():
    if not TOKEN:
        sys.exit("IMS_TOKEN is not set")
    stations = get(API) or []
    days = [FIRST + timedelta(d) for d in range((LAST - FIRST).days + 1)]
    meta, jobs = [], []
    for st in stations:
        ch = next((m for m in st.get("monitors") or [] if m.get("name") == "Rain" and m.get("active", True)), None)
        loc = st.get("location") or {}
        if not st.get("active") or not ch or loc.get("latitude") is None:
            continue
        sid = st["stationId"]
        meta.append({"id": sid, "name": st.get("name", "").strip(), "lat": round(float(loc["latitude"]), 4), "lon": round(float(loc["longitude"]), 4)})
        jobs += [(sid, ch["channelId"], d) for d in days]

    def one(job):
        sid, cid, d = job
        return [(t, sid, v) for t, v in rain_series(get(f"{API}/{sid}/data/{cid}/daily/{d:%Y/%m/%d}"))]

    with ThreadPoolExecutor(max_workers=8) as pool:
        rows = sorted({r for part in pool.map(one, jobs) for r in part})
    os.makedirs(OUT, exist_ok=True)
    with open(os.path.join(OUT, "gauge-backfill.csv"), "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["t", "sid", "mm"])
        w.writerows([t, sid, round(v, 1)] for t, sid, v in rows)
    with open(os.path.join(OUT, "gauge-stations.json"), "w") as f:
        json.dump({"source": "Israel Meteorological Service", "from": str(FIRST), "to": str(LAST), "stations": meta}, f, ensure_ascii=False, indent=1)
    print(f"{len(meta)} stations, {len(rows)} readings, {len(days)} days; calls {STATS}")
    if not rows:
        sys.exit("no readings")


if __name__ == "__main__":
    main()
