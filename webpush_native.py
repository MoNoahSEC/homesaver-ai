"""Hardened RFC 8291 + VAPID Web Push sender for HomeSaver AI.

Fixes:
- C-01: Secrets stored in data/ outside web root; supports key rotation.
- H-01: Per-subscriber exception isolation, HTTPS + push-host allowlist (SSRF fix),
        base64/key-length validation, thread-safe atomic file writes, parallel send.
- H-02: Valid configurable VAPID mailto: subject (no .local TLD rejected by Apple).
- L-04: Structured Python logging instead of raw print().
"""
import base64
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import hmac
import http.client
import json
import logging
import os
import struct
import tempfile
import threading
import time
import urllib.parse
from typing import Dict, List, Tuple

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

logger = logging.getLogger("homesaver.webpush")

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
VAPID_FILE = os.path.join(DATA_DIR, "vapid_keys.json")
SUBS_FILE = os.path.join(DATA_DIR, "push_subscriptions.json")

VAPID_SUBJECT = os.environ.get("HOMESAVER_VAPID_SUBJECT", "mailto:alerts@homesaver.app").strip()

# Strict push-service host allowlist prevents SSRF to LAN/localhost endpoints
ALLOWED_PUSH_HOSTS = (
    "fcm.googleapis.com",
    "android.googleapis.com",
    "updates.push.services.mozilla.com",
    "push.services.mozilla.com",
    "web.push.apple.com",
    "push.apple.com",
    "notify.windows.com",
    "wns.windows.com",
    "push.samsungosp.com",
)

_LOCK = threading.Lock()
_LAST_PUSH_DIAG = {"status": 0, "host": "", "error": "", "ts": 0}


def get_last_push_diagnostic() -> dict:
    with _LOCK:
        return dict(_LAST_PUSH_DIAG)


def _ensure_data_dir():
    os.makedirs(DATA_DIR, exist_ok=True)


def _atomic_write_json(path: str, data):
    _ensure_data_dir()
    fd, tmp_path = tempfile.mkstemp(prefix=".tmp_", suffix=".json", dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass


def _b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64u_decode(s: str) -> bytes:
    if not isinstance(s, str) or not s.strip():
        raise ValueError("Empty base64url string")
    s = s.strip()
    pad = "=" * (-len(s) % 4)
    return base64.urlsafe_b64decode(s + pad)


def _host_allowed(hostname: str) -> bool:
    if not hostname:
        return False
    host = hostname.lower().rstrip(".")
    return any(host == h or host.endswith("." + h) for h in ALLOWED_PUSH_HOSTS)


def valid_subscription(sub: dict) -> Tuple[bool, str]:
    if not isinstance(sub, dict):
        return False, "Subscription must be a JSON object"
    endpoint = sub.get("endpoint")
    if not isinstance(endpoint, str) or not endpoint.strip():
        return False, "Missing endpoint"
    parsed = urllib.parse.urlparse(endpoint.strip())
    if parsed.scheme != "https":
        return False, "Endpoint must use https"
    if not _host_allowed(parsed.hostname or ""):
        return False, "Endpoint host is not an allowed Web Push service"
    keys = sub.get("keys")
    if not isinstance(keys, dict):
        return False, "Missing keys object"
    p256dh = keys.get("p256dh")
    auth = keys.get("auth")
    try:
        pub_bytes = _b64u_decode(p256dh)
        auth_bytes = _b64u_decode(auth)
    except Exception:
        return False, "Invalid base64url key encoding"
    if len(pub_bytes) != 65 or pub_bytes[0] != 0x04:
        return False, "p256dh must be a 65-byte uncompressed P-256 point"
    try:
        ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), pub_bytes)
    except Exception:
        return False, "p256dh is not a valid P-256 public key"
    if len(auth_bytes) < 16:
        return False, "auth secret must be at least 16 bytes"
    return True, ""


def rotate_vapid_keys() -> dict:
    """Generate a brand-new VAPID SECP256R1 keypair and clear old subscriptions."""
    with _LOCK:
        priv = ec.generate_private_key(ec.SECP256R1())
        priv_pem = priv.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.PKCS8,
            encryption_algorithm=serialization.NoEncryption(),
        ).decode("ascii")
        pub_raw = priv.public_key().public_bytes(
            encoding=serialization.Encoding.X962,
            format=serialization.PublicFormat.UncompressedPoint,
        )
        data = {"private_pem": priv_pem, "public_b64": _b64u(pub_raw), "rotated_at": int(time.time())}
        _atomic_write_json(VAPID_FILE, data)
        _atomic_write_json(SUBS_FILE, [])
        logger.info("VAPID keys rotated and stored in data/vapid_keys.json")
        return data


