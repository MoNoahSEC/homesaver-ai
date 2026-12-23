<p align="center">
  <img src="docs/homesaver-hero.svg" alt="HomeSaver AI — Smart ESP32 Gas & High-Temperature Safety Monitor" width="100%" />
</p>

<h1 align="center">HomeSaver AI</h1>

<p align="center">
  <strong>Hardened ESP32 IoT Gas &amp; High-Temperature Safety Monitor with Bilingual Neural Voice Copilot, Live Weather &amp; Native Web Push PWA</strong>
</p>

<p align="center">
  <img src="docs/homesaver-badges.svg" alt="ESP32 BLE + USB | Neural Voice Copilot | PWA + Web Push | 21/21 Tests Pass | Railway Ready" />
</p>

---

## Overview

**HomeSaver AI** combines an **ESP32-based gas &amp; climate sensor node** with a **hardened Python backend**, an **installable mobile/desktop PWA**, and a **bilingual (Arabic / English / Franco-Arab) Voice &amp; Chat Copilot**.

Designed with a calm, pastel glassmorphic interface and a living coral water-orb AI identity, HomeSaver AI monitors air quality and temperature in real time, triggers automatic ventilation (Exhaust Fan + Smart Servo Window) and multi-channel lock-screen alerts during hazards, and responds naturally to voice or text commands.

> **Safety Notice:** HomeSaver AI is an assistive monitoring prototype (Relative Gas Index &amp; DHT11 High-Temperature Warning). It is not a certified life-safety or fire-detection device.

---

## Key Features

- **Ultra-Slim Voice Command Pill &amp; Full AI Chat**
  - **Bottom-Right Living Water Orb** launches a translucent white floating voice pill with real-time Web Audio reactivity, automatic **Barge-In** (stops speaking immediately when you talk), and studio-quality **Microsoft Neural TTS** (`ar-EG-SalmaNeural` / `en-US-AvaMultilingualNeural`) with browser fallback.
  - **Top-Left Brand Icon** opens the full AI Chat window sharing the exact same conversation history.
  - **Smart Offline ESP32 Guard** detects when the ESP32 is disconnected and refuses hardware actuation with a clear bilingual explanation instead of faking `ON` states.
- **Hardened Safety &amp; Security Architecture**
  - Strict `PUBLIC_PATHS` static allowlist, `X-HomeSaver-Token` auth, one-time WebSocket tickets, Origin validation, RFC 6455 masked frames, and strict CSP headers.
  - Active-alarm `vet_command()` safety interlocks prevent accidental shutdown of ventilation or alarms during a live gas leak without explicit confirmation.
  - 30-second ESP32 offline heartbeat watchdog + sensor wiring fault alerts (`GND_OPEN` / `VCC_SHORT` / `DHT11_DISCONNECTED`).
- **Real-Time Weather, AQI &amp; Morning Briefing**
  - Live **Open-Meteo** 7-day forecast, wind, pressure, and US AQI with a living sky hero banner (solar/lunar arc) and selectable city.
- **Native Mobile App Experience (PWA + Web Push)**
  - Installable on Android, iOS, and Desktop with offline service-worker caching, **VAPID Web Push** lock-screen notifications, and optional **ntfy** fallback.
- **Persistent SQLite Telemetry &amp; Reports**
  - Automatic telemetry logging (`history_store.py`), interactive charts, daily/weekly/monthly summaries, CSV export, and printable safety reports.

---

## Hardware Pinout (ESP32 DevKit v1)

| Component | ESP32 Pin | Notes |
| --- | --- | --- |
| **MQ-2 / MQ-5 / MQ-6 Gas Sensor** | `GPIO 34` (ADC1) | Use a `10kΩ / 20kΩ` voltage divider (`5V -> 3.3V`) |
| **DHT11 Temp &amp; Humidity** | `GPIO 14` | High-Temperature Warning at `>= 45°C` |
| **LDR Ambient Light** | `GPIO 35` (ADC1) | Room brightness percentage |
| **Active Alarm Buzzer** | `GPIO 25` | `3.3V–5V` alarm tone + 30s safe mute |
| **5V Relay + Exhaust Fan** | `GPIO 26` | Configurable `Active-LOW` / `Active-HIGH` |
| **Servo Window Shutter** | `GPIO 27` | `SG90 / MG996R` (`0°` Closed / `90°` Open) |

---

## Quick Start

### 1. Run Locally (Windows / Linux / macOS)

```bash
pip install -r requirements.txt
python server.py
```

Or on Windows, double-click **`START_DASHBOARD.bat`** to launch the server + automatic USB ESP32 bridge + HTTPS tunnel.

### 2. Run the Automated Security &amp; Safety Test Suite

```bash
python -m unittest discover -s tests -v
```

All **21/21** unit &amp; integration tests cover static path isolation, authentication, WebSocket masking/origin checks, alarm interlocks, equipment fault push alerts, bilingual AI intent parsing, offline ESP32 hardware guarding, live weather API, and neural TTS validation.

### 3. Deploy to Railway (1-Click Cloud Mode)

This repository includes `Procfile`, `railway.json`, `/health`, and automatic `PORT` binding:

1. Push this repo to GitHub.
2. Create a new project on **Railway** -> **Deploy from GitHub repo**.
3. Generate a public domain in Railway Settings -> open on your phone -> tap **Install App** &amp; enable **Phone Alerts**.

---

## Project Structure

```text
├── server.py                  # Hardened HTTP/WS server, Copilot, Weather, Neural TTS & Push
├── app.js                     # PWA frontend, BLE/USB/WS sync, Voice Pill & Web Audio engine
├── index.html & styles.css    # Minimalist pastel glassmorphic dashboard (Desktop + Mobile)
├── sw.js & manifest.json      # Service worker, offline cache & native Web Push handlers
├── esp_bridge.py              # Auto-detecting USB Serial <-> Server ESP32 bridge
├── history_store.py           # SQLite persistent telemetry & multi-period analytics
├── metrics.py & js/metrics.js # Unified gas/PPM/LEL/safety-score calculations
├── webpush_native.py          # Zero-dependency RFC 8291 VAPID Web Push broadcaster
├── HomeSaver_ESP32_BLE/       # Hardened ESP32 Arduino firmware (BLE + Serial + Interlocks)
├── tests/test_hardening.py    # 21-test security, safety, AI & API verification suite
├── Procfile & railway.json    # Railway cloud deployment configuration
└── docs/homesaver-hero.svg    # Animated brand-matched README hero showcase
```
