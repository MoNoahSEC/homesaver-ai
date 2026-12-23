/* HomeSaver AI — 10 Cohesive Pastel Mini-Apps Suite (Zero Emojis · Crisp Custom SVG Icons)
 * Zero external dependencies, XSS-safe, localStorage-persisted, voice/AI & shortcut launchable.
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

  // Crisp unified inline SVG icons (matching HomeSaver stroke-width 1.9 round style)
  const svg = (inner, size = 18) =>
    `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;

  const ICONS = {
    wind: svg('<path d="M9.6 4.6A2 2 0 1 1 11 8H2"/><path d="M12.6 19.4A2 2 0 1 0 14 16H2"/><path d="M17.7 7.7A2.5 2.5 0 1 1 19.5 12H2"/>'),
    flame: svg('<path d="M12 2c1 4 5 6 5 11a5 5 0 1 1-10 0c0-2.4 1.2-4.2 2.4-5.5C9.5 9.2 10.5 10 11 10c1-2.2 1-5 1-8z"/>'),
    moon: svg('<path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"/>'),
    shield: svg('<path d="M12 3l8 3v6c0 5-3.5 8.2-8 9-4.5-.8-8-4-8-9V6l8-3z"/><path d="M9 12l2 2 4-4"/>'),
    sparkles: svg('<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z"/>'),
    mute: svg('<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/>'),
    lock: svg('<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 1 1 8 0v4"/>'),
    checkCircle: svg('<circle cx="12" cy="12" r="9"/><path d="M8.5 12.5l2.3 2.3 4.7-5"/>'),
    sliders: svg('<line x1="4" y1="7" x2="20" y2="7"/><circle cx="9" cy="7" r="2.2"/><line x1="4" y1="17" x2="20" y2="17"/><circle cx="15" cy="17" r="2.2"/>'),
    fan: svg('<circle cx="12" cy="12" r="2.2"/><path d="M12 9.8C10.5 6 13.5 3.5 15.8 5.2 17.4 6.4 15.2 9.2 12 9.8z"/><path d="M14.2 12c3.8-1.5 6.3 1.5 4.6 3.8-1.2 1.6-4-.6-4.6-3.8z"/><path d="M12 14.2c1.5 3.8-1.5 6.3-3.8 4.6-1.6-1.2.6-4 3.8-4.6z"/><path d="M9.8 12C6 13.5 3.5 10.5 5.2 8.2 6.4 6.6 9.2 8.8 9.8 12z"/>'),
    window: svg('<rect x="4" y="3" width="16" height="18" rx="3"/><line x1="12" y1="3" x2="12" y2="21"/><line x1="4" y1="12" x2="20" y2="12"/>'),
    bell: svg('<path d="M18 8a6 6 0 1 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/>'),
    phone: svg('<path d="M22 16.9v3a2 2 0 0 1-2.2 2A19.8 19.8 0 0 1 3.1 5.2 2 2 0 0 1 5.1 3h3a2 2 0 0 1 2 1.7c.1 1 .4 2 .7 2.9a2 2 0 0 1-.4 2.1L9 11.1a16 16 0 0 0 3.9 3.9l1.4-1.4a2 2 0 0 1 2.1-.4c.9.3 1.9.6 2.9.7A2 2 0 0 1 22 16.9z"/>'),
    bulb: svg('<path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.3 1 2.1V17h6v-.2c0-.8.4-1.6 1-2.1A7 7 0 0 0 12 2z"/>'),
    book: svg('<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H12v18H6.5A2.5 2.5 0 0 0 4 21z"/><path d="M20 5.5A2.5 2.5 0 0 0 17.5 3H12v18h5.5a2.5 2.5 0 0 1 2.5 0z"/>'),
    refresh: svg('<path d="M21 12a9 9 0 1 1-2.6-6.4L21 8"/><polyline points="21 3 21 8 16 8"/>'),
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

  // Real educational safety lessons & daily tips
  const LESSONS = [
    {
      id: "l1",
      tagEn: "EMERGENCY", tagAr: "طوارئ",
      titleEn: "What to do immediately if you smell gas",
      titleAr: "تعمل إيه فوراً لو شمّيت ريحة غاز؟",
      bodyEn: "1) Close the main gas valve or cylinder. 2) Open windows and doors for cross-ventilation. 3) NEVER flip light switches, unplug devices, or ignite matches. 4) Step outside and call the gas emergency line.",
      bodyAr: "١) اقفل محبس الغاز الرئيسي فوراً. ٢) افتح الشبابيك والأبواب للتهوية. ٣) ممنوع تشغّل أو تطفي أي مفتاح كهرباء أو تولّع نار. ٤) اخرج برا واتصل بطوارئ الغاز.",
    },
    {
      id: "l2",
      tagEn: "SCIENCE", tagAr: "معلومة مهمة",
      titleEn: "Natural Gas vs. LPG Cylinder placement",
      titleAr: "الفرق بين الغاز الطبيعي وأنبوبة البوتاجاز",
      bodyEn: "Natural gas (methane) is lighter than air and rises toward the ceiling — mount sensors high. LPG (butane/propane) is heavier than air and pools near the floor — mount sensors 30 cm above the floor.",
      bodyAr: "الغاز الطبيعي أخف من الهواء وبيطلع لفوق (ركّب الحساس عالي). أنبوبة البوتاجاز أثقل من الهواء وبتتجمع تحت (ركّب الحساس على ارتفاع 30 سم من الأرض).",
    },
    {
      id: "l3",
      tagEn: "HARDWARE", tagAr: "الهاردوير",
      titleEn: "Why MQ gas sensors need warm-up & calibration",
      titleAr: "ليه حساس الغاز محتاج تسخين ومعايرة؟",
      bodyEn: "MQ sensors contain an internal heater element. Allow 1–2 minutes after power-on in clean air before trusting readings, and run Calibrate whenever you move the sensor to a new room.",
      bodyAr: "حساسات MQ فيها سخان داخلي. استنى دقيقة إلى دقيقتين بعد التشغيل في هوا نضيف قبل الاعتماد على القراءة، واعمل معايرة لو نقلت الحساس لمكان جديد.",
    },
    {
      id: "l4",
      tagEn: "COMFORT", tagAr: "المناخ",
      titleEn: "Ideal indoor temperature & humidity range",
      titleAr: "أفضل درجة حرارة ورطوبة جوه البيت",
      bodyEn: "Most homes feel best at 20–25°C with 40–60% relative humidity. Above 65% encourages mold and stuffiness; below 35% dries skin and airways. Pair DHT11 readings with ventilation for fresh air.",
      bodyAr: "أريح جو للبيت هو 20–25°C مع رطوبة 40–60%. لو الرطوبة عدّت 65% المكان بيكتم ويشجع العفن، ولو قلت عن 35% بتسبب جفاف.",
    },
    {
      id: "l5",
      tagEn: "SAFETY", tagAr: "الأمان الذكي",
      titleEn: "How HomeSaver Alarm Interlocks protect you",
      titleAr: "إزاي نظام الحماية (Interlocks) بيحميك وقت الإنذار؟",
      bodyEn: "During an active gas alarm, HomeSaver blocks automatic requests that close the window, turn off the exhaust fan, raise the threshold, or silence safety permanently — only a temporary 30s mute or manual confirmation is allowed.",
      bodyAr: "أثناء وجود إنذار غاز نشط، النظام بيمنع تلقائياً أي أمر يقفل الشباك أو يطفي المروحة أو يرفع حد الإنذار — مسموح فقط كتم مؤقت 30 ثانية أو تأكيد يدوي.",
    },
    {
      id: "l6",
      tagEn: "HOTLINES", tagAr: "أرقام الطوارئ",
      titleEn: "Egypt Emergency Hotlines",
      titleAr: "أرقام الطوارئ في مصر",
      bodyEn: "Gas Emergency: 129 | Civil Defense & Fire: 180 | Ambulance: 123 | Police: 122 | Electricity Emergency: 121. Save these in your phone favorites.",
      bodyAr: "طوارئ الغاز: 129 | المطافئ والدفاع المدني: 180 | الإسعاف: 123 | الشرطة: 122 | طوارئ الكهرباء: 121. احفظهم في المفضلة على تليفونك.",
    },
  ];

  const QUIZ_ITEMS = [
    {
      qEn: "If you smell gas at night, what should you NEVER do?",
      qAr: "لو شمّيت ريحة غاز بالليل، إيه أكتر حاجة ممنوع تعملها؟",
      optsEn: ["Open a window", "Flip the light switch", "Close the gas valve"],
      optsAr: ["تفتح الشباك", "تشغّل زرار النور", "تقفل محبس الغاز"],
      correct: 1,
      expEn: "Light switches create tiny electrical sparks that can ignite trapped gas.",
      expAr: "مفتاح النور بيعمل شرارة كهربائية صغيرة ممكن تولّع الغاز المتجمع.",
    },
    {
      qEn: "Where should an LPG cylinder sensor be mounted?",
      qAr: "فين أفضل مكان لتركيب حساس أنبوبة البوتاجاز؟",
      optsEn: ["Near the ceiling", "30 cm above the floor", "Inside a sealed cabinet"],
      optsAr: ["قريب من السقف", "على ارتفاع 30 سم من الأرض", "جوه دولاب مقفول"],
      correct: 1,
      expEn: "LPG is heavier than air and sinks close to the floor.",
      expAr: "غاز البوتاجاز أثقل من الهواء وبينزل يتجمع قريب من الأرض.",
    },
  ];

  let activeApp = null;
  let dailyTipIdx = new Date().getDate() % LESSONS.length;
  let quizIdx = 0;
  let quizAnswer = null;
  let servoAngle = parseInt(localStorage.getItem(STORE_SERVO) || "90", 10);
  if (Number.isNaN(servoAngle)) servoAngle = 90;

  const timerState = { totalSec: 300, remainSec: 300, running: false, interval: null, endAction: "notify" };
  const calcState = { expr: "", result: "0", history: "" };
  const unitState = { cat: "temp", value: "25", from: "C" };
  const breatheState = { mode: "box", running: false, interval: null, phaseIdx: 0, secLeft: 4, cycles: 0 };

  function getChecklist() {
    const items = loadJson(STORE_CHECK, null);
    return (items && items.length) ? items : DEFAULT_CHECKLIST.map((x) => ({ ...x }));
  }
  function getNotes() {
    return loadJson(STORE_NOTES, [
      { id: "n1", text: "Gas cylinder supplier check — replace hose every 12 months.", ts: "Pinned" },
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
    return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }

  function renderDailyTipBanner() {
    const titleEl = $("dailyTipTitle");
    const bodyEl = $("dailyTipBody");
    const tagEl = $("dailyTipTag");
    if (!titleEl || !bodyEl) return;
    const tip = LESSONS[dailyTipIdx % LESSONS.length];
    const ar = isAr();
    if (tagEl) tagEl.textContent = ar ? tip.tagAr : tip.tagEn;
    titleEl.textContent = ar ? tip.titleAr : tip.titleEn;
    bodyEl.textContent = ar ? tip.bodyAr : tip.bodyEn;
    const card = $("dailyTipCard");
    if (card) card.dir = ar ? "rtl" : "ltr";
  }

  function updateStripBadges() {
    const tBadge = $("maBadgeTimer");
    if (tBadge) tBadge.textContent = timerState.running ? fmtTimer(timerState.remainSec) : "Countdown";
    const cBadge = $("maBadgeChecklist");
    if (cBadge) {
      const list = getChecklist();
      cBadge.textContent = `${list.filter((i) => i.done).length}/${list.length}`;
    }
    const nBadge = $("maBadgeNotes");
    if (nBadge) {
      const n = getNotes().length;
      nBadge.textContent = `${n} ${n === 1 ? "note" : "notes"}`;
    }
    const sBadge = $("maBadgeServo");
    if (sBadge) sBadge.textContent = `${servoAngle}°`;
    renderDailyTipBanner();
  }

  function safeCalcEval(expr) {
    const clean = String(expr || "").replace(/×/g, "*").replace(/÷/g, "/").replace(/−/g, "-").replace(/[^\d+\-*/().%\s]/g, "");
    if (!clean.trim()) return "0";
    const tokens = clean.replace(/(\d+(?:\.\d+)?)%/g, "($1/100)").match(/\d+(?:\.\d+)?|[+\-*/()]/g);
    if (!tokens || !tokens.length) return "0";
    let pos = 0;
    const peek = () => tokens[pos];
    const eat = () => tokens[pos++];
    function parseExpr() {
      let l = parseTerm();
      while (peek() === "+" || peek() === "-") { const op = eat(); const r = parseTerm(); l = op === "+" ? l + r : l - r; }
      return l;
    }
    function parseTerm() {
      let l = parseFactor();
      while (peek() === "*" || peek() === "/") {
        const op = eat(); const r = parseFactor();
        if (op === "/") { if (r === 0) throw new Error("Div0"); l /= r; } else l *= r;
      }
      return l;
    }
    function parseFactor() {
      const t = peek();
      if (t === "+") { eat(); return parseFactor(); }
      if (t === "-") { eat(); return -parseFactor(); }
      if (t === "(") { eat(); const v = parseExpr(); if (peek() === ")") eat(); return v; }
      if (t && /^\d/.test(t)) { eat(); return parseFloat(t); }
      throw new Error("Syntax");
    }
    try {
      const v = parseExpr();
      return Number.isFinite(v) ? Number(v.toFixed(8)).toString() : "Error";
    } catch (_) {
      return "Error";
    }
  }

  const META = {
    scenes: { titleEn: "Smart Scenes", titleAr: "الأوضاع الذكية", subEn: "One-tap multi-device lifestyles", subAr: "تشغيل عدة أجهزة بضغطة واحدة", theme: "peach" },
    controls: { titleEn: "Quick Controls", titleAr: "التحكم الكامل", subEn: "Full ESP32 console & sensitivity slider", subAr: "كل تحكمات الأجهزة وحساسية الغاز", theme: "teal" },
    servo: { titleEn: "Window Dial", titleAr: "الشباك الدقيق", subEn: "Exact 0–180° servo shutter control", subAr: "تحكم دقيق في زاوية السيرفو 0–180°", theme: "lavender" },
    timer: { titleEn: "Smart Timer", titleAr: "المؤقت الذكي", subEn: "Countdown with optional home automation", subAr: "عداد تنازلي مع تنفيذ أمر تلقائي", theme: "teal" },
    calc: { titleEn: "Calculator", titleAr: "الآلة الحاسبة", subEn: "Fast pastel calculator with copy", subAr: "حاسبة سريعة وجميلة مع النسخ", theme: "blue" },
    unit: { titleEn: "Unit Converter", titleAr: "محول الوحدات", subEn: "Temp, Gas ADC/ppm, Length, Weight & Time", subAr: "تحويل الحرارة والغاز والطول والوزن والوقت", theme: "sand" },
    checklist: { titleEn: "Safety List", titleAr: "قائمة الأمان", subEn: "Daily stove, gas & sensor habits", subAr: "فحص الأمان اليومي للبيت والحساسات", theme: "olive" },
    notes: { titleEn: "Quick Notes", titleAr: "الملاحظات السريعة", subEn: "Reminders, phone numbers & gas logs", subAr: "ملاحظاتك وتذكيراتك المحفوظة", theme: "gold" },
    breathe: { titleEn: "Calm Breath", titleAr: "تنفس وهدوء", subEn: "Guided organic orb breathing coach", subAr: "تمرين تنفس هادئ مع كرة HomeSaver", theme: "rose" },
    learn: { titleEn: "Safety Coach", titleAr: "التعلّم والنصايح", subEn: "Real safety lessons, quiz & Egypt hotlines", subAr: "دروس حقيقية، اختبار سريع وأرقام الطوارئ", theme: "olive" },
  };

  function renderScenes(body) {
    const ar = isAr();
    const scenes = [
      { ic: ICONS.wind, name: ar ? "تهوية كاملة" : "Max Vent", desc: ar ? "مروحة ON + شباك 90°" : "Fan ON + Window 90°", cmds: ["FAN:ON", "WINDOW:OPEN"], cls: "peach" },
      { ic: ICONS.flame, name: ar ? "وضع الطبخ" : "Cooking", desc: ar ? "حد 1650 + مروحة AUTO" : "Thresh 1650 + Fan AUTO", cmds: ["THRESH:1650", "FAN:AUTO"], cls: "sand" },
      { ic: ICONS.moon, name: ar ? "وضع النوم" : "Sleep Guard", desc: ar ? "حساسية عالية 1100 + AUTO" : "High Guard 1100 + AUTO", cmds: ["THRESH:1100", "FAN:AUTO", "WINDOW:AUTO"], cls: "lavender" },
      { ic: ICONS.shield, name: ar ? "خارج البيت" : "Away Shield", desc: ar ? "حماية 1250 + AUTO" : "Shield 1250 + AUTO", cmds: ["THRESH:1250", "FAN:AUTO", "WINDOW:AUTO"], cls: "blue" },
      { ic: ICONS.sparkles, name: ar ? "الوضع الذكي" : "All Auto", desc: ar ? "كل الأجهزة أوتوماتيك" : "Fan & Window AUTO", cmds: ["THRESH:1500", "FAN:AUTO", "WINDOW:AUTO"], cls: "olive" },
      { ic: ICONS.mute, name: ar ? "هدوء تام" : "Quiet Mode", desc: ar ? "كتم البزر 30 ثانية" : "Mute buzzer safely", cmds: ["BUZZER:MUTE"], cls: "teal" },
      { ic: ICONS.lock, name: ar ? "إغلاق الكل" : "Close All", desc: ar ? "مروحة OFF + شباك 0°" : "Fan OFF + Window 0°", cmds: ["FAN:OFF", "WINDOW:CLOSE", "BUZZER:OFF"], cls: "gold" },
      { ic: ICONS.checkCircle, name: ar ? "فحص شامل" : "Self Test", desc: ar ? "اختبار بزر + مروحة + شباك" : "Buzzer → Fan → Servo", cmds: ["HARDWARE_TEST"], cls: "rose" },
    ];
    body.innerHTML = `<div class="ma-scenes-grid">${scenes.map((s, i) => `
      <button type="button" class="ma-scene-btn ma-tint-${s.cls}" data-sidx="${i}">
        <span class="ma-scene-ic">${s.ic}</span>
        <span class="ma-scene-name">${esc(s.name)}</span>
        <span class="ma-scene-desc">${esc(s.desc)}</span>
      </button>
    `).join("")}</div>`;
    body.querySelectorAll("[data-sidx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sc = scenes[Number(btn.dataset.sidx)];
        execHw(sc.cmds);
        showToast(ar ? `تم تشغيل: ${sc.name}` : `Activated: ${sc.name}`);
      });
    });
  }

  function renderControls(body) {
    const ar = isAr();
    const curTh = (window.state && window.state.thresh) ? Number(window.state.thresh) : 1500;
    body.innerHTML = `
      <div class="ma-ctrl-stack">
        <div class="ma-ctrl-group">
          <div class="ma-ctrl-label"><span class="hs-inline-ic">${ICONS.fan}</span><span>${ar ? "المروحة (GPIO 26)" : "Exhaust Fan (GPIO 26)"}</span></div>
          <div class="ma-ctrl-row">
            <button type="button" class="ma-pill-chip" data-cmd="FAN:ON">ON</button>
            <button type="button" class="ma-pill-chip" data-cmd="FAN:OFF">OFF</button>
            <button type="button" class="ma-pill-chip" data-cmd="FAN:AUTO">AUTO</button>
            <button type="button" class="ma-pill-chip" data-cmd="TEST_FAN">${ar ? "اختبار" : "Test"}</button>
          </div>
        </div>
        <div class="ma-ctrl-group">
          <div class="ma-ctrl-label"><span class="hs-inline-ic">${ICONS.window}</span><span>${ar ? "الشباك / السيرفو (GPIO 27)" : "Window Servo (GPIO 27)"}</span></div>
          <div class="ma-ctrl-row">
            <button type="button" class="ma-pill-chip" data-cmd="WINDOW:OPEN">${ar ? "فتح" : "Open"}</button>
            <button type="button" class="ma-pill-chip" data-cmd="WINDOW:CLOSE">${ar ? "قفل" : "Close"}</button>
            <button type="button" class="ma-pill-chip" data-cmd="WINDOW:AUTO">AUTO</button>
            <button type="button" class="ma-pill-chip" data-cmd="TEST_SERVO">${ar ? "اختبار" : "Test"}</button>
          </div>
        </div>
        <div class="ma-ctrl-group">
          <div class="ma-ctrl-label"><span class="hs-inline-ic">${ICONS.bell}</span><span>${ar ? "البزر والإنذار (GPIO 25)" : "Buzzer & Alarm (GPIO 25)"}</span></div>
          <div class="ma-ctrl-row">
            <button type="button" class="ma-pill-chip" data-cmd="BUZZER:ON">ON</button>
            <button type="button" class="ma-pill-chip" data-cmd="BUZZER:MUTE">${ar ? "كتم 30ث" : "Mute 30s"}</button>
            <button type="button" class="ma-pill-chip" data-cmd="BUZZER:OFF">OFF</button>
            <button type="button" class="ma-pill-chip" data-cmd="TEST_BUZZER">${ar ? "اختبار" : "Test"}</button>
          </div>
        </div>
        <div class="ma-ctrl-group">
          <div class="ma-ctrl-label"><span>${ar ? "حد إنذار الغاز" : "Gas Threshold"}</span><strong id="maCtrlThVal">${curTh} ADC</strong></div>
          <input class="ma-slider" id="maCtrlThSlider" type="range" min="400" max="2500" step="50" value="${curTh}" />
          <div class="ma-btn-pair">
            <button type="button" class="pill-btn plum" id="maCtrlThApply">${ar ? "تطبيق الحد" : "Apply Threshold"}</button>
            <button type="button" class="pill-btn" data-cmd="CALIBRATE">${ar ? "معايرة" : "Calibrate"}</button>
          </div>
        </div>
        <div class="ma-ctrl-row" style="justify-content:space-between">
          <button type="button" class="pill-btn" data-cmd="RELAY:FLIP">${ar ? "عكس الريلاي" : "Flip Relay"}</button>
          <button type="button" class="pill-btn" data-cmd="ACK_ALARM">${ar ? "تأكيد الإنذار" : "Ack Alarm"}</button>
          <button type="button" class="pill-btn danger" data-cmd="RESET">${ar ? "إعادة ضبط" : "Reset"}</button>
        </div>
      </div>
    `;
    const slider = $("maCtrlThSlider");
    if (slider) slider.addEventListener("input", () => {
      if ($("maCtrlThVal")) $("maCtrlThVal").textContent = `${slider.value} ADC`;
    });
    if ($("maCtrlThApply")) $("maCtrlThApply").addEventListener("click", () => {
      const v = slider ? slider.value : curTh;
      execHw([`THRESH:${v}`]);
      showToast(ar ? `تم ضبط حد الغاز: ${v} ADC` : `Threshold set: ${v} ADC`);
    });
    body.querySelectorAll("[data-cmd]").forEach((b) => {
      b.addEventListener("click", () => {
        execHw([b.dataset.cmd]);
        showToast(`${b.dataset.cmd}`);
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
      if ($("maServoNeedle")) { $("maServoNeedle").setAttribute("x2", nx.toFixed(1)); $("maServoNeedle").setAttribute("y2", ny.toFixed(1)); }
      if ($("maServoKnob")) { $("maServoKnob").setAttribute("cx", nx.toFixed(1)); $("maServoKnob").setAttribute("cy", ny.toFixed(1)); }
      if ($("maServoReadout")) $("maServoReadout").textContent = `${servoAngle}°`;
      if ($("maServoPct")) $("maServoPct").textContent = ar ? `نسبة الفتح ${pct}%` : `${pct}% open`;
      if ($("maServoSlider") && Number($("maServoSlider").value) !== servoAngle) $("maServoSlider").value = String(servoAngle);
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
        <div class="ma-chip-row">${[0, 30, 45, 90, 135, 180].map((d) => `<button type="button" class="ma-pill-chip" data-deg="${d}">${d}°</button>`).join("")}</div>
        <div class="ma-btn-pair">
          <button type="button" class="pill-btn plum" id="maServoSendBtn">${ar ? "تنفيذ على الشباك" : "Apply Angle"}</button>
          <button type="button" class="pill-btn" id="maServoAutoBtn">${ar ? "وضع AUTO" : "Set AUTO"}</button>
        </div>
      </div>`;
    updateDial(servoAngle);
    if ($("maServoSlider")) $("maServoSlider").addEventListener("input", () => updateDial(Number($("maServoSlider").value)));
    body.querySelectorAll("[data-deg]").forEach((b) => {
      b.addEventListener("click", () => {
        const d = Number(b.dataset.deg);
        updateDial(d);
        execHw([`SERVO:${d}`]);
        showToast(ar ? `تحريك الشباك إلى ${d}°` : `Window set to ${d}°`);
      });
    });
    if ($("maServoSendBtn")) $("maServoSendBtn").addEventListener("click", () => { execHw([`SERVO:${servoAngle}`]); showToast(`SERVO:${servoAngle}°`); });
    if ($("maServoAutoBtn")) $("maServoAutoBtn").addEventListener("click", () => { execHw(["WINDOW:AUTO"]); showToast("WINDOW:AUTO"); });
  }

  function renderTimer(body) {
    const ar = isAr();
    const circ = 2 * Math.PI * 56;
    const syncUi = () => {
      const pct = timerState.totalSec > 0 ? timerState.remainSec / timerState.totalSec : 0;
      if ($("maTimerRing")) $("maTimerRing").style.strokeDashoffset = String(circ * (1 - pct));
      if ($("maTimerVal")) $("maTimerVal").textContent = fmtTimer(timerState.remainSec);
      if ($("maTimerStartBtn")) $("maTimerStartBtn").textContent = timerState.running ? (ar ? "إيقاف مؤقت" : "Pause") : (ar ? "ابدأ" : "Start");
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
        <div class="ma-chip-row">${[60, 180, 300, 600, 900, 1800].map((s) => `<button type="button" class="ma-pill-chip" data-tsec="${s}">${Math.round(s / 60)}m</button>`).join("")}</div>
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
          <button type="button" class="pill-btn plum" id="maTimerStartBtn">${ar ? "ابدأ" : "Start"}</button>
          <button type="button" class="pill-btn" id="maTimerResetBtn">${ar ? "تصفير" : "Reset"}</button>
        </div>
      </div>`;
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
    if ($("maTimerAction")) $("maTimerAction").addEventListener("change", (e) => { timerState.endAction = e.target.value; });
    if ($("maTimerStartBtn")) $("maTimerStartBtn").addEventListener("click", () => {
      if (timerState.running) { clearInterval(timerState.interval); timerState.running = false; syncUi(); return; }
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
          showToast(isAr() ? "انتهى المؤقت" : "Timer finished");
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
      ["C", "op"], ["DEL", "op"], ["%", "op"], ["÷", "accent"],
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
        <div class="ma-calc-grid">${keys.map(([k, cls]) => `<button type="button" class="ma-calc-key ${cls}" data-ck="${esc(k)}">${k === "DEL" ? "⌫" : esc(k)}</button>`).join("")}</div>
      </div>`;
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
        else if (k === "DEL") calcState.expr = calcState.expr.slice(0, -1);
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
        res = [["ADC", Math.round(adc)], [ar ? "% من الحد" : "% Thresh", `${((adc / Math.max(1, th)) * 100).toFixed(1)}%`], ["~ppm est.", Math.round(Math.max(0, (adc - 320) * 1.66))]];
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
        <div class="ma-chip-row">${Object.entries(cats).map(([k, v]) => `<button type="button" class="ma-pill-chip ${unitState.cat === k ? "active" : ""}" data-ucat="${k}">${esc(v.label)}</button>`).join("")}</div>
        <div class="ma-unit-input-row">
          <input type="number" id="maUnitVal" step="any" value="${esc(unitState.value)}" placeholder="0" />
          <select id="maUnitFrom">${cDef.units.map((u) => `<option value="${esc(u)}" ${unitState.from === u ? "selected" : ""}>${esc(u)}</option>`).join("")}</select>
        </div>
        <div class="ma-unit-results" id="maUnitResults"></div>
      </div>`;
    convertAll();
    body.querySelectorAll("[data-ucat]").forEach((b) => b.addEventListener("click", () => {
      unitState.cat = b.dataset.ucat; unitState.from = cats[unitState.cat].units[0]; renderUnit(body);
    }));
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
        <div class="ma-progress-head"><span>${ar ? `تم إنجاز ${done} من ${list.length}` : `${done} of ${list.length} completed`}</span><strong>${pct}%</strong></div>
        <div class="ma-progress-track"><div class="ma-progress-fill" style="width:${pct}%"></div></div>
        <form class="ma-add-row" id="maCheckForm">
          <input type="text" id="maCheckInput" placeholder="${ar ? "أضف مهمة أمان جديدة..." : "Add a safety task..."}" autocomplete="off"/>
          <button type="submit" class="pill-btn plum">+</button>
        </form>
        <div class="ma-items">${list.map((it) => `
          <div class="ma-item ${it.done ? "done" : ""}">
            <label class="ma-item-main"><input type="checkbox" data-cid="${esc(it.id)}" ${it.done ? "checked" : ""}/><span>${esc(it.text)}</span></label>
            <button type="button" class="ma-item-del" data-cdel="${esc(it.id)}" aria-label="Delete">&times;</button>
          </div>`).join("")}</div>
      </div>`;
    updateStripBadges();
    body.querySelectorAll("[data-cid]").forEach((cb) => cb.addEventListener("change", () => {
      saveJson(STORE_CHECK, getChecklist().map((i) => (i.id === cb.dataset.cid ? { ...i, done: cb.checked } : i)));
      renderChecklist(body);
    }));
    body.querySelectorAll("[data-cdel]").forEach((b) => b.addEventListener("click", () => {
      saveJson(STORE_CHECK, getChecklist().filter((i) => i.id !== b.dataset.cdel));
      renderChecklist(body);
    }));
    if ($("maCheckForm")) $("maCheckForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const txt = ($("maCheckInput") && $("maCheckInput").value.trim()) || "";
      if (!txt) return;
      saveJson(STORE_CHECK, [{ id: "c" + Date.now(), text: txt, done: false }, ...getChecklist()]);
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
        <div class="ma-items">${notes.length ? notes.map((n) => `
          <div class="ma-note-card">
            <div class="ma-note-text">${esc(n.text)}</div>
            <div class="ma-note-foot"><span>${esc(n.ts || "")}</span><button type="button" class="ma-item-del" data-ndel="${esc(n.id)}" aria-label="Delete">&times;</button></div>
          </div>`).join("") : `<div class="ma-empty">${ar ? "لا توجد ملاحظات بعد." : "No notes yet."}</div>`}</div>
      </div>`;
    updateStripBadges();
    body.querySelectorAll("[data-ndel]").forEach((b) => b.addEventListener("click", () => {
      saveJson(STORE_NOTES, getNotes().filter((n) => n.id !== b.dataset.ndel));
      renderNotes(body);
    }));
    if ($("maNoteForm")) $("maNoteForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const txt = ($("maNoteInput") && $("maNoteInput").value.trim()) || "";
      if (!txt) return;
      const ts = new Date().toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
      saveJson(STORE_NOTES, [{ id: "n" + Date.now(), text: txt, ts }, ...getNotes()]);
      renderNotes(body);
    });
  }

  function renderBreathe(body) {
    const ar = isAr();
    const pattern = breatheState.mode === "box"
      ? [{ s: 4, en: "Inhale", ar: "شهيق هادئ", cls: "in" }, { s: 4, en: "Hold", ar: "اثبت", cls: "in" }, { s: 4, en: "Exhale", ar: "زفير ببطء", cls: "out" }, { s: 4, en: "Rest", ar: "استرخاء", cls: "out" }]
      : [{ s: 4, en: "Inhale", ar: "شهيق هادئ", cls: "in" }, { s: 7, en: "Hold", ar: "اثبت", cls: "in" }, { s: 8, en: "Exhale", ar: "زفير طويل", cls: "out" }];
    const sync = () => {
      const p = pattern[breatheState.phaseIdx % pattern.length];
      if ($("maBreatheOrb")) $("maBreatheOrb").className = "ma-breathe-orb " + (breatheState.running ? p.cls : "");
      if ($("maBreathePhase")) $("maBreathePhase").textContent = breatheState.running ? (ar ? p.ar : p.en) : (ar ? "جاهز للبدء" : "Ready");
      if ($("maBreatheSec")) $("maBreatheSec").textContent = breatheState.running ? String(breatheState.secLeft) : "•";
      if ($("maBreatheBtn")) $("maBreatheBtn").textContent = breatheState.running ? (ar ? "إيقاف" : "Stop") : (ar ? "ابدأ التمرين" : "Start");
      if ($("maBreatheCycles")) $("maBreatheCycles").textContent = ar ? `الدورات: ${breatheState.cycles}` : `Cycles: ${breatheState.cycles}`;
    };
    body.innerHTML = `
      <div class="ma-breathe-wrap">
        <div class="ma-chip-row">
          <button type="button" class="ma-pill-chip ${breatheState.mode === "box" ? "active" : ""}" data-bmode="box">Box 4-4-4-4</button>
          <button type="button" class="ma-pill-chip ${breatheState.mode === "relax" ? "active" : ""}" data-bmode="relax">Relax 4-7-8</button>
        </div>
        <div class="ma-breathe-stage"><div class="ma-breathe-orb" id="maBreatheOrb"><span id="maBreatheSec">•</span></div></div>
        <div class="ma-breathe-lbl" id="maBreathePhase">${ar ? "جاهز للبدء" : "Ready"}</div>
        <div class="ma-servo-sub" id="maBreatheCycles">${ar ? `الدورات: ${breatheState.cycles}` : `Cycles: ${breatheState.cycles}`}</div>
        <button type="button" class="pill-btn plum" id="maBreatheBtn">${ar ? "ابدأ التمرين" : "Start"}</button>
      </div>`;
    sync();
    body.querySelectorAll("[data-bmode]").forEach((b) => b.addEventListener("click", () => {
      clearInterval(breatheState.interval); breatheState.running = false; breatheState.mode = b.dataset.bmode; breatheState.phaseIdx = 0; breatheState.secLeft = 4; renderBreathe(body);
    }));
    if ($("maBreatheBtn")) $("maBreatheBtn").addEventListener("click", () => {
      if (breatheState.running) { clearInterval(breatheState.interval); breatheState.running = false; sync(); return; }
      breatheState.running = true; breatheState.phaseIdx = 0; breatheState.secLeft = pattern[0].s; sync();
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

  function renderLearn(body) {
    const ar = isAr();
    const q = QUIZ_ITEMS[quizIdx % QUIZ_ITEMS.length];
    body.innerHTML = `
      <div class="ma-learn-stack">
        <div class="ma-quiz-card">
          <div class="ma-quiz-head"><span>${ar ? "اختبر معلوماتك السريع" : "Quick Safety Quiz"}</span><button type="button" class="ma-link-btn" id="maQuizNext">${ar ? "سؤال آخر" : "Next"}</button></div>
          <div class="ma-quiz-q">${esc(ar ? q.qAr : q.qEn)}</div>
          <div class="ma-quiz-opts">${(ar ? q.optsAr : q.optsEn).map((opt, idx) => {
            const cls = quizAnswer === null ? "" : (idx === q.correct ? "correct" : (idx === quizAnswer ? "wrong" : ""));
            return `<button type="button" class="ma-quiz-opt ${cls}" data-qopt="${idx}">${esc(opt)}</button>`;
          }).join("")}</div>
          ${quizAnswer !== null ? `<div class="ma-quiz-exp">${esc(ar ? q.expAr : q.expEn)}</div>` : ""}
        </div>
        <div class="ma-lesson-list">${LESSONS.map((ls) => `
          <div class="ma-lesson-card">
            <span class="ma-lesson-tag">${esc(ar ? ls.tagAr : ls.tagEn)}</span>
            <div class="ma-lesson-title">${esc(ar ? ls.titleAr : ls.titleEn)}</div>
            <div class="ma-lesson-body">${esc(ar ? ls.bodyAr : ls.bodyEn)}</div>
          </div>`).join("")}</div>
      </div>`;
    body.querySelectorAll("[data-qopt]").forEach((b) => b.addEventListener("click", () => {
      quizAnswer = Number(b.dataset.qopt);
      renderLearn(body);
    }));
    if ($("maQuizNext")) $("maQuizNext").addEventListener("click", () => {
      quizIdx = (quizIdx + 1) % QUIZ_ITEMS.length;
      quizAnswer = null;
      renderLearn(body);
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
    else if (appId === "controls") renderControls(body);
    else if (appId === "servo") renderServo(body);
    else if (appId === "timer") renderTimer(body);
    else if (appId === "calc") renderCalc(body);
    else if (appId === "unit") renderUnit(body);
    else if (appId === "checklist") renderChecklist(body);
    else if (appId === "notes") renderNotes(body);
    else if (appId === "breathe") renderBreathe(body);
    else if (appId === "learn") renderLearn(body);

    modal.classList.add("open");
  }

  function close() {
    const modal = $("miniAppModal");
    if (modal) modal.classList.remove("open");
    activeApp = null;
    if (breatheState.running) { clearInterval(breatheState.interval); breatheState.running = false; }
    updateStripBadges();
  }

  function handleAction(act) {
    const map = {
      "UI:APP_SCENES": "scenes",
      "UI:APP_CONTROLS": "controls",
      "UI:APP_SERVO": "servo",
      "UI:APP_TIMER": "timer",
      "UI:APP_CALC": "calc",
      "UI:APP_UNIT": "unit",
      "UI:APP_CHECKLIST": "checklist",
      "UI:APP_NOTES": "notes",
      "UI:APP_BREATHE": "breathe",
      "UI:APP_LEARN": "learn",
    };
    const id = map[act];
    if (id) { open(id); return true; }
    return false;
  }

  function init() {
    document.querySelectorAll("[data-miniapp]").forEach((el) => {
      el.addEventListener("click", () => open(el.dataset.miniapp));
    });
    document.querySelectorAll("[data-quick-scene]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const cmds = (btn.dataset.quickScene || "").split(",").map((s) => s.trim()).filter(Boolean);
        if (!cmds.length) return;
        execHw(cmds);
        btn.classList.add("active");
        setTimeout(() => btn.classList.remove("active"), 700);
        showToast(btn.dataset.toast || "Scene activated");
      });
    });
    if ($("dailyTipNextBtn")) $("dailyTipNextBtn").addEventListener("click", () => {
      dailyTipIdx = (dailyTipIdx + 1) % LESSONS.length;
      renderDailyTipBanner();
    });
    if ($("dailyTipLearnBtn")) $("dailyTipLearnBtn").addEventListener("click", () => open("learn"));
    if ($("dailyTipAskBtn")) $("dailyTipAskBtn").addEventListener("click", () => {
      const tip = LESSONS[dailyTipIdx % LESSONS.length];
      const prompt = isAr() ? `اشرحلي أكتر عن: ${tip.titleAr}` : `Teach me more about: ${tip.titleEn}`;
      if (typeof window.openAiWindow === "function") window.openAiWindow("chat");
      if (typeof window.queryCopilot === "function") setTimeout(() => window.queryCopilot(prompt, false), 150);
    });
    if ($("closeMiniAppBtn")) $("closeMiniAppBtn").addEventListener("click", close);
    const modal = $("miniAppModal");
    if (modal) modal.addEventListener("click", (e) => { if (e.target === modal) close(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && activeApp) close(); });
    updateStripBadges();
  }

  window.HomeSaverMiniApps = { open, close, handleAction, updateStripBadges };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
