/* =====================================================================
   HomeSaver AI — Smart Gas Safety Dashboard Controller
   - Zero-when-disconnected real telemetry (ESP32 BLE + USB Web Serial)
   - Exhaust Fan + Servo Motor Fan Window Shutter (AUTO synced)
   - Ultra-simple Popup AI Window (Chat + In-Chat Live Charts + Voice Call)
   - Custom Profile Photo Upload (saved locally)
   ===================================================================== */

const BLE_SERVICE_UUID = "4fafc201-1fb5-459e-8fcc-c5c9c331914b";
const BLE_TELEMETRY_UUID = "beb5483e-36e1-4688-b7f5-ea07361b26a8";
const BLE_COMMAND_UUID = "1c95d5e3-d8f7-413a-bf3d-7a2e5d7be87e";

const PROFILES = {
  kitchen: { label: "Kitchen", thresh: 1650 },
  sleep: { label: "Night Sleep", thresh: 1100 },
  away: { label: "Away Guard", thresh: 1250 },
};

const STORAGE_SESSIONS = "homesaver_ai_sessions_v3";
const STORAGE_HISTORY = "homesaver_gas_history_v2";
const STORAGE_AVATAR = "homesaver_user_avatar_v1";
const STORAGE_NTFY = "homesaver_ntfy_topic_v1";

const state = {
  bleDevice: null,
  bleCmdChar: null,
  bleConnected: false,
  bleManualDisconnect: false,

  usbPort: null,
  usbWriter: null,
  usbReader: null,
  usbConnected: false,
  usbHealthTimer: null,
  lastPacketAt: 0,

  remoteSynced: false,
  remoteSource: "",
  ws: null,
  wsConnected: false,
  wsPeers: 1,
  wsReconnectTimer: null,
  wakeLock: null,
  ntfyTopic: "",
  deferredInstallPrompt: null,
  alertDismissedUntil: 0,
  lastNotifAt: 0,
  lastNtfyAt: 0,
  lanUrl: "",
  weather: null,
  weatherGreeting: null,

  simEnabled: false,
  simTarget: 420,
  simSpike: 0,
  liveDemoActive: false,
  liveDemoLevel: 0,
  autoGuard: true,
  webBeep: true,
  activeProfile: "kitchen",

  // Real telemetry (0 when ESP32 disconnected)
  gas: 0,
  base: 0,
  thresh: 1500,
  thOff: 1300,
  seq: 0,
  ppm: 0,
  lel: 0,
  slope: 0,
  peak: 0,
  safetyScore: 0,
  fanMode: "AUTO",
  fanOn: false,
  relayLow: true,
  windowMode: "AUTO",
  windowOpen: false,
  buzzerOn: false,
  buzzerMuted: false,
  emergency: false,
  alarm: false,
  preAlarm: false,
  fault: false,
  alertAcked: false,
  tempC: 0,
  humidity: 0,
  dhtOk: false,
  lightPct: 0,
  lightState: "Dark",
  lightRaw: 0,
  heatAlert: false,
  warmingUp: false,
  gasHealth: "OK",
  dhtHealth: "DISCONNECTED",
  ldrHealth: "OK",

  streamPoints: Array(44).fill(0),
  history: [],
  logs: [],
  lastHistorySave: 0,

  aiOnline: false,
  aiMode: "chat",
  sessions: [],
  activeSessionId: null,
};

const callState = {
  active: false,
  pillOpen: false,
  phase: "IDLE",
  lang: "ar-EG",
  ttsEnabled: true,
  recognition: null,
  restartTimer: null,
  ttsWatchdog: null,
  speakGen: 0,
  voices: [],
  currentAudio: null,
  currentAudioUrl: null,
  micStream: null,
  audioCtx: null,
  micAnalyser: null,
  ttsAnalyser: null,
  rafId: null,
  smoothLevel: 0,
  bargeHits: 0,
  speakStartedAt: 0,
};

let audioCtx = null;
let lastBeepAt = 0;

/* ==================== HELPERS ==================== */
const $ = (id) => document.getElementById(id);
const apiFetch = (url, opts) => (window.HomeSaverAuth ? window.HomeSaverAuth.authFetch(url, opts) : fetch(url, opts));

function getUserName() {
  try {
    return (localStorage.getItem("homesaver_user_name") || "HomeSaver User").trim() || "HomeSaver User";
  } catch (_) {
    return "HomeSaver User";
  }
}

function isLocalLiveSource() {
  // Demo Sim is isolated locally and NEVER pushed as live hardware telemetry (fixes H-05)
  return state.bleConnected || state.usbConnected;
}

function isLiveSource() {
  return isLocalLiveSource() || state.simEnabled || state.remoteSynced;
}

function activeSourceLabel() {
  if (state.bleConnected) return "ESP32 BLE";
  if (state.usbConnected) return "ESP32 USB";
  if (state.simEnabled) return "Demo Sim";
  if (state.remoteSynced) return `Phone Sync (${state.remoteSource || "PC"})`;
  return "Disconnected";
}

function nowTime() {
  return new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function logEvent(tag, msg) {
  const entry = { time: nowTime(), tag, msg };
  state.logs.unshift(entry);
  if (state.logs.length > 40) state.logs.pop();
  renderLogs();
  appendTerminal(`[${entry.time}] [${tag}] ${msg}`);
}

function appendTerminal(line) {
  const term = $("bleTerminal");
  if (!term) return;
  const div = document.createElement("div");
  div.textContent = line;
  term.appendChild(div);
  while (term.children.length > 120) term.removeChild(term.firstChild);
  term.scrollTop = term.scrollHeight;
}

function renderLogs() {
  const box = $("homeLogList");
  if (!box) return;
  box.innerHTML = "";
  if (!state.logs.length) {
    box.innerHTML = '<div class="log-item"><span>Waiting for ESP32 connection or activity...</span><span class="log-tag">IDLE</span></div>';
    return;
  }
  state.logs.slice(0, 12).forEach((l) => {
    const cls = l.tag === "AI" ? "ai" : l.tag === "BLE" || l.tag === "USB" ? "ble" : l.tag === "ALARM" ? "alarm" : "";
    const row = document.createElement("div");
    row.className = "log-item";
    row.innerHTML = `<span>${escapeHtml(l.msg)}</span><span class="log-tag ${cls}">${escapeHtml(l.tag)} • ${l.time}</span>`;
    box.appendChild(row);
  });
}

function unlockAudio() {
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
  } catch (_) {}
}

function playWebBeep(freq = 920, dur = 0.14) {
  if (!state.webBeep) return;
  const now = Date.now();
  if (now - lastBeepAt < 620) return;
  lastBeepAt = now;
  try {
    unlockAudio();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = "triangle";
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.18, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + dur);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + dur);
  } catch (_) {}
}

function playEmergencySirenPulse() {
  if (!state.webBeep) return;
  const now = Date.now();
  if (now - lastBeepAt < 760) return;
  lastBeepAt = now;
  try {
    unlockAudio();
    const t0 = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(880, t0);
    osc.frequency.linearRampToValueAtTime(1420, t0 + 0.28);
    osc.frequency.linearRampToValueAtTime(860, t0 + 0.58);
    gain.gain.setValueAtTime(0.001, t0);
    gain.gain.linearRampToValueAtTime(0.32, t0 + 0.04);
    gain.gain.setValueAtTime(0.30, t0 + 0.52);
    gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.62);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start(t0);
    osc.stop(t0 + 0.64);
  } catch (_) {}
}

function sendNativePhoneNotification(title, body, isTest = false) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const opts = {
    body,
    icon: "/icon-192.png?v=7",
    badge: "/badge-96.png?v=7",
    image: isTest ? "/notif-banner-test.png?v=7" : "/notif-banner-alert.png?v=7",
    vibrate: [600, 140, 600, 140, 900],
    tag: isTest ? `homesaver-test-${Date.now()}` : "homesaver-gas-alarm",
    renotify: true,
    requireInteraction: true,
  };
  if (navigator.serviceWorker && navigator.serviceWorker.ready) {
    navigator.serviceWorker.ready.then((reg) => reg.showNotification(title, opts)).catch(() => {
      try { new Notification(title, opts); } catch (_) {}
    });
  } else {
    try { new Notification(title, opts); } catch (_) {}
  }
}

async function sendNtfyBackgroundAlert(title, message, isTest = false) {
  const topic = (state.ntfyTopic || "").trim();
  if (!topic) return false;
  const now = Date.now();
  if (!isTest && now - state.lastNtfyAt < 25000) return false;
  state.lastNtfyAt = now;
  try {
    const res = await apiFetch("/api/notify/ntfy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ topic, title, message, priority: "urgent" }),
    });
    const data = await res.json();
    return Boolean(data.ok);
  } catch (_) {
    return false;
  }
}

function triggerStrongPhoneAlert(isTest = false) {
  playEmergencySirenPulse();
  if (isTest) {
    setTimeout(() => playEmergencySirenPulse(), 750);
    setTimeout(() => playEmergencySirenPulse(), 1500);
  }
  if (navigator.vibrate) {
    try { navigator.vibrate([500, 150, 500, 150, 750]); } catch (_) {}
  }

  const now = Date.now();
  const adcVal = isTest ? Math.max(1850, Math.round(state.gas)) : Math.round(state.gas);
  const ppmVal = isTest ? Math.max(680, state.ppm) : state.ppm;

  const isHeatOnly = !isTest && state.heatAlert && state.gas < state.thresh;
  if (isTest || now > state.alertDismissedUntil) {
    const ov = $("emergencyAlertOverlay");
    if (ov) {
      const titleEl = ov.querySelector(".emergency-title");
      if (titleEl) titleEl.textContent = isHeatOnly ? "HIGH HEAT / FIRE ALERT" : "GAS LEAK ALERT";
      $("emergGasVal").textContent = isHeatOnly ? `${Number(state.tempC).toFixed(1)}°C` : `${adcVal} ADC`;
      $("emergGasSub").textContent = isTest
        ? "Test alert active — dual-tone siren, vibration, and mobile alarm screen verified."
        : isHeatOnly
          ? `Dangerous temperature (${Number(state.tempC).toFixed(1)}°C) detected on DHT11. Check for fire or overheating immediately.`
          : `Detected ~${ppmVal} ppm (${state.lel.toFixed(1)}% LEL). Open window, run fan, and check gas source immediately.`;
      ov.classList.add("open");
    }
  }

  if (isTest || now - state.lastNotifAt >= 12000) {
    state.lastNotifAt = now;
    const title = isTest
      ? "HomeSaver AI — Test Alarm"
      : isHeatOnly
        ? `HIGH HEAT ALERT (${Number(state.tempC).toFixed(1)}°C)`
        : `GAS LEAK ALERT (${adcVal} ADC)`;
    const body = isTest
      ? "Phone notifications and siren are working properly."
      : isHeatOnly
        ? `Danger! Room temperature reached ${Number(state.tempC).toFixed(1)}°C. Check for fire or overheating immediately.`
        : `Danger! Gas reached ${adcVal} ADC (~${ppmVal} ppm). Fan & Window protection triggered.`;
    sendNativePhoneNotification(title, body);
    if (!isTest && state.ntfyTopic) sendNtfyBackgroundAlert(title, body, false);
  }
}

function hideEmergencyOverlay(snoozeMs = 20000) {
  const ov = $("emergencyAlertOverlay");
  if (ov) ov.classList.remove("open");
  state.alertDismissedUntil = Date.now() + snoozeMs;
  if (navigator.vibrate) { try { navigator.vibrate(0); } catch (_) {} }
}

/* ==================== CUSTOM USER PROFILE PHOTO ==================== */
function loadAvatar() {
  try {
    const saved = localStorage.getItem(STORAGE_AVATAR);
    if (saved) renderAvatar(saved);
  } catch (_) {}
}

function renderAvatar(dataUrl) {
  const box = $("userAvatar");
  if (!box) return;
  const safeDataUrl = typeof dataUrl === "string" && /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(dataUrl) ? dataUrl : "";
  if (safeDataUrl) {
    box.textContent = "";
    const img = document.createElement("img");
    img.src = safeDataUrl;
    img.alt = getUserName();
    box.appendChild(img);
  } else {
    box.textContent = (getUserName()[0] || "H").toUpperCase();
  }
}

/* ==================== NAVIGATION & POPUP AI WINDOW ==================== */
function openAiWindow(mode = "chat") {
  const modal = $("aiWindowModal");
  if (modal) modal.classList.add("open");
  setAiWindowMode(mode);
  renderSessions();
  renderActiveChat();
  setTimeout(() => {
    const inp = $("chatInput");
    if (mode === "chat" && inp) inp.focus();
  }, 80);
}

function closeAiWindow() {
  const modal = $("aiWindowModal");
  if (modal) modal.classList.remove("open");
  if (callState.active) stopVoiceCall(false);
}

function updateMobileDockIndicator(viewId) {
  const ind = $("mNavIndicator");
  const dock = $("mobileDock");
  if (!ind || !dock) return;
  const btn = dock.querySelector(`.m-nav-btn[data-view="${viewId}"]`) || dock.querySelector(".m-nav-btn.active");
  if (!btn || btn.classList.contains("m-nav-center")) return;
  const w = btn.offsetWidth;
  const x = btn.offsetLeft;
  if (w > 0) {
    ind.style.width = `${w}px`;
    ind.style.transform = `translateX(${x}px)`;
  }
}

const VALID_VIEWS = ["view-home", "view-ble", "view-logs", "view-guide"];

function switchView(viewId, opts = {}) {
  if (!opts.silent && navigator.vibrate) { try { navigator.vibrate(10); } catch (_) {} }
  if (viewId === "view-copilot") {
    toggleVoicePill();
    return;
  }
  if (!VALID_VIEWS.includes(viewId)) viewId = "view-home";
  closeAiWindow();
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === viewId));
  document.querySelectorAll(".nav-btn, .m-nav-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === viewId);
  });
  updateMobileDockIndicator(viewId);

  // Persist active tab so page refresh never kicks the user back to Home
  try {
    sessionStorage.setItem("homesaver_active_view", viewId);
    localStorage.setItem("homesaver_last_view", viewId);
    if (window.location.hash !== "#" + viewId) {
      window.history.replaceState(null, "", window.location.pathname + window.location.search + "#" + viewId);
    }
  } catch (_) {}

  if (viewId === "view-logs") {
    renderHistoryView();
  } else if (viewId === "view-home") {
    drawHeroWave();
    drawStreamChart("gasChart", state.streamPoints);
  }
}

// Smart Android & Mobile Back-Stack Handler:
// 1) Close open overlays/modals -> 2) Exit Settings sub-panel -> 3) Return to Home -> 4) Signal 'home' for double-back exit
window.__homesaverHandleBack = function () {
  try {
    const openOverlays = [
      ["aiWindowOverlay", () => closeAiWindow()],
      ["phoneModalOverlay", () => { const el = $("phoneModalOverlay"); if (el) el.classList.remove("open"); }],
      ["weatherModalOverlay", () => { const el = $("weatherModalOverlay"); if (el) el.classList.remove("open"); }],
      ["emergencyOverlay", () => { const el = $("emergencyOverlay"); if (el) el.classList.remove("open"); }],
    ];
    for (const [id, closer] of openOverlays) {
      const el = $(id);
      if (el && (el.classList.contains("open") || el.classList.contains("show"))) {
        closer();
        return "handled";
      }
    }
    const vp = $("voicePill");
    if (vp && vp.classList.contains("show")) {
      if (typeof closeVoicePill === "function") closeVoicePill();
      else vp.classList.remove("show");
      return "handled";
    }
    const activeView = document.querySelector(".view.active");
    const activeId = activeView ? activeView.id : "view-home";
    if (activeId === "view-ble") {
      const sub = $("settingsSubView");
      if (sub && sub.style.display !== "none" && typeof window.__homesaverCloseSettingsSub === "function") {
        window.__homesaverCloseSettingsSub();
        return "handled";
      }
    }
    if (activeId !== "view-home") {
      switchView("view-home");
      return "handled";
    }
  } catch (_) {}
  return "home";
};

/* ==================== ESP32 COMMAND DISPATCH ==================== */
function isSafetyCriticalDuringAlarm(cmd) {
  const base = cmd.startsWith("CONFIRM:") ? cmd.slice(8) : cmd;
  return (["FAN:OFF", "WINDOW:CLOSE", "BUZZER:OFF", "RESET", "EMERGENCY:OFF", "CALIBRATE"].includes(base) || base.startsWith("THRESH:"));
}

async function sendCommand(cmd) {
  const rawTrim = String(cmd || "").trim();
  const isWifiCmd = rawTrim.slice(0, 5).toUpperCase() === "WIFI:";
  let clean = isWifiCmd ? ("WIFI:" + rawTrim.slice(5)) : rawTrim.toUpperCase();
  const logSafe = isWifiCmd ? (`WIFI:${(rawTrim.slice(5).split("|")[0] || "").trim()}|***`) : clean;
  if (!clean || clean === "SHOW_CHART") return;

  let confirmed = !isWifiCmd && clean.startsWith("CONFIRM:");
  if (!isWifiCmd && (state.alarm || state.emergency) && isSafetyCriticalDuringAlarm(clean) && !confirmed) {
    const ok = window.confirm(
      `SAFETY INTERLOCK ACTIVE: An alarm or emergency is currently active.\n\nAre you sure the area is safe and you want to execute "${clean}"?`
    );
    if (!ok) {
      logEvent("SAFETY", `Cancelled ${clean} during active alarm`);
      return;
    }
    confirmed = true;
    clean = `CONFIRM:${clean}`;
  }

  if (state.bleConnected && state.bleCmdChar) {
    try {
      await state.bleCmdChar.writeValue(new TextEncoder().encode(clean));
      logEvent("BLE", `Sent: ${logSafe}`);
    } catch (e) {
      logEvent("BLE", `Write failed: ${e.message}`);
    }
  } else if (state.usbConnected && state.usbWriter) {
    try {
      await state.usbWriter.write(new TextEncoder().encode(clean + "\n"));
      logEvent("USB", `Sent: ${logSafe}`);
    } catch (e) {
      logEvent("USB", `Serial write failed: ${e.message}`);
    }
  } else if (state.remoteSynced) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      try {
        state.ws.send(JSON.stringify({ type: "command", cmd: clean, confirmed }));
        logEvent("WS", `Instant command: ${clean}`);
        announceHeroCommand(clean);
        return;
      } catch (_) {}
    }
    try {
      const res = await apiFetch("/api/sync/command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cmd: clean, confirmed }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        logEvent("SAFETY", `Rejected ${clean}: ${errData.error || res.status}`);
        return;
      }
      logEvent("SYNC", `Sent to PC: ${clean}`);
      announceHeroCommand(clean);
    } catch (_) {}
  } else if (state.simEnabled) {
    applyLocalCommand(clean.startsWith("CONFIRM:") ? clean.slice(8) : clean);
  } else {
    logEvent("INFO", `ESP32 offline — cannot execute ${clean}`);
    typeHeroMessage("ESP32 is not connected — connect via Bluetooth or USB in Settings & Hub (or enable Demo Sim).", true, false);
    return;
  }
  announceHeroCommand(clean);
}

function applyLocalCommand(cmd) {
  if (cmd === "FAN:ON") { state.fanMode = "ON"; state.fanOn = true; if (state.windowMode === "AUTO") state.windowOpen = true; }
  else if (cmd === "FAN:OFF") { state.fanMode = "OFF"; state.fanOn = false; if (state.windowMode === "AUTO" && !state.alarm) state.windowOpen = false; }
  else if (cmd === "FAN:AUTO") { state.fanMode = "AUTO"; }
  else if (cmd === "WINDOW:OPEN") { state.windowMode = "OPEN"; state.windowOpen = true; }
  else if (cmd === "WINDOW:CLOSE") { state.windowMode = "CLOSE"; state.windowOpen = false; }
  else if (cmd === "WINDOW:AUTO") { state.windowMode = "AUTO"; state.windowOpen = state.alarm || state.fanOn; }
  else if (cmd.startsWith("SERVO:")) {
    const ang = Math.max(0, Math.min(180, parseInt(cmd.split(":")[1], 10) || 0));
    state.windowMode = "CUSTOM";
    state.windowOpen = ang > 15;
  }
  else if (cmd === "BUZZER:ON") { state.buzzerMuted = false; state.buzzerOn = true; playWebBeep(1100, 0.22); }
  else if (cmd === "BUZZER:OFF") { state.buzzerMuted = false; state.buzzerOn = false; }
  else if (cmd === "BUZZER:MUTE" || cmd === "MUTE") { state.buzzerMuted = true; state.buzzerOn = false; }
  else if (cmd === "ACK_ALARM") { state.buzzerMuted = true; state.buzzerOn = false; }
  else if (cmd === "RELAY:FLIP") { state.relayLow = !state.relayLow; }
  else if (cmd === "RELAY:LOW") { state.relayLow = true; }
  else if (cmd === "RELAY:HIGH") { state.relayLow = false; }
  else if (cmd === "BUZZER:TEST" || cmd === "TEST_BEEP" || cmd === "TEST_BUZZER") { playWebBeep(1100, 0.22); }
  else if (cmd === "TEST_FAN") { state.fanOn = true; setTimeout(() => { if (!state.alarm && state.fanMode !== "ON") { state.fanOn = false; updateUI(); } }, 2000); }
  else if (cmd === "TEST_SERVO") { state.windowOpen = true; setTimeout(() => { if (!state.alarm && state.windowMode !== "OPEN") { state.windowOpen = false; updateUI(); } }, 1500); }
  else if (cmd === "HARDWARE_TEST") { playWebBeep(1100, 0.22); state.fanOn = true; state.windowOpen = true; setTimeout(() => { if (!state.alarm && state.fanMode !== "ON") state.fanOn = false; if (!state.alarm && state.windowMode !== "OPEN") state.windowOpen = false; updateUI(); }, 2500); }
  else if (cmd === "EMERGENCY:ON" || cmd === "EMERGENCY") { state.emergency = true; state.fanMode = "ON"; state.fanOn = true; state.windowMode = "OPEN"; state.windowOpen = true; state.buzzerOn = true; }
  else if (cmd === "EMERGENCY:OFF") { state.emergency = false; state.fanMode = "AUTO"; state.windowMode = "AUTO"; state.buzzerOn = false; }
  else if (cmd === "CALIBRATE") { state.base = isLiveSource() ? Math.round(state.gas) : 0; }
  else if (cmd === "RESET") { state.emergency = false; state.heatAlert = false; state.preAlarm = false; state.buzzerMuted = false; state.buzzerOn = false; state.fanMode = "AUTO"; state.windowMode = "AUTO"; state.peak = isLiveSource() ? state.gas : 0; }
  else if (cmd.startsWith("THRESH:")) {
    const v = parseInt(cmd.split(":")[1], 10);
    if (!Number.isNaN(v)) {
      state.thresh = Math.max(400, Math.min(2500, v));
      state.thOff = Math.max(300, state.thresh - 200);
      if ($("threshSlider")) $("threshSlider").value = state.thresh;
      if ($("sliderThreshLabel")) $("sliderThreshLabel").textContent = state.thresh;
    }
  }
  logEvent(state.simEnabled ? "SIM" : "SYS", `Applied: ${cmd}`);
  updateUI();
}

/* ==================== WEB BLUETOOTH ==================== */
function setSmartStatus(badgeText, hintText, fixLabel = null, fixHandler = null) {
  const badge = $("hubLinkBadge");
  const hint = $("smartConnectHint");
  const fixBtn = $("smartFixActionBtn");
  if (badge && badgeText) badge.textContent = badgeText;
  if (hint && hintText) hint.textContent = hintText;
  if (fixBtn) {
    if (fixLabel && fixHandler) {
      fixBtn.textContent = fixLabel;
      fixBtn.onclick = fixHandler;
      fixBtn.style.display = "inline-flex";
    } else {
      fixBtn.style.display = "none";
      fixBtn.onclick = null;
    }
  }
}

function highlightFirmwareCard() {
  const card = $("firmwareInstallerCard");
  if (!card) return;
  card.classList.add("panel-highlight");
  card.scrollIntoView({ behavior: "smooth", block: "nearest" });
  setTimeout(() => card.classList.remove("panel-highlight"), 3200);
}

async function connectBleDevice(device) {
  const server = await device.gatt.connect();
  const service = await server.getPrimaryService(BLE_SERVICE_UUID);
  const telemChar = await service.getCharacteristic(BLE_TELEMETRY_UUID);
  state.bleCmdChar = await service.getCharacteristic(BLE_COMMAND_UUID);

  await telemChar.startNotifications();
  telemChar.addEventListener("characteristicvaluechanged", (ev) => {
    handleTelemetryPacket(new TextDecoder().decode(ev.target.value));
  });

  state.bleConnected = true;
  state.bleManualDisconnect = false;
  state.simEnabled = false;
  logEvent("BLE", `Connected to ${device.name || "HomeSaver-ESP32"}`);
  setSmartStatus("BLE Live", `Connected wirelessly to ${device.name || "HomeSaver-ESP32"} — streaming live telemetry.`);
  updateUI();
}

async function toggleBluetooth() {
  if (state.bleConnected && state.bleDevice) {
    state.bleManualDisconnect = true;
    state.bleDevice.gatt.disconnect();
    return;
  }
  if (!navigator.bluetooth) {
    logEvent("BLE", "Web Bluetooth requires Chrome or Edge on localhost/HTTPS.");
    setSmartStatus("Unsupported", "Web Bluetooth requires Chrome or Edge over HTTPS or localhost.");
    return;
  }
  try {
    logEvent("BLE", "Scanning for HomeSaver-ESP32...");
    setSmartStatus("Scanning...", "Select HomeSaver-ESP32 in the Bluetooth popup.");
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: "HomeSaver" }, { services: [BLE_SERVICE_UUID] }],
      optionalServices: [BLE_SERVICE_UUID],
    });
    state.bleDevice = device;
    device.addEventListener("gattserverdisconnected", onBleDisconnected);
    await connectBleDevice(device);
  } catch (e) {
    if (e.name !== "NotFoundError") {
      logEvent("BLE", `Connect error: ${e.message}`);
      setSmartStatus("BLE Error", `Bluetooth issue: ${e.message}. Make sure ESP32 is powered on and nearby.`);
    }
  }
}

function onBleDisconnected() {
  state.bleConnected = false;
  state.bleCmdChar = null;
  logEvent("BLE", "ESP32 Bluetooth disconnected");
  if (!isLiveSource()) resetToZero();
  updateUI();
  if (!state.bleManualDisconnect && state.bleDevice && !state.usbConnected) {
    setSmartStatus("Reconnecting", "Bluetooth link dropped — attempting automatic reconnect...");
    setTimeout(async () => {
      if (state.bleConnected || state.usbConnected || !state.bleDevice) return;
      try {
        await connectBleDevice(state.bleDevice);
        logEvent("BLE", "Auto-reconnected to ESP32");
      } catch (_) {
        setSmartStatus("Disconnected", "ESP32 Bluetooth disconnected. Click Smart Auto-Connect to reconnect.");
      }
    }, 2000);
  }
}

/* ==================== USB WEB SERIAL (SELF-HEALING) ==================== */
async function disconnectUsbSerial(silent = false) {
  if (state.usbHealthTimer) {
    clearTimeout(state.usbHealthTimer);
    state.usbHealthTimer = null;
  }
  try {
    if (state.usbReader) await state.usbReader.cancel();
  } catch (_) {}
  try {
    if (state.usbWriter) state.usbWriter.releaseLock();
  } catch (_) {}
  try {
    if (state.usbPort) await state.usbPort.close();
  } catch (_) {}
  state.usbConnected = false;
  state.usbPort = null;
  state.usbWriter = null;
  state.usbReader = null;
  if (!silent) {
    logEvent("USB", "USB Serial disconnected");
    if (!isLiveSource()) resetToZero();
    updateUI();
  }
}

async function resetEsp32ViaSerial(port) {
  if (!port || typeof port.setSignals !== "function") return;
  try {
    await port.setSignals({ dataTerminalReady: false, requestToSend: true });
    await new Promise((r) => setTimeout(r, 120));
    await port.setSignals({ dataTerminalReady: false, requestToSend: false });
    logEvent("USB", "Auto-healer: sent soft reset pulse to ESP32");
  } catch (_) {}
}

function verifyUsbTelemetryHealth(port, connectTs) {
  if (state.usbHealthTimer) clearTimeout(state.usbHealthTimer);
  state.usbHealthTimer = setTimeout(async () => {
    if (!state.usbConnected || state.usbPort !== port) return;
    if (state.lastPacketAt >= connectTs) return;
    setSmartStatus("Auto-Fixing", "ESP32 connected on USB but silent — sending automatic soft reset...");
    await resetEsp32ViaSerial(port);
    state.usbHealthTimer = setTimeout(async () => {
      if (!state.usbConnected || state.usbPort !== port) return;
      if (state.lastPacketAt >= connectTs) return;
      logEvent("USB", "No HomeSaver telemetry received — releasing port for 1-Click Firmware Installer");
      await disconnectUsbSerial(false);
      highlightFirmwareCard();
      setSmartStatus(
        "Needs Firmware",
        "ESP32 responded on USB, but HomeSaver firmware is missing or outdated. Port released automatically — click Install Firmware Now.",
        "Install Firmware Now",
        () => {
          highlightFirmwareCard();
          const btn = document.querySelector("#espFirmwareInstallBtn button[slot='activate']");
          if (btn) btn.click();
        }
      );
    }, 3500);
  }, 3500);
}

async function openUsbPort(port) {
  try {
    await port.open({ baudRate: 115200 });
  } catch (e) {
    if (e.name === "InvalidStateError") {
      try { await port.close(); } catch (_) {}
      await new Promise((r) => setTimeout(r, 180));
      await port.open({ baudRate: 115200 });
    } else {
      throw e;
    }
  }
  const connectTs = Date.now();
  state.usbPort = port;
  state.usbWriter = port.writable.getWriter();
  state.usbConnected = true;
  state.simEnabled = false;
  logEvent("USB", "Connected via USB Serial (115200 baud)");
  setSmartStatus("Verifying...", "USB port opened at 115200 baud — verifying live ESP32 telemetry...");
  updateUI();
  readUsbLoop(port);
  verifyUsbTelemetryHealth(port, connectTs);
  return true;
}

async function toggleUsbSerial() {
  if (state.usbConnected) {
    await disconnectUsbSerial(false);
    setSmartStatus("Ready", "USB disconnected. Click Smart Auto-Connect anytime to reconnect.");
    return;
  }
  if (!("serial" in navigator)) {
    setSmartStatus("No USB API", "USB Serial requires Desktop Chrome or Edge. Use BLE on mobile.");
    return;
  }
  try {
    const port = await navigator.serial.requestPort();
    await openUsbPort(port);
  } catch (e) {
    if (e.name === "NotFoundError") {
      highlightFirmwareCard();
      setSmartStatus(
        "No Port Selected",
        "No USB COM port selected. If ESP32 did not appear, install the CP2102 or CH340 driver below, or connect wirelessly via BLE.",
        navigator.bluetooth ? "Try Wireless BLE" : null,
        navigator.bluetooth ? () => toggleBluetooth() : null
      );
    } else if (e.name === "NetworkError") {
      logEvent("USB", "Port busy (in use by another app or tab)");
      setSmartStatus(
        "Port Busy",
        "COM port is busy in another app or tab. Close Arduino IDE / Serial Monitor or other HomeSaver tabs, then click Smart Auto-Connect again."
      );
    } else {
      logEvent("USB", `Serial error: ${e.message}`);
      setSmartStatus("USB Error", `USB connection failed: ${e.message}`);
    }
  }
}

async function readUsbLoop(port) {
  const decoder = new TextDecoderStream();
  port.readable.pipeTo(decoder.writable).catch(() => {});
  const reader = decoder.readable.getReader();
  state.usbReader = reader;
  let buffer = "";
  try {
    while (state.usbConnected) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      lines.forEach((line) => handleTelemetryPacket(line.trim()));
    }
  } catch (_) {
    if (state.usbConnected && state.usbPort === port) {
      await disconnectUsbSerial(false);
      setSmartStatus("Unplugged", "ESP32 USB cable was disconnected. Plug it back in to auto-reconnect.");
    }
  }
}

async function runSmartConnect() {
  if (!window.isSecureContext) {
    setSmartStatus("HTTPS Needed", "USB and Bluetooth require HTTPS or localhost. Open the Cloudflare HTTPS link or http://localhost:8080.");
    return;
  }
  if (!navigator.serial && !navigator.bluetooth) {
    setSmartStatus("Unsupported", "This browser does not support USB or Bluetooth. Open this link in Desktop Chrome or Edge (or Android Chrome for BLE).");
    return;
  }
  if (state.bleConnected || state.usbConnected) {
    const age = Date.now() - (state.lastPacketAt || 0);
    if (state.usbConnected && state.usbPort && age > 8000) {
      setSmartStatus("Auto-Fixing", "ESP32 stream paused — sending automatic soft reset...");
      await resetEsp32ViaSerial(state.usbPort);
      verifyUsbTelemetryHealth(state.usbPort, Date.now());
      return;
    }
    setSmartStatus("Live & Healthy", `Already connected and streaming live via ${activeSourceLabel()}.`);
    return;
  }

  setSmartStatus("Scanning...", "Checking server USB bridge and paired ESP32 ports automatically...");

  try {
    const sr = await apiFetch("/api/serial/status");
    if (sr.ok) {
      const sd = await sr.json();
      if (sd && sd.connected) {
        setSmartStatus("Live & Healthy", `Connected automatically via Server USB Bridge (${sd.port || "COM"}). No manual browser pairing needed.`);
        logEvent("BRIDGE", `Server Auto-Bridge active on ${sd.port || "COM"}`);
        return;
      }
    }
  } catch (_) {}

  if (navigator.serial) {
    try {
      const savedPorts = await navigator.serial.getPorts();
      if (savedPorts && savedPorts.length) {
        await openUsbPort(savedPorts[0]);
        if (state.usbConnected) return;
      }
    } catch (e) {
      if (e.name === "NetworkError") {
        setSmartStatus("Port Busy", "COM port is locked by another app or tab. Close Arduino IDE or other HomeSaver tabs and click again.");
        return;
      }
    }
    setSmartStatus("Select USB", "Pick your ESP32 COM port in the browser popup (or cancel to switch to Bluetooth BLE).");
    await toggleUsbSerial();
    if (state.usbConnected) return;
    return;
  }

  if (navigator.bluetooth) {
    await toggleBluetooth();
  }
}

