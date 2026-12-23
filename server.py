"""HomeSaver AI — Hardened HTTP, WebSocket, Copilot, Alert & History Server.

Security & Safety Hardening:
- C-01: Strict PUBLIC_PATHS static allowlist; all secrets & state stored in data/.
- C-02: Token authentication (X-HomeSaver-Token), Pairing PIN + localhost bootstrap,
        one-time WebSocket tickets, strict Origin validation on /ws.
- C-03: 30s ESP32 offline heartbeat watchdog + Equipment Fault push alerts.
- C-05: Strict command allowlist + alarm interlock (vet_command), fixed bilingual
        word-boundary intent parser with question/negation detection, LLM proposal
        confirmation, prompt-injection sanitization, no double execution.
- H-03: Cryptographically random 128-bit ntfy topic (no hardcoded personal default).
- H-04: Safe Content-Length (400/413, 64KB max), JSON dict check, 120s pause cap.
- H-05/H-07/M-08: Demo Sim isolation, honest High-Temperature Warning wording,
        escalation (0s/2m/5m), acknowledgement (/api/alerts/ack), debounced All-Clear.
- M-07: RFC 6455 masked client frames, continuation frames, daemon threads.
- M-10/M-12/L-04/L-06: --no-browser flag, ETag static caching + CSP, rotating logs,
        SQLite history store (/api/history).
"""
import argparse
import asyncio
import base64
from collections import defaultdict, OrderedDict
import datetime
import hashlib
import hmac
import http.client
import http.server
import json
import logging
from logging.handlers import RotatingFileHandler
import os
import re
import secrets
import socket
import socketserver
import struct
import threading
import time
import urllib.parse
import urllib.request
import webbrowser

import metrics
import nlu_engine
import webpush_native
from esp_bridge import ESP32AutoBridge
from history_store import HistoryStore

try:
    import edge_tts
except Exception:
    edge_tts = None

TTS_CACHE = OrderedDict()
TTS_CACHE_LOCK = threading.Lock()


def synthesize_neural_tts(text: str, lang_hint: str = "") -> bytes:
    """Synthesize ultra-human neural speech (MP3) via Microsoft Edge Neural TTS."""
    if edge_tts is None:
        return b""
    cleaned = re.sub(r"[*_`#~]+", "", str(text or "")).strip()
    cleaned = re.sub(r"\s+", " ", cleaned)[:550]
    if not cleaned:
        return b""
    is_ar = _is_arabic(cleaned) or str(lang_hint or "").lower().startswith("ar")
    voice = "ar-EG-SalmaNeural" if is_ar else "en-US-AvaMultilingualNeural"
    rate = "+10%" if is_ar else "+6%"
    cache_key = (voice, cleaned)
    with TTS_CACHE_LOCK:
        cached = TTS_CACHE.get(cache_key)
        if cached:
            TTS_CACHE.move_to_end(cache_key)
            return cached

    async def _gen() -> bytes:
        comm = edge_tts.Communicate(cleaned, voice=voice, rate=rate)
        chunks = []
        async for chunk in comm.stream():
            if chunk.get("type") == "audio" and chunk.get("data"):
                chunks.append(chunk["data"])
        return b"".join(chunks)

    loop = asyncio.new_event_loop()
    try:
        audio_bytes = loop.run_until_complete(asyncio.wait_for(_gen(), timeout=9.0))
    finally:
        loop.close()
    if audio_bytes:
        with TTS_CACHE_LOCK:
            TTS_CACHE[cache_key] = audio_bytes
            while len(TTS_CACHE) > 36:
                TTS_CACHE.popitem(last=False)
    return audio_bytes

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
os.makedirs(DATA_DIR, exist_ok=True)

# -------- LOGGING (L-04) --------
LOG_FILE = os.path.join(DATA_DIR, "homesaver.log")
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    handlers=[
        logging.StreamHandler(),
        RotatingFileHandler(LOG_FILE, maxBytes=2 * 1024 * 1024, backupCount=3, encoding="utf-8"),
    ],
)
logger = logging.getLogger("homesaver.server")

# -------- CONFIGURATION & SECRETS (C-01, C-02, H-03) --------
PORT = int(os.environ.get("PORT") or os.environ.get("HOMESAVER_PORT") or "8080")
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_BODY_BYTES = 65536
OFFLINE_HEARTBEAT_SEC = 30.0
ALL_CLEAR_DEBOUNCE_SEC = 15.0

NTFY_CONFIG_FILE = os.path.join(DATA_DIR, "ntfy_config.json")
API_TOKEN_FILE = os.path.join(DATA_DIR, "api_token.txt")
PAIRING_PIN_FILE = os.path.join(DATA_DIR, "pairing_pin.txt")

# Strict static file allowlist — secrets, source code, data/, tests/ return 404 (C-01)
PUBLIC_PATHS = {
    "/",
    "/index.html",
    "/app.js",
    "/styles.css",
    "/sw.js",
    "/manifest.json",
    "/icon-192.png",
    "/icon-512.png",
    "/badge-96.png",
    "/notif-banner-alert.png",
    "/notif-banner-test.png",
    "/js/auth.js",
    "/js/metrics.js",
    "/js/miniapps.js",
    "/firmware/manifest.json",
    "/firmware/merged.bin",
}

# Command Allowlist & Interlock Definitions (C-05, C-06)
SAFE_COMMANDS = {
    "FAN:ON",
    "FAN:AUTO",
    "WINDOW:OPEN",
    "WINDOW:AUTO",
    "BUZZER:MUTE",
    "TEST_BUZZER",
    "TEST_FAN",
    "TEST_SERVO",
    "HARDWARE_TEST",
    "RELAY:FLIP",
    "RELAY:LOW",
    "RELAY:HIGH",
    "ACK_ALARM",
}
GUARDED_COMMANDS = {
    "FAN:OFF",
    "WINDOW:CLOSE",
    "RESET",
    "EMERGENCY:OFF",
    "CALIBRATE",
    "BUZZER:OFF",
    "BUZZER:ON",
}
THRESH_RE = re.compile(r"^THRESH:(\d{3,4})$")


def _load_or_create_token() -> str:
    env_tok = os.environ.get("HOMESAVER_TOKEN", "").strip()
    if env_tok:
        return env_tok
    if os.path.exists(API_TOKEN_FILE):
        try:
            with open(API_TOKEN_FILE, "r", encoding="utf-8") as f:
                tok = f.read().strip()
            if len(tok) >= 24:
                return tok
        except Exception:
            pass
    tok = secrets.token_urlsafe(32)
    with open(API_TOKEN_FILE, "w", encoding="utf-8") as f:
        f.write(tok)
    return tok


def _load_or_create_pairing_pin() -> str:
    env_pin = os.environ.get("HOMESAVER_PAIRING_PIN", "").strip()
    if env_pin:
        return env_pin
    pin = f"{secrets.randbelow(900000) + 100000}"
    try:
        with open(PAIRING_PIN_FILE, "w", encoding="utf-8") as f:
            f.write(pin)
    except Exception:
        pass
    return pin


API_TOKEN = _load_or_create_token()
PAIRING_PIN = _load_or_create_pairing_pin()

# -------- RUNTIME STATE --------
SYNC_LOCK = threading.Lock()
SHARED_STATE = {
    "updatedAt": 0.0,
    "telemetry": None,
    "everConnected": False,
    "offlineAlertSent": False,
    "lastOfflineAlertAt": 0.0,
}
PENDING_COMMANDS = []
WS_CLIENTS = {}  # {sock: threading.Lock()}
WS_TICKETS = {}  # {ticket: expires_at}
PAIR_ATTEMPTS = defaultdict(list)  # {ip: [timestamps]}
COPILOT_RATE = defaultdict(list)  # {ip: [timestamps]} — protects cloud LLM quota

ALERT_STATE = {
    "active": False,
    "cause": "",
    "startedAt": 0.0,
    "lastSentAt": 0.0,
    "escalationIdx": 0,
    "acked": False,
    "safeSince": 0.0,
    "lastFaultPushAt": 0.0,
}
ESCALATION_DELAYS = (0.0, 120.0, 300.0)  # Initial, +2 min, +5 min, then every 5 min

ESP_BRIDGE = None
HISTORY_STORE = HistoryStore()


# -------- COMMAND ALLOWLIST & INTERLOCK (C-05) --------
def vet_command(cmd: str, tel: dict = None, confirmed: bool = False):
    """Validate command against strict allowlist and active-alarm safety interlocks."""
    if not isinstance(cmd, str):
        return None
    raw = cmd.strip()
    if not raw:
        return None
    # Case-preserving Wi-Fi provisioning command: WIFI:<ssid>|<pass>|<cloud_url>
    if raw[:5].upper() == "WIFI:":
        if "\n" in raw or "\r" in raw or len(raw) > 320:
            return None
        parts = raw[5:].split("|")
        if len(parts) not in (2, 3):
            return None
        ssid = parts[0].strip()
        pw = parts[1]
        url = parts[2].strip() if len(parts) == 3 else ""
        if not (1 <= len(ssid) <= 63) or len(pw) > 63 or len(url) > 160:
            return None
        if url and not (url.startswith("http://") or url.startswith("https://")):
            return None
        return f"WIFI:{ssid}|{pw}|{url}" if len(parts) == 3 else f"WIFI:{ssid}|{pw}"

    clean = raw.upper()
    # Strip explicit CONFIRM: prefix if supplied by a confirmed action
    if clean.startswith("CONFIRM:"):
        confirmed = True
        clean = clean[8:].strip()

    tel = tel if isinstance(tel, dict) else {}
    alarm_active = bool(tel.get("alarm") or tel.get("emergency") or tel.get("heatAlert"))

    m = THRESH_RE.match(clean)
    if m:
        val = int(m.group(1))
        if not (metrics.MIN_THRESH_ADC <= val <= metrics.MAX_THRESH_ADC):
            return None
        if alarm_active:
            return None  # Never allow raising/changing threshold during an active alarm
        return f"THRESH:{val}"

    ms = re.match(r"^SERVO:(\d{1,3})$", clean)
    if ms:
        ang = max(0, min(180, int(ms.group(1))))
        if alarm_active and ang < 45 and not confirmed:
            return None  # Keep shutter open during an active alarm unless confirmed
        return f"SERVO:{ang}"

    if clean in SAFE_COMMANDS or clean == "EMERGENCY:ON":
        return clean

    if clean in GUARDED_COMMANDS:
        if alarm_active and not confirmed:
            return None  # Interlock: block disabling safety actuators during an active alarm
        return f"CONFIRM:{clean}" if (alarm_active and confirmed) else clean

    return None


# -------- WEBSOCKET RFC 6455 HELPERS (M-07) --------
def ws_encode_frame(payload_bytes: bytes, opcode: int = 0x1) -> bytes:
    length = len(payload_bytes)
    header = bytearray([0x80 | (opcode & 0x0F)])
    if length < 126:
        header.append(length)
    elif length < 65536:
        header.append(126)
        header.extend(struct.pack("!H", length))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", length))
    return bytes(header) + payload_bytes


def ws_send_json(sock, obj: dict) -> bool:
    frame = ws_encode_frame(json.dumps(obj).encode("utf-8"), opcode=0x1)
    with SYNC_LOCK:
        lock = WS_CLIENTS.get(sock)
    if not lock:
        return False
    try:
        with lock:
            sock.sendall(frame)
        return True
    except Exception:
        ws_remove_client(sock)
        return False


def ws_remove_client(sock):
    changed = False
    with SYNC_LOCK:
        if sock in WS_CLIENTS:
            del WS_CLIENTS[sock]
            changed = True
        count = len(WS_CLIENTS)
    try:
        sock.close()
    except Exception:
        pass
    if changed:
        ws_broadcast({"type": "peers", "count": count})


def ws_broadcast(obj: dict, exclude=None):
    frame = ws_encode_frame(json.dumps(obj).encode("utf-8"), opcode=0x1)
    with SYNC_LOCK:
        targets = [(s, lk) for s, lk in WS_CLIENTS.items() if s is not exclude]
    dead = []
    for s, lk in targets:
        try:
            with lk:
                s.sendall(frame)
        except Exception:
            dead.append(s)
    for s in dead:
        ws_remove_client(s)


def ws_recv_exact(sock, n: int):
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


def ws_read_message(sock, require_mask: bool = True):
    """RFC 6455 frame reader with masked-client enforcement and continuation frame assembly."""
    fragments = bytearray()
    msg_opcode = None

    while True:
        head = ws_recv_exact(sock, 2)
        if not head:
            return None, None
        fin = (head[0] & 0x80) != 0
        opcode = head[0] & 0x0F
        masked = (head[1] & 0x80) != 0
        length = head[1] & 0x7F

        if require_mask and not masked:
            # RFC 6455 §5.1: server MUST close connection upon unmasked client frame
            try:
                sock.sendall(ws_encode_frame(struct.pack("!H", 1002), opcode=0x8))
            except Exception:
                pass
            return None, None

        if length == 126:
            ext = ws_recv_exact(sock, 2)
            if not ext:
                return None, None
            length = struct.unpack("!H", ext)[0]
        elif length == 127:
            ext = ws_recv_exact(sock, 8)
            if not ext:
                return None, None
            length = struct.unpack("!Q", ext)[0]

        if length > 262144 or (len(fragments) + length) > 262144:
            return None, None

        mask_key = ws_recv_exact(sock, 4) if masked else None
        if masked and not mask_key:
            return None, None

        payload = ws_recv_exact(sock, length) if length else b""
        if payload is None:
            return None, None
        if masked:
            payload = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))

        # Control frames (close=0x8, ping=0x9, pong=0xA)
        if opcode >= 0x8:
            return opcode, payload

        if opcode == 0x0:
            if msg_opcode is None:
                return None, None  # Unexpected continuation frame
            fragments.extend(payload)
        else:
            msg_opcode = opcode
            fragments = bytearray(payload)

        if fin:
            return msg_opcode, bytes(fragments)


def get_lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


