# HomeSaver AI — Technical Audit & Hardening Report

**Project:** HomeSaver AI (ESP32 gas / heat / light safety system, Python server, PWA dashboard, local AI copilot)\
**Package reviewed:** `iot_project.zip` (41 files, 41.9 MB)\
**Report date:** December 21, 2026\
**Scope:** firmware, backend, frontend, deployment scripts, configuration, documentation

---

## 1. Executive Summary

HomeSaver AI is an ambitious and well-integrated project. It combines an ESP32 with three sensors and three actuators, dual transport (BLE and USB), a hand-written WebSocket server, native Web Push, an Ollama-based bilingual copilot, and an installable PWA. The Python and JavaScript are syntactically clean, and the Web Push encryption follows RFC 8291 correctly.

The project is **not yet safe to present as a real gas-safety product**. The review found problems in four areas:

1. **Security.** Anyone who can reach the server can download the VAPID private key, read the source code, send commands to the hardware, change the alert topic and inject fake telemetry. I confirmed this by running the server in a sandbox. Because the app is published through a public Cloudflare tunnel, “anyone” means the whole internet.
2. **Safety logic.** The firmware fails silently. A disconnected gas sensor does not raise an alarm, a dead DHT11 clears an active heat alert, and the baseline is auto-calibrated in the first 20 seconds on the assumption that the air is clean. A safety device must fail loud.
3. **Control logic.** A 3B-parameter language model and a substring-matching parser can send hardware commands with no allowlist or interlock. In my tests, “is there any danger” triggered `EMERGENCY:ON`, and “do not turn on the fan” triggered `FAN:ON`.
4. **Reliability and honesty of the numbers.** The alert path depends on a PC, Python, the internet, an ephemeral tunnel URL and a browser. The ppm and %LEL values are a linear approximation, not a calibrated measurement. Two different LEL divisors are used (18,000 and 20,000).

All of this is fixable. Section 9 gives a phased plan and Section 10 gives concrete code fixes. For a university project, doing Phase 0 and Phase 1 turns it from a demo that works into an engineering project you can defend.

### Risk scorecard

| Severity | Count | Meaning |
| --- | --- | --- |
| **Critical** | 6 | Remote compromise, or the safety function can fail without anyone knowing |
| **High** | 7 | Alerts can be lost, spoofed or falsely triggered, or the data shown is misleading |
| **Medium** | 12 | Reliability, maintainability and consistency defects |
| **Low** | 6 | Polish, accessibility and hygiene |

---

## 2. Scope and Method

**What I did**

- Read in full: `server.py` (962 lines), `esp_bridge.py`, `webpush_native.py`, `run_cloudflare.py`, `sw.js`, `HomeSaver_ESP32_BLE.ino` (720 lines), both `.bat` files and all JSON/config files.
- Reviewed the critical paths of `app.js` (3,598 lines): telemetry parsing, WebSocket sync, copilot action handling, push subscription, demo simulator, storage and rendering.
- Compiled the Python files (`py_compile`) and syntax-checked `app.js` (`node --check`). Both passed.
- Checked `index.html` for duplicate IDs (none) and for element IDs used by JavaScript but missing from the HTML (one, `hsPrintFrame`, which is created dynamically).
- **Ran the server in a sandbox** and tested file exposure, unauthenticated endpoints, malformed requests, push-subscription poisoning and the command parser.
- Cross-checked the two documentation files against the code.

**What I could not do**

- No physical hardware, no real BLE or USB session, and no browser run of the dashboard. Hardware-level items are marked *review item* and are not asserted as facts.
- `app.js` was not read line by line, and `styles.css` was not reviewed manually. Findings there are limited to the paths above.
- The Ollama model was not run, so LLM behaviour is analysed from the code, not observed.

**Evidence labels:** **\[Verified\]** = reproduced by running the code. **\[Static\]** = found by reading the code. **\[Review item\]** = needs a hardware or field test.

---

## 3. Architecture Snapshot

| Layer | Components |
| --- | --- |
| Device | ESP32 (MQ gas on GPIO34, DHT11 on GPIO14, LDR on GPIO35), relay and fan (GPIO26), SG90 servo (GPIO27), buzzer (GPIO25), BLE GATT and USB serial |
| Bridge | `esp_bridge.py` auto-detects the USB serial port, normalises telemetry and forwards commands |
| Server | `server.py`: static file server, JSON API, WebSocket hub, Ollama proxy, Web Push and ntfy.sh alerts |
| Client | PWA (`index.html`, `app.js`, `styles.css`, `sw.js`) with Web Bluetooth, Web Serial flashing, voice call, history and charts |
| Exposure | `run_cloudflare.py` publishes the server on a public trycloudflare.com quick-tunnel URL |

**Key architectural fact:** the ESP32 has no independent way to notify a person. Every phone alert passes through the PC, the Python process, the internet, the tunnel and a service worker.

---

## 4. Critical Findings

### C-01 — Private keys, subscriptions and source code are publicly downloadable \[Verified\]