/* ==================== TELEMETRY ENGINE (REAL ZERO WHEN OFFLINE) ==================== */
function resetToZero() {
  state.gas = 0;
  state.base = 0;
  state.ppm = 0;
  state.lel = 0;
  state.slope = 0;
  state.peak = 0;
  state.safetyScore = 0;
  state.fanOn = false;
  state.windowOpen = false;
  state.buzzerOn = false;
  state.alarm = false;
  state.preAlarm = false;
  state.fault = false;
  state.alertAcked = false;
  state.emergency = false;
  state.tempC = 0;
  state.humidity = 0;
  state.dhtOk = false;
  state.lightPct = 0;
  state.lightState = "Dark";
  state.lightRaw = 0;
  state.heatAlert = false;
  state.warmingUp = false;
  state.gasHealth = "OK";
  state.dhtHealth = "DISCONNECTED";
  state.ldrHealth = "OK";
  state.streamPoints = Array(44).fill(0);
}

function handleTelemetryPacket(raw) {
  if (!raw) return;
  try {
    const d = window.HomeSaverMetrics ? window.HomeSaverMetrics.parseCompleteTelemetryJson(raw) : JSON.parse(raw);
    const firstPacket = !state.lastPacketAt || (Date.now() - state.lastPacketAt) > 6000;
    const prevTs = state.lastPacketAt || 0;
    state.lastPacketAt = Date.now();
    if (firstPacket && (state.usbConnected || state.bleConnected)) {
      setSmartStatus(state.usbConnected ? "USB Live" : "BLE Live", `Connected & streaming live via ${activeSourceLabel()} — synced to all devices.`);
    }
    const prevGas = state.gas;
    state.gas = Number(d.gas ?? d.adc ?? d.a ?? 0);
    state.base = Number(d.base ?? d.baseline ?? d.b ?? state.base ?? 420);
    const thVal = d.thOn ?? d.thresh ?? d.t;
    if (thVal) {
      state.thresh = Number(thVal);
      if ($("threshSlider")) $("threshSlider").value = state.thresh;
      if ($("sliderThreshLabel")) $("sliderThreshLabel").textContent = state.thresh;
    }
    if (d.thOff !== undefined || d.to !== undefined) state.thOff = Number(d.thOff ?? d.to);
    if (d.seq !== undefined || d.sq !== undefined) state.seq = Number(d.seq ?? d.sq);
    if (d.fanMode || d.fm) {
      const fmRaw = String(d.fanMode || d.fm).toUpperCase();
      state.fanMode = fmRaw === "1" ? "ON" : fmRaw === "0" ? "OFF" : fmRaw === "A" ? "AUTO" : fmRaw;
    }
    state.fanOn = Boolean(d.fan ?? d.fanOn ?? d.f);
    if (d.relayLow !== undefined) state.relayLow = Boolean(d.relayLow);
    else if (d.rl !== undefined) state.relayLow = Boolean(d.rl);
    if (d.windowMode || d.wm) {
      const wmRaw = String(d.windowMode || d.wm).toUpperCase();
      state.windowMode = wmRaw === "1" ? "OPEN" : wmRaw === "0" ? "CLOSE" : wmRaw === "A" ? "AUTO" : wmRaw;
    }
    if (d.window !== undefined || d.w !== undefined) state.windowOpen = Boolean(d.window ?? d.w);
    state.buzzerOn = Boolean(d.buzzer ?? d.buzzerOn ?? d.bz);
    state.buzzerMuted = Boolean(d.muted ?? d.m ?? state.buzzerMuted);
    state.emergency = Boolean(d.emergency ?? d.em);
    state.fault = Boolean(d.fault ?? d.fl ?? false);
    state.preAlarm = Boolean(d.preAlarm ?? d.pa ?? false);
    state.tempC = Number(d.tempC ?? d.tc ?? state.tempC ?? 0);
    state.humidity = Number(d.humidity ?? d.h ?? state.humidity ?? 0);
    state.dhtOk = Boolean(d.dhtOk ?? d.do ?? false);
    state.lightPct = Number(d.lightPct ?? d.lp ?? state.lightPct ?? 0);
    state.lightState = String(d.lightState || (state.lightPct >= 65 ? "Bright" : state.lightPct >= 25 ? "Dim" : "Dark"));
    state.lightRaw = Number(d.lightRaw ?? d.lr ?? state.lightRaw ?? 0);
    state.heatAlert = Boolean(d.heatAlert ?? d.ha ?? false);
    state.warmingUp = Boolean(d.warmingUp ?? d.warmup ?? d.wu ?? false);
    if (d.gasHealth !== undefined) state.gasHealth = String(d.gasHealth);
    else if (d.gh !== undefined) state.gasHealth = Number(d.gh) === 1 ? "GND_OPEN" : Number(d.gh) === 2 ? "DISCONNECTED" : "OK";
    else state.gasHealth = state.gas >= 4090 ? "GND_OPEN" : state.gas <= 5 ? "DISCONNECTED" : "OK";
    if (d.dhtHealth !== undefined) state.dhtHealth = String(d.dhtHealth);
    else if (d.dh !== undefined) state.dhtHealth = Number(d.dh) === 0 ? "OK" : Number(d.dh) === 2 ? "FAULT" : "DISCONNECTED";
    else state.dhtHealth = state.dhtOk ? "OK" : "DISCONNECTED";
    if (d.ldrHealth !== undefined) state.ldrHealth = String(d.ldrHealth);
    else if (d.lh !== undefined) state.ldrHealth = Number(d.lh) === 0 ? "OK" : "DISCONNECTED";
    else state.ldrHealth = "OK";
    // Trust firmware alarm flag only (fixes H-05)
    state.alarm = Boolean(d.alarm ?? d.al ?? false);
    if (d.slope !== undefined || d.sl !== undefined) {
      state.slope = Number(d.slope ?? d.sl ?? 0);
    } else if (prevTs > 0 && prevGas > 0) {
      const dt = (state.lastPacketAt - prevTs) / 1000;
      state.slope = dt > 0.05 ? Number(((state.gas - prevGas) / dt).toFixed(1)) : 0;
    }

    computeDerivedMetrics(prevGas);
    pushStreamSample();
    updateUI();
  } catch (e) {
    appendTerminal(`[PARSE ERR] ${e.message} | raw=${String(raw).slice(0, 90)}`);
  }
}

function computeDerivedMetrics(prevGas) {
  const M = window.HomeSaverMetrics;
  state.gasIndex = M ? M.computeRelativeGasIndex(state.gas, state.base) : Math.max(0, state.gas - (state.base || 420));
  state.ppm = M ? M.estimateLpgPpm(state.gas, state.base) : Math.round(state.gasIndex * 1.45);
  state.lel = M ? M.estimateLelPct(state.ppm) : Number(((state.ppm / 20000) * 100).toFixed(1));
  if (state.gas > state.peak) state.peak = Math.round(state.gas);

  state.safetyScore = M
    ? M.computeSafetyScore({
        gas: state.gas, thresh: state.thresh, dhtOk: state.dhtOk, tempC: state.tempC,
        humidity: state.humidity, heatAlert: state.heatAlert, ldrHealth: state.ldrHealth,
        lightState: state.lightState, alarm: state.alarm, emergency: state.emergency, fault: state.fault,
      })
    : 100;

  if ((state.alarm || state.emergency || state.heatAlert) && !state.buzzerMuted && !state.simEnabled) {
    triggerStrongPhoneAlert(false);
  } else if (!state.alarm && !state.emergency && !state.heatAlert) {
    const ov = $("emergencyAlertOverlay");
    if (ov && ov.classList.contains("open")) ov.classList.remove("open");
  }
}

function pushStreamSample() {
  state.streamPoints.push(Math.round(state.gas));
  if (state.streamPoints.length > 44) state.streamPoints.shift();

  const now = Date.now();
  if (now - state.lastHistorySave >= 2500) {
    state.lastHistorySave = now;
    recordHistoryPoint();
  }
}

function simTick() {
  if (state.liveDemoActive) {
    const prevGas = state.gas;
    const targetPeak = Math.max(state.thresh + 580, 2080);
    const jitter = (Math.random() - 0.5) * 65;
    state.liveDemoLevel = state.liveDemoLevel < targetPeak
      ? Math.min(targetPeak, state.liveDemoLevel + 240)
      : targetPeak + jitter;
    state.gas = Math.round(Math.max(state.thresh + 180, state.liveDemoLevel));
    state.alarm = true;
    state.emergency = true;
    state.fanMode = "ON";
    state.fanOn = true;
    state.windowMode = "OPEN";
    state.windowOpen = true;
    state.buzzerOn = !state.buzzerMuted;
    computeDerivedMetrics(prevGas);
    pushStreamSample();
    updateUI();
    return;
  }
  if (!state.simEnabled || state.bleConnected || state.usbConnected || state.remoteSynced) return;
  const prevGas = state.gas;
  if (state.simSpike > 0) state.simSpike = Math.max(0, state.simSpike - 45);
  const jitter = (Math.random() - 0.5) * 18;
  const target = state.simTarget + state.simSpike + jitter;
  state.base = 410;
  state.gas = Math.max(250, Math.min(3600, Math.round(prevGas === 0 ? target : prevGas * 0.65 + target * 0.35)));
  state.tempC = Number((25.4 + (Math.random() - 0.5) * 0.6).toFixed(1));
  state.humidity = Math.round(48 + (Math.random() - 0.5) * 3);
  state.dhtOk = true;
  state.lightPct = 74;
  state.lightState = "Bright";
  state.lightRaw = 1060;
  state.heatAlert = state.tempC >= 45;
  state.warmingUp = false;
  state.gasHealth = "OK";
  state.dhtHealth = "OK";
  state.ldrHealth = "OK";
  state.alarm = state.gas >= state.thresh || state.heatAlert || state.emergency;

  if (state.fanMode === "AUTO") {
    state.fanOn = state.alarm || (state.autoGuard && state.gas > state.thresh * 0.85);
  }
  if (state.windowMode === "AUTO") {
    state.windowOpen = state.alarm || state.fanOn;
  }
  state.buzzerOn = state.alarm && !state.buzzerMuted;

  computeDerivedMetrics(prevGas);
  pushStreamSample();
  updateUI();
}

/* ==================== PERSISTENT HISTORY & TODAY STATS ==================== */
function loadHistory() {
  try {
    const raw = localStorage.getItem(STORAGE_HISTORY);
    const arr = raw ? JSON.parse(raw) : [];
    const now = Date.now();
    state.history = Array.isArray(arr) ? arr.map((r, i) => ({ ...r, ts: r.ts || (now - (arr.length - i) * 5000) })) : [];
  } catch (_) {
    state.history = [];
  }
}

function saveHistory() {
  try {
    localStorage.setItem(STORAGE_HISTORY, JSON.stringify(state.history.slice(-3000)));
  } catch (_) {}
}

function recordHistoryPoint() {
  if (!isLiveSource()) return;
  const now = new Date();
  state.history.push({
    ts: now.getTime(),
    date: now.toISOString().slice(0, 10),
    time: nowTime(),
    source: activeSourceLabel(),
    adc: Math.round(state.gas),
    ppm: state.ppm,
    lel: state.lel,
    tempC: state.dhtOk ? Number(Number(state.tempC).toFixed(1)) : null,
    humidity: state.dhtOk ? Math.round(state.humidity) : null,
    lightPct: state.ldrHealth === "OK" ? Math.round(state.lightPct) : null,
    lightState: state.ldrHealth === "OK" ? state.lightState : "--",
    heatAlert: Boolean(state.heatAlert),
    safetyScore: state.safetyScore,
    fan: state.fanOn ? "ON" : "OFF",
    win: state.windowOpen ? "OPEN" : "CLOSED",
    status: state.emergency ? "EMERGENCY" : state.heatAlert ? "HEAT ALERT" : state.alarm ? "ALARM" : "SAFE",
  });
  if (state.history.length > 3000) state.history.shift();
  saveHistory();
  if ($("view-logs").classList.contains("active")) renderHistoryView();
}

function getHistoryForPeriod(period = state.historyPeriod || "day") {
  const now = Date.now();
  const msMap = { day: 86400000, week: 7 * 86400000, month: 30 * 86400000 };
  const cutoff = now - (msMap[period] || 86400000);
  return state.history.filter((r) => (r.ts || now) >= cutoff);
}

function periodDisplayName(period = state.historyPeriod || "day") {
  return period === "week" ? "Weekly (Last 7 Days)" : period === "month" ? "Monthly (Last 30 Days)" : "Today (24h)";
}

function computeStatsForRows(rows) {
  if (!rows.length) {
    return {
      count: 0, avg: 0, peak: 0, peakTime: "--", alarms: 0,
      avgTemp: null, maxTemp: null, avgHum: null, avgLight: null, darkPct: 0, ventEvents: 0,
    };
  }
  let sum = 0, peakRow = rows[0], alarms = 0, ventEvents = 0;
  let tempSum = 0, tempCnt = 0, maxTemp = -999, humSum = 0, humCnt = 0;
  let lightSum = 0, lightCnt = 0, darkCnt = 0;
  rows.forEach((r) => {
    sum += r.adc;
    if (r.adc > peakRow.adc) peakRow = r;
    if (r.status !== "SAFE") alarms += 1;
    if (r.fan === "ON" || r.win === "OPEN") ventEvents += 1;
    if (typeof r.tempC === "number" && !Number.isNaN(r.tempC)) {
      tempSum += r.tempC; tempCnt += 1;
      if (r.tempC > maxTemp) maxTemp = r.tempC;
    }
    if (typeof r.humidity === "number" && !Number.isNaN(r.humidity)) {
      humSum += r.humidity; humCnt += 1;
    }
    if (typeof r.lightPct === "number" && !Number.isNaN(r.lightPct)) {
      lightSum += r.lightPct; lightCnt += 1;
      if (r.lightPct < 25) darkCnt += 1;
    }
  });
  return {
    count: rows.length,
    avg: Math.round(sum / rows.length),
    peak: peakRow.adc,
    peakTime: peakRow.date ? `${peakRow.date} ${peakRow.time}` : peakRow.time,
    alarms,
    ventEvents,
    avgTemp: tempCnt ? Number((tempSum / tempCnt).toFixed(1)) : null,
    maxTemp: tempCnt ? Number(maxTemp.toFixed(1)) : null,
    avgHum: humCnt ? Math.round(humSum / humCnt) : null,
    avgLight: lightCnt ? Math.round(lightSum / lightCnt) : null,
    darkPct: lightCnt ? Math.round((darkCnt / lightCnt) * 100) : 0,
  };
}

function computeTodayStats() {
  return computeStatsForRows(getHistoryForPeriod("day"));
}

function isImportantGasEvent(r) {
  return r.status !== "SAFE" || r.adc >= state.thresh * 0.72 || r.fan === "ON" || r.win === "OPEN" || r.heatAlert;
}

function buildPlainEnglishSummary(st, period) {
  if (!st.count) {
    return { grade: "No Data", cls: "offline", text: `No readings logged for ${periodDisplayName(period)} yet. Connect your ESP32 to record live multi-sensor telemetry.` };
  }
  const climBit = st.avgTemp !== null ? ` Room climate averaged ${st.avgTemp}°C / ${st.avgHum ?? "--"}% RH.` : " Climate sensor (DHT11) had no readings in this window.";
  if (st.alarms === 0 && st.peak < state.thresh * 0.75) {
    return {
      grade: "SAFE",
      cls: "ok",
      text: `Home environment remained safe across ${st.count} readings. Average gas stayed low at ${st.avg} ADC (peak ${st.peak} ADC) with zero alarms.${climBit}`,
    };
  }
  if (st.alarms <= 2) {
    return {
      grade: "CAUTION",
      cls: "warn",
      text: `${st.alarms} alert event(s) detected across ${st.count} readings (peak ${st.peak} ADC at ${st.peakTime}). Ventilation activated ${st.ventEvents} time(s).${climBit}`,
    };
  }
  return {
    grade: "ACTION NEEDED",
    cls: "fault",
    text: `${st.alarms} safety alarm(s) recorded with peak ${st.peak} ADC (${st.peakTime}). Inspect gas lines, ventilation, and sensor calibration.${climBit}`,
  };
}

const _reportCache = {}; // { [period]: { ts, report, items } }

async function fetchPeriodReport(period = state.historyPeriod || "day", force = false) {
  const p = ["day", "week", "month"].includes(period) ? period : "day";
  const cached = _reportCache[p];
  if (!force && cached && (Date.now() - cached.ts) < 10000) {
    return cached;
  }
  try {
    const res = await apiFetch(`/api/history?period=${encodeURIComponent(p)}&limit=120`);
    if (!res.ok) return null;
    const data = await res.json();
    const entry = {
      ts: Date.now(),
      report: data && data.report ? data.report : null,
      items: data && Array.isArray(data.items) ? data.items : [],
    };
    _reportCache[p] = entry;
    if (p === "day" && entry.items.length) state.history = entry.items;
    if ((state.historyPeriod || "day") === p && $("view-logs") && $("view-logs").classList.contains("active")) {
      renderHistoryView();
    }
    return entry;
  } catch (_) {
    return null;
  }
}

