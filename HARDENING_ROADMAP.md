# HomeSaver AI — Master Hardening Map & Roadmap

> Living reference map tracking every single finding from `HomeSaver AI — Technical Audit & Hardening Report.md` (6 Critical, 7 High, 12 Medium, 6 Low, 4 Hardware Review Items, Documentation Drift, and 13 Acceptance Tests).

## Architecture Map (Hardened)

```
[ESP32 Firmware: HomeSaver_ESP32_BLE.ino]
  ├── Non-blocking sensor loop (150ms gas, 500ms LDR, 2500ms DHT11) + vTaskDelay + esp_task_wdt
  ├── Fail-loud FAULT state (gas GND_OPEN/DISCONNECTED, DHT11 >60s timeout) + slow-beep pattern
  ├── Latched heatAlert (never cleared on DHT11 failure)
  ├── NVS-persisted baseline, thresholdOn, thresholdOff (single HYSTERESIS_ADC=200)
  ├── Clean-air 60s stability calibration + 400..2500 threshold cap + alarm interlocks
  ├── BLE LE Secure Connections (passkey + encrypted command write) + seq/thOff compact packet (<=160B)
  └── Static char buffers + snprintf (zero String heap fragmentation)
         │
         ▼ USB Serial (VID/PID filtered)
[USB Bridge: esp_bridge.py]
  ├── Known ESP32 VID/PID filter + remembered port + single soft-reset with backoff
  ├── Trusts firmware alarm flag only (never overrides warmup/hysteresis)
  ├── Timestamp-based slope + unified metrics.py (single LEL divisor 20,000 & Safety Score)
  └── Thread-safe pause capped at 120s + peak reset on disconnect/day change
         │
         ▼
[Backend Server: server.py + webpush_native.py + metrics.py + history_store.py]
  ├── Strict PUBLIC_PATHS static allowlist (blocks secrets, source, data/, tests/)
  ├── Secrets isolated in data/ (rotated VAPID keys, random 128-bit ntfy topic, API token, SQLite DB)
  ├── Token auth (X-HomeSaver-Token) + localhost bootstrap + Pairing PIN + one-time WS tickets
  ├── RFC 6455 hardened WebSocket (Origin check, masked frames, continuation frames, daemon threads)
  ├── Safe JSON/Content-Length parsing (400/413, 64KB cap, strict dict/list validation)
  ├── Command allowlist + alarm interlocks (vet_command) + fixed bilingual intent parser
  ├── LLM proposals gated behind user confirmation (no direct unvetted LLM actuation, no double-exec)
  ├── 30s ESP32 offline heartbeat watchdog + alert escalation (0m/2m/5m), ack, debounced All-Clear
  ├── Hardened parallel Web Push broadcaster (per-subscriber try/except, HTTPS + host allowlist, atomic lock)
  └── Rotating log file (data/homesaver.log) + ETag static caching + security headers/CSP
         │
         ▼
[PWA Frontend: index.html, app.js, js/auth.js, js/metrics.js, sw.js, manifest.json]
  ├── Modular auth & metrics helpers + Pairing PIN modal for remote/phone clients
  ├── Demo Sim isolated from real push/ntfy (test:true + [TEST] prefix)
  ├── Escaped history rendering + server SQLite history sync + proposal confirmation UI
  ├── Honest labels (Relative Gas Index, High-Temperature Warning, non-certified disclaimer)
  ├── Accessibility (per-message lang/dir, aria-labels) + configurable userName (no hardcoded name)
  └── sw.js stale-while-revalidate + pushsubscriptionchange + data.url + urgent flag
```

---

## Complete Finding-by-Finding Checklist

### Critical (6/6)
- [x] **C-01** Publicly downloadable private keys/source -> `PUBLIC_PATHS` allowlist in `server.py`, secrets moved to `data/`, VAPID keys rotated, old root secret files removed.
- [x] **C-02** No auth or Origin checks -> `X-HomeSaver-Token` auth on all `/api/*`, Pairing PIN + localhost bootstrap, one-time WS ticket, strict `Origin` check on `/ws`.
- [x] **C-03** Silent safety failure -> Firmware `FAULT` state + slow-beep, latched `heatAlert`, `esp_task_wdt`, server 30s heartbeat & "ESP32 Offline" / "Equipment Fault" push alerts.
- [x] **C-04** Baseline/threshold flaws -> NVS persistence for `base`/`thOn`/`thOff`, single `HYSTERESIS_ADC = 200`, 60s stability + clean-air ceiling validation, `THRESH:` capped 400–2500 & blocked during alarm.
- [x] **C-05** Unsafe LLM & substring parser -> Strict `vet_command()` allowlist + alarm interlock, rebuilt word-boundary parser with question & negation detection, sanitized telemetry prompt, proposal confirmation for LLM actions, no double dispatch.
- [x] **C-06** Unauthenticated BLE command char -> BLE LE Secure Connections + passkey + encrypted write permission + firmware-side command interlocks.