**Where:** `server.py:575`. `HomeSaverHandler` extends `SimpleHTTPRequestHandler` and serves the whole project folder.

**Evidence:** an HTTP 200 was returned for `/vapid_keys.json` (the Web Push **private key**), `/push_subscriptions.json` (the phone’s FCM endpoint and keys), `/ntfy_config.json`, `/tunnel_config.txt`, `/server.py`, the `.ino` sketch and `__pycache__/*.pyc`. The private key and subscription are also inside the zip you shared.

**Impact:** an attacker who downloads both files can send forged “GAS LEAK” notifications straight to your phone, or hide real ones. They can also read your source and find every other weakness in this report.

**Fix:**

- Serve only a `public/` directory (or an explicit allowlist: `/`, `index.html`, `app.js`, `styles.css`, `sw.js`, `manifest.json`, icons, `/firmware/manifest.json`, `/firmware/merged.bin`).
- **Rotate the VAPID keys now** and delete `push_subscriptions.json`. Treat the current key as compromised, because it has been in an archive.
- Move secrets to environment variables or a `data/` directory outside the web root. Add a `.gitignore`.

### C-02 — No authentication or origin checks on any API or WebSocket \[Verified\]

**Where:** every route in `do_GET` / `do_POST`, and `/ws` (`server.py:596-678`, `680-945`).

**Evidence (sandbox):**

- `POST /api/sync/command {"cmd":"EMERGENCY:ON"}` returned `ok` and queued the command.
- `POST /api/notify/config` changed the alert topic to an attacker-chosen value.
- `POST /api/push/subscribe` accepted an arbitrary endpoint.
- `POST /api/sync/push` accepted fake telemetry, which the server then rebroadcast.

**Impact:**

- Anyone with the tunnel URL can control the fan, window and buzzer, change thresholds, and disable or spoof alerts.
- A malicious web page opened on your home network can do the same. The server ignores `Content-Type`, so a cross-site `text/plain` POST works without a CORS preflight (CSRF).
- Any WebSocket peer can broadcast a `command`, and the browser acting as the local source relays it to the ESP32.

**Fix:**

- Add a shared secret (a long random token stored in the PWA after a one-time pairing PIN). Require it on every API call and on the WebSocket handshake.
- Check the `Origin` header on `/ws`.
- Put the tunnel behind Cloudflare Access (free for small teams), or use a named tunnel with access policies.
- Treat `command`, `telemetry` and `test_alert` as privileged message types.

### C-03 — The safety function fails silently \[Static\]

**Where:** `HomeSaver_ESP32_BLE.ino:537-543`, `566-574`; `server.py:254-258`.

- **Gas sensor fault:** `gasHealth` becomes `GND_OPEN` or `DISCONNECTED`, but only a label changes. No buzzer, no fan, no push alert. A dead or unplugged MQ sensor reads “safe”.
- **Heat sensor failure:** `heatAlert` is forced to `false` whenever `dhtOk` is false (line 573). In a real fire the DHT11 is likely to fail first, which **clears** the alert at the worst possible moment.
- **Device offline:** when USB is lost, `on_bridge_disconnect` just sets telemetry to `None`. Nothing alerts the user that monitoring has stopped.
- There is no heartbeat, no task watchdog and no “last seen” alert.

**Fix:**

- Add a `FAULT` state. A sensor fault produces a distinct slow-beep pattern and an “equipment fault” push.
- Latch `heatAlert` until a human acknowledges it or the temperature has been valid and low for N minutes.
- Add a server-side heartbeat. If no telemetry arrives for 30 seconds, send an “ESP32 offline” push.
- Enable the ESP32 task watchdog.

### C-04 — Baseline and threshold logic can hide a real leak \[Static\]

**Where:** `.ino:548-555` (auto-calibration), `382-392` (`CALIBRATE`, `THRESH`), `64-66`.

- After 20 seconds the sketch sets `baselineAdc = gasAdc` and `thresholdOn = baseline + 550`. If gas is present at boot, the leak becomes the baseline and the alarm threshold moves above it.
- MQ-series sensors need a long preheat (the datasheet calls for about 24 hours the first time) and drift with temperature and humidity. A 20-second warm-up is a demo setting, not a safety setting.
- `thresholdOn`, `thresholdOff` and `baselineAdc` are **not stored in NVS** (only relay polarity is). Every reboot silently discards a user-chosen threshold and re-runs auto-calibration.
- `THRESH:` accepts up to 3500 of 4095 ADC. That is almost the full scale, so a single chat command or a single spoofed packet can effectively turn the alarm off.
- `CALIBRATE` has no check that the sensor is warmed up or that the reading is stable.
- The two hysteresis rules disagree: `threshold - 200` after calibration (line 553) but `threshold - 250` after `THRESH:` (line 391).

**Fix:** persist calibration and thresholds in NVS. Accept a baseline only if the reading is stable for 60 seconds and is below a sane clean-air ceiling. Cap user thresholds (for example 400-2500) and never let a remote command raise them while an alarm is active. Use one hysteresis constant.