def load_or_create_vapid() -> dict:
    with _LOCK:
        if os.path.exists(VAPID_FILE):
            try:
                with open(VAPID_FILE, "r", encoding="utf-8") as f:
                    data = json.load(f)
                if data.get("private_pem") and data.get("public_b64"):
                    return data
            except Exception as exc:
                logger.warning("Failed to read VAPID file, regenerating: %s", exc)
    return rotate_vapid_keys()


def get_vapid_public_key() -> str:
    return load_or_create_vapid()["public_b64"]


def load_subscriptions() -> List[dict]:
    with _LOCK:
        if not os.path.exists(SUBS_FILE):
            return []
        try:
            with open(SUBS_FILE, "r", encoding="utf-8") as f:
                subs = json.load(f)
            return subs if isinstance(subs, list) else []
        except Exception as exc:
            logger.warning("Failed to load push subscriptions: %s", exc)
            return []


def save_subscriptions(subs: List[dict]):
    with _LOCK:
        try:
            _atomic_write_json(SUBS_FILE, subs)
        except Exception as exc:
            logger.error("Failed to save push subscriptions: %s", exc)


def add_subscription(sub: dict) -> Tuple[bool, int, str]:
    ok, reason = valid_subscription(sub)
    if not ok:
        logger.warning("Rejected invalid push subscription: %s", reason)
        return False, len(load_subscriptions()), reason

    clean_sub = {
        "endpoint": sub["endpoint"].strip(),
        "keys": {
            "p256dh": sub["keys"]["p256dh"].strip(),
            "auth": sub["keys"]["auth"].strip(),
        },
        "updatedAt": int(time.time()),
    }
    with _LOCK:
        subs = []
        if os.path.exists(SUBS_FILE):
            try:
                with open(SUBS_FILE, "r", encoding="utf-8") as f:
                    loaded = json.load(f)
                if isinstance(loaded, list):
                    subs = loaded
            except Exception:
                subs = []
        subs = [s for s in subs if isinstance(s, dict) and s.get("endpoint") != clean_sub["endpoint"]]
        subs.append(clean_sub)
        _atomic_write_json(SUBS_FILE, subs)
        return True, len(subs), ""


def _hkdf(salt: bytes, ikm: bytes, info: bytes, length: int) -> bytes:
    prk = hmac.new(salt, ikm, hashlib.sha256).digest()
    out = b""
    t = b""
    counter = 1
    while len(out) < length:
        t = hmac.new(prk, t + info + bytes([counter]), hashlib.sha256).digest()
        out += t
        counter += 1
    return out[:length]


def _encrypt_aes128gcm(payload: bytes, ua_pub_b64: str, auth_b64: str) -> bytes:
    ua_pub_bytes = _b64u_decode(ua_pub_b64)
    auth_secret = _b64u_decode(auth_b64)
    ua_pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), ua_pub_bytes)

    as_priv = ec.generate_private_key(ec.SECP256R1())
    as_pub_bytes = as_priv.public_key().public_bytes(
        encoding=serialization.Encoding.X962,
        format=serialization.PublicFormat.UncompressedPoint,
    )
    ecdh_secret = as_priv.exchange(ec.ECDH(), ua_pub)

    key_info = b"WebPush: info\x00" + ua_pub_bytes + as_pub_bytes
    ikm = _hkdf(auth_secret, ecdh_secret, key_info, 32)

    salt = os.urandom(16)
    cek = _hkdf(salt, ikm, b"Content-Encoding: aes128gcm\x00", 16)
    nonce = _hkdf(salt, ikm, b"Content-Encoding: nonce\x00", 12)

    ciphertext = AESGCM(cek).encrypt(nonce, payload + b"\x02", None)
    header = salt + struct.pack("!I", 4096) + bytes([len(as_pub_bytes)]) + as_pub_bytes
    return header + ciphertext