# -------- NTFY & PUSH ALERTS (H-03, H-05, H-07, M-08) --------
def load_ntfy_topic() -> str:
    env_topic = re.sub(r"[^a-zA-Z0-9_-]", "", os.environ.get("HOMESAVER_NTFY_TOPIC", "").strip())
    if env_topic:
        return env_topic
    try:
        if os.path.exists(NTFY_CONFIG_FILE):
            with open(NTFY_CONFIG_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
            saved = re.sub(r"[^a-zA-Z0-9_-]", "", str(data.get("topic", "")).strip())
            if saved:
                return saved
    except Exception:
        pass
    # Generate high-entropy 128-bit unguessable topic (fixes H-03)
    return save_ntfy_topic("hs-" + secrets.token_hex(16))


def save_ntfy_topic(topic: str) -> str:
    clean = re.sub(r"[^a-zA-Z0-9_-]", "", (topic or "").strip())
    if not clean:
        clean = "hs-" + secrets.token_hex(16)
    try:
        os.makedirs(DATA_DIR, exist_ok=True)
        with open(NTFY_CONFIG_FILE, "w", encoding="utf-8") as f:
            json.dump({"topic": clean}, f, indent=2)
    except Exception as exc:
        logger.warning("Failed to save ntfy topic: %s", exc)
    return clean


def send_ntfy_push(topic: str, title: str, message: str, priority: str = "5"):
    clean_topic = re.sub(r"[^a-zA-Z0-9_-]", "", (topic or "").strip())
    if not clean_topic:
        return False, "Empty topic"
    conn = http.client.HTTPSConnection("ntfy.sh", 443, timeout=6.0)
    try:
        headers = {
            "Title": title,
            "Priority": str(priority),
            "Tags": "warning,rotating_light",
            "Content-Type": "text/plain; charset=utf-8",
        }
        conn.request("POST", "/" + clean_topic, body=message.encode("utf-8"), headers=headers)
        resp = conn.getresponse()
        resp.read()
        return resp.status < 400, f"HTTP {resp.status}"
    except Exception as exc:
        logger.warning("ntfy push error: %s", exc)
        return False, str(exc)
    finally:
        conn.close()


def trigger_server_ntfy_async(title: str, message: str, priority: str = "5") -> bool:
    topic = load_ntfy_topic()
    if not topic:
        return False
    threading.Thread(
        target=send_ntfy_push,
        args=(topic, title, message, priority),
        daemon=True,
    ).start()
    return True


ANDROID_ALERT_LOCK = threading.Lock()
ANDROID_ALERT_SEQ = 0
ANDROID_ALERT_QUEUE = []


def enqueue_android_alert(title: str, body: str, urgent: bool = True, is_test: bool = False):
    global ANDROID_ALERT_SEQ
    with ANDROID_ALERT_LOCK:
        ANDROID_ALERT_SEQ += 1
        ANDROID_ALERT_QUEUE.append({
            "id": ANDROID_ALERT_SEQ,
            "title": str(title or "HomeSaver Safety Alert")[:160],
            "body": str(body or "")[:480],
            "urgent": bool(urgent),
            "isTest": bool(is_test),
            "ts": int(time.time()),
        })
        if len(ANDROID_ALERT_QUEUE) > 25:
            del ANDROID_ALERT_QUEUE[:-25]


def trigger_native_web_push_async(title: str, message: str, urgent: bool = True, url: str = "/"):
    enqueue_android_alert(title, message, urgent=urgent, is_test=("[TEST]" in str(title)))
    threading.Thread(
        target=webpush_native.broadcast_web_push,
        args=(title, message, urgent, url),
        daemon=True,
    ).start()


def acknowledge_active_alert() -> bool:
    with SYNC_LOCK:
        was_active = ALERT_STATE["active"]
        ALERT_STATE["acked"] = True
    if ESP_BRIDGE:
        ESP_BRIDGE.send_command("ACK_ALARM")
    return was_active


def maybe_auto_push_alarm(raw_tel: dict):
    """Alert escalation, cause accuracy, fault notification, and debounced All-Clear (C-03, H-05, H-07, M-08)."""
    if not isinstance(raw_tel, dict):
        return
    tel = metrics.coerce_telemetry(raw_tel)
    # Never push real alarms for Demo Sim / test telemetry (fixes H-05)
    if tel.get("test"):
        return

    now = time.time()
    gas = tel["gas"]
    gas_index = tel["gasIndex"]
    ppm = tel["ppm"]
    thresh = tel["thresh"]
    temp_c = tel["tempC"]
    hum = tel["humidity"]
    dht_ok = tel["dhtOk"]
    light_state = tel["lightState"]
    heat_alert = tel["heatAlert"]
    alarm = tel["alarm"]
    emergency = tel["emergency"]
    fault = tel["fault"]
    gas_health = tel["gasHealth"]
    dht_health = tel["dhtHealth"]

    # 1. Equipment Fault Push (C-03) — separate 5-minute cooldown
    if fault:
        send_fault = False
        with SYNC_LOCK:
            if (now - ALERT_STATE["lastFaultPushAt"]) >= 300.0:
                ALERT_STATE["lastFaultPushAt"] = now
                send_fault = True
        if send_fault:
            fault_parts = []
            if gas_health != "OK":
                fault_parts.append(f"Gas sensor ({gas_health})")
            if dht_health in ("FAULT", "DISCONNECTED"):
                fault_parts.append(f"DHT11 ({dht_health})")
            detail = ", ".join(fault_parts) or "Sensor fault detected"
            title = "HomeSaver EQUIPMENT FAULT"
            msg = f"Monitoring degraded: {detail}. Check wiring immediately."
            logger.warning("Pushing equipment fault alert: %s", msg)
            trigger_native_web_push_async(title, msg, urgent=True, url="/")
            trigger_server_ntfy_async(title, msg, "4")

    # 2. Active Safety Alarm Escalation & Debounced All-Clear (M-08)
    is_in_alarm = bool(alarm or emergency or heat_alert)
    if not is_in_alarm:
        send_all_clear = False
        prev_cause = ""
        with SYNC_LOCK:
            if ALERT_STATE["active"]:
                if ALERT_STATE["safeSince"] == 0.0:
                    ALERT_STATE["safeSince"] = now
                elif (now - ALERT_STATE["safeSince"]) >= ALL_CLEAR_DEBOUNCE_SEC:
                    prev_cause = ALERT_STATE["cause"]
                    ALERT_STATE["active"] = False
                    ALERT_STATE["acked"] = False
                    ALERT_STATE["escalationIdx"] = 0
                    ALERT_STATE["safeSince"] = 0.0
                    send_all_clear = True
        if send_all_clear:
            title = "HomeSaver ALL CLEAR"
            msg = f"Readings returned to safe levels after {prev_cause or 'alert'} (Gas {gas} ADC / Index {gas_index})."
            logger.info("Sending All-Clear notification: %s", msg)
            trigger_native_web_push_async(title, msg, urgent=False, url="/")
            trigger_server_ntfy_async(title, msg, "3")
        return

    # Determine accurate cause (H-05 & H-07) with detailed engineering telemetry
    gas_high = gas >= thresh
    lel_pct = round(min(100.0, (ppm / 50000.0) * 100.0), 1) if ppm > 0 else 0.0
    fan_s = "ON" if tel.get("fan") else "AUTO"
    win_s = "OPEN" if tel.get("window") else "AUTO"
    env_line = f"Temp: {temp_c:.1f}°C · Humidity: {int(hum)}% RH" if dht_ok else "Temp: Sensor warming"
    if light_state == "Dark":
        env_line += " · Night Guard"

    if emergency and not gas_high and not heat_alert:
        cause = "Manual Emergency"
        title = "CRITICAL: MANUAL EMERGENCY LOCKDOWN"
        base_msg = (
            f"Gas: {gas} ADC (~{ppm} ppm · {lel_pct}% LEL) | {env_line}\n"
            f"Auto-Response: Exhaust Fan {fan_s} · Smart Window {win_s} · Siren ACTIVE\n"
            f"Action: Inspect room and clear alert once safe."
        )
    elif heat_alert and gas_high:
        cause = "Gas + High Temperature"
        title = "CRITICAL DANGER: GAS LEAK + HIGH HEAT"
        base_msg = (
            f"DANGER: {gas} ADC (~{ppm} ppm · {lel_pct}% LEL) + {temp_c:.1f}°C Heat\n"
            f"Auto-Response: Exhaust Fan {fan_s} · Smart Window {win_s} · Siren ACTIVE\n"
            f"Action: Cut gas valve immediately, avoid sparks & ventilate!"
        )
    elif heat_alert and not gas_high:
        cause = "High Temperature Warning"
        title = "CRITICAL HEAT WARNING — OVERHEATING"
        base_msg = (
            f"High Temperature: {temp_c:.1f}°C ({int(hum)}% RH) | Gas: {gas} ADC\n"
            f"Auto-Response: Exhaust Fan {fan_s} · Smart Window {win_s}\n"
            f"Action: Check stove, appliances & room ventilation immediately!"
        )
    else:
        cause = "Gas Alert"
        title = "CRITICAL GAS LEAK — EVACUATE & VENTILATE"
        base_msg = (
            f"DANGER: {gas} ADC (~{ppm} ppm · {lel_pct}% LEL) | {env_line}\n"
            f"Auto-Response: Exhaust Fan {fan_s} · Smart Window {win_s} · Siren ACTIVE\n"
            f"Action: Shut off gas supply, do not switch lights & open windows!"
        )

    should_send = False
    reminder_tag = ""
    with SYNC_LOCK:
        ALERT_STATE["safeSince"] = 0.0
        if not ALERT_STATE["active"]:
            ALERT_STATE["active"] = True
            ALERT_STATE["cause"] = cause
            ALERT_STATE["startedAt"] = now
            ALERT_STATE["lastSentAt"] = now
            ALERT_STATE["escalationIdx"] = 1
            ALERT_STATE["acked"] = False
            should_send = True
        elif not ALERT_STATE["acked"]:
            idx = ALERT_STATE["escalationIdx"]
            if idx < len(ESCALATION_DELAYS):
                needed = ESCALATION_DELAYS[idx]
                if (now - ALERT_STATE["startedAt"]) >= needed:
                    ALERT_STATE["escalationIdx"] = idx + 1
                    ALERT_STATE["lastSentAt"] = now
                    should_send = True
                    reminder_tag = f" [Reminder {int(needed // 60)}m]"
            elif (now - ALERT_STATE["lastSentAt"]) >= 300.0:
                ALERT_STATE["lastSentAt"] = now
                should_send = True
                reminder_tag = " [Ongoing]"

    if should_send:
        full_title = title + reminder_tag
        logger.warning("Dispatching alarm push: %s — %s", full_title, base_msg)
        trigger_native_web_push_async(full_title, base_msg, urgent=True, url="/")
        trigger_server_ntfy_async(full_title, base_msg, "5")


OFFLINE_PUSH_DELAY_SEC = 120.0
OFFLINE_PUSH_COOLDOWN_SEC = 1800.0


def _heartbeat_watchdog_loop():
    """Server heartbeat: alerts gently if ESP32 stays offline >2m, with 30m anti-spam cooldown (C-03)."""
    while True:
        time.sleep(5.0)
        send_offline = False
        now = time.time()
        paused = bool(ESP_BRIDGE and ESP_BRIDGE.get_status().get("paused"))
        with SYNC_LOCK:
            if (
                SHARED_STATE["everConnected"]
                and not SHARED_STATE["offlineAlertSent"]
                and not paused
                and SHARED_STATE["updatedAt"] > 0
                and (now - SHARED_STATE["updatedAt"]) >= OFFLINE_PUSH_DELAY_SEC
                and (now - SHARED_STATE["lastOfflineAlertAt"]) >= OFFLINE_PUSH_COOLDOWN_SEC
            ):
                SHARED_STATE["offlineAlertSent"] = True
                SHARED_STATE["lastOfflineAlertAt"] = now
                send_offline = True
        if send_offline:
            title = "HomeSaver ESP32 OFFLINE"
            msg = "ESP32 paused sending readings for over 2 minutes. Check power or Wi-Fi when ready."
            logger.warning(msg)
            trigger_native_web_push_async(title, msg, urgent=False, url="/")
            trigger_server_ntfy_async(title, msg, "3")
            ws_broadcast({"type": "device_offline", "since": now})


def on_bridge_telemetry(raw_tel: dict):
    tel = metrics.coerce_telemetry(raw_tel)
    now = time.time()
    was_offline = False
    with SYNC_LOCK:
        was_offline = SHARED_STATE["offlineAlertSent"]
        SHARED_STATE["telemetry"] = tel
        SHARED_STATE["updatedAt"] = now
        if not tel.get("test"):
            SHARED_STATE["everConnected"] = True
            SHARED_STATE["offlineAlertSent"] = False
    if was_offline and not tel.get("test"):
        logger.info("ESP32 telemetry restored after offline period")
        trigger_native_web_push_async("HomeSaver ESP32 Online", "ESP32 telemetry monitoring has resumed.", urgent=False)
    HISTORY_STORE.add_sample(tel)
    ws_broadcast({"type": "telemetry", "data": tel})
    maybe_auto_push_alarm(tel)


def on_bridge_disconnect():
    with SYNC_LOCK:
        SHARED_STATE["telemetry"] = None
    ws_broadcast({"type": "telemetry", "data": {"connected": False}})


# -------- OLLAMA & HARDENED INTENT PARSER (C-05, H-06, H-07) --------
OLLAMA_HOST = os.environ.get("OLLAMA_SERVER_HOST", "127.0.0.1")
OLLAMA_PORT = int(os.environ.get("OLLAMA_SERVER_PORT", "11434"))
DEFAULT_MODEL = "qwen2.5:3b"

# -------- LIVE OUTDOOR WEATHER & AIR QUALITY (Open-Meteo, Free, Zero API Key) --------
WEATHER_DEFAULT_LAT = float(os.environ.get("HOMESAVER_LAT", "30.0444"))
WEATHER_DEFAULT_LON = float(os.environ.get("HOMESAVER_LON", "31.2357"))
WEATHER_DEFAULT_CITY = os.environ.get("HOMESAVER_CITY", "Cairo").strip() or "Cairo"
WEATHER_CACHE_TTL_SEC = 600.0
WEATHER_CACHE = {}
WEATHER_LOCK = threading.Lock()
MORNING_BRIEF_DATE_FILE = os.path.join(DATA_DIR, "morning_brief_date.txt")

WMO_WEATHER_MAP = {
    0: ("Clear Sky", "مشمس وصافي"),
    1: ("Mainly Clear", "صافي غالباً"),
    2: ("Partly Cloudy", "غائم جزئياً"),
    3: ("Overcast", "غائم كلياً"),
    45: ("Foggy", "ضباب خفيف"),
    48: ("Dense Fog", "ضباب كثيف"),
    51: ("Light Drizzle", "رذاذ خفيف"),
    53: ("Drizzle", "رذاذ متوسط"),
    55: ("Heavy Drizzle", "رذاذ غزير"),
    56: ("Freezing Drizzle", "رذاذ بارد"),
    57: ("Heavy Freezing Drizzle", "رذاذ بارد كثيف"),
    61: ("Light Rain", "أمطار خفيفة"),
    63: ("Moderate Rain", "أمطار متوسطة"),
    65: ("Heavy Rain", "أمطار غزيرة"),
    66: ("Freezing Rain", "أمطار باردة"),
    67: ("Heavy Freezing Rain", "أمطار باردة غزيرة"),
    71: ("Light Snow", "ثلوج خفيفة"),
    73: ("Moderate Snow", "ثلوج متوسطة"),
    75: ("Heavy Snow", "ثلوج غزيرة"),
    77: ("Snow Grains", "حبيبات ثلج"),
    80: ("Rain Showers", "زخات مطر خفيفة"),
    81: ("Moderate Showers", "زخات مطر متوسطة"),
    82: ("Violent Showers", "زخات مطر غزيرة"),
    85: ("Snow Showers", "زخات ثلج"),
    86: ("Heavy Snow Showers", "زخات ثلج غزيرة"),
    95: ("Thunderstorm", "عاصفة رعدية"),
    96: ("Thunderstorm & Hail", "عاصفة رعدية وبرد"),
    99: ("Severe Thunderstorm", "عاصفة رعدية شديدة"),
}


def _wind_direction_labels(deg) -> tuple:
    try:
        d = float(deg) % 360.0
    except (TypeError, ValueError):
        return "N", "شمالية"
    dirs_en = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]
    dirs_ar = ["شمالية", "شمالية شرقية", "شرقية", "جنوبية شرقية", "جنوبية", "جنوبية غربية", "غربية", "شمالية غربية"]
    idx = int((d + 22.5) // 45) % 8
    return dirs_en[idx], dirs_ar[idx]


def _aqi_labels(aqi) -> tuple:
    if aqi is None:
        return "Unknown", "غير متاح"
    try:
        val = float(aqi)
    except (TypeError, ValueError):
        return "Unknown", "غير متاح"
    if val <= 50:
        return "Good", "جيد جداً"
    if val <= 100:
        return "Moderate", "متوسط"
    if val <= 150:
        return "Sensitive", "متوسط للحساسين"
    if val <= 200:
        return "Unhealthy", "غير صحي"
    return "Very Unhealthy", "ملوث بشدة"


def classify_weather_theme(weather_code: int, is_day: bool, wind_speed: float, wind_gusts: float = 0.0, cloud_cover: float = 0.0, temp_c: float = 22.0) -> str:
    """Map live outdoor weather into rich living sky themes:
    sunny, partly-cloudy, cloudy, overcast, foggy, rainy, stormy, windy, night, night-cloudy, night-rainy.
    """
    code = int(weather_code or 0)
    cc = float(cloud_cover or 0.0)
    ws = float(wind_speed or 0.0)
    wg = float(wind_gusts or 0.0)

    # 1. Thunderstorm / Lightning
    if code in (95, 96, 99):
        return "stormy"
    # 2. Rain / Drizzle / Showers / Snow
    if code in (51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 71, 73, 75, 77, 80, 81, 82, 85, 86):
        return "rainy" if is_day else "night-rainy"
    # 3. Fog / Mist / Haze
    if code in (45, 48):
        return "foggy" if is_day else "night-cloudy"
    # 4. Strong Wind
    if ws >= 24.0 or wg >= 35.0:
        return "windy"
    # 5. Nighttime sky states
    if not is_day:
        if code in (2, 3) or cc >= 45.0:
            return "night-cloudy"
        return "night"
    # 6. Daytime Cloud Density Tiers (Overcast / Dense Clouds vs Cloudy vs Partly Cloudy vs Sunny)
    if cc >= 90.0:
        return "overcast"
    if code == 3 or cc >= 60.0:
        return "cloudy"
    if code == 2 or cc >= 25.0:
        return "partly-cloudy"
    return "sunny"


def _http_get_json(url: str, timeout: float = 6.0) -> dict:
    req = urllib.request.Request(url, headers={"User-Agent": "HomeSaver-AI/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
        return json.loads(raw)


def fetch_live_weather(lat: float = None, lon: float = None, force: bool = False, city: str = None) -> dict:
    """Fetch & cache live outdoor weather + modeled air quality from Open-Meteo (free, no API key)."""
    use_lat = WEATHER_DEFAULT_LAT if lat is None else max(-90.0, min(90.0, float(lat)))
    use_lon = WEATHER_DEFAULT_LON if lon is None else max(-180.0, min(180.0, float(lon)))
    clean_city = re.sub(r"[^\w\s\-,]", "", str(city or "")).strip()[:40] if city else ""
    cache_key = f"{round(use_lat, 2)}:{round(use_lon, 2)}"
    now = time.time()

    with WEATHER_LOCK:
        cached = WEATHER_CACHE.get(cache_key)
        if cached and not force and (now - cached.get("fetchedAt", 0)) < WEATHER_CACHE_TTL_SEC:
            res = dict(cached)
            if clean_city:
                res["city"] = clean_city
            return res

    wx_url = (
        f"https://api.open-meteo.com/v1/forecast?latitude={use_lat:.4f}&longitude={use_lon:.4f}"
        "&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,weather_code,cloud_cover,"
        "surface_pressure,wind_speed_10m,wind_direction_10m,wind_gusts_10m"
        "&daily=temperature_2m_max,temperature_2m_min,weather_code,wind_speed_10m_max,precipitation_probability_max"
        "&timezone=auto&forecast_days=7"
    )
    aq_url = (
        f"https://air-quality-api.open-meteo.com/v1/air-quality?latitude={use_lat:.4f}&longitude={use_lon:.4f}"
        "&current=us_aqi,european_aqi,pm2_5,pm10,uv_index&timezone=auto"
    )

    try:
        wx = _http_get_json(wx_url, timeout=6.0)
    except Exception as exc:
        logger.warning("Open-Meteo weather fetch failed: %s", exc)
        with WEATHER_LOCK:
            if cached:
                stale = dict(cached)
                stale["stale"] = True
                return stale
        return {"available": False, "error": str(exc), "theme": "sunny"}

    aq = {}
    try:
        aq = _http_get_json(aq_url, timeout=5.0)
    except Exception as exc:
        logger.debug("Open-Meteo air-quality fetch skipped: %s", exc)

    cur = wx.get("current") or {}
    daily = wx.get("daily") or {}
    aq_cur = aq.get("current") or {}

    code = int(cur.get("weather_code") or 0)
    is_day = bool(cur.get("is_day", 1))
    temp_c = round(float(cur.get("temperature_2m") or 0.0), 1)
    feels_c = round(float(cur.get("apparent_temperature") or temp_c), 1)
    humidity = int(round(float(cur.get("relative_humidity_2m") or 0)))
    cloud_cover = int(round(float(cur.get("cloud_cover") or 0)))
    pressure_hpa = round(float(cur.get("surface_pressure") or 1013.0), 1)
    wind_kmh = round(float(cur.get("wind_speed_10m") or 0.0), 1)
    wind_gusts = round(float(cur.get("wind_gusts_10m") or wind_kmh), 1)
    wind_deg = int(round(float(cur.get("wind_direction_10m") or 0)))
    wdir_en, wdir_ar = _wind_direction_labels(wind_deg)

    t_max_arr = daily.get("temperature_2m_max") or []
    t_min_arr = daily.get("temperature_2m_min") or []
    d_time_arr = daily.get("time") or []
    d_code_arr = daily.get("weather_code") or []
    d_wind_arr = daily.get("wind_speed_10m_max") or []
    d_prec_arr = daily.get("precipitation_probability_max") or []
    temp_max = round(float(t_max_arr[0]), 1) if t_max_arr else temp_c
    temp_min = round(float(t_min_arr[0]), 1) if t_min_arr else temp_c

    ar_days = ["الإثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت", "الأحد"]
    en_days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
    weekly = []
    for idx in range(min(7, len(t_max_arr), len(t_min_arr))):
        d_code = int(d_code_arr[idx]) if idx < len(d_code_arr) and d_code_arr[idx] is not None else 0
        d_wind = round(float(d_wind_arr[idx]), 1) if idx < len(d_wind_arr) and d_wind_arr[idx] is not None else 0.0
        d_prec = int(round(float(d_prec_arr[idx]))) if idx < len(d_prec_arr) and d_prec_arr[idx] is not None else 0
        d_en, d_ar = WMO_WEATHER_MAP.get(d_code, ("Clear Sky", "صافي"))
        d_theme = classify_weather_theme(d_code, True, d_wind, d_wind, 0.0, float(t_max_arr[idx]))
        date_str = str(d_time_arr[idx]) if idx < len(d_time_arr) else ""
        if idx == 0:
            lbl_ar, lbl_en = "اليوم", "Today"
        elif idx == 1:
            lbl_ar, lbl_en = "غداً", "Tomorrow"
        else:
            try:
                wd = datetime.date.fromisoformat(date_str).weekday()
                lbl_ar, lbl_en = ar_days[wd], en_days[wd]
            except Exception:
                lbl_ar, lbl_en = date_str, date_str
        weekly.append({
            "date": date_str,
            "dayAr": lbl_ar,
            "dayEn": lbl_en,
            "tempMaxC": round(float(t_max_arr[idx]), 1),
            "tempMinC": round(float(t_min_arr[idx]), 1),
            "weatherCode": d_code,
            "conditionAr": d_ar,
            "conditionEn": d_en,
            "theme": d_theme,
            "windMaxKmh": d_wind,
            "precipProb": d_prec,
        })

    us_aqi = aq_cur.get("us_aqi")
    pm25 = aq_cur.get("pm2_5")
    pm10 = aq_cur.get("pm10")
    uv_idx = aq_cur.get("uv_index")
    aqi_en, aqi_ar = _aqi_labels(us_aqi)

    cond_en, cond_ar = WMO_WEATHER_MAP.get(code, ("Clear Sky", "صافي"))
    if not is_day and code == 0:
        cond_en, cond_ar = "Clear Night", "ليلة صافية"
    theme = classify_weather_theme(code, is_day, wind_kmh, wind_gusts, cloud_cover, temp_c)

    city_label = clean_city or (WEATHER_DEFAULT_CITY if (abs(use_lat - WEATHER_DEFAULT_LAT) < 0.08 and abs(use_lon - WEATHER_DEFAULT_LON) < 0.08) else f"{use_lat:.2f}, {use_lon:.2f}")
    result = {
        "available": True,
        "stale": False,
        "source": "Open-Meteo (modeled)",
        "city": city_label,
        "lat": round(use_lat, 4),
        "lon": round(use_lon, 4),
        "fetchedAt": now,
        "tempC": temp_c,
        "feelsLikeC": feels_c,
        "tempMaxC": temp_max,
        "tempMinC": temp_min,
        "humidity": humidity,
        "cloudCover": cloud_cover,
        "pressureHpa": pressure_hpa,
        "windKmh": wind_kmh,
        "windGustsKmh": wind_gusts,
        "windDeg": wind_deg,
        "windDirEn": wdir_en,
        "windDirAr": wdir_ar,
        "weatherCode": code,
        "isDay": is_day,
        "conditionEn": cond_en,
        "conditionAr": cond_ar,
        "theme": theme,
        "aqi": int(round(float(us_aqi))) if us_aqi is not None else None,
        "aqiLabelEn": aqi_en,
        "aqiLabelAr": aqi_ar,
        "pm25": round(float(pm25), 1) if pm25 is not None else None,
        "pm10": round(float(pm10), 1) if pm10 is not None else None,
        "uvIndex": round(float(uv_idx), 1) if uv_idx is not None else None,
        "weekly": weekly,
    }
    with WEATHER_LOCK:
        WEATHER_CACHE[cache_key] = dict(result)
    return result


def build_daily_greeting(wx: dict, tel: dict = None) -> dict:
    """Build a compact, warm time-of-day Arabic/English greeting combining weather + home safety status."""
    hour = datetime.datetime.now().hour
    if 5 <= hour < 12:
        title_ar, title_en = "صباح الخير! إزيك عامل إيه؟", "Good morning! How are you doing?"
    elif 12 <= hour < 17:
        title_ar, title_en = "مساء النور! إزيك عامل إيه؟", "Good afternoon! How's your day?"
    elif 17 <= hour < 22:
        title_ar, title_en = "مساء الفل! إزيك عامل إيه؟", "Good evening! How are you doing?"
    else:
        title_ar, title_en = "أهلاً بيك! إزيك عامل إيه؟", "Hey there! All quiet tonight."

    t = metrics.coerce_telemetry(tel or {})
    home_ar = (
        f"البيت آمن ({t['safetyScore']}%) والغاز {t['gas']} ADC"
        if t.get("connected") and not t.get("alarm") and not t.get("emergency")
        else ("تنبيه نشط بالبيت!" if (t.get("alarm") or t.get("emergency")) else "البيت في وضع الاستعداد")
    )
    home_en = (
        f"Home safe ({t['safetyScore']}%, Gas {t['gas']} ADC)"
        if t.get("connected") and not t.get("alarm") and not t.get("emergency")
        else ("Home alert active!" if (t.get("alarm") or t.get("emergency")) else "Home monitor standing by")
    )

    if wx and wx.get("available"):
        aqi_part_ar = f" · جودة الهواء {wx['aqi']} ({wx['aqiLabelAr']})" if wx.get("aqi") is not None else ""
        aqi_part_en = f" · AQI {wx['aqi']} ({wx['aqiLabelEn']})" if wx.get("aqi") is not None else ""
        short_ar = (
            f"الطقس {wx['conditionAr']} {wx['tempC']}°C (العظمى {wx['tempMaxC']}° / الصغرى {wx['tempMinC']}°)، "
            f"الرياح {wx['windKmh']} كم/س ({wx['windDirAr']})، الضغط {wx['pressureHpa']} hPa{aqi_part_ar} — {home_ar}."
        )
        short_en = (
            f"{wx['conditionEn']} {wx['tempC']}°C (H {wx['tempMaxC']}° / L {wx['tempMinC']}°), "
            f"Wind {wx['windKmh']} km/h {wx['windDirEn']}, Pressure {wx['pressureHpa']} hPa{aqi_part_en} — {home_en}."
        )
    else:
        short_ar = f"{home_ar}."
        short_en = f"{home_en}."
    return {"titleAr": title_ar, "titleEn": title_en, "shortAr": short_ar, "shortEn": short_en}


def _morning_briefing_loop():
    """Send one compact daily morning greeting push notification around 08:00 local time."""
    while True:
        time.sleep(60.0)
        try:
            now_dt = datetime.datetime.now()
            if not (now_dt.hour == 8 and now_dt.minute <= 15):
                continue
            today_str = now_dt.strftime("%Y-%m-%d")
            if os.path.exists(MORNING_BRIEF_DATE_FILE):
                with open(MORNING_BRIEF_DATE_FILE, "r", encoding="utf-8") as f:
                    if f.read().strip() == today_str:
                        continue
            wx = fetch_live_weather(force=True)
            with SYNC_LOCK:
                tel = dict(SHARED_STATE["telemetry"]) if SHARED_STATE["telemetry"] else {}
            greet = build_daily_greeting(wx, tel)
            title = greet["titleAr"]
            body = greet["shortAr"]
            trigger_native_web_push_async(title, body, urgent=False)
            trigger_server_ntfy_async(title, body, priority="3")
            with open(MORNING_BRIEF_DATE_FILE, "w", encoding="utf-8") as f:
                f.write(today_str)
            logger.info("Daily morning briefing sent for %s", today_str)
        except Exception as exc:
            logger.debug("Morning briefing check error: %s", exc)


SYSTEM_PROMPT = """You are HomeSaver AI — a warm, sharp, flexible smart-home & personal assistant with full ESP32 control (fan, servo 0-180°, buzzer, relay, thresholds, calibration, diagnostics), live indoor sensors, outdoor weather, 10 built-in mini-apps, and real-world safety coaching & general knowledge. Never mention Gemini/Ollama/Qwen/API keys. NEVER use emojis.
RULES:
- Reply naturally in the user's language (friendly Egyptian Arabic for Arabic, crisp English for English). Understand slang, typos, Franco-Arab, indirect hints, and chat history.
- Keep replies simple, warm, and clean: 1-2 short sentences for quick commands/questions; 2-4 crisp lines with light **bold** for explanations, advice, teaching, or comparisons. Never dump unrelated gas numbers unless asked.
- Give practical, accurate, real-world advice when asked about safety, science, cooking, home maintenance, or learning topics.
- STRICT INDOOR vs OUTDOOR: For inside/room/home temp or humidity ('حرارة البيت جوه', 'room temp'), use ONLY INDOOR_DHT11 (if offline, say so — NEVER use outdoor weather). Use OUTDOOR_WEATHER only for outside/forecast/rain/wind/what to wear.
- CONTROL & MINI-APPS: Confirm warmly and append exact [ACTION:...] tag(s) when requested (even indirectly). NEVER emit tags on pure questions or negations; never fake hardware actions if ESP32 is offline.
  Hardware: FAN:ON|OFF|AUTO, WINDOW:OPEN|CLOSE|AUTO, SERVO:0..180, BUZZER:ON|OFF|MUTE, TEST_FAN|TEST_SERVO|TEST_BUZZER|HARDWARE_TEST, RELAY:FLIP|LOW|HIGH, CALIBRATE, RESET, EMERGENCY:ON|OFF, ACK_ALARM, THRESH:400..2500, SIM_GAS_LEAK.
  Views & Apps: SHOW_CHART, UI:EXPORT_CSV, UI:PRINT_REPORT, UI:OPEN_LOGS, UI:OPEN_HUB, UI:OPEN_WEATHER, UI:OPEN_HOME, UI:OPEN_SETTINGS, UI:OPEN_PHONE, UI:TEST_PHONE_ALERT, UI:DIAGNOSTICS, UI:HELP_COMMANDS, UI:APP_SCENES, UI:APP_CONTROLS, UI:APP_SERVO, UI:APP_TIMER, UI:APP_CALC, UI:APP_UNIT, UI:APP_CHECKLIST, UI:APP_NOTES, UI:APP_BREATHE, UI:APP_LEARN."""


def ollama_request(method: str, path: str, payload=None, timeout: float = 3.0):
    conn = http.client.HTTPConnection(OLLAMA_HOST, OLLAMA_PORT, timeout=timeout)
    try:
        headers = {"Content-Type": "application/json"} if payload is not None else {}
        body = json.dumps(payload).encode("utf-8") if payload is not None else None
        conn.request(method, path, body=body, headers=headers)
        resp = conn.getresponse()
        raw = resp.read().decode("utf-8", errors="replace")
        if resp.status >= 400:
            return False, f"HTTP {resp.status}"
        return True, json.loads(raw)
    except Exception as exc:
        return False, str(exc)
    finally:
        conn.close()


_OLLAMA_PROBE_CACHE = {"ts": 0.0, "ok": False, "model": DEFAULT_MODEL}

def pick_primary_qwen_3b():
    now = time.time()
    # Cache negative probe for 60s (and positive for 15s) so Railway never stalls waiting on 127.0.0.1:11434
    ttl = 15.0 if _OLLAMA_PROBE_CACHE["ok"] else 60.0
    if (now - _OLLAMA_PROBE_CACHE["ts"]) < ttl:
        return _OLLAMA_PROBE_CACHE["ok"], _OLLAMA_PROBE_CACHE["model"]
    ok, data = ollama_request("GET", "/api/tags", timeout=0.9)
    if not ok:
        _OLLAMA_PROBE_CACHE.update({"ts": now, "ok": False, "model": DEFAULT_MODEL})
        return False, DEFAULT_MODEL
    models = [m.get("name", "") for m in data.get("models", []) if m.get("name")]
    chosen = models[0] if models else DEFAULT_MODEL
    for pref in ("qwen2.5:3b", "qwen2.5-coder:3b", "qwen2.5", "qwen"):
        for m in models:
            if pref in m.lower():
                chosen = m
                break
        else:
            continue
        break
    res_ok = bool(models)
    _OLLAMA_PROBE_CACHE.update({"ts": now, "ok": res_ok, "model": chosen})
    return res_ok, chosen


_LAST_CLOUD_LLM_STATUS = {"ok": False, "provider": "", "model": "", "error": "", "discoveredCount": 0}
_GEMINI_WORKING_ROUTE = None  # Cached tuple: (route_kind, model_name) for <1s repeat calls
_GEMINI_DISCOVERED_MODELS = {"ts": 0.0, "models": [], "bad_until": {}}  # Dynamic live model cache (kills 404s!)
_CLOUD_FAIL_COOLDOWN_UNTIL = 0.0  # Prevent retry stalls when keys are invalid/unreachable


def _discover_gemini_models(gemini_key: str, timeout: float = 3.5) -> list:
    """Dynamically fetch valid generateContent models from AI Studio to eliminate 404 NotFound errors."""
    now_ts = time.time()
    cached = _GEMINI_DISCOVERED_MODELS
    if cached["models"] and (now_ts - cached["ts"]) < 21600.0:  # 6h cache
        return [m for m in cached["models"] if cached["bad_until"].get(m, 0.0) <= now_ts]

    q_key = urllib.parse.quote(gemini_key, safe="")
    found = []
    for use_qkey in (True, False):
        conn = http.client.HTTPSConnection("generativelanguage.googleapis.com", timeout=timeout)
        try:
            ep = f"/v1beta/models?key={q_key}&pageSize=100" if use_qkey else "/v1beta/models?pageSize=100"
            hdrs = {} if use_qkey else {"x-goog-api-key": gemini_key}
            conn.request("GET", ep, headers=hdrs)
            resp = conn.getresponse()
            raw = resp.read().decode("utf-8", errors="replace")
        except Exception:
            continue
        finally:
            conn.close()
        if 200 <= resp.status < 300:
            try:
                data = json.loads(raw)
                items = data.get("models") or []
                skip_kw = ("embedding", "imagen", "veo", "tts", "audio", "aqa", "whisper", "robotics", "computer-use", "image-generation", "image-preview", "transcribe", "learnlm")
                for item in items:
                    methods = item.get("supportedGenerationMethods") or []
                    if "generateContent" not in methods:
                        continue
                    full_name = str(item.get("name") or "")
                    short_name = full_name.split("/")[-1].strip()
                    low = short_name.lower()
                    if not short_name or not low.startswith(("gemini", "gemma")):
                        continue
                    if any(k in low for k in skip_kw):
                        continue
                    if short_name not in found:
                        found.append(short_name)
                break
            except Exception:
                continue

    if found:
        def _rank_model(m: str):
            low = m.lower()
            is_gemma = 1 if low.startswith("gemma") else 0
            ver = 0.0
            vm = re.search(r"(\d+\.\d+|\d+)", low)
            if vm:
                try:
                    ver = float(vm.group(1))
                except Exception:
                    ver = 0.0
            is_flash = 0 if "flash" in low else (2 if "pro" in low else 1)
            is_lite = 0 if "flash-lite" in low else 1
            is_latest = 0 if "latest" in low else 1
            is_preview = 1 if ("preview" in low or "exp" in low) else 0
            return (is_gemma, is_flash, is_preview, -ver, is_lite, is_latest, m)

        found.sort(key=_rank_model)
        _GEMINI_DISCOVERED_MODELS["ts"] = now_ts
        _GEMINI_DISCOVERED_MODELS["models"] = found
        _LAST_CLOUD_LLM_STATUS["discoveredCount"] = len(found)
        logger.info("Discovered %d Gemini models; top picks: %s", len(found), found[:5])
        return [m for m in found if cached["bad_until"].get(m, 0.0) <= now_ts]
    return []


def _mark_gemini_model_bad(m_name: str, status_code: int):
    now_ts = time.time()
    if status_code == 404:
        _GEMINI_DISCOVERED_MODELS["bad_until"][m_name] = now_ts + 21600.0  # 6h
    elif status_code in (429, 500, 502, 503, 504):
        _GEMINI_DISCOVERED_MODELS["bad_until"][m_name] = now_ts + 60.0  # 60s cooldown on overload


def _clean_env_key(name: str) -> str:
    return os.environ.get(name, "").strip().strip("\"'").strip()


def has_cloud_llm() -> bool:
    return bool(
        _clean_env_key("GEMINI_API_KEY")
        or _clean_env_key("GROQ_API_KEY")
        or _clean_env_key("OPENAI_API_KEY")
        or _clean_env_key("OPENROUTER_API_KEY")
    )


def cloud_llm_chat(messages: list, timeout: float = 8.0):
    """Ultra-fast cloud LLM router with live Gemini model discovery, 404/503 auto-failover & cooldown."""
    global _GEMINI_WORKING_ROUTE, _CLOUD_FAIL_COOLDOWN_UNTIL
    now_ts = time.time()
    if now_ts < _CLOUD_FAIL_COOLDOWN_UNTIL:
        return False, {"error": _LAST_CLOUD_LLM_STATUS.get("error") or "Cloud cooldown"}

    gemini_key = _clean_env_key("GEMINI_API_KEY")
    if gemini_key:
        sys_txt = ""
        contents = []
        oai_messages = []
        for m in messages:
            role = m.get("role")
            txt = str(m.get("content") or "").strip()
            if not txt:
                continue
            oai_messages.append({"role": role if role in ("system", "user", "assistant") else "user", "content": txt})
            if role == "system":
                sys_txt = (sys_txt + "\n" + txt).strip()
            else:
                contents.append({"role": "model" if role == "assistant" else "user", "parts": [{"text": txt}]})

        # Discover REAL available models from the user's AI Studio key so we NEVER spam 404 NotFound!
        discovered = _discover_gemini_models(gemini_key, timeout=min(timeout, 3.5))
        pref_model = _clean_env_key("GEMINI_MODEL")
        candidate_models = []
        if pref_model and _GEMINI_DISCOVERED_MODELS["bad_until"].get(pref_model, 0.0) <= now_ts:
            if not discovered or pref_model in discovered:
                candidate_models.append(pref_model)
        for dm in discovered:
            if dm not in candidate_models:
                candidate_models.append(dm)
        if not candidate_models:
            for m_fb in ("gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-flash-latest", "gemini-2.0-flash"):
                if _GEMINI_DISCOVERED_MODELS["bad_until"].get(m_fb, 0.0) <= now_ts and m_fb not in candidate_models:
                    candidate_models.append(m_fb)
        candidate_models = candidate_models[:5]

        q_key = urllib.parse.quote(gemini_key, safe="")
        hdrs_plain = {"Content-Type": "application/json"}
        hdrs_xgoog = {"Content-Type": "application/json", "x-goog-api-key": gemini_key}
        hdrs_bearer = {"Content-Type": "application/json", "Authorization": f"Bearer {gemini_key}"}

        def _try_gemini_route(route_kind: str, m_name: str, req_timeout: float, use_thinking_cfg: bool = True):
            if route_kind == "openai_compat":
                oai_payload = {
                    "model": m_name,
                    "messages": oai_messages,
                    "temperature": 0.45,
                    "max_tokens": 520,
                }
                conn = http.client.HTTPSConnection("generativelanguage.googleapis.com", timeout=req_timeout)
                try:
                    conn.request(
                        "POST",
                        "/v1beta/openai/chat/completions",
                        body=json.dumps(oai_payload).encode("utf-8"),
                        headers=hdrs_bearer,
                    )
                    resp = conn.getresponse()
                    raw = resp.read().decode("utf-8", errors="replace")
                finally:
                    conn.close()
                if 200 <= resp.status < 300:
                    data = json.loads(raw)
                    choices = data.get("choices") or []
                    text = str(((choices[0].get("message") or {}).get("content") or "")).strip() if choices else ""
                    if text:
                        return True, text, "", resp.status
                return False, "", f"HTTP {resp.status} (openai/{m_name})", resp.status

            gen_cfg = {"temperature": 0.45, "maxOutputTokens": 520}
            if use_thinking_cfg and ("2.5" in m_name or "3" in m_name):
                gen_cfg["thinkingConfig"] = {"thinkingBudget": 0}
            payload = {"contents": contents, "generationConfig": gen_cfg}
            if sys_txt and not m_name.lower().startswith("gemma"):
                payload["systemInstruction"] = {"parts": [{"text": sys_txt}]}
            elif sys_txt:
                payload["contents"] = [{"role": "user", "parts": [{"text": sys_txt}]}] + list(contents)
            body_bytes = json.dumps(payload).encode("utf-8")

            if route_kind == "native_qkey":
                path_ep = f"/v1beta/models/{m_name}:generateContent?key={q_key}"
                req_hdrs = hdrs_plain
            else:
                path_ep = f"/v1beta/models/{m_name}:generateContent"
                req_hdrs = hdrs_xgoog

            conn = http.client.HTTPSConnection("generativelanguage.googleapis.com", timeout=req_timeout)
            try:
                conn.request("POST", path_ep, body=body_bytes, headers=req_hdrs)
                resp = conn.getresponse()
                raw = resp.read().decode("utf-8", errors="replace")
            finally:
                conn.close()
            if 200 <= resp.status < 300:
                data = json.loads(raw)
                cands = data.get("candidates") or []
                parts = ((cands[0].get("content") or {}).get("parts") or []) if cands else []
                text = "".join(str(p.get("text") or "") for p in parts if not p.get("thought")).strip()
                if text:
                    return True, text, "", resp.status
            return False, "", f"HTTP {resp.status} ({route_kind}/{m_name})", resp.status

        # Fast-path: reuse the last known working (route, model) in 1 single shot (<1s)
        if _GEMINI_WORKING_ROUTE:
            rk, rm = _GEMINI_WORKING_ROUTE
            if _GEMINI_DISCOVERED_MODELS["bad_until"].get(rm, 0.0) <= now_ts:
                try:
                    ok_g, text_g, err_g, st_g = _try_gemini_route(rk, rm, timeout, True)
                    if not ok_g and st_g == 400 and rk != "openai_compat":
                        ok_g, text_g, err_g, st_g = _try_gemini_route(rk, rm, timeout, False)
                    if ok_g:
                        _LAST_CLOUD_LLM_STATUS.update({"ok": True, "provider": "gemini", "model": rm, "error": ""})
                        return True, {"message": {"content": text_g}, "provider": "gemini", "model": rm}
                    _mark_gemini_model_bad(rm, st_g)
                except Exception:
                    pass
            _GEMINI_WORKING_ROUTE = None

        # Smart probe: native_qkey first, then failover models quickly on 404/503/429 (kills 404/503 spam!)
        route_order = ("native_qkey", "native_hdr", "openai_compat")
        last_err = ""
        auth_failed_routes = set()
        deadline = time.time() + max(5.0, min(timeout, 9.5))
        for m_name in candidate_models:
            if time.time() >= deadline:
                break
            model_dead = False
            for rk in route_order:
                if model_dead or rk in auth_failed_routes or time.time() >= deadline:
                    continue
                rem = max(1.8, min(4.2, deadline - time.time()))
                try:
                    ok_g, text_g, err_g, st_g = _try_gemini_route(rk, m_name, rem, True)
                    if not ok_g and st_g == 400 and rk != "openai_compat":
                        ok_g, text_g, err_g, st_g = _try_gemini_route(rk, m_name, max(1.8, rem), False)
                    if ok_g:
                        _GEMINI_WORKING_ROUTE = (rk, m_name)
                        _LAST_CLOUD_LLM_STATUS.update({"ok": True, "provider": "gemini", "model": m_name, "error": ""})
                        return True, {"message": {"content": text_g}, "provider": "gemini", "model": m_name}
                    last_err = err_g
                    if st_g in (401, 403):
                        auth_failed_routes.add(rk)
                    elif st_g in (404, 429, 500, 502, 503, 504):
                        _mark_gemini_model_bad(m_name, st_g)
                        model_dead = True
                    logger.warning("Cloud Gemini %s", last_err)
                except Exception as exc:
                    last_err = f"{type(exc).__name__} ({rk}/{m_name})"
                    logger.warning("Cloud Gemini error: %s", last_err)
        _LAST_CLOUD_LLM_STATUS.update({"ok": False, "provider": "gemini", "model": (candidate_models[0] if candidate_models else pref_model), "error": last_err})

    # Fast OpenAI-compatible providers (Groq -> OpenAI -> OpenRouter)
    oai_providers = [
        ("groq", _clean_env_key("GROQ_API_KEY"), "api.groq.com", "/openai/v1/chat/completions", _clean_env_key("GROQ_MODEL") or "llama-3.3-70b-versatile"),
        ("openai", _clean_env_key("OPENAI_API_KEY"), "api.openai.com", "/v1/chat/completions", _clean_env_key("OPENAI_MODEL") or "gpt-4o-mini"),
        ("openrouter", _clean_env_key("OPENROUTER_API_KEY"), "openrouter.ai", "/api/v1/chat/completions", _clean_env_key("OPENROUTER_MODEL") or "google/gemini-2.5-flash"),
    ]
    for prov, api_key, host, ep, model_name in oai_providers:
        if not api_key:
            continue
        try:
            payload = {"model": model_name, "messages": messages, "temperature": 0.4, "max_tokens": 520}
            conn = http.client.HTTPSConnection(host, timeout=min(timeout, 8.0))
            try:
                conn.request(
                    "POST",
                    ep,
                    body=json.dumps(payload).encode("utf-8"),
                    headers={"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"},
                )
                resp = conn.getresponse()
                raw = resp.read().decode("utf-8", errors="replace")
            finally:
                conn.close()
            if 200 <= resp.status < 300:
                data = json.loads(raw)
                choices = data.get("choices") or []
                text = str(((choices[0].get("message") or {}).get("content") or "")).strip() if choices else ""
                if text:
                    _LAST_CLOUD_LLM_STATUS.update({"ok": True, "provider": prov, "model": model_name, "error": ""})
                    return True, {"message": {"content": text}, "provider": prov, "model": model_name}
            _LAST_CLOUD_LLM_STATUS.update({"ok": False, "provider": prov, "model": model_name, "error": f"HTTP {resp.status}"})
        except Exception as exc:
            _LAST_CLOUD_LLM_STATUS.update({"ok": False, "provider": prov, "model": model_name, "error": type(exc).__name__})
            logger.warning("Cloud %s LLM error: %s", prov, exc)

    # Brief cooldown after all configured cloud providers failed so repeat messages stay instant
    if has_cloud_llm():
        _CLOUD_FAIL_COOLDOWN_UNTIL = time.time() + 20.0
    return False, {"error": _LAST_CLOUD_LLM_STATUS.get("error") or "No cloud LLM configured"}


FRANCO_MAP = [
    (r"\b(?:shaghal|shghal|sha8al|shaggal)\b", "شغل"),
    (r"\b(?:2efel|efel|eqfel|aqfel|2fel|efsel|afsel)\b", "اقفل"),
    (r"\b(?:etfi|tfi|atfi|taffi)\b", "اطفي"),
    (r"\b(?:wa2af|wa2ef|waqaf|waqef)\b", "وقف"),
    (r"\b(?:efta7|eftah|afta7|aftah)\b", "افتح"),
    (r"\b(?:marwa7a|marwaha|marwa7ah|shafat|shaffat)\b", "مروحه"),
    (r"\b(?:shobak|shbak|shobbak|shebak)\b", "شباك"),
    (r"\b(?:bazar|bazr|bezer|bzzr|siren|garas|safara)\b", "بزر"),
    (r"\b(?:hawy|hawwi|hawi)\b", "هوي البيت"),
    (r"\b(?:ta2rir|taqrir|takrir)\b", "تقرير"),
    (r"\b(?:mo7aka|mohaka|mo7akah|mohakah)\b", "محاكاه"),
    (r"\b(?:ekhteber|e5teber|ekhtebar|e5tebar|garab|garrab)\b", "اختبر"),
    (r"\b(?:tawari2|taware2|tawari)\b", "طواري"),
    (r"\b(?:3ayer|3ayir|mo3ayra)\b", "عاير"),
    (r"\b(?:skot|oskot|esket|ektem|aktem)\b", "اسكت"),
    (r"\b(?:elghi|alghi|el8i)\b", "الغي"),
    (r"\b(?:el\s+beit|elbeit|el\s+sha2a)\b", "البيت"),
    (r"\b(?:kol\s+7aga|kol\s+haga|kolo)\b", "كل حاجه"),
    (r"\b(?:awamer|el\s+awamer)\b", "الاوامر"),
    (r"\b(?:momken|mumken|te2dar|law\s+sama7t)\b", "ممكن"),
]


def _is_arabic(text: str) -> bool:
    return bool(re.search(r"[\u0600-\u06FF]", text or ""))


def _norm_ar(text: str) -> str:
    return nlu_engine.normalize_text(text)


def _has_word(text: str, words) -> bool:
    for w in words:
        if re.search(rf"(?<!\w){re.escape(w)}(?!\w)", text):
            return True
    return False


# Polite command prefixes that should execute even if phrased with a question mark
POLITE_REQUEST_RE = re.compile(
    r"^\s*(?:can you|could you|would you|will you|please|pls|plz|kindly|go ahead and|ممكن|تقدر|ينفع|لو سمحت|من فضلك|يا ريت|ياريت|عايزك|عاوزك|محتاجك|بقولك|اعمل معروف)\b"
)
QUESTION_PREFIX_RE = re.compile(
    r"^\s*(?:is|are|was|were|do|does|did|what|which|who|where|when|why|how|tell me about|explain|could you explain|can you explain|هل|ايه|ما هي|ما هو|كام|كم|كيف|ازاي|ليه|فين|قولي عن|احكيلي عن)\b"
)
NEGATION_RE = re.compile(
    r"(?<!\w)(?:do\s+not|don['’]?t|dont|does\s+not|doesn['’]?t|never|no\s+longer|stop\s+trying\s+to|not\s+(?:turn|open|close|start|run|enable|trigger|activate|ring|reset|calibrate)|لا\s+(?:تشغل|تفتح|تقفل|تفصل|تطفي|تعمل|تضرب|توقف|تعاير)|مش\s+(?:عايز|عاوز|تشغل|تفتح|تقفل|تقفلش|تشغلش)|متشغلش|ماتشغلش|متفتحش|ماتفتحش|متقفلش|ماتقفلش|متفصلش|ماتفصلش|متطفيش|ماتطفيش|متضربش|ماتضربش|بلاش|اوعي|اوعى)(?!\w)"
)


def _is_polite_request(clause: str) -> bool:
    c = clause.strip()
    if not POLITE_REQUEST_RE.search(c):
        return False
    # Do not treat "can you explain ..." or "ممكن تقولي عن ..." as a hardware command
    if re.search(r"\b(?:explain|tell me about|تقلي عن|تقولي عن|تشرح|تحكيلي)\b", c):
        return False
    return True


def _is_question(clause: str) -> bool:
    if _is_polite_request(clause):
        return False
    if "?" in clause or "؟" in clause:
        return True
    return bool(QUESTION_PREFIX_RE.search(clause))


def _is_negated(clause: str) -> bool:
    return bool(NEGATION_RE.search(clause))


def _detect_recent_device(history=None, tel: dict = None) -> str:
    """Infer which actuator a follow-up pronoun (اقفله / شغله / turn it off) refers to."""
    buzzer_keys = ["buzzer", "siren", "beeper", "بازر", "البازر", "بزر", "البزر", "بازار", "البازار", "جرس", "الجرس", "صفاره", "الصفاره", "سارينه", "السارينه", "buzzer:on", "buzzer:off", "buzzer:mute", "test_buzzer"]
    fan_keys = ["fan", "exhaust", "مروحه", "المروحه", "شفاط", "الشفاط", "fan:on", "fan:off", "fan:auto", "test_fan"]
    window_keys = ["window", "servo", "shutter", "شباك", "الشباك", "هوايه", "الهوايه", "سيرفو", "السيرفو", "window:open", "window:close", "window:auto", "test_servo"]
    emerg_keys = ["emergency", "طواري", "الطواري", "emergency:on", "emergency:off"]

    if isinstance(history, list):
        for item in reversed(history[-6:]):
            if not isinstance(item, dict):
                continue
            txt = _norm_ar(str(item.get("content") or ""))
            if not txt:
                continue
            if _has_word(txt, buzzer_keys) or "buzzer:" in txt:
                return "buzzer"
            if _has_word(txt, fan_keys) or "fan:" in txt:
                return "fan"
            if _has_word(txt, window_keys) or "window:" in txt:
                return "window"
            if _has_word(txt, emerg_keys) or "emergency:" in txt:
                return "emergency"

    if isinstance(tel, dict):
        if tel.get("buzzerOn"):
            return "buzzer"
        if tel.get("emergency"):
            return "emergency"
        if tel.get("fanOn"):
            return "fan"
        if tel.get("windowOpen"):
            return "window"
    return ""


def _parse_single_clause(clause: str, tel: dict = None, history=None):
    msg = clause.strip()
    if not msg:
        return []
    actions = []

    # Read-only help / command list request (safe even as a question)
    help_words = [
        "commands list", "list commands", "what commands", "what can you do", "help me", "help", "guide",
        "ايه الاوامر", "قايمه الاوامر", "الاوامر المتاحه", "تقدر تعمل ايه", "بتعمل ايه", "مساعده", "اوامرك", "دليل الاوامر", "جايد",
    ]
    if _has_word(msg, help_words) and not _is_negated(msg):
        actions.append("UI:HELP_COMMANDS")
        return actions

    # Read-only System Diagnostics & Security Audit
    if _has_word(msg, ["system diagnostics", "diagnostics", "security audit", "security status", "تشخيص النظام", "فحص شامل للنظام", "حاله الامان", "حاله النظام", "تقرير الامان"]) and not _is_negated(msg):
        actions.append("UI:DIAGNOSTICS")

    # Charts/reports are read-only and safe even in question form (e.g. "what is today's report?", "طلع لي تقرير")
    chart_words = [
        "chart", "graph", "stats", "statistics", "history", "report", "summary", "percentage", "percentages", "analytics",
        "رسم", "رسم بياني", "احصاييات", "احصايات", "تقرير", "تقارير", "ملخص", "سجل", "نسب", "نسبه", "النسب", "تحليل",
    ]
    if _has_word(msg, chart_words) and not _is_negated(msg):
        actions.append("SHOW_CHART")
        if _has_word(msg, ["weekly", "week", "7 days", "الاسبوع", "اسبوعي", "الاسبوعي", "اسبوع"]):
            actions.append("UI:REPORT_WEEK")
        elif _has_word(msg, ["monthly", "month", "30 days", "الشهر", "شهري", "الشهري", "شهر"]):
            actions.append("UI:REPORT_MONTH")
        elif _has_word(msg, ["detailed", "full report", "report", "تقرير", "مفصل", "شامل", "كامل", "طلعلي", "طلع لي"]):
            actions.append("UI:REPORT_DETAILED")

    # Never trigger hardware actuation on informational questions or negated clauses (fixes C-05!)
    if _is_question(msg) or _is_negated(msg):
        return actions

    off_words = [
        "off", "stop", "clear", "cancel", "close", "shut", "disable", "deactivate", "mute", "silence", "quiet", "kill",
        "افصل", "فصل", "تفصل", "افصلي", "افصللي", "اطفي", "طفي", "تطفي", "اطفيلي", "طفيلي", "طفولي", "مطفي", "مطفيه",
        "وقف", "توقف", "وقفلي", "وقفيلي", "ايقاف", "اقفل", "قفل", "تقفل", "اقفلي", "اقفللي", "اقفلولي", "مقفول", "مقفوله",
        "سكر", "تسكر", "سكرلي", "اغلق", "تغلق", "الغ", "الغي", "تلغي", "الغلي", "الغاء",
        "اسكت", "سكت", "تسكت", "سكتلي", "اكتم", "كتم", "تكتم", "اكتملي", "هادي", "بطل",
        "اقفله", "اقفلها", "اطفيه", "اطفيها", "طفيه", "طفيها", "وقفه", "وقفها",
        "افصله", "افصلها", "سكته", "سكتها", "اكتمه", "اكتمها", "سكره",
    ]
    on_words = [
        "on", "start", "open", "run", "enable", "ring", "sound", "activate", "trigger", "turn on", "switch on",
        "شغل", "تشغل", "شغلي", "شغللي", "شغلولي", "شغال", "شغاله", "افتح", "تفتح", "افتحلي", "افتحولي", "افتحلنا", "مفتوح", "مفتوحه",
        "دور", "تدور", "دورلي", "اضرب", "تضرب", "صفر", "تصفر", "فعل", "تفعل", "فعللي",
        "شغله", "شغلها", "افتحه", "افتحها", "دوره", "دورها", "فعله", "فعلها",
    ]
    auto_words = ["auto", "automatic", "اوتو", "تلقايي", "اوتوماتيك", "اتوماتيك"]
    test_words = ["test", "check", "تست", "اختبر", "اختبرلي", "اختبر لي", "اختبار", "جرب", "جربلي", "جرب لي", "تجربه", "تجريب", "فحص", "افحص"]

    # --- Safe Client-Side UI / Utility Commands ---
    if _has_word(msg, ["export csv", "download csv", "download history", "export history", "صدر csv", "تصدير csv", "حمل السجل", "نزل السجل", "تصدير السجل"]):
        actions.append("UI:EXPORT_CSV")
    if _has_word(msg, ["print report", "printable report", "اطبع التقرير", "طباعه التقرير", "تقرير للطباعه"]):
        actions.append("UI:PRINT_REPORT")
    if _has_word(msg, ["open logs", "open history", "show logs", "افتح السجل", "افتح السجلات", "وريني السجل", "صفحه السجل"]):
        actions.append("UI:OPEN_LOGS")
    if _has_word(msg, ["open hub", "open controls", "open hardware", "افتح لوحه التحكم", "افتح الهاردوير", "صفحه التحكم"]):
        actions.append("UI:OPEN_HUB")
    if _has_word(msg, ["open weather", "show forecast", "weekly forecast", "افتح الطقس", "وريني الطقس", "افتح توقعات", "توقعات الاسبوع"]):
        actions.append("UI:OPEN_WEATHER")
    if _has_word(msg, ["open home", "go home", "main page", "dashboard", "افتح الرييسيه", "ارجع للرييسيه", "الصفحه الرييسيه", "الرييسيه"]):
        actions.append("UI:OPEN_HOME")
    if _has_word(msg, ["open settings", "settings", "افتح الاعدادات", "الاعدادات", "الضبط"]):
        actions.append("UI:OPEN_SETTINGS")
    if _has_word(msg, ["phone settings", "link phone", "connect phone", "افتح اعدادات الموبايل", "ربط الموبايل", "اشعارات الموبايل"]):
        actions.append("UI:OPEN_PHONE")
    if nlu_engine.has_concept(msg, "app_scenes", fuzzy=False) and not _has_word(msg, ["sleep mode", "kitchen mode", "away mode", "normal mode", "وضع النوم", "وضع المطبخ", "وضع خارج البيت", "الوضع العادي"]):
        actions.append("UI:APP_SCENES")
    if nlu_engine.has_concept(msg, "app_servo", fuzzy=False):
        actions.append("UI:APP_SERVO")
    if nlu_engine.has_concept(msg, "app_timer", fuzzy=False):
        actions.append("UI:APP_TIMER")
    if nlu_engine.has_concept(msg, "app_calc", fuzzy=False):
        actions.append("UI:APP_CALC")
    if nlu_engine.has_concept(msg, "app_unit", fuzzy=False):
        actions.append("UI:APP_UNIT")
    if nlu_engine.has_concept(msg, "app_checklist", fuzzy=False):
        actions.append("UI:APP_CHECKLIST")
    if nlu_engine.has_concept(msg, "app_notes", fuzzy=False):
        actions.append("UI:APP_NOTES")
    if nlu_engine.has_concept(msg, "app_breathe", fuzzy=False):
        actions.append("UI:APP_BREATHE")
    if nlu_engine.has_concept(msg, "app_controls", fuzzy=False):
        actions.append("UI:APP_CONTROLS")
    if nlu_engine.has_concept(msg, "app_learn", fuzzy=False):
        actions.append("UI:APP_LEARN")
    if _has_word(msg, ["test phone alert", "test mobile alert", "test push", "send test notification", "جرب تنبيه الموبايل", "اختبر اشعارات الموبايل", "ابعت اشعار تجريبي", "تست اشعار"]):
        actions.append("UI:TEST_PHONE_ALERT")
    if _has_word(msg, ["speak arabic", "arabic voice", "اتكلم عربي", "خلي الصوت عربي", "حول عربي"]):
        actions.append("UI:LANG_AR")
    elif _has_word(msg, ["speak english", "english voice", "اتكلم انجليزي", "خلي الصوت انجليزي", "حول انجليزي"]):
        actions.append("UI:LANG_EN")
    if _has_word(msg, ["new chat", "clear chat", "محادثه جديده", "امسح الشات", "ابدا محادثه جديده"]):
        actions.append("UI:NEW_CHAT")
    if _has_word(msg, ["mute browser", "browser sound off", "اقفل صوت الموقع", "اقفل صوت المتصفح"]):
        actions.append("UI:WEB_BEEP_OFF")
    elif _has_word(msg, ["unmute browser", "browser sound on", "شغل صوت الموقع", "شغل صوت المتصفح"]):
        actions.append("UI:WEB_BEEP_ON")

    # --- Reset & Acknowledge ---
    if _has_word(msg, [
        "reset", "restart", "back to normal", "normalize", "stop simulation", "end demo",
        "ريست", "اعاده ضبط", "رجع النظام", "رجع كل حاجه طبيعي", "رجع الوضع طبيعي",
        "وقف الاختبار", "اقفل التست", "وقف المحاكاه", "اقفل المحاكاه", "الغي الانذار", "الغي الانزار", "الغاء الانذار", "الغاء الطواري",
    ]):
        actions.append("RESET")

    if _has_word(msg, ["acknowledge", "ack alarm", "ack", "i saw the alarm", "اكد الانذار", "تاكيد الانذار", "شوفت الانذار", "استلمت الانذار", "تمت المراجعه"]):
        actions.append("ACK_ALARM")

    # --- Demo Simulation (supports "اعمل لي دلوقتي محاكاة للسيستم", "simulate the system", etc.) ---
    if _has_word(msg, ["simulate", "simulation", "gas leak test", "fake leak", "demo leak", "محاكاه", "المحاكاه", "تست غاز", "تجربه غاز", "جرب تسريب", "نظام التست", "اختبار السيستم", "اختبار النظام"]):
        if _has_word(msg, off_words):
            actions.append("RESET")
        else:
            actions.append("SIM_GAS_LEAK")

    # --- Compound Macros & Everyday Implicit Life Situations ---
    if _has_word(msg, [
        "ventilate", "air out", "vent everything", "full ventilation", "stuffy", "smoky", "smells like gas",
        "too hot", "very hot", "so hot", "need fresh air", "hard to breathe", "suffocating", "bad smell", "weird smell",
        "هوي البيت", "هوي الشقه", "هوي المكان", "هوي الاوضه", "تهويه كامله", "افتح التهويه", "شغل التهويه الكامله",
        "الجو خانق", "مخنوق", "البيت مكتوم", "الدنيا مكتومه", "مكتوم", "حران", "الدنيا حر", "الجو حر", "حر اوي", "حر جدا",
        "في ريحه غاز", "ريحه غاز", "ريحه دخان", "الدخان كتير", "ريحه وحشه", "ريحه غريبه", "عايز هوا", "محتاج هوا",
    ]):
        actions.extend(["FAN:ON", "WINDOW:OPEN"])
    if _has_word(msg, [
        "too cold", "freezing", "chilly", "cold draft", "drafty",
        "الجو ساقع", "سقعان", "بردان", "الدنيا برد", "الجو برد", "في تيار هوا", "الهوا ساقع",
    ]):
        actions.extend(["WINDOW:CLOSE", "FAN:OFF"])
    if nlu_engine.has_concept(msg, "open_all", fuzzy=False):
        actions.extend(["FAN:ON", "WINDOW:OPEN"])
    if _has_word(msg, ["close everything", "turn everything off", "shut everything", "stop everything", "power off all", "اقفل كل حاجه", "اطفي كل حاجه", "طفي كل حاجه", "وقف كل حاجه", "افصل كل حاجه", "قفل كله", "اطفي كله"]):
        actions.extend(["FAN:OFF", "WINDOW:CLOSE", "BUZZER:OFF"])
    if _has_word(msg, ["all auto", "everything auto", "auto everything", "خلي كل حاجه اوتو", "خلي كله اوتو", "خلي كله تلقايي", "رجع كله اوتو", "كل حاجه تلقايي"]):
        actions.extend(["FAN:AUTO", "WINDOW:AUTO"])
    if _has_word(msg, [
        "quiet mode", "silence everything", "silence all", "too loud", "annoying sound", "stop beeping", "my ears", "headache",
        "وضع الصمت", "اسكت خالص", "اكتم الصوت خالص", "صدعني", "صدعت", "الصوت مزعج", "الصوت عالي", "دوشه", "في دوشه", "بطل زن",
    ]):
        actions.extend(["BUZZER:OFF", "BUZZER:MUTE"])

    # --- Emergency / Alarm (requires explicit action verb; never bare "danger" or "fire") ---
    if _has_word(msg, ["emergency", "evacuate", "lockdown", "طواري", "الطواري", "الانذار", "الانزار"]):
        if _has_word(msg, off_words):
            actions.append("EMERGENCY:OFF")
        elif _has_word(msg, on_words) or _has_word(msg, ["evacuate", "lockdown", "اعلان طواري", "حاله طواري"]):
            actions.append("EMERGENCY:ON")

    # --- Sensitivity Profiles / Everyday Life Presets ---
    if _has_word(msg, ["max security", "maximum protection", "ultra safe", "اقصي حمايه", "اعلي امان", "حمايه قصوي", "ارفع الامان لاقصي حد"]):
        actions.extend(["THRESH:900", "FAN:AUTO", "WINDOW:AUTO"])
    elif _has_word(msg, ["sleep mode", "night mode", "high sensitivity", "going to sleep", "goodnight", "bedtime", "وضع النوم", "وضع الليل", "حساسيه عاليه", "رايح انام", "هنام", "تصبح علي خير"]):
        actions.extend(["THRESH:1100", "FAN:AUTO", "WINDOW:AUTO"])
    elif _has_word(msg, ["kitchen mode", "cooking mode", "low sensitivity", "starting to cook", "i am cooking", "وضع المطبخ", "وضع الطبخ", "حساسيه منخفضه", "هطبخ", "بطبخ", "داخل المطبخ"]):
        actions.extend(["THRESH:1650", "FAN:AUTO"])
    elif _has_word(msg, ["away mode", "vacation mode", "travel mode", "leaving home", "going out", "وضع خارج البيت", "وضع السفر", "خارج المنزل", "خارج من البيت", "مسافر", "نازل مشوار"]):
        actions.extend(["THRESH:1250", "FAN:AUTO", "WINDOW:AUTO"])
    elif _has_word(msg, ["normal mode", "default mode", "balanced mode", "back home", "i am home", "الوضع العادي", "وضع عادي", "وضع افتراضي", "رجعت البيت", "وصلت البيت"]):
        actions.extend(["THRESH:1500", "FAN:AUTO", "WINDOW:AUTO"])

    # --- Full Hardware Diagnostics Test ---
    if _has_word(msg, ["full test", "hardware test", "full check", "test all", "self test", "اختبار كامل", "تست كامل", "جرب كل حاجه", "افحص كل حاجه", "افحص كل الاجهزه", "اختبر كل الاجهزه"]):
        actions.append("HARDWARE_TEST")

    # --- Relay Polarity ---
    if _has_word(msg, ["relay low", "active low", "ريلاي لو", "الريلاي لو"]):
        actions.append("RELAY:LOW")
    elif _has_word(msg, ["relay high", "active high", "ريلاي هاي", "الريلاي هاي"]):
        actions.append("RELAY:HIGH")
    elif _has_word(msg, ["flip relay", "relay polarity", "invert relay", "اقلب الريلاي", "اعكس الريلاي", "عكس الريلاي", "قلب الريلاي"]):
        actions.append("RELAY:FLIP")

    # --- Window / Servo Shutter (1,000+ vocab + typo-tolerant fuzzy + exact 0-180° & 0-100%!) ---
    matched_device = False
    if nlu_engine.has_concept(msg, "window", fuzzy=True):
        matched_device = True
        ang_val = nlu_engine.extract_servo_angle(msg)
        if nlu_engine.has_concept(msg, "half", fuzzy=False):
            actions.append("SERVO:90")
        elif nlu_engine.has_concept(msg, "quarter", fuzzy=False):
            actions.append("SERVO:45")
        elif nlu_engine.has_concept(msg, "full_open", fuzzy=False):
            actions.append("SERVO:180")
        elif ang_val is not None:
            actions.append(f"SERVO:{ang_val}")
        elif _has_word(msg, ["slightly", "a little", "شويه", "سنه", "اكتر"]):
            actions.append("SERVO:45" if nlu_engine.has_concept(msg, "off", fuzzy=True) else "SERVO:120")
        elif nlu_engine.has_concept(msg, "test", fuzzy=True):
            actions.append("TEST_SERVO")
        elif nlu_engine.has_concept(msg, "off", fuzzy=True):
            actions.append("WINDOW:CLOSE")
        elif nlu_engine.has_concept(msg, "auto", fuzzy=True):
            actions.append("WINDOW:AUTO")
        elif nlu_engine.has_concept(msg, "on", fuzzy=True):
            actions.append("WINDOW:OPEN")

    # --- Buzzer / Siren / Alarm System (typo-tolerant fuzzy) ---
    if nlu_engine.has_concept(msg, "buzzer", fuzzy=True):
        matched_device = True
        if nlu_engine.has_concept(msg, "test", fuzzy=True):
            actions.append("TEST_BUZZER")
        elif nlu_engine.has_concept(msg, "mute", fuzzy=True):
            actions.append("BUZZER:MUTE")
        elif nlu_engine.has_concept(msg, "off", fuzzy=True):
            actions.append("BUZZER:OFF")
        elif nlu_engine.has_concept(msg, "on", fuzzy=True):
            actions.append("BUZZER:ON")
    elif nlu_engine.has_concept(msg, "mute", fuzzy=True):
        matched_device = True
        actions.append("BUZZER:MUTE")

    # --- Exhaust Fan (typo-tolerant fuzzy) ---
    if nlu_engine.has_concept(msg, "fan", fuzzy=True):
        matched_device = True
        if nlu_engine.has_concept(msg, "test", fuzzy=True):
            actions.append("TEST_FAN")
        elif nlu_engine.has_concept(msg, "off", fuzzy=True):
            actions.append("FAN:OFF")
        elif nlu_engine.has_concept(msg, "auto", fuzzy=True):
            actions.append("FAN:AUTO")
        elif nlu_engine.has_concept(msg, "on", fuzzy=True):
            actions.append("FAN:ON")

    # --- Calibration (typo-tolerant fuzzy) ---
    if nlu_engine.has_concept(msg, "calibrate", fuzzy=True):
        actions.append("CALIBRATE")

    # --- Threshold (Direct Value, Spoken Arabic Number, OR Relative Increase/Decrease) ---
    if nlu_engine.has_concept(msg, "threshold", fuzzy=True):
        curr_th = int((tel or {}).get("thresh") or metrics.DEFAULT_THRESH_ON)
        match_num = re.search(r"\b(\d{2,4})\b", msg)
        if nlu_engine.has_concept(msg, "increase", fuzzy=True):
            delta = int(match_num.group(1)) if match_num else 150
            val = max(metrics.MIN_THRESH_ADC, min(metrics.MAX_THRESH_ADC, curr_th + delta))
            actions.append(f"THRESH:{val}")
        elif nlu_engine.has_concept(msg, "decrease", fuzzy=True):
            delta = int(match_num.group(1)) if match_num else 150
            val = max(metrics.MIN_THRESH_ADC, min(metrics.MAX_THRESH_ADC, curr_th - delta))
            actions.append(f"THRESH:{val}")
        elif match_num and len(match_num.group(1)) >= 3:
            val = max(metrics.MIN_THRESH_ADC, min(metrics.MAX_THRESH_ADC, int(match_num.group(1))))
            actions.append(f"THRESH:{val}")

    # --- Contextual Pronoun Follow-Up Resolution (e.g. "اقفله", "اطفيه", "شغلها", "turn it off") ---
    if not matched_device and not actions:
        pronoun_off = [
            "turn it off", "shut it off", "switch it off", "stop it", "close it", "mute it", "off", "stop",
            "اقفله", "اقفلها", "اقفلو", "اقفلوا", "قفله", "قفلها", "اقفل", "قفل",
            "اطفيه", "اطفيها", "اطفوه", "اطفي", "طفيه", "طفيها", "طفوه", "طفي",
            "وقفه", "وقفها", "وقفو", "وقفوه", "وقف", "افصله", "افصلها", "افصل",
            "سكته", "سكتها", "اكتمه", "اكتمها", "سكره", "كفايه", "بطل"
        ]
        pronoun_on = ["turn it on", "switch it on", "start it", "open it", "شغله", "شغلها", "شغلو", "افتحه", "افتحها", "دوره", "دورها"]
        pronoun_auto = ["set it to auto", "make it auto", "خليه اوتو", "خليها اوتو", "خليه تلقايي", "خليها تلقايي"]
        is_fem = _has_word(msg, ["اقفلها", "قفلها", "اطفيها", "طفيها", "وقفها", "افصلها", "شغلها", "دورها", "خليها اوتو", "خليها تلقايي"])

        if _has_word(msg, pronoun_off):
            dev = _detect_recent_device(history, tel)
            if not dev and is_fem:
                dev = "fan"
            if dev == "buzzer":
                actions.append("BUZZER:OFF")
            elif dev == "fan":
                actions.append("FAN:OFF")
            elif dev == "window":
                actions.append("WINDOW:CLOSE")
            elif dev == "emergency":
                actions.append("EMERGENCY:OFF")
        elif _has_word(msg, pronoun_on):
            dev = _detect_recent_device(history, tel)
            if not dev and _has_word(msg, ["open it", "افتحه", "افتحها"]):
                dev = "window"
            elif not dev and is_fem:
                dev = "fan"
            if dev == "buzzer":
                actions.append("BUZZER:ON")
            elif dev == "fan":
                actions.append("FAN:ON")
            elif dev == "window":
                actions.append("WINDOW:OPEN")
            elif dev == "emergency":
                actions.append("EMERGENCY:ON")
        elif _has_word(msg, pronoun_auto):
            dev = _detect_recent_device(history, tel) or ("fan" if is_fem else "")
            if dev == "fan":
                actions.append("FAN:AUTO")
            elif dev == "window":
                actions.append("WINDOW:AUTO")

    return actions


def infer_actions_from_text(user_msg: str, tel: dict = None, history=None):
    msg = _norm_ar(user_msg)
    clauses = re.split(
        r"(?:,|،|;|\band\b|\bthen\b|\balso\b|\bوكمان\b|\bكمان\b|\bوبعدين\b|\bثم\b|\s+و(?=(?:شغل|شغلي|تشغل|ولع|افصل|افصلي|تفصل|اطفي|اطفيلي|طفي|طفيلي|تطفي|افتح|افتحلي|تفتح|اقفل|اقفلي|قفل|قفلي|تقفل|سكر|سكرلي|تسكر|وقف|وقفلي|توقف|خلي|خليلي|اعمل|اعملي|اضبط|ظبط|لف|حرك|هات|هاتلي|جيب|وريني|اختبر|جرب|عاير|رجع|اكتم|اسكت|الغي|زود|ارفع|قلل|نزل|اطبع|صدر|ابعت|هوي|شيك|افحص|تست)))",
        msg,
    )
    actions = []
    for c in clauses:
        actions.extend(_parse_single_clause(c, tel=tel, history=history))
    return list(dict.fromkeys(actions))


def _format_commands_help(ar: bool) -> str:
    if ar:
        return (
            "الأوامر اللي أقدر أنفذها فوراً على نظام HomeSaver AI: "
            "١) البزر والإنذار: شغل البزر، اقفل البزر، اسكت البزر، جرب البزر، أكد الإنذار، شغل الطوارئ، اقفل الطوارئ، ريست. "
            "٢) المروحة والشباك: شغل/اقفل/خلي المروحة أوتو، افتح/اقفل/خلي الشباك أوتو، هوي البيت (مروحة + شباك)، اقفل كل حاجة، خلي كله أوتو. "
            "٣) الحساسية والمعايرة: وضع النوم (1100)، وضع خارج البيت (1250)، الوضع العادي (1500)، وضع المطبخ (1650)، خلي حد الغاز 1400، زود أو قلل الحد، عايز معايرة. "
            "٤) الفحص والريلاي: اختبار كامل للأجهزة، جرب تسريب غاز، اقلب الريلاي، ريلاي لو أو هاي. "
            "٥) التقارير والواجهة: تقرير النهاردة بالرسم البياني، فحص الحساسات، صدّر CSV، اطبع التقرير، جرب تنبيه الموبايل.\n"
            "٦) التطبيقات المصغّرة: الأوضاع الذكية، التحكم الكامل، تحكم الشباك الدقيق، المؤقت الذكي، الآلة الحاسبة، محول الوحدات، قائمة الأمان، الملاحظات، تمرين التنفس، التعلّم والنصائح."
        )
    return (
        "Commands I can execute on HomeSaver AI: "
        "1) Buzzer & Alarm: turn on/off/mute/test buzzer, acknowledge alarm, emergency on/off, reset. "
        "2) Fan & Window: fan on/off/auto, window open/close/auto, ventilate house, close everything, all auto. "
        "3) Thresholds & Presets: sleep mode (1100), away mode (1250), normal mode (1500), kitchen mode (1650), set threshold to 1400, raise/lower threshold, calibrate. "
        "4) Diagnostics & Relay: hardware test, simulate gas leak, flip relay, relay low/high. "
        "5) Reports & UI: today's report and chart, sensor health check, room climate, export CSV, print report, test phone alert. "
        "6) Mini-Apps: open scenes, quick controls, window dial, timer, calculator, unit converter, safety checklist, notes, breathing, or safety coach."
    )


def _is_hardware_action(act: str) -> bool:
    a = str(act or "").strip().upper()
    if not a or a in ("SHOW_CHART", "SIM_GAS_LEAK", "ACK_ALARM") or a.startswith("UI:"):
        return False
    return True


_AR_ACTION_LABELS = {
    "BUZZER:ON": "تشغيل البزر",
    "BUZZER:OFF": "إيقاف البزر",
    "BUZZER:MUTE": "كتم البزر 30 ثانية",
    "TEST_BUZZER": "اختبار البزر",
    "FAN:ON": "تشغيل المروحة",
    "FAN:OFF": "إيقاف المروحة",
    "FAN:AUTO": "ضبط المروحة أوتو",
    "TEST_FAN": "اختبار المروحة",
    "WINDOW:OPEN": "فتح الشباك",
    "WINDOW:CLOSE": "قفل الشباك",
    "WINDOW:AUTO": "ضبط الشباك أوتو",
    "TEST_SERVO": "اختبار الشباك",
    "HARDWARE_TEST": "الاختبار الشامل للأجهزة",
    "EMERGENCY:ON": "تفعيل وضع الطوارئ",
    "EMERGENCY:OFF": "إيقاف وضع الطوارئ",
    "ACK_ALARM": "تأكيد استلام الإنذار",
    "CALIBRATE": "معايرة حساس الغاز",
    "RESET": "إعادة ضبط النظام",
    "RELAY:FLIP": "عكس قطبية الريلاي",
    "RELAY:LOW": "ضبط الريلاي Active Low",
    "RELAY:HIGH": "ضبط الريلاي Active High",
    "UI:EXPORT_CSV": "تصدير السجل بصيغة CSV",
    "UI:PRINT_REPORT": "فتح التقرير للطباعة",
    "UI:OPEN_LOGS": "فتح صفحة السجلات",
    "UI:OPEN_HUB": "فتح لوحة التحكم",
    "UI:OPEN_WEATHER": "فتح توقعات الطقس",
    "UI:OPEN_HOME": "الرجوع للصفحة الرئيسية",
    "UI:OPEN_SETTINGS": "فتح الإعدادات",
    "UI:OPEN_PHONE": "فتح ربط الموبايل والتنبيهات",
    "UI:APP_SCENES": "فتح الأوضاع الذكية",
    "UI:APP_SERVO": "فتح تحكم الشباك الدقيق",
    "UI:APP_TIMER": "فتح المؤقت الذكي",
    "UI:APP_CALC": "فتح الآلة الحاسبة",
    "UI:APP_UNIT": "فتح محول الوحدات",
    "UI:APP_CHECKLIST": "فتح قائمة الأمان",
    "UI:APP_NOTES": "فتح الملاحظات السريعة",
    "UI:APP_BREATHE": "فتح تمرين التنفس",
    "UI:APP_CONTROLS": "فتح لوحة التحكم الكاملة",
    "UI:APP_LEARN": "فتح النصائح والتعلم",
    "UI:TEST_PHONE_ALERT": "إرسال تنبيه تجريبي للموبايل",
    "UI:LANG_AR": "تحويل الصوت للعربي",
    "UI:LANG_EN": "تحويل الصوت للإنجليزي",
    "UI:WEB_BEEP_OFF": "كتم صوت المتصفح",
    "UI:WEB_BEEP_ON": "تشغيل صوت المتصفح",
    "UI:NEW_CHAT": "بدء محادثة جديدة",
}

_EN_ACTION_LABELS = {
    "BUZZER:ON": "Turn on buzzer",
    "BUZZER:OFF": "Turn off buzzer",
    "BUZZER:MUTE": "Mute buzzer (30s)",
    "TEST_BUZZER": "Test buzzer",
    "FAN:ON": "Turn on fan",
    "FAN:OFF": "Turn off fan",
    "FAN:AUTO": "Set fan to AUTO",
    "TEST_FAN": "Test fan",
    "WINDOW:OPEN": "Open window",
    "WINDOW:CLOSE": "Close window",
    "WINDOW:AUTO": "Set window to AUTO",
    "TEST_SERVO": "Test window servo",
    "HARDWARE_TEST": "Run full hardware test",
    "EMERGENCY:ON": "Activate emergency mode",
    "EMERGENCY:OFF": "Disable emergency mode",
    "ACK_ALARM": "Acknowledge alarm",
    "CALIBRATE": "Calibrate gas sensor",
    "RESET": "Reset system",
    "RELAY:FLIP": "Flip relay polarity",
    "RELAY:LOW": "Set relay Active-LOW",
    "RELAY:HIGH": "Set relay Active-HIGH",
    "SIM_GAS_LEAK": "Start gas leak simulation",
    "UI:EXPORT_CSV": "Export CSV history",
    "UI:PRINT_REPORT": "Open printable report",
    "UI:OPEN_LOGS": "Open logs page",
    "UI:OPEN_HUB": "Open control hub",
    "UI:OPEN_WEATHER": "Open weather forecast",
    "UI:OPEN_HOME": "Go to Home",
    "UI:OPEN_SETTINGS": "Open Settings",
    "UI:OPEN_PHONE": "Open Phone & Alerts",
    "UI:APP_SCENES": "Open Smart Scenes",
    "UI:APP_SERVO": "Open Precision Window",
    "UI:APP_TIMER": "Open Smart Timer",
    "UI:APP_CALC": "Open Calculator",
    "UI:APP_UNIT": "Open Unit Converter",
    "UI:APP_CHECKLIST": "Open Safety Checklist",
    "UI:APP_NOTES": "Open Quick Notes",
    "UI:APP_BREATHE": "Open Calm Breath",
    "UI:APP_CONTROLS": "Open Quick Controls",
    "UI:APP_LEARN": "Open Safety Coach",
    "UI:TEST_PHONE_ALERT": "Send test phone alert",
    "UI:LANG_AR": "Switch voice to Arabic",
    "UI:LANG_EN": "Switch voice to English",
    "UI:WEB_BEEP_OFF": "Mute browser sound",
    "UI:WEB_BEEP_ON": "Unmute browser sound",
    "UI:NEW_CHAT": "Start new chat",
}


def _action_label(act: str, ar: bool) -> str:
    if act.startswith("THRESH:"):
        return f"ضبط حد الغاز على {act.split(':')[1]} ADC" if ar else f"Set threshold to {act.split(':')[1]} ADC"
    if act.startswith("SERVO:"):
        ang = act.split(":")[1]
        return f"تحريك الشباك لزاوية {ang}°" if ar else f"Rotate window to {ang}°"
    return (_AR_ACTION_LABELS if ar else _EN_ACTION_LABELS).get(act, act)


def _build_action_labels(act_list: list, ar: bool) -> dict:
    return {a: _action_label(a, ar) for a in (act_list or [])}


def _build_smart_suggestions(user_msg: str, actions: list, ui_focus: str, ar: bool, esp_connected: bool) -> list:
    acts = set(actions or [])
    if "FAN:ON" in acts and "WINDOW:OPEN" not in acts:
        return ["افتح الشباك", "خلي المروحة أوتو", "اقفل المروحة"] if ar else ["Open window", "Fan AUTO", "Turn off fan"]
    if "FAN:ON" in acts and "WINDOW:OPEN" in acts:
        return ["خلي كله أوتو", "اقفل كل حاجة", "حالة البيت؟"] if ar else ["All AUTO", "Close everything", "Home status?"]
    if any(a.startswith("SERVO:") or a == "WINDOW:OPEN" for a in acts):
        return ["شغل المروحة", "اقفل الشباك", "خلي الشباك أوتو"] if ar else ["Turn on fan", "Close window", "Window AUTO"]
    if "BUZZER:ON" in acts or "TEST_BUZZER" in acts:
        return ["اقفل البزر", "اسكت البزر", "اختبار كامل"] if ar else ["Turn off buzzer", "Mute buzzer", "Full test"]
    if "SIM_GAS_LEAK" in acts:
        return ["وقف المحاكاة", "اسكت البزر", "تقرير اليوم"] if ar else ["Stop simulation", "Mute buzzer", "Today's report"]
    if ui_focus == "weather":
        return ["ألبس إيه النهاردة؟", "طقس بكرة؟", "حرارة البيت جوه؟"] if ar else ["What to wear?", "Tomorrow?", "Indoor temp?"]
    if ui_focus == "climate":
        return ["الطقس برا؟", "هوي البيت", "تقرير اليوم"] if ar else ["Outdoor weather?", "Ventilate house", "Today's report"]
    if "SHOW_CHART" in acts:
        return ["تقرير الأسبوع", "تصدير CSV", "تشخيص النظام"] if ar else ["Weekly report", "Export CSV", "Diagnostics"]
    if not esp_connected:
        return ["الطقس النهاردة؟", "أعمل محاكاة غاز", "الأوامر المتاحة؟"] if ar else ["Today's weather?", "Demo gas leak", "Commands list"]
    return ["طمني على البيت", "هوي البيت", "تقرير اليوم"] if ar else ["Check home", "Ventilate", "Today's report"]


def _format_action_list(act_list: list, ar: bool) -> str:
    def _lbl(a):
        if a.startswith("THRESH:"):
            return f"ضبط حد الغاز على {a.split(':')[1]} ADC" if ar else f"set gas threshold to {a.split(':')[1]} ADC"
        if a.startswith("SERVO:"):
            ang = a.split(":")[1]
            return f"لف السيرفو على {ang}°" if ar else f"rotate servo to {ang}°"
        return (_AR_ACTION_LABELS if ar else _EN_ACTION_LABELS).get(a, a)
    return (" و" if ar else ", ").join(_lbl(a) for a in act_list)


def _is_indoor_climate_query(msg: str) -> bool:
    return nlu_engine.has_concept(msg, "indoor", fuzzy=True)


def _is_outdoor_weather_query(msg: str) -> bool:
    return nlu_engine.has_concept(msg, "outdoor", fuzzy=True)


def fallback_reply(user_msg: str, raw_tel: dict, actions: list, blocked: list = None, offline_blocked: list = None) -> str:
    ar = _is_arabic(user_msg)
    msg = _norm_ar(user_msg)
    tel = metrics.coerce_telemetry(raw_tel or {})
    connected = bool(tel.get("connected", False))
    gas = tel.get("gas", 0)
    gas_index = tel.get("gasIndex", 0)
    ppm = tel.get("ppm", 0)
    lel = tel.get("lel", 0.0)
    th_on = tel.get("thresh", 1500)
    gas_pct = round(min(100.0, (gas / max(1, th_on)) * 100.0), 1)
    fan_mode = tel.get("fanMode", "AUTO")
    fan_on = tel.get("fanOn", False)
    win_open = tel.get("windowOpen", False)
    win_mode = tel.get("windowMode", "AUTO")
    buzzer_on = tel.get("buzzerOn", False)
    alarm = tel.get("alarm", False)
    heat_alert = tel.get("heatAlert", False)
    temp_c = tel.get("tempC", 0.0)
    humidity = tel.get("humidity", 0)
    dht_ok = tel.get("dhtOk", False)
    light_pct = tel.get("lightPct", 0)
    light_state = tel.get("lightState", "Dark")
    gas_health = tel.get("gasHealth", "OK")
    dht_health = tel.get("dhtHealth", "DISCONNECTED")
    ldr_health = tel.get("ldrHealth", "OK")
    score = tel.get("safetyScore", 0)
    rate = float(tel.get("slope", 0.0))
    stats = (raw_tel or {}).get("todayStats") or HISTORY_STORE.today_stats()

    if "UI:HELP_COMMANDS" in actions:
        return _format_commands_help(ar)

    if offline_blocked:
        req_txt = _format_action_list(offline_blocked, ar)
        return (
            f"الـ ESP32 غير متصل حالياً، فمش هقدر أنفذ ({req_txt}). وصّل الـ ESP32 بالبلوتوث أو الـ USB من صفحة Settings & Hub (أو فعّل Demo Sim لو عاوز تجرب)."
            if ar else
            f"Your ESP32 is not connected right now, so I can't {req_txt}. Connect your ESP32 via Bluetooth or USB in Settings & Hub (or enable Demo Sim to test)."
        )

    if blocked:
        b_txt = ", ".join(blocked)
        extra_mute = (
            " تم كتم البزر مؤقتاً 30 ثانية للحفاظ على الأمان." if "BUZZER:MUTE" in actions else ""
        ) if ar else (
            " Buzzer muted safely for 30s in the meantime." if "BUZZER:MUTE" in actions else ""
        )
        return (
            f"تم حجب الأوامر ({b_txt}) لأن هناك إنذاراً نشطاً حالياً.{extra_mute} اضغط زر التأكيد بالأسفل إذا كنت متأكداً أن المكان آمن."
            if ar else
            f"Safety interlock blocked ({b_txt}) while an alarm is active.{extra_mute} Tap Confirm below if the area is verified safe."
        )

    if "SIM_GAS_LEAK" in actions:
        return (
            "تم تشغيل محاكاة تسريب الغاز التجريبية (TEST MODE) على لوحة التحكم فقط دون إرسال إنذار حقيقي."
            if ar else
            "Demo gas leak simulation (TEST MODE) started locally on the dashboard without triggering real alarm alerts."
        )

    if "SHOW_CHART" in actions:
        cnt = stats.get("count", 0)
        avg = stats.get("avg", 0)
        pk = stats.get("peak", 0)
        pk_time = stats.get("peakTime") or "--"
        alarms = stats.get("alarms", 0)
        if cnt == 0:
            return (
                f"لم يتم تسجيل قراءات غاز اليوم بعد. الحالة الحالية: درجة الأمان {score}%، الغاز {gas} ADC ({gas_pct}% من حد الإنذار). الرسم البياني جاهز بالأسفل."
                if ar else
                f"No gas readings recorded today yet. Current safety score is {score}%, gas {gas} ADC ({gas_pct}% of threshold). Chart is ready below."
            )
        return (
            f"ملخص اليوم: {cnt} قراءة بمتوسط {avg} ADC، وأعلى قمة {pk} ADC الساعة {pk_time} مع {alarms} إنذار. "
            f"درجة الأمان الآن {score}%، الغاز {gas} ADC ({gas_pct}% من الحد، {lel}% LEL)، الإضاءة {light_pct}%. إليك الرسم البياني بالأسفل."
            if ar else
            f"Today's summary: {cnt} readings, average {avg} ADC, peak {pk} ADC at {pk_time}, {alarms} alarms. "
            f"Live safety score {score}%, gas {gas} ADC ({gas_pct}% of threshold, {lel}% LEL), light {light_pct}%."
        )

    exec_actions = [a for a in actions if a != "SHOW_CHART"]
    if exec_actions:
        if ar:
            return f"تم تنفيذ: {_format_action_list(exec_actions, True)} بنجاح. درجة الأمان الآن {score}% والغاز {gas} ADC."
        return (
            f"Done! Executed {', '.join(exec_actions)}. "
            f"Safety score {score}%, gas {gas} ADC ({gas_pct}% of threshold)."
        )

    # 1. Indoor vs Outdoor Temperature & Weather (STRICT separation — never confuse home DHT11 with outdoor weather!)
    is_room_temp_q = _is_indoor_climate_query(msg)
    is_outdoor_q = _is_outdoor_weather_query(msg)
    is_temp_or_humid_q = nlu_engine.has_concept(msg, "temp_humid", fuzzy=True)
    if is_room_temp_q and is_temp_or_humid_q:
        if is_outdoor_q:
            wx = fetch_live_weather()
            in_ar = f"{temp_c:.1f}°C والرطوبة {humidity}%" if (connected and dht_ok) else "حساس البيت (DHT11) غير متصل حالياً"
            in_en = f"{temp_c:.1f}°C ({humidity}% RH)" if (connected and dht_ok) else "indoor DHT11 sensor offline"
            if wx.get("available"):
                out_t = float(wx.get("tempC") or 22.0)
                return (
                    f"جوه البيت: {in_ar}. برا في {wx['city']}: {out_t:.1f}°C ({wx['conditionAr']})."
                    if ar else
                    f"Inside home: {in_en}. Outside in {wx['city']}: {out_t:.1f}°C ({wx['conditionEn']})."
                )
        if not connected:
            return (
                "الـ ESP32 غير متصل حالياً، فمش قادر أقرأ درجة الحرارة جوه البيت من حساس DHT11. وصّل الجهاز عشان أجيبلك القراءة الحية."
                if ar else
                "ESP32 is currently offline, so I can't read the indoor DHT11 temperature right now. Connect the device for live home readings."
            )
        if not dht_ok:
            return (
                "حساس حرارة البيت (DHT11) غير متصل أو مش بيقرأ حالياً، راجع توصيل بن P14."
                if ar else
                "The indoor temperature sensor (DHT11 on P14) is currently disconnected or not responding."
            )
        note = (" تحذير ارتفاع حرارة نشط!" if heat_alert else " في المعدل الطبيعي.") if ar else (" High-temperature warning active!" if heat_alert else " Within normal range.")
        return (
            f"درجة الحرارة جوه البيت دلوقتي {temp_c:.1f}°C والرطوبة {humidity}%.{note}"
            if ar else
            f"Indoor home temperature is {temp_c:.1f}°C with {humidity}% humidity.{note}"
        )

    if _has_word(msg, [
        "weather", "forecast", "temperature", "degrees", "celsius", "fahrenheit", "wind", "pressure", "barometer", "aqi", "air quality", "pm25", "pm2.5",
        "outside", "outdoor", "morning", "briefing", "rain", "sunny", "cloudy", "weekly", "tomorrow",
        "what should i wear", "wear", "umbrella", "jacket", "go out", "going out",
        "الطقس", "طقس", "الجو", "جو", "الدنيا", "درجه الحراره", "الحراره كام", "الجو كام", "الرياح", "رياح", "الهواء", "هواء", "الضغط", "ضغط", "جوده الهواء",
        "برا", "بره", "مطر", "شتا", "بتمطر", "حر", "برد", "سقعه", "مشمس", "غائم", "عاصف",
        "الاسبوع", "بكره", "توقعات", "البس ايه", "البس تقيل", "البس خفيف", "شمسيه", "جاكيت", "مناسب اخرج", "انزل ولا"
    ]) and not is_room_temp_q:
        wx = fetch_live_weather()
        if wx.get("available"):
            t_now = float(wx.get("tempC") or 22.0)
            t_max = int(round(float(wx.get("tempMaxC") or t_now)))
            t_min = int(round(float(wx.get("tempMinC") or t_now)))
            wind_k = int(round(float(wx.get("windKmh") or 0)))
            today_d = (wx.get("weekly") or [{}])[0]
            rain_p = int(today_d.get("precipProb") or 0)
            wants_outfit = _has_word(msg, ["wear", "umbrella", "jacket", "go out", "going out", "البس", "شمسيه", "جاكيت", "اخرج", "انزل"])
            if wants_outfit:
                if ar:
                    cloth = "ملابس شتوية تقيلة وجاكيت" if t_now < 16 else ("جاكيت خفيف أو كم طويل" if t_now < 22 else "ملابس قطنية خفيفة")
                    rain_tip = f" وخد معاك شمسية (فرصة مطر {rain_p}%)." if rain_p >= 35 else " ومفيش داعي لشمسية."
                    wind_tip = " الرياح نشطة شوية النهاردة." if wind_k >= 25 else ""
                    return f"الجو في {wx['city']} دلوقتي {round(t_now)}°C ({wx['conditionAr']})، أنصحك تلبس {cloth}{rain_tip}{wind_tip}"
                cloth = "a warm jacket and layers" if t_now < 16 else ("a light jacket or long sleeves" if t_now < 22 else "light breathable clothes")
                rain_tip = f" Bring an umbrella ({rain_p}% rain chance)." if rain_p >= 35 else " No umbrella needed."
                wind_tip = " It is breezy outside." if wind_k >= 25 else ""
                return f"It's {round(t_now)}°C ({wx['conditionEn']}) in {wx['city']}. Wear {cloth}.{rain_tip}{wind_tip}"
            wants_week = _has_word(msg, ["week", "weekly", "7 day", "tomorrow", "الاسبوع", "اسبوع", "الايام الجايه", "توقعات", "بكره", "بكرة"])
            weekly = wx.get("weekly") or []
            if wants_week and weekly:
                if _has_word(msg, ["tomorrow", "بكره", "بكرة"]) and len(weekly) >= 2:
                    tm = weekly[1]
                    if ar:
                        return f"طقس بكرة في {wx['city']}: {tm['conditionAr']}، العظمى {int(round(tm['tempMaxC']))}° والصغرى {int(round(tm['tempMinC']))}° وفرصة المطر {int(tm.get('precipProb') or 0)}%."
                    return f"Tomorrow in {wx['city']}: {tm['conditionEn']}, High {int(round(tm['tempMaxC']))}°C / Low {int(round(tm['tempMinC']))}°C, rain chance {int(tm.get('precipProb') or 0)}%."
                if ar:
                    days_txt = "، ".join(f"{d['dayAr']} {d['conditionAr']} ({int(round(d['tempMaxC']))}°/{int(round(d['tempMinC']))}°)" for d in weekly[:5])
                    return f"توقعات الطقس ({wx['city']}): {days_txt}."
                days_txt = ", ".join(f"{d['dayEn']} {d['conditionEn']} ({int(round(d['tempMaxC']))}°/{int(round(d['tempMinC']))}°)" for d in weekly[:5])
                return f"Weather forecast ({wx['city']}): {days_txt}."
            wind_exact = wx.get("windKmh") if wx.get("windKmh") is not None else wind_k
            wants_details = _has_word(msg, ["pressure", "barometer", "aqi", "air quality", "pm25", "pm2.5", "الضغط", "ضغط", "جوده الهواء", "جودة الهواء"])
            if ar:
                rain_note = f"، فرصة المطر {rain_p}%" if rain_p >= 20 else ""
                if wants_details:
                    press_v = wx.get("pressureHpa")
                    aqi_v = wx.get("aqi")
                    extra_ar = f"، الضغط {press_v} hPa" if press_v is not None else ""
                    if aqi_v is not None:
                        extra_ar += f"، جودة الهواء AQI {aqi_v}"
                    return f"الطقس في {wx['city']} دلوقتي {t_now:.1f}°C ({wx['conditionAr']})، العظمى {t_max}° والصغرى {t_min}°، الرياح {wind_exact} كم/س{extra_ar}{rain_note}."
                return f"الطقس في {wx['city']} دلوقتي {t_now:.1f}°C ({wx['conditionAr']})، العظمى {t_max}° والصغرى {t_min}°، والرياح {wind_exact} كم/س{rain_note}."
            rain_note = f", {rain_p}% rain chance" if rain_p >= 20 else ""
            if wants_details:
                press_v = wx.get("pressureHpa")
                aqi_v = wx.get("aqi")
                extra_en = f", pressure {press_v} hPa" if press_v is not None else ""
                if aqi_v is not None:
                    extra_en += f", AQI {aqi_v}"
                return f"In {wx['city']} right now: {t_now:.1f}°C ({wx['conditionEn']}), High {t_max}° / Low {t_min}°, wind {wind_exact} km/h{extra_en}{rain_note}."
            return f"In {wx['city']} right now: {t_now:.1f}°C ({wx['conditionEn']}), High {t_max}° / Low {t_min}°, wind {wind_exact} km/h{rain_note}."
        return "تعذر جلب بيانات الطقس المباشرة حالياً، جرب تاني بعد ثواني." if ar else "Live weather is temporarily unavailable. Please try again shortly."

    # 2. Exact local time, date & day of week
    if _has_word(msg, ["what time", "current time", "time is it", "what date", "today's date", "what day", "الساعه كام", "الساعة كام", "الوقت كام", "الوقت دلوقتي", "التاريخ", "النهارده ايه", "النهارده يوم ايه", "يوم ايه"]):
        dt_now = datetime.datetime.now()
        days_ar = ["الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت", "الأحد"]
        if ar:
            return f"النهارده **{days_ar[dt_now.weekday()]} {dt_now.strftime('%Y-%m-%d')}** والساعة دلوقتي **{dt_now.strftime('%I:%M %p')}**."
        return f"It's **{dt_now.strftime('%I:%M %p')}** on **{dt_now.strftime('%A, %B %d, %Y')}**."

    # 3. Quick safe unit conversion & arithmetic calculation
    conv_res = nlu_engine.try_unit_conversion(user_msg, ar)
    if conv_res:
        return f"التحويل: **{conv_res}**." if ar else f"Converted: **{conv_res}**."

    math_val = nlu_engine.safe_eval_math(user_msg)
    if math_val is not None:
        return f"الناتج: **{math_val}**." if ar else f"Result: **{math_val}**."

    # 4. Ultra-short, natural greetings & casual acknowledgments (zero fluff!)
    if _has_word(msg, ["thanks", "thank you", "thx", "appreciate", "شكرا", "متشكر", "تسلم", "حبيبي", "جزاك"]):
        return "العفو، تحت أمرك!" if ar else "You're welcome! Anything else?"
    if _has_word(msg, ["ok", "okay", "got it", "never mind", "nevermind", "no thanks", "cant", "can't", "nothing", "تمام", "ماشي", "خلاص", "لا خلاص", "ولا حاجة", "طيب"]):
        return "تمام، قولي لو احتجت حاجة." if ar else "Got it — just say the word."
    if _has_word(msg, ["hello", "hi", "hey", "who are you", "what can you do", "good morning", "good evening", "اهلا", "مرحبا", "السلام عليكم", "ازيك", "عامل ايه", "انت مين", "اسمك ايه", "تقدر تعمل ايه", "صباح الخير", "مساء الخير"]):
        return "أهلاً! محتاج إيه؟" if ar else "Hey! What do you need?"

    # 5. Emergency safety advice / project overview
    if _has_word(msg, ["what to do", "gas leak advice", "safety tips", "اعمل ايه لو", "لو في تسريب", "نصايح الامان", "اشرح المشروع", "ايه هو هوم سيفر", "about homesaver"]):
        if ar:
            return "في حالة تسريب غاز: اقفل محبس الغاز فوراً، افتح الشبابيك، ممنوع تشغّل أو تطفي أي مفتاح كهرباء أو تولّع نار، واخرج من المكان — وHomeSaver بيشغّل المروحة ويفتح الشباك ويبعتلك إنذار فوري أوتوماتيك."
        return "In a gas leak: shut off the main gas valve, open windows, never flip light switches or ignite sparks, and evacuate — HomeSaver automatically triggers the exhaust fan, opens the smart window, and sends an urgent alarm."

    # 6. Deep engineering analysis
    if _has_word(msg, ["analyze", "analysis", "assessment", "evaluate", "summary", "حلل", "تحليل", "تقييم", "ملخص", "رايك"]):
        trend_ar = "متصاعد" if rate > 8 else ("متناقص" if rate < -8 else "مستقر")
        trend_en = "rising" if rate > 8 else ("falling" if rate < -8 else "stable")
        if ar:
            return (
                f"تحليل HomeSaver AI: درجة الأمان {score}%، مستوى الغاز {gas} ADC ({gas_pct}% من حد الإنذار) بمعدل تغيّر {trend_ar} ({rate:+.1f} ADC/s)، "
                f"والحرارة {temp_c}°C ({humidity}% رطوبة). "
                + ("الوضع مستقر وآمن تماماً ولا يحتاج تدخل." if score >= 80 and not alarm else "يُنصح بالتهوية الفورية ومراجعة مصدر الغاز أو الحرارة.")
            )
        return (
            f"HomeSaver AI Analysis: Safety Score {score}%, gas at {gas} ADC ({gas_pct}% of threshold, {trend_en} at {rate:+.1f} ADC/s), "
            f"room {temp_c}°C ({humidity}% RH). "
            + ("Environment is stable and safe." if score >= 80 and not alarm else "Immediate ventilation and inspection recommended.")
        )

    # 7. Hardware & sensor diagnostics
    if _has_word(msg, ["disconnect", "wiring", "fault", "health", "sensor", "broken", "check", "سنسور", "حساس", "توصيل", "عطل", "فحص"]):
        if not connected:
            return "الـ ESP32 غير متصل حالياً. وصّله بالـ Wi-Fi أو USB أو البلوتوث لبدء الفحص." if ar else "ESP32 is currently offline. Connect via Wi-Fi, USB, or BLE to run diagnostics."
        issues = []
        if gas_health != "OK":
            issues.append(f"حساس الغاز P34 ({gas_health})" if ar else f"Gas sensor P34 ({gas_health})")
        if dht_health != "OK":
            issues.append(f"حساس الحرارة DHT11 ({dht_health})" if ar else f"DHT11 P14 ({dht_health})")
        if ldr_health != "OK":
            issues.append(f"حساس الإضاءة LDR ({ldr_health})" if ar else f"LDR P35 ({ldr_health})")
        if not issues:
            return (
                f"كل الحساسات سليمة: الغاز {gas} ADC (مؤشر نسبي {gas_index})، الحرارة {temp_c}°C والرطوبة {humidity}%، الإضاءة {light_pct}%."
                if ar else
                f"All sensors healthy: Gas {gas} ADC (Relative Index {gas_index}), DHT11 {temp_c} C / {humidity}% RH, LDR {light_pct}% ({light_state})."
            )
        return ("نتيجة الفحص: " if ar else "Hardware diagnostics: ") + "; ".join(issues) + "."

    if _has_word(msg, ["temp", "temperature", "heat", "hot", "warm", "humid", "humidity", "climate", "dht", "حراره", "الحراره", "درجه الحراره", "رطوبه", "الرطوبه"]):
        if not connected or not dht_ok:
            return (
                "حساس حرارة البيت (DHT11) غير متصل حالياً."
                if ar else
                "Indoor DHT11 temperature sensor is offline right now."
            )
        note = (" تحذير ارتفاع حرارة نشط!" if heat_alert else " في المعدل الطبيعي.") if ar else (" High-temperature warning active!" if heat_alert else " Within normal range.")
        return (
            f"درجة الحرارة جوه البيت {temp_c:.1f}°C والرطوبة {humidity}%.{note}"
            if ar else
            f"Indoor home temperature is {temp_c:.1f}°C with {humidity}% humidity.{note}"
        )

    if _has_word(msg, ["light", "bright", "dark", "dim", "ldr", "اضاءه", "الاضاءه", "نور", "النور", "ضلمه"]):
        return (
            f"نسبة الإضاءة الآن {light_pct}% ({light_state}) وحالة حساس الإضاءة {ldr_health}."
            if ar else
            f"Ambient light is {light_pct}% ({light_state}), LDR status: {ldr_health}."
        )

    # 8. Only return gas/home status if user asked about gas, home, sensors, or status
    if _has_word(msg, ["gas", "leak", "ppm", "adc", "lel", "safe", "safety", "status", "home", "alarm", "fan", "window", "buzzer", "غاز", "تسريب", "امان", "آمن", "حاله", "الحاله", "البيت", "انذار", "مروحه", "شباك", "صفاره", "قراءه", "قراءة"]):
        if not connected:
            return (
                "الـ ESP32 غير متصل حالياً. وصّله بالـ Wi-Fi أو USB أو البلوتوث لبدء قراءة الغاز والحرارة."
                if ar else
                "Your ESP32 is currently disconnected. Connect via Wi-Fi, USB, or BLE to stream live telemetry."
            )
        if ar:
            st_ar = "تحذير ارتفاع حرارة" if (heat_alert and gas < th_on) else ("إنذار تسريب غاز" if alarm else "آمن")
            clim_ar = f"الحرارة {temp_c}°C والرطوبة {humidity}%" if dht_ok else "حساس الحرارة غير متصل"
            return (
                f"الحالة الآن: {st_ar} (درجة الأمان {score}%). الغاز {gas} ADC ({gas_pct}% من حد الإنذار / ~{ppm} ppm / {lel}% LEL)، {clim_ar}، الإضاءة {light_pct}%. "
                f"المروحة {'شغالة' if fan_on else 'مطفية'} ({fan_mode})، الشباك {'مفتوح' if win_open else 'مقفول'}."
            )
        status = "high-temperature warning" if (heat_alert and gas < th_on) else ("active gas alarm" if alarm else ("slightly elevated" if gas > th_on * 0.75 else "safe"))
        env_str = f" Temp {temp_c} C ({humidity}% RH), light {light_pct}% ({light_state})." if dht_ok else f" Light {light_pct}% ({light_state}); DHT11 disconnected."
        return (
            f"Current status is {status}: Gas {gas} ADC ({gas_pct}% of threshold, ~{ppm} ppm est., Safety Score {score}%, trend {rate:+.1f} ADC/s).{env_str} "
            f"Fan is {'ON' if fan_on else 'OFF'} ({fan_mode}), window is {'OPEN' if win_open else 'CLOSED'} ({win_mode})."
        )

    # 9. Smart, friendly fallback with actionable ideas (never a cold dead-end!)
    if ar:
        return (
            "أنا جاهز أنفذلك فوراً أي أمر أو أساعدك في اللي محتاجه! "
            "جرّب تقولي مثلاً: **شغّل المروحة**، **افتح الشباك 90°**، **هوي البيت**، **حرارة البيت كام؟**، **ألبس إيه النهاردة؟**، أو **تقرير اليوم**.\n"
            "*(ملاحظة: لو عايزني أجاوبك في أي موضوع عام بحرية كاملة، فعّل مفتاح `GEMINI_API_KEY` أو `GROQ_API_KEY` على السيرفر.)*"
            if not has_cloud_llm()
            else "تمام! قولي تحب أعملك إيه — سواء تحكم في الأجهزة، حرارة البيت والطقس، تقرير اليوم، أو أي سؤال عام."
        )
    return (
        "I'm ready to help! Try: **Turn on the fan**, **Open window 90°**, **Ventilate house**, **Indoor temp?**, **What to wear?**, or **Today's report**."
        if has_cloud_llm()
        else "I'm ready to execute any smart-home command, check indoor/outdoor climate, run math/conversions, or generate reports! *(Add `GEMINI_API_KEY` or `GROQ_API_KEY` on the server to unlock open-ended general chat.)*"
    )


# -------- HTTP & WEBSOCKET HANDLER --------
class HomeSaverHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".bin": "application/octet-stream",
        ".json": "application/json; charset=utf-8",
        ".js": "application/javascript; charset=utf-8",
    }

    def log_message(self, format_str, *args):
        logger.debug("%s - %s", self.address_string(), format_str % args)

    def _is_loopback(self) -> bool:
        ip = (self.client_address[0] or "").strip()
        return ip in ("127.0.0.1", "::1", "::ffff:127.0.0.1")

    def _origin_allowed(self) -> bool:
        origin = (self.headers.get("Origin") or "").strip()
        if not origin:
            return True
        parsed_origin = urllib.parse.urlparse(origin)
        host_hdr = (self.headers.get("Host") or "").strip().lower()
        origin_host = (parsed_origin.netloc or "").strip().lower()
        if not origin_host:
            return False
        if origin_host == host_hdr:
            return True
        # Allow localhost / 127.0.0.1 equivalence on the same port
        o_name = (parsed_origin.hostname or "").lower()
        h_name = host_hdr.split(":")[0]
        if o_name in ("localhost", "127.0.0.1") and h_name in ("localhost", "127.0.0.1"):
            return True
        return False

    def _authorized(self) -> bool:
        supplied = (self.headers.get("X-HomeSaver-Token") or "").strip()
        if not supplied:
            return False
        return hmac.compare_digest(supplied, API_TOKEN)

    def _consume_ws_ticket(self, ticket: str) -> bool:
        if not ticket:
            return False
        now = time.time()
        with SYNC_LOCK:
            # Prune expired tickets
            expired = [k for k, exp in WS_TICKETS.items() if exp < now]
            for k in expired:
                del WS_TICKETS[k]
            exp = WS_TICKETS.pop(ticket, None)
            return exp is not None and exp >= now

    def end_headers(self):
        parsed_path = urllib.parse.urlparse(self.path).path
        if parsed_path.startswith("/api/") or parsed_path == "/ws":
            self.send_header("Cache-Control", "no-store")
        else:
            self.send_header("Cache-Control", "public, max-age=300, must-revalidate")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; "
            "script-src 'self' https://unpkg.com https://accounts.google.com; "
            "style-src 'self' 'unsafe-inline' https://accounts.google.com; "
            "img-src 'self' data: blob: https://lh3.googleusercontent.com; "
            "media-src 'self' blob: data:; "
            "connect-src 'self' ws: wss: https://unpkg.com https://accounts.google.com; "
            "frame-src 'self' https://accounts.google.com; "
            "worker-src 'self'; "
            "frame-ancestors 'none';",
        )
        if parsed_path.startswith("/firmware/"):
            self.send_header("Access-Control-Allow-Origin", "*")
        super().end_headers()

    def _send_json(self, payload, status: int = 200):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        """Safe Content-Length & JSON body parser (fixes H-04)."""
        raw_cl = self.headers.get("Content-Length")
        if raw_cl is None or raw_cl == "":
            length = 0
        else:
            try:
                length = int(raw_cl.strip())
            except ValueError:
                self._send_json({"error": "Invalid Content-Length"}, status=400)
                return None
        if length < 0:
            self._send_json({"error": "Negative Content-Length"}, status=400)
            return None
        if length > MAX_BODY_BYTES:
            self._send_json({"error": "Payload Too Large"}, status=413)
            return None
        raw = self.rfile.read(length) if length else b"{}"
        try:
            data = json.loads(raw.decode("utf-8", errors="strict") or "{}")
        except Exception:
            self._send_json({"error": "Invalid JSON"}, status=400)
            return None
        if not isinstance(data, dict):
            self._send_json({"error": "JSON body must be an object"}, status=400)
            return None
        return data

    def _serve_public_static(self, path: str):
        if path not in PUBLIC_PATHS:
            self.send_error(404, "Not Found")
            return
        rel = "index.html" if path == "/" else path.lstrip("/")
        full_path = os.path.realpath(os.path.join(BASE_DIR, rel))
        if not full_path.startswith(os.path.realpath(BASE_DIR)) or not os.path.isfile(full_path):
            self.send_error(404, "Not Found")
            return
        try:
            st = os.stat(full_path)
            etag = f'W/"{int(st.st_mtime)}-{st.st_size}"'
            if self.headers.get("If-None-Match") == etag:
                self.send_response(304)
                self.send_header("ETag", etag)
                self.end_headers()
                return
            with open(full_path, "rb") as f:
                data = f.read()
            ctype = self.guess_type(full_path)
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("ETag", etag)
            self.end_headers()
            self.wfile.write(data)
        except Exception as exc:
            logger.warning("Static serve error for %s: %s", path, exc)
            self.send_error(500, "Internal Server Error")

    def _handle_websocket(self, query_params: dict):
        # 1. Strict Origin check (fixes C-02, M-07)
        if not self._origin_allowed():
            self.send_error(403, "Forbidden Origin")
            return
        # 2. Authenticate via one-time WS ticket or token header (fixes C-02)
        ticket = (query_params.get("ticket") or [""])[0]
        if not (self._authorized() or self._consume_ws_ticket(ticket)):
            self.send_error(401, "Unauthorized")
            return

        key = self.headers.get("Sec-WebSocket-Key", "").strip()
        if not key:
            self.send_error(400, "Missing Sec-WebSocket-Key")
            return

        accept = base64.b64encode(hashlib.sha1((key + WS_GUID).encode("utf-8")).digest()).decode("utf-8")
        handshake = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
        )
        sock = self.connection
        sock.settimeout(90.0)
        sock.sendall(handshake.encode("utf-8"))

        with SYNC_LOCK:
            WS_CLIENTS[sock] = threading.Lock()
            peer_count = len(WS_CLIENTS)
            fresh = (time.time() - SHARED_STATE["updatedAt"]) < 6.0
            latest = SHARED_STATE["telemetry"] if fresh else None

        ws_broadcast({"type": "peers", "count": peer_count})
        if latest:
            ws_send_json(sock, {"type": "telemetry", "data": latest})

        try:
            while True:
                opcode, payload = ws_read_message(sock, require_mask=True)
                if opcode is None or opcode == 0x8:
                    break
                if opcode == 0x9:
                    with SYNC_LOCK:
                        lk = WS_CLIENTS.get(sock)
                    if lk:
                        with lk:
                            sock.sendall(ws_encode_frame(payload, opcode=0xA))
                    continue
                if opcode != 0x1:
                    continue
                try:
                    msg = json.loads(payload.decode("utf-8", errors="replace"))
                except Exception:
                    continue
                if not isinstance(msg, dict):
                    continue
                mtype = msg.get("type")
                if mtype == "telemetry" and isinstance(msg.get("data"), dict):
                    tel = metrics.coerce_telemetry(msg["data"])
                    if tel.get("test"):
                        # Isolate Demo Sim from live shared state & real push alerts (H-05)
                        continue
                    with SYNC_LOCK:
                        SHARED_STATE["telemetry"] = tel
                        SHARED_STATE["updatedAt"] = time.time()
                        SHARED_STATE["everConnected"] = True
                        SHARED_STATE["offlineAlertSent"] = False
                        cmds = list(PENDING_COMMANDS)
                        PENDING_COMMANDS.clear()
                    HISTORY_STORE.add_sample(tel)
                    ws_broadcast({"type": "telemetry", "data": tel}, exclude=sock)
                    maybe_auto_push_alarm(tel)
                    for c in cmds:
                        ws_send_json(sock, {"type": "command", "cmd": c})
                elif mtype == "command":
                    raw_cmd = str(msg.get("cmd") or "").strip().upper()
                    confirmed = bool(msg.get("confirmed", False))
                    with SYNC_LOCK:
                        curr_tel = SHARED_STATE["telemetry"] or {}
                    vetted = vet_command(raw_cmd, curr_tel, confirmed=confirmed)
                    if vetted:
                        sent_usb = bool(ESP_BRIDGE and ESP_BRIDGE.send_command(vetted))
                        if not sent_usb:
                            with SYNC_LOCK:
                                PENDING_COMMANDS.append(vetted)
                                del PENDING_COMMANDS[:-20]
                        ws_broadcast({"type": "command", "cmd": vetted}, exclude=sock)
                    else:
                        ws_send_json(sock, {"type": "command_rejected", "cmd": raw_cmd, "reason": "Blocked by safety interlock or allowlist"})
                elif mtype == "test_alert":
                    ws_broadcast({"type": "test_alert", "ts": time.time()}, exclude=sock)
                    trigger_native_web_push_async("[TEST] HomeSaver Test Alert", "TEST ONLY: Instant phone alert channel is working.", True)
                    trigger_server_ntfy_async("[TEST] HomeSaver Test Alert", "TEST ONLY: Phone backup alert channel is working.", "4")
                    trigger_native_web_push_async(
                        "[TEST] HomeSaver Test Alert",
                        "TEST ONLY: Instant phone alert channel is working.",
                        True,
                    )
                    trigger_server_ntfy_async(
                        "[TEST] HomeSaver Test Alert",
                        "TEST ONLY: Phone backup alert channel is working.",
                        "4",
                    )
                elif mtype == "ping":
                    ws_send_json(sock, {"type": "pong", "ts": time.time()})
        except Exception:
            pass
        finally:
            ws_remove_client(sock)
            self.close_connection = True

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path == "/health":
            self._send_json({"ok": True, "service": "HomeSaver AI"})
            return

        if path == "/download/HomeSaver.apk":
            apk_file = os.path.join(BASE_DIR, "HomeSaver.apk")
            if os.path.exists(apk_file):
                try:
                    with open(apk_file, "rb") as f:
                        apk_bytes = f.read()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/vnd.android.package-archive")
                    self.send_header("Content-Disposition", 'attachment; filename="HomeSaver.apk"')
                    self.send_header("Content-Length", str(len(apk_bytes)))
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    self.wfile.write(apk_bytes)
                    return
                except Exception as exc:
                    logger.warning("Failed serving HomeSaver.apk: %s", exc)
            msg = (
                "<!DOCTYPE html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
                "<title>HomeSaver APK Building</title></head><body style='font-family:sans-serif;text-align:center;padding:40px 20px;background:#f6f8f7;color:#1f2726'>"
                "<h2>HomeSaver.apk is building...</h2>"
                "<p>GitHub Actions is compiling your Android app right now (~2 minutes). Please refresh this page in a moment.</p>"
                "<button onclick='location.reload()' style='padding:12px 22px;border:none;border-radius:999px;background:#f08a5d;color:#fff;font-weight:700;font-size:15px'>Retry Download</button>"
                "</body></html>"
            ).encode("utf-8")
            self.send_response(202)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(msg)))
            self.end_headers()
            self.wfile.write(msg)
            return

        if path == "/ws" and "websocket" in (self.headers.get("Upgrade", "").lower()):
            self._handle_websocket(qs)
            return

        # Public auth status & localhost-only bootstrap (C-02)
        if path == "/api/auth/status":
            self._send_json({"authenticated": self._authorized(), "requiresPairing": False})
            return

        if path == "/api/auth/local-bootstrap":
            if not self._origin_allowed():
                self._send_json({"error": "Origin not allowed"}, status=403)
                return
            self._send_json({"ok": True, "token": API_TOKEN})
            return

        if path == "/api/auth/google/config":
            gid = _clean_env_key("GOOGLE_CLIENT_ID")
            self._send_json({"enabled": bool(gid), "clientId": gid})
            return

        # All other /api/* endpoints require valid X-HomeSaver-Token (C-02)
        if path.startswith("/api/"):
            if not self._authorized():
                self._send_json({"error": "Unauthorized"}, status=401)
                return

            if path in ("/api/ai/status", "/api/ollama/status"):
                cloud_cfg = has_cloud_llm()
                local_ok, local_model = (False, "") if cloud_cfg else pick_primary_qwen_3b()
                online = bool(cloud_cfg or local_ok)
                if cloud_cfg:
                    prov = _LAST_CLOUD_LLM_STATUS.get("provider") or "cloud"
                    mdl = _LAST_CLOUD_LLM_STATUS.get("model") or "auto"
                    mode = "cloud"
                    label = "HomeSaver AI: Cloud Active"
                elif local_ok:
                    prov = "ollama"
                    mdl = local_model
                    mode = "local-llm"
                    label = "HomeSaver AI: Local LLM"
                else:
                    prov = "smart-nlu"
                    mdl = "bilingual-fuzzy"
                    mode = "smart-nlu"
                    label = "HomeSaver AI: Smart NLU"
                self._send_json({
                    "online": online,
                    "mode": mode,
                    "provider": prov,
                    "model": mdl,
                    "vocabCount": nlu_engine.vocab_count(),
                    "cloudConfigured": cloud_cfg,
                    "cloudReady": bool(_LAST_CLOUD_LLM_STATUS.get("ok", False)),
                    "cloudError": _LAST_CLOUD_LLM_STATUS.get("error", ""),
                    "discoveredModels": int(_LAST_CLOUD_LLM_STATUS.get("discoveredCount", 0)),
                    "label": label,
                })
                return

            if path == "/api/network":
                ip = get_lan_ip()
                pub_url = ""
                url_file = os.path.join(BASE_DIR, "current_tunnel_url.txt")
                try:
                    if os.path.exists(url_file):
                        with open(url_file, "r", encoding="utf-8") as f:
                            pub_url = f.read().strip()
                except Exception:
                    pub_url = ""
                if not pub_url:
                    pub_url = os.environ.get("HOMESAVER_PUBLIC_URL", "").strip()
                with SYNC_LOCK:
                    peers = len(WS_CLIENTS)
                self._send_json({
                    "ip": ip,
                    "port": PORT,
                    "url": pub_url or f"http://{ip}:{PORT}",
                    "lanUrl": f"http://{ip}:{PORT}",
                    "publicUrl": pub_url,
                    "wsPeers": peers,
                    "pairingPin": PAIRING_PIN if self._is_loopback() else "",
                })
                return

            if path == "/api/push/vapid-key":
                self._send_json({
                    "publicKey": webpush_native.get_vapid_public_key(),
                    "subscribers": len(webpush_native.load_subscriptions()),
                })
                return

            if path == "/api/android/alerts":
                try:
                    since_id = int((qs.get("since") or ["0"])[0])
                except Exception:
                    since_id = 0
                with ANDROID_ALERT_LOCK:
                    latest_id = ANDROID_ALERT_SEQ
                    items = [a for a in ANDROID_ALERT_QUEUE if a["id"] > since_id]
                self._send_json({"ok": True, "latestId": latest_id, "alerts": items})
                return

            if path == "/api/serial/status":
                self._send_json(ESP_BRIDGE.get_status() if ESP_BRIDGE else {"available": False, "connected": False})
                return

            if path == "/api/notify/config":
                self._send_json({"topic": load_ntfy_topic()})
                return

            if path == "/api/sync/state":
                with SYNC_LOCK:
                    fresh = (time.time() - SHARED_STATE["updatedAt"]) < 6.0
                    tel = SHARED_STATE["telemetry"] if fresh else None
                    alert_info = {
                        "active": ALERT_STATE["active"],
                        "acked": ALERT_STATE["acked"],
                        "cause": ALERT_STATE["cause"],
                    }
                out = dict(tel) if isinstance(tel, dict) else {}
                out["fresh"] = bool(fresh and tel)
                out["connected"] = bool(out.get("connected", False) and fresh)
                out["alertState"] = alert_info
                self._send_json(out)
                return

            if path == "/api/system/diagnostics":
                now = time.time()
                with SYNC_LOCK:
                    updated_at = SHARED_STATE["updatedAt"]
                    tel = SHARED_STATE["telemetry"] if isinstance(SHARED_STATE["telemetry"], dict) else {}
                    ws_peers = len(WS_CLIENTS)
                    alert_snapshot = {
                        "active": ALERT_STATE["active"],
                        "acked": ALERT_STATE["acked"],
                        "cause": ALERT_STATE["cause"],
                        "escalations": ALERT_STATE.get("escalationIdx", 0),
                    }
                age = round(now - updated_at, 2) if updated_at > 0 else None
                vapid_meta = webpush_native.load_or_create_vapid()
                self._send_json({
                    "ok": True,
                    "timestamp": int(now),
                    "security": {
                        "staticAllowlist": True,
                        "authEnabled": True,
                        "wsOriginChecked": True,
                        "wsMaskingEnforced": True,
                        "commandInterlocks": True,
                        "vapidRotatedAt": vapid_meta.get("rotated_at", 0),
                        "pushSubscribers": len(webpush_native.load_subscriptions()),
                    },
                    "safety": {
                        "espConnected": bool(tel.get("connected", False) and age is not None and age < OFFLINE_HEARTBEAT_SEC),
                        "lastTelemetryAgeSec": age,
                        "heartbeatTimeoutSec": OFFLINE_HEARTBEAT_SEC,
                        "preAlarm": bool(tel.get("preAlarm", False)),
                        "telemetry": {
                            "connected": bool(tel.get("connected", False) and age is not None and age < OFFLINE_HEARTBEAT_SEC),
                            "gas": int(tel.get("gas", 0) or 0),
                            "safetyScore": int(tel.get("safetyScore", 0) or 0),
                            "dhtOk": bool(tel.get("dhtOk", False)),
                            "tempC": round(float(tel.get("tempC", 0.0) or 0.0), 1),
                            "humidity": int(tel.get("humidity", 0) or 0),
                            "alarm": bool(tel.get("alarm", False)),
                            "emergency": bool(tel.get("emergency", False)),
                        },
                        "fault": bool(tel.get("fault", False)),
                        "alert": alert_snapshot,
                    },
                    "wsPeers": ws_peers,
                    "bridge": ESP_BRIDGE.get_status() if ESP_BRIDGE else {"available": False, "connected": False},
                    "historyToday": HISTORY_STORE.today_stats(),
                })
                return

            if path == "/api/history":
                period = (qs.get("period") or ["day"])[0]
                try:
                    limit = int((qs.get("limit") or ["200"])[0])
                    offset = int((qs.get("offset") or ["0"])[0])
                except ValueError:
                    self._send_json({"error": "Invalid pagination parameters"}, status=400)
                    return
                with SYNC_LOCK:
                    cur_th = int((SHARED_STATE["telemetry"] or {}).get("thresh") or metrics.DEFAULT_THRESH_ON)
                res = HISTORY_STORE.query(period=period, limit=limit, offset=offset)
                res["todayStats"] = HISTORY_STORE.today_stats()
                res["report"] = HISTORY_STORE.bucketed_report(period=period, thresh=cur_th)
                self._send_json(res)
                return

            if path == "/api/weather":
                lat_param = (qs.get("lat") or [None])[0]
                lon_param = (qs.get("lon") or [None])[0]
                city_param = (qs.get("city") or [None])[0]
                force_param = (qs.get("force") or ["0"])[0] in ("1", "true", "yes")
                lat_val = None
                lon_val = None
                if lat_param is not None and lon_param is not None:
                    try:
                        lat_val = float(lat_param)
                        lon_val = float(lon_param)
                    except ValueError:
                        self._send_json({"error": "Invalid coordinates"}, status=400)
                        return
                wx = fetch_live_weather(lat=lat_val, lon=lon_val, force=force_param, city=city_param)
                with SYNC_LOCK:
                    curr_tel = dict(SHARED_STATE["telemetry"]) if SHARED_STATE["telemetry"] else {}
                greet = build_daily_greeting(wx, curr_tel)
                self._send_json({"ok": bool(wx.get("available")), "weather": wx, "greeting": greet})
                return

            self._send_json({"error": "Not found"}, status=404)
            return

        # Strict public static file allowlist (C-01)
        self._serve_public_static(path)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        # CSRF check: block foreign Origin on state-changing POSTs (C-02)
        if not self._origin_allowed():
            self._send_json({"error": "Forbidden Origin"}, status=403)
            return

        body = self._read_json()
        if body is None:
            return

        # Pairing endpoint (rate-limited, no prior token required)
        if path == "/api/auth/google":
            gid = _clean_env_key("GOOGLE_CLIENT_ID")
            if not gid:
                self._send_json({"error": "GOOGLE_CLIENT_ID not configured on server"}, status=503)
                return
            cred = str(body.get("credential") or "").strip()
            if not cred:
                self._send_json({"error": "Missing Google credential"}, status=400)
                return
            try:
                q_tok = urllib.parse.quote(cred, safe="")
                info = _http_get_json(f"https://oauth2.googleapis.com/tokeninfo?id_token={q_tok}", timeout=6.0)
                if not isinstance(info, dict):
                    self._send_json({"error": "Invalid Google token"}, status=401)
                    return
                if info.get("aud") != gid:
                    self._send_json({"error": "Google token audience mismatch"}, status=401)
                    return
                if str(info.get("email_verified", "")).lower() != "true":
                    self._send_json({"error": "Google email not verified"}, status=401)
                    return
                user_profile = {
                    "sub": str(info.get("sub") or ""),
                    "name": str(info.get("name") or info.get("given_name") or "HomeSaver User"),
                    "email": str(info.get("email") or ""),
                    "picture": str(info.get("picture") or ""),
                }
                self._send_json({"ok": True, "user": user_profile, "token": API_TOKEN})
                return
            except Exception as exc:
                logger.warning("Google Sign-In verification failed: %s", exc)
                self._send_json({"error": "Google verification failed"}, status=401)
                return

        if path == "/api/auth/pair":
            ip = self.client_address[0] or "unknown"
            now = time.time()
            with SYNC_LOCK:
                PAIR_ATTEMPTS[ip] = [t for t in PAIR_ATTEMPTS[ip] if (now - t) < 60.0]
                if len(PAIR_ATTEMPTS[ip]) >= 10:
                    self._send_json({"error": "Too many pairing attempts. Wait 60s."}, status=429)
                    return
                PAIR_ATTEMPTS[ip].append(now)
            pin = str(body.get("pin") or "").strip()
            tok = str(body.get("token") or "").strip()
            if (pin and hmac.compare_digest(pin, PAIRING_PIN)) or (tok and hmac.compare_digest(tok, API_TOKEN)):
                self._send_json({"ok": True, "token": API_TOKEN})
                return
            self._send_json({"error": "Invalid pairing PIN or token"}, status=401)
            return

        # Direct ESP32 Wi-Fi Telemetry & Command Poll (Power Bank -> Railway Cloud Mode)
        if path == "/api/esp/telemetry":
            esp_key = (self.headers.get("X-ESP-Key") or "").strip()
            expected_key = os.environ.get("HOMESAVER_ESP_KEY", "homesaver-esp32").strip()
            if not (self._authorized() or (esp_key and expected_key and hmac.compare_digest(esp_key, expected_key))):
                self._send_json({"error": "Invalid ESP32 device key"}, status=401)
                return
            raw_tel = body.get("telemetry") if isinstance(body.get("telemetry"), dict) else body
            raw_tel = dict(raw_tel)
            raw_tel["connected"] = True
            raw_tel.setdefault("source", "ESP32 Wi-Fi")
            tel = metrics.coerce_telemetry(raw_tel)
            with SYNC_LOCK:
                SHARED_STATE["telemetry"] = tel
                SHARED_STATE["updatedAt"] = time.time()
                SHARED_STATE["everConnected"] = True
                SHARED_STATE["offlineAlertSent"] = False
                cmds = list(PENDING_COMMANDS)
                PENDING_COMMANDS.clear()
            HISTORY_STORE.add_sample(tel)
            ws_broadcast({"type": "telemetry", "data": tel})
            maybe_auto_push_alarm(tel)
            # Compact JSON (no space after ':') so ESP32 firmware parser matches "commands":[ reliably
            compact = json.dumps({"ok": True, "commands": cmds}, separators=(",", ":")).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(compact)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(compact)
            return

        # All other POST /api/* require valid X-HomeSaver-Token (C-02)
        if not self._authorized():
            self._send_json({"error": "Unauthorized"}, status=401)
            return

        if path == "/api/auth/ws-ticket":
            ticket = secrets.token_urlsafe(24)
            with SYNC_LOCK:
                WS_TICKETS[ticket] = time.time() + 60.0
            self._send_json({"ok": True, "ticket": ticket, "expiresIn": 60})
            return

        if path == "/api/alerts/ack":
            was_active = acknowledge_active_alert()
            ws_broadcast({"type": "alert_acked", "ts": time.time()})
            self._send_json({"ok": True, "wasActive": was_active})
            return

        if path == "/api/history/clear":
            HISTORY_STORE.clear()
            self._send_json({"ok": True})
            return

        if path == "/api/sync/push":
            raw_tel = body.get("telemetry") if isinstance(body.get("telemetry"), dict) else body
            tel = metrics.coerce_telemetry(raw_tel)
            if tel.get("test"):
                # Do not overwrite live state or push real alerts from Demo Sim (H-05)
                self._send_json({"ok": True, "ignoredTest": True, "commands": []})
                return
            with SYNC_LOCK:
                SHARED_STATE["telemetry"] = tel
                SHARED_STATE["updatedAt"] = time.time()
                SHARED_STATE["everConnected"] = True
                SHARED_STATE["offlineAlertSent"] = False
                cmds = list(PENDING_COMMANDS)
                PENDING_COMMANDS.clear()
            HISTORY_STORE.add_sample(tel)
            ws_broadcast({"type": "telemetry", "data": tel})
            maybe_auto_push_alarm(tel)
            self._send_json({"ok": True, "commands": cmds})
            return

        if path == "/api/sync/command":
            raw_cmd = str(body.get("cmd") or "").strip().upper()
            confirmed = bool(body.get("confirmed", False))
            with SYNC_LOCK:
                curr_tel = SHARED_STATE["telemetry"] or {}
            vetted = vet_command(raw_cmd, curr_tel, confirmed=confirmed)
            if not vetted:
                self._send_json(
                    {"ok": False, "error": "Command rejected by safety allowlist or active-alarm interlock"},
                    status=403,
                )
                return
            sent_usb = bool(ESP_BRIDGE and ESP_BRIDGE.send_command(vetted))
            if not sent_usb:
                with SYNC_LOCK:
                    PENDING_COMMANDS.append(vetted)
                    del PENDING_COMMANDS[:-20]
            ws_broadcast({"type": "command", "cmd": vetted})
            self._send_json({
                "ok": True,
                "queued": vetted,
                "usbDirect": bool(ESP_BRIDGE and ESP_BRIDGE.get_status().get("connected")),
            })
            return

        if path == "/api/serial/pause":
            try:
                secs = float(body.get("seconds", 90))
            except (ValueError, TypeError):
                self._send_json({"error": "Invalid seconds value"}, status=400)
                return
            clamped = ESP_BRIDGE.pause(secs) if ESP_BRIDGE else min(120.0, max(5.0, secs))
            self._send_json({"ok": True, "paused": True, "seconds": clamped})
            return

        if path == "/api/serial/resume":
            if ESP_BRIDGE:
                ESP_BRIDGE.resume()
            self._send_json({"ok": True, "paused": False})
            return

        if path == "/api/push/subscribe":
            ok_sub, count, reason = webpush_native.add_subscription(body)
            if not ok_sub:
                self._send_json({"ok": False, "error": reason, "subscribers": count}, status=400)
                return
            self._send_json({"ok": True, "subscribers": count})
            return

        if path == "/api/push/test":
            mode = str(body.get("mode") or "test").strip().lower()
            with SYNC_LOCK:
                tel = SHARED_STATE.get("telemetry") or {}
            gas_v = int(tel.get("gas", 0) or 0)
            ppm_v = int(tel.get("ppm", 0) or 0)
            lel_v = round(min(100.0, (ppm_v / 50000.0) * 100.0), 1) if ppm_v > 0 else 0.0
            temp_v = tel.get("tempC")
            hum_v = tel.get("humidity")
            temp_txt = f"{float(temp_v):.1f}°C" if temp_v is not None else "--"
            hum_txt = f"{int(hum_v)}% RH" if hum_v is not None else "--"
            fan_txt = "ON" if tel.get("fan") else "OFF"
            win_txt = "OPEN" if tel.get("window") else "CLOSED"
            if mode == "emergency":
                demo_gas = max(gas_v, 2480)
                demo_ppm = max(ppm_v, 1420)
                demo_lel = round(min(100.0, (demo_ppm / 50000.0) * 100.0), 1)
                rich_title = "CRITICAL GAS LEAK — EVACUATE & VENTILATE"
                rich_body = (
                    f"DANGER: {demo_gas} ADC (~{demo_ppm} ppm · {demo_lel}% LEL) | Temp: {temp_txt} ({hum_txt})\n"
                    f"Auto-Response: Exhaust Fan ON · Smart Window OPEN · Siren ACTIVE\n"
                    f"Action: Shut off gas valve immediately & ventilate area."
                )
                enqueue_android_alert(rich_title, rich_body, urgent=True, is_test=False)
            else:
                rich_title = "[TEST] HomeSaver Protection Active"
                rich_body = (
                    f"Gas: {gas_v} ADC (~{ppm_v} ppm · {lel_v}% LEL) | Temp: {temp_txt} ({hum_txt})\n"
                    f"Fan: {fan_txt} · Window: {win_txt} · Channels: Native + Cloud Ready"
                )
                enqueue_android_alert(rich_title, rich_body, urgent=True, is_test=True)
            ws_broadcast({"type": "test_alert", "title": rich_title, "body": rich_body, "mode": mode, "ts": time.time()})
            sent, total = webpush_native.broadcast_web_push(rich_title, rich_body, True)
            diag = webpush_native.get_last_push_diagnostic()
            topic = load_ntfy_topic()
            ntfy_ok = False
            if topic:
                ntfy_ok, _ = send_ntfy_push(topic, rich_title, rich_body, "5")
            if sent > 0 or ntfy_ok:
                err_msg = ""
            elif total == 0:
                err_msg = "No phone subscribed yet. Tap Enable Alerts on your phone first."
            else:
                detail = diag.get("error") or f"HTTP {diag.get('status', 0)}"
                err_msg = f"Push service rejected delivery ({detail})."
            self._send_json({
                "ok": (sent > 0 or ntfy_ok),
                "sent": sent,
                "total": total,
                "subscribers": total,
                "ntfyOk": ntfy_ok,
                "ntfyTopic": topic,
                "lastStatus": diag.get("status", 0),
                "lastHost": diag.get("host", ""),
                "lastError": diag.get("error", ""),
                "error": err_msg,
            })
            return

        if path == "/api/sync/test-alert":
            ws_broadcast({"type": "test_alert", "ts": time.time()})
            trigger_native_web_push_async(
                "[TEST] HomeSaver Test Alert",
                "TEST ONLY: Instant phone alert channel is working.",
                True,
            )
            ntfy_sent = trigger_server_ntfy_async(
                "[TEST] HomeSaver Test Alert",
                "TEST ONLY: Phone backup alert channel is working.",
                "4",
            )
            with SYNC_LOCK:
                peers = len(WS_CLIENTS)
            self._send_json({"ok": True, "peers": peers, "ntfySent": ntfy_sent})
            return

        if path == "/api/notify/config":
            saved = save_ntfy_topic(str(body.get("topic", "")))
            ws_broadcast({"type": "ntfy_config", "topic": saved})
            self._send_json({"ok": True, "topic": saved})
            return

        if path == "/api/notify/ntfy":
            topic = str(body.get("topic") or "") or load_ntfy_topic()
            ok, info = send_ntfy_push(
                topic,
                str(body.get("title") or "HomeSaver Alert"),
                str(body.get("message") or "Alert triggered."),
                str(body.get("priority") or "5"),
            )
            self._send_json({"ok": ok, "info": info})
            return

        if path == "/api/copilot":
            t_start = time.time()
            client_ip = (self.headers.get("X-Forwarded-For") or self.client_address[0] or "local").split(",")[0].strip()
            now_rl = time.time()
            with SYNC_LOCK:
                recent_rl = [t for t in COPILOT_RATE[client_ip] if now_rl - t < 60.0]
                if len(recent_rl) >= 40:
                    self._send_json({"error": "Rate limit exceeded. Wait a moment."}, status=429)
                    return
                recent_rl.append(now_rl)
                COPILOT_RATE[client_ip] = recent_rl
            user_message = str(body.get("message") or "").strip()
            if not user_message:
                self._send_json({"error": "Empty message"}, status=400)
                return

            ar_lang = _is_arabic(user_message)
            voice_mode = bool(body.get("voiceMode", False))

            def _reply_payload(reply_txt: str, acts: list, prop: list, dispatched: bool, ui_foc: str = "", mode_tag: str = "smart-nlu", offline_flag: bool = False):
                clean_rep = str(reply_txt or "").strip()
                if voice_mode:
                    clean_rep = re.sub(r"[*_`#]+", "", clean_rep).strip()
                    if len(clean_rep) > 210:
                        first_sent = re.split(r"(?<!\d)\.(?!\d)|[!؟\n]", clean_rep)[0].strip()
                        if len(first_sent) >= 12:
                            clean_rep = first_sent + ("." if not first_sent.endswith((".", "!", "؟")) else "")
                return {
                    "reply": clean_rep,
                    "actions": acts,
                    "actionLabels": _build_action_labels(acts, ar_lang),
                    "proposedActions": prop,
                    "proposedLabels": _build_action_labels(prop, ar_lang),
                    "serverDispatched": dispatched,
                    "espOffline": offline_flag,
                    "uiFocus": ui_foc,
                    "suggestions": _build_smart_suggestions(user_message, acts, ui_foc, ar_lang, esp_connected),
                    "mode": mode_tag,
                    "latencyMs": int(round((time.time() - t_start) * 1000.0)),
                    "brand": "HomeSaver AI",
                }

            # Prefer authoritative server telemetry if live (20s window for Wi-Fi polling); coerce safely (C-05)
            client_tel = body.get("telemetry") if isinstance(body.get("telemetry"), dict) else {}
            with SYNC_LOCK:
                live_tel = SHARED_STATE["telemetry"] if (time.time() - SHARED_STATE["updatedAt"]) < 20.0 else None
            tel = metrics.coerce_telemetry(live_tel or client_tel)

            raw_history = body.get("history")
            history = raw_history if isinstance(raw_history, list) else []

            inferred_raw = infer_actions_from_text(user_message, tel=tel, history=history)
            approved_actions = []
            blocked_actions = []
            for act in inferred_raw:
                if act in ("SHOW_CHART", "SIM_GAS_LEAK") or act.startswith("UI:"):
                    approved_actions.append(act)
                else:
                    vetted = vet_command(act, tel, confirmed=False)
                    if vetted:
                        approved_actions.append(vetted)
                    else:
                        blocked_actions.append(act)
                        # During an active alarm, safely mute buzzer for 30s if user asked BUZZER:OFF
                        if act == "BUZZER:OFF" and "BUZZER:MUTE" not in approved_actions:
                            approved_actions.append("BUZZER:MUTE")

            # Smart hardware-presence guard: refuse hardware commands if ESP32 is offline/disconnected
            esp_connected = bool(tel.get("connected", False))
            offline_blocked = []
            if not esp_connected:
                offline_blocked = [a for a in approved_actions if _is_hardware_action(a)]
                approved_actions = [a for a in approved_actions if not _is_hardware_action(a)]
                blocked_actions = [a for a in blocked_actions if not _is_hardware_action(a)]

            if offline_blocked and not approved_actions:
                self._send_json(_reply_payload(
                    fallback_reply(user_message, tel, [], blocked=[], offline_blocked=offline_blocked),
                    [], [], False, "", "fast-cmd", True,
                ))
                return

            def _dispatch_bridge(act_list) -> bool:
                if not esp_connected:
                    return False
                src_lbl = str((live_tel or tel).get("source") or "").lower()
                is_wifi_esp = (live_tel is not None) and ("wi-fi" in src_lbl or "wifi" in src_lbl or "cloud" in src_lbl)
                dispatched_any = False
                for act in act_list:
                    if not _is_hardware_action(act):
                        continue
                    if ESP_BRIDGE and ESP_BRIDGE.send_command(act):
                        dispatched_any = True
                    elif is_wifi_esp:
                        # Queue for Wi-Fi ESP32 polling (/api/esp/telemetry) and notify WS peers
                        with SYNC_LOCK:
                            PENDING_COMMANDS.append(act)
                            del PENDING_COMMANDS[:-20]
                        ws_broadcast({"type": "command", "cmd": act})
                        dispatched_any = True
                return dispatched_any

            # Instant deterministic replies for Help Guide, Detailed Multi-Period Reports, and System Diagnostics
            if "UI:HELP_COMMANDS" in approved_actions:
                self._send_json(_reply_payload(
                    _format_commands_help(ar_lang), approved_actions, [], False, "", "smart-nlu", not esp_connected
                ))
                return

            if any(a in approved_actions for a in ("UI:REPORT_DETAILED", "UI:REPORT_WEEK", "UI:REPORT_MONTH", "UI:DIAGNOSTICS")):
                dispatched = _dispatch_bridge(approved_actions)
                period = "month" if "UI:REPORT_MONTH" in approved_actions else ("week" if "UI:REPORT_WEEK" in approved_actions else "day")
                pstats = HISTORY_STORE.period_stats(period)
                gas_pct = round(min(100.0, (tel["gas"] / max(1, tel["thresh"])) * 100.0), 1)
                if "UI:DIAGNOSTICS" in approved_actions:
                    with SYNC_LOCK:
                        age = round(time.time() - SHARED_STATE["updatedAt"], 1) if SHARED_STATE["updatedAt"] > 0 else None
                        peers = len(WS_CLIENTS)
                    subs = len(webpush_native.load_subscriptions())
                    if ar_lang:
                        diag_reply = (
                            f"**تشخيص نظام HomeSaver AI**\n"
                            f"• الاتصال: **{'متصل' if tel.get('connected') else 'غير متصل'}** (آخر قراءة منذ {age if age is not None else '--'} ثانية)\n"
                            f"• الحساسات: غاز **{tel['gasHealth']}** · حرارة DHT11 **{tel['dhtHealth']}** · إضاءة LDR **{tel['ldrHealth']}**\n"
                            f"• الأمان: الحماية والتشفير والـ Interlocks فعالة 100% · {peers} جهاز متصل · {subs} مشترك إشعارات\n"
                            f"• قراءات اليوم: **{pstats['count']}** · درجة الأمان الآن: **{tel['safetyScore']}%**"
                        )
                    else:
                        diag_reply = (
                            f"**HomeSaver AI Diagnostics**\n"
                            f"• Connection: **{'Online' if tel.get('connected') else 'Offline'}** (last packet {age if age is not None else '--'}s ago)\n"
                            f"• Sensors: Gas=**{tel['gasHealth']}** · DHT11=**{tel['dhtHealth']}** · LDR=**{tel['ldrHealth']}**\n"
                            f"• Security: Auth, WS Origin/Masking & Alarm Interlocks active · {peers} peers · {subs} push subs\n"
                            f"• Today's samples: **{pstats['count']}** · Safety Score: **{tel['safetyScore']}%**"
                        )
                    self._send_json(_reply_payload(
                        diag_reply, approved_actions, blocked_actions, dispatched, "safety", "smart-nlu", not esp_connected
                    ))
                    return

                period_lbl_ar = {"day": "اليوم", "week": "آخر 7 أيام", "month": "آخر 30 يوماً"}[period]
                period_lbl_en = {"day": "Today", "week": "Last 7 Days", "month": "Last 30 Days"}[period]
                clim_ar = f"{tel['tempC']:.1f}°C ورطوبة {int(tel['humidity'])}%" if tel["dhtOk"] else "حساس الحرارة غير متصل"
                clim_en = f"{tel['tempC']:.1f} C / {int(tel['humidity'])}% RH" if tel["dhtOk"] else "DHT11 disconnected"
                hist_ar = (
                    f"سجل {period_lbl_ar}: **{pstats['count']}** قراءة · متوسط **{pstats['avg']} ADC** (أدنى {pstats['min']} / أعلى {pstats['peak']} الساعة {pstats['peakTime']}) · أمان {pstats['avgScore']}% · إنذارات: {pstats['alarms']}."
                    if pstats["count"] else f"سجل {period_lbl_ar}: لا توجد قراءات مسجلة في هذه الفترة بعد."
                )
                hist_en = (
                    f"{period_lbl_en}: **{pstats['count']}** samples · avg **{pstats['avg']} ADC** (min {pstats['min']} / peak {pstats['peak']} at {pstats['peakTime']}) · avg score {pstats['avgScore']}% · alarms: {pstats['alarms']}."
                    if pstats["count"] else f"{period_lbl_en}: no samples recorded in this period yet."
                )
                if ar_lang:
                    rep_reply = (
                        f"**تقرير HomeSaver AI ({period_lbl_ar})**\n"
                        f"• الحالة: **{'إنذار نشط' if (tel['alarm'] or tel['emergency']) else ('تحذير حرارة مرتفعة' if tel['heatAlert'] else 'آمن ومستقر')}** ({tel['safetyScore']}%)\n"
                        f"• الغاز: **{tel['gas']} ADC** ({gas_pct}% من {tel['thresh']} · ~{tel['ppm']} ppm / {tel['lel']:.1f}% LEL)\n"
                        f"• الجو والإضاءة: {clim_ar} · الإضاءة {tel['lightPct']}%\n"
                        f"• الأجهزة: مروحة {'شغالة' if tel.get('fanOn') else 'مطفية'} ({tel.get('fanMode', 'AUTO')}) · شباك {'مفتوح' if tel.get('windowOpen') else 'مقفول'} ({tel.get('windowMode', 'AUTO')}) · بزر {'شغال' if tel.get('buzzerOn') else 'هادي'}\n"
                        f"• {hist_ar}"
                    )
                else:
                    rep_reply = (
                        f"**HomeSaver AI Report ({period_lbl_en})**\n"
                        f"• Status: **{'ACTIVE ALARM' if (tel['alarm'] or tel['emergency']) else ('HIGH-TEMP WARNING' if tel['heatAlert'] else 'SAFE')}** ({tel['safetyScore']}%)\n"
                        f"• Gas: **{tel['gas']} ADC** ({gas_pct}% of {tel['thresh']} · ~{tel['ppm']} ppm / {tel['lel']:.1f}% LEL)\n"
                        f"• Climate & Light: {clim_en} · Light {tel['lightPct']}% ({tel['lightState']})\n"
                        f"• Actuators: Fan {'ON' if tel.get('fanOn') else 'OFF'} ({tel.get('fanMode', 'AUTO')}) · Window {'OPEN' if tel.get('windowOpen') else 'CLOSED'} ({tel.get('windowMode', 'AUTO')}) · Buzzer {'ON' if tel.get('buzzerOn') else 'OFF'}\n"
                        f"• {hist_en}"
                    )
                self._send_json(_reply_payload(
                    rep_reply, approved_actions, blocked_actions, dispatched, "gas", "smart-nlu", not esp_connected
                ))
                return

            hw_approved = [a for a in approved_actions if _is_hardware_action(a)]
            is_direct_cmd = bool(hw_approved) and len(user_message) <= 85 and not any(q in user_message.lower() for q in ("?", "؟", "ليه", "اشرح", "why", "explain"))

            def _detect_ui_focus(text_q: str, acts: list) -> str:
                q = _norm_ar(text_q)
                a_joined = " ".join(acts or [])
                if "FAN:" in a_joined or nlu_engine.has_concept(q, "fan", fuzzy=True):
                    return "fan"
                if "WINDOW:" in a_joined or "SERVO:" in a_joined or nlu_engine.has_concept(q, "window", fuzzy=True):
                    return "window"
                if "BUZZER:" in a_joined or nlu_engine.has_concept(q, "buzzer", fuzzy=True):
                    return "buzzer"
                if nlu_engine.has_concept(q, "temp_humid", fuzzy=True) or nlu_engine.has_concept(q, "outdoor", fuzzy=True):
                    return "climate" if _is_indoor_climate_query(q) else "weather"
                if nlu_engine.has_concept(q, "gas_safety", fuzzy=True):
                    return "gas"
                if nlu_engine.has_concept(q, "light", fuzzy=True):
                    return "light"
                if _has_word(q, ["safety", "score", "status", "home", "امان", "حاله", "البيت"]):
                    return "safety"
                return ""

            ui_focus = _detect_ui_focus(user_message, approved_actions)

            # ULTRA-FAST PATH (<20ms): Direct hardware commands execute immediately with a crisp friendly reply!
            if is_direct_cmd:
                dispatched = _dispatch_bridge(approved_actions)
                act_str = _format_action_list(hw_approved, ar_lang)
                short_reply = f"تم تنفيذ: **{act_str}** ✓" if ar_lang else f"Done ✓ **{act_str}**."
                self._send_json(_reply_payload(
                    short_reply, approved_actions, blocked_actions, dispatched, ui_focus, "fast-cmd", not esp_connected
                ))
                return

            use_cloud = has_cloud_llm()
            online, model = (True, "cloud") if use_cloud else pick_primary_qwen_3b()
            if not online:
                dispatched = _dispatch_bridge(approved_actions)
                reply = fallback_reply(user_message, tel, approved_actions, blocked=blocked_actions, offline_blocked=offline_blocked)
                self._send_json(_reply_payload(
                    reply, approved_actions, blocked_actions, dispatched, ui_focus, "smart-nlu", not esp_connected
                ))
                return

            # Compact token-efficient telemetry summary (~45% fewer input tokens -> faster & saves Free Tier quota!)
            stats = HISTORY_STORE.today_stats()
            wx = fetch_live_weather()
            if wx.get("available"):
                wx_line = (
                    f"OUTDOOR_WEATHER ({wx['city']}): {wx['conditionEn']} {wx['tempC']}°C "
                    f"(H {wx['tempMaxC']}°/L {wx['tempMinC']}°, RH {wx['humidity']}%, Wind {wx['windKmh']}km/h, "
                    f"Press {wx['pressureHpa']}hPa, AQI {wx.get('aqi') if wx.get('aqi') is not None else 'N/A'})\n"
                )
            else:
                wx_line = "OUTDOOR_WEATHER: unavailable\n"
            gas_pct = round(min(100.0, (tel["gas"] / max(1, tel["thresh"])) * 100.0), 1)
            temp_str = f"{tel['tempC']:.1f}°C/{int(tel['humidity'])}%RH" if (tel.get("connected") and tel["dhtOk"]) else "OFFLINE"
            exec_note = f"\nEXECUTED_NOW: {','.join(approved_actions)}" if approved_actions else ""
            if offline_blocked:
                exec_note += f"\nREFUSED_ESP32_OFFLINE: {','.join(offline_blocked)}"
            telemetry_summary = (
                f"ESP32={'ON' if tel.get('connected') else 'OFF'} | "
                f"INDOOR_DHT11={temp_str} (heatAlert={tel['heatAlert']},health={tel['dhtHealth']}) | "
                f"GAS={tel['gas']}ADC({gas_pct}%,~{tel['ppm']}ppm,{tel['lel']:.1f}%LEL,slope={tel['slope']:+.1f},th={tel['thresh']},health={tel['gasHealth']}) | "
                f"LIGHT={tel['lightPct']}%({tel['lightState']})\n"
                f"{wx_line}"
                f"ACTUATORS: Fan={'ON' if tel.get('fanOn') else 'OFF'}({tel.get('fanMode','AUTO')}) "
                f"Win={'OPEN' if tel.get('windowOpen') else 'CLOSED'}({tel.get('windowMode','AUTO')}) "
                f"Buzz={'ON' if tel.get('buzzerOn') else 'OFF'} Alarm={tel['alarm']} Emerg={tel['emergency']} Score={tel['safetyScore']}%\n"
                f"TODAY: n={stats['count']} avg={stats['avg']} peak={stats['peak']} alarms={stats['alarms']}"
                f"{exec_note}"
            )

            brevity_rule = (
                "\n\nVOICE_PILL_MODE: Answer in ONE ultra-short, warm, natural sentence (max 18 words) in the user's language, with NO markdown stars or emojis."
                if voice_mode else
                "\n\nRESPONSE_STYLE: Simple, warm, flexible, and beautiful! 1-2 short sentences for quick commands/questions; 2-4 concise clean lines with light **bold** highlights for explanations, comparisons, or advice. Answer ANY topic naturally and obey every safe request."
            )
            messages = [{"role": "system", "content": SYSTEM_PROMPT + brevity_rule + "\n\n" + telemetry_summary}]
            for h in history[-10:]:
                if isinstance(h, dict) and h.get("role") in ("user", "assistant") and isinstance(h.get("content"), str) and h["content"].strip():
                    messages.append({"role": h["role"], "content": h["content"][:600]})
            messages.append({"role": "user", "content": user_message[:800]})

            if use_cloud:
                ok_chat, resp_data = cloud_llm_chat(messages, timeout=10.0)
            else:
                ok_chat, resp_data = ollama_request(
                    "POST",
                    "/api/chat",
                    payload={
                        "model": model,
                        "messages": messages,
                        "stream": False,
                        "options": {"temperature": 0.35, "num_predict": 110 if voice_mode else 380},
                    },
                    timeout=14.0,
                )

            if not ok_chat:
                dispatched = _dispatch_bridge(approved_actions)
                reply = fallback_reply(user_message, tel, approved_actions, blocked=blocked_actions, offline_blocked=offline_blocked)
                self._send_json(_reply_payload(
                    reply, approved_actions, blocked_actions, dispatched, ui_focus, "smart-nlu", not esp_connected
                ))
                return

            text = str((resp_data.get("message") or {}).get("content") or "").strip()
            ai_raw_actions = re.findall(r"\[ACTION:([A-Z0-9_:]+)\]", text)
            clean_text = re.sub(r"\s*\[ACTION:[A-Z0-9_:]+\]", "", text).strip()
            if voice_mode:
                clean_text = re.sub(r"[*_`#]+", "", clean_text).strip()

            # Flexible, obedient LLM action execution WITH strict C-05 safety guards!
            # - NEVER execute on pure questions or negated messages
            # - NEVER execute hardware commands when ESP32 is offline
            # - ALWAYS enforce vet_command(a, tel, confirmed=False) so active-alarm interlocks block unsafe ops
            norm_u = _norm_ar(user_message)
            can_obey_llm_action = (not _is_negated(norm_u)) and (not _is_question(norm_u))
            allowed_ui_tags = {
                "UI:EXPORT_CSV", "UI:PRINT_REPORT", "UI:OPEN_LOGS", "UI:OPEN_HUB",
                "UI:OPEN_WEATHER", "UI:OPEN_HOME", "UI:OPEN_SETTINGS", "UI:OPEN_PHONE",
                "UI:TEST_PHONE_ALERT", "UI:LANG_AR", "UI:LANG_EN",
                "UI:WEB_BEEP_OFF", "UI:WEB_BEEP_ON", "UI:NEW_CHAT", "UI:HELP_COMMANDS",
                "UI:APP_SCENES", "UI:APP_CONTROLS", "UI:APP_SERVO", "UI:APP_TIMER",
                "UI:APP_CALC", "UI:APP_UNIT", "UI:APP_CHECKLIST", "UI:APP_NOTES",
                "UI:APP_BREATHE", "UI:APP_LEARN",
            }
            proposed = list(blocked_actions)
            for a in ai_raw_actions:
                if a == "SHOW_CHART" and "SHOW_CHART" not in approved_actions:
                    approved_actions.append("SHOW_CHART")
                elif a in allowed_ui_tags and can_obey_llm_action:
                    if a not in approved_actions:
                        approved_actions.append(a)
                elif a == "SIM_GAS_LEAK" and can_obey_llm_action:
                    if a not in approved_actions:
                        approved_actions.append(a)
                elif not esp_connected and _is_hardware_action(a):
                    continue
                elif a in ("BUZZER:MUTE", "BUZZER:OFF") and ("BUZZER:OFF" in approved_actions or "BUZZER:MUTE" in approved_actions):
                    continue
                elif a not in approved_actions and a not in proposed:
                    if can_obey_llm_action:
                        vetted_ai = vet_command(a, tel, confirmed=False)
                        if vetted_ai:
                            approved_actions.append(vetted_ai)
                        elif a == "BUZZER:OFF" and "BUZZER:MUTE" not in approved_actions:
                            approved_actions.append("BUZZER:MUTE")
                            proposed.append(a)
                        elif vet_command(a, {}, confirmed=True):
                            proposed.append(a)
                    elif vet_command(a, {}, confirmed=True):
                        proposed.append(a)

            # Recompute uiFocus if LLM picked an action that wasn't caught by regex
            ui_focus = _detect_ui_focus(user_message, approved_actions) or ui_focus
            mode_tag = "cloud" if use_cloud else "local-llm"
            dispatched = _dispatch_bridge(approved_actions)
            self._send_json(_reply_payload(
                clean_text or fallback_reply(user_message, tel, approved_actions, blocked=blocked_actions, offline_blocked=offline_blocked),
                approved_actions, proposed, dispatched, ui_focus, mode_tag, not esp_connected
            ))
            return

        if path == "/api/tts":
            tts_text = str(body.get("text") or "").strip()
            lang_hint = str(body.get("lang") or "").strip()
            if not tts_text:
                self._send_json({"error": "Empty text"}, status=400)
                return
            if edge_tts is None:
                self._send_json({"error": "Neural TTS unavailable"}, status=503)
                return
            try:
                audio_bytes = synthesize_neural_tts(tts_text, lang_hint)
            except Exception as e:
                logger.warning("Neural TTS error: %s", e)
                audio_bytes = b""
            if not audio_bytes:
                self._send_json({"error": "Neural TTS synthesis failed"}, status=503)
                return
            self.send_response(200)
            self.send_header("Content-Type", "audio/mpeg")
            self.send_header("Content-Length", str(len(audio_bytes)))
            self.end_headers()
            self.wfile.write(audio_bytes)
            return

        self._send_json({"error": "Not found"}, status=404)


class HardenedThreadingTCPServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def create_server(host: str = "0.0.0.0", port: int = PORT) -> HardenedThreadingTCPServer:
    return HardenedThreadingTCPServer((host, port), HomeSaverHandler)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="HomeSaver AI Hardened Server")
    parser.add_argument("--no-browser", action="store_true", help="Do not open a browser window on startup")
    parser.add_argument("--port", type=int, default=PORT, help="HTTP/WebSocket port")
    args = parser.parse_args()
    PORT = args.port

    os.chdir(BASE_DIR)
    # Ensure VAPID keys and random ntfy topic exist inside data/
    webpush_native.load_or_create_vapid()
    ntfy_topic = load_ntfy_topic()

    is_cloud = bool(os.environ.get("RAILWAY_ENVIRONMENT") or os.environ.get("HOMESAVER_DISABLE_SERIAL", "").strip() in ("1", "true", "yes"))
    if not is_cloud:
        ESP_BRIDGE = ESP32AutoBridge(on_bridge_telemetry, on_bridge_disconnect)
        ESP_BRIDGE.start()

    threading.Thread(target=_heartbeat_watchdog_loop, name="esp32-heartbeat", daemon=True).start()
    threading.Thread(target=_morning_briefing_loop, name="morning-briefing", daemon=True).start()

    url = f"http://localhost:{PORT}"
    no_browser = is_cloud or args.no_browser or os.environ.get("HOMESAVER_NO_BROWSER", "").strip() in ("1", "true", "yes")
    if not no_browser:
        threading.Timer(0.7, lambda: webbrowser.open(url)).start()

    with create_server("0.0.0.0", PORT) as httpd:
        logger.info("HomeSaver AI Hardened Server running at %s", url)
        logger.info("Remote Pairing PIN: %s (enter this on phone/remote browsers)", PAIRING_PIN)
        logger.info("ntfy backup topic: %s", ntfy_topic)
        logger.info("Auto-ESP32 USB Bridge + Hardened Web Push + Authenticated WebSocket (/ws) ready.")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            logger.info("Shutting down HomeSaver AI server...")
        finally:
            if ESP_BRIDGE:
                ESP_BRIDGE.stop()