### C-05 — A language model and a substring parser can actuate safety hardware \[Verified + Static\]

**Where:** `server.py:331-433` (intent parser), `910-936` (dispatch), `930` (tag regex).

- The model’s `[ACTION:...]` tags are matched with `[A-Z0-9_:]+` and forwarded to `ESP_BRIDGE.send_command(act)`. This is **an arbitrary command string**, not an allowlist. Nothing stops `RESET`, `EMERGENCY:OFF`, `FAN:OFF`, `WINDOW:CLOSE` or `THRESH:3500` during an active gas alarm.
- The parser uses substring tests such as `any(k in msg for k in on_words)`. The word `on` matches inside “condition”, “confirm” and “season”.
- Client-supplied `telemetry` is interpolated into the LLM prompt (`server.py:876-890`), which makes prompt injection possible.
- Commands run twice on the online path. The server dispatches to the bridge (line 936), then the browser receives `actions` and calls `sendCommand` again (`app.js` copilot handler). On the offline path the server does not dispatch, so behaviour differs between the two branches.

**Parser results from the sandbox test:**

| Input | Parser output | Expected |
| --- | --- | --- |
| “is there any danger” | `EMERGENCY:ON` | no action (question) |
| “tell me about the stove fire risk” | `EMERGENCY:ON` | no action |
| “fire alarm is off now?” | `EMERGENCY:OFF` | no action |
| “what is the fan condition” | `FAN:ON` | status answer |
| “do not turn on the fan” | `FAN:ON` | no action (negation) |
| “don’t close the window” | `WINDOW:CLOSE` | no action (negation) |
| “is the window open?” | `WINDOW:OPEN` | status answer |

**Fix:** use a strict allowlist of commands. Detect questions and negation before extracting intent. Match whole words. Add a **safety interlock layer** on the server and in the firmware: while an alarm is active, refuse `FAN:OFF`, `WINDOW:CLOSE`, `RESET`, `EMERGENCY:OFF` and threshold increases unless the request is explicitly confirmed. Never let free LLM output execute actions. Let it propose, and require a confirmation tap.

### C-06 — The BLE command characteristic has no authentication \[Static\]

**Where:** `.ino:481-485`, `468-491`.

The command characteristic is writable (`WRITE` and `WRITE_NR`) with no pairing, no bonding and no encryption. Anyone within Bluetooth range can write `THRESH:3500`, `FAN:OFF` or `EMERGENCY:OFF`.

**Fix:** enable BLE security (LE Secure Connections with a passkey, or bonding plus an encrypted-write permission). Apply the same interlock rules as C-05 in `processCommand()` so the firmware protects itself regardless of transport.

---

## 5. High Findings

### H-01 — One malformed push subscription stops alerts for everyone \[Verified\]

**Where:** `webpush_native.py:149-199`.

`_encrypt_aes128gcm()` runs outside the `try` block in `send_web_push()`, and `broadcast_web_push()` has no per-subscriber exception handling. In the sandbox, a subscription with an invalid key made `broadcast_web_push()` crash with a base64 error. Every subscription after it in the list is skipped.

`add_subscription()` (lines 79-89) also accepts any endpoint URL with no validation:

- The scheme can be `http`.
- The host can be an internal address (SSRF: the server will POST to it).
- Combined with C-02, an attacker can poison the list, and a re-subscribing legitimate user moves behind the poisoned entry.
- Reads and writes of `push_subscriptions.json` have no lock.

**Fix:** wrap each subscriber in its own `try/except`. Validate `https` and an allowlist of push-service hosts (`fcm.googleapis.com`, `*.push.apple.com`, `*.push.services.mozilla.com`, `*.notify.windows.com`). Validate base64 and key lengths on insert. Guard the file with a lock and write atomically. Send in parallel with a short timeout.

### H-02 — Alert delivery is fragile by design \[Static\]

- **Ephemeral tunnel URL:** `run_cloudflare.py` starts a Quick Tunnel, whose subdomain changes every restart. Push subscriptions and the installed PWA are bound to the origin, so after every restart the phone stops receiving alerts until you re-subscribe.
- **Dead configuration:** `tunnel_config.txt` documents `FIXED_SUBDOMAIN=homesaver-mohamed`, but `run_cloudflare.py` reads only `CLOUDFLARE_TUNNEL_TOKEN`. The setting does nothing.
- **No subscription refresh:** `sw.js` has no `pushsubscriptionchange` handler, and browsers rotate FCM subscriptions. Alerts stop silently when that happens.
- **VAPID subject:** `mailto:alerts@homesaver.local` (`webpush_native.py:135`). Apple’s push service requires a valid subject, so this is likely to be rejected for iOS PWAs. *Review item: test on an iPhone.*
- **Single point of failure:** the PC, the Python process, the internet and `cloudflared` must all be alive. The ESP32 itself cannot send anything.

**Fix:** use a named Cloudflare tunnel (stable hostname) or Tailscale. Add `pushsubscriptionchange` handling and re-subscribe on every app open. Use a real contact address as the VAPID subject. For the product-grade design, let the ESP32 connect over Wi-Fi to MQTT or a push gateway so the alert path does not depend on the PC.

