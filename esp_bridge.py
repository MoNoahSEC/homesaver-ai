"""Hardened automatic self-healing ESP32 USB Serial Bridge for HomeSaver AI.

Fixes:
- H-04: Pause duration capped at 120 seconds and surfaced in status.
- H-05: Trusts firmware alarm flag only (never overrides warmup/hysteresis).
- H-06: Uses unified metrics.py (single LEL divisor, unified Safety Score, timestamp-based slope).
- M-06: Filters by known ESP32 USB-UART VIDs, remembers verified port, resets at most once
        with backoff, resets peak on disconnect/day change, guards _paused_until under lock.
- L-04: Structured logging.
"""
from collections import deque
from datetime import date
import json
import logging
import threading
import time
from typing import Optional

import metrics

logger = logging.getLogger("homesaver.bridge")

try:
    import serial
    import serial.tools.list_ports
    HAS_SERIAL = True
except Exception:
    HAS_SERIAL = False

# Known ESP32 USB-UART bridge & native USB-JTAG Vendor IDs
ESP32_USB_VIDS = {
    0x10C4,  # Silicon Labs CP210x
    0x1A86,  # WCH CH340 / CH341 / CH9102
    0x0403,  # FTDI FT232 / FT2232
    0x303A,  # Espressif native USB-Serial/JTAG
}
UART_HINTS = ("cp210", "ch340", "ch910", "ftdi", "silicon labs", "esp32", "espressif", "usb-serial", "jtag")
MAX_PAUSE_SECONDS = 120.0


