"""Server-side SQLite telemetry history store for HomeSaver AI (fixes L-06)."""
from contextlib import closing
import logging
import os
import sqlite3
import threading
import time
from datetime import datetime, timedelta
from typing import Any, Dict, List

logger = logging.getLogger("homesaver.history")

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
DB_PATH = os.path.join(DATA_DIR, "history.db")
MAX_ROWS = 50000


class HistoryStore:
    def __init__(self, db_path: str = DB_PATH):
        self.db_path = db_path
        self._lock = threading.Lock()
        self._last_insert_at = 0.0
        os.makedirs(os.path.dirname(self.db_path), exist_ok=True)
        self._init_db()

    def _connect(self):
        return sqlite3.connect(self.db_path, timeout=5.0)

    def _init_db(self):
        with self._lock:
            with closing(self._connect()) as conn:
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS telemetry_history (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        ts REAL NOT NULL,
                        date_str TEXT NOT NULL,
                        time_str TEXT NOT NULL,
                        adc INTEGER NOT NULL,
                        gas_index INTEGER NOT NULL,
                        ppm INTEGER NOT NULL,
                        lel REAL NOT NULL,
                        temp_c REAL,
                        humidity REAL,
                        light_pct INTEGER,
                        light_state TEXT,
                        fan TEXT,
                        win TEXT,
                        status TEXT NOT NULL,
                        safety_score INTEGER NOT NULL
                    )
                    """
                )
                conn.execute("CREATE INDEX IF NOT EXISTS idx_hist_ts ON telemetry_history(ts)")
                conn.execute("CREATE INDEX IF NOT EXISTS idx_hist_date ON telemetry_history(date_str)")
                conn.commit()

    def add_sample(self, tel: Dict[str, Any], min_interval_sec: float = 2.5) -> bool:
        """Persist a real (non-test) telemetry sample with rate limiting."""
        if not isinstance(tel, dict) or tel.get("test"):
            return False
        now = time.time()
        is_urgent = bool(
            tel.get("alarm")
            or tel.get("emergency")
            or tel.get("heatAlert")
            or tel.get("fault")
            or tel.get("preAlarm")
        )
        with self._lock:
            if not is_urgent and (now - self._last_insert_at) < min_interval_sec:
                return False
            self._last_insert_at = now
            dt = datetime.fromtimestamp(now)
            date_str = dt.strftime("%Y-%m-%d")
            time_str = dt.strftime("%H:%M:%S")
            if tel.get("emergency"):
                status = "EMERGENCY"
            elif tel.get("heatAlert"):
                status = "HEAT ALERT"
            elif tel.get("alarm"):
                status = "ALARM"
            elif tel.get("fault"):
                status = "FAULT"
            elif tel.get("preAlarm"):
                status = "PRE-ALARM"
            else:
                status = "SAFE"

            try:
                with closing(self._connect()) as conn:
                    conn.execute(
                        """
                        INSERT INTO telemetry_history
                        (ts, date_str, time_str, adc, gas_index, ppm, lel, temp_c, humidity,
                         light_pct, light_state, fan, win, status, safety_score)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            now,
                            date_str,
                            time_str,
                            int(tel.get("adc", 0)),
                            int(tel.get("gasIndex", 0)),
                            int(tel.get("ppm", 0)),
                            float(tel.get("lel", 0.0)),
                            float(tel.get("tempC", 0.0)) if tel.get("dhtOk") else None,
                            float(tel.get("humidity", 0.0)) if tel.get("dhtOk") else None,
                            int(tel.get("lightPct", 0)),
                            str(tel.get("lightState", "Dark")),
                            "ON" if tel.get("fanOn") else "OFF",
                            "OPEN" if tel.get("windowOpen") else "CLOSED",
                            status,
                            int(tel.get("safetyScore", 100)),
                        ),
                    )
                    conn.execute(
                        """
                        DELETE FROM telemetry_history
                        WHERE id IN (
                            SELECT id FROM telemetry_history
                            ORDER BY id DESC
                            LIMIT -1 OFFSET ?
                        )
                        """,
                        (MAX_ROWS,),
                    )
                    conn.commit()
                return True
            except Exception as exc:
                logger.warning("Failed to record telemetry history: %s", exc)
                return False

    def query(self, period: str = "day", limit: int = 200, offset: int = 0) -> Dict[str, Any]:
        limit = max(1, min(1000, int(limit)))
        offset = max(0, int(offset))
        now = datetime.now()
        if period == "week":
            cutoff = (now - timedelta(days=7)).timestamp()
        elif period == "month":
            cutoff = (now - timedelta(days=30)).timestamp()
        else:
            cutoff = datetime(now.year, now.month, now.day).timestamp()

        with self._lock:
            with closing(self._connect()) as conn:
                conn.row_factory = sqlite3.Row
                total = conn.execute(
                    "SELECT COUNT(*) FROM telemetry_history WHERE ts >= ?", (cutoff,)
                ).fetchone()[0]
                rows = conn.execute(
                    """
                    SELECT ts, date_str, time_str, adc, gas_index, ppm, lel, temp_c, humidity,
                           light_pct, light_state, fan, win, status, safety_score
                    FROM telemetry_history
                    WHERE ts >= ?
                    ORDER BY ts DESC
                    LIMIT ? OFFSET ?
                    """,
                    (cutoff, limit, offset),
                ).fetchall()

        items: List[Dict[str, Any]] = []
        for r in reversed(rows):
            items.append({
                "ts": int(r["ts"] * 1000),
                "date": r["date_str"],
                "time": r["time_str"],
                "adc": r["adc"],
                "gasIndex": r["gas_index"],
                "ppm": r["ppm"],
                "lel": r["lel"],
                "tempC": r["temp_c"],
                "humidity": r["humidity"],
                "lightPct": r["light_pct"],
                "lightState": r["light_state"],
                "fan": r["fan"],
                "win": r["win"],
                "status": r["status"],
                "safetyScore": r["safety_score"],
            })
        return {"items": items, "total": total, "limit": limit, "offset": offset, "period": period}

    def today_stats(self) -> Dict[str, Any]:
        today = datetime.now().strftime("%Y-%m-%d")
        with self._lock:
            with closing(self._connect()) as conn:
                row = conn.execute(
                    """
                    SELECT COUNT(*), AVG(adc), MAX(adc),
                           SUM(CASE WHEN status IN ('ALARM','EMERGENCY','HEAT ALERT') THEN 1 ELSE 0 END)
                    FROM telemetry_history WHERE date_str = ?
                    """,
                    (today,),
                ).fetchone()
                cnt = int(row[0] or 0)
                if cnt == 0:
                    return {"count": 0, "avg": 0, "peak": 0, "peakTime": "--", "alarms": 0}
                peak_row = conn.execute(
                    "SELECT time_str FROM telemetry_history WHERE date_str = ? ORDER BY adc DESC, ts DESC LIMIT 1",
                    (today,),
                ).fetchone()
                return {
                    "count": cnt,
                    "avg": int(round(row[1] or 0)),
                    "peak": int(row[2] or 0),
                    "peakTime": peak_row[0] if peak_row else "--",
                    "alarms": int(row[3] or 0),
                }

    def period_stats(self, period: str = "day") -> Dict[str, Any]:
        now = datetime.now()
        if period == "week":
            cutoff = (now - timedelta(days=7)).timestamp()
        elif period == "month":
            cutoff = (now - timedelta(days=30)).timestamp()
        else:
            cutoff = datetime(now.year, now.month, now.day).timestamp()

        with self._lock:
            with closing(self._connect()) as conn:
                row = conn.execute(
                    """
                    SELECT COUNT(*), AVG(adc), MIN(adc), MAX(adc),
                           AVG(safety_score), AVG(temp_c), AVG(humidity),
                           SUM(CASE WHEN status IN ('ALARM','EMERGENCY','HEAT ALERT') THEN 1 ELSE 0 END),
                           SUM(CASE WHEN status = 'PRE-ALARM' THEN 1 ELSE 0 END),
                           SUM(CASE WHEN status = 'FAULT' THEN 1 ELSE 0 END)
                    FROM telemetry_history WHERE ts >= ?
                    """,
                    (cutoff,),
                ).fetchone()
                cnt = int(row[0] or 0)
                if cnt == 0:
                    return {
                        "period": period, "count": 0, "avg": 0, "min": 0, "peak": 0,
                        "peakTime": "--", "avgScore": 0, "avgTemp": None, "avgHumidity": None,
                        "alarms": 0, "preAlarms": 0, "faults": 0,
                    }
                peak_row = conn.execute(
                    "SELECT date_str, time_str FROM telemetry_history WHERE ts >= ? ORDER BY adc DESC, ts DESC LIMIT 1",
                    (cutoff,),
                ).fetchone()
                peak_time = f"{peak_row[0]} {peak_row[1]}" if (peak_row and period != "day") else (peak_row[1] if peak_row else "--")
                return {
                    "period": period,
                    "count": cnt,
                    "avg": int(round(row[1] or 0)),
                    "min": int(row[2] or 0),
                    "peak": int(row[3] or 0),
                    "peakTime": peak_time,
                    "avgScore": int(round(row[4] or 0)),
                    "avgTemp": round(float(row[5]), 1) if row[5] is not None else None,
                    "avgHumidity": int(round(float(row[6]))) if row[6] is not None else None,
                    "alarms": int(row[7] or 0),
                    "preAlarms": int(row[8] or 0),
                    "faults": int(row[9] or 0),
                }

    def bucketed_report(self, period: str = "day", thresh: int = 1500) -> Dict[str, Any]:
        """Compute exact SQLite-aggregated KPIs, status breakdown, and hourly/daily chart buckets."""
        p = period if period in ("day", "week", "month") else "day"
        now = datetime.now()
        elevated_th = int(round(max(1, thresh) * 0.72))

        if p == "week":
            start_dt = datetime(now.year, now.month, now.day) - timedelta(days=6)
            bucket_expr = "date_str"
            expected_keys = [(start_dt + timedelta(days=i)).strftime("%Y-%m-%d") for i in range(7)]
        elif p == "month":
            start_dt = datetime(now.year, now.month, now.day) - timedelta(days=29)
            bucket_expr = "date_str"
            expected_keys = [(start_dt + timedelta(days=i)).strftime("%Y-%m-%d") for i in range(30)]
        else:
            start_dt = datetime(now.year, now.month, now.day)
            bucket_expr = "substr(time_str, 1, 2)"
            expected_keys = [f"{h:02d}" for h in range(24)]

        cutoff = start_dt.timestamp()

        with self._lock:
            with closing(self._connect()) as conn:
                conn.row_factory = sqlite3.Row
                agg = conn.execute(
                    f"""
                    SELECT COUNT(*) AS cnt,
                           AVG(adc) AS avg_adc, MIN(adc) AS min_adc, MAX(adc) AS max_adc,
                           AVG(safety_score) AS avg_score, MIN(safety_score) AS min_score,
                           AVG(temp_c) AS avg_temp, MIN(temp_c) AS min_temp, MAX(temp_c) AS max_temp,
                           AVG(humidity) AS avg_hum,
                           AVG(light_pct) AS avg_light,
                           SUM(CASE WHEN light_pct IS NOT NULL AND light_pct < 25 THEN 1 ELSE 0 END) AS dark_cnt,
                           SUM(CASE WHEN light_pct IS NOT NULL THEN 1 ELSE 0 END) AS light_cnt,
                           SUM(CASE WHEN fan = 'ON' OR win = 'OPEN' THEN 1 ELSE 0 END) AS vent_cnt,
                           SUM(CASE WHEN status IN ('ALARM','EMERGENCY') OR adc >= ? THEN 1 ELSE 0 END) AS alarm_cnt,
                           SUM(CASE WHEN status = 'HEAT ALERT' THEN 1 ELSE 0 END) AS heat_cnt,
                           SUM(CASE WHEN status = 'PRE-ALARM' THEN 1 ELSE 0 END) AS pre_cnt,
                           SUM(CASE WHEN status = 'FAULT' THEN 1 ELSE 0 END) AS fault_cnt,
                           SUM(CASE WHEN status = 'SAFE' AND adc >= ? AND adc < ? THEN 1 ELSE 0 END) AS elev_cnt,
                           COUNT(DISTINCT date_str) AS active_days
                    FROM telemetry_history
                    WHERE ts >= ?
                    """,
                    (thresh, elevated_th, thresh, cutoff),
                ).fetchone()

                cnt = int(agg["cnt"] or 0)
                peak_time = "--"
                if cnt > 0:
                    pr = conn.execute(
                        "SELECT date_str, time_str FROM telemetry_history WHERE ts >= ? ORDER BY adc DESC, ts DESC LIMIT 1",
                        (cutoff,),
                    ).fetchone()
                    if pr:
                        peak_time = pr["time_str"] if p == "day" else f"{pr['date_str'][5:]} {pr['time_str'][:5]}"

                rows_b = conn.execute(
                    f"""
                    SELECT {bucket_expr} AS bkey,
                           COUNT(*) AS cnt,
                           AVG(adc) AS avg_adc, MIN(adc) AS min_adc, MAX(adc) AS max_adc,
                           AVG(safety_score) AS avg_score,
                           AVG(temp_c) AS avg_temp, MAX(temp_c) AS max_temp,
                           AVG(humidity) AS avg_hum,
                           AVG(light_pct) AS avg_light,
                           SUM(CASE WHEN status IN ('ALARM','EMERGENCY','HEAT ALERT') OR adc >= ? THEN 1 ELSE 0 END) AS alarms
                    FROM telemetry_history
                    WHERE ts >= ?
                    GROUP BY bkey
                    ORDER BY bkey ASC
                    """,
                    (thresh, cutoff),
                ).fetchall()

        bucket_map = {str(r["bkey"]): r for r in rows_b}
        buckets = []
        for k in expected_keys:
            r = bucket_map.get(k)
            short_lbl = f"{int(k):02d}h" if p == "day" else k[5:]
            if r:
                buckets.append({
                    "key": k,
                    "label": short_lbl,
                    "count": int(r["cnt"] or 0),
                    "avgAdc": int(round(r["avg_adc"] or 0)),
                    "minAdc": int(r["min_adc"] or 0),
                    "maxAdc": int(r["max_adc"] or 0),
                    "avgScore": int(round(r["avg_score"] or 0)),
                    "avgTemp": round(float(r["avg_temp"]), 1) if r["avg_temp"] is not None else None,
                    "maxTemp": round(float(r["max_temp"]), 1) if r["max_temp"] is not None else None,
                    "avgHum": int(round(float(r["avg_hum"]))) if r["avg_hum"] is not None else None,
                    "avgLight": int(round(float(r["avg_light"]))) if r["avg_light"] is not None else None,
                    "alarms": int(r["alarms"] or 0),
                })
            else:
                buckets.append({
                    "key": k,
                    "label": short_lbl,
                    "count": 0,
                    "avgAdc": None,
                    "minAdc": None,
                    "maxAdc": None,
                    "avgScore": None,
                    "avgTemp": None,
                    "maxTemp": None,
                    "avgHum": None,
                    "avgLight": None,
                    "alarms": 0,
                })

        alarm_cnt = int(agg["alarm_cnt"] or 0)
        heat_cnt = int(agg["heat_cnt"] or 0)
        pre_cnt = int(agg["pre_cnt"] or 0)
        fault_cnt = int(agg["fault_cnt"] or 0)
        elev_cnt = int(agg["elev_cnt"] or 0)
        safe_cnt = max(0, cnt - alarm_cnt - heat_cnt - pre_cnt - fault_cnt - elev_cnt)
        light_total = int(agg["light_cnt"] or 0)
        dark_pct = int(round((int(agg["dark_cnt"] or 0) / light_total) * 100)) if light_total else 0

        return {
            "period": p,
            "thresh": int(thresh),
            "stats": {
                "period": p,
                "count": cnt,
                "avg": int(round(agg["avg_adc"] or 0)) if cnt else 0,
                "min": int(agg["min_adc"] or 0) if cnt else 0,
                "peak": int(agg["max_adc"] or 0) if cnt else 0,
                "peakTime": peak_time,
                "avgScore": int(round(agg["avg_score"] or 0)) if cnt else 0,
                "minScore": int(agg["min_score"] or 0) if cnt else 0,
                "avgTemp": round(float(agg["avg_temp"]), 1) if agg["avg_temp"] is not None else None,
                "minTemp": round(float(agg["min_temp"]), 1) if agg["min_temp"] is not None else None,
                "maxTemp": round(float(agg["max_temp"]), 1) if agg["max_temp"] is not None else None,
                "avgHumidity": int(round(float(agg["avg_hum"]))) if agg["avg_hum"] is not None else None,
                "avgLight": int(round(float(agg["avg_light"]))) if agg["avg_light"] is not None else None,
                "darkPct": dark_pct,
                "alarms": alarm_cnt + heat_cnt,
                "gasAlarms": alarm_cnt,
                "heatAlerts": heat_cnt,
                "preAlarms": pre_cnt,
                "faults": fault_cnt,
                "ventEvents": int(agg["vent_cnt"] or 0),
                "activeDays": int(agg["active_days"] or 0),
            },
            "breakdown": {
                "safe": safe_cnt,
                "elevated": elev_cnt,
                "preAlarm": pre_cnt,
                "alarm": alarm_cnt,
                "heatAlert": heat_cnt,
                "fault": fault_cnt,
                "total": cnt,
            },
            "buckets": buckets,
        }

    def clear(self):
        with self._lock:
            with closing(self._connect()) as conn:
                conn.execute("DELETE FROM telemetry_history")
                conn.commit()