### H-03 — The ntfy.sh topic is guessable and public \[Static\]

`server.py:137` hard-codes `homesaver-mohamed-gas`, and `ntfy_config.json` holds `homesaver-mohamed-99`. On the public ntfy.sh service, anyone who guesses or learns a topic can **read** all alerts (which reveal when you are home, via the “Night Guard” and light state) and **publish** fake ones.

**Fix:** use a random 128-bit topic, or self-host ntfy with authentication. Do not ship a default topic in code. Do not put the live topic in the package.

### H-04 — Request handling can crash or be abused \[Verified + Static\]

- **\[Verified\]** A non-numeric `Content-Length` raises `ValueError` at `server.py:738`, the handler dies and the client gets no response.
- **\[Static\]** There is no upper bound on the request body, so a huge `Content-Length` can exhaust memory.
- **\[Static\]** If the JSON body is a list (for example `[1]`), `body.get(...)` at line 747 raises `AttributeError`.
- **\[Static\]** `/api/serial/pause` (lines 770-775) has no cap on `seconds`. An unauthenticated caller can pause USB monitoring for days, and nobody is told that monitoring stopped.
- **\[Static\]** `history` entries in `/api/copilot` are used with `h.get(...)` without a type check, so a non-dict entry raises an error.

**Fix:** parse and cap `Content-Length` (for example 64 KB), return 400 on bad input, check types, cap pause at 120 seconds and make it visible in the UI and in the offline alert.

### H-05 — False alarms and simulated data reach real alert channels \[Static\]

- `esp_bridge.py:127` computes `alarm = raw alarm OR gas >= thresh OR heat_alert`. This **overrides** the firmware’s warm-up suppression and hysteresis. During the first 20 seconds a cold MQ sensor reads high, the bridge flags an alarm, and the server sends real push and ntfy alerts for a condition the firmware deliberately ignored.
- `isLocalLiveSource()` (`app.js:119`) treats the **Demo Simulator** as a live source. Its telemetry is pushed to the server (`syncLoopTick`), which then sends real alerts and overwrites shared state.
- `SIM_GAS_LEAK` sends a real `EMERGENCY:ON` to the hardware.
- For `emergency` with normal gas, `maybe_auto_push_alarm` still says “High gas detected” (`server.py:239-241`), which is false.

**Fix:** trust the firmware’s `alarm` field only. Tag simulated and test traffic with `test:true` and label those notifications “TEST”. Make the message reflect the real cause (gas, heat, emergency, fault).

### H-06 — The displayed gas numbers are not measurements \[Static\]

- `ppm = (adc - baseline) * 1.45` is a linear fudge factor (`.ino:314-317`, `esp_bridge.py:120`, `app.js computeDerivedMetrics`). MQ sensors are **logarithmic** in Rs/R0, depend on the gas type, and need a per-sensor R0 calibration.
- `%LEL` is computed with two different divisors: **20,000** (`esp_bridge.py:121`, `server.py:442`, `app.js`) and **18,000** (`server.py:872`). The dashboard and the AI can therefore disagree about the same reading.
- The “Safety Score” is computed by two different formulas (`esp_bridge.py:130` and `app.js`).
- The “predictive” rate-of-rise exists only in the client. The firmware alarm ignores the slope, and the bridge’s `slope` is a per-packet delta that equals ADC/s only if packets arrive at exactly 1 Hz.

**Fix:** either implement a real Rs/R0 log-log curve for one named gas (LPG, for example), or relabel the metric as a **“Relative Gas Index”** and remove ppm and %LEL. Compute every derived value in one place and send it to all consumers. Compute slope from timestamps. Add a rate-of-rise trigger in the firmware if you want to claim prediction.

### H-07 — “Fire protection” is overstated \[Static\]

The DHT11 is specified for roughly 0-50 °C with about ±2 °C accuracy. The 45 °C alert sits at the top of its range, and a sensor in a fire is likely to fail (see C-03). There is no smoke, flame or CO sensor. Calling the system “Gas + Fire protection” in the UI, AI prompt and push text is an unsupported safety claim.

**Fix:** describe it as “high-temperature warning”, or add a real detector (flame sensor, MQ-2 smoke interpretation, or a certified smoke detector with a relay output). Add a clear disclaimer that this is not a certified life-safety device.

---

## 6. Medium Findings