### High (7/7)
- [x] **H-01** Malformed push subscription crashes broadcast -> Per-subscriber `try/except`, HTTPS + push-host allowlist (SSRF fix), key validation, thread lock + atomic write, parallel send.
- [x] **H-02** Fragile alert delivery -> Named tunnel support documented in `tunnel_config.txt`, `pushsubscriptionchange` in `sw.js` + re-subscribe on open, valid configurable VAPID `mailto:` subject.
- [x] **H-03** Guessable ntfy topic -> Removed hardcoded default; auto-generates random 128-bit topic `hs-<32hex>` stored in `data/ntfy_config.json`.
- [x] **H-04** Request parsing crashes/abuse -> Safe `Content-Length` (400/413, 64KB cap), JSON dict check, `history` dict check, `/api/serial/pause` capped at 120s and surfaced in status.
- [x] **H-05** False alarms & Demo Sim reaching live alerts -> Bridge trusts firmware `alarm` only; Demo Sim excluded from live push & tagged `test: true` (`[TEST]` prefix); accurate cause-specific alert messages.
- [x] **H-06** Dishonest/inconsistent gas numbers -> Single `metrics.py` + `js/metrics.js` with unified `LEL_DIVISOR = 20000`, single Safety Score, timestamp-based slope, honest "Relative Gas Index" labeling, firmware slope calculation.
- [x] **H-07** Overstated "Fire protection" -> Renamed DHT11 alert to "High-Temperature Warning" and added clear "Not a certified life-safety device" disclaimer across UI, AI prompt, alerts, and docs.

### Medium (12/12)
- [x] **M-01** Arduino `String` heap fragmentation -> Fixed static `char` buffers + `snprintf` in firmware.
- [x] **M-02** Blocking `loop()` -> Non-blocking timers (150ms gas, 500ms LDR, 2500ms DHT11) + `vTaskDelay`.
- [x] **M-03** 86.8% partition / no OTA / no watchdog -> Enabled `esp_task_wdt` + OTA partition option (`min_spiffs`) in `BUILD_FIRMWARE.bat`.
- [x] **M-04** Disagreeing defaults across layers -> Firmware is single source of truth; `thOn`/`thOff`/`base` published in both USB & BLE packets.
- [x] **M-05** BLE packet >165B & no sequence number -> Compact BLE JSON strictly `<= 160` bytes with `seq` and `to` (`thOff`); client rejects truncated JSON explicitly.
- [x] **M-06** Bridge probes all ports / hard-reset loop / `_peak` / lock -> ESP32 VID/PID filter, remembered port, single reset with backoff, `_peak` reset, `_paused_until` locked.
- [x] **M-07** Hand-written WebSocket gaps -> Origin check, masked client frame enforcement (RFC 6455), continuation frames (`opcode 0`), daemon threads.
- [x] **M-08** Alert spam & null `TypeError` -> Escalation (0s / 2m / 5m), `/api/alerts/ack`, debounced All-Clear, safe telemetry coercion.
- [x] **M-09** Bloated package & missing meta -> Cleaned `__pycache__`, `Microsoft/`, `.elf`, `.map`; added `.gitignore`, `requirements.txt`, `README.md`.
- [x] **M-10** `START_DASHBOARD.bat` kills blindly / no Ollama pull -> Safe process check, automatic `qwen2.5:3b` check/pull, `--no-browser` flag in `server.py`.
- [x] **M-11** Frontend monolith, floating CDN, unescaped history -> Pinned `esp-web-tools@10.0.1`, CSP header, escaped history rows, extracted `js/auth.js` & `js/metrics.js`.
- [x] **M-12** Service worker & caching -> Stale-while-revalidate with `cache.put`, `data.url` on click, `urgent` flag honored, ETag static caching in `server.py`.

### Low (6/6)
- [x] **L-01** Accessibility & language -> Per-message `lang`/`dir`, `aria-label` on icon buttons.
- [x] **L-02** Hardcoded "Mohamed" -> Configurable `userName` setting.
- [x] **L-03** PWA manifest -> `"id": "/"` and maskable icon entries.
- [x] **L-04** Logging -> Python `logging` with rotating `data/homesaver.log`.
- [x] **L-05** Orphan `cloudflared` process -> Terminated cleanly in `finally` in `run_cloudflare.py`.
- [x] **L-06** Local-only history -> Server-side SQLite `data/history.db` + paged `/api/history` API.

### Hardware Review Checklist (R-01..R-04) & Docs Drift
- [x] Updated `README.md`, `HomeSaver_Project_Report_AR_EN.html`, and `HomeSaver_AI_Overview_Interactive.html` with complete pinout (including DHT11 GPIO14 & LDR GPIO35), honest connectivity/response-time statements, and hardware test checklist R-01..R-04.

### Acceptance Tests (1–13)
- [x] Automated suite in `tests/test_hardening.py` verifying all testable server/bridge/push/parser/firmware/frontend invariants.
