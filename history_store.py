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

    def clear(self):
        with self._lock:
            with closing(self._connect()) as conn:
                conn.execute("DELETE FROM telemetry_history")
                conn.commit()