| ID | Area | Finding | Evidence | Recommended fix |
| --- | --- | --- | --- | --- |
| M-01 | Firmware | The 1 Hz telemetry JSON is built with chained Arduino `String` concatenation (about 30 appends, then a second \~25-append BLE string). Repeated heap allocation fragments memory and causes crashes after days or weeks of uptime. | `.ino:665-716` \[Static\] | Use a fixed `char buf[512]` with `snprintf`, or ArduinoJson with a static document. |
| M-02 | Firmware | `loop()` has no delay or tick. It runs sensor reads (12 x 2 ms gas, 8 x 1 ms LDR) on every pass and blocks 20 ms inside the DHT start signal. The DHT read also disables interrupts for several milliseconds on the core that serves BLE. | `.ino:202-235`, `275-291`, `506-534` \[Static\] | Sample gas at a fixed 100-200 ms period with a non-blocking timer. Read the DHT in a separate task or at a lower rate. Use `vTaskDelay` so the CPU can idle. |
| M-03 | Firmware | The app uses 1,137,632 of 1,310,720 bytes (**86.8%**) of the default app partition. There is no OTA partition, so every firmware update needs a cable. No task watchdog is configured. | `firmware/*.bin`, `BUILD_FIRMWARE.bat` \[Static\] | Switch to a partition scheme with OTA, or drop Bluetooth Classic and unused BLE features. Enable `esp_task_wdt`. |
| M-04 | Firmware | Defaults disagree across layers: firmware starts at threshold 1500 and calibrates to `baseline + 550`, while the server, AI prompt and UI assume 1500 and show "Kitchen 1650 / Sleep 1100 / Away 1250" as fixed values that the next calibration overwrites. | `.ino:64-66`, `552`; `server.py:222`, `264-288` \[Static\] | Make the device the single source of truth and publish `thOn`/`thOff` in every packet (the BLE packet currently omits `thOff` and `ppm`). |
| M-05 | BLE | The compact packet is 168 bytes, but the comment says it is kept to 165 bytes or less. It only works if the central negotiates an MTU of 171 or more. Without that, notifications are truncated and the client reports `PARSE ERR`. There is no sequence number or timestamp, so stale values cannot be detected. | `.ino:661-717` \[Static\] | Add a version/sequence field, shrink keys further or split into two characteristics, and have the client reject truncated JSON explicitly. |
| M-06 | Bridge | `esp_bridge.py` opens **every** non-Bluetooth serial port it finds and toggles DTR/RTS, which can reset unrelated devices (3D printers, Arduinos, modems). When no valid packet arrives for 8 seconds it hard-resets the ESP32, which restarts the warm-up and the baseline auto-calibration (see C-04). `_peak` never resets, and `_paused_until` is read without the lock. | `esp_bridge.py:97-114`, `176-269` \[Static\] | Probe only ports whose VID/PID matches a known ESP32 bridge chip. Remember the verified port. Reset at most once per attempt and back off. |
| M-07 | WebSocket | The hand-written WebSocket server does not check `Origin`, silently drops continuation frames (opcode 0), accepts unmasked client frames, and uses non-daemon threads. The idle timeout is 90 seconds while a read-only viewer pings only when it is not a local source. | `server.py:98-125`, `596-678` \[Static\] | Use a maintained library (`websockets` or `aiohttp`) or add the missing RFC 6455 rules. Authenticate the handshake. |
| M-08 | Alerting | `maybe_auto_push_alarm` repeats a push every 20 seconds for the whole event, resets its cooldown the moment the reading dips below threshold (so a flapping sensor creates a burst), and sends no "all clear". It dereferences `gas`, `thresh` and `temp_c` without type checks, so `null` values raise `TypeError`. | `server.py:205-243` \[Static\] | Add escalation (first alert, reminder at 2 and 5 minutes), acknowledgement, an all-clear message and a debounce on clearing. Coerce and validate telemetry first. |
| M-09 | Packaging | The zip contains `__pycache__/*.pyc`, `Microsoft/Windows/PowerShell/ModuleAnalysisCache`, a 21.4 MB `.elf` and a 17.5 MB `.map` (39 MB of the 41.9 MB total). `BUILD_FIRMWARE.bat` needs a local `.arduino-cli` folder that is not included, so the build is not reproducible. There is no `requirements.txt`, README, license, `.gitignore` or tests. `firmware/manifest.json` always says version `1.0.0`. | zip listing, `BUILD_FIRMWARE.bat` \[Static\] | Ship only `merged.bin`. Add `requirements.txt` (`pyserial`, `cryptography`), a README and a one-command setup. Generate the version from the build. |
| M-10 | Deployment | `START_DASHBOARD.bat` kills **every** `cloudflared.exe` and every process listening on port 8080 without asking, starts `ollama serve` blind (the model `qwen2.5:3b` is never checked or pulled), and relies on Windows-only tools (`taskkill`, `netstat`, `clip`). The server also opens a browser window even when run headless. | `START_DASHBOARD.bat`, `server.py:955-958`, `run_cloudflare.py:46-50` \[Static\] | Check and report instead of killing. Run `ollama pull` on first start. Make the scripts cross-platform or document Windows as a requirement. |
| M-11 | Frontend | `app.js` is a 3,598-line global-state monolith with no modules and no tests. `esp-web-tools` is loaded from `unpkg.com` at a floating major version (`@10`) with no Subresource Integrity and no Content-Security-Policy. History rows are built with `innerHTML` and some fields (`r.adc`, `r.fan`) are not escaped, which is low risk today because the data comes from the user's own storage. | `index.html:15`, `app.js:1141` \[Static\] | Pin an exact version, vendor the script or add SRI. Add a strict CSP. Escape every interpolated value or build rows with `textContent`. Split `app.js` into modules (telemetry, transport, UI, AI, push, history). |
| M-12 | Service worker | `cache.addAll()` runs once at install and nothing is ever re-cached (no `cache.put`), so the offline copy is frozen until you bump `CACHE_NAME`. The server also sends `Cache-Control: no-store` on every asset, forcing about 270 KB of re-download per load. `notificationclick` ignores `data.url`. The `urgent` flag is never used. | `sw.js`, `server.py:583` \[Static\] | Use stale-while-revalidate for static assets and cache-bust with a build hash. Let the server cache static files with ETags and keep `no-store` only for `/api/*`. |