class ESP32AutoBridge:
    def __init__(self, on_telemetry, on_disconnect):
        self.on_telemetry = on_telemetry
        self.on_disconnect = on_disconnect
        self._lock = threading.Lock()
        self._ser = None
        self._port_name = ""
        self._last_verified_port = ""
        self._paused_until = 0.0
        self._running = False
        self._connected = False
        self._tx_queue = deque()
        self._last_gas: Optional[int] = None
        self._last_gas_ts: Optional[float] = None
        self._peak = 0
        self._peak_date = date.today()
        self._last_packet_at = 0.0
        self._status = "Scanning USB ports..."

    def start(self):
        if not HAS_SERIAL or self._running:
            return
        self._running = True
        threading.Thread(target=self._run_loop, name="esp32-bridge", daemon=True).start()

    def stop(self):
        self._running = False
        self._close_port(notify=False)

    def pause(self, seconds: float = 90.0) -> float:
        clamped = max(5.0, min(MAX_PAUSE_SECONDS, float(seconds)))
        with self._lock:
            self._paused_until = time.time() + clamped
            self._status = f"Paused for firmware flashing ({int(clamped)}s)"
        logger.warning("ESP32 USB bridge paused for %.0f seconds", clamped)
        self._close_port(notify=True)
        return clamped

    def resume(self):
        with self._lock:
            self._paused_until = 0.0
            self._status = "Scanning USB ports..."
        logger.info("ESP32 USB bridge resumed")

    def _is_paused(self) -> bool:
        with self._lock:
            return time.time() < self._paused_until

    def get_status(self) -> dict:
        with self._lock:
            now = time.time()
            paused = now < self._paused_until
            return {
                "available": HAS_SERIAL,
                "connected": self._connected,
                "port": self._port_name,
                "lastVerifiedPort": self._last_verified_port,
                "paused": paused,
                "pausedRemaining": round(max(0.0, self._paused_until - now), 1) if paused else 0.0,
                "status": self._status,
                "lastPacketAge": round(now - self._last_packet_at, 1) if self._last_packet_at else None,
            }

    def send_command(self, cmd: str) -> bool:
        raw = (cmd or "").strip()
        if not raw:
            return False
        # Preserve exact case for WIFI:<ssid>|<pass>|<cloudUrl> provisioning commands
        clean = ("WIFI:" + raw[5:]) if raw[:5].upper() == "WIFI:" else raw.upper()
        with self._lock:
            if not self._ser or not self._connected:
                return False
            self._tx_queue.append(clean)
            return True

    def _close_port(self, notify: bool = False):
        was_connected = False
        with self._lock:
            ser = self._ser
            self._ser = None
            was_connected = self._connected
            self._connected = False
            self._port_name = ""
            # Reset peak & slope state on disconnect (M-06)
            self._last_gas = None
            self._last_gas_ts = None
            self._peak = 0
        if ser:
            try:
                ser.close()
            except Exception:
                pass
        if notify and was_connected:
            logger.warning("ESP32 USB port disconnected")
            try:
                self.on_disconnect()
            except Exception as exc:
                logger.warning("on_disconnect callback error: %s", exc)

    def _candidate_ports(self):
        """Return only serial ports matching known ESP32 bridge VIDs or explicit UART hints."""
        try:
            ports = list(serial.tools.list_ports.comports())
        except Exception:
            return []
        with self._lock:
            preferred = self._last_verified_port
        scored = []
        for p in ports:
            desc = f"{p.description or ''} {p.manufacturer or ''} {p.hwid or ''}".lower()
            if "bluetooth" in desc:
                continue
            vid_match = getattr(p, "vid", None) in ESP32_USB_VIDS
            hint_match = any(h in desc for h in UART_HINTS)
            if not (vid_match or hint_match):
                # Never probe unrelated COM ports (3D printers, modems, etc.)
                continue
            score = 3 if p.device == preferred else (2 if vid_match else 1)
            scored.append((score, p.device, p.description or p.device))
        scored.sort(key=lambda x: (-x[0], x[1]))
        return scored

    def _soft_reset(self, ser):
        try:
            ser.dtr = False
            ser.rts = True
            time.sleep(0.12)
            ser.rts = False
        except Exception:
            pass

    def _normalize_packet(self, raw_dict: dict, port_name: str, now_ts: Optional[float] = None) -> dict:
        now = now_ts if now_ts is not None else time.time()
        today = date.today()
        if today != self._peak_date:
            self._peak_date = today
            self._peak = 0

        gas = metrics.safe_int(raw_dict.get("gas", raw_dict.get("adc")), 0)
        # Prefer firmware-computed slope if present; otherwise compute true timestamp-based slope
        if "slope" in raw_dict and raw_dict.get("slope") is not None:
            slope = round(metrics.safe_float(raw_dict.get("slope"), 0.0), 1)
        else:
            slope = metrics.compute_slope(gas, self._last_gas, now, self._last_gas_ts)
        self._last_gas = gas
        self._last_gas_ts = now
        if gas > self._peak:
            self._peak = gas

        # Trust firmware alarm & emergency flags ONLY (fixes H-05: never override warmup/hysteresis)
        raw_alarm = metrics.safe_bool(raw_dict.get("alarm"), False)
        emergency = metrics.safe_bool(raw_dict.get("emergency"), False)

        enriched = dict(raw_dict)
        enriched.update({
            "connected": True,
            "source": f"Auto-USB ({port_name})",
            "gas": gas,
            "adc": gas,
            "slope": slope,
            "peak": self._peak,
            "fanMode": str(raw_dict.get("fanMode", "AUTO")).upper(),
            "fanOn": metrics.safe_bool(raw_dict.get("fan", raw_dict.get("fanOn")), False),
            "relayLow": metrics.safe_bool(raw_dict.get("relayLow"), True),
            "windowMode": str(raw_dict.get("windowMode", "AUTO")).upper(),
            "windowOpen": metrics.safe_bool(raw_dict.get("window", raw_dict.get("windowOpen")), False),
            "buzzerOn": metrics.safe_bool(raw_dict.get("buzzer", raw_dict.get("buzzerOn")), False),
            "muted": metrics.safe_bool(raw_dict.get("muted"), False),
            "alarm": raw_alarm,
            "emergency": emergency,
            "test": False,
        })
        return metrics.coerce_telemetry(enriched)

    def _run_loop(self):
        backoff = 1.8
        while self._running:
            if self._is_paused():
                time.sleep(0.5)
                continue

            candidates = self._candidate_ports()
            if not candidates:
                with self._lock:
                    self._status = "Waiting for ESP32 USB connection..."
                time.sleep(2.0)
                continue

            connected_any = False
            for _, port_name, _desc in candidates:
                if not self._running or self._is_paused():
                    break
                try:
                    ser = serial.Serial()
                    ser.port = port_name
                    ser.baudrate = 115200
                    ser.timeout = 0.15
                    ser.write_timeout = 1.0
                    ser.dsrdtr = False
                    ser.rtscts = False
                    ser.dtr = False
                    ser.rts = False
                    ser.open()
                    ser.dtr = False
                    ser.rts = False
                except Exception:
                    continue

                with self._lock:
                    self._ser = ser
                    self._port_name = port_name
                    self._tx_queue.clear()
                    self._status = f"Verifying ESP32 on {port_name}..."

                opened_at = time.time()
                got_json = False
                reset_sent = False

                try:
                    while self._running and not self._is_paused():
                        pending = []
                        with self._lock:
                            while self._tx_queue:
                                pending.append(self._tx_queue.popleft())
                        for out_cmd in pending:
                            try:
                                ser.write((out_cmd + "\n").encode("utf-8"))
                                ser.flush()
                                logger.info("[ESP32 TX %s] %s", port_name, out_cmd)
                            except Exception as tx_err:
                                logger.warning("[ESP32 TX ERR] %s: %s", out_cmd, tx_err)

                        raw_line = ser.readline()
                        now = time.time()
                        if raw_line:
                            line = raw_line.decode("utf-8", errors="ignore").strip()
                            if line.startswith("["):
                                logger.info("[ESP32 %s] %s", port_name, line)
                            elif line.startswith("{") and line.endswith("}"):
                                try:
                                    parsed = json.loads(line)
                                except Exception:
                                    parsed = None
                                if isinstance(parsed, dict) and ("gas" in parsed or "adc" in parsed):
                                    got_json = True
                                    connected_any = True
                                    backoff = 1.8
                                    with self._lock:
                                        self._connected = True
                                        self._last_verified_port = port_name
                                        self._last_packet_at = now
                                        self._status = f"Connected live on {port_name}"
                                    tel = self._normalize_packet(parsed, port_name, now_ts=now)
                                    self.on_telemetry(tel)
                                    continue

                        if not got_json:
                            if not reset_sent and (now - opened_at) > 2.5:
                                reset_sent = True
                                self._soft_reset(ser)
                            elif (now - opened_at) > 6.5:
                                break
                        elif (now - self._last_packet_at) > 15.0:
                            # Do NOT hard-reset a running ESP32 (avoids restarting warmup/calibration);
                            # simply close and reconnect cleanly.
                            logger.warning("No telemetry from %s for 15s; reconnecting", port_name)
                            break
                except Exception as exc:
                    logger.debug("Serial loop error on %s: %s", port_name, exc)
                finally:
                    self._close_port(notify=got_json)

            time.sleep(backoff)
            if not connected_any:
                backoff = min(10.0, backoff * 1.4)