def _make_vapid_jwt(endpoint: str, vapid: dict) -> str:
    parsed = urllib.parse.urlparse(endpoint)
    aud = f"{parsed.scheme}://{parsed.netloc}"
    header = _b64u(json.dumps({"typ": "JWT", "alg": "ES256"}, separators=(",", ":")).encode("utf-8"))
    claims = _b64u(json.dumps({
        "aud": aud,
        "exp": int(time.time()) + 43200,
        "sub": VAPID_SUBJECT,
    }, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{header}.{claims}".encode("ascii")

    priv = serialization.load_pem_private_key(vapid["private_pem"].encode("ascii"), password=None)
    der_sig = priv.sign(signing_input, ec.ECDSA(hashes.SHA256()))
    r, s = decode_dss_signature(der_sig)
    raw_sig = r.to_bytes(32, "big") + s.to_bytes(32, "big")
    return f"{header}.{claims}.{_b64u(raw_sig)}"


def send_web_push(sub: dict, title: str, body: str, urgent: bool = True, url: str = "/") -> Tuple[int, bool]:
    """Encrypt and deliver a single Web Push notification safely."""
    ok_sub, reason = valid_subscription(sub)
    if not ok_sub:
        logger.warning("Skipping invalid subscription during send: %s", reason)
        return 400, False

    conn = None
    try:
        vapid = load_or_create_vapid()
        payload = json.dumps({
            "title": title,
            "body": body,
            "urgent": bool(urgent),
            "url": url or "/",
            "ts": int(time.time()),
        }).encode("utf-8")
        encrypted = _encrypt_aes128gcm(payload, sub["keys"]["p256dh"], sub["keys"]["auth"])
        jwt_token = _make_vapid_jwt(sub["endpoint"], vapid)

        parsed = urllib.parse.urlparse(sub["endpoint"])
        port = parsed.port or 443
        path = parsed.path + (f"?{parsed.query}" if parsed.query else "")
        conn = http.client.HTTPSConnection(parsed.hostname, port, timeout=5.0)
        headers = {
            "Authorization": f"vapid t={jwt_token}, k={vapid['public_b64']}",
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            "Content-Length": str(len(encrypted)),
            "TTL": "600",
            "Urgency": "high" if urgent else "normal",
        }
        conn.request("POST", path, body=encrypted, headers=headers)
        resp = conn.getresponse()
        raw_body = resp.read().decode("utf-8", errors="ignore").strip()[:200]
        ok = resp.status < 400
        with _LOCK:
            _LAST_PUSH_DIAG.update({
                "status": resp.status,
                "host": parsed.hostname or "",
                "error": "" if ok else (raw_body or resp.reason or f"HTTP {resp.status}"),
                "ts": int(time.time()),
            })
        if not ok:
            logger.warning("WebPush delivery failed HTTP %s -> %s (%s)", resp.status, parsed.hostname, raw_body)
        return resp.status, ok
    except Exception as exc:
        with _LOCK:
            _LAST_PUSH_DIAG.update({
                "status": 0,
                "host": urllib.parse.urlparse(sub.get("endpoint", "")).hostname or "",
                "error": str(exc)[:200],
                "ts": int(time.time()),
            })
        logger.warning("WebPush error sending to subscriber: %s", exc)
        return 0, False
    finally:
        if conn:
            try:
                conn.close()
            except Exception:
                pass


def broadcast_web_push(title: str, body: str, urgent: bool = True, url: str = "/") -> Tuple[int, int]:
    """Send Web Push to all subscribers in parallel with per-subscriber fault isolation."""
    subs = load_subscriptions()
    if not subs:
        return 0, 0

    sent = 0
    alive: List[dict] = []

    def _deliver(sub: dict):
        try:
            return sub, send_web_push(sub, title, body, urgent=urgent, url=url)
        except Exception as exc:
            logger.warning("Isolated subscriber failure: %s", exc)
            return sub, (0, False)

    with ThreadPoolExecutor(max_workers=min(8, max(1, len(subs)))) as pool:
        futures = [pool.submit(_deliver, sub) for sub in subs]
        for fut in as_completed(futures):
            try:
                sub, (status, ok) = fut.result()
                if ok:
                    sent += 1
                    alive.append(sub)
                elif status not in (404, 410):
                    alive.append(sub)
            except Exception as exc:
                logger.warning("Broadcast worker exception: %s", exc)

    if len(alive) != len(subs):
        save_subscriptions(alive)
    logger.info("WebPush broadcast complete: %d/%d delivered", sent, len(alive))
    return sent, len(alive)