---

## 7. Low Findings, Hardware Review Items and Documentation Drift

### Low

- **L-01 — Accessibility and language.** `index.html` declares `lang="en"` while the UI and chat serve Arabic, and it has only 35 `aria-` attributes across 1,089 lines. Set `lang` and `dir` per message, label icon-only buttons, and check keyboard and screen-reader use of the controls (these are safety controls).
- **L-02 — Hard-coded identity.** `app.js:337` uses the alt text "Mohamed", and several defaults contain a personal name. Move these to a settings object.
- **L-03 — PWA manifest.** Icons are `purpose: any` only (no maskable icon), and `id` is `/?source=pwa`. Add a maskable icon and use `"/"` as the id.
- **L-04 — Logging.** The server uses `print` with no levels, no timestamps and no persistent log, so field failures cannot be diagnosed. Use `logging` with a rotating file.
- **L-05 — Clipboard and interrupts.** `run_cloudflare.py` does not terminate `cloudflared` on Ctrl+C, so it can be left running as an orphan process. Terminate the child process in `finally`.
- **L-06 — Local history.** The dashboard stores up to 3,000 samples in `localStorage` and re-parses them on every load. The history lives only in one browser, so a second device sees a different history. Move history to the server (SQLite) and expose a paged API.

### Hardware review items (cannot be proven from code)

- **R-01 — Power budget.** The ESP32, the MQ heater (about 150 mA at 5 V), the servo (stall current can exceed 500 mA), the relay coil and the buzzer share one 5 V supply in the documented design. Check for brown-outs when the servo and relay switch together, and add bulk capacitance and a separate servo supply if needed.
- **R-02 — Relay and mains.** The relay switches a fan. Confirm creepage and enclosure for any mains-voltage wiring, and add a flyback diode if the fan is DC and inductive. A mains fan near a gas sensor needs a sealed relay and a proper enclosure.
- **R-03 — MQ-sensor placement and response.** LPG is heavier than air and methane is lighter. Sensor height and airflow matter more than the threshold value. Measure real response time with a calibrated source before claiming "milliseconds".
- **R-04 — ADC non-linearity.** The ESP32 ADC is non-linear and saturates near 3.1 V with the default attenuation. Check that the 10 k / 20 k divider (about 3.33 V at 5 V) does not push a heavily loaded sensor into saturation, which would trigger the `GND_OPEN` label by mistake.

### Documentation drift

- The Arabic report's pinout table lists the MQ sensor, relay, servo, buzzer and status LED, but not the DHT11 (GPIO14) or the LDR (GPIO35) that the firmware, the AI prompt and the dashboard use.
- The reports describe the system as working "100% local without internet". In practice, Web Push (FCM or Apple), ntfy.sh, the Cloudflare tunnel and the `esp-web-tools` script from unpkg all need internet.
- "Responds within milliseconds" and "predictive alarm" are not measured or implemented in the firmware (see H-06).

---

## 8. What the Project Does Well

A fair audit also records what is already right. These parts should be kept:

- **Correct Web Push cryptography.** `webpush_native.py` implements the `aes128gcm` header, HKDF info strings, padding delimiter and the DER-to-raw ES256 signature conversion correctly, with no third-party push library.
- **Sound ADC and wiring choices.** Gas and LDR are on ADC1 pins (safe with BLE), and the 10 k / 20 k divider is the right ratio for 5 V to 3.3 V.
- **Thread-safe command path.** BLE writes go through a mutex-protected queue and are executed in `loop()`, not in the BLE callback.
- **Hysteresis and relay polarity.** Separate on/off thresholds for gas and heat, and relay polarity persisted in NVS with live flipping, are good field-tested ideas.
- **Defensive client parsing.** Telemetry parsing accepts both full and compact packets, falls back gracefully, and uses `escapeHtml` for chat content.
- **Clean build state.** The Python compiles, `app.js` passes `node --check`, and there are no duplicate element IDs.
- **Good product scope.** Offline fallback replies, bilingual Arabic and English support, voice mode and an installable PWA make this a strong demo.

---

## 9. Remediation Roadmap

