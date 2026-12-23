/* HomeSaver AI — Cohesive Flagship Mini-Apps Suite (8 Interactive Widgets)
 * Zero dependencies, XSS-safe, localStorage-persisted, voice/AI launchable.
 */
(() => {
  const esc = (v) =>
    String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const $ = (id) => document.getElementById(id);
  const isAr = () => {
    try {
      return (localStorage.getItem("homesaver_ai_lang") || "ar-EG").startsWith("ar");
    } catch (_) {
      return true;
    }
  };

  const STORE_NOTES = "homesaver_ma_notes_v1";
  const STORE_CHECK = "homesaver_ma_check_v1";
  const STORE_SERVO = "homesaver_ma_servo_v1";

  const loadJson = (k, fallback) => {
    try {
      const raw = localStorage.getItem(k);
      if (!raw) return fallback;
      const p = JSON.parse(raw);
      return Array.isArray(p) ? p : fallback;
    } catch (_) {
      return fallback;
    }
  };
  const saveJson = (k, val) => {
    try {
      localStorage.setItem(k, JSON.stringify(val));
    } catch (_) {}
  };

  const DEFAULT_CHECKLIST = [
    { id: "c1", text: "Close stove burners & cylinder valve before sleep", done: false },
    { id: "c2", text: "Check MQ gas sensor cable (GPIO 34) is firm", done: false },
    { id: "c3", text: "Verify kitchen window shutter moves freely", done: false },
    { id: "c4", text: "Test phone push notification once this week", done: false },
    { id: "c5", text: "Inspect gas hose for cracks or odor", done: false },
    { id: "c6", text: "Keep exhaust fan grill clean from grease", done: false },
  ];

  let activeApp = null;
  let servoAngle = parseInt(localStorage.getItem(STORE_SERVO) || "90", 10);
  if (Number.isNaN(servoAngle)) servoAngle = 90;

  // Timer state
  const timerState = {
    totalSec: 300,
    remainSec: 300,
    running: false,
    interval: null,
    endAction: "notify",
  };

  // Calculator state
  const calcState = {
    expr: "",
    result: "0",
    history: "",
  };

  // Unit Converter state
  const unitState = {
    cat: "temp",
    value: "25",
    from: "C",
  };

  // Breathing state
  const breatheState = {
    mode: "box", // box (4-4-4-4) | relax (4-7-8)
    running: false,
    interval: null,
    phaseIdx: 0,
    secLeft: 4,
    cycles: 0,
  };

  function getChecklist() {
    const items = loadJson(STORE_CHECK, null);
    if (items && items.length) return items;
    return DEFAULT_CHECKLIST.map((x) => ({ ...x }));
  }

  function getNotes() {
    return loadJson(STORE_NOTES, [
      { id: "n1", text: "Gas cylinder supplier check — replace every 3 months.", pinned: true, ts: "Default" },
    ]);
  }

  function execHw(cmds) {
    if (typeof window.sendCommand === "function") {
      cmds.forEach((c, idx) => setTimeout(() => window.sendCommand(c), idx * 140));
      return true;
    }
    return false;
  }

  function playSoftChime() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      [523.25, 659.25, 783.99].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        const t = ctx.currentTime + i * 0.14;
        gain.gain.setValueAtTime(0.001, t);
        gain.gain.exponentialRampToValueAtTime(0.16, t + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.38);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t);
        osc.stop(t + 0.4);
      });
    } catch (_) {}
  }

  function showToast(msg) {
    let el = $("maToast");
    if (!el) {
      el = document.createElement("div");
      el.id = "maToast";
      el.className = "ma-toast";
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove("show"), 2600);
  }

  function fmtTimer(sec) {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  function updateStripBadges() {
    const tBadge = $("maBadgeTimer");
    if (tBadge) tBadge.textContent = timerState.running ? fmtTimer(timerState.remainSec) : (isAr() ? "عدّاد ذكي" : "Countdown");
    const cBadge = $("maBadgeChecklist");
    if (cBadge) {
      const list = getChecklist();
      const done = list.filter((i) => i.done).length;
      cBadge.textContent = `${done}/${list.length}`;
    }
    const nBadge = $("maBadgeNotes");
    if (nBadge) {
      const notes = getNotes();
      nBadge.textContent = `${notes.length} ${isAr() ? "ملاحظة" : notes.length === 1 ? "note" : "notes"}`;
    }
    const sBadge = $("maBadgeServo");
    if (sBadge) sBadge.textContent = `${servoAngle}°`;
  }

  /* Safe arithmetic parser for Calculator (zero eval!) */
  function safeCalcEval(expr) {
    const clean = String(expr || "")
      .replace(/×/g, "*")
      .replace(/÷/g, "/")
      .replace(/−/g, "-")
      .replace(/[^\d+\-*/().%\s]/g, "");
    if (!clean.trim()) return "0";
    // Convert trailing % numbers like 50% -> (50/100)
    const normalized = clean.replace(/(\d+(?:\.\d+)?)%/g, "($1/100)");
    const tokens = normalized.match(/\d+(?:\.\d+)?|[+\-*/()]/g);
    if (!tokens || !tokens.length) return "0";
    let pos = 0;
    const peek = () => tokens[pos];
    const eat = () => tokens[pos++];

    function parseExpr() {
      let left = parseTerm();
      while (peek() === "+" || peek() === "-") {
        const op = eat();
        const right = parseTerm();
        left = op === "+" ? left + right : left - right;
      }
      return left;
    }
    function parseTerm() {
      let left = parseFactor();
      while (peek() === "*" || peek() === "/") {
        const op = eat();
        const right = parseFactor();
        if (op === "/") {
          if (right === 0) throw new Error("Div0");
          left /= right;
        } else {
          left *= right;
        }
      }
      return left;
    }
    function parseFactor() {
      const t = peek();
      if (t === "+") { eat(); return parseFactor(); }
      if (t === "-") { eat(); return -parseFactor(); }
      if (t === "(") {
        eat();
        const v = parseExpr();
        if (peek() === ")") eat();
        return v;
      }
      if (t && /^\d/.test(t)) {
        eat();
        return parseFloat(t);
      }
      throw new Error("Syntax");
    }
    try {
      const v = parseExpr();
      if (!Number.isFinite(v)) return "Error";
      return Number(v.toFixed(8)).toString();
    } catch (_) {
      return "Error";
    }
  }

  /* ==================== RENDERERS ==================== */
  const META = {
    scenes: { titleEn: "Smart Scenes", titleAr: "الأوضاع الذكية", subEn: "One-tap multi-device lifestyles", subAr: "تشغيل عدة أجهزة بضغطة واحدة", theme: "peach" },
    servo: { titleEn: "Precision Window", titleAr: "الشباك الدقيق", subEn: "Exact 0–180° servo shutter control", subAr: "تحكم دقيق في زاوية السيرفو 0–180°", theme: "lavender" },
    timer: { titleEn: "Smart Timer", titleAr: "المؤقت الذكي", subEn: "Countdown with optional home automation", subAr: "عداد تنازلي مع تنفيذ أمر تلقائي", theme: "teal" },
    calc: { titleEn: "Calculator", titleAr: "الآلة الحاسبة", subEn: "Fast pastel calculator with copy", subAr: "حاسبة سريعة وجميلة مع النسخ", theme: "blue" },
    unit: { titleEn: "Unit Converter", titleAr: "محول الوحدات", subEn: "Temp, Gas ADC/ppm, Length, Weight & Time", subAr: "تحويل الحرارة والغاز والطول والوزن والوقت", theme: "sand" },
    checklist: { titleEn: "Safety Checklist", titleAr: "قائمة الأمان", subEn: "Daily stove, gas & sensor habits", subAr: "فحص الأمان اليومي للبيت والحساسات", theme: "olive" },
    notes: { titleEn: "Quick Notes", titleAr: "الملاحظات السريعة", subEn: "Reminders, phone numbers & gas logs", subAr: "ملاحظاتك وتذكيراتك المحفوظة", theme: "gold" },
    breathe: { titleEn: "Calm Breath", titleAr: "تنفس وهدوء", subEn: "Guided organic orb breathing coach", subAr: "تمرين تنفس هادئ مع كرة HomeSaver", theme: "rose" },
  };

  function renderScenes(body) {
    const ar = isAr();
    const scenes = [
      { id: "vent", ic: "🌬️", name: ar ? "تهوية كاملة" : "Max Vent", desc: ar ? "مروحة ON + شباك 90°" : "Fan ON + Window 90°", cmds: ["FAN:ON", "WINDOW:OPEN"], cls: "peach" },
      { id: "cook", ic: "🍳", name: ar ? "وضع الطبخ" : "Cooking", desc: ar ? "حد 1650 + مروحة AUTO" : "Thresh 1650 + Fan AUTO", cmds: ["THRESH:1650", "FAN:AUTO"], cls: "sand" },
      { id: "sleep", ic: "🌙", name: ar ? "وضع النوم" : "Sleep Guard", desc: ar ? "حساسية عالية 1100 + AUTO" : "High Guard 1100 + AUTO", cmds: ["THRESH:1100", "FAN:AUTO", "WINDOW:AUTO"], cls: "lavender" },
      { id: "away", ic: "🧳", name: ar ? "خارج البيت" : "Away Shield", desc: ar ? "حماية 1250 + AUTO" : "Shield 1250 + AUTO", cmds: ["THRESH:1250", "FAN:AUTO", "WINDOW:AUTO"], cls: "blue" },
      { id: "auto", ic: "✨", name: ar ? "الوضع الذكي" : "All Auto", desc: ar ? "كل الأجهزة أوتوماتيك" : "Fan & Window AUTO", cmds: ["THRESH:1500", "FAN:AUTO", "WINDOW:AUTO"], cls: "olive" },
      { id: "quiet", ic: "🔇", name: ar ? "هدوء تام" : "Quiet Mode", desc: ar ? "كتم البزر 30 ثانية" : "Mute buzzer safely", cmds: ["BUZZER:MUTE"], cls: "teal" },
      { id: "close", ic: "🔒", name: ar ? "إغلاق الكل" : "Close All", desc: ar ? "مروحة OFF + شباك 0°" : "Fan OFF + Window 0°", cmds: ["FAN:OFF", "WINDOW:CLOSE", "BUZZER:OFF"], cls: "gold" },
      { id: "test", ic: "🧪", name: ar ? "فحص شامل" : "Self Test", desc: ar ? "اختبار بزر + مروحة + شباك" : "Buzzer → Fan → Servo", cmds: ["HARDWARE_TEST"], cls: "rose" },
    ];
    body.innerHTML = `<div class="ma-scenes-grid">${scenes.map((s) => `
      <button type="button" class="ma-scene-btn ma-tint-${s.cls}" data-scene="${s.id}">
        <span class="ma-scene-ic">${s.ic}</span>
        <span class="ma-scene-name">${esc(s.name)}</span>
        <span class="ma-scene-desc">${esc(s.desc)}</span>
      </button>
    `).join("")}</div>`;
    body.querySelectorAll(".ma-scene-btn").forEach((btn, idx) => {
      btn.addEventListener("click", () => {
        const sc = scenes[idx];
        execHw(sc.cmds);
        showToast(ar ? `تم تشغيل: ${sc.name} ✓` : `Activated: ${sc.name} ✓`);
      });
    });
  }

  function renderServo(body) {
    const ar = isAr();
    const updateDial = (ang) => {
      servoAngle = Math.max(0, Math.min(180, Math.round(ang)));
      try { localStorage.setItem(STORE_SERVO, String(servoAngle)); } catch (_) {}
      const pct = Math.round((servoAngle / 180) * 100);
      const rad = (Math.PI * (180 - servoAngle)) / 180;
      const nx = 110 + Math.cos(rad) * 76;
      const ny = 112 - Math.sin(rad) * 76;
      const needle = $("maServoNeedle");
      const knob = $("maServoKnob");
      const val = $("maServoReadout");
      const sub = $("maServoPct");
      const slider = $("maServoSlider");
      if (needle) { needle.setAttribute("x2", nx.toFixed(1)); needle.setAttribute("y2", ny.toFixed(1)); }
      if (knob) { knob.setAttribute("cx", nx.toFixed(1)); knob.setAttribute("cy", ny.toFixed(1)); }
      if (val) val.textContent = `${servoAngle}°`;
      if (sub) sub.textContent = ar ? `نسبة الفتح ${pct}%` : `${pct}% open`;
      if (slider && Number(slider.value) !== servoAngle) slider.value = String(servoAngle);
      updateStripBadges();
    };
    body.innerHTML = `
      <div class="ma-servo-wrap">
        <svg class="ma-servo-svg" viewBox="0 0 220 132" aria-hidden="true">
          <path d="M 34 112 A 76 76 0 0 1 186 112" fill="none" stroke="#e4dfee" stroke-width="14" stroke-linecap="round"/>
          <path d="M 34 112 A 76 76 0 0 1 186 112" fill="none" stroke="#9b83b8" stroke-width="3" stroke-dasharray="3 9" stroke-linecap="round"/>
          <line id="maServoNeedle" x1="110" y1="112" x2="110" y2="36" stroke="#473c56" stroke-width="4" stroke-linecap="round"/>
          <circle id="maServoKnob" cx="110" cy="36" r="9" fill="#f08a5d" stroke="#fff" stroke-width="3"/>
          <circle cx="110" cy="112" r="7" fill="#473c56"/>
        </svg>
        <div class="ma-servo-num" id="maServoReadout">${servoAngle}°</div>
        <div class="ma-servo-sub" id="maServoPct">${Math.round((servoAngle / 180) * 100)}% open</div>
        <input class="ma-slider" id="maServoSlider" type="range" min="0" max="180" step="1" value="${servoAngle}" />
        <div class="ma-chip-row">
          ${[0, 30, 45, 90, 135, 180].map((d) => `<button type="button" class="ma-pill-chip" data-deg="${d}">${d}°</button>`).join("")}
        </div>
        <div class="ma-btn-pair">
          <button type="button" class="pill-btn plum" id="maServoSendBtn">${ar ? "تنفيذ على الشباك" : "Apply Angle"}</button>
          <button type="button" class="pill-btn" id="maServoAutoBtn">${ar ? "وضع AUTO" : "Set AUTO"}</button>
        </div>
      </div>
    `;
    updateDial(servoAngle);
    const slider = $("maServoSlider");
    if (slider) slider.addEventListener("input", () => updateDial(Number(slider.value)));
    body.querySelectorAll("[data-deg]").forEach((b) => {
      b.addEventListener("click", () => {
        const d = Number(b.dataset.deg);
        updateDial(d);
        execHw([`SERVO:${d}`]);
        showToast(ar ? `تحريك الشباك إلى ${d}°` : `Window set to ${d}°`);
      });
    });
    if ($("maServoSendBtn")) $("maServoSendBtn").addEventListener("click", () => {
      execHw([`SERVO:${servoAngle}`]);
      showToast(ar ? `تم إرسال SERVO:${servoAngle}°` : `Sent SERVO:${servoAngle}°`);
    });
    if ($("maServoAutoBtn")) $("maServoAutoBtn").addEventListener("click", () => {
      execHw(["WINDOW:AUTO"]);
      showToast(ar ? "الشباك الآن على وضع AUTO" : "Window set to AUTO");
    });
  }

  function renderTimer(body) {
    const ar = isAr();
    const circ = 2 * Math.PI * 56;
    const syncUi = () => {
      const pct = timerState.totalSec > 0 ? timerState.remainSec / timerState.totalSec : 0;
      const ring = $("maTimerRing");
      const val = $("maTimerVal");
      const btn = $("maTimerStartBtn");
      if (ring) ring.style.strokeDashoffset = String(circ * (1 - pct));
      if (val) val.textContent = fmtTimer(timerState.remainSec);
      if (btn) btn.textContent = timerState.running ? (ar ? "إيقاف مؤقت" : "Pause") : (ar ? "ابدأ" : "Start");
      updateStripBadges();
    };
    body.innerHTML = `
      <div class="ma-timer-wrap">
        <div class="ma-ring-box">
          <svg viewBox="0 0 140 140" class="ma-ring-svg">
            <circle cx="70" cy="70" r="56" fill="none" stroke="#e4efec" stroke-width="10"/>
            <circle id="maTimerRing" cx="70" cy="70" r="56" fill="none" stroke="#2c8f7d" stroke-width="10" stroke-linecap="round"
              stroke-dasharray="${circ.toFixed(2)}" stroke-dashoffset="0" transform="rotate(-90 70 70)"/>
          </svg>
          <div class="ma-ring-center" id="maTimerVal">${fmtTimer(timerState.remainSec)}</div>
        </div>
        <div class="ma-chip-row">
          ${[60, 180, 300, 600, 900, 1800].map((s) => `<button type="button" class="ma-pill-chip" data-tsec="${s}">${Math.round(s / 60)}m</button>`).join("")}
        </div>
        <label class="ma-field-row">
          <span>${ar ? "عند الانتهاء:" : "When done:"}</span>
          <select id="maTimerAction">
            <option value="notify" ${timerState.endAction === "notify" ? "selected" : ""}>${ar ? "تنبيه صوتي فقط" : "Chime & Notify"}</option>
            <option value="FAN:OFF" ${timerState.endAction === "FAN:OFF" ? "selected" : ""}>${ar ? "إيقاف المروحة" : "Turn OFF Fan"}</option>
            <option value="WINDOW:CLOSE" ${timerState.endAction === "WINDOW:CLOSE" ? "selected" : ""}>${ar ? "قفل الشباك" : "Close Window"}</option>
            <option value="VENT" ${timerState.endAction === "VENT" ? "selected" : ""}>${ar ? "تهوية كاملة" : "Ventilate Home"}</option>
            <option value="BUZZER:MUTE" ${timerState.endAction === "BUZZER:MUTE" ? "selected" : ""}>${ar ? "كتم البزر" : "Mute Buzzer"}</option>
          </select>
        </label>
        <div class="ma-btn-pair">
          <button type="button" class="pill-btn plum" id="maTimerStartBtn">${timerState.running ? (ar ? "إيقاف مؤقت" : "Pause") : (ar ? "ابدأ" : "Start")}</button>
          <button type="button" class="pill-btn" id="maTimerResetBtn">${ar ? "تصفير" : "Reset"}</button>
        </div>
      </div>
    `;
    syncUi();
    body.querySelectorAll("[data-tsec]").forEach((b) => {
      b.addEventListener("click", () => {
        clearInterval(timerState.interval);
        timerState.running = false;
        timerState.totalSec = Number(b.dataset.tsec);
        timerState.remainSec = timerState.totalSec;
        syncUi();
      });
    });
    if ($("maTimerAction")) $("maTimerAction").addEventListener("change", (e) => {
      timerState.endAction = e.target.value;
    });
    if ($("maTimerStartBtn")) $("maTimerStartBtn").addEventListener("click", () => {
      if (timerState.running) {
        clearInterval(timerState.interval);
        timerState.running = false;
        syncUi();
        return;
      }
      if (timerState.remainSec <= 0) timerState.remainSec = timerState.totalSec;
      timerState.running = true;
      timerState.interval = setInterval(() => {
        timerState.remainSec -= 1;
        if (timerState.remainSec <= 0) {
          clearInterval(timerState.interval);
          timerState.running = false;
          timerState.remainSec = 0;
          playSoftChime();
          const act = timerState.endAction;
          if (act === "VENT") execHw(["FAN:ON", "WINDOW:OPEN"]);
          else if (act !== "notify") execHw([act]);
          showToast(isAr() ? "انتهى المؤقت! ⏰" : "Timer finished! ⏰");
        }
        if (activeApp === "timer") syncUi();
        else updateStripBadges();
      }, 1000);
      syncUi();
    });
    if ($("maTimerResetBtn")) $("maTimerResetBtn").addEventListener("click", () => {
      clearInterval(timerState.interval);
      timerState.running = false;
      timerState.remainSec = timerState.totalSec;
      syncUi();
    });
  }

  function renderCalc(body) {
    const ar = isAr();
    const keys = [
      ["C", "op"], ["⌫", "op"], ["%", "op"], ["÷", "accent"],
      ["7", ""], ["8", ""], ["9", ""], ["×", "accent"],
      ["4", ""], ["5", ""], ["6", ""], ["−", "accent"],
      ["1", ""], ["2", ""], ["3", ""], ["+", "accent"],
      ["(", "op"], ["0", ""], [".", ""], ["=", "eq"],
    ];
    body.innerHTML = `
      <div class="ma-calc-wrap">
        <div class="ma-calc-screen" id="maCalcCopy" title="${ar ? "اضغط للنسخ" : "Tap to copy"}">
          <div class="ma-calc-hist" id="maCalcHist">${esc(calcState.history)}</div>
          <div class="ma-calc-expr" id="maCalcExpr">${esc(calcState.expr || "0")}</div>
        </div>
        <div class="ma-calc-grid">
          ${keys.map(([k, cls]) => `<button type="button" class="ma-calc-key ${cls}" data-ck="${esc(k)}">${esc(k)}</button>`).join("")}
        </div>
      </div>
    `;
    const refresh = () => {
      if ($("maCalcHist")) $("maCalcHist").textContent = calcState.history;
      if ($("maCalcExpr")) $("maCalcExpr").textContent = calcState.expr || "0";
    };
    if ($("maCalcCopy")) $("maCalcCopy").addEventListener("click", () => {
      try { navigator.clipboard.writeText(calcState.expr || "0"); showToast(ar ? "تم النسخ" : "Copied"); } catch (_) {}
    });
    body.querySelectorAll("[data-ck]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const k = btn.dataset.ck;
        if (k === "C") { calcState.expr = ""; calcState.history = ""; }
        else if (k === "⌫") { calcState.expr = calcState.expr.slice(0, -1); }
        else if (k === "=") {
          if (!calcState.expr) return;
          calcState.history = calcState.expr + " =";
          calcState.expr = safeCalcEval(calcState.expr);
        } else {
          if (calcState.expr === "Error") calcState.expr = "";
          calcState.expr += k;
        }
        refresh();
      });
    });
  }

  function renderUnit(body) {
    const ar = isAr();
    const cats = {
      temp: { label: ar ? "حرارة" : "Temp", units: ["C", "F", "K"] },
      gas: { label: ar ? "غاز" : "Gas", units: ["ADC", "PPM", "%TH"] },
      len: { label: ar ? "طول" : "Length", units: ["km", "m", "cm"] },
      wt: { label: ar ? "وزن" : "Weight", units: ["kg", "g", "lb"] },
      time: { label: ar ? "وقت" : "Time", units: ["hr", "min", "sec"] },
    };
    const convertAll = () => {
      const v = parseFloat(unitState.value);
      const outEl = $("maUnitResults");
      if (!outEl) return;
      if (Number.isNaN(v)) { outEl.innerHTML = ""; return; }
      const f = unitState.from;
      let res = [];
      if (unitState.cat === "temp") {
        const c = f === "C" ? v : (f === "F" ? (v - 32) * 5 / 9 : v - 273.15);
        res = [["°C", c.toFixed(2)], ["°F", (c * 9 / 5 + 32).toFixed(2)], ["K", (c + 273.15).toFixed(2)]];
      } else if (unitState.cat === "gas") {
        const th = (window.state && window.state.thresh) ? Number(window.state.thresh) : 1500;
        const adc = f === "ADC" ? v : (f === "%TH" ? (v / 100) * th : Math.max(0, v * 0.6 + 320));
        const pct = (adc / Math.max(1, th)) * 100;
        const ppm = Math.max(0, (adc - 320) * 1.66);
        res = [["ADC", Math.round(adc)], [ar ? "% من الحد" : "% Thresh", `${pct.toFixed(1)}%`], ["~ppm est.", Math.round(ppm)]];
      } else if (unitState.cat === "len") {
        const m = f === "km" ? v * 1000 : (f === "m" ? v : v / 100);
        res = [["km", (m / 1000).toFixed(4)], ["m", m.toFixed(2)], ["cm", (m * 100).toFixed(1)]];
      } else if (unitState.cat === "wt") {
        const kg = f === "kg" ? v : (f === "g" ? v / 1000 : v / 2.20462);
        res = [["kg", kg.toFixed(3)], ["g", (kg * 1000).toFixed(1)], ["lb", (kg * 2.20462).toFixed(3)]];
      } else if (unitState.cat === "time") {
        const s = f === "hr" ? v * 3600 : (f === "min" ? v * 60 : v);
        res = [["hr", (s / 3600).toFixed(3)], ["min", (s / 60).toFixed(2)], ["sec", Math.round(s)]];
      }
      outEl.innerHTML = res.map(([u, val]) => `<div class="ma-unit-row"><span>${esc(u)}</span><strong>${esc(val)}</strong></div>`).join("");
    };
    const cDef = cats[unitState.cat];
    if (!cDef.units.includes(unitState.from)) unitState.from = cDef.units[0];
    body.innerHTML = `
      <div class="ma-unit-wrap">
        <div class="ma-chip-row">
          ${Object.entries(cats).map(([k, v]) => `<button type="button" class="ma-pill-chip ${unitState.cat === k ? "active" : ""}" data-ucat="${k}">${esc(v.label)}</button>`).join("")}
        </div>
        <div class="ma-unit-input-row">
          <input type="number" id="maUnitVal" step="any" value="${esc(unitState.value)}" placeholder="0" />
          <select id="maUnitFrom">
            ${cDef.units.map((u) => `<option value="${esc(u)}" ${unitState.from === u ? "selected" : ""}>${esc(u)}</option>`).join("")}
          </select>
        </div>
        <div class="ma-unit-results" id="maUnitResults"></div>
      </div>
    `;
    convertAll();
    body.querySelectorAll("[data-ucat]").forEach((b) => {
      b.addEventListener("click", () => {
        unitState.cat = b.dataset.ucat;
        unitState.from = cats[unitState.cat].units[0];
        renderUnit(body);
      });
    });
    if ($("maUnitVal")) $("maUnitVal").addEventListener("input", (e) => { unitState.value = e.target.value; convertAll(); });
    if ($("maUnitFrom")) $("maUnitFrom").addEventListener("change", (e) => { unitState.from = e.target.value; convertAll(); });
  }

  function renderChecklist(body) {
    const ar = isAr();
    const list = getChecklist();
    const done = list.filter((i) => i.done).length;
    const pct = list.length ? Math.round((done / list.length) * 100) : 0;
    body.innerHTML = `
      <div class="ma-list-wrap">
        <div class="ma-progress-head">
          <span>${ar ? `تم إنجاز ${done} من ${list.length}` : `${done} of ${list.length} completed`}</span>
          <strong>${pct}%</strong>
        </div>
        <div class="ma-progress-track"><div class="ma-progress-fill" style="width:${pct}%"></div></div>
        <form class="ma-add-row" id="maCheckForm">
          <input type="text" id="maCheckInput" placeholder="${ar ? "أضف مهمة أمان جديدة..." : "Add a safety task..."}" autocomplete="off"/>
          <button type="submit" class="pill-btn plum">+</button>
        </form>
        <div class="ma-items">
          ${list.map((it) => `
            <div class="ma-item ${it.done ? "done" : ""}">
              <label class="ma-item-main">
                <input type="checkbox" data-cid="${esc(it.id)}" ${it.done ? "checked" : ""}/>
                <span>${esc(it.text)}</span>
              </label>
              <button type="button" class="ma-item-del" data-cdel="${esc(it.id)}" aria-label="Delete">&times;</button>
            </div>
          `).join("")}
        </div>
      </div>
    `;
    updateStripBadges();
    body.querySelectorAll("[data-cid]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const items = getChecklist().map((i) => (i.id === cb.dataset.cid ? { ...i, done: cb.checked } : i));
        saveJson(STORE_CHECK, items);
        renderChecklist(body);
      });
    });
    body.querySelectorAll("[data-cdel]").forEach((b) => {
      b.addEventListener("click", () => {
        const items = getChecklist().filter((i) => i.id !== b.dataset.cdel);
        saveJson(STORE_CHECK, items);
        renderChecklist(body);
      });
    });
    if ($("maCheckForm")) $("maCheckForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const inp = $("maCheckInput");
      const txt = inp ? inp.value.trim() : "";
      if (!txt) return;
      const items = [{ id: "c" + Date.now(), text: txt, done: false }, ...getChecklist()];
      saveJson(STORE_CHECK, items);
      renderChecklist(body);
    });
  }

  function renderNotes(body) {
    const ar = isAr();
    const notes = getNotes();
    body.innerHTML = `
      <div class="ma-list-wrap">
        <form class="ma-add-row" id="maNoteForm">
          <input type="text" id="maNoteInput" placeholder="${ar ? "اكتب ملاحظة سريعة..." : "Write a quick note..."}" autocomplete="off"/>
          <button type="submit" class="pill-btn plum">+</button>
        </form>
        <div class="ma-items">
          ${notes.length ? notes.map((n) => `
            <div class="ma-note-card">
              <div class="ma-note-text">${esc(n.text)}</div>
              <div class="ma-note-foot">
                <span>${esc(n.ts || "")}</span>
                <button type="button" class="ma-item-del" data-ndel="${esc(n.id)}" aria-label="Delete">&times;</button>
              </div>
            </div>
          `).join("") : `<div class="ma-empty">${ar ? "لا توجد ملاحظات بعد." : "No notes yet."}</div>`}
        </div>
      </div>
    `;
    updateStripBadges();
    body.querySelectorAll("[data-ndel]").forEach((b) => {
      b.addEventListener("click", () => {
        const items = getNotes().filter((n) => n.id !== b.dataset.ndel);
        saveJson(STORE_NOTES, items);
        renderNotes(body);
      });
    });
    if ($("maNoteForm")) $("maNoteForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const inp = $("maNoteInput");
      const txt = inp ? inp.value.trim() : "";
      if (!txt) return;
      const ts = new Date().toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
      saveJson(STORE_NOTES, [{ id: "n" + Date.now(), text: txt, ts }, ...getNotes()]);
      renderNotes(body);
    });
  }

  function renderBreathe(body) {
    const ar = isAr();
    const pattern = breatheState.mode === "box"
      ? [{ k: "inhale", s: 4, en: "Inhale", ar: "شهيق هادئ", cls: "in" }, { k: "hold1", s: 4, en: "Hold", ar: "اثبت", cls: "in" }, { k: "exhale", s: 4, en: "Exhale", ar: "زفير ببطء", cls: "out" }, { k: "hold2", s: 4, en: "Rest", ar: "استرخاء", cls: "out" }]
      : [{ k: "inhale", s: 4, en: "Inhale", ar: "شهيق هادئ", cls: "in" }, { k: "hold1", s: 7, en: "Hold", ar: "اثبت", cls: "in" }, { k: "exhale", s: 8, en: "Exhale", ar: "زفير طويل", cls: "out" }];
    const sync = () => {
      const p = pattern[breatheState.phaseIdx % pattern.length];
      const orb = $("maBreatheOrb");
      const lbl = $("maBreathePhase");
      const sec = $("maBreatheSec");
      const btn = $("maBreatheBtn");
      const cyc = $("maBreatheCycles");
      if (orb) orb.className = "ma-breathe-orb " + (breatheState.running ? p.cls : "");
      if (lbl) lbl.textContent = breatheState.running ? (ar ? p.ar : p.en) : (ar ? "جاهز للبدء" : "Ready");
      if (sec) sec.textContent = breatheState.running ? String(breatheState.secLeft) : "•";
      if (btn) btn.textContent = breatheState.running ? (ar ? "إيقاف" : "Stop") : (ar ? "ابدأ التمرين" : "Start");
      if (cyc) cyc.textContent = ar ? `الدورات: ${breatheState.cycles}` : `Cycles: ${breatheState.cycles}`;
    };
    body.innerHTML = `
      <div class="ma-breathe-wrap">
        <div class="ma-chip-row">
          <button type="button" class="ma-pill-chip ${breatheState.mode === "box" ? "active" : ""}" data-bmode="box">Box 4-4-4-4</button>
          <button type="button" class="ma-pill-chip ${breatheState.mode === "relax" ? "active" : ""}" data-bmode="relax">Relax 4-7-8</button>
        </div>
        <div class="ma-breathe-stage">
          <div class="ma-breathe-orb" id="maBreatheOrb"><span id="maBreatheSec">•</span></div>
        </div>
        <div class="ma-breathe-lbl" id="maBreathePhase">${ar ? "جاهز للبدء" : "Ready"}</div>
        <div class="ma-servo-sub" id="maBreatheCycles">${ar ? `الدورات: ${breatheState.cycles}` : `Cycles: ${breatheState.cycles}`}</div>
        <button type="button" class="pill-btn plum" id="maBreatheBtn">${ar ? "ابدأ التمرين" : "Start"}</button>
      </div>
    `;
    sync();
    body.querySelectorAll("[data-bmode]").forEach((b) => {
      b.addEventListener("click", () => {
        clearInterval(breatheState.interval);
        breatheState.running = false;
        breatheState.mode = b.dataset.bmode;
        breatheState.phaseIdx = 0;
        breatheState.secLeft = 4;
        renderBreathe(body);
      });
    });
    if ($("maBreatheBtn")) $("maBreatheBtn").addEventListener("click", () => {
      if (breatheState.running) {
        clearInterval(breatheState.interval);
        breatheState.running = false;
        sync();
        return;
      }
      breatheState.running = true;
      breatheState.phaseIdx = 0;
      breatheState.secLeft = pattern[0].s;
      sync();
      breatheState.interval = setInterval(() => {
        breatheState.secLeft -= 1;
        if (breatheState.secLeft <= 0) {
          breatheState.phaseIdx = (breatheState.phaseIdx + 1) % pattern.length;
          if (breatheState.phaseIdx === 0) breatheState.cycles += 1;
          breatheState.secLeft = pattern[breatheState.phaseIdx].s;
        }
        if (activeApp === "breathe") sync();
      }, 1000);
    });
  }

  function open(appId) {
    const meta = META[appId];
    const modal = $("miniAppModal");
    const body = $("miniAppBody");
    const card = $("miniAppCard");
    if (!meta || !modal || !body || !card) return;
    activeApp = appId;
    const ar = isAr();
    card.dataset.theme = meta.theme;
    card.dir = ar ? "rtl" : "ltr";
    if ($("miniAppTitle")) $("miniAppTitle").textContent = ar ? meta.titleAr : meta.titleEn;
    if ($("miniAppSub")) $("miniAppSub").textContent = ar ? meta.subAr : meta.subEn;

    if (appId === "scenes") renderScenes(body);
    else if (appId === "servo") renderServo(body);
    else if (appId === "timer") renderTimer(body);
    else if (appId === "calc") renderCalc(body);
    else if (appId === "unit") renderUnit(body);
    else if (appId === "checklist") renderChecklist(body);
    else if (appId === "notes") renderNotes(body);
    else if (appId === "breathe") renderBreathe(body);

    modal.classList.add("open");
  }

  function close() {
    const modal = $("miniAppModal");
    if (modal) modal.classList.remove("open");
    activeApp = null;
    if (breatheState.running) {
      clearInterval(breatheState.interval);
      breatheState.running = false;
    }
    updateStripBadges();
  }

  function handleAction(act) {
    const map = {
      "UI:APP_SCENES": "scenes",
      "UI:APP_SERVO": "servo",
      "UI:APP_TIMER": "timer",
      "UI:APP_CALC": "calc",
      "UI:APP_UNIT": "unit",
      "UI:APP_CHECKLIST": "checklist",
      "UI:APP_NOTES": "notes",
      "UI:APP_BREATHE": "breathe",
    };
    const id = map[act];
    if (id) {
      open(id);
      return true;
    }
    return false;
  }

  function init() {
    document.querySelectorAll("[data-miniapp]").forEach((el) => {
      el.addEventListener("click", () => open(el.dataset.miniapp));
    });
    document.querySelectorAll("[data-quick-scene]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const raw = btn.dataset.quickScene || "";
        const cmds = raw.split(",").map((s) => s.trim()).filter(Boolean);
        if (!cmds.length) return;
        execHw(cmds);
        btn.classList.add("active");
        setTimeout(() => btn.classList.remove("active"), 700);
        showToast(btn.dataset.toast || "Scene activated ✓");
      });
    });
    if ($("closeMiniAppBtn")) $("closeMiniAppBtn").addEventListener("click", close);
    const modal = $("miniAppModal");
    if (modal) {
      modal.addEventListener("click", (e) => {
        if (e.target === modal) close();
      });
    }
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && activeApp) close();
    });
    updateStripBadges();
  }

  window.HomeSaverMiniApps = { open, close, handleAction, updateStripBadges };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
