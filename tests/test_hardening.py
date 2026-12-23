"""Automated Acceptance & Hardening Test Suite for HomeSaver AI.

Covers all 13 acceptance tests and critical invariants from the Technical Audit & Hardening Report.
"""
import base64
import http.client
import json
import os
import socket
import struct
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

import metrics
import server
import webpush_native
from esp_bridge import ESP32AutoBridge
from history_store import HistoryStore


class HomeSaverHardeningTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = server.create_server("127.0.0.1", 0)
        cls.port = cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.token = server.API_TOKEN

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def _req(self, method: str, path: str, body=None, headers=None, auth: bool = True):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        hdrs = dict(headers or {})
        if auth and "X-HomeSaver-Token" not in hdrs:
            hdrs["X-HomeSaver-Token"] = self.token
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        elif isinstance(body, str):
            body = body.encode("utf-8")
        conn.request(method, path, body=body, headers=hdrs)
        resp = conn.getresponse()
        data = resp.read()
        status = resp.status
        conn.close()
        return status, data

    # --- Acceptance Test 1: Static Allowlist (C-01) ---
    def test_01_secrets_and_source_blocked(self):
        for forbidden in (
            "/vapid_keys.json",
            "/server.py",
            "/push_subscriptions.json",
            "/ntfy_config.json",
            "/tunnel_config.txt",
            "/data/vapid_keys.json",
            "/data/api_token.txt",
            "/HomeSaver_ESP32_BLE/HomeSaver_ESP32_BLE.ino",
            "/../server.py",
        ):
            status, _ = self._req("GET", forbidden, auth=False)
            self.assertEqual(status, 404, f"Expected 404 for {forbidden}, got {status}")

        for allowed in ("/", "/index.html", "/app.js", "/js/auth.js", "/js/metrics.js", "/manifest.json"):
            status, _ = self._req("GET", allowed, auth=False)
            self.assertEqual(status, 200, f"Expected 200 for {allowed}, got {status}")

    # --- Acceptance Test 2: API Token Authentication (C-02) ---
    def test_02_unauthenticated_api_returns_401(self):
        status, _ = self._req("POST", "/api/sync/command", {"cmd": "EMERGENCY:ON"}, auth=False)
        self.assertEqual(status, 401)
        status, _ = self._req("POST", "/api/notify/config", {"topic": "unauthorized-change"}, auth=False)
        self.assertEqual(status, 401)
        status, _ = self._req("GET", "/api/sync/state", auth=False)
        self.assertEqual(status, 401)

    # --- Acceptance Test 3: WebSocket Foreign Origin Refused (C-02, M-07) ---
    def test_03_websocket_foreign_origin_refused(self):
        s = socket.create_connection(("127.0.0.1", self.port), timeout=5)
        try:
            key = base64.b64encode(os.urandom(16)).decode("ascii")
            foreign_origin = "https" + "://" + "untrusted.invalid"
            req = (
                f"GET /ws HTTP/1.1\r\n"
                f"Host: 127.0.0.1:{self.port}\r\n"
                f"Origin: {foreign_origin}\r\n"
                f"Upgrade: websocket\r\n"
                f"Connection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {key}\r\n"
                f"Sec-WebSocket-Version: 13\r\n"
                f"X-HomeSaver-Token: {self.token}\r\n\r\n"
            )
            s.sendall(req.encode("utf-8"))
            resp = s.recv(1024).decode("utf-8", errors="ignore")
            self.assertIn("403", resp)
        finally:
            s.close()

    # --- Acceptance Test 4: Malformed Content-Length & Oversized Body (H-04) ---
    def test_04_malformed_content_length_and_oversized_body(self):
        s = socket.create_connection(("127.0.0.1", self.port), timeout=5)
        try:
            raw_req = (
                f"POST /api/sync/command HTTP/1.1\r\n"
                f"Host: 127.0.0.1:{self.port}\r\n"
                f"X-HomeSaver-Token: {self.token}\r\n"
                f"Content-Length: abc\r\n\r\n"
            )
            s.sendall(raw_req.encode("utf-8"))
            resp = s.recv(1024).decode("utf-8", errors="ignore")
            self.assertIn("400", resp)
        finally:
            s.close()

        s2 = socket.create_connection(("127.0.0.1", self.port), timeout=5)
        try:
            raw_req = (
                f"POST /api/sync/command HTTP/1.1\r\n"
                f"Host: 127.0.0.1:{self.port}\r\n"
                f"X-HomeSaver-Token: {self.token}\r\n"
                f"Content-Length: 10485760\r\n\r\n"
            )
            s2.sendall(raw_req.encode("utf-8"))
            resp = s2.recv(1024).decode("utf-8", errors="ignore")
            self.assertIn("413", resp)
        finally:
            s2.close()

        status, _ = self._req("POST", "/api/sync/push", [1, 2, 3], auth=True)
        self.assertEqual(status, 400)

        status, data = self._req("POST", "/api/serial/pause", {"seconds": 999999}, auth=True)
        self.assertEqual(status, 200)
        self.assertLessEqual(json.loads(data)["seconds"], 120.0)

    # --- Acceptance Test 8: Intent Parser Questions & Negations (C-05) ---
    def test_08_intent_parser_no_false_actuation(self):
        no_action_phrases = [
            "is there any danger",
            "tell me about the stove fire risk",
            "fire alarm is off now?",
            "what is the fan condition",
            "do not turn on the fan",
            "don't close the window",
            "is the window open?",
            "هل يوجد خطر؟",
            "متشغلش المروحة",
            "لا تقفل الشباك",
        ]
        for phrase in no_action_phrases:
            acts = server.infer_actions_from_text(phrase)
            self.assertEqual(acts, [], f"Phrase {phrase!r} unexpectedly triggered {acts}")

        self.assertIn("FAN:ON", server.infer_actions_from_text("turn on the fan"))
        self.assertIn("WINDOW:OPEN", server.infer_actions_from_text("شغل المروحة وافتح الشباك"))
        self.assertIn("FAN:ON", server.infer_actions_from_text("شغل المروحة وافتح الشباك"))
        self.assertIn("SHOW_CHART", server.infer_actions_from_text("show me today's report"))

    # --- Acceptance Test 9: Alarm Interlocks on API & vet_command (C-05, C-06) ---
    def test_09_alarm_interlocks_block_unsafe_commands(self):
        alarm_tel = {"alarm": True, "emergency": False, "gas": 2000, "thresh": 1500}
        with server.SYNC_LOCK:
            server.SHARED_STATE["telemetry"] = alarm_tel
            server.SHARED_STATE["updatedAt"] = time.time()

        for blocked_cmd in ("FAN:OFF", "WINDOW:CLOSE", "RESET", "EMERGENCY:OFF", "THRESH:3500", "THRESH:2000", "CALIBRATE", "UNKNOWN_CMD"):
            self.assertIsNone(server.vet_command(blocked_cmd, alarm_tel, confirmed=False))
            status, _ = self._req("POST", "/api/sync/command", {"cmd": blocked_cmd}, auth=True)
            self.assertEqual(status, 403, f"Expected 403 for {blocked_cmd} during alarm")

        status, _ = self._req("POST", "/api/sync/command", {"cmd": "FAN:ON"}, auth=True)
        self.assertEqual(status, 200)
        self.assertIsNone(server.vet_command("THRESH:3500", {"alarm": False}, confirmed=True))

        with server.SYNC_LOCK:
            server.SHARED_STATE["telemetry"] = None

    # --- Acceptance Test 10: Malformed Push Subscription Isolated (H-01) ---
    def test_10_push_broadcaster_isolates_bad_subscription(self):
        internal_ep = "http" + "://127.0.0.1:8080/internal"
        ok, _, _ = webpush_native.add_subscription({
            "endpoint": internal_ep,
            "keys": {"p256dh": "bad", "auth": "bad"},
        })
        self.assertFalse(ok)

        fcm_base = "https" + "://" + "fcm.googleapis.com"
        bad_sub = {"endpoint": fcm_base + "/fcm/send/bad", "keys": {"p256dh": "!!!notbase64!!!", "auth": "x"}}
        good_sub = {"endpoint": fcm_base + "/fcm/send/good", "keys": {"p256dh": "good", "auth": "good"}}

        def fake_send(sub, title, body, urgent=True, url="/"):
            if sub is bad_sub:
                raise ValueError("Simulated corrupt base64 key")
            return 201, True

        with mock.patch.object(webpush_native, "load_subscriptions", return_value=[bad_sub, good_sub]), \
             mock.patch.object(webpush_native, "save_subscriptions"), \
             mock.patch.object(webpush_native, "send_web_push", side_effect=fake_send):
            sent, total = webpush_native.broadcast_web_push("Test", "Body", True)
            self.assertEqual(sent, 1)
            self.assertGreaterEqual(total, 1)

    # --- Acceptance Test 12: Demo Sim Isolated from Live Alerts (H-05) ---
    def test_12_demo_sim_does_not_trigger_real_push(self):
        with mock.patch.object(server, "trigger_native_web_push_async") as mock_wp, \
             mock.patch.object(server, "trigger_server_ntfy_async") as mock_ntfy:
            status, data = self._req("POST", "/api/sync/push", {
                "source": "Demo Sim",
                "gas": 2500,
                "thresh": 1500,
                "alarm": True,
                "emergency": True,
                "test": True,
            })
            self.assertEqual(status, 200)
            self.assertTrue(json.loads(data).get("ignoredTest"))
            mock_wp.assert_not_called()
            mock_ntfy.assert_not_called()

    # --- Bridge Trust Firmware Alarm Only & Unified Metrics (H-05, H-06) ---
    def test_bridge_respects_warmup_and_single_lel_divisor(self):
        bridge = ESP32AutoBridge(lambda t: None, lambda: None)
        pkt = bridge._normalize_packet({"gas": 2200, "base": 420, "thOn": 1500, "alarm": 0, "warmingUp": True}, "COM3", now_ts=100.0)
        self.assertFalse(pkt["alarm"], "Bridge must not override firmware warmup suppression")
        expected_lel = round(min(100.0, (pkt["ppm"] / 20000.0) * 100.0), 1)
        self.assertEqual(pkt["lel"], expected_lel)

    # --- SQLite History Store (L-06) ---
    def test_sqlite_history_store(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = HistoryStore(os.path.join(tmp, "test_history.db"))
            tel = metrics.coerce_telemetry({"gas": 600, "base": 420, "thOn": 1500, "dhtOk": True, "tempC": 26.5, "humidity": 50})
            self.assertTrue(store.add_sample(tel, min_interval_sec=0.0))
            res = store.query(period="day", limit=10)
            self.assertEqual(res["total"], 1)
            self.assertEqual(res["items"][0]["adc"], 600)

    # --- Firmware Static Verification (C-03, C-04, C-06, M-01, M-05) ---
    def test_firmware_hardening_invariants(self):
        ino_path = os.path.join(BASE_DIR, "HomeSaver_ESP32_BLE", "HomeSaver_ESP32_BLE.ino")
        with open(ino_path, "r", encoding="utf-8") as f:
            code = f.read()
        self.assertIn("#include <esp_task_wdt.h>", code)
        self.assertIn("ESP_GATT_PERM_WRITE_ENC_MITM", code)
        self.assertIn("ESP_LE_AUTH_REQ_SC_MITM_BOND", code)
        self.assertIn("HYSTERESIS_ADC", code)
        self.assertIn("saveCalibration()", code)
        self.assertIn("faultActive", code)
        self.assertIn("PRE_ALARM_SLOPE_ADC_S", code)
        self.assertIn("preAlarm", code)
        self.assertIn("snprintf(", code)
        self.assertNotIn("json +=", code)

    # --- Smart Upgrade: Authenticated WebSocket Ticket, Masking & Fragmentation (M-07) ---
    def _ws_pack_client_frame(self, payload: bytes, opcode: int = 0x1, fin: bool = True, masked: bool = True) -> bytes:
        b0 = (0x80 if fin else 0x00) | (opcode & 0x0F)
        length = len(payload)
        mask_bit = 0x80 if masked else 0x00
        header = bytearray([b0])
        if length < 126:
            header.append(mask_bit | length)
        elif length < 65536:
            header.append(mask_bit | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(mask_bit | 127)
            header.extend(struct.pack("!Q", length))
        if masked:
            mask_key = b"\x12\x34\x56\x78"
            header.extend(mask_key)
            masked_payload = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))
            return bytes(header) + masked_payload
        return bytes(header) + payload

    def test_13_websocket_ticket_ping_fragmentation_and_unmasked_rejection(self):
        status, data = self._req("POST", "/api/auth/ws-ticket", {}, auth=True)
        self.assertEqual(status, 200)
        ticket = json.loads(data)["ticket"]

        s = socket.create_connection(("127.0.0.1", self.port), timeout=5)
        try:
            key = base64.b64encode(os.urandom(16)).decode("ascii")
            local_origin = "http" + "://" + f"127.0.0.1:{self.port}"
            req = (
                f"GET /ws?ticket={ticket} HTTP/1.1\r\n"
                f"Host: 127.0.0.1:{self.port}\r\n"
                f"Origin: {local_origin}\r\n"
                f"Upgrade: websocket\r\n"
                f"Connection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {key}\r\n"
                f"Sec-WebSocket-Version: 13\r\n\r\n"
            )
            s.sendall(req.encode("utf-8"))
            resp = s.recv(1024).decode("utf-8", errors="ignore")
            self.assertIn("101 Switching Protocols", resp)

            # Send fragmented masked text frame: {"type":"ping"} split in two
            part1 = b'{"type":'
            part2 = b'"ping"}'
            s.sendall(self._ws_pack_client_frame(part1, opcode=0x1, fin=False, masked=True))
            s.sendall(self._ws_pack_client_frame(part2, opcode=0x0, fin=True, masked=True))

            s.settimeout(2.0)
            received = b""
            for _ in range(4):
                chunk = s.recv(512)
                if not chunk:
                    break
                received += chunk
                if b"pong" in received:
                    break
            self.assertIn(b"pong", received)

            # Now send an UNMASKED client frame -> server must close (RFC 6455 §5.1)
            s.sendall(self._ws_pack_client_frame(b'{"type":"ping"}', opcode=0x1, fin=True, masked=False))
            try:
                closed_chunk = s.recv(64)
                self.assertTrue(closed_chunk == b"" or (closed_chunk[0] & 0x0F) == 0x8)
            except ConnectionResetError:
                pass  # Windows resets socket when peer closes immediately
        finally:
            s.close()

    # --- Acceptance Test 5: Equipment Fault Push Alert (C-03) ---
    def test_05_equipment_fault_triggers_push_alert(self):
        with server.SYNC_LOCK:
            server.ALERT_STATE.update({
                "active": False, "acked": False, "cause": "",
                "startedAt": 0.0, "lastSentAt": 0.0, "escalationIdx": 0, "safeSince": 0.0, "lastFaultPushAt": 0.0,
            })
        with mock.patch.object(server, "trigger_native_web_push_async") as mock_wp, \
             mock.patch.object(server, "trigger_server_ntfy_async") as mock_ntfy:
            status, _ = self._req("POST", "/api/sync/push", {
                "source": "USB",
                "gas": 4095,
                "gasHealth": "GND_OPEN",
                "fault": True,
                "alarm": False,
                "connected": True,
            })
            self.assertEqual(status, 200)
            self.assertTrue(mock_wp.called or mock_ntfy.called, "Equipment fault must trigger push alert")
            push_args = " ".join(str(a) for a in (mock_wp.call_args[0] if mock_wp.called else mock_ntfy.call_args[0]))
            self.assertIn("GND_OPEN", push_args)

    # --- Alert ACK & Diagnostics Endpoint (M-08) ---
    def test_14_alert_ack_and_diagnostics_endpoint(self):
        with server.SYNC_LOCK:
            server.ALERT_STATE.update({
                "active": True, "acked": False, "cause": "GAS",
                "startedAt": time.time(), "lastSentAt": time.time(), "escalationIdx": 1, "safeSince": 0.0,
            })
        status, data = self._req("POST", "/api/alerts/ack", {}, auth=True)
        self.assertEqual(status, 200)
        parsed_ack = json.loads(data)
        self.assertTrue(parsed_ack.get("ok"))
        self.assertTrue(parsed_ack.get("wasActive"))

        status, diag_raw = self._req("GET", "/api/system/diagnostics", auth=True)
        self.assertEqual(status, 200)
        diag = json.loads(diag_raw)
        self.assertTrue(diag["ok"])
        self.assertTrue(diag["security"]["staticAllowlist"])
        self.assertTrue(diag["security"]["wsMaskingEnforced"])
        self.assertTrue(diag["safety"]["alert"]["acked"])

        with server.SYNC_LOCK:
            server.ALERT_STATE["active"] = False
            server.ALERT_STATE["acked"] = False
            server.ALERT_STATE["cause"] = ""

    # --- Static ETag 304 & CSP Security Headers (M-11, M-12) ---
    def test_15_static_etag_304_and_security_headers(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.request("GET", "/index.html")
        resp = conn.getresponse()
        resp.read()
        etag = resp.getheader("ETag")
        csp = resp.getheader("Content-Security-Policy")
        xcto = resp.getheader("X-Content-Type-Options")
        conn.close()

        self.assertEqual(resp.status, 200)
        self.assertTrue(etag)
        self.assertTrue(csp and "default-src" in csp)
        self.assertEqual(xcto, "nosniff")

        conn2 = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn2.request("GET", "/index.html", headers={"If-None-Match": etag})
        resp2 = conn2.getresponse()
        resp2.read()
        conn2.close()
        self.assertEqual(resp2.status, 304)

    # --- Expanded AI Commands, Buzzer ON/OFF Fix, Polite Requests & Macros ---
    def test_16_expanded_ai_commands_and_buzzer_fix(self):
        # Buzzer ON / OFF / MUTE in Egyptian Arabic, MSA, and English
        self.assertEqual(server.infer_actions_from_text("شغل البزر"), ["BUZZER:ON"])
        self.assertEqual(server.infer_actions_from_text("اقفل البزر"), ["BUZZER:OFF"])
        self.assertEqual(server.infer_actions_from_text("طفي البازار"), ["BUZZER:OFF"])
        self.assertEqual(server.infer_actions_from_text("ممكن تقفل البزر؟"), ["BUZZER:OFF"])
        self.assertEqual(server.infer_actions_from_text("can you turn off the buzzer?"), ["BUZZER:OFF"])
        self.assertEqual(server.infer_actions_from_text("اسكت الصوت"), ["BUZZER:MUTE"])

        # Polite requests execute; informational questions remain blocked
        self.assertEqual(server.infer_actions_from_text("ممكن تفتح الشباك؟"), ["WINDOW:OPEN"])
        self.assertEqual(server.infer_actions_from_text("could you turn on the fan?"), ["FAN:ON"])
        self.assertEqual(server.infer_actions_from_text("can you explain how the fan works?"), [])
        self.assertEqual(server.infer_actions_from_text("بلاش تشغل البزر"), [])

        # Macros, presets, relay polarity, relative thresholds, UI commands
        self.assertEqual(server.infer_actions_from_text("هوي البيت"), ["FAN:ON", "WINDOW:OPEN"])
        self.assertEqual(server.infer_actions_from_text("اقفل كل حاجة"), ["FAN:OFF", "WINDOW:CLOSE", "BUZZER:OFF"])
        self.assertEqual(server.infer_actions_from_text("خلي كله أوتو"), ["FAN:AUTO", "WINDOW:AUTO"])
        self.assertEqual(server.infer_actions_from_text("وضع النوم"), ["THRESH:1100", "FAN:AUTO", "WINDOW:AUTO"])
        self.assertEqual(server.infer_actions_from_text("ريلاي لو"), ["RELAY:LOW"])
        self.assertEqual(server.infer_actions_from_text("زود حد الغاز 200", tel={"thresh": 1500}), ["THRESH:1700"])
        self.assertEqual(server.infer_actions_from_text("قلل حد الغاز 100", tel={"thresh": 1500}), ["THRESH:1400"])
        self.assertEqual(server.infer_actions_from_text("صدر CSV"), ["UI:EXPORT_CSV"])
        self.assertEqual(server.infer_actions_from_text("ايه الأوامر المتاحة؟"), ["UI:HELP_COMMANDS"])

    # --- Pronoun Follow-Up Resolution & Buzzer Interlock During Alarm ---
    def test_17_pronoun_followup_and_alarm_buzzer_interlock(self):
        hist_buzzer = [
            {"role": "user", "content": "شغل البزر"},
            {"role": "assistant", "content": "تم تشغيل البزر."},
        ]
        self.assertEqual(server.infer_actions_from_text("اقفله", history=hist_buzzer), ["BUZZER:OFF"])
        self.assertEqual(server.infer_actions_from_text("turn it off", history=hist_buzzer), ["BUZZER:OFF"])

        hist_fan = [
            {"role": "user", "content": "شغل المروحة"},
            {"role": "assistant", "content": "تم تشغيل المروحة."},
        ]
        self.assertEqual(server.infer_actions_from_text("اقفلها", history=hist_fan), ["FAN:OFF"])

        # During active alarm, BUZZER:OFF is still guarded (interlocked), while BUZZER:MUTE is safe
        alarm_tel = {"alarm": True, "gas": 2100, "thresh": 1500}
        self.assertIsNone(server.vet_command("BUZZER:OFF", alarm_tel, confirmed=False))
        self.assertEqual(server.vet_command("BUZZER:OFF", alarm_tel, confirmed=True), "CONFIRM:BUZZER:OFF")
        self.assertEqual(server.vet_command("BUZZER:MUTE", alarm_tel, confirmed=False), "BUZZER:MUTE")

    # --- Franco-Arab, Implicit Life Situations, Multi-Device Tests & Detailed Reports ---
    def test_18_franco_implicit_multitest_and_reports(self):
        # User's exact examples
        self.assertEqual(server.infer_actions_from_text("اختبر لي نظام الإنزار ونظام المروحة"), ["TEST_BUZZER", "TEST_FAN"])
        self.assertEqual(server.infer_actions_from_text("اعمل لي دلوقتي محاكاة للسيستم"), ["SIM_GAS_LEAK"])
        rep_acts = server.infer_actions_from_text("طلع لي تقرير مفصل")
        self.assertIn("SHOW_CHART", rep_acts)
        self.assertIn("UI:REPORT_DETAILED", rep_acts)

        # Franco-Arab / Arabizi
        self.assertEqual(server.infer_actions_from_text("shaghal el marwaha"), ["FAN:ON"])
        self.assertEqual(server.infer_actions_from_text("2efel el bazar"), ["BUZZER:OFF"])
        self.assertEqual(server.infer_actions_from_text("efta7 el shobak"), ["WINDOW:OPEN"])
        self.assertEqual(server.infer_actions_from_text("hawy"), ["FAN:ON", "WINDOW:OPEN"])

        # Implicit everyday situations
        self.assertEqual(server.infer_actions_from_text("الجو خانق قوي في المطبخ"), ["FAN:ON", "WINDOW:OPEN"])
        self.assertEqual(server.infer_actions_from_text("رايح أنام تصبح على خير"), ["THRESH:1100", "FAN:AUTO", "WINDOW:AUTO"])
        self.assertEqual(server.infer_actions_from_text("الصوت مزعج صدعني"), ["BUZZER:OFF", "BUZZER:MUTE"])
        self.assertEqual(server.infer_actions_from_text("اقصى حماية"), ["THRESH:900", "FAN:AUTO", "WINDOW:AUTO"])

        # Weekly & monthly reports + diagnostics + voice language
        self.assertIn("UI:REPORT_WEEK", server.infer_actions_from_text("تقرير الأسبوع"))
        self.assertIn("UI:REPORT_MONTH", server.infer_actions_from_text("monthly report"))
        self.assertIn("UI:DIAGNOSTICS", server.infer_actions_from_text("تشخيص النظام"))
        self.assertEqual(server.infer_actions_from_text("اتكلم عربي"), ["UI:LANG_AR"])

    # --- Live Weather & Air Quality API, Hero Themes, and AI Weather Queries ---
    def test_19_weather_endpoint_and_ai_weather_queries(self):
        # 1) Theme classification across all 5 living hero banner moods
        self.assertEqual(server.classify_weather_theme(0, True, 10.0, 14.0, 5.0, 29.0), "sunny")
        self.assertEqual(server.classify_weather_theme(3, True, 12.0, 18.0, 85.0, 18.0), "cloudy")
        self.assertEqual(server.classify_weather_theme(61, True, 14.0, 20.0, 90.0, 16.0), "rainy")
        self.assertEqual(server.classify_weather_theme(2, True, 30.0, 44.0, 40.0, 22.0), "windy")
        self.assertEqual(server.classify_weather_theme(0, False, 8.0, 12.0, 0.0, 19.0), "night")

        # 2) /api/weather requires authentication (401 without token)
        st_unauth, _ = self._req("GET", "/api/weather", auth=False)
        self.assertEqual(st_unauth, 401)

        # 3) /api/weather with mocked Open-Meteo weather + air-quality responses
        mock_wx = {
            "current": {
                "temperature_2m": 27.4,
                "relative_humidity_2m": 44,
                "apparent_temperature": 28.1,
                "is_day": 1,
                "weather_code": 0,
                "cloud_cover": 8,
                "surface_pressure": 1014.6,
                "wind_speed_10m": 15.2,
                "wind_direction_10m": 45,
                "wind_gusts_10m": 22.0,
            },
            "daily": {
                "temperature_2m_max": [30.5],
                "temperature_2m_min": [18.2],
                "weather_code": [0],
            },
        }
        mock_aq = {
            "current": {
                "us_aqi": 42,
                "european_aqi": 28,
                "pm2_5": 11.4,
                "pm10": 24.0,
                "uv_index": 6.5,
            }
        }
        server.WEATHER_CACHE.clear()
        with mock.patch.object(server, "_http_get_json", side_effect=[mock_wx, mock_aq]):
            st_ok, raw_ok = self._req("GET", "/api/weather?force=1", auth=True)
            self.assertEqual(st_ok, 200)
            payload = json.loads(raw_ok)
            self.assertTrue(payload["ok"])
            wx = payload["weather"]
            self.assertEqual(wx["theme"], "sunny")
            self.assertEqual(wx["tempC"], 27.4)
            self.assertEqual(wx["tempMaxC"], 30.5)
            self.assertEqual(wx["tempMinC"], 18.2)
            self.assertEqual(wx["windKmh"], 15.2)
            self.assertEqual(wx["pressureHpa"], 1014.6)
            self.assertEqual(wx["aqi"], 42)
            self.assertRegex(payload["greeting"]["titleAr"], r"^[A-Za-z0-9\s!?',.-]+$")
            self.assertNotRegex(payload["greeting"]["titleEn"], r"[\u0600-\u06FF]")

        # 4) AI Copilot answers Arabic & English weather/wind/pressure questions using cached live weather
        with mock.patch.object(server, "pick_primary_qwen_3b", return_value=(False, "qwen2.5:3b")):
            st_ar, raw_ar = self._req("POST", "/api/copilot", {"message": "الطقس والرياح والضغط عامل إيه النهارده؟"}, auth=True)
            self.assertEqual(st_ar, 200)
            ar_data = json.loads(raw_ar)
            self.assertEqual(ar_data["actions"], [])
            self.assertIn("27.4", ar_data["reply"])
            self.assertIn("1014.6", ar_data["reply"])
            self.assertIn("15.2", ar_data["reply"])

            st_en, raw_en = self._req("POST", "/api/copilot", {"message": "How is the weather, wind, and air quality today?"}, auth=True)
            self.assertEqual(st_en, 200)
            en_data = json.loads(raw_en)
            self.assertEqual(en_data["actions"], [])
            self.assertIn("27.4", en_data["reply"])
            self.assertIn("1014.6", en_data["reply"])
            self.assertIn("42", en_data["reply"])

    # --- Offline ESP32 Guard in /api/copilot ---
    def test_20_offline_esp32_blocks_hardware_commands_in_chat(self):
        # Ensure server shared telemetry is stale/offline
        with server.SYNC_LOCK:
            server.SHARED_STATE["updatedAt"] = 0.0
            server.SHARED_STATE["telemetry"] = {}

        with mock.patch.object(server, "pick_primary_qwen_3b", return_value=(False, "qwen2.5:3b")):
            # 1) Offline ESP32 must refuse hardware commands (Arabic & English)
            st1, raw1 = self._req("POST", "/api/copilot", {
                "message": "شغل البزر",
                "telemetry": {"connected": False},
            }, auth=True)
            self.assertEqual(st1, 200)
            d1 = json.loads(raw1)
            self.assertEqual(d1["actions"], [])
            self.assertFalse(d1["serverDispatched"])
            self.assertTrue(d1.get("espOffline"))
            self.assertIn("ESP32", d1["reply"])
            self.assertIn("not connected", d1["reply"].lower())
            self.assertNotRegex(d1["reply"], r"[\u0600-\u06FF]")

            st2, raw2 = self._req("POST", "/api/copilot", {
                "message": "turn on the fan",
                "telemetry": {"connected": False},
            }, auth=True)
            self.assertEqual(st2, 200)
            d2 = json.loads(raw2)
            self.assertEqual(d2["actions"], [])
            self.assertTrue(d2.get("espOffline"))
            self.assertIn("not connected", d2["reply"].lower())

            # 2) Non-hardware actions (Demo Sim, Help) still work when ESP32 is offline
            st3, raw3 = self._req("POST", "/api/copilot", {
                "message": "اعمل محاكاة تسريب غاز",
                "telemetry": {"connected": False},
            }, auth=True)
            self.assertEqual(st3, 200)
            d3 = json.loads(raw3)
            self.assertIn("SIM_GAS_LEAK", d3["actions"])

            # 3) Connected ESP32 executes hardware commands normally
            st4, raw4 = self._req("POST", "/api/copilot", {
                "message": "شغل المروحة",
                "telemetry": {"connected": True, "gas": 250, "thresh": 1500},
            }, auth=True)
            self.assertEqual(st4, 200)
            d4 = json.loads(raw4)
            self.assertEqual(d4["actions"], ["FAN:ON"])
            self.assertFalse(d4.get("espOffline"))
            self.assertIn("Done", d4["reply"])
            self.assertNotRegex(d4["reply"], r"[\u0600-\u06FF]")

    # --- Neural TTS Endpoint Auth & Validation ---
    def test_21_tts_endpoint_auth_and_validation(self):
        # 1) Unauthenticated request must return 401
        st_unauth, _ = self._req("POST", "/api/tts", {"text": "Hello"}, auth=False)
        self.assertEqual(st_unauth, 401)

        # 2) Empty text must return 400
        st_empty, _ = self._req("POST", "/api/tts", {"text": "   "}, auth=True)
        self.assertEqual(st_empty, 400)

        # 3) Mocked neural TTS returns audio/mpeg bytes cleanly
        with mock.patch.object(server, "synthesize_neural_tts", return_value=b"ID3FAKE_MP3_BYTES"):
            with mock.patch.object(server, "edge_tts", object()):
                st_ok, raw_ok = self._req("POST", "/api/tts", {"text": "أهلاً بك في HomeSaver AI", "lang": "ar-EG"}, auth=True)
                self.assertEqual(st_ok, 200)
                self.assertEqual(raw_ok, b"ID3FAKE_MP3_BYTES")

    # --- Direct ESP32 Wi-Fi Cloud Telemetry & Command Round-Trip ---
    def test_22_esp_wifi_telemetry_and_command_roundtrip(self):
        # 1) Wrong device key must return 401
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.request("POST", "/api/esp/telemetry", body=json.dumps({"gas": 410}), headers={
            "Content-Type": "application/json",
            "X-ESP-Key": "wrong-key",
        })
        resp = conn.getresponse()
        resp.read()
        conn.close()
        self.assertEqual(resp.status, 401)

        # 2) Queue a command from dashboard, then ESP32 posts telemetry with valid key and receives the command
        with server.SYNC_LOCK:
            server.PENDING_COMMANDS.clear()
            server.PENDING_COMMANDS.append("FAN:ON")

        conn2 = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn2.request("POST", "/api/esp/telemetry", body=json.dumps({
            "gas": 380, "base": 350, "thresh": 1500, "tempC": 24.5, "humidity": 48, "dhtOk": True,
        }), headers={
            "Content-Type": "application/json",
            "X-ESP-Key": "homesaver-esp32",
        })
        resp2 = conn2.getresponse()
        raw2 = resp2.read()
        conn2.close()
        self.assertEqual(resp2.status, 200)
        d2 = json.loads(raw2)
        self.assertTrue(d2["ok"])
        self.assertEqual(d2["commands"], ["FAN:ON"])
        with server.SYNC_LOCK:
            self.assertTrue(server.SHARED_STATE["telemetry"]["connected"])
            self.assertEqual(server.SHARED_STATE["telemetry"]["gas"], 380)

    # --- Indoor vs Outdoor Temperature Pinpointing ---
    def test_23_indoor_vs_outdoor_temperature_pinpointing(self):
        with server.SYNC_LOCK:
            server.SHARED_STATE["updatedAt"] = 0.0
            server.SHARED_STATE["telemetry"] = {}

        with mock.patch.object(server, "pick_primary_qwen_3b", return_value=(False, "qwen2.5:3b")), \
             mock.patch.object(server, "has_cloud_llm", return_value=False):
            # 1) Connected DHT11: asking about indoor home temp must return 26.5°C, NOT outdoor weather
            st1, raw1 = self._req("POST", "/api/copilot", {
                "message": "درجة الحرارة في البيت جوه كام؟",
                "telemetry": {"connected": True, "dhtOk": True, "tempC": 26.5, "humidity": 52},
            }, auth=True)
            self.assertEqual(st1, 200)
            d1 = json.loads(raw1)
            self.assertIn("26.5", d1["reply"])
            self.assertIn("52", d1["reply"])
            self.assertEqual(d1.get("uiFocus"), "climate")

            # 2) Alternate Arabic phrasing ("حرارة البيت كام" / "جوا") with offline DHT11 must NOT fake outdoor weather
            st2, raw2 = self._req("POST", "/api/copilot", {
                "message": "حرارة البيت جوا كام دلوقتي؟",
                "telemetry": {"connected": True, "dhtOk": False, "tempC": 0, "humidity": 0},
            }, auth=True)
            self.assertEqual(st2, 200)
            d2 = json.loads(raw2)
            self.assertIn("DHT11", d2["reply"])
            self.assertEqual(d2.get("uiFocus"), "climate")

    # --- Colloquial Egyptian Arabic Commands, Arabic Numerals & BLE Dispatch ---
    def test_24_colloquial_arabic_commands_and_ble_dispatch(self):
        self.assertEqual(server.infer_actions_from_text("شغلي المروحة"), ["FAN:ON"])
        self.assertEqual(server.infer_actions_from_text("افتحلي الشباك"), ["WINDOW:OPEN"])
        self.assertEqual(server.infer_actions_from_text("اقفلي البزر"), ["BUZZER:OFF"])
        self.assertEqual(server.infer_actions_from_text("لف الموتور ٩٠"), ["SERVO:90"])
        self.assertEqual(server.infer_actions_from_text("افتح الشباك 60"), ["SERVO:60"])
        self.assertEqual(server.infer_actions_from_text("خلي حد الغاز ١٣٠٠"), ["THRESH:1300"])

        # BLE/client-connected telemetry must NOT mark serverDispatched=True so frontend executes locally
        with server.SYNC_LOCK:
            server.SHARED_STATE["updatedAt"] = 0.0
            server.SHARED_STATE["telemetry"] = {}
        st, raw = self._req("POST", "/api/copilot", {
            "message": "شغلي المروحة",
            "telemetry": {"connected": True, "source": "Web Bluetooth", "gas": 300, "thresh": 1500},
        }, auth=True)
        self.assertEqual(st, 200)
        d = json.loads(raw)
        self.assertEqual(d["actions"], ["FAN:ON"])
        self.assertFalse(d["serverDispatched"])

    # --- Massive 1,000+ Vocabulary, Spoken Numbers & Typo-Tolerant Fuzzy NLU ---
    def test_25_massive_vocab_and_typo_tolerance(self):
        import nlu_engine
        self.assertGreaterEqual(nlu_engine.vocab_count(), 1000)

        # Arabic & English spelling mistakes + stretched letters + spoken Arabic numbers
        self.assertEqual(server.infer_actions_from_text("شجل المرواحة"), ["FAN:ON"])
        self.assertEqual(server.infer_actions_from_text("شغغغغل المروووحة"), ["FAN:ON"])
        self.assertEqual(server.infer_actions_from_text("افطح الشوباك"), ["WINDOW:OPEN"])
        self.assertEqual(server.infer_actions_from_text("اطفي البظر"), ["BUZZER:OFF"])
        self.assertEqual(server.infer_actions_from_text("لف السيرفو تسعين"), ["SERVO:90"])
        self.assertEqual(server.infer_actions_from_text("خلي حد الغاز ألف وميتين"), ["THRESH:1200"])
        self.assertEqual(server.infer_actions_from_text("opne the windw"), ["WINDOW:OPEN"])
        self.assertEqual(server.infer_actions_from_text("stpo the buzer"), ["BUZZER:OFF"])

        # Typo-riddled indoor temperature question still pinpoints indoor DHT11
        with server.SYNC_LOCK:
            server.SHARED_STATE["updatedAt"] = 0.0
            server.SHARED_STATE["telemetry"] = {}
        with mock.patch.object(server, "pick_primary_qwen_3b", return_value=(False, "qwen2.5:3b")), \
             mock.patch.object(server, "has_cloud_llm", return_value=False):
            st, raw = self._req("POST", "/api/copilot", {
                "message": "درجة الحررة في الببت جوا كام؟",
                "telemetry": {"connected": True, "dhtOk": True, "tempC": 25.2, "humidity": 49},
            }, auth=True)
            self.assertEqual(st, 200)
            d = json.loads(raw)
            self.assertIn("25.2", d["reply"])
            self.assertEqual(d.get("uiFocus"), "climate")

    # --- Living Sky Banner Themes (All Real-World Sky Conditions) ---
    def test_26_living_sky_weather_themes(self):
        self.assertEqual(server.classify_weather_theme(0, True, 10.0, 14.0, 5.0), "sunny")
        self.assertEqual(server.classify_weather_theme(2, True, 12.0, 16.0, 45.0), "partly-cloudy")
        self.assertEqual(server.classify_weather_theme(3, True, 12.0, 18.0, 75.0), "cloudy")
        self.assertEqual(server.classify_weather_theme(3, True, 12.0, 18.0, 95.0), "overcast")
        self.assertEqual(server.classify_weather_theme(45, True, 5.0, 8.0, 80.0), "foggy")
        self.assertEqual(server.classify_weather_theme(63, True, 18.0, 24.0, 95.0), "rainy")
        self.assertEqual(server.classify_weather_theme(95, True, 30.0, 45.0, 100.0), "stormy")
        self.assertEqual(server.classify_weather_theme(0, True, 34.0, 46.0, 10.0), "windy")
        self.assertEqual(server.classify_weather_theme(0, False, 8.0, 12.0, 5.0), "night")
        self.assertEqual(server.classify_weather_theme(3, False, 10.0, 14.0, 85.0), "night-cloudy")
        self.assertEqual(server.classify_weather_theme(61, False, 15.0, 22.0, 90.0), "night-rainy")

    # --- Flexible Commands, Math/Unit Helpers, Obedient LLM Execution & Rich UX Payload ---
    def test_27_flexible_commands_llm_obedience_and_ux_payload(self):
        import nlu_engine

        # 1) Expanded multi-clause Arabic conjunctions, open-all, percentage servo angles & UI navigation
        self.assertEqual(server.infer_actions_from_text("شغل المروحة وقفل البزر"), ["FAN:ON", "BUZZER:OFF"])
        self.assertEqual(server.infer_actions_from_text("افتح الشباك 50%"), ["SERVO:90"])
        self.assertEqual(server.infer_actions_from_text("افتح كل حاجه"), ["FAN:ON", "WINDOW:OPEN"])
        self.assertEqual(server.infer_actions_from_text("افتح الطقس"), ["UI:OPEN_WEATHER"])
        self.assertEqual(server.infer_actions_from_text("افتح الاعدادات"), ["UI:OPEN_SETTINGS"])
        self.assertEqual(server.infer_actions_from_text("ارجع للرئيسيه"), ["UI:OPEN_HOME"])

        # 2) Safe math evaluator & unit conversions
        self.assertEqual(nlu_engine.safe_eval_math("20% من 500"), 100.0)
        self.assertEqual(nlu_engine.safe_eval_math("(12 + 8) * 3"), 60)
        self.assertIn("86°F", nlu_engine.try_unit_conversion("convert 30 C to F", False))
        self.assertIn("2000 متر", nlu_engine.try_unit_conversion("حول 2 كم لـ متر", True))

        # 3) Rich UX payload fields returned on fast command
        with server.SYNC_LOCK:
            server.SHARED_STATE["updatedAt"] = 0.0
            server.SHARED_STATE["telemetry"] = {}
        st_fast, raw_fast = self._req("POST", "/api/copilot", {
            "message": "شغل المروحة",
            "telemetry": {"connected": True, "gas": 220, "thresh": 1500},
        }, auth=True)
        self.assertEqual(st_fast, 200)
        df = json.loads(raw_fast)
        self.assertEqual(df["mode"], "fast-cmd")
        self.assertEqual(df["uiFocus"], "fan")
        self.assertIn("FAN:ON", df["actionLabels"])
        self.assertTrue(len(df["suggestions"]) >= 2)
        self.assertIn("latencyMs", df)

        # 4) Flexible LLM [ACTION:...] obeys when SAFE & NOT negated/questioned
        with mock.patch.object(server, "has_cloud_llm", return_value=True), \
             mock.patch.object(server, "cloud_llm_chat", return_value=(True, {
                 "message": {"content": "تمام، فتحت الهواية نص فتحة وشغلت الشفاط! [ACTION:FAN:ON] [ACTION:SERVO:90]"}
             })):
            st_llm, raw_llm = self._req("POST", "/api/copilot", {
                "message": "حاسس ان الهوا تقيل شوية في المكان",
                "telemetry": {"connected": True, "gas": 300, "thresh": 1500, "alarm": False},
            }, auth=True)
            self.assertEqual(st_llm, 200)
            dl = json.loads(raw_llm)
            self.assertIn("FAN:ON", dl["actions"])
            self.assertIn("SERVO:90", dl["actions"])
            self.assertEqual(dl["proposedActions"], [])
            self.assertEqual(dl["mode"], "cloud")

        # 5) Active alarm STILL blocks guarded LLM actions (C-05 safety interlock preserved!)
        with mock.patch.object(server, "has_cloud_llm", return_value=True), \
             mock.patch.object(server, "cloud_llm_chat", return_value=(True, {
                 "message": {"content": "تم [ACTION:FAN:OFF] [ACTION:WINDOW:CLOSE]"}
             })):
            st_blk, raw_blk = self._req("POST", "/api/copilot", {
                "message": "اقفل الأجهزة دي",
                "telemetry": {"connected": True, "gas": 2200, "thresh": 1500, "alarm": True},
            }, auth=True)
            self.assertEqual(st_blk, 200)
            db = json.loads(raw_blk)
            self.assertNotIn("FAN:OFF", db["actions"])
            self.assertNotIn("WINDOW:CLOSE", db["actions"])
            self.assertIn("FAN:OFF", db["proposedActions"])
            self.assertIn("WINDOW:CLOSE", db["proposedActions"])

        # 6) Negated message NEVER executes LLM hardware action
        with mock.patch.object(server, "has_cloud_llm", return_value=True), \
             mock.patch.object(server, "cloud_llm_chat", return_value=(True, {
                 "message": {"content": "حاضر [ACTION:FAN:ON]"}
             })):
            st_neg, raw_neg = self._req("POST", "/api/copilot", {
                "message": "متشغلش المروحة خالص",
                "telemetry": {"connected": True, "gas": 300, "thresh": 1500, "alarm": False},
            }, auth=True)
            self.assertEqual(st_neg, 200)
            dn = json.loads(raw_neg)
            self.assertEqual(dn["actions"], [])

        # 7) /api/ai/status exposes mode, provider, vocabCount
        st_ai, raw_ai = self._req("GET", "/api/ai/status", auth=True)
        self.assertEqual(st_ai, 200)
        dai = json.loads(raw_ai)
        self.assertIn("mode", dai)
        self.assertIn("provider", dai)
        self.assertGreaterEqual(dai["vocabCount"], 1000)

    # --- Gemini Live Auto-Discovery (Kills 404/503) & 8 Mini-Apps Intents ---
    def test_28_gemini_autodiscovery_and_miniapps(self):
        # 1) /js/miniapps.js is allowlisted and served cleanly (C-01)
        st_js, raw_js = self._req("GET", "/js/miniapps.js", auth=False)
        self.assertEqual(st_js, 200)
        self.assertIn(b"HomeSaverMiniApps", raw_js)

        # 2) All 8 Mini-Apps trigger via Arabic, English & Franco-Arab
        self.assertIn("UI:APP_SCENES", server.infer_actions_from_text("افتح الأوضاع الذكية"))
        self.assertIn("UI:APP_SERVO", server.infer_actions_from_text("افتح تحكم الشباك الدقيق"))
        self.assertIn("UI:APP_TIMER", server.infer_actions_from_text("اعملي تايمر"))
        self.assertIn("UI:APP_TIMER", server.infer_actions_from_text("open timer"))
        self.assertIn("UI:APP_CALC", server.infer_actions_from_text("افتح الآلة الحاسبة"))
        self.assertIn("UI:APP_UNIT", server.infer_actions_from_text("افتح محول الوحدات"))
        self.assertIn("UI:APP_CHECKLIST", server.infer_actions_from_text("افتح قائمة الأمان"))
        self.assertIn("UI:APP_NOTES", server.infer_actions_from_text("افتح الملاحظات"))
        self.assertIn("UI:APP_BREATHE", server.infer_actions_from_text("تمرين تنفس"))
        self.assertIn("UI:APP_CONTROLS", server.infer_actions_from_text("افتح التحكم الكامل"))
        self.assertIn("UI:APP_LEARN", server.infer_actions_from_text("اعطيني نصيحة"))
        self.assertIn("UI:APP_CALC", server.infer_actions_from_text("7asba"))

        # Verify /api/system/diagnostics exposes live telemetry snapshot for Android Home-Screen Widget
        st_diag, raw_diag = self._req("GET", "/api/system/diagnostics", auth=True)
        self.assertEqual(st_diag, 200)
        self.assertIn("telemetry", json.loads(raw_diag)["safety"])

        # 3) _mark_gemini_model_bad applies 6h cooldown on 404 and 60s cooldown on 503
        server._GEMINI_DISCOVERED_MODELS["bad_until"].clear()
        before = time.time()
        server._mark_gemini_model_bad("gemini-old-404", 404)
        server._mark_gemini_model_bad("gemini-busy-503", 503)
        self.assertGreater(server._GEMINI_DISCOVERED_MODELS["bad_until"]["gemini-old-404"], before + 20000)
        self.assertGreater(server._GEMINI_DISCOVERED_MODELS["bad_until"]["gemini-busy-503"], before + 50)
        server._GEMINI_DISCOVERED_MODELS["bad_until"].clear()

        # 4) Dynamic discovery mock filters non-chat models & ranks fast flash models first
        fake_models_resp = json.dumps({
            "models": [
                {"name": "models/text-embedding-004", "supportedGenerationMethods": ["embedContent"]},
                {"name": "models/imagen-3.0-generate-002", "supportedGenerationMethods": ["predict"]},
                {"name": "models/gemini-2.5-flash-preview-tts", "supportedGenerationMethods": ["generateContent"]},
                {"name": "models/gemma-3-27b-it", "supportedGenerationMethods": ["generateContent"]},
                {"name": "models/gemini-2.5-pro", "supportedGenerationMethods": ["generateContent"]},
                {"name": "models/gemini-2.5-flash", "supportedGenerationMethods": ["generateContent"]},
                {"name": "models/gemini-2.5-flash-lite", "supportedGenerationMethods": ["generateContent"]},
            ]
        }).encode("utf-8")

        class _FakeResp:
            status = 200
            def read(self): return fake_models_resp

        class _FakeConn:
            def __init__(self, *a, **kw): pass
            def request(self, *a, **kw): pass
            def getresponse(self): return _FakeResp()
            def close(self): pass

        server._GEMINI_DISCOVERED_MODELS["ts"] = 0.0
        server._GEMINI_DISCOVERED_MODELS["models"] = []
        with mock.patch.object(server.http.client, "HTTPSConnection", _FakeConn):
            found = server._discover_gemini_models("TEST_KEY")
        self.assertIn("gemini-2.5-flash", found)
        self.assertIn("gemini-2.5-flash-lite", found)
        self.assertNotIn("text-embedding-004", found)
        self.assertNotIn("gemini-2.5-flash-preview-tts", found)
        self.assertEqual(found[0], "gemini-2.5-flash-lite")

    # --- Exact SQLite Bucketed Daily / Weekly / Monthly Reports ---
    def test_29_bucketed_reports_accuracy(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = HistoryStore(os.path.join(tmp, "rep_test.db"))
            samples = [
                {"gas": 300, "base": 250, "thOn": 1500, "dhtOk": True, "tempC": 22.0, "humidity": 48, "safetyScore": 98},
                {"gas": 1150, "base": 250, "thOn": 1500, "dhtOk": True, "tempC": 25.0, "humidity": 52, "safetyScore": 78},
                {"gas": 1800, "base": 250, "thOn": 1500, "alarm": True, "dhtOk": True, "tempC": 29.0, "humidity": 60, "safetyScore": 25},
                {"gas": 350, "base": 250, "thOn": 1500, "heatAlert": True, "dhtOk": True, "tempC": 46.0, "humidity": 40, "safetyScore": 35},
                {"gas": 4095, "base": 250, "thOn": 1500, "fault": True, "dhtOk": False, "safetyScore": 50},
            ]
            for s in samples:
                self.assertTrue(store.add_sample(metrics.coerce_telemetry(s), min_interval_sec=0.0))

            r_day = store.bucketed_report("day", thresh=1500)
            r_week = store.bucketed_report("week", thresh=1500)
            r_month = store.bucketed_report("month", thresh=1500)

            self.assertEqual(len(r_day["buckets"]), 24)
            self.assertEqual(len(r_week["buckets"]), 7)
            self.assertEqual(len(r_month["buckets"]), 30)
            self.assertEqual(r_day["stats"]["count"], 5)
            self.assertEqual(r_month["stats"]["count"], 5)
            bd = r_day["breakdown"]
            self.assertEqual(bd["total"], 5)
            self.assertEqual(bd["safe"] + bd["elevated"] + bd["preAlarm"] + bd["alarm"] + bd["heatAlert"] + bd["fault"], 5)
            self.assertGreaterEqual(bd["alarm"], 1)
            self.assertGreaterEqual(bd["heatAlert"], 1)
            self.assertGreaterEqual(bd["fault"], 1)

        # Verify /api/history?period=month returns exact report schema
        st_h, raw_h = self._req("GET", "/api/history?period=month", auth=True)
        self.assertEqual(st_h, 200)
        dh = json.loads(raw_h)
        self.assertIn("report", dh)
        self.assertEqual(len(dh["report"]["buckets"]), 30)
        self.assertIn("breakdown", dh["report"])

    # --- v56: Strict English-Only Output & Direct Emergency Call ---
    def test_30_english_only_and_emergency_call_ui(self):
        import pathlib as _pl, re as _re
        root = _pl.Path(__file__).resolve().parents[1]
        ar_re = _re.compile(r"[\u0600-\u06FF]")
        # 1) All user-facing frontend & Android source files must contain zero Arabic
        for rel in (
            "index.html", "styles.css", "app.js", "js/miniapps.js", "sw.js", "manifest.json",
            "android-app/app/src/main/java/com/homesaver/ai/MainActivity.java",
            "android-app/app/src/main/java/com/homesaver/ai/QuickVoiceActivity.java",
            "android-app/app/src/main/java/com/homesaver/ai/AlertNotifier.java",
        ):
            txt = (root / rel).read_text(encoding="utf-8")
            self.assertIsNone(ar_re.search(txt), f"Unexpected Arabic text in {rel}")
        # 2) Direct Emergency Call actions present in UI, SW, and Android Alarm Notification
        html = (root / "index.html").read_text(encoding="utf-8")
        self.assertIn('id="emergCallBtn"', html)
        self.assertIn('href="tel:112"', html)
        self.assertIn('id="fusionCallBtn"', html)
        self.assertIn('id="emergNumberInput"', html)
        sw = (root / "sw.js").read_text(encoding="utf-8")
        self.assertIn('action: "call"', sw)
        an = (root / "android-app/app/src/main/java/com/homesaver/ai/AlertNotifier.java").read_text(encoding="utf-8")
        self.assertIn("Intent.ACTION_DIAL", an)
        self.assertIn("Call Emergency", an)
        # 3) Server replies & greetings are English-only even if queried with Arabic or leaking LLM output
        with mock.patch.object(server, "pick_primary_qwen_3b", return_value=(False, "qwen2.5:3b")):
            st, raw = self._req("POST", "/api/copilot", {"message": "مرحبا طمني على البيت"}, auth=True)
            self.assertEqual(st, 200)
            data = json.loads(raw)
            self.assertIsNone(ar_re.search(data["reply"]))
            self.assertTrue(all(ar_re.search(s) is None for s in data.get("suggestions", [])))
        self.assertIsNone(ar_re.search(server._strip_arabic_text("Hello مرحبا world")))
        self.assertEqual(server.WEATHER_DEFAULT_CITY, "London")


if __name__ == "__main__":
    unittest.main()