function buildLocalBucketedReport(rows, period) {
  const p = ["day", "week", "month"].includes(period) ? period : "day";
  const thresh = Number(state.thresh) || 1500;
  const elevTh = Math.round(thresh * 0.72);
  const now = new Date();
  const keys = [];
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (p === "day") {
    for (let h = 0; h < 24; h++) keys.push(String(h).padStart(2, "0"));
  } else {
    const days = p === "week" ? 7 : 30;
    const s0 = new Date(start.getTime() - (days - 1) * 86400000);
    for (let i = 0; i < days; i++) {
      const d = new Date(s0.getTime() + i * 86400000);
      keys.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`);
    }
  }
  const map = {};
  keys.forEach((k) => { map[k] = []; });
  let safe = 0, elevated = 0, preAlarm = 0, alarm = 0, heatAlert = 0, fault = 0;
  let sumAdc = 0, minAdc = Infinity, peakAdc = 0, peakTime = "--";
  let tSum = 0, tCnt = 0, tMin = Infinity, tMax = -Infinity, hSum = 0, hCnt = 0;
  let scSum = 0, scCnt = 0, lSum = 0, lCnt = 0;

  rows.forEach((r) => {
    const k = p === "day" ? String(r.time || "00").slice(0, 2) : String(r.date || "");
    if (map[k]) map[k].push(r);
    const adc = Number(r.adc) || 0;
    sumAdc += adc;
    if (adc < minAdc) minAdc = adc;
    if (adc >= peakAdc) { peakAdc = adc; peakTime = p === "day" ? (r.time || "--") : `${String(r.date || "").slice(5)} ${String(r.time || "").slice(0, 5)}`; }
    if (r.status === "ALARM" || r.status === "EMERGENCY" || adc >= thresh) alarm++;
    else if (r.status === "HEAT ALERT") heatAlert++;
    else if (r.status === "PRE-ALARM") preAlarm++;
    else if (r.status === "FAULT") fault++;
    else if (adc >= elevTh) elevated++;
    else safe++;
    if (typeof r.tempC === "number" && !Number.isNaN(r.tempC)) { tSum += r.tempC; tCnt++; if (r.tempC < tMin) tMin = r.tempC; if (r.tempC > tMax) tMax = r.tempC; }
    if (typeof r.humidity === "number" && !Number.isNaN(r.humidity)) { hSum += r.humidity; hCnt++; }
    if (typeof r.safetyScore === "number" && !Number.isNaN(r.safetyScore)) { scSum += r.safetyScore; scCnt++; }
    if (typeof r.lightPct === "number" && !Number.isNaN(r.lightPct)) { lSum += r.lightPct; lCnt++; }
  });

  const buckets = keys.map((k) => {
    const arr = map[k];
    const lbl = p === "day" ? `${k}h` : k.slice(5);
    if (!arr.length) return { key: k, label: lbl, count: 0, avgAdc: null, minAdc: null, maxAdc: null, avgScore: null, avgTemp: null, avgHum: null };
    const adcs = arr.map((x) => Number(x.adc) || 0);
    const temps = arr.filter((x) => typeof x.tempC === "number").map((x) => x.tempC);
    const hums = arr.filter((x) => typeof x.humidity === "number").map((x) => x.humidity);
    const scs = arr.filter((x) => typeof x.safetyScore === "number").map((x) => x.safetyScore);
    return {
      key: k, label: lbl, count: arr.length,
      avgAdc: Math.round(adcs.reduce((a, b) => a + b, 0) / adcs.length),
      minAdc: Math.min(...adcs), maxAdc: Math.max(...adcs),
      avgScore: scs.length ? Math.round(scs.reduce((a, b) => a + b, 0) / scs.length) : 100,
      avgTemp: temps.length ? Number((temps.reduce((a, b) => a + b, 0) / temps.length).toFixed(1)) : null,
      avgHum: hums.length ? Math.round(hums.reduce((a, b) => a + b, 0) / hums.length) : null,
    };
  });
  const cnt = rows.length;
  return {
    period: p, thresh,
    stats: {
      period: p, count: cnt, avg: cnt ? Math.round(sumAdc / cnt) : 0, min: cnt && minAdc !== Infinity ? minAdc : 0,
      peak: peakAdc, peakTime, avgScore: scCnt ? Math.round(scSum / scCnt) : 0,
      avgTemp: tCnt ? Number((tSum / tCnt).toFixed(1)) : null,
      minTemp: tCnt ? Number(tMin.toFixed(1)) : null, maxTemp: tCnt ? Number(tMax.toFixed(1)) : null,
      avgHumidity: hCnt ? Math.round(hSum / hCnt) : null,
      avgLight: lCnt ? Math.round(lSum / lCnt) : null,
      alarms: alarm + heatAlert, gasAlarms: alarm, heatAlerts: heatAlert, preAlarms: preAlarm, faults: fault,
      activeDays: p === "day" ? (cnt ? 1 : 0) : buckets.filter((b) => b.count > 0).length,
    },
    breakdown: { safe, elevated, preAlarm, alarm, heatAlert, fault, total: cnt },
    buckets,
  };
}

function renderHistoryView() {
  const period = state.historyPeriod || "day";
  const cached = _reportCache[period];
  if (!cached || (Date.now() - cached.ts) > 15000) {
    fetchPeriodReport(period);
  }

  const periodRows = (cached && cached.items && cached.items.length) ? cached.items : getHistoryForPeriod(period);
  const report = (cached && cached.report) ? cached.report : buildLocalBucketedReport(periodRows, period);
  const st = report.stats || {};
  const bd = report.breakdown || {};
  const cnt = Number(st.count || 0);

  if ($("repSamples")) $("repSamples").textContent = cnt.toLocaleString();
  if ($("repAvg")) $("repAvg").textContent = `${st.avg || 0} ADC`;
  if ($("repPeak")) $("repPeak").textContent = `${st.peak || 0} ADC`;
  if ($("repAlarms")) $("repAlarms").textContent = st.alarms || 0;

  if ($("reportTitleCompact")) {
    $("reportTitleCompact").textContent = period === "week" ? "7-Day Report" : (period === "month" ? "30-Day Report" : "Today's Report");
  }

  let grade = "No Data", cls = "offline";
  if (cnt > 0) {
    if ((st.alarms || 0) === 0 && (st.peak || 0) < (report.thresh || state.thresh) * 0.72) { grade = "SAFE"; cls = "ok"; }
    else if ((st.alarms || 0) <= 2) { grade = "CAUTION"; cls = "warn"; }
    else { grade = "ACTION"; cls = "fault"; }
  }
  setDiagBadge("reportGradeBadge", grade, cls);

  if ($("reportExecText")) {
    $("reportExecText").textContent = cnt
      ? `${st.avgScore || 0}% Score · Peak ${st.peakTime || "--"} · ${st.activeDays || 0}d active`
      : "No readings recorded in this period.";
  }
  if ($("repGasOverview")) $("repGasOverview").textContent = cnt ? `${st.avg} / ${st.peak} ADC` : "-- / -- ADC";
  if ($("repClimateOverview")) {
    $("repClimateOverview").textContent = st.avgTemp !== null && st.avgTemp !== undefined
      ? `${st.avgTemp}°C · ${st.avgHumidity ?? "--"}%`
      : "DHT11 Offline";
  }
  if ($("repLightOverview")) {
    $("repLightOverview").textContent = `${st.avgScore || 0}% · ${st.avgLight !== null && st.avgLight !== undefined ? st.avgLight + "%" : "--"}`;
  }

  if ($("periodDayBtn")) $("periodDayBtn").classList.toggle("active", period === "day");
  if ($("periodWeekBtn")) $("periodWeekBtn").classList.toggle("active", period === "week");
  if ($("periodMonthBtn")) $("periodMonthBtn").classList.toggle("active", period === "month");
  if ($("periodSummaryHint")) $("periodSummaryHint").textContent = `${periodDisplayName(period)} · ${cnt.toLocaleString()} samples`;
  if ($("gasChartMeta")) $("gasChartMeta").textContent = period === "day" ? "24h avg & peak range" : `Daily avg & peak (${period === "week" ? "7d" : "30d"})`;
  if ($("climateChartMeta")) {
    $("climateChartMeta").textContent = st.minTemp !== null && st.minTemp !== undefined
      ? `${st.minTemp}°–${st.maxTemp}°C · ${st.avgHumidity ?? "--"}% RH`
      : "DHT11 indoor";
  }
  if ($("scoreChartMeta")) $("scoreChartMeta").textContent = cnt ? `Avg ${st.avgScore || 0}/100` : "0–100 index";

  const filterMode = state.historyFilter || "alerts";
  if ($("filterAlertsBtn")) $("filterAlertsBtn").classList.toggle("active", filterMode === "alerts");
  if ($("filterAllBtn")) $("filterAllBtn").classList.toggle("active", filterMode === "all");
  if ($("historyFilterHint")) {
    $("historyFilterHint").textContent = filterMode === "alerts" ? "Alerts & active events only" : "Latest samples";
  }

  const tbody = $("historyTableBody");
  const mobileList = $("historyMobileCards");
  if (!periodRows.length) {
    if (tbody) tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:18px">No samples yet.</td></tr>';
    if (mobileList) mobileList.innerHTML = '<div class="lec-empty">No samples recorded yet.</div>';
  } else {
    const filtered = filterMode === "alerts" ? periodRows.filter(isImportantGasEvent) : periodRows;
    if (!filtered.length) {
      if (tbody) tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:#2d7d53;font-weight:700;padding:18px">All clear — no alerts in this period.</td></tr>';
      if (mobileList) mobileList.innerHTML = '<div class="lec-empty safe">All clear — no alerts in this period.</div>';
    } else {
      if (tbody) tbody.innerHTML = "";
      if (mobileList) mobileList.innerHTML = "";
      filtered.slice(-40).reverse().forEach((r) => {
        const isAlert = r.status === "ALARM" || r.status === "EMERGENCY" || r.status === "HEAT ALERT";
        const tagCls = isAlert ? "alarm" : (r.adc >= state.thresh * 0.72 ? "ai" : "ble");
        const label = isAlert ? r.status : (r.adc >= state.thresh * 0.72 ? "ELEVATED" : r.status);
        const timeLabel = period === "day" ? r.time : `${(r.date || "").slice(5)} ${r.time}`;
        const climTxt = typeof r.tempC === "number" ? `${r.tempC}°C / ${r.humidity ?? "--"}%` : "--";
        const lightTxt = typeof r.lightPct === "number" ? `${r.lightPct}%` : "--";
        if (tbody) {
          const tr = document.createElement("tr");
          tr.innerHTML = `
            <td>${escapeHtml(timeLabel)}</td>
            <td><strong>${escapeHtml(r.adc)}</strong></td>
            <td>${escapeHtml(climTxt)}</td>
            <td>${escapeHtml(lightTxt)}</td>
            <td>${escapeHtml(r.fan || "OFF")} / ${escapeHtml(r.win || "CLOSED")}</td>
            <td><span class="log-tag ${escapeHtml(tagCls)}">${escapeHtml(label)}</span></td>
          `;
          tbody.appendChild(tr);
        }
        if (mobileList) {
          const card = document.createElement("div");
          card.className = "log-event-card" + (isAlert ? " is-alert" : "");
          card.innerHTML = `
            <div class="lec-top">
              <span class="log-tag ${escapeHtml(tagCls)}">${escapeHtml(label)}</span>
              <span class="lec-time">${escapeHtml(timeLabel)}</span>
            </div>
            <div class="lec-mid">
              <span class="lec-gas">${escapeHtml(r.adc)} ADC</span>
              <span class="lec-ppm">~${escapeHtml(r.ppm ?? 0)} ppm</span>
            </div>
            <div class="lec-meta">
              <span class="lec-chip">${escapeHtml(climTxt)}</span>
              <span class="lec-chip">Light ${escapeHtml(lightTxt)}</span>
              <span class="lec-chip">Fan ${escapeHtml(r.fan || "OFF")}</span>
              <span class="lec-chip">Win ${escapeHtml(r.win || "CLOSED")}</span>
            </div>
          `;
          mobileList.appendChild(card);
        }
      });
    }
  }

  drawGasBucketChart(report);
  drawHistoryDistChart(periodRows, bd);
  drawClimateBucketChart(report);
  drawScoreBucketChart(report);
}

function buildReportTrendSvg(rows, thresh) {
  const w = 520;
  const h = 190;
  const padL = 44;
  const padR = 16;
  const padT = 18;
  const padB = 30;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const pts = rows.length ? rows.slice(-60) : [];
  const vals = pts.length ? pts.map((r) => Number(r.adc) || 0) : [0, 0, 0, 0, 0];
  const maxVal = Math.max(thresh * 1.15, ...vals, 1000);
  const yOf = (v) => padT + plotH - (Math.min(Math.max(v, 0), maxVal) / maxVal) * plotH;
  const xOf = (i) => padL + (vals.length <= 1 ? plotW / 2 : (i / (vals.length - 1)) * plotW);

  const gridVals = [0, Math.round(maxVal * 0.33), Math.round(maxVal * 0.66), Math.round(maxVal)];
  const grids = gridVals.map((gv) => {
    const y = yOf(gv).toFixed(1);
    return `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="#e5ece8" stroke-width="1"/>
      <text x="${padL - 7}" y="${(Number(y) + 3.5).toFixed(1)}" text-anchor="end" font-size="9.5" fill="#6b7470">${gv}</text>`;
  }).join("");

  const threshY = yOf(thresh).toFixed(1);
  const lineCoords = vals.map((v, i) => `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(" ");
  const areaCoords = `${xOf(0).toFixed(1)},${(padT + plotH).toFixed(1)} ${lineCoords} ${xOf(vals.length - 1).toFixed(1)},${(padT + plotH).toFixed(1)}`;

  const firstLbl = pts.length ? (pts[0].date ? `${pts[0].date.slice(5)} ${pts[0].time.slice(0, 5)}` : pts[0].time) : "Start";
  const midIdx = Math.floor(pts.length / 2);
  const midLbl = pts.length > 2 ? (pts[midIdx].date ? `${pts[midIdx].date.slice(5)} ${pts[midIdx].time.slice(0, 5)}` : pts[midIdx].time) : "";
  const lastLbl = pts.length ? (pts[pts.length - 1].date ? `${pts[pts.length - 1].date.slice(5)} ${pts[pts.length - 1].time.slice(0, 5)}` : pts[pts.length - 1].time) : "Now";

  const peakIdx = vals.reduce((best, v, i, arr) => (v > arr[best] ? i : best), 0);
  const peakMarker = pts.length
    ? `<circle cx="${xOf(peakIdx).toFixed(1)}" cy="${yOf(vals[peakIdx]).toFixed(1)}" r="4" fill="#f08a5d" stroke="#ffffff" stroke-width="1.8"/>`
    : "";

  return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="190" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Gas Level Timeline">
    <defs>
      <linearGradient id="hsTrendFill" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#f08a5d" stop-opacity="0.34"/>
        <stop offset="100%" stop-color="#f08a5d" stop-opacity="0.02"/>
      </linearGradient>
    </defs>
    ${grids}
    <line x1="${padL}" y1="${threshY}" x2="${w - padR}" y2="${threshY}" stroke="#d9534f" stroke-width="1.2" stroke-dasharray="4 4"/>
    <text x="${w - padR - 2}" y="${(Number(threshY) - 4).toFixed(1)}" text-anchor="end" font-size="9" font-weight="700" fill="#c8332b">Alarm Limit (${thresh} ADC)</text>
    <polygon points="${areaCoords}" fill="url(#hsTrendFill)"/>
    <polyline points="${lineCoords}" fill="none" stroke="#f08a5d" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>
    ${peakMarker}
    <text x="${padL}" y="${h - 8}" font-size="9.5" fill="#6b7470">${escapeHtml(firstLbl)}</text>
    ${midLbl ? `<text x="${(padL + plotW / 2).toFixed(1)}" y="${h - 8}" text-anchor="middle" font-size="9.5" fill="#6b7470">${escapeHtml(midLbl)}</text>` : ""}
    <text x="${w - padR}" y="${h - 8}" text-anchor="end" font-size="9.5" fill="#6b7470">${escapeHtml(lastLbl)}</text>
  </svg>`;
}

function buildReportDonutSvg(rows, thresh) {
  let safe = 0;
  let elevated = 0;
  let alarm = 0;
  rows.forEach((r) => {
    if (r.status === "ALARM" || r.status === "EMERGENCY" || r.adc >= thresh) alarm += 1;
    else if (r.adc >= thresh * 0.72) elevated += 1;
    else safe += 1;
  });
  const total = safe + elevated + alarm;
  const safePct = total ? Math.round((safe / total) * 100) : 100;
  const elevPct = total ? Math.round((elevated / total) * 100) : 0;
  const alarmPct = total ? Math.max(0, 100 - safePct - elevPct) : 0;

  const r = 48;
  const cx = 66;
  const cy = 66;
  const circ = 2 * Math.PI * r;
  const segSafe = (safePct / 100) * circ;
  const segElev = (elevPct / 100) * circ;
  const segAlarm = (alarmPct / 100) * circ;

  return `<svg viewBox="0 0 260 134" width="100%" height="134" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Safety Breakdown">
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#e9efec" stroke-width="16"/>
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#489e76" stroke-width="16"
      stroke-dasharray="${segSafe.toFixed(1)} ${circ.toFixed(1)}" transform="rotate(-90 ${cx} ${cy})"/>
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#e5a044" stroke-width="16"
      stroke-dasharray="${segElev.toFixed(1)} ${circ.toFixed(1)}" stroke-dashoffset="${(-segSafe).toFixed(1)}" transform="rotate(-90 ${cx} ${cy})"/>
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#d9534f" stroke-width="16"
      stroke-dasharray="${segAlarm.toFixed(1)} ${circ.toFixed(1)}" stroke-dashoffset="${(-(segSafe + segElev)).toFixed(1)}" transform="rotate(-90 ${cx} ${cy})"/>
    <text x="${cx}" y="${cy - 2}" text-anchor="middle" font-size="18" font-weight="800" fill="#232026">${safePct}%</text>
    <text x="${cx}" y="${cy + 13}" text-anchor="middle" font-size="9.5" font-weight="600" fill="#5e6864">SAFE AIR</text>
    <g transform="translate(136, 26)" font-size="11" fill="#2b2f2e">
      <rect x="0" y="0" width="10" height="10" rx="3" fill="#489e76"/>
      <text x="16" y="9" font-weight="700">Safe: ${safePct}%</text>
      <text x="16" y="21" font-size="9.5" fill="#6b7470">${safe} samples</text>
      <rect x="0" y="34" width="10" height="10" rx="3" fill="#e5a044"/>
      <text x="16" y="43" font-weight="700">Elevated: ${elevPct}%</text>
      <text x="16" y="55" font-size="9.5" fill="#6b7470">${elevated} samples</text>
      <rect x="0" y="68" width="10" height="10" rx="3" fill="#d9534f"/>
      <text x="16" y="77" font-weight="700">Alarm: ${alarmPct}%</text>
      <text x="16" y="89" font-size="9.5" fill="#6b7470">${alarm} samples</text>
    </g>
  </svg>`;
}

function buildDailySummaries(rows, period) {
  const byDate = new Map();
  rows.forEach((r) => {
    const key = r.date || new Date(r.ts || Date.now()).toISOString().slice(0, 10);
    if (!byDate.has(key)) {
      byDate.set(key, { date: key, count: 0, sumAdc: 0, peakAdc: 0, maxPpm: 0, fanOns: 0, alarms: 0 });
    }
    const d = byDate.get(key);
    d.count += 1;
    d.sumAdc += Number(r.adc) || 0;
    if ((Number(r.adc) || 0) > d.peakAdc) d.peakAdc = Number(r.adc) || 0;
    if ((Number(r.ppm) || 0) > d.maxPpm) d.maxPpm = Number(r.ppm) || 0;
    if (r.fan === "ON" || r.win === "OPEN") d.fanOns += 1;
    if (r.status === "ALARM" || r.status === "EMERGENCY") d.alarms += 1;
  });

  const daysCount = period === "month" ? 14 : period === "week" ? 7 : 1;
  if (byDate.size === 0) {
    const out = [];
    for (let i = daysCount - 1; i >= 0; i--) {
      const dt = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
      out.push({ date: dt, count: 0, avgAdc: 0, peakAdc: 0, maxPpm: 0, fanOns: 0, alarms: 0 });
    }
    return out;
  }

  return Array.from(byDate.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({
      date: d.date,
      count: d.count,
      avgAdc: d.count ? Math.round(d.sumAdc / d.count) : 0,
      peakAdc: d.peakAdc,
      maxPpm: d.maxPpm,
      fanOns: d.fanOns,
      alarms: d.alarms,
    }));
}

function buildDailyBarChartSvg(dailyRows, thresh) {
  const w = 740;
  const h = 158;
  const padL = 42;
  const padR = 14;
  const padT = 18;
  const padB = 28;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const slice = dailyRows.slice(-14);
  const maxVal = Math.max(thresh * 1.1, ...slice.map((d) => d.peakAdc), 1000);
  const yOf = (v) => padT + plotH - (Math.min(v, maxVal) / maxVal) * plotH;
  const slotW = plotW / Math.max(slice.length, 1);
  const barW = Math.min(28, Math.max(10, slotW * 0.42));

  const threshY = yOf(thresh).toFixed(1);
  const bars = slice.map((d, i) => {
    const cx = padL + i * slotW + slotW / 2;
    const peakY = yOf(d.peakAdc);
    const avgY = yOf(d.avgAdc);
    const peakH = Math.max(2, padT + plotH - peakY);
    const avgH = Math.max(2, padT + plotH - avgY);
    const peakColor = d.alarms > 0 || d.peakAdc >= thresh ? "#d9534f" : "#f08a5d";
    const lbl = d.date.slice(5);
    return `
      <rect x="${(cx - barW * 0.56).toFixed(1)}" y="${peakY.toFixed(1)}" width="${(barW * 0.52).toFixed(1)}" height="${peakH.toFixed(1)}" rx="3" fill="${peakColor}"/>
      <rect x="${(cx + barW * 0.04).toFixed(1)}" y="${avgY.toFixed(1)}" width="${(barW * 0.52).toFixed(1)}" height="${avgH.toFixed(1)}" rx="3" fill="#6b9f88"/>
      <text x="${cx.toFixed(1)}" y="${h - 8}" text-anchor="middle" font-size="9" fill="#5e6864">${escapeHtml(lbl)}</text>
    `;
  }).join("");

  return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="158" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Daily Peak vs Average">
    <line x1="${padL}" y1="${padT + plotH}" x2="${w - padR}" y2="${padT + plotH}" stroke="#dce4e0" stroke-width="1"/>
    <line x1="${padL}" y1="${threshY}" x2="${w - padR}" y2="${threshY}" stroke="#d9534f" stroke-width="1.1" stroke-dasharray="4 4"/>
    <text x="${padL - 6}" y="${(Number(threshY) + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="#c8332b">${thresh}</text>
    <text x="${padL - 6}" y="${padT + plotH}" text-anchor="end" font-size="9" fill="#6b7470">0</text>
    ${bars}
    <g transform="translate(${w - 175}, 4)" font-size="9.5" fill="#4f5855">
      <rect x="0" y="0" width="9" height="9" rx="2" fill="#f08a5d"/><text x="13" y="8">Peak ADC</text>
      <rect x="78" y="0" width="9" height="9" rx="2" fill="#6b9f88"/><text x="91" y="8">Average ADC</text>
    </g>
  </svg>`;
}

function openPrintableSafetyReport() {
  const period = state.historyPeriod || "day";
  const periodRows = getHistoryForPeriod(period);
  const st = computeStatsForRows(periodRows);
  const dailyRows = buildDailySummaries(periodRows, period);
  const trendSvg = buildReportTrendSvg(periodRows, state.thresh);
  const donutSvg = buildReportDonutSvg(periodRows, state.thresh);
  const dailyBarSvg = buildDailyBarChartSvg(dailyRows, state.thresh);

  const alertsOnly = periodRows.filter(isImportantGasEvent).slice(-25).reverse();
  const displayLogRows = alertsOnly.length ? alertsOnly : periodRows.slice(-15).reverse();
  const logSectionTitle = alertsOnly.length
    ? `Significant Alerts &amp; Events (${alertsOnly.length})`
    : `Recent Telemetry Log (${displayLogRows.length} latest samples — Zero Alarms)`;

  const nowStr = `${new Date().toLocaleString([], { dateStyle: "medium", timeStyle: "short" })} • ${periodDisplayName(period)}`;
  const execSum = buildPlainEnglishSummary(st, period);
  const overallGrade = st.alarms === 0 ? "EXCELLENT (SAFE)" : st.alarms <= 2 ? "MONITORED (CAUTION)" : "ACTION REQUIRED";
  const gradeCls = st.alarms === 0 ? "green" : st.alarms <= 2 ? "amber" : "red";
  const climateKpiVal = st.avgTemp !== null ? `${st.avgTemp}°C / ${st.avgHum ?? "--"}%` : "Offline";
  const lightKpiVal = st.avgLight !== null ? `${st.avgLight}% (${st.darkPct}% Dark)` : "--";

  const dailyTableHtml = dailyRows.map((d) => {
    const statusText = d.count === 0 ? "NO DATA" : d.alarms > 0 ? `${d.alarms} ALARM` : d.peakAdc >= state.thresh * 0.72 ? "ELEVATED" : "SAFE";
    const badgeCls = d.count === 0 ? "neutral" : d.alarms > 0 ? "red" : d.peakAdc >= state.thresh * 0.72 ? "amber" : "green";
    return `<tr>
      <td><strong>${escapeHtml(d.date)}</strong></td>
      <td>${d.count}</td>
      <td>${d.avgAdc} ADC</td>
      <td><strong>${d.peakAdc} ADC</strong></td>
      <td>${d.maxPpm} ppm</td>
      <td>${d.fanOns}</td>
      <td>${d.alarms}</td>
      <td><span class="badge ${badgeCls}">${statusText}</span></td>
    </tr>`;
  }).join("");

  const rowsHtml = displayLogRows.length
    ? displayLogRows.map((r) => {
      const isAl = r.status === "ALARM" || r.status === "EMERGENCY" || r.status === "HEAT ALERT";
      const badgeCls = isAl ? "red" : (r.adc >= state.thresh * 0.72 ? "amber" : "green");
      const ts = r.date ? `${r.date.slice(5)} ${r.time}` : r.time;
      const climTxt = typeof r.tempC === "number" ? `${r.tempC}°C / ${r.humidity ?? "--"}%` : "--";
      const lightTxt = typeof r.lightPct === "number" ? `${r.lightPct}% (${r.lightState || "--"})` : "--";
      return `<tr>
        <td>${escapeHtml(ts)}</td>
        <td><strong>${r.adc} ADC</strong> (${r.ppm} ppm)</td>
        <td>${escapeHtml(climTxt)}</td>
        <td>${escapeHtml(lightTxt)}</td>
        <td>${r.fan} / ${r.win || "CLOSED"}</td>
        <td><span class="badge ${badgeCls}">${escapeHtml(r.status || "SAFE")}</span></td>
      </tr>`;
    }).join("")
    : '<tr><td colspan="6" style="text-align:center;color:#2d7d53;padding:16px;font-weight:600">No readings recorded in this period yet. Connect your ESP32 to log live multi-sensor safety data.</td></tr>';

  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>HomeSaver AI - ${escapeHtml(periodDisplayName(period))} Safety Report</title>
  <style>
    @page { size: A4 portrait; margin: 11mm; }
    * { box-sizing: border-box; margin: 0; padding: 0; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
    body { font-family: "Segoe UI", "Plus Jakarta Sans", system-ui, -apple-system, sans-serif; color: #232026; background: #eef2f0; padding: 20px; line-height: 1.45; }
    .page { max-width: 820px; margin: 0 auto; background: #ffffff; border-radius: 20px; overflow: hidden; box-shadow: 0 12px 36px rgba(24,26,30,0.10); border: 1px solid #e2eae6; }
    .head { background: linear-gradient(115deg, #d7e4df 0%, #edf3f0 100%); padding: 22px 26px; display: flex; justify-content: space-between; align-items: center; gap: 14px; border-bottom: 1px solid #d5e0db; }
    .brand { display: flex; align-items: center; gap: 12px; }
    .brand h1 { font-size: 20px; font-weight: 800; letter-spacing: -0.02em; color: #1f2422; }
    .brand p { font-size: 11.5px; color: #4c5a55; margin-top: 2px; }
    .meta { text-align: right; font-size: 11px; color: #475450; line-height: 1.55; }
    .body { padding: 20px 26px 24px; display: flex; flex-direction: column; gap: 16px; }
    .summary-bar { display: flex; justify-content: space-between; align-items: center; background: #f6faf8; border: 1px solid #e2ebe6; border-radius: 14px; padding: 11px 15px; font-size: 12px; }
    .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; }
    .kpi { border-radius: 14px; padding: 12px 14px; border: 1px solid #e6ece9; }
    .kpi.b { background: #edf1f8; } .kpi.s { background: #ebf3f0; } .kpi.p { background: #faefe8; } .kpi.m { background: #f2edf5; }
    .kpi .l { font-size: 9.5px; text-transform: uppercase; font-weight: 700; color: #5b6068; letter-spacing: 0.04em; }
    .kpi .v { font-size: 19px; font-weight: 800; margin-top: 3px; font-variant-numeric: tabular-nums; color: #202423; }
    .charts { display: grid; grid-template-columns: 1.55fr 1fr; gap: 12px; break-inside: avoid; }
    .card { border: 1px solid #e4ebe7; border-radius: 15px; padding: 14px 16px; background: #fcfdfd; break-inside: avoid; }
    .card h3 { font-size: 13px; font-weight: 800; margin-bottom: 9px; color: #232026; display: flex; justify-content: space-between; align-items: center; }
    .card h3 span { font-size: 10.5px; font-weight: 600; color: #6c7571; }
    table { width: 100%; border-collapse: collapse; font-size: 11.5px; margin-top: 4px; }
    th, td { text-align: left; padding: 7.5px 9px; border-bottom: 1px solid #ebefed; font-variant-numeric: tabular-nums; }
    th { font-size: 10px; text-transform: uppercase; letter-spacing: 0.03em; color: #596360; background: #f2f6f4; font-weight: 700; }
    tbody tr:nth-child(even) { background: #fafcfb; }
    .badge { display: inline-block; padding: 2.5px 8px; border-radius: 999px; font-size: 10px; font-weight: 700; }
    .badge.green { background: #e3f4eb; color: #237049; }
    .badge.red { background: #fde8e8; color: #c8332b; }
    .badge.amber { background: #fff1e2; color: #b56014; }
    .badge.neutral { background: #eef1f0; color: #646e6a; }
    .footer { display: flex; justify-content: space-between; align-items: center; font-size: 10.5px; color: #6a7370; border-top: 1px solid #e7eeea; padding-top: 10px; }
    .actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 6px; }
    .btn { border: none; border-radius: 999px; padding: 10px 20px; font-size: 12.5px; font-weight: 700; cursor: pointer; }
    .btn.primary { background: #523b56; color: #ffffff; }
    .btn.sec { background: #e8eeec; color: #232026; }
    @media print {
      body { background: #ffffff; padding: 0; }
      .page { box-shadow: none; border: none; border-radius: 0; max-width: 100%; }
      .actions { display: none !important; }
      .card, .charts, .kpis { break-inside: avoid; }
    }
  </style></head><body>
  <div class="page">
    <div class="head">
      <div class="brand">
        <svg width="34" height="34" viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M12 31L32 13L52 31V51C52 53.2 50.2 55 48 55H16C13.8 55 12 53.2 12 51V31Z" fill="#f08a5d" fill-opacity="0.20" stroke="#f08a5d" stroke-width="4" stroke-linejoin="round"/>
          <path d="M24 38C24 33 32 25 32 25C32 25 40 33 40 38C40 42.4 36.4 46 32 46C27.6 46 24 42.4 24 38Z" fill="#f08a5d"/>
        </svg>
        <div>
          <h1>HomeSaver AI Safety Report</h1>
          <p>Smart Home Gas Monitoring, Daily Analytics &amp; Incident Summary</p>
        </div>
      </div>
      <div class="meta">
        <div><strong>Period:</strong> ${escapeHtml(periodDisplayName(period))}</div>
        <div><strong>Generated:</strong> ${escapeHtml(nowStr)}</div>
        <div><strong>Alarm Threshold:</strong> ${state.thresh} ADC &bull; <strong>Peak Time:</strong> ${escapeHtml(st.peakTime)}</div>
      </div>
    </div>
    <div class="body">
      <div class="summary-bar">
        <div><strong>Executive Summary:</strong> ${escapeHtml(execSum.text)}</div>
        <span class="badge ${gradeCls}">${overallGrade}</span>
      </div>
      <div class="kpis">
        <div class="kpi s"><div class="l">Gas Avg / Peak</div><div class="v">${st.avg} / ${st.peak}</div></div>
        <div class="kpi b"><div class="l">Climate (Temp / RH)</div><div class="v">${escapeHtml(climateKpiVal)}</div></div>
        <div class="kpi p"><div class="l">Ambient Light</div><div class="v">${escapeHtml(lightKpiVal)}</div></div>
        <div class="kpi m"><div class="l">Safety Alarms</div><div class="v">${st.alarms}</div></div>
      </div>
      <div class="charts">
        <div class="card"><h3>Gas Level Timeline <span>Last 60 readings</span></h3>${trendSvg}</div>
        <div class="card"><h3>Safety Breakdown <span>Distribution</span></h3>${donutSvg}</div>
      </div>
      <div class="card">
        <h3>Daily Peak vs Average Gas Comparison <span>${escapeHtml(periodDisplayName(period))}</span></h3>
        ${dailyBarSvg}
      </div>
      <div class="card">
        <h3>Day-by-Day Safety Summary <span>${dailyRows.length} day(s)</span></h3>
        <table>
          <thead><tr><th>Date</th><th>Samples</th><th>Avg ADC</th><th>Peak ADC</th><th>Max PPM</th><th>Vent Events</th><th>Alarms</th><th>Status</th></tr></thead>
          <tbody>${dailyTableHtml}</tbody>
        </table>
      </div>
      <div class="card">
        <h3>${logSectionTitle}</h3>
        <table>
          <thead><tr><th>Time</th><th>Gas (ADC / PPM)</th><th>Climate</th><th>Light</th><th>Fan / Window</th><th>Status</th></tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
      <div class="footer">
        <span>HomeSaver AI &bull; Local ESP32 Gas Protection System</span>
        <span>Printed on ${escapeHtml(new Date().toLocaleDateString())}</span>
      </div>
      <div class="actions">
        <button class="btn sec" onclick="window.close()">Close</button>
        <button class="btn primary" onclick="window.print()">Print / Save PDF</button>
      </div>
    </div>
  </div></body></html>`;

  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  const blobUrl = URL.createObjectURL(blob);
  const win = window.open(blobUrl, "_blank");
  if (!win) {
    // Popup blocked fallback: print seamlessly via hidden iframe (never blank)
    let frame = document.getElementById("hsPrintFrame");
    if (!frame) {
      frame = document.createElement("iframe");
      frame.id = "hsPrintFrame";
      frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;";
      document.body.appendChild(frame);
    }
    frame.srcdoc = html;
    frame.onload = () => {
      try {
        frame.contentWindow.focus();
        frame.contentWindow.print();
      } catch (_) {}
    };
  }
}

function exportHistoryCsv() {
  if (!state.history.length) {
    alert("No history samples to export yet.");
    return;
  }
  const rows = ["Date,Time,Source,ADC,PPM,LEL_Percent,Temp_C,Humidity_Pct,Light_Pct,Light_State,Fan,Window,Safety_Score,Status"];
  state.history.forEach((r) => rows.push(`${r.date || ""},${r.time},${r.source},${r.adc},${r.ppm},${r.lel},${r.tempC ?? ""},${r.humidity ?? ""},${r.lightPct ?? ""},${r.lightState || ""},${r.fan},${r.win || "CLOSED"},${r.safetyScore ?? ""},${r.status}`));
  const blob = new Blob([rows.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `HomeSaver_MultiSensor_Report_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

/* ==================== UI RENDERING & CHARTS ==================== */
function updateUI() {
  const live = isLiveSource();

  $("bleDot").className = "dot" + (state.bleConnected ? " online" : "");
  $("bleBtnText").textContent = state.bleConnected ? "BLE Live" : "Bluetooth";
  $("bleConnectBtn").classList.toggle("connected", state.bleConnected);

  $("usbDot").className = "dot" + (state.usbConnected ? " online" : "");
  $("usbBtnText").textContent = state.usbConnected ? "USB Live" : "USB";
  $("usbConnectBtn").classList.toggle("connected", state.usbConnected);

  $("simToggleBtn").textContent = `Demo Sim: ${state.simEnabled ? "ON" : "OFF"}`;
  $("simToggleBtn").classList.toggle("soft-active", state.simEnabled);
  $("simGasLabel").textContent = state.simEnabled ? Math.round(state.gas) : 0;

  if ($("topbarLiveDot")) $("topbarLiveDot").className = "dot" + (live ? " online" : "");
  if ($("topbarLiveLabel")) {
    $("topbarLiveLabel").textContent = state.bleConnected ? "BLE Live" : state.usbConnected ? "USB Live" : state.remoteSynced ? "Wi-Fi Live" : state.simEnabled ? "Demo" : "Standby";
  }

  $("heroBanner").classList.toggle("alert-mode", live && (state.alarm || state.emergency));
  $("streamLiveVal").textContent = `${live ? Math.round(state.gas) : 0} ADC`;
  $("heroQuickHint").textContent = live
    ? `${activeSourceLabel()} • Trend ${state.slope >= 0 ? "+" : ""}${state.slope.toFixed(1)} ADC/s • Tap any card`
    : "ESP32 Offline (0 ADC) • Tap any card to control";

  // Hero compact gas readout + Bento cards
  const gasBadge = state.fault ? "FAULT" : state.alarm ? "ALERT" : state.preAlarm ? "PRE-ALARM" : "Safe";
  if ($("heroGasMini")) {
    $("heroGasMini").textContent = live
      ? `${state.ppm} ppm · ${state.lel.toFixed(1)}% LEL · ${gasBadge}`
      : "0 ppm · 0.0% LEL · Offline";
  }
  if ($("gasAdcVal")) $("gasAdcVal").textContent = live ? Math.round(state.gas) : 0;
  if ($("gasPpmVal")) {
    $("gasPpmVal").textContent = live
      ? `${state.ppm} ppm • ${state.lel.toFixed(1)}% LEL • ${gasBadge}`
      : "0 ppm • 0.0% LEL • Offline";
  }

  $("fanModeVal").textContent = state.fanMode;
  $("fanStateSub").textContent = `Fan ${state.fanOn ? "RUNNING" : "OFF"} • ${state.relayLow ? "Active-LOW" : "Active-HIGH"} • Tap to cycle`;
  if ($("cardFan")) $("cardFan").classList.toggle("is-running", live && Boolean(state.fanOn));
  const flipBtn = document.querySelector('[data-cmd="RELAY:FLIP"]');
  if (flipBtn) flipBtn.textContent = `Relay: ${state.relayLow ? "Active-LOW" : "Active-HIGH"} (Flip)`;
  ["ON", "AUTO", "OFF"].forEach((m) => {
    const b = document.querySelector(`[data-cmd="FAN:${m}"]`);
    if (b) b.classList.toggle("plum", state.fanMode === m);
  });
  ["OPEN", "AUTO", "CLOSE"].forEach((m) => {
    const b = document.querySelector(`[data-cmd="WINDOW:${m}"]`);
    if (b) b.classList.toggle("plum", state.windowMode === m);
  });

  $("safetyScoreVal").textContent = live ? state.safetyScore : 0;
  let forecastTxt = "Connect ESP32 for live score";
  if (live) {
    if (state.fault) forecastTxt = "EQUIPMENT FAULT • Check sensor wiring";
    else if (state.alarm) forecastTxt = "Leak detected • Ventilating";
    else if (state.preAlarm) forecastTxt = "PREDICTIVE PRE-ALARM • Pre-ventilating";
    else if (state.slope > 12 && state.gas < state.thresh) {
      const secs = Math.max(1, Math.round((state.thresh - state.gas) / state.slope));
      forecastTxt = `Rising • ~${secs}s to alarm`;
    } else {
      forecastTxt = "Air quality stable";
    }
  }
  $("riskForecastSub").textContent = forecastTxt;

  // Servo Window Card
  $("windowModeVal").textContent = state.windowMode;
  $("windowStateSub").textContent = `${state.windowOpen ? "Open (90°)" : "Closed (0°)"} • Tap to cycle`;

  $("chartMeta").textContent = `Threshold: ${state.thresh} ADC • ${activeSourceLabel()}`;

  const boostOn = live && state.fanOn && state.windowOpen;
  $("buzzerVal").textContent = boostOn ? "ACTIVE" : "READY";
  $("buzzerSub").textContent = boostOn ? "Air boosting • Tap for Auto" : "1-tap fan + open window";

  const activeProf = state.thresh <= 1150 ? "SLEEP" : state.thresh <= 1350 ? "AWAY" : "HOME";
  $("emergVal").textContent = state.emergency ? "LOCKDOWN" : activeProf;
  $("emergSub").textContent = state.emergency ? "Emergency active • Tap to clear" : `${state.thresh} ADC • Tap to switch`;
  if ($("cardSimulate")) {
    $("cardSimulate").classList.toggle("live-test-active", state.liveDemoActive);
    if ($("simCardTitle")) $("simCardTitle").textContent = state.liveDemoActive ? "Stop Live Gas Test" : "Simulate Gas Leak";
    if ($("simCardIcon")) $("simCardIcon").textContent = state.liveDemoActive ? "×" : "+";
    if ($("simCardSub")) $("simCardSub").textContent = state.liveDemoActive ? "LIVE TEST ACTIVE • Real Buzzer + Fan + Servo running" : "Live demo: real Buzzer + Fan + Servo + gas spike";
  }

  // Climate (DHT11) Card
  const climCard = $("cardClimate");
  if (climCard) climCard.classList.toggle("card-heat-alert", live && state.heatAlert);
  if ($("tempHumVal")) {
    if (!live) $("tempHumVal").textContent = "--°C";
    else if (!state.dhtOk) $("tempHumVal").textContent = "Check P14";
    else $("tempHumVal").textContent = `${Number(state.tempC).toFixed(1)}°C`;
  }
  if ($("tempHumSub")) {
    if (!live) $("tempHumSub").textContent = "Humidity --% • Offline";
    else if (!state.dhtOk) $("tempHumSub").textContent = "DHT11 not detected • Check P14";
    else if (state.heatAlert) $("tempHumSub").textContent = `HIGH HEAT ALERT • ${Math.round(state.humidity)}% RH`;
    else $("tempHumSub").textContent = `Humidity ${Math.round(state.humidity)}% • Safe`;
  }
  if ($("climateComfortTag")) {
    const t = Number(state.tempC || 0);
    const h = Number(state.humidity || 0);
    if (!live) $("climateComfortTag").textContent = "Standby";
    else if (!state.dhtOk) $("climateComfortTag").textContent = "Check P14";
    else if (state.heatAlert || t >= 35) $("climateComfortTag").textContent = "Hot";
    else if (t >= 28) $("climateComfortTag").textContent = "Warm";
    else if (t <= 17) $("climateComfortTag").textContent = "Cool";
    else if (h >= 70) $("climateComfortTag").textContent = "Humid";
    else $("climateComfortTag").textContent = "Cozy";
  }

  // Ambient Light (LDR) Card
  if ($("lightPctVal")) {
    if (!live) $("lightPctVal").textContent = "--%";
    else if (state.ldrHealth !== "OK") $("lightPctVal").textContent = "Check P35";
    else $("lightPctVal").textContent = `${Math.round(state.lightPct)}%`;
  }
  if ($("lightStateSub")) {
    if (!live) $("lightStateSub").textContent = "Offline • P35";
    else if (state.ldrHealth !== "OK") $("lightStateSub").textContent = "LDR disconnected • Check 3V3/AO";
    else $("lightStateSub").textContent = `${state.lightState} • Live (P35)`;
  }

  updateWiringAlertBanner(live);
  updateSmartFusionUI(live);
  updateHardwareDiagnosticsUI(live);

  drawHeroWave();
  drawStreamChart("gasChart", state.streamPoints);
}

function updateSmartFusionUI(live) {
  const card = $("smartFusionCard");
  const summaryEl = $("fusionSummaryText");
  const gasChip = $("fusionGasChip");
  const climChip = $("fusionClimateChip");
  const lightChip = $("fusionLightChip");
  const actionBtn = $("fusionActionBtn");
  if (!card || !summaryEl) return;

  if (!live) {
    card.classList.remove("alert-fusion");
    setDiagBadge("fusionModeBadge", "Standby", "offline");
    summaryEl.textContent = "Connect ESP32 to activate real-time Gas + Climate + Light safety fusion.";
    if (gasChip) gasChip.textContent = "Offline";
    if (climChip) climChip.textContent = "Offline";
    if (lightChip) lightChip.textContent = "Offline";
    if (actionBtn) { actionBtn.textContent = "Connect"; actionBtn.dataset.fusionCmd = "OPEN_HUB"; }
    return;
  }

  const ratio = state.thresh > 0 ? state.gas / state.thresh : 0;
  const isNight = state.ldrHealth === "OK" && state.lightState === "Dark";
  const highHeat = state.dhtOk && (state.heatAlert || state.tempC >= 45);
  const warmHeat = state.dhtOk && state.tempC >= 36;
  const highHum = state.dhtOk && state.humidity >= 75;

  if (gasChip) {
    gasChip.textContent = state.alarm ? `ALERT · ${Math.round(state.gas)} ADC` : `${Math.round(state.gas)} ADC · ${state.ppm} ppm`;
  }
  if (climChip) {
    climChip.textContent = state.dhtOk
      ? `${Number(state.tempC).toFixed(1)}°C · ${Math.round(state.humidity)}% RH`
      : "Check P14 (Offline)";
  }
  if (lightChip) {
    lightChip.textContent = state.ldrHealth === "OK"
      ? `${Math.round(state.lightPct)}% · ${isNight ? "Night Guard" : state.lightState}`
      : "Check P35 (Offline)";
  }

  if (state.emergency || (state.alarm && highHeat)) {
    card.classList.add("alert-fusion");
    setDiagBadge("fusionModeBadge", "Critical Fusion Alert", "fault");
    summaryEl.textContent = "Multi-sensor emergency active: exhaust fan ON, window shutter OPEN (90°), buzzer + phone push triggered.";
    if (actionBtn) { actionBtn.textContent = "Clear Alert"; actionBtn.dataset.fusionCmd = "EMERGENCY:OFF"; }
  } else if (state.alarm || highHeat) {
    card.classList.add("alert-fusion");
    setDiagBadge("fusionModeBadge", highHeat ? "High Heat Alert" : "Gas Leak Active", "fault");
    summaryEl.textContent = highHeat
      ? `High temperature (${Number(state.tempC).toFixed(1)}°C) detected — auto-ventilation and lock-screen alerts active.`
      : `Elevated gas (${Math.round(state.gas)} ADC${isNight ? " during Night Guard" : ""}) — ventilating room automatically.`;
    if (actionBtn) { actionBtn.textContent = "Mute 30s"; actionBtn.dataset.fusionCmd = "BUZZER:MUTE"; }
  } else if (state.fault) {
    card.classList.add("alert-fusion");
    setDiagBadge("fusionModeBadge", "Equipment Fault", "fault");
    summaryEl.textContent = `Sensor hardware fault detected (MQ: ${state.gasHealth}, DHT11: ${state.dhtHealth}) — inspect wiring in Hub Diagnostics.`;
    if (actionBtn) { actionBtn.textContent = "Diagnostics"; actionBtn.dataset.fusionCmd = "OPEN_HUB"; }
  } else if (state.preAlarm) {
    card.classList.remove("alert-fusion");
    setDiagBadge("fusionModeBadge", "Predictive Pre-Alarm", "warn");
    summaryEl.textContent = `Rapid gas rise (+${state.slope.toFixed(1)} ADC/s) detected — ESP32 proactively opened window and started fan before threshold breach.`;
    if (actionBtn) { actionBtn.textContent = "Ventilate Now"; actionBtn.dataset.fusionCmd = "VENTILATE"; }
  } else if (state.warmingUp) {
    card.classList.remove("alert-fusion");
    setDiagBadge("fusionModeBadge", "Sensor Warmup", "warn");
    summaryEl.textContent = "MQ gas heater is warming up — gas alarm suppressed until baseline stabilizes.";
    if (actionBtn) { actionBtn.textContent = "Diagnostics"; actionBtn.dataset.fusionCmd = "OPEN_HUB"; }
  } else if (ratio >= 0.65 || warmHeat || highHum) {
    card.classList.remove("alert-fusion");
    setDiagBadge("fusionModeBadge", "Proactive Advisory", "warn");
    const reasons = [];
    if (ratio >= 0.65) reasons.push(`gas rising (${Math.round(state.gas)} ADC)`);
    if (warmHeat) reasons.push(`warm stove area (${Number(state.tempC).toFixed(1)}°C)`);
    if (highHum) reasons.push(`high humidity (${Math.round(state.humidity)}%)`);
    summaryEl.textContent = `Smart sensors detected ${reasons.join(" + ")}. Tap Ventilate to open window and run exhaust fan.`;
    if (actionBtn) { actionBtn.textContent = "Ventilate Now"; actionBtn.dataset.fusionCmd = "VENTILATE"; }
  } else {
    card.classList.remove("alert-fusion");
    setDiagBadge("fusionModeBadge", isNight ? "Night Guard Active" : "All Clear", "ok");
    const dhtNote = state.dhtOk ? `Climate comfortable (${Number(state.tempC).toFixed(1)}°C, ${Math.round(state.humidity)}% RH).` : "Connect DHT11 on P14 to enable high-temp & climate fusion.";
    summaryEl.textContent = `Gas air quality is clean (${Math.round(state.gas)} ADC). ${dhtNote} ${isNight ? "Night Guard priority is ON for lock-screen alerts." : "Daytime monitoring active."}`;
    if (actionBtn) { actionBtn.textContent = "Calibrate"; actionBtn.dataset.fusionCmd = "CALIBRATE"; }
  }
}

function updateWiringAlertBanner(live) {
  const banner = $("wiringAlertBanner");
  const textEl = $("wiringAlertText");
  if (!banner || !textEl) return;
  if (!live) {
    banner.classList.remove("show");
    return;
  }
  const issues = [];
  if (state.gasHealth === "GND_OPEN" || state.gas >= 4090) {
    issues.push(`Gas Sensor pinned at ${Math.round(state.gas)} — check resistor GND wire on breadboard rail`);
  } else if (state.gasHealth === "DISCONNECTED") {
    issues.push("Gas Sensor reading 0 — check MQ AO wire on P34");
  }
  if (state.dhtHealth !== "OK" || !state.dhtOk) {
    issues.push("DHT11 not responding — check DATA wire on P14 & 3V3 power");
  }
  if (state.ldrHealth !== "OK") {
    issues.push("LDR Light Sensor disconnected — check AO wire on P35");
  }
  if (issues.length) {
    textEl.textContent = issues.join(" | ");
    banner.classList.add("show");
  } else {
    banner.classList.remove("show");
  }
}

function setDiagBadge(id, text, cls) {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.className = `diag-badge ${cls}`;
}

function updateHardwareDiagnosticsUI(live) {
  if (!live) {
    if ($("diagGasVal")) $("diagGasVal").textContent = "-- ADC";
    if ($("diagDhtVal")) $("diagDhtVal").textContent = "--°C · --%";
    if ($("diagLdrVal")) $("diagLdrVal").textContent = "--% · --";
    if ($("diagLinkVal")) $("diagLinkVal").textContent = "Disconnected";
    setDiagBadge("diagGasBadge", "Offline", "offline");
    setDiagBadge("diagDhtBadge", "Offline", "offline");
    setDiagBadge("diagLdrBadge", "Offline", "offline");
    setDiagBadge("diagLinkBadge", "Offline", "offline");
    setDiagBadge("diagSummaryBadge", "Offline", "offline");
    return;
  }

  let faults = 0;
  // Gas Sensor
  if ($("diagGasVal")) $("diagGasVal").textContent = `${Math.round(state.gas)} ADC${state.warmingUp ? " (Warming up)" : ""}`;
  if (state.gasHealth === "GND_OPEN" || state.gas >= 4090) {
    setDiagBadge("diagGasBadge", "Wiring Fault", "fault");
    faults++;
  } else if (state.gasHealth === "DISCONNECTED") {
    setDiagBadge("diagGasBadge", "Disconnected", "warn");
    faults++;
  } else {
    setDiagBadge("diagGasBadge", "Connected", "ok");
  }

  // DHT11
  if (state.dhtOk && state.dhtHealth === "OK") {
    if ($("diagDhtVal")) $("diagDhtVal").textContent = `${Number(state.tempC).toFixed(1)}°C · ${Math.round(state.humidity)}% RH`;
    setDiagBadge("diagDhtBadge", state.heatAlert ? "Heat Alert" : "Connected", state.heatAlert ? "fault" : "ok");
  } else {
    if ($("diagDhtVal")) $("diagDhtVal").textContent = "Check P14 / 3V3";
    setDiagBadge("diagDhtBadge", "Disconnected", "warn");
    faults++;
  }

  // LDR
  if (state.ldrHealth === "OK") {
    if ($("diagLdrVal")) $("diagLdrVal").textContent = `${Math.round(state.lightPct)}% · ${state.lightState}`;
    setDiagBadge("diagLdrBadge", "Connected", "ok");
  } else {
    if ($("diagLdrVal")) $("diagLdrVal").textContent = "Check P35 / 3V3";
    setDiagBadge("diagLdrBadge", "Disconnected", "warn");
    faults++;
  }

  // ESP32 Link
  if ($("diagLinkVal")) $("diagLinkVal").textContent = activeSourceLabel();
  setDiagBadge("diagLinkBadge", "Connected", "ok");

  if (faults === 0) setDiagBadge("diagSummaryBadge", "All Healthy", "ok");
  else setDiagBadge("diagSummaryBadge", `${faults} Issue${faults > 1 ? "s" : ""} Found`, "fault");
}

// Seamless Hero Wave starting from y=48 (where the spiral coral dot ends!)
function drawHeroWave() {
  const canvas = $("heroStreamChart");
  if (!canvas || !canvas.clientWidth || !canvas.clientHeight) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const pts = state.streamPoints;
  const anchorY = h * (48 / 76); // Matches spiral coral dot exact vertical ratio on both desktop & mobile
  const maxVal = Math.max(state.thresh * 1.25, ...pts, 1800);
  const stepX = pts.length > 1 ? (w - 4) / (pts.length - 1) : w;
  const topPad = Math.max(12, h * 0.28);
  const botPad = Math.max(6, h * 0.14);
  const usableH = Math.max(8, h - topPad - botPad);

  ctx.beginPath();
  pts.forEach((v, i) => {
    const x = i * stepX;
    const rawY = isLiveSource() ? (h - botPad) - (Math.min(v, maxVal) / maxVal) * usableH : anchorY;
    const blend = Math.min(1, i / 5);
    const y = anchorY * (1 - blend) + rawY * blend;
    if (i === 0) ctx.moveTo(0, anchorY);
    else ctx.lineTo(x, y);
  });

  const bannerEl = $("heroBanner");
  const isDarkBanner = bannerEl && (
    bannerEl.classList.contains("weather-night") ||
    bannerEl.classList.contains("weather-night-cloudy") ||
    bannerEl.classList.contains("weather-night-rainy") ||
    bannerEl.classList.contains("weather-stormy")
  );
  ctx.strokeStyle = state.alarm && isLiveSource()
    ? (isDarkBanner ? "#ff6b62" : "#d64c44")
    : (isDarkBanner ? "rgba(232, 240, 255, 0.85)" : "#2e2930");
  ctx.lineWidth = isDarkBanner ? 1.6 : 1.65;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.stroke();

  // Soft dot at the live tip
  const lastVal = pts[pts.length - 1] || 0;
  const tipY = isLiveSource() ? (h - botPad) - (Math.min(lastVal, maxVal) / maxVal) * usableH : anchorY;
  ctx.beginPath();
  ctx.arc(w - 4, tipY, 3.8, 0, Math.PI * 2);
  ctx.fillStyle = state.alarm && isLiveSource() ? (isDarkBanner ? "#ff6b62" : "#d64c44") : "#f08a5d";
  ctx.fill();
}

function drawStreamChart(canvasId, points) {
  const canvas = $(canvasId);
  if (!canvas || !canvas.clientWidth || !canvas.clientHeight) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const maxVal = Math.max(state.thresh * 1.25, ...points, 1800);
  const padTop = 18;
  const padBot = 14;
  const plotH = h - padTop - padBot;
  const toY = (v) => padTop + plotH - (Math.min(v, maxVal) / maxVal) * plotH;

  // Subtle horizontal gridlines
  ctx.strokeStyle = "rgba(82, 59, 86, 0.08)";
  ctx.lineWidth = 1;
  for (let g = 0; g <= 3; g++) {
    const gy = padTop + (plotH * g) / 3;
    ctx.beginPath();
    ctx.moveTo(0, gy);
    ctx.lineTo(w, gy);
    ctx.stroke();
  }

  // Alarm threshold dashed line
  const ty = toY(state.thresh);
  ctx.save();
  ctx.setLineDash([5, 5]);
  ctx.strokeStyle = "rgba(240, 138, 93, 0.78)";
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(0, ty);
  ctx.lineTo(w, ty);
  ctx.stroke();
  ctx.fillStyle = "#b85832";
  ctx.font = "700 10px system-ui, sans-serif";
  ctx.fillText(`Limit ${state.thresh} ADC`, 6, Math.max(11, ty - 5));
  ctx.restore();

  if (!points.length) return;
  const stepX = points.length > 1 ? w / (points.length - 1) : w;
  const coords = points.map((v, i) => ({ x: i * stepX, y: toY(v), v }));

  // Smooth spline path
  ctx.beginPath();
  ctx.moveTo(coords[0].x, coords[0].y);
  for (let i = 0; i < coords.length - 1; i++) {
    const curr = coords[i];
    const next = coords[i + 1];
    const mx = (curr.x + next.x) / 2;
    const my = (curr.y + next.y) / 2;
    ctx.quadraticCurveTo(curr.x, curr.y, mx, my);
  }
  const lastPt = coords[coords.length - 1];
  ctx.lineTo(lastPt.x, lastPt.y);

  const isHistory = canvasId === "historyChart";
  const strokeColor = state.alarm && isLiveSource() && !isHistory ? "#d64c44" : (isHistory ? "#523b56" : "#3f5851");
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = 2.6;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.stroke();

  ctx.lineTo(w, h);
  ctx.lineTo(0, h);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  if (state.alarm && isLiveSource() && !isHistory) {
    grad.addColorStop(0, "rgba(214, 76, 68, 0.26)");
    grad.addColorStop(1, "rgba(214, 76, 68, 0.0)");
  } else if (isHistory) {
    grad.addColorStop(0, "rgba(82, 59, 86, 0.22)");
    grad.addColorStop(0.65, "rgba(153, 184, 180, 0.14)");
    grad.addColorStop(1, "rgba(153, 184, 180, 0.0)");
  } else {
    grad.addColorStop(0, "rgba(153, 184, 180, 0.34)");
    grad.addColorStop(1, "rgba(153, 184, 180, 0.0)");
  }
  ctx.fillStyle = grad;
  ctx.fill();

  // Peak dot highlight
  let peakPt = coords[0];
  coords.forEach((p) => { if (p.v > peakPt.v) peakPt = p; });
  if (peakPt.v > 0) {
    ctx.beginPath();
    ctx.arc(peakPt.x, peakPt.y, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = "#f08a5d";
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#ffffff";
    ctx.stroke();
  }
}

function _prepCanvas(id) {
  const canvas = $(id);
  if (!canvas || !canvas.clientWidth || !canvas.clientHeight) return null;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

function drawGasBucketChart(report) {
  const prep = _prepCanvas("historyChart");
  if (!prep || !report) return;
  const { ctx, w, h } = prep;
  const buckets = Array.isArray(report.buckets) ? report.buckets : [];
  const thresh = Number(report.thresh || state.thresh || 1500);
  const active = buckets.filter((b) => b.count > 0 && b.avgAdc !== null);
  const maxVal = Math.max(thresh * 1.18, ...active.map((b) => b.maxAdc || 0), 800);

  const padL = 40, padR = 12, padT = 16, padB = 24;
  const plotW = Math.max(10, w - padL - padR);
  const plotH = Math.max(10, h - padT - padB);
  const xOf = (i) => padL + (buckets.length <= 1 ? plotW / 2 : (i / (buckets.length - 1)) * plotW);
  const yOf = (v) => padT + plotH - (Math.min(Math.max(0, v), maxVal) / maxVal) * plotH;

  // Horizontal grid + Y labels
  ctx.strokeStyle = "rgba(35, 32, 38, 0.08)";
  ctx.fillStyle = "#6c7874";
  ctx.font = "600 9.5px system-ui, sans-serif";
  ctx.textAlign = "right";
  [0, 0.5, 1].forEach((f) => {
    const val = Math.round(maxVal * f);
    const y = yOf(val);
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    ctx.fillText(String(val), padL - 6, y + 3);
  });

  // Dashed alarm threshold
  const ty = yOf(thresh);
  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = "rgba(214, 76, 68, 0.72)";
  ctx.lineWidth = 1.25;
  ctx.beginPath(); ctx.moveTo(padL, ty); ctx.lineTo(w - padR, ty); ctx.stroke();
  ctx.restore();
  ctx.fillStyle = "#c43830";
  ctx.font = "700 9px system-ui, sans-serif";
  ctx.textAlign = "right";
  ctx.fillText(`Limit ${thresh}`, w - padR - 2, Math.max(padT + 9, ty - 4));

  // X-axis sparse labels
  const stepLbl = buckets.length > 14 ? Math.ceil(buckets.length / 6) : Math.max(1, Math.ceil(buckets.length / 6));
  ctx.fillStyle = "#6c7874";
  ctx.font = "600 9.5px system-ui, sans-serif";
  ctx.textAlign = "center";
  buckets.forEach((b, i) => {
    if (i === 0 || i === buckets.length - 1 || i % stepLbl === 0) {
      ctx.fillText(b.label, xOf(i), h - 7);
    }
  });

  if (!active.length) {
    ctx.fillStyle = "#7a8783";
    ctx.font = "600 11.5px system-ui, sans-serif";
    ctx.fillText("No readings yet", padL + plotW / 2, padT + plotH / 2);
    return;
  }

  // Min-Max shaded peak range band
  const pts = buckets.map((b, i) => (b.count > 0 ? { x: xOf(i), avg: yOf(b.avgAdc), hi: yOf(b.maxAdc), lo: yOf(b.minAdc), b } : null)).filter(Boolean);
  if (pts.length > 1) {
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].hi);
    pts.forEach((p) => ctx.lineTo(p.x, p.hi));
    for (let i = pts.length - 1; i >= 0; i--) ctx.lineTo(pts[i].x, pts[i].lo);
    ctx.closePath();
    ctx.fillStyle = "rgba(240, 138, 93, 0.18)";
    ctx.fill();
  }

  // Average area fill
  if (pts.length > 1) {
    ctx.beginPath();
    ctx.moveTo(pts[0].x, padT + plotH);
    pts.forEach((p) => ctx.lineTo(p.x, p.avg));
    ctx.lineTo(pts[pts.length - 1].x, padT + plotH);
    ctx.closePath();
    const g = ctx.createLinearGradient(0, padT, 0, padT + plotH);
    g.addColorStop(0, "rgba(82, 59, 86, 0.24)");
    g.addColorStop(1, "rgba(82, 59, 86, 0.02)");
    ctx.fillStyle = g;
    ctx.fill();
  }

  // Average line
  ctx.beginPath();
  pts.forEach((p, i) => { if (i === 0) ctx.moveTo(p.x, p.avg); else ctx.lineTo(p.x, p.avg); });
  ctx.strokeStyle = "#523b56";
  ctx.lineWidth = 2.4;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.stroke();

  // Dots (highlight peak in coral!)
  let peakPt = pts[0];
  pts.forEach((p) => { if ((p.b.maxAdc || 0) > (peakPt.b.maxAdc || 0)) peakPt = p; });
  pts.forEach((p) => {
    const isPeak = p === peakPt;
    ctx.beginPath();
    ctx.arc(p.x, isPeak ? p.hi : p.avg, isPeak ? 4.5 : 2.6, 0, Math.PI * 2);
    ctx.fillStyle = isPeak ? "#f08a5d" : "#523b56";
    ctx.fill();
    if (isPeak) { ctx.lineWidth = 2; ctx.strokeStyle = "#ffffff"; ctx.stroke(); }
  });
}

function drawHistoryDistChart(rowsInput = null, breakdownInput = null) {
  const prep = _prepCanvas("historyDistChart");
  if (!prep) return;
  const { ctx, w, h } = prep;
  let safe = 0, elevated = 0, preAlarm = 0, alarm = 0, heatAlert = 0, fault = 0, total = 0;

  if (breakdownInput && typeof breakdownInput.total === "number") {
    safe = breakdownInput.safe || 0;
    elevated = breakdownInput.elevated || 0;
    preAlarm = breakdownInput.preAlarm || 0;
    alarm = breakdownInput.alarm || 0;
    heatAlert = breakdownInput.heatAlert || 0;
    fault = breakdownInput.fault || 0;
    total = breakdownInput.total || 0;
  } else {
    const rows = Array.isArray(rowsInput) ? rowsInput : getHistoryForPeriod();
    total = rows.length;
    rows.forEach((r) => {
      if (r.status === "ALARM" || r.status === "EMERGENCY" || r.adc >= state.thresh) alarm++;
      else if (r.status === "HEAT ALERT") heatAlert++;
      else if (r.status === "PRE-ALARM") preAlarm++;
      else if (r.status === "FAULT") fault++;
      else if (r.adc >= state.thresh * 0.72) elevated++;
      else safe++;
    });
  }

  const safePct = total ? Math.round((safe / total) * 100) : 0;
  const hint = $("distSummaryHint");
  if (hint) hint.textContent = total ? `${safePct}% Safe` : "No samples";

  const segments = [
    { label: "Safe", count: safe, color: "#5d978e" },
    { label: "Elevated", count: elevated, color: "#e5ac8c" },
    { label: "Pre-Alarm", count: preAlarm, color: "#d9923b" },
    { label: "Gas Alarm", count: alarm, color: "#d64c44" },
    { label: "Heat", count: heatAlert, color: "#c95b36" },
    { label: "Fault", count: fault, color: "#7d7288" },
  ];

  // Responsive Donut Ring (zero legend collision even on 280px narrow phones!)
  const isNarrow = w < 350;
  const r = isNarrow ? Math.min(w * 0.175, h * 0.31, 44) : Math.min(w * 0.22, h * 0.36, 56);
  const cx = Math.max(r + 12, isNarrow ? w * 0.24 : w * 0.27);
  const cy = h * 0.5;
  const lw = Math.max(10, r * 0.31);

  if (!total) {
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.strokeStyle = "#dce7e3"; ctx.lineWidth = lw; ctx.stroke();
  } else {
    let startA = -Math.PI / 2;
    segments.forEach((seg) => {
      if (!seg.count) return;
      const sweep = (seg.count / total) * Math.PI * 2;
      ctx.beginPath(); ctx.arc(cx, cy, r, startA, startA + sweep);
      ctx.strokeStyle = seg.color; ctx.lineWidth = lw; ctx.lineCap = "butt"; ctx.stroke();
      startA += sweep;
    });
  }
  ctx.fillStyle = "#192421";
  ctx.font = `800 ${isNarrow ? 15 : 19}px system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.fillText(total ? `${safePct}%` : "--", cx, cy + 4);
  ctx.fillStyle = "#62736e";
  ctx.font = `700 ${isNarrow ? 8.5 : 9.5}px system-ui, sans-serif`;
  ctx.fillText("SAFE", cx, cy + (isNarrow ? 14 : 17));

  // Right: Compact Clean Legend
  const lx = cx + r + (isNarrow ? 16 : 22);
  const rowH = Math.min(isNarrow ? 21 : 24, (h - 20) / segments.length);
  const topY = cy - (segments.length * rowH) / 2 + 7;
  ctx.textAlign = "left";
  segments.forEach((seg, i) => {
    const y = topY + i * rowH;
    const pct = total ? Math.round((seg.count / total) * 100) : 0;
    ctx.fillStyle = seg.color;
    ctx.beginPath(); ctx.roundRect(lx, y - 4, 9, 9, 3); ctx.fill();
    ctx.fillStyle = "#23302c";
    ctx.font = `700 ${isNarrow ? 10 : 11}px system-ui, sans-serif`;
    ctx.fillText(seg.label, lx + 14, y + 4);
    ctx.fillStyle = "#5c6c67";
    ctx.font = `700 ${isNarrow ? 9.8 : 10.5}px system-ui, sans-serif`;
    ctx.textAlign = "right";
    ctx.fillText(`${pct}%`, w - 6, y + 4);
    ctx.textAlign = "left";
  });
}

function drawClimateBucketChart(report) {
  const prep = _prepCanvas("historyClimateChart");
  if (!prep || !report) return;
  const { ctx, w, h } = prep;
  const buckets = Array.isArray(report.buckets) ? report.buckets : [];
  const tPts = buckets.map((b, i) => (b.avgTemp !== null && b.avgTemp !== undefined ? { i, v: b.avgTemp } : null)).filter(Boolean);
  const hPts = buckets.map((b, i) => (b.avgHum !== null && b.avgHum !== undefined ? { i, v: b.avgHum } : null)).filter(Boolean);

  const padL = 34, padR = 34, padT = 18, padB = 24;
  const plotW = Math.max(10, w - padL - padR);
  const plotH = Math.max(10, h - padT - padB);
  const xOf = (i) => padL + (buckets.length <= 1 ? plotW / 2 : (i / (buckets.length - 1)) * plotW);

  const minT = tPts.length ? Math.floor(Math.min(...tPts.map((p) => p.v)) - 2) : 10;
  const maxT = tPts.length ? Math.ceil(Math.max(...tPts.map((p) => p.v)) + 2) : 40;
  const yT = (v) => padT + plotH - ((v - minT) / Math.max(1, maxT - minT)) * plotH;
  const yH = (v) => padT + plotH - (Math.min(100, Math.max(0, v)) / 100) * plotH;

  ctx.strokeStyle = "rgba(35, 32, 38, 0.08)";
  [0, 0.5, 1].forEach((f) => {
    const y = padT + plotH * (1 - f);
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    ctx.fillStyle = "#b5562b"; ctx.font = "700 9px system-ui, sans-serif"; ctx.textAlign = "right";
    ctx.fillText(`${Math.round(minT + (maxT - minT) * f)}°`, padL - 5, y + 3);
    ctx.fillStyle = "#526a94"; ctx.textAlign = "left";
    ctx.fillText(`${Math.round(f * 100)}%`, w - padR + 5, y + 3);
  });

  const stepLbl = Math.max(1, Math.ceil(buckets.length / 6));
  ctx.fillStyle = "#6c7874"; ctx.font = "600 9.5px system-ui, sans-serif"; ctx.textAlign = "center";
  buckets.forEach((b, i) => { if (i === 0 || i === buckets.length - 1 || i % stepLbl === 0) ctx.fillText(b.label, xOf(i), h - 7); });

  if (!tPts.length && !hPts.length) {
    ctx.fillStyle = "#7a8783"; ctx.font = "600 11.5px system-ui, sans-serif";
    ctx.fillText("No DHT11 data", padL + plotW / 2, padT + plotH / 2);
    return;
  }

  if (hPts.length) {
    ctx.beginPath();
    hPts.forEach((p, idx) => { const x = xOf(p.i), y = yH(p.v); if (idx === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
    ctx.strokeStyle = "#6d84b0"; ctx.lineWidth = 2.2; ctx.lineJoin = "round"; ctx.stroke();
    hPts.forEach((p) => { ctx.beginPath(); ctx.arc(xOf(p.i), yH(p.v), 2.5, 0, Math.PI * 2); ctx.fillStyle = "#6d84b0"; ctx.fill(); });
  }
  if (tPts.length) {
    ctx.beginPath();
    tPts.forEach((p, idx) => { const x = xOf(p.i), y = yT(p.v); if (idx === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
    ctx.strokeStyle = "#e0754a"; ctx.lineWidth = 2.4; ctx.lineJoin = "round"; ctx.stroke();
    tPts.forEach((p) => { ctx.beginPath(); ctx.arc(xOf(p.i), yT(p.v), 2.7, 0, Math.PI * 2); ctx.fillStyle = "#e0754a"; ctx.fill(); });
  }

  // Tiny inline legend
  ctx.font = "700 9.5px system-ui, sans-serif"; ctx.textAlign = "left";
  ctx.fillStyle = "#e0754a"; ctx.fillText("● Temp °C", padL + 2, 11);
  ctx.fillStyle = "#6d84b0"; ctx.fillText("● Humidity %", padL + 66, 11);
}

function drawScoreBucketChart(report) {
  const prep = _prepCanvas("historyScoreChart");
  if (!prep || !report) return;
  const { ctx, w, h } = prep;
  const buckets = Array.isArray(report.buckets) ? report.buckets : [];
  const padL = 30, padR = 10, padT = 16, padB = 24;
  const plotW = Math.max(10, w - padL - padR);
  const plotH = Math.max(10, h - padT - padB);
  const slotW = plotW / Math.max(1, buckets.length);
  const barW = Math.max(3, Math.min(20, slotW * 0.64));

  ctx.strokeStyle = "rgba(35, 32, 38, 0.08)";
  ctx.fillStyle = "#6c7874"; ctx.font = "600 9.5px system-ui, sans-serif"; ctx.textAlign = "right";
  [0, 50, 100].forEach((val) => {
    const y = padT + plotH - (val / 100) * plotH;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    ctx.fillText(String(val), padL - 5, y + 3);
  });

  const stepLbl = Math.max(1, Math.ceil(buckets.length / 6));
  let any = false;
  buckets.forEach((b, i) => {
    const cx = padL + i * slotW + slotW / 2;
    if (i === 0 || i === buckets.length - 1 || i % stepLbl === 0) {
      ctx.fillStyle = "#6c7874"; ctx.font = "600 9px system-ui, sans-serif"; ctx.textAlign = "center";
      ctx.fillText(b.label, cx, h - 7);
    }
    if (b.count > 0 && b.avgScore !== null) {
      any = true;
      const sc = Math.max(0, Math.min(100, b.avgScore));
      const bh = Math.max(4, (sc / 100) * plotH);
      const y = padT + plotH - bh;
      ctx.fillStyle = sc >= 80 ? "#5d978e" : (sc >= 50 ? "#d9923b" : "#d64c44");
      ctx.beginPath();
      ctx.roundRect(cx - barW / 2, y, barW, bh, Math.min(5, barW / 2));
      ctx.fill();
    }
  });
  if (!any) {
    ctx.fillStyle = "#7a8783"; ctx.font = "600 11.5px system-ui, sans-serif"; ctx.textAlign = "center";
    ctx.fillText("No score data yet", padL + plotW / 2, padT + plotH / 2);
  }
}

function drawChatChartCanvas(canvas, chartData) {
  if (!canvas || !chartData) return;
  const pts = chartData.points && chartData.points.length ? chartData.points : [0, 0];
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 320;
  const h = canvas.clientHeight || 120;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const thresh = chartData.thresh || state.thresh;
  const maxVal = Math.max(thresh * 1.2, ...pts, 1800);
  const padY = 14;
  const plotH = h - padY * 2;
  const toY = (v) => padY + plotH - (Math.min(v, maxVal) / maxVal) * plotH;

  // Threshold dashed line
  const ty = toY(thresh);
  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = "rgba(214, 76, 68, 0.55)";
  ctx.beginPath();
  ctx.moveTo(0, ty);
  ctx.lineTo(w, ty);
  ctx.stroke();
  ctx.restore();

  const stepX = pts.length > 1 ? w / (pts.length - 1) : w;
  ctx.beginPath();
  pts.forEach((v, i) => {
    const x = i * stepX;
    const y = toY(v);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = "#523b56";
  ctx.lineWidth = 2.2;
  ctx.lineJoin = "round";
  ctx.stroke();

  ctx.lineTo(w, h);
  ctx.lineTo(0, h);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, "rgba(240, 138, 93, 0.25)");
  grad.addColorStop(1, "rgba(240, 138, 93, 0.0)");
  ctx.fillStyle = grad;
  ctx.fill();

  // Highlight peak dot
  let maxIdx = 0;
  pts.forEach((v, i) => { if (v > pts[maxIdx]) maxIdx = i; });
  if (pts[maxIdx] > 0) {
    ctx.beginPath();
    ctx.arc(maxIdx * stepX, toY(pts[maxIdx]), 4, 0, Math.PI * 2);
    ctx.fillStyle = "#f08a5d";
    ctx.fill();
  }
}

/* ==================== SMART AI SESSIONS (NO EMPTY DUPLICATES) ==================== */
function sessionHasUserMessage(sess) {
  return Boolean(sess && Array.isArray(sess.messages) && sess.messages.some((m) => m.role === "user"));
}

function updateNewSessionBtnState() {
  const btn = $("newSessionBtn");
  if (!btn) return;
  const cur = getActiveSession();
  btn.disabled = !sessionHasUserMessage(cur);
}

function loadSessions() {
  try {
    const raw = localStorage.getItem(STORAGE_SESSIONS);
    state.sessions = raw ? JSON.parse(raw) : [];
  } catch (_) {
    state.sessions = [];
  }
  let seenEmpty = false;
  state.sessions = state.sessions.filter((s) => {
    if (sessionHasUserMessage(s)) return true;
    if (!seenEmpty) { seenEmpty = true; return true; }
    return false;
  });
  if (!state.sessions.length) createNewSession(false, true);
  else state.activeSessionId = state.sessions[0].id;
  renderSessions();
  renderActiveChat();
  updateNewSessionBtnState();
}

function saveSessions() {
  try {
    localStorage.setItem(STORAGE_SESSIONS, JSON.stringify(state.sessions.slice(0, 20)));
  } catch (_) {}
}

function createNewSession(render = true, force = false) {
  const current = getActiveSession();
  if (!force && current && !sessionHasUserMessage(current)) {
    const drawer = $("sessionDrawer");
    if (drawer) drawer.classList.remove("open");
    if ($("chatInput")) $("chatInput").focus();
    return;
  }
  const existingEmpty = state.sessions.find((x) => !sessionHasUserMessage(x));
  if (!force && existingEmpty) {
    state.activeSessionId = existingEmpty.id;
  } else {
    const s = {
      id: "sess_" + Date.now(),
      title: "New Chat",
      messages: [
        {
          role: "assistant",
          content: `Hi ${getUserName()}! I am HomeSaver AI. Ask me to turn on the fan, open the servo window, check air safety, or chart today's gas stats.`,
          actions: [],
        },
      ],
    };
    state.sessions.unshift(s);
    state.activeSessionId = s.id;
    saveSessions();
  }
  const drawer = $("sessionDrawer");
  if (drawer) drawer.classList.remove("open");
  if (render) {
    renderSessions();
    renderActiveChat();
    updateNewSessionBtnState();
    if ($("chatInput")) $("chatInput").focus();
  }
}

function getActiveSession() {
  return state.sessions.find((s) => s.id === state.activeSessionId) || state.sessions[0];
}

function renderSessions() {
  const list = $("sessionList");
  if (!list) return;
  list.innerHTML = "";
  state.sessions.forEach((s) => {
    const item = document.createElement("div");
    item.className = "session-item" + (s.id === state.activeSessionId ? " active" : "");
    item.innerHTML = `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(s.title)}</span>`;
    const del = document.createElement("button");
    del.className = "session-del";
    del.type = "button";
    del.textContent = "×";
    del.addEventListener("click", (ev) => {
      ev.stopPropagation();
      state.sessions = state.sessions.filter((x) => x.id !== s.id);
      if (!state.sessions.length) createNewSession(false, true);
      else if (state.activeSessionId === s.id) state.activeSessionId = state.sessions[0].id;
      saveSessions();
      renderSessions();
      renderActiveChat();
      updateNewSessionBtnState();
    });
    item.appendChild(del);
    item.addEventListener("click", () => {
      state.activeSessionId = s.id;
      if ($("sessionDrawer")) $("sessionDrawer").classList.remove("open");
      renderSessions();
      renderActiveChat();
      updateNewSessionBtnState();
    });
    list.appendChild(item);
  });
}

function formatAiMessageHtml(rawText) {
  const safe = escapeHtml(String(rawText || ""));
  const lines = safe.split(/\n+/);
  return lines
    .map((line) => {
      let l = line
        .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
        .replace(/`([^`\n]+)`/g, "<code>$1</code>");
      if (/^\s*[•\-]\s+/.test(l)) {
        return `<div class="msg-bullet">${l}</div>`;
      }
      return `<div>${l}</div>`;
    })
    .join("");
}

function humanizeActionLabel(act, serverLabels, isAr) {
  if (serverLabels && typeof serverLabels === "object" && serverLabels[act]) {
    return serverLabels[act];
  }
  const a = String(act || "");
  if (a.startsWith("SERVO:")) {
    const deg = a.split(":")[1];
    return isAr ? `تحريك الشباك ${deg}°` : `Window to ${deg}°`;
  }
  if (a.startsWith("THRESH:")) {
    const val = a.split(":")[1];
    return isAr ? `حد الغاز ${val} ADC` : `Threshold ${val} ADC`;
  }
  const arMap = {
    "FAN:ON": "تشغيل المروحة", "FAN:OFF": "إيقاف المروحة", "FAN:AUTO": "المروحة أوتو", "TEST_FAN": "اختبار المروحة",
    "WINDOW:OPEN": "فتح الشباك", "WINDOW:CLOSE": "قفل الشباك", "WINDOW:AUTO": "الشباك أوتو", "TEST_SERVO": "اختبار الشباك",
    "BUZZER:ON": "تشغيل البزر", "BUZZER:OFF": "إيقاف البزر", "BUZZER:MUTE": "كتم البزر 30 ث", "TEST_BUZZER": "اختبار البزر",
    "HARDWARE_TEST": "اختبار الأجهزة", "EMERGENCY:ON": "وضع الطوارئ", "EMERGENCY:OFF": "إلغاء الطوارئ",
    "ACK_ALARM": "تأكيد الإنذار", "CALIBRATE": "معايرة الحساس", "RESET": "إعادة ضبط",
    "RELAY:FLIP": "عكس الريلاي", "RELAY:LOW": "ريلاي Low", "RELAY:HIGH": "ريلاي High",
    "SIM_GAS_LEAK": "محاكاة تسريب", "UI:EXPORT_CSV": "تصدير CSV", "UI:PRINT_REPORT": "طباعة التقرير",
    "UI:OPEN_LOGS": "صفحة السجلات", "UI:OPEN_HUB": "لوحة التحكم", "UI:OPEN_WEATHER": "الطقس الأسبوعي",
    "UI:OPEN_HOME": "الرئيسية", "UI:OPEN_SETTINGS": "الإعدادات", "UI:OPEN_PHONE": "ربط الموبايل",
    "UI:TEST_PHONE_ALERT": "تنبيه تجريبي", "UI:LANG_AR": "الصوت عربي", "UI:LANG_EN": "الصوت إنجليزي",
    "UI:APP_SCENES": "الأوضاع الذكية", "UI:APP_SERVO": "الشباك الدقيق", "UI:APP_TIMER": "المؤقت الذكي",
    "UI:APP_CALC": "الآلة الحاسبة", "UI:APP_UNIT": "محول الوحدات", "UI:APP_CHECKLIST": "قائمة الأمان",
    "UI:APP_NOTES": "الملاحظات", "UI:APP_BREATHE": "تمرين التنفس",
    "UI:APP_CONTROLS": "التحكم الكامل", "UI:APP_LEARN": "التعلّم والنصايح",
  };
  const enMap = {
    "FAN:ON": "Fan ON", "FAN:OFF": "Fan OFF", "FAN:AUTO": "Fan AUTO", "TEST_FAN": "Test fan",
    "WINDOW:OPEN": "Window OPEN", "WINDOW:CLOSE": "Window CLOSED", "WINDOW:AUTO": "Window AUTO", "TEST_SERVO": "Test window",
    "BUZZER:ON": "Buzzer ON", "BUZZER:OFF": "Buzzer OFF", "BUZZER:MUTE": "Buzzer muted", "TEST_BUZZER": "Test buzzer",
    "HARDWARE_TEST": "Full test", "EMERGENCY:ON": "Emergency ON", "EMERGENCY:OFF": "Emergency OFF",
    "ACK_ALARM": "Alarm acknowledged", "CALIBRATE": "Calibrate sensor", "RESET": "System reset",
    "RELAY:FLIP": "Flip relay", "RELAY:LOW": "Relay LOW", "RELAY:HIGH": "Relay HIGH",
    "SIM_GAS_LEAK": "Demo gas leak", "UI:EXPORT_CSV": "Export CSV", "UI:PRINT_REPORT": "Print report",
    "UI:OPEN_LOGS": "Open Logs", "UI:OPEN_HUB": "Open Hub", "UI:OPEN_WEATHER": "Open Weather",
    "UI:OPEN_HOME": "Open Home", "UI:OPEN_SETTINGS": "Open Settings", "UI:OPEN_PHONE": "Phone Link",
    "UI:TEST_PHONE_ALERT": "Test phone alert", "UI:LANG_AR": "Voice AR", "UI:LANG_EN": "Voice EN",
    "UI:APP_SCENES": "Smart Scenes", "UI:APP_SERVO": "Window Dial", "UI:APP_TIMER": "Smart Timer",
    "UI:APP_CALC": "Calculator", "UI:APP_UNIT": "Unit Converter", "UI:APP_CHECKLIST": "Safety List",
    "UI:APP_NOTES": "Quick Notes", "UI:APP_BREATHE": "Calm Breath",
    "UI:APP_CONTROLS": "Quick Controls", "UI:APP_LEARN": "Safety Coach",
  };
  return (isAr ? arMap[a] : enMap[a]) || a;
}

function renderActiveChat() {
  const box = $("chatBox");
  const sess = getActiveSession();
  if (!box || !sess) return;
  updateNewSessionBtnState();
  box.innerHTML = "";
  const isDefaultAr = (callState.lang || "ar-EG").startsWith("ar");

  if (!sessionHasUserMessage(sess)) {
    const welcome = document.createElement("div");
    welcome.className = "ai-welcome-card";
    welcome.dir = isDefaultAr ? "rtl" : "ltr";
    const icHome = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5L12 3l9 7.5"/><path d="M5 9.5V20h14V9.5"/></svg>';
    const icWind = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.6 4.6A2 2 0 1 1 11 8H2"/><path d="M12.6 19.4A2 2 0 1 0 14 16H2"/><path d="M17.7 7.7A2.5 2.5 0 1 1 19.5 12H2"/></svg>';
    const icTemp = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 14.76V3.5a2.5 2.5 0 0 0-5 0v11.26a4.5 4.5 0 1 0 5 0z"/></svg>';
    const icChart = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M7 15l4-4 3 3 5-6"/></svg>';
    const starters = isDefaultAr
      ? [
          [icHome, "طمني على البيت", "طمني على البيت دلوقتي"],
          [icWind, "هوي البيت كله", "هوي البيت"],
          [icTemp, "حرارة البيت والطقس", "قارن بين حرارة البيت جوه والطقس برا"],
          [icChart, "تقرير اليوم بالرسم", "تقرير النهاردة بالرسم البياني"],
        ]
      : [
          [icHome, "Check home safety", "How is my home safety right now?"],
          [icWind, "Ventilate house", "Ventilate the house"],
          [icTemp, "Indoor vs outdoor", "Compare indoor room temp and outside weather"],
          [icChart, "Today's report", "Show me today's report with chart"],
        ];
    welcome.innerHTML = `
      <div class="ai-welcome-title">${isDefaultAr ? `أهلاً ${escapeHtml(getUserName())}! أنا جاهز أساعدك` : `Hi ${escapeHtml(getUserName())}! Ready when you are`}</div>
      <div class="ai-welcome-sub">${isDefaultAr ? "ابعتلي أي أمر بالعامية أو الفرانكو أو الإنجليزي — أو اطلب نصيحة أو معلومة في أي موضوع." : "Send any command, ask about your home or weather, run math/conversions, or ask for practical advice."}</div>
      <div class="ai-starter-grid">
        ${starters.map(([ic, lbl, prompt]) => `<button type="button" class="ai-starter-btn" data-prompt="${escapeHtml(prompt)}"><span class="hs-inline-ic">${ic}</span><span>${escapeHtml(lbl)}</span></button>`).join("")}
      </div>
    `;
    welcome.querySelectorAll(".ai-starter-btn").forEach((btn) => {
      btn.addEventListener("click", () => queryCopilot(btn.dataset.prompt, false));
    });
    box.appendChild(welcome);
    return;
  }

  sess.messages.forEach((m, idx) => {
    const isLastMsg = idx === sess.messages.length - 1;
    const div = document.createElement("div");
    const isAr = /[\u0600-\u06FF]/.test(m.content || "");
    div.lang = isAr ? "ar" : "en";
    div.dir = isAr ? "rtl" : "ltr";
    div.className = "msg " + (m.role === "user" ? "user" : "ai");
    if (m.role === "assistant") {
      const modeLabel = m.mode === "cloud" ? "Cloud" : (m.mode === "fast-cmd" ? "Fast" : (m.mode === "local-llm" ? "Local AI" : "Smart"));
      const modeCls = m.mode === "cloud" ? "cloud" : (m.mode === "fast-cmd" ? "fast" : "");
      const latTxt = typeof m.latencyMs === "number" && m.latencyMs >= 0 ? ` · ${m.latencyMs}ms` : "";
      const hwActs = (m.actions || []).filter((a) => a !== "SHOW_CHART" && !a.startsWith("UI:HELP") && !a.startsWith("UI:REPORT") && a !== "UI:DIAGNOSTICS");
      const pillsHtml = hwActs.length
        ? `<div class="action-pills-wrap">${hwActs.map((a) => `<span class="action-pill">✓ ${escapeHtml(humanizeActionLabel(a, m.actionLabels, isAr))}</span>`).join("")}</div>`
        : "";

      div.innerHTML = `
        <div class="msg-meta">
          <div class="msg-meta-left">
            <span class="ai-water-orb sm"></span>
            <span>HomeSaver AI</span>
            <span class="msg-badge ${modeCls}">${escapeHtml(modeLabel + latTxt)}</span>
          </div>
          <div class="msg-meta-right">
            <button type="button" class="msg-tool-btn speak-btn" title="${isAr ? "اسمع الرد" : "Listen"}">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>
            </button>
            <button type="button" class="msg-tool-btn copy-btn" title="${isAr ? "نسخ الرد" : "Copy"}">
              <svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            </button>
          </div>
        </div>
        <div class="msg-body">${formatAiMessageHtml(m.content)}</div>
        ${pillsHtml}
      `;
      const spk = div.querySelector(".speak-btn");
      if (spk) spk.addEventListener("click", () => speakHuman(String(m.content || "").replace(/[*_`#]+/g, "")));
      const cpy = div.querySelector(".copy-btn");
      if (cpy) cpy.addEventListener("click", () => {
        try {
          navigator.clipboard.writeText(String(m.content || "").replace(/[*_`#]+/g, ""));
          cpy.style.color = "#0f6b47";
          setTimeout(() => { cpy.style.color = ""; }, 900);
        } catch (_) {}
      });

      if (Array.isArray(m.proposedActions) && m.proposedActions.length) {
        const wrap = document.createElement("div");
        wrap.className = "action-pills-wrap";
        m.proposedActions.forEach((cmd) => {
          const niceLbl = humanizeActionLabel(cmd, m.proposedLabels, isAr);
          const b = document.createElement("button");
          b.type = "button";
          b.className = "action-pill confirm";
          b.textContent = isAr ? `تأكيد: ${niceLbl}` : `Confirm: ${niceLbl}`;
          b.onclick = async () => {
            b.disabled = true;
            b.textContent = isAr ? `جارٍ التنفيذ...` : `Sending...`;
            try {
              await sendCommand(`CONFIRM:${cmd}`);
              b.textContent = `✓ ${niceLbl}`;
              b.style.cssText = "cursor:default;border:1px solid #059669;background:#d1fae5;color:#065f46;font-weight:700;";
            } catch (_) {
              b.disabled = false;
              b.textContent = isAr ? `إعادة المحاولة: ${niceLbl}` : `Retry: ${niceLbl}`;
            }
          };
          wrap.appendChild(b);
        });
        div.appendChild(wrap);
      }
      if (m.chartData) {
        const cd = m.chartData;
        const card = document.createElement("div");
        card.className = "chat-chart-card";
        const kpiRow = cd.safetyScore !== undefined
          ? `<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-bottom:8px;font-size:11px;text-align:center">
               <div style="background:rgba(255,255,255,0.72);padding:5px 4px;border-radius:8px"><strong>${cd.safetyScore}%</strong><div style="opacity:.7">Safety</div></div>
               <div style="background:rgba(255,255,255,0.72);padding:5px 4px;border-radius:8px"><strong>${cd.gas} ADC · ${cd.lel}%</strong><div style="opacity:.7">Gas / LEL</div></div>
               <div style="background:rgba(255,255,255,0.72);padding:5px 4px;border-radius:8px"><strong>${cd.dhtOk ? cd.tempC + "°C · " + cd.humidity + "%" : "--"}</strong><div style="opacity:.7">Temp / RH</div></div>
               <div style="background:rgba(255,255,255,0.72);padding:5px 4px;border-radius:8px"><strong>${cd.lightPct}%</strong><div style="opacity:.7">Light (${escapeHtml(cd.lightState || "")})</div></div>
               <div style="background:rgba(255,255,255,0.72);padding:5px 4px;border-radius:8px"><strong>${cd.avg} ADC</strong><div style="opacity:.7">Today Avg</div></div>
               <div style="background:rgba(255,255,255,0.72);padding:5px 4px;border-radius:8px"><strong>${cd.alarms} Alerts</strong><div style="opacity:.7">${cd.fanOn ? "Fan ON" : "Fan OFF"} · ${cd.windowOpen ? "Win 90°" : "Win 0°"}</div></div>
             </div>`
          : "";
        card.innerHTML = `
          <div class="chat-chart-head">
            <span>Live Home Safety Report &amp; Gas Graph</span>
            <span>Peak: ${cd.peak} ADC (${escapeHtml(cd.peakTime)})</span>
          </div>
          ${kpiRow}
          <canvas class="chat-chart-canvas"></canvas>
        `;
        div.appendChild(card);
        requestAnimationFrame(() => drawChatChartCanvas(card.querySelector("canvas"), cd));
      }
      if (isLastMsg && Array.isArray(m.suggestions) && m.suggestions.length) {
        const sRow = document.createElement("div");
        sRow.className = "ai-followup-row";
        m.suggestions.slice(0, 4).forEach((sTxt) => {
          const cb = document.createElement("button");
          cb.type = "button";
          cb.className = "ai-followup-chip";
          cb.textContent = sTxt;
          cb.addEventListener("click", () => queryCopilot(sTxt, false));
          sRow.appendChild(cb);
        });
        div.appendChild(sRow);
      }
    } else {
      div.textContent = m.content;
    }
    box.appendChild(div);
  });
  box.scrollTop = box.scrollHeight;
}

function setAiWindowMode(mode) {
  state.aiMode = mode;
  const isCall = mode === "call";
  $("chatModePanel").style.display = isCall ? "none" : "flex";
  $("callModePanel").classList.toggle("active", isCall);
  const toggleBtn = $("toggleCallModeBtn");
  if (toggleBtn) toggleBtn.textContent = isCall ? "Back to Chat" : "Voice Call";
  if (!isCall && callState.active) stopVoiceCall(false);
}

/* ==================== AI BACKEND + INSTANT FALLBACK ==================== */
async function checkAiStatus() {
  let metaText = "Smart NLU • Ready";
  let dotCls = "dot online";
  let tip = "";
  try {
    const res = await apiFetch("/api/ai/status");
    const data = await res.json();
    state.aiOnline = Boolean(data.online);
    if (data.cloudConfigured && data.cloudReady) {
      const mShort = data.model && data.model !== "auto" ? ` · ${data.model}` : "";
      metaText = `Cloud AI • Fast${mShort}`;
      dotCls = "dot online";
    } else if (data.cloudConfigured && data.cloudError) {
      metaText = "Smart NLU • Cloud fallback";
      dotCls = "dot warn";
      tip = `Cloud LLM issue: ${data.cloudError}`;
    } else if (data.cloudConfigured) {
      const dc = data.discoveredModels ? ` (${data.discoveredModels} models)` : "";
      metaText = `Cloud AI • Ready${dc}`;
      dotCls = "dot online";
    } else if (data.mode === "local-llm") {
      metaText = `Local AI • ${data.model || "Ready"}`;
      dotCls = "dot online";
    } else {
      const vc = data.vocabCount ? ` (${data.vocabCount}+ words)` : "";
      metaText = `Smart NLU • Instant${vc}`;
      dotCls = "dot online";
    }
  } catch (_) {
    state.aiOnline = false;
    metaText = "Offline Smart Mode";
    dotCls = "dot warn";
  }
  if ($("aiDot")) $("aiDot").className = dotCls;
  if ($("aiStatusText")) $("aiStatusText").textContent = "HomeSaver AI";
  if ($("aiWindowStatusMeta")) {
    $("aiWindowStatusMeta").textContent = metaText;
    $("aiWindowStatusMeta").title = tip;
  }
}

function buildTelemetryPayload() {
  const live = isLiveSource();
  return {
    connected: live,
    source: activeSourceLabel(),
    adc: live ? Math.round(state.gas) : 0,
    gas: live ? Math.round(state.gas) : 0,
    baseline: live ? Math.round(state.base) : 0,
    base: live ? Math.round(state.base) : 0,
    thresh: state.thresh,
    thOff: state.thOff,
    seq: state.seq,
    ppm: live ? state.ppm : 0,
    lel: live ? state.lel : 0,
    slope: live ? state.slope : 0,
    peak: live ? state.peak : 0,
    safetyScore: live ? state.safetyScore : 0,
    fanMode: state.fanMode,
    fanOn: state.fanOn,
    windowMode: state.windowMode,
    windowOpen: state.windowOpen,
    buzzerOn: state.buzzerOn,
    emergency: state.emergency,
    alarm: state.alarm,
    preAlarm: live ? state.preAlarm : false,
    fault: live ? state.fault : false,
    tempC: live ? state.tempC : 0,
    humidity: live ? state.humidity : 0,
    dhtOk: live ? state.dhtOk : false,
    lightPct: live ? state.lightPct : 0,
    lightState: live ? state.lightState : "Dark",
    lightRaw: live ? state.lightRaw : 0,
    heatAlert: live ? state.heatAlert : false,
    warmingUp: live ? state.warmingUp : false,
    gasHealth: live ? state.gasHealth : "OK",
    dhtHealth: live ? state.dhtHealth : "DISCONNECTED",
    ldrHealth: live ? state.ldrHealth : "OK",
    todayStats: computeTodayStats(),
  };
}

function localSmartFallback(userMsg) {
  const arDigits = { "٠": "0", "١": "1", "٢": "2", "٣": "3", "٤": "4", "٥": "5", "٦": "6", "٧": "7", "٨": "8", "٩": "9" };
  const raw = String(userMsg || "").replace(/[٠-٩]/g, (d) => arDigits[d] || d);
  const ar = /[\u0600-\u06FF]/.test(raw);
  const full = raw.toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي").replace(/ئ/g, "ي").replace(/ؤ/g, "و")
    .replace(/\b(?:shaghal|shghal)\b/g, "شغل").replace(/\b(?:efta7|eftah)\b/g, "افتح")
    .replace(/\b(?:2efel|efel|eqfel|etfi|tfi)\b/g, "اقفل").replace(/\b(?:marwa7a|marwaha|shafat)\b/g, "مروحه")
    .replace(/\b(?:shobak|shbak|servo)\b/g, "شباك").replace(/\b(?:bazar|bazr|bezer)\b/g, "بزر");
  const clauses = full.split(/(?:,|،|;|\band\b|\bthen\b|\balso\b|\bوكمان\b|\bكمان\b|\bوبعدين\b|\bثم\b|\s+و(?=(?:شغل|تشغل|ولع|افصل|تفصل|اطفي|طفي|تطفي|افتح|تفتح|اقفل|قفل|تقفل|سكر|وقف|خلي|اعمل|هات|جيب|وريني|عايز|ابعت|اختبر|جرب|عاير|رجع|اكتم|اسكت|الغي|زود|ارفع|قلل|نزل|اطبع|صدر|لف|هوي)))/);
  const actions = [];

  const parseClause = (m) => {
    const t = (m || "").trim();
    if (!t) return;
    if (/commands list|what commands|what can you do|ايه الاوامر|قائمه الاوامر|قايمه الاوامر|الاوامر المتاحه|تقدر تعمل ايه/.test(t)) {
      actions.push("UI:HELP_COMMANDS");
      return;
    }
    if (/chart|graph|stat|history|today|report|summary|percentage|رسم|احصاييات|احصايات|النهارده|تقرير|تقارير|ملخص|نسب|نسبه|النسب|سجل/.test(t)) {
      actions.push("SHOW_CHART");
    }
    const isPolite = /^(?:can you|could you|would you|please|ممكن|تقدر|ينفع|لو سمحت|من فضلك|يا ريت|ياريت|عايزك|عاوزك)\b/.test(t)
      && !/\b(?:explain|tell me about|تشرح|تحكيلي|تقولي عن)\b/.test(t);
    if (!isPolite && (/[?؟]$/.test(t) || /^(is |are |what |how |why |tell me |check |هل |ايه |ما |في )/.test(t))) return;
    if (/\b(do not|don't|dont|never)\b|متشغلش|ماتشغلش|متفتحش|ماتفتحش|متقفلش|ماتقفلش|متفصلش|بلاش|اوعي|لا ت/.test(t)) return;

    if (/export csv|download csv|صدر csv|حمل السجل|نزل السجل/.test(t)) actions.push("UI:EXPORT_CSV");
    if (/print report|اطبع التقرير|طباعه التقرير/.test(t)) actions.push("UI:PRINT_REPORT");
    if (/open logs|open history|افتح السجل|افتح السجلات/.test(t)) actions.push("UI:OPEN_LOGS");
    if (/open hub|open controls|افتح لوحه التحكم/.test(t)) actions.push("UI:OPEN_HUB");
    if (/open weather|افتح الطقس|توقعات الاسبوع/.test(t)) actions.push("UI:OPEN_WEATHER");
    if (/open home|ارجع للرييسيه|الرييسيه/.test(t)) actions.push("UI:OPEN_HOME");
    if (/open settings|افتح الاعدادات/.test(t)) actions.push("UI:OPEN_SETTINGS");
    if (/phone settings|link phone|ربط الموبايل/.test(t)) actions.push("UI:OPEN_PHONE");
    if (/test phone alert|test push|جرب تنبيه الموبايل|ابعت اشعار تجريبي/.test(t)) actions.push("UI:TEST_PHONE_ALERT");

    if (/\b(reset|restart|back to normal)\b|ريست|اعاده ضبط|رجع النظام|وقف الاختبار|اقفل التست|الغي الانذار|الغي الانزار/.test(t)) actions.push("RESET");
    if (/\b(acknowledge|ack alarm|ack)\b|اكد الانذار|شوفت الانذار|استلمت الانذار/.test(t)) actions.push("ACK_ALARM");
    if (/\b(simulate|gas leak test|demo leak)\b|محاكاه|تست غاز|جرب تسريب|نظام التست|اختبار السيستم/.test(t)) {
      actions.push(/\b(stop|off|cancel)\b|وقف|اقفل|اطفي|الغي/.test(t) ? "RESET" : "SIM_GAS_LEAK");
    }
    if (/ventilate|air out|vent everything|هوي البيت|هوي الشقه|هوي المكان|تهويه كامله|افتح كل حاجه|شغل كل حاجه/.test(t)) { actions.push("FAN:ON", "WINDOW:OPEN"); }
    if (/close everything|turn everything off|shut everything|اقفل كل حاجه|اطفي كل حاجه|وقف كل حاجه/.test(t)) { actions.push("FAN:OFF", "WINDOW:CLOSE", "BUZZER:OFF"); }
    if (/all auto|everything auto|خلي كله اوتو|خلي كل حاجه اوتو|خلي كله تلقايي/.test(t)) { actions.push("FAN:AUTO", "WINDOW:AUTO"); }
    if (/\b(emergency|evacuate|lockdown)\b|طواري/.test(t)) {
      actions.push(/\b(off|stop|clear|safe)\b|اقفل|تقفل|وقف|اطفي|الغي/.test(t) ? "EMERGENCY:OFF" : "EMERGENCY:ON");
    }
    if (/sleep mode|night mode|وضع النوم|وضع الليل/.test(t)) actions.push("THRESH:1100", "FAN:AUTO", "WINDOW:AUTO");
    else if (/kitchen mode|cooking mode|وضع المطبخ|وضع الطبخ/.test(t)) actions.push("THRESH:1650", "FAN:AUTO");
    else if (/away mode|وضع خارج البيت|وضع السفر/.test(t)) actions.push("THRESH:1250", "FAN:AUTO", "WINDOW:AUTO");
    else if (/normal mode|default mode|الوضع العادي|وضع عادي/.test(t)) actions.push("THRESH:1500", "FAN:AUTO", "WINDOW:AUTO");

    if (/relay low|active low|ريلاي لو/.test(t)) actions.push("RELAY:LOW");
    else if (/relay high|active high|ريلاي هاي/.test(t)) actions.push("RELAY:HIGH");
    else if (/flip relay|relay polarity|invert relay|اقلب الريلاي|اعكس الريلاي/.test(t)) actions.push("RELAY:FLIP");
    if (/full test|hardware test|full check|test all|اختبار كامل|تست كامل/.test(t)) actions.push("HARDWARE_TEST");

    if (/window|servo|shutter|شباك|نافذه|هوايه|سيرفو|شاتر/.test(t)) {
      const pctM = t.match(/(\d{1,3})\s*(?:%|في الميه)/);
      const angM = t.match(/(?<!\d)(\d{1,3})\s*(?:deg|°|درجه)?(?!\d)/);
      if (/نص/.test(t)) actions.push("SERVO:90");
      else if (/ربع/.test(t)) actions.push("SERVO:45");
      else if (/للاخر|كامله|علي الاخر/.test(t)) actions.push("SERVO:180");
      else if (pctM) actions.push(`SERVO:${Math.round(Math.max(0, Math.min(100, parseInt(pctM[1], 10))) * 1.8)}`);
      else if (angM && parseInt(angM[1], 10) <= 180) actions.push(`SERVO:${parseInt(angM[1], 10)}`);
      else actions.push(/test|تست|جرب/.test(t) ? "TEST_SERVO" : /close|shut|off|اقفل|تقفل|سكر|قفل|مقفول/.test(t) ? "WINDOW:CLOSE" : /auto|اوتو|تلقايي|اوتوماتيك/.test(t) ? "WINDOW:AUTO" : "WINDOW:OPEN");
    }
    if (/buzzer|buzz|beep|siren|بازر|بازار|بزر|بزار|جرس|صفاره|سارينه|سرينه|الصوت/.test(t)) {
      if (/mute|silence|quiet|اسكت|اكتم|سكت/.test(t)) actions.push("BUZZER:MUTE");
      else if (/off|stop|افصل|تفصل|اطفي|طفي|تطفي|وقف|توقف|اقفل|تقفل|اقفله|اطفيه|طفيه|وقفه/.test(t)) actions.push("BUZZER:OFF");
      else if (/test|تست|جرب/.test(t)) actions.push("TEST_BUZZER");
      else actions.push("BUZZER:ON");
    } else if (/mute|silence|quiet|اسكت|اكتم|سكت/.test(t)) {
      actions.push("BUZZER:MUTE");
    } else if (/\b(turn it off|stop it|shut it off)\b|اقفله|اطفيه|طفيه|وقفه|افصله/.test(t)) {
      if (state.buzzerOn) actions.push("BUZZER:OFF");
      else if (state.windowOpen) actions.push("WINDOW:CLOSE");
      else if (state.fanOn) actions.push("FAN:OFF");
    }
    if (/fan|exhaust|مروحه|شفاط|تهويه/.test(t)) {
      actions.push(/test|تست|جرب/.test(t) ? "TEST_FAN" : /off|stop|افصل|تفصل|اطفي|طفي|تطفي|وقف|اقفل|تقفل/.test(t) ? "FAN:OFF" : /auto|اوتو|تلقايي|اوتوماتيك/.test(t) ? "FAN:AUTO" : "FAN:ON");
    }
    if (/calibrat|baseline|عاير|معايره/.test(t)) actions.push("CALIBRATE");
    if (/threshold|limit|حد الغاز|حد الانذار|حد الانزار|الحد/.test(t)) {
      const num = t.match(/\b(\d{2,4})\b/);
      if (/raise|increase|زود|ارفع|علي/.test(t)) {
        const d = num ? parseInt(num[1], 10) : 150;
        actions.push(`THRESH:${Math.max(400, Math.min(2500, (state.thresh || 1500) + d))}`);
      } else if (/lower|decrease|قلل|نزل|وطي/.test(t)) {
        const d = num ? parseInt(num[1], 10) : 150;
        actions.push(`THRESH:${Math.max(400, Math.min(2500, (state.thresh || 1500) - d))}`);
      } else if (num && num[1].length >= 3) {
        actions.push(`THRESH:${Math.max(400, Math.min(2500, parseInt(num[1], 10)))}`);
      }
    }
  };

  clauses.forEach(parseClause);
  const uniqActions = Array.from(new Set(actions));
  const m = full;
  const live = isLiveSource();
  const st = computeTodayStats();

  if (uniqActions.includes("UI:HELP_COMMANDS")) {
    return {
      actions: uniqActions,
      reply: ar
        ? "أقدر أنفذ فوراً: **شغّل/اقفل/أوتو المروحة**، **افتح/اقفل الشباك بأي زاوية 0–180° أو %**، **شغّل/اقفل/اسكت البزر**، **هوي البيت**، **أوضاع النوم والمطبخ والسفر**، **تغيير حد الغاز والمعايرة**، **تقرير اليوم بالرسم**، والطقس وحسابات سريعة!"
        : "I can execute: **Fan on/off/auto**, **Window 0–180° or %**, **Buzzer on/off/mute**, **Ventilate house**, **Sleep/Kitchen/Away modes**, **Thresholds & Calibrate**, **Reports & Charts**, live weather & quick math!",
    };
  }
  if (uniqActions.includes("SIM_GAS_LEAK")) {
    return {
      actions: uniqActions,
      reply: ar ? "تم تشغيل **محاكاة تسريب الغاز** (TEST MODE) محلياً." : "Started **demo gas leak simulation** (TEST MODE).",
    };
  }
  if (uniqActions.includes("SHOW_CHART")) {
    return {
      actions: uniqActions,
      reply: ar
        ? (st.count ? `ملخص اليوم: **${st.count}** قراءة · متوسط **${st.avg} ADC** · أعلى قمة **${st.peak} ADC** الساعة ${st.peakTime} (${st.alarms} إنذار).` : "لا توجد قراءات مسجلة اليوم بعد.")
        : (st.count ? `Today: **${st.count}** samples · avg **${st.avg} ADC** · peak **${st.peak} ADC** at ${st.peakTime} (${st.alarms} alarms).` : "No readings recorded today yet."),
    };
  }
  const hw = uniqActions.filter((a) => a !== "SHOW_CHART");
  const hwOnly = hw.filter((a) => !a.startsWith("UI:") && a !== "ACK_ALARM" && a !== "SIM_GAS_LEAK");
  if (hwOnly.length && !live) {
    const nice = hwOnly.map((a) => humanizeActionLabel(a, null, ar)).join(ar ? " و" : ", ");
    return {
      actions: uniqActions.filter((a) => !hwOnly.includes(a)),
      reply: ar
        ? `الـ ESP32 غير متصل حالياً، فمش هقدر أنفذ (**${nice}**). وصّله من الإعدادات أو فعّل Demo Sim.`
        : `ESP32 is offline, so I can't run (**${nice}**). Connect it in Settings or enable Demo Sim.`,
    };
  }
  if (hw.length) {
    const nice = hw.map((a) => humanizeActionLabel(a, null, ar)).join(ar ? " و" : ", ");
    return { actions: uniqActions, reply: ar ? `تم تنفيذ: **${nice}** ✓` : `Done ✓ **${nice}**.` };
  }
  const dt = new Date();
  if (/what time|time is it|الساعه كام|الوقت كام/.test(m)) {
    const tm = dt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return { actions: [], reply: ar ? `الساعة دلوقتي **${tm}**.` : `It's **${tm}**.` };
  }
  if (/weather|forecast|wind|pressure|aqi|outside|outdoor|الطقس|طقس|برا|بره/.test(m) && state.weather && state.weather.available) {
    const wx = state.weather;
    return {
      actions: [],
      reply: ar ? `الطقس في ${wx.city}: **${wx.tempC}°C** (${wx.conditionAr})، رياح ${wx.windKmh} كم/س.` : `In ${wx.city}: **${wx.tempC}°C** (${wx.conditionEn}), wind ${wx.windKmh} km/h.`,
    };
  }
  if (live && /temp|heat|hot|humid|climate|dht|حراره|رطوبه/.test(m)) {
    return {
      actions: [],
      reply: state.dhtOk
        ? (ar ? `درجة الحرارة جوه البيت **${Number(state.tempC).toFixed(1)}°C** والرطوبة **${Math.round(state.humidity)}%**.` : `Indoor temp is **${Number(state.tempC).toFixed(1)}°C** with **${Math.round(state.humidity)}%** humidity.`)
        : (ar ? "حساس الحرارة جوه البيت (DHT11) غير متصل حالياً." : "Indoor DHT11 sensor is currently offline."),
    };
  }
  if (/hello|hi|hey|اهلا|مرحبا|ازيك|عامل ايه/.test(m)) {
    return { actions: [], reply: ar ? "أهلاً بيك! قولي أعملك إيه؟" : "Hey! What can I do for you?" };
  }
  return {
    actions: [],
    reply: ar
      ? "تم! قولي مثلاً **شغّل المروحة**، **افتح الشباك 90°**، **هوي البيت**، أو **تقرير اليوم**."
      : "Ready! Try **Turn on fan**, **Open window 90°**, **Ventilate**, or **Today's report**.",
  };
}

async function queryCopilot(text, fromVoice = false) {
  const msg = String(text || "").trim();
  if (!msg) return null;

  const sess = getActiveSession();
  if (sess.messages.length === 1 && sess.title === "New Chat") {
    sess.title = msg.slice(0, 26);
  }
  sess.messages.push({ role: "user", content: msg });
  saveSessions();
  renderSessions();
  renderActiveChat();

  const box = $("chatBox");
  let typingEl = null;
  if (box) {
    typingEl = document.createElement("div");
    typingEl.className = "msg ai typing";
    typingEl.innerHTML = '<div class="msg-meta"><div class="msg-meta-left"><span class="ai-water-orb sm"></span><span>HomeSaver AI</span></div></div><div class="typing-dots"><span></span><span></span><span></span></div>';
    box.appendChild(typingEl);
    box.scrollTop = box.scrollHeight;
  }

  const history = sess.messages.slice(-10).map((m) => ({ role: m.role, content: m.content }));
  let reply = "";
  let actions = [];
  let actionLabels = {};
  let proposedActions = [];
  let proposedLabels = {};
  let suggestions = [];
  let uiFocus = "";
  let mode = "smart-nlu";
  let latencyMs = 0;
  let serverDispatched = false;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 14000);
  try {
    const res = await apiFetch("/api/copilot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: msg, telemetry: buildTelemetryPayload(), history, voiceMode: Boolean(fromVoice) }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    reply = (data.reply || "").trim();
    actions = Array.isArray(data.actions) ? data.actions : [];
    actionLabels = (data.actionLabels && typeof data.actionLabels === "object") ? data.actionLabels : {};
    proposedActions = Array.isArray(data.proposedActions) ? data.proposedActions : [];
    proposedLabels = (data.proposedLabels && typeof data.proposedLabels === "object") ? data.proposedLabels : {};
    suggestions = Array.isArray(data.suggestions) ? data.suggestions : [];
    uiFocus = String(data.uiFocus || "");
    mode = String(data.mode || "smart-nlu");
    latencyMs = typeof data.latencyMs === "number" ? data.latencyMs : 0;
    serverDispatched = Boolean(data.serverDispatched);
    if (!reply) throw new Error("Empty reply");
  } catch (_) {
    const fb = localSmartFallback(msg);
    reply = fb.reply;
    actions = fb.actions;
    mode = "local-fallback";
  } finally {
    clearTimeout(timer);
    if (typingEl && typingEl.parentNode) typingEl.parentNode.removeChild(typingEl);
  }

  for (const act of actions) {
    if (act === "SIM_GAS_LEAK") { triggerRealisticGasTest(true); }
    else if (act === "SHOW_CHART" || act === "UI:HELP_COMMANDS" || act.startsWith("UI:REPORT") || act === "UI:DIAGNOSTICS") { /* rendered in chat */ }
    else if (act === "UI:EXPORT_CSV") { exportHistoryCsv(); }
    else if (act === "UI:PRINT_REPORT") { openPrintableSafetyReport(); }
    else if (act === "UI:OPEN_LOGS") { closeAiWindow(); switchView("view-logs"); }
    else if (act === "UI:OPEN_HUB" || act === "UI:OPEN_SETTINGS") { closeAiWindow(); switchView("view-ble"); }
    else if (act === "UI:OPEN_HOME") { closeAiWindow(); switchView("view-home"); }
    else if (act === "UI:OPEN_WEATHER") { closeAiWindow(); if (typeof openWeatherModal === "function") openWeatherModal(); }
    else if (act === "UI:OPEN_PHONE") { closeAiWindow(); if ($("phoneLinkModal")) $("phoneLinkModal").classList.add("open"); }
    else if (act.startsWith("UI:APP_") && window.HomeSaverMiniApps) { closeAiWindow(); window.HomeSaverMiniApps.handleAction(act); }
    else if (act === "UI:TEST_PHONE_ALERT") { sendRemotePhoneTestAlert(); }
    else if (act === "UI:LANG_AR") { setAiLanguage("ar-EG"); logEvent("AI", "Voice language set to Arabic (ar-EG)"); }
    else if (act === "UI:LANG_EN") { setAiLanguage("en-US"); logEvent("AI", "Voice language set to English (en-US)"); }
    else if (act === "UI:WEB_BEEP_OFF") { state.webBeep = false; if ($("audioToggleBtn")) $("audioToggleBtn").textContent = "Web Beep: OFF"; }
    else if (act === "UI:WEB_BEEP_ON") { state.webBeep = true; if ($("audioToggleBtn")) $("audioToggleBtn").textContent = "Web Beep: ON"; }
    else if (act === "UI:NEW_CHAT") { createNewSession(true, false); }
    else if (!serverDispatched || state.bleConnected || state.usbConnected || state.simEnabled) {
      if (act === "RESET" || act === "EMERGENCY:OFF") triggerRealisticGasTest(false);
      await sendCommand(act);
    }
  }

  let chartData = null;
  if (actions.includes("SHOW_CHART")) {
    const st = computeTodayStats();
    const pts = state.history.length ? state.history.slice(-40).map((r) => r.adc) : state.streamPoints.slice(-24);
    chartData = {
      points: pts,
      peak: st.peak || Math.round(state.peak),
      peakTime: st.peakTime || "--",
      avg: st.avg || Math.round(state.gas),
      alarms: st.alarms || 0,
      thresh: state.thresh,
      gas: Math.round(state.gas),
      ppm: state.ppm,
      lel: Number(state.lel || 0).toFixed(1),
      safetyScore: state.safetyScore,
      tempC: Number(state.tempC || 0).toFixed(1),
      humidity: Math.round(state.humidity || 0),
      dhtOk: state.dhtOk,
      lightPct: Math.round(state.lightPct || 0),
      lightState: state.lightState,
      fanOn: state.fanOn,
      windowOpen: state.windowOpen,
    };
  }

  sess.messages.push({ role: "assistant", content: reply, actions, actionLabels, proposedActions, proposedLabels, suggestions, mode, latencyMs, chartData });
  saveSessions();
  renderActiveChat();
  logEvent("AI", fromVoice ? "Voice reply" : "Chat reply");
  return { reply, actions, uiFocus, suggestions, mode, latencyMs };
}

/* ==================== HARDENED LIVE VOICE CALL & FLOATING PILL ENGINE ==================== */
function loadVoices() {
  if ("speechSynthesis" in window) callState.voices = window.speechSynthesis.getVoices() || [];
}

function pickBestHumanVoice(isAr = false) {
  const voices = callState.voices.length ? callState.voices : (window.speechSynthesis ? window.speechSynthesis.getVoices() : []);
  if (!voices.length) return null;
  if (isAr) {
    return (
      voices.find((v) => /^ar-EG/i.test(v.lang) && /natural|neural|salma|shakir|online/i.test(v.name)) ||
      voices.find((v) => /^ar/i.test(v.lang) && /natural|neural|online|google/i.test(v.name)) ||
      voices.find((v) => /^ar-EG/i.test(v.lang)) ||
      voices.find((v) => /^ar/i.test(v.lang)) ||
      null
    );
  }
  return (
    voices.find((v) => /en/i.test(v.lang) && /natural|neural|ava|aria|jenny|guy|google us english|samantha/i.test(v.name)) ||
    voices.find((v) => /en-US/i.test(v.lang)) ||
    null
  );
}

function setVoicePillText(text) {
  const el = $("voicePillText");
  if (el && text) el.textContent = text;
}

function setCallPhase(phase, statusText) {
  callState.phase = phase;
  const orb = $("callOrb");
  const pill = $("voicePill");
  [orb, pill].forEach((node) => {
    if (!node) return;
    node.classList.remove("listening", "thinking", "speaking");
    if (phase === "LISTENING") node.classList.add("listening");
    else if (phase === "THINKING") node.classList.add("thinking");
    else if (phase === "SPEAKING") node.classList.add("speaking");
  });
  if (statusText && $("callStatus")) $("callStatus").textContent = statusText;
  if (statusText && $("voicePillStatus")) $("voicePillStatus").textContent = statusText;
}

function clearCallTimers() {
  if (callState.restartTimer) { clearTimeout(callState.restartTimer); callState.restartTimer = null; }
  if (callState.ttsWatchdog) { clearTimeout(callState.ttsWatchdog); callState.ttsWatchdog = null; }
  if (callState.thinkingWatchdog) { clearTimeout(callState.thinkingWatchdog); callState.thinkingWatchdog = null; }
}

function stopRecognitionSafe() {
  callState.recGen = (callState.recGen || 0) + 1;
  if (callState.recognition) {
    try { callState.recognition.onstart = null; } catch (_) {}
    try { callState.recognition.onresult = null; } catch (_) {}
    try { callState.recognition.onerror = null; } catch (_) {}
    try { callState.recognition.onend = null; } catch (_) {}
    try { callState.recognition.abort(); } catch (_) {}
    callState.recognition = null;
  }
}

function stopSpeechSafe() {
  callState.speakGen += 1;
  if (callState.ttsAbortCtrl) {
    try { callState.ttsAbortCtrl.abort(); } catch (_) {}
    callState.ttsAbortCtrl = null;
  }
  clearTimeout(callState.ttsWatchdog);
  callState.ttsWatchdog = null;
  callState.ttsAnalyser = null;
  if (callState.currentAudio) {
    try { callState.currentAudio.pause(); } catch (_) {}
    try { callState.currentAudio.onended = null; callState.currentAudio.onerror = null; } catch (_) {}
    callState.currentAudio = null;
  }
  if (callState.currentAudioUrl) {
    try { URL.revokeObjectURL(callState.currentAudioUrl); } catch (_) {}
    callState.currentAudioUrl = null;
  }
  if ("speechSynthesis" in window) {
    try { window.speechSynthesis.cancel(); } catch (_) {}
  }
}

function computeAnalyserRms(analyser) {
  if (!analyser) return 0;
  const buf = new Uint8Array(analyser.fftSize);
  analyser.getByteTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = (buf[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / buf.length);
}

async function ensureMicAudioAnalyser() {
  if (callState.micAnalyser && callState.micStream) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!callState.audioCtx && Ctx) callState.audioCtx = new Ctx();
    if (callState.audioCtx && callState.audioCtx.state === "suspended") {
      await callState.audioCtx.resume().catch(() => {});
    }
    if (callState.audioCtx) {
      const src = callState.audioCtx.createMediaStreamSource(stream);
      const an = callState.audioCtx.createAnalyser();
      an.fftSize = 256;
      an.smoothingTimeConstant = 0.72;
      src.connect(an);
      callState.micStream = stream;
      callState.micAnalyser = an;
    }
  } catch (_) {}
}

function stopMicAudioAnalyser() {
  if (callState.rafId) { cancelAnimationFrame(callState.rafId); callState.rafId = null; }
  if (callState.micStream) {
    try { callState.micStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
    callState.micStream = null;
  }
  callState.micAnalyser = null;
  callState.ttsAnalyser = null;
  callState.smoothLevel = 0;
  const pill = $("voicePill");
  if (pill) pill.style.setProperty("--voice-level", "0");
}

function interruptAiAndListen() {
  if (!callState.active) return;
  stopSpeechSafe();
  clearCallTimers();
  callState.bargeHits = 0;
  setCallPhase("LISTENING", "Listening...");
  setVoicePillText("Listening...");
  startListeningCycle();
}

const IS_MOBILE_DEVICE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "");
function vibrateSoft(ms) { try { if (navigator.vibrate) navigator.vibrate(ms); } catch (_) {} }

function startVoiceVisualizerLoop() {
  if (callState.rafId) return;
  const tick = () => {
    if (!callState.active) {
      callState.rafId = null;
      return;
    }
    let level = 0;
    const micRms = computeAnalyserRms(callState.micAnalyser);
    callState.speechPulse = Math.max(0, (callState.speechPulse || 0) * 0.88);
    if (callState.phase === "LISTENING") {
      if (callState.micAnalyser) {
        level = Math.min(1, micRms * 5.2);
      } else {
        const t = performance.now() * 0.0045;
        level = Math.min(1, 0.14 + 0.12 * Math.abs(Math.sin(t)) + (callState.speechPulse || 0));
      }
    } else if (callState.phase === "SPEAKING") {
      const ttsRms = computeAnalyserRms(callState.ttsAnalyser);
      if (ttsRms > 0.002) {
        level = Math.min(1, ttsRms * 4.6);
      } else {
        const t = performance.now() * 0.006;
        level = 0.28 + 0.36 * Math.abs(Math.sin(t)) + 0.18 * Math.abs(Math.sin(t * 2.3));
      }
      // Real-time Barge-In on desktop mic analyser
      if (callState.micAnalyser && (performance.now() - callState.speakStartedAt) > 450) {
        if (micRms > 0.095) {
          callState.bargeHits += 1;
          if (callState.bargeHits >= 6) {
            interruptAiAndListen();
          }
        } else {
          callState.bargeHits = Math.max(0, callState.bargeHits - 1);
        }
      }
    } else if (callState.phase === "THINKING") {
      level = 0.18 + 0.14 * Math.abs(Math.sin(performance.now() * 0.0045));
    }
    callState.smoothLevel = callState.smoothLevel * 0.72 + level * 0.28;
    const pill = $("voicePill");
    if (pill) pill.style.setProperty("--voice-level", callState.smoothLevel.toFixed(3));
    callState.rafId = requestAnimationFrame(tick);
  };
  callState.rafId = requestAnimationFrame(tick);
}

function speakWithBrowserFallback(text, gen, doneOnce) {
  if (gen !== callState.speakGen) return;
  if (!("speechSynthesis" in window)) { doneOnce(); return; }
  const isAr = /[\u0600-\u06FF]/.test(text);
  const utter = new SpeechSynthesisUtterance(text);
  const voice = pickBestHumanVoice(isAr);
  if (voice) utter.voice = voice;
  utter.lang = isAr ? "ar-EG" : "en-US";
  utter.rate = isAr ? 1.02 : 1.0;
  utter.pitch = 1.0;
  utter.onend = doneOnce;
  utter.onerror = doneOnce;
  callState.ttsWatchdog = setTimeout(doneOnce, Math.max(5000, Math.min(28000, text.length * 85 + 2500)));
  try { window.speechSynthesis.speak(utter); } catch (_) { doneOnce(); }
}

async function speakHuman(text, onDone) {
  const finish = () => {
    clearTimeout(callState.ttsWatchdog);
    callState.ttsWatchdog = null;
    callState.ttsAnalyser = null;
    if (typeof onDone === "function") onDone();
  };
  if (!callState.ttsEnabled || !text) { finish(); return; }

  stopRecognitionSafe();
  stopSpeechSafe();
  const gen = ++callState.speakGen;
  callState.bargeHits = 0;
  callState.speakStartedAt = performance.now();
  setCallPhase("SPEAKING", "Speaking — speak to interrupt");

  let ended = false;
  const doneOnce = () => {
    if (ended || gen !== callState.speakGen) return;
    ended = true;
    finish();
  };

  const isAr = /[\u0600-\u06FF]/.test(text);
  const ttsCtrl = new AbortController();
  callState.ttsAbortCtrl = ttsCtrl;
  const ttsFetchTimer = setTimeout(() => { try { ttsCtrl.abort(); } catch (_) {} }, 4500);
  try {
    const res = await apiFetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, lang: isAr ? "ar-EG" : "en-US" }),
      signal: ttsCtrl.signal,
    });
    clearTimeout(ttsFetchTimer);
    if (callState.ttsAbortCtrl === ttsCtrl) callState.ttsAbortCtrl = null;
    if (gen !== callState.speakGen) return;
    if (res.ok) {
      const blob = await res.blob();
      if (gen !== callState.speakGen) return;
      const url = URL.createObjectURL(blob);
      // Reuse pre-unlocked Audio element on mobile so Android/iOS never blocks Neural TTS playback
      const audio = callState.sharedAudio || (callState.sharedAudio = new Audio());
      audio.pause();
      audio.src = url;
      audio.currentTime = 0;
      callState.currentAudio = audio;
      callState.currentAudioUrl = url;
      if (!IS_MOBILE_DEVICE) {
        try {
          const Ctx = window.AudioContext || window.webkitAudioContext;
          if (!callState.audioCtx && Ctx) callState.audioCtx = new Ctx();
          if (callState.audioCtx) {
            if (callState.audioCtx.state === "suspended") await callState.audioCtx.resume().catch(() => {});
            if (!callState.sharedMediaSrc) {
              callState.sharedMediaSrc = callState.audioCtx.createMediaElementSource(audio);
              const an = callState.audioCtx.createAnalyser();
              an.fftSize = 256;
              an.smoothingTimeConstant = 0.72;
              callState.sharedMediaSrc.connect(an);
              an.connect(callState.audioCtx.destination);
              callState.sharedTtsAnalyser = an;
            }
            callState.ttsAnalyser = callState.sharedTtsAnalyser;
          }
        } catch (_) {}
      }
      audio.onended = doneOnce;
      audio.onerror = () => speakWithBrowserFallback(text, gen, doneOnce);
      callState.ttsWatchdog = setTimeout(doneOnce, Math.max(4500, Math.min(26000, text.length * 85 + 3000)));
      callState.speakStartedAt = performance.now();
      await Promise.race([
        audio.play(),
        new Promise((_, rej) => setTimeout(() => rej(new Error("play_timeout")), 3500)),
      ]);
      return;
    }
  } catch (_) {
    clearTimeout(ttsFetchTimer);
    if (callState.ttsAbortCtrl === ttsCtrl) callState.ttsAbortCtrl = null;
  }

  speakWithBrowserFallback(text, gen, doneOnce);
}

function startListeningCycle() {
  if (!callState.active) return;
  if (callState.phase === "SPEAKING" || callState.phase === "THINKING") return;
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    setCallPhase("IDLE", "Voice mic requires Chrome or Edge");
    setVoicePillText("Voice recognition requires Chrome or Edge.");
    return;
  }

  stopRecognitionSafe();
  const rGen = ++callState.recGen;
  const rec = new SR();
  rec.lang = callState.lang || "ar-EG";
  rec.continuous = false;
  rec.interimResults = true;
  rec.maxAlternatives = 1;
  callState.recognition = rec;

  let finalTranscript = "";
  let latestInterim = "";
  let handled = false;
  let silenceCommitTimer = null;
  const clearSilence = () => { if (silenceCommitTimer) { clearTimeout(silenceCommitTimer); silenceCommitTimer = null; } };

  const resetIdleAutoClose = () => {
    if (callState.idleCloseTimer) { clearTimeout(callState.idleCloseTimer); callState.idleCloseTimer = null; }
    callState.idleCloseTimer = setTimeout(() => {
      if (rGen !== callState.recGen || !callState.active || callState.phase !== "LISTENING") return;
      setVoicePillText(callState.lang.startsWith("ar") ? "تم الإغلاق تلقائياً" : "Closing voice bar...");
      setTimeout(() => { if (callState.pillOpen && callState.phase === "LISTENING") closeVoicePill(); }, 450);
    }, 9000);
  };

  rec.onstart = () => {
    if (rGen !== callState.recGen) return;
    setCallPhase("LISTENING", "Listening...");
    resetIdleAutoClose();
  };
  rec.onresult = (ev) => {
    if (rGen !== callState.recGen) return;
    let interim = "";
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      if (ev.results[i].isFinal) finalTranscript += ev.results[i][0].transcript;
      else interim += ev.results[i][0].transcript;
    }
    latestInterim = interim.trim();
    const preview = (finalTranscript || latestInterim).trim();
    if (preview) {
      callState.emptyCycles = 0;
      resetIdleAutoClose();
      callState.speechPulse = 0.65;
      if ($("callTranscript")) $("callTranscript").textContent = `You: ${preview}`;
      setVoicePillText(preview);
      // Snappy silence commit: finalize 0.85s after user pauses speaking
      clearSilence();
      silenceCommitTimer = setTimeout(() => {
        if (rGen === callState.recGen) {
          try { rec.stop(); } catch (_) {}
        }
      }, IS_MOBILE_DEVICE ? 800 : 1200);
    }
  };
  rec.onerror = (ev) => {
    clearSilence();
    if (rGen !== callState.recGen || !callState.active) return;
    if (ev.error === "not-allowed" || ev.error === "service-not-allowed") {
      setCallPhase("IDLE", "Microphone blocked");
      setVoicePillText("Allow microphone permission in browser to talk.");
      stopVoiceCall(true);
    } else if (ev.error === "no-speech") {
      callState.emptyCycles = (callState.emptyCycles || 0) + 1;
      if (callState.emptyCycles >= 2) {
        closeVoicePill();
        return;
      }
      callState.restartTimer = setTimeout(() => { if (rGen === callState.recGen && callState.active && callState.phase === "LISTENING") startListeningCycle(); }, 420);
    } else if (ev.error === "aborted" || ev.error === "network" || ev.error === "audio-capture") {
      callState.restartTimer = setTimeout(() => { if (rGen === callState.recGen && callState.active && callState.phase === "LISTENING") startListeningCycle(); }, 550);
    }
  };
  rec.onend = async () => {
    clearSilence();
    if (rGen !== callState.recGen || !callState.active || handled) return;
    const spoken = (finalTranscript || latestInterim).trim();
    if (spoken) {
      handled = true;
      callState.emptyCycles = 0;
      if (callState.idleCloseTimer) { clearTimeout(callState.idleCloseTimer); callState.idleCloseTimer = null; }
      vibrateSoft(10);
      await handleVoiceTurn(spoken);
    } else if (callState.active && callState.phase === "LISTENING") {
      callState.emptyCycles = (callState.emptyCycles || 0) + 1;
      if (callState.emptyCycles >= 2) {
        closeVoicePill();
        return;
      }
      callState.restartTimer = setTimeout(() => { if (rGen === callState.recGen && callState.active) startListeningCycle(); }, 360);
    }
  };
  try {
    rec.start();
  } catch (_) {
    callState.restartTimer = setTimeout(() => { if (callState.active && callState.phase === "LISTENING") startListeningCycle(); }, 600);
  }
}

function applyVoiceFocus(focusKey, userText) {
  const pill = $("voicePill");
  const badgeEl = $("vpcBadge");
  const valEl = $("vpcValue");
  const subEl = $("vpcSub");
  const key = focusKey || (/(temp|temperature|weather|forecast|hot|cold|حراره|حرارة|طقس|جو)/i.test(userText || "") ? "weather" : "");
  if (!key) return;

  let badge = "LIVE";
  let val = "--";
  let sub = "";
  let targetSelectors = [];

  if (key === "weather") {
    const wx = state.weather;
    badge = "WEATHER";
    if (wx && wx.available) {
      val = `${Number(wx.tempC).toFixed(1)}°C · ${wx.conditionEn}`;
      sub = `${wx.city} · H ${Math.round(wx.tempMaxC)}° / L ${Math.round(wx.tempMinC)}° · Wind ${Math.round(wx.windKmh)} km/h`;
    } else {
      val = "Live Weather";
      sub = "Updating outdoor forecast...";
    }
    targetSelectors = [".hero-weather-strip", "#cardWeather"];
  } else if (key === "climate") {
    badge = "ROOM TEMP";
    val = state.dhtOk ? `${Number(state.tempC).toFixed(1)}°C · ${Math.round(state.humidity)}% RH` : (state.weather && state.weather.available ? `${Number(state.weather.tempC).toFixed(1)}°C Outdoor` : "Sensor Offline");
    sub = state.dhtOk ? (state.heatAlert ? "High-Temperature Warning!" : "Indoor DHT11 Normal") : "DHT11 P14 Disconnected";
    targetSelectors = ["#cardClimate", ".hero-weather-strip"];
  } else if (key === "gas") {
    badge = "GAS";
    val = `${Math.round(state.gas)} ADC · ${state.safetyScore}% Safe`;
    sub = `~${state.ppm} ppm · ${state.lel.toFixed(1)}% LEL · Thresh ${state.thresh}`;
    targetSelectors = ["#heroFlowStream", "#cardRisk"];
  } else if (key === "fan") {
    badge = "FAN";
    val = state.fanOn ? `RUNNING (${state.fanMode})` : `OFF (${state.fanMode})`;
    sub = "Exhaust Fan · GPIO 26";
    targetSelectors = ["#cardFan"];
  } else if (key === "window") {
    badge = "SERVO";
    val = state.windowOpen ? `OPEN (${state.windowMode})` : `CLOSED (${state.windowMode})`;
    sub = "Smart Window Shutter · GPIO 27";
    targetSelectors = ["#cardWindow"];
  } else if (key === "buzzer") {
    badge = "BUZZER";
    val = state.buzzerOn ? "ALARM SOUNDING" : (state.buzzerMuted ? "MUTED" : "ARMED");
    sub = "Alarm Siren · GPIO 25";
    targetSelectors = ["#cardBuzzer"];
  } else if (key === "light") {
    badge = "LIGHT";
    val = `${Math.round(state.lightPct)}% (${state.lightState})`;
    sub = "Ambient LDR · GPIO 35";
    targetSelectors = ["#cardLight"];
  } else if (key === "safety") {
    badge = "SAFETY";
    val = `${state.safetyScore}/100 Score`;
    sub = state.alarm ? "Alarm Active!" : "All systems normal";
    targetSelectors = ["#cardRisk"];
  }

  if (pill && badgeEl && valEl && subEl && val !== "--") {
    badgeEl.textContent = badge;
    valEl.textContent = val;
    subEl.textContent = sub;
    pill.classList.add("expanded");
    clearTimeout(callState.expandTimer);
    callState.expandTimer = setTimeout(() => { if (pill) pill.classList.remove("expanded"); }, 8000);
  }

  if (targetSelectors.length) {
    const activeView = document.querySelector(".view.active");
    if (!activeView || activeView.id !== "view-home") {
      switchView("view-home", { silent: true });
    }
    targetSelectors.forEach((sel, idx) => {
      const el = document.querySelector(sel);
      if (!el) return;
      el.classList.add("ai-focus-spotlight");
      if (idx === 0) { try { el.scrollIntoView({ behavior: "smooth", block: "center" }); } catch (_) {} }
      setTimeout(() => el.classList.remove("ai-focus-spotlight"), 5000);
    });
  }
}

async function handleVoiceTurn(spokenText) {
  stopRecognitionSafe();
  if (callState.idleCloseTimer) { clearTimeout(callState.idleCloseTimer); callState.idleCloseTimer = null; }
  clearTimeout(callState.thinkingWatchdog);
  setCallPhase("THINKING", "Thinking...");
  if ($("callTranscript")) $("callTranscript").textContent = `You: ${spokenText}`;
  setVoicePillText(spokenText);

  // Hard 15s watchdog so voice NEVER gets permanently stuck on THINKING!
  const turnGen = (callState.turnGen = (callState.turnGen || 0) + 1);
  callState.thinkingWatchdog = setTimeout(() => {
    if (turnGen !== callState.turnGen || !callState.active || callState.phase !== "THINKING") return;
    setCallPhase("LISTENING", "Listening...");
    setVoicePillText(callState.lang.startsWith("ar") ? "تأخر الرد — اسأل تاني" : "Timed out — try again");
    startListeningCycle();
  }, 15000);

  let res = null;
  try {
    res = await queryCopilot(spokenText, true);
  } catch (_) {
    res = null;
  } finally {
    clearTimeout(callState.thinkingWatchdog);
    callState.thinkingWatchdog = null;
  }
  if (turnGen !== callState.turnGen) return;
  if (!res || !res.reply) {
    if (callState.active) {
      setCallPhase("LISTENING", "Listening...");
      startListeningCycle();
    }
    return;
  }
  vibrateSoft(12);
  if ($("callTranscript")) $("callTranscript").textContent = `HomeSaver AI: ${res.reply}`;
  setVoicePillText(res.reply);
  applyVoiceFocus(res.uiFocus, spokenText);
  speakHuman(res.reply, () => {
    if (!callState.active) { setCallPhase("IDLE", "Tap Start Call to speak"); return; }
    setCallPhase("LISTENING", "Listening...");
    callState.restartTimer = setTimeout(() => { if (callState.active) startListeningCycle(); }, 350);
  });
}

function setAiLanguage(langCode) {
  callState.lang = langCode === "en-US" ? "en-US" : "ar-EG";
  try { localStorage.setItem("homesaver_ai_lang", callState.lang); } catch (_) {}
  updateVoicePillLangUI();
  renderActiveChat();
}

function updateVoicePillLangUI() {
  const isAr = (callState.lang || "ar-EG").startsWith("ar");
  const code = isAr ? "AR" : "EN";
  if ($("voicePillLangBtn")) $("voicePillLangBtn").textContent = code;
  if ($("aiLangToggleBtn")) $("aiLangToggleBtn").textContent = code;
  if ($("chatInput")) $("chatInput").placeholder = isAr ? "اكتب أي أمر أو سؤال..." : "Ask HomeSaver AI anything...";
}

function unlockMobileVoiceAudio() {
  try {
    if (!callState.sharedAudio) callState.sharedAudio = new Audio();
    const a = callState.sharedAudio;
    // Synchronously unlock Audio playback inside the user's tap gesture for Android/iOS
    a.src = "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";
    a.volume = 0.01;
    const p = a.play();
    if (p && p.then) p.then(() => { a.pause(); a.volume = 1; }).catch(() => { a.volume = 1; });
    else { a.pause(); a.volume = 1; }
  } catch (_) {}
}

function openVoicePill() {
  closeAiWindow();
  unlockMobileVoiceAudio();
  vibrateSoft(14);
  const pill = $("voicePill");
  if (!pill) return;
  callState.pillOpen = true;
  pill.classList.add("open");
  pill.setAttribute("aria-hidden", "false");
  const centerBtn = document.querySelector(".m-nav-center");
  if (centerBtn) centerBtn.classList.add("voice-active");
  updateVoicePillLangUI();
  setVoicePillText(callState.lang.startsWith("ar") ? "اتكلم دلوقتي... سامعك" : "Speak naturally... I'm listening");
  startVoiceCall();
}

function closeVoicePill() {
  const pill = $("voicePill");
  callState.pillOpen = false;
  callState.emptyCycles = 0;
  if (callState.idleCloseTimer) { clearTimeout(callState.idleCloseTimer); callState.idleCloseTimer = null; }
  if (callState.expandTimer) { clearTimeout(callState.expandTimer); callState.expandTimer = null; }
  if (pill) {
    pill.classList.remove("open", "expanded", "listening", "thinking", "speaking");
    pill.setAttribute("aria-hidden", "true");
  }
  const centerBtn = document.querySelector(".m-nav-center");
  if (centerBtn) centerBtn.classList.remove("voice-active");
  stopVoiceCall(false);
}

function toggleVoicePill() {
  if (callState.pillOpen) closeVoicePill();
  else openVoicePill();
}

function startVoiceCall() {
  callState.active = true;
  if ($("callStartBtn")) $("callStartBtn").style.display = "none";
  if ($("callEndBtn")) $("callEndBtn").style.display = "inline-flex";
  if ($("callTranscript")) $("callTranscript").textContent = "Listening — speak naturally in Arabic or English.";
  // On mobile, let SpeechRecognition own the hardware mic exclusively (prevents Android mic contention)
  if (!IS_MOBILE_DEVICE) {
    ensureMicAudioAnalyser().then(() => {
      if (callState.active) startVoiceVisualizerLoop();
    });
  }
  startVoiceVisualizerLoop();
  startListeningCycle();
}

function stopVoiceCall(keepStatus = false) {
  callState.active = false;
  clearCallTimers();
  stopRecognitionSafe();
  stopSpeechSafe();
  stopMicAudioAnalyser();
  if ($("callStartBtn")) $("callStartBtn").style.display = "inline-flex";
  if ($("callEndBtn")) $("callEndBtn").style.display = "none";
  setCallPhase("IDLE", keepStatus && $("callStatus") ? $("callStatus").textContent : "Tap Start Call to speak");
}

function startChatDictation() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { alert("Voice dictation is supported in Chrome or Edge."); return; }
  const btn = $("chatMicBtn");
  const rec = new SR();
  let sent = false;
  rec.lang = callState.lang;
  rec.continuous = false;
  rec.interimResults = false;
  btn.classList.add("listening");
  rec.onresult = (ev) => {
    if (sent) return;
    const res = ev.results[ev.results.length - 1];
    if (!res || !res.isFinal) return;
    sent = true;
    const txt = res[0].transcript.trim();
    if (txt) { $("chatInput").value = ""; queryCopilot(txt, false); }
  };
  rec.onerror = () => btn.classList.remove("listening");
  rec.onend = () => btn.classList.remove("listening");
  try { rec.start(); } catch (_) { btn.classList.remove("listening"); }
}

/* ==================== EVENT WIRING ==================== */
function bindEvents() {
  // Custom profile photo upload (optional when avatar UI is present)
  if ($("avatarUploadBtn") && $("avatarFileInput")) {
    $("avatarUploadBtn").addEventListener("click", () => $("avatarFileInput").click());
    $("avatarFileInput").addEventListener("change", (ev) => {
      const file = ev.target.files && ev.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = reader.result;
        try { localStorage.setItem(STORAGE_AVATAR, dataUrl); } catch (_) {}
        renderAvatar(dataUrl);
      };
      reader.readAsDataURL(file);
    });
  }

  // Navigation
  document.querySelectorAll(".nav-btn, .m-nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  // Unlock audio on first user tap so mobile sirens play immediately
  document.addEventListener("pointerdown", unlockAudio, { once: true });

  // Discreet Laptop -> Phone Instant Test Alert button
  if ($("quickTestMobileAlertBtn")) {
    $("quickTestMobileAlertBtn").addEventListener("click", () => sendRemotePhoneTestAlert("test"));
  }
  if ($("simCriticalAlertBtn")) {
    $("simCriticalAlertBtn").addEventListener("click", () => sendRemotePhoneTestAlert("emergency"));
  }
  initSettingsNavigation();

  // Mobile one-tap PWA install banner
  if ($("bannerInstallBtn")) $("bannerInstallBtn").addEventListener("click", installPwaApp);
  if ($("dismissInstallBannerBtn")) {
    $("dismissInstallBannerBtn").addEventListener("click", () => {
      if ($("pwaInstallBanner")) $("pwaInstallBanner").classList.remove("show");
    });
  }

  // Phone App & Strong Alerts modal
  $("phoneLinkBtn").addEventListener("click", openPhoneModal);
  $("closePhoneModalBtn").addEventListener("click", closePhoneModal);
  $("phoneLinkModal").addEventListener("click", (e) => { if (e.target === $("phoneLinkModal")) closePhoneModal(); });
  $("copyPhoneUrlBtn").addEventListener("click", copyPhoneUrl);
  $("installPwaBtn").addEventListener("click", installPwaApp);
  $("enableNotifBtn").addEventListener("click", requestPhoneNotificationPermission);
  if ($("testNativePushBtn")) {
    $("testNativePushBtn").addEventListener("click", testNativeWebPush);
  }
  if ("Notification" in window && Notification.permission === "granted") {
    setTimeout(() => subscribeNativeWebPush(false), 1800);
  }
  $("testPhoneAlertBtn").addEventListener("click", () => {
    unlockAudio();
    triggerStrongPhoneAlert(true);
  });
  $("saveNtfyBtn").addEventListener("click", saveNtfyTopic);
  $("testNtfyBtn").addEventListener("click", testNtfyTopic);

  // Emergency full-screen overlay buttons
  $("emergVentBtn").addEventListener("click", () => {
    sendCommand("WINDOW:OPEN");
    sendCommand("FAN:ON");
    hideEmergencyOverlay(15000);
  });
  $("emergMuteBtn").addEventListener("click", () => {
    sendCommand("BUZZER:MUTE");
    hideEmergencyOverlay(30000);
  });
  $("emergDismissBtn").addEventListener("click", () => {
    apiFetch("/api/alerts/ack", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => {});
    hideEmergencyOverlay(25000);
  });

  // Top-left brand logo opens full AI Chat (showing shared voice + text conversation history)
  if ($("brandChatBtn")) $("brandChatBtn").addEventListener("click", () => { if (callState.pillOpen) closeVoicePill(); openAiWindow("chat"); });
  if ($("mobileBrandChatBtn")) $("mobileBrandChatBtn").addEventListener("click", () => { if (callState.pillOpen) closeVoicePill(); openAiWindow("chat"); });
  // Bottom-right floating animated orb opens the top-center Voice Command Pill
  if ($("floatingAiBtn")) $("floatingAiBtn").addEventListener("click", () => toggleVoicePill());
  if ($("voicePillCloseBtn")) $("voicePillCloseBtn").addEventListener("click", () => closeVoicePill());
  if ($("voicePillLangBtn")) $("voicePillLangBtn").addEventListener("click", () => {
    const next = (callState.lang || "ar-EG").startsWith("ar") ? "en-US" : "ar-EG";
    setAiLanguage(next);
    if (callState.active && callState.phase === "LISTENING") {
      stopRecognitionSafe();
      startListeningCycle();
    }
  });
  if ($("aiLangToggleBtn")) $("aiLangToggleBtn").addEventListener("click", () => {
    const next = (callState.lang || "ar-EG").startsWith("ar") ? "en-US" : "ar-EG";
    setAiLanguage(next);
  });
  if ($("voicePillText")) $("voicePillText").addEventListener("click", () => { closeVoicePill(); openAiWindow("chat"); });
  if ($("voicePillOrb")) $("voicePillOrb").addEventListener("click", () => {
    if (callState.phase === "SPEAKING") interruptAiAndListen();
    else if (!callState.active) startVoiceCall();
    else { stopRecognitionSafe(); startListeningCycle(); }
  });
  if ($("sidebarAuditBtn")) $("sidebarAuditBtn").addEventListener("click", () => openAiWindow("chat"));
  if ($("aiStatusBtn")) $("aiStatusBtn").addEventListener("click", () => openAiWindow("chat"));
  if ($("topbarSettingsJumpBtn")) $("topbarSettingsJumpBtn").addEventListener("click", () => switchView("view-ble"));
  if ($("bleAutoReconnectBtn")) {
    const renderAutoReconn = () => {
      const on = localStorage.getItem("homesaver_ble_auto") !== "0";
      if ($("bleAutoReconnectText")) $("bleAutoReconnectText").textContent = `Auto-Reconnect: ${on ? "ON" : "OFF"}`;
      if ($("bleAutoReconnectDot")) $("bleAutoReconnectDot").className = on ? "dot online" : "dot";
    };
    renderAutoReconn();
    $("bleAutoReconnectBtn").addEventListener("click", () => {
      const next = localStorage.getItem("homesaver_ble_auto") === "0" ? "1" : "0";
      localStorage.setItem("homesaver_ble_auto", next);
      renderAutoReconn();
    });
  }
  if ($("wxCitySelect")) {
    const savedCity = localStorage.getItem("homesaver_wx_city");
    if (savedCity) $("wxCitySelect").value = savedCity;
    $("wxCitySelect").addEventListener("change", () => {
      localStorage.setItem("homesaver_wx_city", $("wxCitySelect").value);
      fetchLiveWeather(true);
    });
  }
  if ($("wifiCloudUrlInput")) {
    const isLocal = /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname);
    const savedUrl = localStorage.getItem("homesaver_wifi_url") || "";
    const usableSaved = savedUrl && !/localhost|127\.0\.0\.1/i.test(savedUrl) ? savedUrl : "";
    $("wifiCloudUrlInput").value = usableSaved || (isLocal ? "" : `${window.location.origin}/api/esp/telemetry`);
  }
  if ($("wifiSsidInput")) {
    const savedSsid = localStorage.getItem("homesaver_wifi_ssid");
    if (savedSsid) $("wifiSsidInput").value = savedSsid;
  }
  if ($("wifiSaveBtn")) {
    $("wifiSaveBtn").addEventListener("click", async () => {
      const ssid = ($("wifiSsidInput")?.value || "").trim();
      const pass = ($("wifiPassInput")?.value || "");
      let url = ($("wifiCloudUrlInput")?.value || "").trim();
      const hint = $("wifiSaveHint");
      if (!ssid) {
        if (hint) hint.textContent = "Please enter your 2.4 GHz Wi-Fi network name (SSID) first.";
        return;
      }
      if (!url) {
        url = `${window.location.origin}/api/esp/telemetry`;
      }
      if (/localhost|127\.0\.0\.1/i.test(url)) {
        if (hint) hint.textContent = "ESP32 cannot reach localhost! Enter your Railway Cloud URL ending in /api/esp/telemetry (or open Settings directly on Railway).";
        return;
      }
      if (!url.endsWith("/api/esp/telemetry")) {
        url = url.replace(/\/+$/, "") + "/api/esp/telemetry";
        if ($("wifiCloudUrlInput")) $("wifiCloudUrlInput").value = url;
      }
      try {
        localStorage.setItem("homesaver_wifi_ssid", ssid);
        localStorage.setItem("homesaver_wifi_url", url);
      } catch (_) {}
      if (!state.bleConnected && !state.usbConnected && !state.remoteSynced) {
        if (hint) hint.textContent = "Connect your ESP32 once via USB or Bluetooth above, then tap Save Wi-Fi to ESP32.";
        return;
      }
      await sendCommand(`WIFI:${ssid}|${pass}|${url}`);
      if (hint) hint.textContent = `Wi-Fi "${ssid}" sent to ESP32 -> ${url}. Wait ~5 seconds, then unplug USB and power ESP32 from any Power Bank.`;
    });
  }
  $("closeAiWindowBtn").addEventListener("click", closeAiWindow);
  $("aiWindowModal").addEventListener("click", (e) => { if (e.target === $("aiWindowModal")) closeAiWindow(); });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (callState.pillOpen) closeVoicePill();
      if ($("aiWindowModal").classList.contains("open")) closeAiWindow();
      if ($("phoneLinkModal").classList.contains("open")) closePhoneModal();
    }
  });
  $("openReportsQuickBtn").addEventListener("click", () => switchView("view-logs"));

  // Connection buttons
  if ($("bleConnectBtn")) $("bleConnectBtn").addEventListener("click", toggleBluetooth);
  if ($("hubBleBtn")) $("hubBleBtn").addEventListener("click", toggleBluetooth);
  if ($("usbConnectBtn")) $("usbConnectBtn").addEventListener("click", toggleUsbSerial);
  if ($("hubUsbBtn")) $("hubUsbBtn").addEventListener("click", toggleUsbSerial);
  if ($("hubSmartConnectBtn")) {
    $("hubSmartConnectBtn").addEventListener("click", runSmartConnect);
  }
  if ($("espFirmwareInstallBtn")) {
    $("espFirmwareInstallBtn").addEventListener("click", async () => {
      try {
        await apiFetch("/api/serial/pause", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ seconds: 120 }),
        });
      } catch (_) {}
      if (state.usbConnected) {
        await disconnectUsbSerial(true);
      }
      setSmartStatus("Flashing...", "USB port released automatically (browser + server bridge paused 120s) for ESP32 Firmware Installer.");
    }, true);
  }
  if (navigator.serial && typeof navigator.serial.addEventListener === "function") {
    navigator.serial.addEventListener("connect", async (ev) => {
      if (state.usbConnected || state.bleConnected) return;
      const port = ev.target;
      if (!port) return;
      setSmartStatus("Auto-Connecting", "ESP32 plugged in — reconnecting automatically...");
      setTimeout(async () => {
        if (state.usbConnected || state.bleConnected) return;
        try { await openUsbPort(port); } catch (_) {}
      }, 1500);
    });
  }

  $("simToggleBtn").addEventListener("click", () => {
    state.simEnabled = !state.simEnabled;
    if (!state.simEnabled && !state.bleConnected && !state.usbConnected) {
      resetToZero();
      logEvent("SIM", "Demo Simulator OFF — readings reset to 0");
    } else if (state.simEnabled) {
      logEvent("SIM", "Demo Simulator ON");
    }
    updateUI();
  });

  // Hub Profile pills
  document.querySelectorAll(".seg-group .profile-pill[data-profile]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.profile;
      const p = PROFILES[key];
      if (!p) return;
      state.activeProfile = key;
      document.querySelectorAll(".seg-group .profile-pill[data-profile]").forEach((b) => b.classList.toggle("active", b === btn));
      sendCommand(`THRESH:${p.thresh}`);
    });
  });

  // Mindnest bottom quick ESP32 command bar
  $("quickCmdForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const val = $("quickCmdInput").value.trim();
    if (!val) return;
    $("quickCmdInput").value = "";
    sendCommand(val);
  });

  // Bento card & hero stream interactions
  if ($("heroFlowStream")) $("heroFlowStream").addEventListener("click", () => switchView("view-logs"));
  if ($("cardGas")) $("cardGas").addEventListener("click", () => switchView("view-logs"));
  $("cardRisk").addEventListener("click", () => {
    openAiWindow("chat");
    queryCopilot("Give me today's gas stats and chart.", false);
  });
  $("cardFan").addEventListener("click", () => {
    const next = state.fanMode === "AUTO" ? "ON" : state.fanMode === "ON" ? "OFF" : "AUTO";
    sendCommand(`FAN:${next}`);
  });
  $("cardWindow").addEventListener("click", () => {
    const next = state.windowMode === "AUTO" ? "OPEN" : state.windowMode === "OPEN" ? "CLOSE" : "AUTO";
    sendCommand(`WINDOW:${next}`);
  });
  if ($("cardWeather")) $("cardWeather").addEventListener("click", openWeatherModal);
  if ($("heroWeatherStrip")) $("heroWeatherStrip").addEventListener("click", openWeatherModal);
  if ($("closeWeatherModalBtn")) $("closeWeatherModalBtn").addEventListener("click", closeWeatherModal);
  if ($("weatherModal")) {
    $("weatherModal").addEventListener("click", (e) => {
      if (e.target === $("weatherModal")) closeWeatherModal();
    });
  }
  // Fresh Air Boost: 1-tap full room ventilation (Fan ON + Window OPEN) or back to AUTO
  $("cardBuzzer").addEventListener("click", () => {
    if (state.fanOn && state.windowOpen) {
      sendCommand("FAN:AUTO");
      sendCommand("WINDOW:AUTO");
    } else {
      sendCommand("FAN:ON");
      sendCommand("WINDOW:OPEN");
    }
  });
  // Guard Mode: 1-tap cycles Home (1500) -> Sleep (1100) -> Away (1250), or clears active Emergency
  $("cardEmergency").addEventListener("click", () => {
    if (state.liveDemoActive || state.emergency) {
      triggerRealisticGasTest(false);
      sendCommand("EMERGENCY:OFF");
      return;
    }
    const nextThresh = state.thresh <= 1150 ? 1250 : state.thresh <= 1350 ? 1500 : 1100;
    state.thresh = nextThresh;
    if ($("threshSlider")) $("threshSlider").value = String(nextThresh);
    if ($("sliderThreshLabel")) $("sliderThreshLabel").textContent = String(nextThresh);
    sendCommand(`THRESH:${nextThresh}`);
    sendCommand("FAN:AUTO");
    sendCommand("WINDOW:AUTO");
    updateUI();
  });
  if ($("cardClimate")) $("cardClimate").addEventListener("click", () => switchView("view-ble"));
  if ($("cardLight")) $("cardLight").addEventListener("click", () => switchView("view-ble"));
  if ($("wiringAlertFixBtn")) {
    $("wiringAlertFixBtn").addEventListener("click", () => {
      switchView("view-ble");
      const card = $("hwDiagnosticsCard");
      if (card) card.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }

  // Hub buttons & sliders
  document.querySelectorAll("[data-cmd]").forEach((btn) => {
    btn.addEventListener("click", () => sendCommand(btn.dataset.cmd));
  });
  $("threshSlider").addEventListener("input", (e) => { $("sliderThreshLabel").textContent = e.target.value; });
  $("pushThreshBtn").addEventListener("click", () => sendCommand(`THRESH:${$("threshSlider").value}`));
  $("simGasSlider").addEventListener("input", (e) => {
    state.simTarget = Number(e.target.value);
    if (!state.simEnabled && !state.bleConnected && !state.usbConnected && !state.remoteSynced) state.simEnabled = true;
    $("simGasLabel").textContent = state.simTarget;
    updateUI();
  });
  $("audioToggleBtn").addEventListener("click", () => {
    state.webBeep = !state.webBeep;
    $("audioToggleBtn").textContent = `Web Beep: ${state.webBeep ? "ON" : "OFF"}`;
  });

  // Compact AI Window controls & collapsible Chats drawer
  if ($("toggleSessionsBtn")) {
    $("toggleSessionsBtn").addEventListener("click", () => {
      if ($("sessionDrawer")) $("sessionDrawer").classList.toggle("open");
    });
  }
  if ($("closeSessionsBtn")) {
    $("closeSessionsBtn").addEventListener("click", () => {
      if ($("sessionDrawer")) $("sessionDrawer").classList.remove("open");
    });
  }
  document.querySelectorAll(".ai-chip[data-prompt]").forEach((chip) => {
    chip.addEventListener("click", () => {
      const p = chip.dataset.prompt;
      if (p) queryCopilot(p, false);
    });
  });
  $("newSessionBtn").addEventListener("click", () => createNewSession(true, false));
  $("toggleCallModeBtn").addEventListener("click", () => setAiWindowMode(state.aiMode === "chat" ? "call" : "chat"));
  $("chatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const val = $("chatInput").value.trim();
    if (!val) return;
    $("chatInput").value = "";
    queryCopilot(val, false);
  });
  $("chatMicBtn").addEventListener("click", startChatDictation);

  // Voice Call controls
  $("callStartBtn").addEventListener("click", startVoiceCall);
  $("callEndBtn").addEventListener("click", () => stopVoiceCall(false));
  $("callOrb").addEventListener("click", () => {
    stopSpeechSafe();
    clearCallTimers();
    if (!callState.active) startVoiceCall();
    else { setCallPhase("LISTENING", "Listening..."); startListeningCycle(); }
  });
  const savedAiLang = localStorage.getItem("homesaver_ai_lang");
  callState.lang = savedAiLang === "en-US" ? "en-US" : "ar-EG";
  updateVoicePillLangUI();

  // Daily / Weekly / Monthly period switcher
  [
    ["periodDayBtn", "day"],
    ["periodWeekBtn", "week"],
    ["periodMonthBtn", "month"],
  ].forEach(([id, period]) => {
    if ($(id)) {
      $(id).addEventListener("click", () => {
        state.historyPeriod = period;
        renderHistoryView();
        fetchPeriodReport(period, true);
      });
    }
  });

  // History filter & report buttons
  if ($("filterAlertsBtn")) {
    $("filterAlertsBtn").addEventListener("click", () => {
      state.historyFilter = "alerts";
      renderHistoryView();
    });
  }
  if ($("filterAllBtn")) {
    $("filterAllBtn").addEventListener("click", () => {
      state.historyFilter = "all";
      renderHistoryView();
    });
  }
  $("exportCsvBtn").addEventListener("click", exportHistoryCsv);
  $("printReportBtn").addEventListener("click", openPrintableSafetyReport);
  $("clearHistoryBtn").addEventListener("click", () => {
    state.history = [];
    saveHistory();
    renderHistoryView();
  });

  // Hardware Guide bilingual toggle (English / Arabic inside Guide page only)
  if ($("guideEnBtn") && $("guideArBtn")) {
    $("guideEnBtn").addEventListener("click", () => {
      $("guideEnBtn").classList.add("active");
      $("guideArBtn").classList.remove("active");
      if ($("guideContentEn")) $("guideContentEn").style.display = "block";
      if ($("guideContentAr")) $("guideContentAr").style.display = "none";
    });
    $("guideArBtn").addEventListener("click", () => {
      $("guideArBtn").classList.add("active");
      $("guideEnBtn").classList.remove("active");
      if ($("guideContentEn")) $("guideContentEn").style.display = "none";
      if ($("guideContentAr")) $("guideContentAr").style.display = "block";
    });
  }

  window.addEventListener("resize", () => {
    drawHeroWave();
    drawStreamChart("gasChart", state.streamPoints);
    if ($("view-logs").classList.contains("active")) renderHistoryView();
  });
}

/* ==================== PHONE LINK, PWA & PC-TO-PHONE SYNC ==================== */
function openPhoneModal() {
  const modal = $("phoneLinkModal");
  if (modal) modal.classList.add("open");
  fetchNetworkLink();
  updateNotifButtonState();
  const inp = $("ntfyTopicInput");
  if (inp) inp.value = state.ntfyTopic;
}

function closePhoneModal() {
  const modal = $("phoneLinkModal");
  if (modal) modal.classList.remove("open");
}

async function fetchNetworkLink() {
  const el = $("phoneLanUrl");
  if (!el) return;
  try {
    const res = await apiFetch("/api/network");
    const data = await res.json();
    state.lanUrl = data.url || window.location.origin;
    el.textContent = state.lanUrl;
  } catch (_) {
    state.lanUrl = window.location.origin;
    el.textContent = state.lanUrl;
  }
}

async function copyPhoneUrl() {
  const txt = state.lanUrl || ($("phoneLanUrl") ? $("phoneLanUrl").textContent : "");
  if (!txt) return;
  try {
    await navigator.clipboard.writeText(txt);
    $("copyPhoneUrlBtn").textContent = "Copied";
    setTimeout(() => { $("copyPhoneUrlBtn").textContent = "Copy"; }, 1800);
  } catch (_) {
    prompt("Copy this Wi-Fi link on your phone:", txt);
  }
}

async function installPwaApp() {
  if (state.deferredInstallPrompt) {
    state.deferredInstallPrompt.prompt();
    try { await state.deferredInstallPrompt.userChoice; } catch (_) {}
    state.deferredInstallPrompt = null;
    $("installPwaBtn").textContent = "Installed";
  } else {
    alert("On Android Chrome: tap Menu (3 dots) -> Add to Home Screen.\nOn iPhone Safari: tap Share -> Add to Home Screen.");
  }
}

function updateNotifButtonState() {
  const btn = $("enableNotifBtn");
  if (!btn) return;
  if (!("Notification" in window)) { btn.textContent = "Alerts Ready"; return; }
  if (Notification.permission === "granted") btn.textContent = "Alerts: ON";
  else if (Notification.permission === "denied") btn.textContent = "Blocked in Browser";
  else btn.textContent = "Enable Alerts";
}

function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) outputArray[i] = rawData.charCodeAt(i);
  return outputArray;
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out (${Math.round(ms / 1000)}s)`)), ms)),
  ]);
}

let hsNotifyTimer = null;
function showHeadsUpNotification(title, body) {
  const el = $("hsNotifyBanner");
  if (!el) return;
  if ($("hsNotifyTitle")) $("hsNotifyTitle").textContent = title || "HomeSaver Safety Alert";
  if ($("hsNotifyText")) $("hsNotifyText").textContent = body || "";
  if ($("hsNotifyTime")) $("hsNotifyTime").textContent = "NOW";
  el.classList.add("show");
  clearTimeout(hsNotifyTimer);
  hsNotifyTimer = setTimeout(() => el.classList.remove("show"), 6500);
  const closeBtn = $("hsNotifyClose");
  if (closeBtn && !closeBtn.dataset.bound) {
    closeBtn.dataset.bound = "1";
    closeBtn.addEventListener("click", () => el.classList.remove("show"));
  }
}

async function subscribeNativeWebPush(verbose = true) {
  const statusEl = $("nativePushStatus");
  state.lastPushError = "";
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    state.lastPushError = "Browser does not support Web Push.";
    if (statusEl && verbose) statusEl.textContent = state.lastPushError;
    return false;
  }
  try {
    await withTimeout(navigator.serviceWorker.register("sw.js"), 3500, "ServiceWorker register").catch(() => {});
    const reg = await withTimeout(navigator.serviceWorker.ready, 4000, "ServiceWorker ready");
    const keyRes = await withTimeout(apiFetch("/api/push/vapid-key"), 4000, "VAPID key fetch");
    const keyData = await keyRes.json();
    if (!keyData || !keyData.publicKey) {
      state.lastPushError = "Server push key unavailable.";
      if (statusEl && verbose) statusEl.textContent = state.lastPushError;
      return false;
    }
    const expectedKey = urlBase64ToUint8Array(keyData.publicKey);
    let sub = await withTimeout(reg.pushManager.getSubscription(), 3000, "PushManager check");
    if (sub && sub.options && sub.options.applicationServerKey) {
      const cur = new Uint8Array(sub.options.applicationServerKey);
      const same = cur.length === expectedKey.length && cur.every((b, i) => b === expectedKey[i]);
      if (!same) {
        try { await withTimeout(sub.unsubscribe(), 2500, "Unsubscribe"); } catch (_) {}
        sub = null;
      }
    }
    if (!sub) {
      try {
        sub = await withTimeout(reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: expectedKey,
        }), 5000, "Push subscribe");
      } catch (firstErr) {
        try {
          const stale = await withTimeout(reg.pushManager.getSubscription(), 2500, "Stale check");
          if (stale) await withTimeout(stale.unsubscribe(), 2500, "Stale unsubscribe");
        } catch (_) {}
        sub = await withTimeout(reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: expectedKey,
        }), 5000, "Push subscribe retry");
      }
    }
    const subRes = await withTimeout(apiFetch("/api/push/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(sub.toJSON()),
    }), 4000, "Server subscribe");
    const subData = await subRes.json().catch(() => ({}));
    if (subRes.ok && subData.ok) {
      if (statusEl) statusEl.textContent = `Native phone push active (${subData.subscribers || 1} device(s) linked).`;
      return true;
    }
    state.lastPushError = subData.error || `Server rejected subscription (HTTP ${subRes.status}).`;
    if (statusEl && verbose) statusEl.textContent = state.lastPushError;
  } catch (e) {
    state.lastPushError = e.message || "Push service unavailable in this browser.";
    if (statusEl && verbose) statusEl.textContent = `Push note: ${state.lastPushError}`;
  }
  return false;
}

async function testNativeWebPush() {
  const statusEl = $("nativePushStatus");
  if (statusEl) statusEl.textContent = "Sending lock-screen test push (Web Push + ntfy)...";
  await subscribeNativeWebPush(false);
  try {
    const res = await apiFetch("/api/push/test", { method: "POST" });
    const data = await res.json();
    if (res.ok && data.ok) {
      const parts = [];
      if (data.sent > 0) parts.push(`Web Push ${data.sent}/${data.total || data.sent}`);
      if (data.ntfyOk) parts.push(`ntfy (${data.ntfyTopic})`);
      if (statusEl) statusEl.textContent = `Lock-screen alert delivered via ${parts.join(" + ")}.`;
    } else {
      if (statusEl) statusEl.textContent = data.error || "No devices subscribed yet. Open the Cloudflare HTTPS link on your phone and tap Enable Alerts.";
    }
  } catch (_) {
    if (statusEl) statusEl.textContent = "Could not reach server to send test push.";
  }
}

async function requestPhoneNotificationPermission() {
  unlockAudio();
  if (!("Notification" in window)) {
    alert("In-app loud siren and vibration are ready!");
    return;
  }
  try {
    const perm = await Notification.requestPermission();
    updateNotifButtonState();
    if (perm === "granted") {
      await subscribeNativeWebPush(true);
      sendNativePhoneNotification("HomeSaver AI Alerts Enabled", "You will receive instant gas leak alerts on this device even when the browser is closed.");
    }
  } catch (_) {}
}

async function loadNtfyTopic() {
  try {
    state.ntfyTopic = localStorage.getItem(STORAGE_NTFY) || "";
  } catch (_) {}
  try {
    const res = await apiFetch("/api/notify/config");
    const data = await res.json();
    if (data && typeof data.topic === "string" && data.topic) {
      state.ntfyTopic = data.topic;
      try { localStorage.setItem(STORAGE_NTFY, data.topic); } catch (_) {}
    }
  } catch (_) {}
  if ($("ntfyTopicInput")) $("ntfyTopicInput").value = state.ntfyTopic;
  if (state.ntfyTopic && $("ntfyStatusMsg")) {
    $("ntfyStatusMsg").textContent = `Synced topic: ${state.ntfyTopic}`;
  }
}

async function saveNtfyTopic() {
  const val = ($("ntfyTopicInput") ? $("ntfyTopicInput").value : "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
  state.ntfyTopic = val;
  try { localStorage.setItem(STORAGE_NTFY, val); } catch (_) {}
  try {
    await apiFetch("/api/notify/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ topic: val }),
    });
  } catch (_) {}
  if ($("ntfyStatusMsg")) {
    $("ntfyStatusMsg").textContent = val
      ? `Saved & synced! Subscribe to "${val}" in the ntfy phone app.`
      : "Cleared background push topic.";
  }
}

async function testNtfyTopic() {
  await saveNtfyTopic();
  if (!state.ntfyTopic) {
    if ($("ntfyStatusMsg")) $("ntfyStatusMsg").textContent = "Enter a private random topic name first (e.g. hs-a9f4c2...).";
    return;
  }
  if ($("ntfyStatusMsg")) $("ntfyStatusMsg").textContent = "Sending urgent test push...";
  const ok = await sendNtfyBackgroundAlert("HomeSaver AI Test", "Urgent gas leak push notification test succeeded!", true);
  if ($("ntfyStatusMsg")) {
    $("ntfyStatusMsg").textContent = ok
      ? "Test push sent! Check your phone notification."
      : "Could not reach push server (check PC internet connection).";
  }
}

function applyRemoteTelemetry(data) {
  if (!data || !data.connected) return;
  state.simEnabled = false;
  state.remoteSynced = true;
  state.remoteSource = data.source || "PC";
  state.base = Number(data.base ?? data.baseline ?? 0);
  state.thresh = Number(data.thresh || state.thresh);
  if (data.thOff !== undefined) state.thOff = Number(data.thOff);
  if (data.seq !== undefined) state.seq = Number(data.seq);
  state.tempC = Number(data.tempC ?? 0);
  state.humidity = Number(data.humidity ?? 0);
  state.dhtOk = Boolean(data.dhtOk ?? false);
  state.lightPct = Number(data.lightPct ?? 0);
  state.lightState = String(data.lightState || "Dark");
  state.lightRaw = Number(data.lightRaw ?? 0);
  state.heatAlert = Boolean(data.heatAlert ?? false);
  state.warmingUp = Boolean(data.warmingUp ?? false);
  state.preAlarm = Boolean(data.preAlarm ?? data.pa ?? false);
  state.fault = Boolean(data.fault ?? data.fl ?? false);
  if (data.alertState && typeof data.alertState.acked === "boolean") {
    state.alertAcked = data.alertState.acked;
  }
  if (!state.liveDemoActive) {
    state.gas = Number(data.gas ?? data.adc ?? 0);
    state.ppm = Number(data.ppm || 0);
    state.lel = Number(data.lel || 0);
    state.slope = Number(data.slope || 0);
    state.safetyScore = Number(data.safetyScore || 0);
    state.alarm = Boolean(data.alarm ?? false);
  }
  state.peak = Math.max(state.peak, Number(data.peak || 0));
  state.fanMode = data.fanMode || state.fanMode;
  state.fanOn = Boolean(data.fanOn);
  if (data.relayLow !== undefined) state.relayLow = Boolean(data.relayLow);
  state.windowMode = data.windowMode || state.windowMode;
  state.windowOpen = Boolean(data.windowOpen);
  state.buzzerOn = Boolean(data.buzzerOn);
  state.emergency = Boolean(data.emergency || state.liveDemoActive);
  state.gasHealth = String(data.gasHealth || (state.gas >= 4090 ? "GND_OPEN" : state.gas <= 5 ? "DISCONNECTED" : "OK"));
  state.dhtHealth = String(data.dhtHealth || (state.dhtOk ? "OK" : "DISCONNECTED"));
  state.ldrHealth = String(data.ldrHealth || "OK");

  updateSyncBadges();
  pushStreamSample();
  if ((state.alarm || state.emergency || state.heatAlert) && !state.buzzerMuted) {
    triggerStrongPhoneAlert(false);
  } else if (!state.alarm && !state.emergency && !state.heatAlert) {
    const ov = $("emergencyAlertOverlay");
    if (ov && ov.classList.contains("open")) ov.classList.remove("open");
  }
  updateUI();
}

function updateSyncBadges() {
  if ($("phoneSyncDot")) {
    $("phoneSyncDot").className = "dot " + (state.wsConnected || state.remoteSynced ? "online" : "");
  }
  if ($("phoneSyncBadge")) {
    $("phoneSyncBadge").textContent = state.wsConnected
      ? `WebSocket Live • ${state.wsPeers} device${state.wsPeers > 1 ? "s" : ""}`
      : "HTTP Sync Fallback";
  }
  if ($("phoneSyncMeta")) {
    if (state.remoteSynced) $("phoneSyncMeta").textContent = `Real-Time WebSocket Mirror (${state.remoteSource})`;
    else if (state.wsConnected) $("phoneSyncMeta").textContent = `WebSocket Active • ${state.wsPeers} connected`;
    else $("phoneSyncMeta").textContent = "Reconnecting WebSocket...";
  }
}

async function connectWebSocket() {
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) return;
  const proto = window.location.protocol === "https:" ? "wss" : "ws";
  let ticket = "";
  try {
    if (window.HomeSaverAuth) ticket = await window.HomeSaverAuth.getWsTicket();
  } catch (_) {}
  const wsUrl = proto + "://" + window.location.host + "/ws" + (ticket ? `?ticket=${encodeURIComponent(ticket)}` : "");
  try {
    const ws = new WebSocket(wsUrl);
    state.ws = ws;
    ws.onopen = () => {
      state.wsConnected = true;
      updateSyncBadges();
      if (isLocalLiveSource()) {
        try { ws.send(JSON.stringify({ type: "telemetry", data: buildTelemetryPayload() })); } catch (_) {}
      }
    };
    ws.onmessage = async (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "peers") {
          state.wsPeers = Number(msg.count || 1);
          updateSyncBadges();
        } else if (msg.type === "telemetry" && !isLocalLiveSource()) {
          if (msg.data && msg.data.connected) applyRemoteTelemetry(msg.data);
          else if (state.remoteSynced) {
            state.remoteSynced = false;
            resetToZero();
            updateUI();
          }
        } else if (msg.type === "command" && isLocalLiveSource() && msg.cmd) {
          await sendCommand(msg.cmd);
        } else if (msg.type === "command_rejected") {
          logEvent("SAFETY", `Blocked ${msg.cmd}: ${msg.reason || "Interlock active"}`);
        } else if (msg.type === "alert_acked") {
          state.alertAcked = true;
          hideEmergencyOverlay(30000);
          logEvent("SAFETY", "Active alert acknowledged across connected devices");
          fetchSystemDiagnostics();
        } else if (msg.type === "device_offline") {
          logEvent("ALERT", "ESP32 heartbeat timeout (>30s) — monitoring interrupted!");
          fetchSystemDiagnostics();
        } else if (msg.type === "test_alert") {
          showHeadsUpNotification(msg.title || "HomeSaver Safety Alert", msg.body || "Live test alert received across connected devices.");
          triggerStrongPhoneAlert(true);
        } else if (msg.type === "ntfy_config" && typeof msg.topic === "string") {
          state.ntfyTopic = msg.topic;
          try { localStorage.setItem(STORAGE_NTFY, msg.topic); } catch (_) {}
          if ($("ntfyTopicInput")) $("ntfyTopicInput").value = msg.topic;
          if ($("ntfyStatusMsg")) $("ntfyStatusMsg").textContent = msg.topic ? `Synced topic: ${msg.topic}` : "Not configured yet.";
        }
      } catch (_) {}
    };
    ws.onclose = () => {
      state.wsConnected = false;
      updateSyncBadges();
      clearTimeout(state.wsReconnectTimer);
      state.wsReconnectTimer = setTimeout(connectWebSocket, 2200);
    };
    ws.onerror = () => {
      try { ws.close(); } catch (_) {}
    };
  } catch (_) {}
}

async function syncLoopTick() {
  if (isLocalLiveSource()) {
    state.remoteSynced = false;
    const payload = buildTelemetryPayload();
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      try {
        state.ws.send(JSON.stringify({ type: "telemetry", data: payload }));
        updateSyncBadges();
        return;
      } catch (_) {}
    }
    try {
      const res = await apiFetch("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (Array.isArray(data.commands) && data.commands.length) {
        for (const c of data.commands) await sendCommand(c);
      }
    } catch (_) {}
    return;
  }

  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    try { state.ws.send(JSON.stringify({ type: "ping" })); } catch (_) {}
    return;
  }

  try {
    const res = await apiFetch("/api/sync/state");
    const data = await res.json();
    if (data && data.connected && data.fresh) {
      applyRemoteTelemetry(data);
    } else if (state.remoteSynced) {
      state.remoteSynced = false;
      updateSyncBadges();
      resetToZero();
      updateUI();
    }
  } catch (_) {}
}

async function requestWakeLock() {
  if (!("wakeLock" in navigator)) return;
  try { state.wakeLock = await navigator.wakeLock.request("screen"); } catch (_) {}
}

function isRunningInNativeApk() {
  try {
    if (window.HomeSaverNative && typeof window.HomeSaverNative.isNativeApp === "function") {
      localStorage.setItem("homesaver_native_apk", "1");
      return true;
    }
    const params = new URLSearchParams(window.location.search);
    if (params.get("source") === "android_apk") {
      localStorage.setItem("homesaver_native_apk", "1");
      return true;
    }
    if (localStorage.getItem("homesaver_native_apk") === "1") return true;
    if (/\bwv\b/i.test(navigator.userAgent)) return true;
  } catch (_) {}
  return false;
}

function initSettingsNavigation() {
  const home = $("settingsHomeMenu");
  const sub = $("settingsSubView");
  const backBtn = $("settingsBackBtn");
  const subTitle = $("settingsSubTitle");
  if (!home || !sub) return;

  const openSection = (key, title) => {
    home.style.display = "none";
    sub.style.display = "block";
    if (subTitle) subTitle.textContent = title || "Settings";
    sub.querySelectorAll(".settings-subpanel").forEach((p) => {
      p.classList.toggle("active", p.dataset.settingsPanel === key);
    });
    try {
      sessionStorage.setItem("homesaver_settings_sub", key);
      sessionStorage.setItem("homesaver_settings_sub_title", title || "Settings");
    } catch (_) {}
  };
  const closeSection = () => {
    sub.style.display = "none";
    home.style.display = "block";
    try {
      sessionStorage.removeItem("homesaver_settings_sub");
      sessionStorage.removeItem("homesaver_settings_sub_title");
    } catch (_) {}
  };
  window.__homesaverCloseSettingsSub = closeSection;

  home.querySelectorAll("[data-settings-open]").forEach((btn) => {
    btn.addEventListener("click", () => openSection(btn.dataset.settingsOpen, btn.dataset.settingsTitle));
  });
  if (backBtn) backBtn.addEventListener("click", closeSection);

  // Restore open Settings sub-section after refresh
  try {
    const savedSub = sessionStorage.getItem("homesaver_settings_sub");
    if (savedSub) {
      const savedTitle = sessionStorage.getItem("homesaver_settings_sub_title") || "Settings";
      openSection(savedSub, savedTitle);
    }
  } catch (_) {}

  if (isRunningInNativeApk()) {
    const dlBtn = $("apkDownloadBtn");
    if (dlBtn) {
      dlBtn.style.display = "inline-flex";
      const sp = dlBtn.querySelector("span");
      if (sp) sp.textContent = "Update Android APK (v2.1)";
    }
    if ($("nativeApkActiveBadge")) $("nativeApkActiveBadge").style.display = "inline-flex";
    if ($("settingsAppModeVal")) $("settingsAppModeVal").textContent = "Native Android APK";
    if ($("pwaInstallBanner")) $("pwaInstallBanner").classList.remove("show");
  }
}

async function sendRemotePhoneTestAlert(mode = "test") {
  const isEmergency = mode === "emergency";
  const btn = isEmergency ? $("simCriticalAlertBtn") : $("quickTestMobileAlertBtn");
  const setStatus = (msg, isErr = false) => {
    const el = $("settingsAlertStatus");
    if (el) {
      el.textContent = msg;
      el.style.color = isErr ? "#c53f2e" : "#1d645b";
    }
    const modalEl = $("nativePushStatus");
    if (modalEl) modalEl.textContent = msg;
  };
  if (btn) btn.style.opacity = "0.75";
  unlockAudio();
  setStatus(isEmergency ? "Dispatching CRITICAL Gas Emergency alert..." : "Sending detailed test alert...");

  let perm = ("Notification" in window) ? Notification.permission : "unsupported";
  let thisDeviceSubscribed = false;
  if (!isRunningInNativeApk()) {
    if (perm === "default") {
      try { perm = await withTimeout(Notification.requestPermission(), 5000, "Permission"); } catch (_) {}
      updateNotifButtonState();
    }
    if (perm === "granted") {
      thisDeviceSubscribed = await subscribeNativeWebPush(true);
    }
  }

  let pushSent = 0;
  let pushTotal = 0;
  let ntfyOk = false;
  let serverErr = "";
  try {
    const res = await withTimeout(apiFetch("/api/push/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode }),
    }), 6500, "Server push");
    const data = await res.json().catch(() => ({}));
    pushSent = Number(data.sent || 0);
    pushTotal = Number(data.total || pushSent);
    ntfyOk = Boolean(data.ntfyOk);
    serverErr = data.error || "";
  } catch (e) {
    serverErr = e.message || "Server unreachable";
  }

  const gasV = Math.round(state.gas || 0);
  const tempTxt = state.tempC != null ? Number(state.tempC).toFixed(1) + "°C" : "--";
  const alertTitle = isEmergency ? "CRITICAL GAS LEAK — EVACUATE & VENTILATE" : "[TEST] HomeSaver Protection Active";
  const liveSummary = isEmergency
    ? `DANGER: ${Math.max(gasV, 2480)} ADC (~1,420 ppm · 2.8% LEL) | Temp: ${tempTxt}\nAuto-Response: Exhaust Fan ON · Smart Window OPEN · Siren ACTIVE\nAction: Shut off gas valve immediately & ventilate area.`
    : `Gas: ${gasV} ADC | Temp: ${tempTxt} | Fan: ${state.fanOn ? "ON" : "OFF"}\nChannels: Native App + Cloud Ready (WebPush ${pushSent}/${pushTotal})`;

  showHeadsUpNotification(alertTitle, liveSummary);
  if (window.HomeSaverNative && typeof window.HomeSaverNative.triggerAlert === "function") {
    try { window.HomeSaverNative.triggerAlert(alertTitle, liveSummary, !isEmergency); } catch (_) {}
  }
  playEmergencySirenPulse();
  if (navigator.vibrate) { try { navigator.vibrate(isEmergency ? [500, 120, 500, 120, 700] : [260, 90, 260]); } catch (_) {} }

  if (!isRunningInNativeApk() && perm === "granted" && (!thisDeviceSubscribed || pushSent === 0)) {
    sendNativePhoneNotification(alertTitle, liveSummary, true);
  }

  if (isRunningInNativeApk()) {
    setStatus(isEmergency ? "CRITICAL Gas Emergency alert delivered on HomeSaver Android App ✓" : "Detailed test alert delivered on HomeSaver Android App ✓");
  } else if (perm === "denied") {
    setStatus(`Browser blocked OS notifications. Sent to Native APK & other devices (${pushSent}) ✓.`, true);
  } else if (thisDeviceSubscribed && pushSent > 0) {
    setStatus(`Delivered! Web Push ${pushSent}/${pushTotal}${ntfyOk ? " + ntfy ✓" : ""}.`);
  } else {
    setStatus(`Alert dispatched to Native APK & live dashboard ✓${serverErr ? ` (${serverErr})` : ""}`);
  }
  logEvent("ALERT", `${isEmergency ? "Critical emergency demo" : "Test alert"} dispatched (WebPush ${pushSent}/${pushTotal})`);
  setTimeout(() => { if (btn) btn.style.opacity = ""; }, 700);
}

function maybeShowMobileInstallBanner() {
  const isStandalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
  const banner = $("pwaInstallBanner");
  if (!banner) return;
  if (isRunningInNativeApk() || isStandalone) {
    banner.classList.remove("show");
    return;
  }
  if (window.innerWidth <= 960) {
    banner.classList.add("show");
  } else {
    banner.classList.remove("show");
  }
}

function registerPwa() {
  if (isRunningInNativeApk()) {
    if ($("pwaInstallBanner")) $("pwaInstallBanner").classList.remove("show");
  }
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").then(() => {
      if (!isRunningInNativeApk() && "Notification" in window && Notification.permission === "granted") {
        subscribeNativeWebPush(false);
      }
    }).catch(() => {});
  }
  if ($("fusionActionBtn")) {
    $("fusionActionBtn").addEventListener("click", () => {
      const cmd = $("fusionActionBtn").dataset.fusionCmd || "CALIBRATE";
      if (cmd === "OPEN_HUB") { switchView("view-ble"); return; }
      if (cmd === "VENTILATE") {
        sendCommand("FAN:ON");
        sendCommand("WINDOW:OPEN");
        return;
      }
      sendCommand(cmd);
    });
  }
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    if (isRunningInNativeApk()) return;
    state.deferredInstallPrompt = e;
    if ($("installPwaBtn")) $("installPwaBtn").textContent = "Install App Now";
    if ($("pwaInstallBanner")) $("pwaInstallBanner").classList.add("show");
  });
  window.addEventListener("appinstalled", () => {
    if ($("pwaInstallBanner")) $("pwaInstallBanner").classList.remove("show");
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      if (!state.wsConnected) connectWebSocket();
      if ("Notification" in window && Notification.permission === "granted") subscribeNativeWebPush(false);
      requestWakeLock();
    }
  });
}

async function syncHistoryFromServer() {
  try {
    const res = await apiFetch("/api/history?period=day&limit=300");
    if (!res.ok) return;
    const data = await res.json();
    if (data && Array.isArray(data.items) && data.items.length) {
      state.history = data.items;
      renderHistoryView();
    }
  } catch (_) {}
}

/* ==================== LIVE SECURITY & SERVER DIAGNOSTICS ==================== */
async function fetchSystemDiagnostics() {
  if (!$("secDiagCard")) return;
  try {
    const res = await apiFetch("/api/system/diagnostics");
    if (!res.ok) return;
    const d = await res.json();
    if (!d || !d.ok) return;

    const sec = d.security || {};
    const saf = d.safety || {};
    const alert = saf.alert || {};
    const hist = d.historyToday || {};

    const secOk = Boolean(sec.staticAllowlist && sec.authEnabled && sec.wsMaskingEnforced && sec.commandInterlocks);
    setDiagBadge("secDiagBadge", secOk ? "Hardened" : "Degraded", secOk ? "ok" : "warn");
    if ($("secDiagAuthVal")) $("secDiagAuthVal").textContent = secOk ? "Token + WS Mask + Interlocks" : "Check config";
    setDiagBadge("secDiagAuthBadge", secOk ? "Active" : "Warn", secOk ? "ok" : "warn");

    const ageTxt = saf.lastTelemetryAgeSec !== null && saf.lastTelemetryAgeSec !== undefined ? `${saf.lastTelemetryAgeSec}s ago` : "No packets";
    const alertTxt = alert.active ? (alert.acked ? `ACK (${alert.cause})` : `ACTIVE (${alert.cause})`) : (saf.preAlarm ? "PRE-ALARM" : "Standby");
    if ($("secDiagHeartbeatVal")) $("secDiagHeartbeatVal").textContent = `${ageTxt} · ${alertTxt}`;
    setDiagBadge("secDiagHeartbeatBadge", saf.espConnected ? "Live" : "Offline", saf.espConnected ? (alert.active ? "fault" : "ok") : "offline");

    const peers = Number(d.wsPeers || 0);
    const subs = Number(sec.pushSubscribers || 0);
    if ($("secDiagPushVal")) $("secDiagPushVal").textContent = `${peers} WS peer${peers === 1 ? "" : "s"} · ${subs} Push sub${subs === 1 ? "" : "s"}`;
    setDiagBadge("secDiagPushBadge", subs > 0 ? "Ready" : "No Subs", subs > 0 ? "ok" : "warn");

    if ($("secDiagDbVal")) $("secDiagDbVal").textContent = `${hist.count || 0} samples · Peak ${hist.peak || 0} ADC · ${hist.alarms || 0} alarms`;
  } catch (_) {
    setDiagBadge("secDiagBadge", "Offline", "offline");
  }
}

/* ==================== LIVE ATMOSPHERIC WEATHER & DAILY/WEEKLY FORECAST ==================== */
function getTimeAwareGreeting() {
  const h = new Date().getHours();
  if (h >= 5 && h < 12) return "Good morning, how are you?";
  if (h >= 12 && h < 17) return "Good afternoon, how's your day?";
  if (h >= 17 && h < 22) return "Good evening, how are you?";
  return "Good night, all quiet.";
}

function renderWeatherModal(wx) {
  if (!wx || !wx.available) return;
  if ($("wxModalCity")) $("wxModalCity").textContent = `${wx.city} — Live & 7-Day Forecast`;
  if ($("wxModalSub")) $("wxModalSub").textContent = `${wx.conditionEn} · High ${Math.round(wx.tempMaxC)}° / Low ${Math.round(wx.tempMinC)}° · ${wx.source}`;
  if ($("wxModalToday")) {
    $("wxModalToday").innerHTML = `
      <div class="wx-stat-tile"><div class="wx-stat-lbl">Temperature</div><div class="wx-stat-val">${wx.tempC}°C</div></div>
      <div class="wx-stat-tile"><div class="wx-stat-lbl">Wind</div><div class="wx-stat-val">${wx.windKmh} km/h</div></div>
      <div class="wx-stat-tile"><div class="wx-stat-lbl">Pressure</div><div class="wx-stat-val">${Math.round(wx.pressureHpa)} hPa</div></div>
      <div class="wx-stat-tile"><div class="wx-stat-lbl">Air Quality</div><div class="wx-stat-val">${wx.aqi !== null && wx.aqi !== undefined ? `AQI ${wx.aqi}` : `${wx.humidity}% RH`}</div></div>
    `;
  }
  const weekEl = $("wxModalWeek");
  if (weekEl) {
    const days = Array.isArray(wx.weekly) ? wx.weekly : [];
    weekEl.innerHTML = days.length
      ? days.map((d) => `
          <div class="wx-day-row">
            <div class="wx-day-name">${escapeHtml(d.dayEn || d.date)}</div>
            <div class="wx-day-cond">${escapeHtml(d.conditionEn || "")}</div>
            <div class="wx-day-wind">${Math.round(d.windMaxKmh || 0)} km/h</div>
            <div class="wx-day-temps">${Math.round(d.tempMaxC)}° <span>/ ${Math.round(d.tempMinC)}°</span></div>
          </div>
        `).join("")
      : `<div class="wx-day-row"><div class="wx-day-cond">Loading 7-day forecast...</div></div>`;
  }
}

function openWeatherModal() {
  const m = $("weatherModal");
  if (!m) return;
  if (state.weather && state.weather.available) {
    renderWeatherModal(state.weather);
  } else {
    fetchLiveWeather(true);
  }
  m.classList.add("open");
}

function closeWeatherModal() {
  const m = $("weatherModal");
  if (m) m.classList.remove("open");
}

function updateSolarArcPosition() {
  const now = new Date();
  const hr = now.getHours() + now.getMinutes() / 60;
  const sunEl = $("wxSunWrap");
  const moonEl = $("wxMoonEl");

  // Daytime solar arc: 05:30 (left edge) -> 12:30 (top-center) -> 18:30 (right edge)
  const dayProgress = Math.max(0, Math.min(1, (hr - 5.5) / 13.0));
  const sunLeft = 10 + dayProgress * 78;
  const sunTop = 26 - Math.sin(dayProgress * Math.PI) * 58;
  if (sunEl) {
    sunEl.style.setProperty("--sun-left", `${sunLeft.toFixed(1)}%`);
    sunEl.style.setProperty("--sun-top", `${sunTop.toFixed(1)}px`);
  }

  // Nighttime lunar arc: 18:30 -> 05:30
  const nightHr = hr >= 18.5 ? hr - 18.5 : hr + 5.5;
  const nightProgress = Math.max(0, Math.min(1, nightHr / 11.0));
  const moonLeft = 14 + nightProgress * 72;
  const moonTop = 44 - Math.sin(nightProgress * Math.PI) * 34;
  if (moonEl) {
    moonEl.style.setProperty("--moon-left", `${moonLeft.toFixed(1)}%`);
    moonEl.style.setProperty("--moon-top", `${moonTop.toFixed(1)}px`);
  }
}

const ALL_WEATHER_THEMES = [
  "sunny", "sunrise", "sunset", "partly-cloudy", "cloudy", "overcast",
  "foggy", "rainy", "stormy", "windy", "night", "night-cloudy", "night-rainy",
];

function getSkyIconSvg(theme) {
  const base = 'class="wx-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"';
  if (theme === "night") {
    return `<svg ${base}><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`;
  }
  if (theme === "night-cloudy") {
    return `<svg ${base}><path d="M12 3a6 6 0 0 0 6 6 6 6 0 0 1-1.5 4"/><path d="M7 19h10a4 4 0 0 0 0-8h-1.2A5 5 0 0 0 6 12.5 3.5 3.5 0 0 0 7 19z"/></svg>`;
  }
  if (theme === "partly-cloudy") {
    return `<svg ${base}><path d="M12 2v2m4.93 1.07-1.41 1.41M20 12h2M7.05 6.46 5.64 5.05"/><path d="M15.5 11a4 4 0 0 0-7-2.6"/><path d="M6 19h11a4 4 0 0 0 0-8h-1.2A5 5 0 0 0 6 12.5 3.5 3.5 0 0 0 6 19z"/></svg>`;
  }
  if (theme === "cloudy" || theme === "overcast") {
    return `<svg ${base}><path d="M17.5 19H9a5 5 0 0 1-.5-9.98A6 6 0 0 1 20 11a4 4 0 0 1-2.5 8z"/></svg>`;
  }
  if (theme === "foggy") {
    return `<svg ${base}><path d="M4 10h16M3 14h18M6 18h12"/><path d="M7 10a5 5 0 0 1 9.6-1.5"/></svg>`;
  }
  if (theme === "rainy" || theme === "night-rainy") {
    return `<svg ${base}><path d="M17.5 15H9a4.5 4.5 0 0 1-.4-8.98A5.5 5.5 0 0 1 19 8a3.5 3.5 0 0 1-1.5 7z"/><path d="M8 19l-1 2m5-2-1 2m5-2-1 2"/></svg>`;
  }
  if (theme === "stormy") {
    return `<svg ${base}><path d="M17.5 15H9a4.5 4.5 0 0 1-.4-8.98A5.5 5.5 0 0 1 19 8a3.5 3.5 0 0 1-1.5 7z"/><path d="M13 15l-2 4h3l-2 4"/></svg>`;
  }
  if (theme === "windy") {
    return `<svg ${base}><path d="M9.59 4.59A2 2 0 1 1 11 8H2m10.59 11.41A2 2 0 1 0 14 16H2m15.73-8.27A2.5 2.5 0 1 1 19.5 12H2"/></svg>`;
  }
  return `<svg ${base}><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32l1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`;
}

function applyHeroWeather(wx, greet) {
  updateSolarArcPosition();
  const banner = $("heroBanner");
  const greetEl = $("heroGreeting");
  const tempChip = $("wxTempChip");
  const condChip = $("wxCondChip");
  const skyIcon = $("wxSkyIcon");
  const rainChip = $("wxRainChip");
  const windChip = $("wxWindChip");
  const card = $("cardWeather");
  const cardTemp = $("cardWxTemp");
  const cardSub = $("cardWxSub");
  const cardWeek = $("cardWxWeekList");

  const uname = getUserName();
  const baseGreet = (greet && greet.titleEn) || getTimeAwareGreeting();
  if (greetEl) {
    greetEl.textContent = uname && uname !== "HomeSaver User" ? `${baseGreet.replace(/[?.!]+$/, "")}, ${uname}` : baseGreet;
  }

  if (!wx || !wx.available) return;
  let theme = ALL_WEATHER_THEMES.includes(wx.theme) ? wx.theme : "sunny";
  // Real-time golden hour sunrise/sunset sky tint when sky is clear/sunny
  if (theme === "sunny" && wx.isDay !== false) {
    const nowH = new Date().getHours() + new Date().getMinutes() / 60;
    if (nowH >= 5.2 && nowH <= 7.2) theme = "sunrise";
    else if (nowH >= 17.0 && nowH <= 18.8) theme = "sunset";
  }

  if (banner) {
    ALL_WEATHER_THEMES.forEach((t) => banner.classList.remove(`weather-${t}`));
    banner.classList.add(`weather-${theme}`);
    banner.dataset.weatherTheme = theme;
    requestAnimationFrame(() => drawHeroWave());
  }
  if (card) {
    const cardTheme = ["rainy", "night-rainy", "stormy"].includes(theme)
      ? "rainy"
      : (["night", "night-cloudy"].includes(theme)
        ? "night"
        : (["cloudy", "overcast", "partly-cloudy", "foggy"].includes(theme)
          ? "cloudy"
          : (theme === "windy" ? "windy" : "sunny")));
    card.classList.remove("wx-theme-sunny", "wx-theme-cloudy", "wx-theme-rainy", "wx-theme-windy", "wx-theme-night");
    card.classList.add(`wx-theme-${cardTheme}`);
  }

  const todayForecast = Array.isArray(wx.weekly) && wx.weekly[0] ? wx.weekly[0] : null;
  const rainProb = todayForecast && todayForecast.precipProb !== undefined ? todayForecast.precipProb : 0;

  if (skyIcon) skyIcon.innerHTML = getSkyIconSvg(theme);
  if (tempChip) tempChip.textContent = `${Math.round(wx.tempC)}°C`;
  if (condChip) {
    const cc = Number(wx.cloudCover || 0);
    const condTxt = wx.conditionEn || "";
    condChip.textContent = (theme === "overcast" && cc >= 80) ? `${condTxt} · ${Math.round(cc)}%` : condTxt;
  }
  if (rainChip) rainChip.textContent = `Rain ${rainProb}%`;
  if (windChip) windChip.textContent = `${wx.windKmh} km/h`;

  if (cardTemp) cardTemp.textContent = `${Math.round(wx.tempC)}°C`;
  if (cardSub) cardSub.textContent = wx.conditionEn;
  if (cardWeek && Array.isArray(wx.weekly) && wx.weekly.length) {
    cardWeek.innerHTML = wx.weekly.slice(0, 7).map((d) => `
      <div class="wx-week-mini-row">
        <span class="wx-week-mini-day">${escapeHtml(d.dayEn || d.date)}</span>
        <span class="wx-week-mini-temps">${Math.round(d.tempMaxC)}°<span class="wx-week-mini-lo">/ ${Math.round(d.tempMinC)}°</span></span>
      </div>
    `).join("");
  }
  renderWeatherModal(wx);
}

async function fetchLiveWeather(force = false) {
  try {
    const params = new URLSearchParams();
    if (force) params.set("force", "1");
    const savedCity = localStorage.getItem("homesaver_wx_city");
    if (savedCity) {
      const parts = savedCity.split(",");
      if (parts.length >= 3) {
        params.set("lat", parts[0]);
        params.set("lon", parts[1]);
        params.set("city", parts.slice(2).join(","));
      }
    }
    const qs = params.toString() ? `?${params.toString()}` : "";
    const res = await apiFetch(`/api/weather${qs}`);
    if (!res.ok) return;
    const data = await res.json();
    if (data && data.weather) {
      state.weather = data.weather;
      state.weatherGreeting = data.greeting || null;
      applyHeroWeather(data.weather, data.greeting);
      if (!state.alarm && !state.emergency && !state.liveDemoActive) {
        const msgs = buildDailyHeroMessages();
        if (msgs.length) typeHeroMessage(msgs[0], false, false);
      }
    }
  } catch (_) {
    // Keep existing UI gracefully when offline
  }
}

/* ==================== INIT ==================== */
async function init() {
  registerPwa();
  const uname = getUserName();
  if ($("profileUserName")) $("profileUserName").textContent = uname;
  applyHeroWeather(null, null);
  loadAvatar();
  loadVoices();
  if ("speechSynthesis" in window) window.speechSynthesis.onvoiceschanged = loadVoices;

  // Handle browser push subscription rotation from Service Worker (fixes H-02)
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", async (ev) => {
      if (ev.data && ev.data.type === "PUSH_SUBSCRIPTION_ROTATED" && ev.data.subscription) {
        try {
          await apiFetch("/api/push/subscribe", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(ev.data.subscription),
          });
        } catch (_) {}
      }
    });
  }

  loadHistory();
  loadSessions();
  bindEvents();
  if ($("refreshSecDiagBtn")) $("refreshSecDiagBtn").addEventListener("click", fetchSystemDiagnostics);
  resetToZero();
  updateUI();
  renderLogs();
  updateNotifButtonState();
  requestWakeLock();
  maybeShowMobileInstallBanner();
  initHeroAiTicker();

  // Restore last active tab on refresh (hash -> sessionStorage -> localStorage -> view-home)
  let initialView = "view-home";
  try {
    const hashView = (window.location.hash || "").replace(/^#/, "");
    const sessView = sessionStorage.getItem("homesaver_active_view") || localStorage.getItem("homesaver_last_view") || "";
    if (VALID_VIEWS.includes(hashView)) initialView = hashView;
    else if (VALID_VIEWS.includes(sessView)) initialView = sessView;
  } catch (_) {}
  if (initialView !== "view-home") {
    switchView(initialView, { silent: true });
  }
  requestAnimationFrame(() => updateMobileDockIndicator(initialView));
  window.addEventListener("resize", () => {
    const activeView = document.querySelector(".view.active");
    updateMobileDockIndicator(activeView ? activeView.id : "view-home");
    maybeShowMobileInstallBanner();
  });

  // Authenticate before calling protected APIs & WebSocket (fixes C-02)
  if (window.HomeSaverAuth) {
    await window.HomeSaverAuth.ensureAuth();
  }
  loadNtfyTopic();
  checkAiStatus();
  fetchNetworkLink();
  fetchSystemDiagnostics();
  fetchLiveWeather(false);
  syncHistoryFromServer();
  connectWebSocket();
  if ("Notification" in window && Notification.permission === "granted") {
    subscribeNativeWebPush(false);
  }

  setInterval(simTick, 900);
  setInterval(syncLoopTick, 750);
  setInterval(checkAiStatus, 15000);
  setInterval(fetchSystemDiagnostics, 15000);
  setInterval(() => fetchLiveWeather(false), 600000);
  setInterval(updateSolarArcPosition, 300000);
}

/* ==================== LOCAL DEMO GAS LEAK SIMULATION (ISOLATED FROM REAL ALERTS — H-05) ==================== */
function triggerRealisticGasTest(enable) {
  if (enable) {
    state.liveDemoActive = true;
    state.simEnabled = true;
    state.liveDemoLevel = Math.max(state.gas || 350, state.thresh - 180);
    state.buzzerMuted = false;
    unlockAudio();
    playWebBeep(1200, 0.25);
    logEvent("TEST", "[TEST MODE] Local gas leak simulation started (isolated from real hardware & push alerts)");
    typeHeroMessage("[TEST MODE] Demo gas leak simulation active locally — no real alerts sent.", true, true);
    simTick();
  } else {
    if (!state.liveDemoActive) return;
    state.liveDemoActive = false;
    state.liveDemoLevel = 0;
    state.alarm = false;
    state.emergency = false;
    const ov = $("emergencyAlertOverlay");
    if (ov) ov.classList.remove("open");
    logEvent("TEST", "[TEST MODE] Demo gas leak simulation stopped");
    typeHeroMessage("Demo simulation stopped — monitoring normal.", true, false);
    updateUI();
  }
}

/* ==================== INTERACTIVE ANIMATED AI HERO TICKER ==================== */
const heroTicker = {
  idx: 0,
  typeTimer: null,
  cycleTimer: null,
  hovering: false,
  currentTarget: "",
};

function buildDailyHeroMessages() {
  const live = isLiveSource();
  const st = computeTodayStats();
  if (state.liveDemoActive || state.alarm || state.emergency) {
    return [
      `ALERT ACTIVE: Gas at ${Math.round(state.gas)} ADC (${state.ppm} ppm, ${state.lel.toFixed(1)}% LEL) — Fan ON, Window OPEN 90°, Buzzer sounding!`,
      `Safety Score dropped to ${state.safetyScore}/100 — ventilating room automatically. Tap Emergency or say Reset to clear.`,
    ];
  }
  const wx = state.weather;
  if (wx && wx.available) {
    const nextDay = Array.isArray(wx.weekly) && wx.weekly[1] ? wx.weekly[1] : null;
    const msgs = [
      `${wx.city} · ${wx.conditionEn}`,
      `High ${Math.round(wx.tempMaxC)}° · Low ${Math.round(wx.tempMinC)}°`,
    ];
    if (nextDay) {
      msgs.push(`Tomorrow · ${Math.round(nextDay.tempMaxC)}° ${nextDay.conditionEn}`);
    }
    return msgs;
  }
  return [
    "Live forecast...",
  ];
}

function typeHeroMessage(text, isInteractive = false, isAlert = false) {
  const textEl = $("heroAiText");
  const wrapEl = $("heroAiTicker");
  if (!textEl || !wrapEl) return;
  clearInterval(heroTicker.typeTimer);
  heroTicker.currentTarget = String(text || "");
  wrapEl.classList.toggle("interactive", Boolean(isInteractive));
  wrapEl.classList.toggle("alert", Boolean(isAlert || state.alarm || state.emergency || state.liveDemoActive));
  textEl.textContent = "";
  let i = 0;
  const speed = isInteractive ? 16 : 24;
  heroTicker.typeTimer = setInterval(() => {
    i += 1;
    textEl.textContent = heroTicker.currentTarget.slice(0, i);
    if (i >= heroTicker.currentTarget.length) {
      clearInterval(heroTicker.typeTimer);
    }
  }, speed);
}

function announceHeroCommand(cmd) {
  const map = {
    "FAN:ON": "Command sent: Exhaust Fan turned ON — actively ventilating the room.",
    "FAN:OFF": "Command sent: Exhaust Fan turned OFF.",
    "FAN:AUTO": "Command sent: Exhaust Fan set to smart AUTO mode.",
    "WINDOW:OPEN": "Command sent: Servo Window Shutter opening to 90°.",
    "WINDOW:CLOSE": "Command sent: Servo Window Shutter closing to 0°.",
    "WINDOW:AUTO": "Command sent: Window Shutter set to smart AUTO mode.",
    "BUZZER:ON": "Command sent: Alarm Buzzer activated!",
    "BUZZER:MUTE": "Command sent: Alarm Buzzer muted for 30 seconds.",
    "TEST_BUZZER": "Testing Buzzer on GPIO 25 — triple beep triggered.",
    "TEST_FAN": "Testing Exhaust Fan Relay on GPIO 26 for 2 seconds.",
    "TEST_SERVO": "Testing Servo Window Shutter on GPIO 27 (90° open → 0° close).",
    "HARDWARE_TEST": "Running full hardware check: Buzzer → Exhaust Fan → Servo Window.",
    "RELAY:FLIP": "Flipping Relay polarity (Active-LOW ↔ Active-HIGH) and saving to ESP32 flash.",
    "EMERGENCY:ON": "EMERGENCY PROTOCOL ACTIVE — Fan ON, Window OPEN 90°, Buzzer sounding!",
    "EMERGENCY:OFF": "Emergency Protocol cleared — returning to safe AUTO monitoring.",
    "CALIBRATE": "Calibrating MQ gas sensor clean-air baseline now.",
    "RESET": "System reset complete — all sensors and actuators back to AUTO standby.",
  };
  const msg = map[cmd];
  if (msg) {
    typeHeroMessage(msg, true, cmd === "EMERGENCY:ON" || cmd === "BUZZER:ON");
  }
}

function initHeroAiTicker() {
  const runNext = () => {
    if (heroTicker.hovering) return;
    const list = buildDailyHeroMessages();
    const msg = list[heroTicker.idx % list.length];
    heroTicker.idx = (heroTicker.idx + 1) % list.length;
    typeHeroMessage(msg, false, state.alarm || state.emergency || state.liveDemoActive);
  };
  runNext();
  clearInterval(heroTicker.cycleTimer);
  heroTicker.cycleTimer = setInterval(runNext, 6500);

  const hoverBindings = [
    ["heroFlowStream", () => {
      const st = computeTodayStats();
      return `Gas Sensor (MQ P34): ${Math.round(state.gas)} ADC (${state.ppm} ppm, ${state.lel.toFixed(1)}% LEL) • Peak today: ${st.peak || Math.round(state.peak)} ADC • Threshold: ${state.thresh} ADC.`;
    }],
    ["cardFan", () => `Exhaust Fan (GPIO 26): ${state.fanOn ? "RUNNING" : "OFF"} in ${state.fanMode} mode (${state.relayLow ? "Active-LOW" : "Active-HIGH"}) • Click to cycle.`],
    ["cardWindow", () => `Servo Window (GPIO 27): ${state.windowOpen ? "OPEN at 90°" : "CLOSED at 0°"} in ${state.windowMode} mode • Click to cycle.`],
    ["cardBuzzer", () => `Alarm Buzzer (GPIO 25): ${state.buzzerOn ? "ALARM SOUNDING" : state.buzzerMuted ? "MUTED" : "READY & Armed"} • Click to test or mute.`],
    ["cardClimate", () => state.dhtOk
      ? `Climate (DHT11 P14): ${Number(state.tempC).toFixed(1)}°C, ${Math.round(state.humidity)}% humidity • ${state.heatAlert ? "HIGH HEAT ALERT!" : "Safe indoor climate."}`
      : "Climate (DHT11 P14): Sensor offline — check DATA & 3.3V wiring."],
    ["cardLight", () => `Ambient Light (LDR P35): ${Math.round(state.lightPct)}% (${state.lightState}) • Night Guard adjusts sensitivity automatically in the dark.`],
    ["cardRisk", () => `AI Safety Score: ${state.safetyScore}/100 combining Gas MQ + DHT11 Heat + LDR Night Guard • Click for today's AI chart.`],
    ["cardWeather", () => state.weather && state.weather.available
      ? `${state.weather.city}: ${state.weather.conditionEn}, ${state.weather.tempC}°C · Click for 7-day forecast.`
      : "Click to view daily and 7-day outdoor weather forecast."],
    ["cardEmergency", () => state.emergency
      ? "Emergency Protocol is ACTIVE — click to clear and return to AUTO standby."
      : "Emergency Protocol on standby — click to instantly open window, max fan & sound alarm."],
  ];

  hoverBindings.forEach(([id, getMsg]) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener("mouseenter", () => {
      heroTicker.hovering = true;
      typeHeroMessage(getMsg(), true, state.alarm || state.emergency || state.liveDemoActive);
    });
    el.addEventListener("mouseleave", () => {
      heroTicker.hovering = false;
      const wrapEl = $("heroAiTicker");
      if (wrapEl) wrapEl.classList.remove("interactive");
    });
  });
}

function handleLaunchShortcuts(rawUrl) {
  try {
    const u = rawUrl ? new URL(rawUrl, location.origin) : new URL(location.href);
    const view = u.searchParams.get("view");
    const miniapp = u.searchParams.get("miniapp");
    const ai = u.searchParams.get("ai");
    const scene = u.searchParams.get("scene");
    if (view) switchView(view);
    if (ai === "chat") openAiWindow("chat");
    else if (ai === "voice") openVoicePill();
    if (scene === "vent") {
      sendCommand("FAN:ON");
      setTimeout(() => sendCommand("WINDOW:OPEN"), 140);
    } else if (scene === "mute") {
      sendCommand("BUZZER:MUTE");
    } else if (scene === "sleep") {
      sendCommand("THRESH:1100");
      setTimeout(() => sendCommand("FAN:AUTO"), 140);
      setTimeout(() => sendCommand("WINDOW:AUTO"), 280);
    }
    if (miniapp && window.HomeSaverMiniApps) {
      setTimeout(() => window.HomeSaverMiniApps.open(miniapp), 160);
    }
  } catch (_) {}
}
window.__homesaverOpenShortcut = handleLaunchShortcuts;

function renderGoogleAccountUi(user) {
  const outWrap = $("googleSignedOutWrap");
  const inWrap = $("googleSignedInWrap");
  if (!outWrap || !inWrap) return;
  if (user && user.email) {
    outWrap.style.display = "none";
    inWrap.style.display = "flex";
    if ($("googleUserName")) $("googleUserName").textContent = user.name || "HomeSaver User";
    if ($("googleUserEmail")) $("googleUserEmail").textContent = user.email;
    const av = $("googleUserAvatar");
    if (av) {
      if (user.picture) { av.src = user.picture; av.style.display = "block"; }
      else av.style.display = "none";
    }
    if ($("googleAccountHint")) $("googleAccountHint").textContent = "Signed in with Google";
  } else {
    outWrap.style.display = "flex";
    inWrap.style.display = "none";
    if ($("googleAccountHint")) $("googleAccountHint").textContent = "Sign in with Google to personalize HomeSaver AI";
  }
}

async function initGoogleSignIn() {
  if (!$("googleAccountCard")) return;
  const savedRaw = (() => { try { return localStorage.getItem("homesaver_google_user"); } catch (_) { return null; } })();
  if (savedRaw) {
    try { renderGoogleAccountUi(JSON.parse(savedRaw)); } catch (_) {}
  }
  const signOutBtn = $("googleSignOutBtn");
  if (signOutBtn) {
    signOutBtn.addEventListener("click", () => {
      try { localStorage.removeItem("homesaver_google_user"); } catch (_) {}
      renderGoogleAccountUi(null);
      if (window.google && window.google.accounts && window.google.accounts.id) {
        try { window.google.accounts.id.disableAutoSelect(); } catch (_) {}
      }
    });
  }
  try {
    const res = await fetch("/api/auth/google/config");
    if (!res.ok) return;
    const cfg = await res.json();
    if (!cfg || !cfg.enabled || !cfg.clientId) {
      if ($("googleSetupNote")) $("googleSetupNote").style.display = "block";
      return;
    }
    const mountBtn = () => {
      if (!window.google || !window.google.accounts || !window.google.accounts.id) return;
      window.google.accounts.id.initialize({
        client_id: cfg.clientId,
        callback: async (resp) => {
          if (!resp || !resp.credential) return;
          try {
            const authRes = await fetch("/api/auth/google", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ credential: resp.credential }),
            });
            const data = await authRes.json();
            if (authRes.ok && data && data.ok && data.user) {
              try { localStorage.setItem("homesaver_google_user", JSON.stringify(data.user)); } catch (_) {}
              renderGoogleAccountUi(data.user);
            }
          } catch (_) {}
        },
      });
      const container = $("googleBtnContainer");
      if (container) {
        container.innerHTML = "";
        window.google.accounts.id.renderButton(container, {
          theme: "outline",
          size: "large",
          shape: "pill",
          text: "signin_with",
        });
      }
    };
    if (window.google && window.google.accounts && window.google.accounts.id) {
      mountBtn();
    } else {
      const s = document.createElement("script");
      s.src = "https://accounts.google.com/gsi/client";
      s.async = true;
      s.defer = true;
      s.onload = mountBtn;
      document.head.appendChild(s);
    }
  } catch (_) {}
}

document.addEventListener("DOMContentLoaded", () => {
  init();
  setTimeout(() => { handleLaunchShortcuts(); initGoogleSignIn(); }, 240);
});