| Phase | Timeframe | Goal | Items |
| --- | --- | --- | --- |
| **0 — Stop the bleeding** | Today (1-2 hours) | Close the remote-compromise paths | Rotate VAPID keys and delete `push_subscriptions.json` (C-01). Replace the ntfy topic with a random one (H-03). Serve only an allowlist of public files (C-01). Remove keys, `.pyc` and the `Microsoft/` folder from the package (M-09). |
| **1 — Make it fail loud** | 1-3 days | Safety logic you can defend | Add a sensor `FAULT` state, a latched heat alert and a heartbeat with an offline alert (C-03). Persist thresholds and baseline, cap thresholds, validate calibration (C-04). Command allowlist and alarm interlocks on the server and in the firmware (C-05, C-06). Token authentication and Origin checks (C-02). Harden request parsing and the push broadcaster (H-01, H-04). |
| **2 — Make it trustworthy** | 1-2 weeks | Honest numbers and reliable alerts | Real MQ calibration or a relabelled "Relative Gas Index" (H-06). One computation point for score and LEL. Stop simulated data reaching real alert channels (H-05). Stable named tunnel or Tailscale, `pushsubscriptionchange`, valid VAPID subject (H-02). Alert escalation, acknowledgement and all-clear (M-08). Non-blocking sensor loop and static buffers in the firmware (M-01, M-02). |
| **3 — Make it professional** | 2-4 weeks | Maintainability and independence | ESP32 Wi-Fi to MQTT or a push gateway so alerts do not depend on the PC. OTA firmware updates and watchdog (M-03). Split `app.js`, add unit tests for the parser, bridge and push code, add CI. README, `requirements.txt`, reproducible firmware build, SQLite history. Accessibility pass and a clear "not a certified life-safety device" disclaimer (H-07). |

---

## 10. Concrete Code Fixes

These are starting points. They are short on purpose and should be adapted to your code style.

### 10.1 Serve only public files (fixes C-01)

```python
PUBLIC_PATHS = {
    "/", "/index.html", "/app.js", "/styles.css", "/sw.js", "/manifest.json",
    "/icon-192.png", "/icon-512.png",
    "/firmware/manifest.json", "/firmware/merged.bin",
}

class HomeSaverHandler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path == "/ws" or path.startswith("/api/"):
            return self._route_dynamic(path)      # existing logic, now authenticated
        if path in PUBLIC_PATHS:
            return super().do_GET()
        self.send_error(404)
```

### 10.2 Authentication and safe body parsing (fixes C-02, H-04)

```python
import hmac, os
API_TOKEN = os.environ["HOMESAVER_TOKEN"]          # long random value, never in the repo

def _authorized(self):
    supplied = self.headers.get("X-HomeSaver-Token", "")
    return hmac.compare_digest(supplied, API_TOKEN)

def _read_json(self):
    try:
        n = int(self.headers.get("Content-Length", "0"))
    except ValueError:
        return None
    if not 0 <= n <= 65536:
        return None
    try:
        data = json.loads(self.rfile.read(n) or b"{}")
    except json.JSONDecodeError:
        return None
    return data if isinstance(data, dict) else None
```

For `/ws`, verify the token (for example from a one-time ticket obtained through an authenticated POST) and reject any `Origin` that is not your own host.

### 10.3 Command allowlist with alarm interlock (fixes C-05, C-06)

```python
SAFE = {"FAN:ON","FAN:AUTO","WINDOW:OPEN","WINDOW:AUTO","BUZZER:MUTE",
        "TEST_BUZZER","TEST_FAN","TEST_SERVO"}
GUARDED = {"FAN:OFF","WINDOW:CLOSE","RESET","EMERGENCY:OFF","CALIBRATE","BUZZER:OFF"}
THRESH_RE = re.compile(r"^THRESH:(\d{3,4})$")

def vet_command(cmd, tel):
    cmd = cmd.strip().upper()
    alarm = bool(tel.get("alarm") or tel.get("emergency"))
    m = THRESH_RE.match(cmd)
    if m:
        v = int(m.group(1))
        return cmd if 400 <= v <= 2500 and not alarm else None
    if cmd in SAFE or cmd == "EMERGENCY:ON":
        return cmd
    if cmd in GUARDED:
        return None if alarm else cmd      # during an alarm, require a physical or confirmed action
    return None                             # anything else is rejected
```

Apply the same rules inside `processCommand()` in the firmware so BLE and USB are protected equally.

### 10.4 Fail-loud firmware core (fixes C-03, C-04)

```cpp
bool gasFault = (gasAdc <= 5 || gasAdc >= 4090);
unsigned long lastValidDht = 0;

// heat alert: latch it and never clear it just because the sensor died
if (dhtOk) {
  lastValidDht = now;
  if (!heatAlert && tempC >= HEAT_ALERT_ON_C) heatAlert = true;
  else if (heatAlert && tempC <= HEAT_ALERT_OFF_C) heatAlert = false;
}
// if the DHT was fine and then goes dark while hot, keep the alert until acknowledged

alarmActive = gasAlarm || heatAlert;
faultActive = gasFault || (now - lastValidDht > 60000UL);   // distinct slow-beep + "equipment fault" push

// persist calibration and user thresholds
void saveCalibration() {
  prefs.begin("homesaver", false);
  prefs.putUShort("base", baselineAdc);
  prefs.putUShort("thOn", thresholdOn);
  prefs.putUShort("thOff", thresholdOff);
  prefs.end();
}
```

