#!/usr/bin/env python3
"""Pull rain from the Israel Meteorological Service stations and write stations.json.

Runs from a scheduled GitHub Actions job. Needs the IMS_TOKEN secret.
For every active station with a "Rain" monitor it keeps:
  now_mm    rain in the latest 10 minutes (mm)
  since     when the current wet spell started (ISO time), or null when dry
  last      the latest 10 minutes with rain (ISO time), or null if none known
  yday      total rain yesterday, Israel date (mm), or null
  latest    time of the latest valid reading
State carries over between runs through the previous stations.json.
"""
import json, os, sys, time, urllib.request, urllib.error
from datetime import datetime, timedelta, timezone

API = "https://api.ims.gov.il/v1/envista/stations"
TOKEN = os.environ.get("IMS_TOKEN", "").strip()
if TOKEN.lower().startswith("apitoken"):
    TOKEN = TOKEN[8:].strip()
OUT = sys.argv[1] if len(sys.argv) > 1 else "stations.json"
IL = timezone(timedelta(hours=2))  # dates only; IMS returns times with their own offset


START = time.monotonic()
BUDGET = float(os.environ.get("IMS_BUDGET", "330"))  # seconds of fetching per run, then write what we have
STATS = {"ok": 0, "empty": 0, "bad": 0, "fail": 0}


def left():
    return BUDGET - (time.monotonic() - START)


def get(url, tries=2, timeout=25):
    req = urllib.request.Request(url, headers={"Accept": "application/json", "Authorization": f"ApiToken {TOKEN}"})
    err = None
    for attempt in range(tries):
        if left() < 5:
            break
        try:
            with urllib.request.urlopen(req, timeout=min(timeout, max(5, left()))) as r:
                body = r.read()
                if not body.strip():
                    STATS["empty"] += 1
                    return None
                try:
                    STATS["ok"] += 1
                    return json.loads(body)
                except ValueError:
                    STATS["ok"] -= 1
                    STATS["bad"] += 1
                    kind = r.headers.get("Content-Type", "?")
                    snippet = body[:80].decode("utf-8", "replace").replace("\n", " ")
                    print(f"not json {url} (HTTP {r.status}, {kind}): {snippet!r}", file=sys.stderr)
                    return None
        except urllib.error.HTTPError as e:
            if e.code in (204, 404):
                STATS["empty"] += 1
                return None
            if e.code in (401, 403):
                sys.exit(f"IMS refused the token (HTTP {e.code})")
            err = f"HTTP {e.code}"
        except Exception as e:  # network hiccup
            err = e
        time.sleep(2 * (attempt + 1))
    STATS["fail"] += 1
    print(f"skip {url}: {err or 'out of time'}", file=sys.stderr)
    return None


def parse_time(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def rain_series(payload):
    """[(datetime, mm)] for valid Rain readings, oldest first."""
    out = []
    for rec in (payload or {}).get("data") or []:
        for ch in rec.get("channels") or []:
            if ch.get("name") == "Rain" and ch.get("valid", True) and ch.get("status", 1) == 1 and ch.get("value") is not None:
                try:
                    out.append((parse_time(rec["datetime"]), max(0.0, float(ch["value"]))))
                except (KeyError, ValueError):
                    pass
    out.sort(key=lambda x: x[0])
    return out


def iso(d):
    return d.isoformat() if d else None


def main():
    if not TOKEN:
        print("IMS_TOKEN is not set yet, nothing to do")
        return
    old = {}
    if os.path.exists(OUT):
        try:
            old = {s["id"]: s for s in json.load(open(OUT))["stations"]}
        except Exception:
            old = {}
    stations = get(API, tries=3, timeout=40) or []
    print(f"{len(stations)} stations listed")
    today = datetime.now(IL).date()
    yday = today - timedelta(days=1)
    boots = [0]

    def one(st):
        if not st.get("active"):
            return None
        ch = next((m for m in st.get("monitors") or [] if m.get("name") == "Rain" and m.get("active", True)), None)
        loc = st.get("location") or {}
        if not ch or loc.get("latitude") is None:
            return None
        sid, cid = st["stationId"], ch["channelId"]
        prev = old.get(sid, {})
        rec = {"id": sid, "name": st.get("name", "").strip(), "lat": round(float(loc["latitude"]), 4), "lon": round(float(loc["longitude"]), 4)}
        # yesterday: fetch once per day, keep it in the state
        y_series = None
        if prev.get("yday_date") == yday.isoformat() and prev.get("yday") is not None:
            rec["yday"], rec["yday_date"] = prev["yday"], prev["yday_date"]
        else:
            y_series = rain_series(get(f"{API}/{sid}/data/{cid}/daily/{yday:%Y/%m/%d}"))
            rec["yday"] = round(sum(v for _, v in y_series), 1) if y_series else None
            rec["yday_date"] = yday.isoformat()
        t_series = rain_series(get(f"{API}/{sid}/data/{cid}/daily"))
        if not t_series and not y_series and not prev:
            return None
        if not t_series and prev:
            return prev  # no fresh readings this run, keep what we had
        series = t_series
        latest = t_series[-1][0] if t_series else None
        now_mm = t_series[-1][1] if t_series else 0.0
        wet = [d for d, v in t_series if v > 0]
        last = max([d for d in wet] + ([parse_time(prev["last"])] if prev.get("last") else []), default=None)
        if y_series is not None and not last:
            yw = [d for d, v in y_series if v > 0]
            last = yw[-1] if yw else None
        boot = prev.get("boot", False)
        if not last and not boot and boots[0] < 15 and left() > 60:
            boots[0] += 1
            # first run for this station: look back through this month and last month once
            first = today.replace(day=1)
            for m in (first, (first - timedelta(days=1)).replace(day=1)):
                ms = rain_series(get(f"{API}/{sid}/data/{cid}/monthly/{m:%Y/%m}"))
                mw = [d for d, v in ms if v > 0]
                if mw:
                    last = mw[-1]
                    break
            boot = True
        rec["boot"] = boot
        since = None
        if now_mm > 0:
            # walk back through today's readings while it keeps raining
            since = t_series[-1][0]
            for d, v in reversed(t_series[:-1]):
                if v > 0:
                    since = d
                else:
                    break
            else:
                # wet since midnight: carry the start from the previous run if it was already raining
                if prev.get("since"):
                    since = min(since, parse_time(prev["since"]))
        rec.update({"now_mm": round(now_mm, 1), "since": iso(since), "last": iso(last), "latest": iso(latest)})
        # the last 3 hours of 10-minute readings, for the page's timeline: [unix time, mm]
        both = (y_series or []) + t_series
        tail = [(d, v) for d, v in both if both and d > both[-1][0] - timedelta(hours=3, minutes=5)]
        rec["s"] = [[int(d.timestamp()), round(v, 1)] for d, v in tail]
        return rec

    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=8) as pool:
        got = list(pool.map(one, stations))
    seen = set()
    result = []
    for rec in got:
        if rec:
            result.append(rec)
            seen.add(rec["id"])
    # stations we couldn't reach this time keep their last record
    result += [r for sid, r in old.items() if sid not in seen]
    out = {"updated": datetime.now(timezone.utc).isoformat(timespec="seconds"), "source": "Israel Meteorological Service", "stations": result}
    with open(OUT, "w") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
    print(f"wrote {len(result)} stations in {time.monotonic() - START:.0f}s; calls {STATS}")


if __name__ == "__main__":
    main()