Also accept a new baseline only if the reading was stable (for example, spread under 40 ADC counts) for 60 seconds and is below a clean-air ceiling.

### 10.5 Robust push broadcaster (fixes H-01)

```python
ALLOWED_HOSTS = ("fcm.googleapis.com", "updates.push.services.mozilla.com",
                 "web.push.apple.com", "notify.windows.com")

def valid_subscription(sub):
    u = urllib.parse.urlparse(sub.get("endpoint", ""))
    if u.scheme != "https" or not any(u.hostname == h or u.hostname.endswith("." + h) for h in ALLOWED_HOSTS):
        return False
    try:
        return len(_b64u_decode(sub["keys"]["p256dh"])) == 65 and len(_b64u_decode(sub["keys"]["auth"])) >= 16
    except Exception:
        return False

def broadcast_web_push(title, body, urgent=True):
    for sub in load_subscriptions():
        try:
            send_web_push(sub, title, body, urgent)
        except Exception as exc:                  # one bad subscription must never stop the rest
            print(f"[WebPush] skipped one subscriber: {exc}", flush=True)
```

---

## 11. Acceptance Tests (use these to prove the fixes)

| # | Test | Pass condition |
| --- | --- | --- |
| 1 | `GET /vapid_keys.json`, `/server.py`, `/push_subscriptions.json` | All return 404 |
| 2 | `POST /api/sync/command` with no token | 401 |
| 3 | WebSocket connect with a foreign `Origin` | Refused |
| 4 | Send `Content-Length: abc` and a 10 MB body | 400 and 413, no thread exception |
| 5 | Unplug the gas sensor for 10 seconds | Distinct fault pattern and an "equipment fault" push |
| 6 | Unplug the DHT11 while the temperature is above the heat limit | Heat alert stays active |
| 7 | Unplug USB or stop the ESP32 for 30 seconds | "ESP32 offline" push is received |
| 8 | Ask the copilot "is there any danger?", "do not turn on the fan", "what is the fan condition" | No hardware command is sent |
| 9 | During an alarm, send `FAN:OFF`, `RESET`, `THRESH:3500` from chat, BLE and API | All refused |
| 10 | Add one malformed push subscription, then trigger an alarm | Every valid subscriber still receives the alert |
| 11 | Restart the tunnel | Phone alerts keep working without re-subscribing |
| 12 | Enable Demo Sim | No real push or ntfy is sent, or the message is clearly labelled TEST |
| 13 | Reboot the ESP32 | Calibration and thresholds are restored from NVS |

---

## 12. Appendix

### A. Sandbox test log (summary)

- Python compile: `server.py`, `esp_bridge.py`, `webpush_native.py`, `run_cloudflare.py` — OK. `node --check app.js` — OK.
- Static file exposure: HTTP 200 for `vapid_keys.json` (379 bytes), `push_subscriptions.json` (393 bytes), `ntfy_config.json`, `tunnel_config.txt`, `server.py` (45,707 bytes), the `.ino` sketch (23,155 bytes) and the compiled `.pyc`.
- Unauthenticated writes accepted: command queue, ntfy topic change, push subscription add, telemetry injection.
- Malformed `Content-Length: abc`: handler raised `ValueError` and the client received no response.
- Push broadcast with one invalid subscription: `broadcast_web_push` raised a base64 error.
- Intent parser: 22 phrases tested, with the misfires listed in C-05.
- BLE compact packet measured at 168 bytes. Firmware app partition use: 86.8%.

### B. File inventory by risk

| File | Role | Main findings |
| --- | --- | --- |
| `server.py` | HTTP, WebSocket, AI proxy, alerts | C-01, C-02, C-05, H-04, H-05, M-07, M-08 |
| `esp_bridge.py` | USB serial bridge | H-05, H-06, M-06 |
| `webpush_native.py` | Web Push sender | H-01, H-02 |
| `HomeSaver_ESP32_BLE.ino` | Firmware | C-03, C-04, C-06, H-06, M-01 to M-05 |
| `app.js` | Dashboard logic | C-05, H-05, H-06, M-11, L-02, L-06 |
| `sw.js` | Service worker | H-02, M-12 |
| `vapid_keys.json`, `push_subscriptions.json`, `ntfy_config.json`, `tunnel_config.txt` | Secrets and config | C-01, H-03 |
| `START_DASHBOARD.bat`, `BUILD_FIRMWARE.bat`, `run_cloudflare.py` | Deployment | H-02, M-09, M-10, L-05 |
| Reports and overview (HTML/PDF) | Documentation | Documentation drift, H-07 |

### C. Disclaimer

This report is a code and behaviour review of the files provided. It is not a certification and does not replace field testing on the real hardware. A system that controls ventilation and reports gas or heat alarms should be described as a prototype or an assistive monitor unless it is independently certified.
