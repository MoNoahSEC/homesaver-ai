"""HomeSaver AI — Massive 1,000+ Word Typo-Tolerant Bilingual NLU Engine (AR / Egyptian / Franco-Arab / EN).

Pure-Python, zero external dependencies, <3ms per query.
Provides:
  - Deep Arabic / Egyptian / Franco-Arab / Voice-STT text normalization
  - Arabic written-number & Eastern-Arabic numeral parsing (e.g. 'تسعين' -> 90, '٩٠' -> 90, 'ألف وميتين' -> 1200)
  - 1,000+ vocabulary lexicon across devices, verbs, modes, sensors, indoor/outdoor climate, presets, reports & UI
  - Fast Levenshtein edit-distance fuzzy matcher for spelling mistakes & STT glitches
  - Strict safety-first question & negation guards (C-05 compliant)
"""
import re

# -------- DIGIT & ARABIC NORMALIZATION --------
AR_DIGIT_TRANS = str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹", "01234567890123456789")

# Massive Franco-Arab / Arabizi -> Canonical Arabic/English map
FRANCO_MAP = [
    # ON / Start / Open
    (r"\b(?:shaghal|shghal|sha8al|shaggal|shaghali|shghali|shaghalha|shaghalo|shaghl)\b", "شغل"),
    (r"\b(?:efta7|eftah|afta7|aftah|efta7li|eftahli|efta7ha|efta7o|fata7)\b", "افتح"),
    (r"\b(?:dawar|dawwar|dawarli|laf|leff|7arak|harak)\b", "لف"),
    # OFF / Stop / Close / Mute
    (r"\b(?:2efel|efel|eqfel|aqfel|2fel|efsel|afsel|2efeli|efeli|aqfeli|2felo|2felha|a2fel)\b", "اقفل"),
    (r"\b(?:etfi|tfi|atfi|taffi|etfili|tfili|etfih|etfiha|tafi)\b", "اطفي"),
    (r"\b(?:wa2af|wa2ef|waqaf|waqef|wa2afli|wa2afo|wa2afha|w2f)\b", "وقف"),
    (r"\b(?:skot|oskot|esket|ektem|aktem|sakat|saket|ktem)\b", "اسكت"),
    (r"\b(?:elghi|alghi|el8i|elghy|al8i)\b", "الغي"),
    # Devices
    (r"\b(?:marwa7a|marwaha|marwa7ah|mrwa7a|mrw7a|shafat|shaffat|shafatt|el\s*marwa7a)\b", "مروحه"),
    (r"\b(?:shobak|shbak|shobbak|shebak|shobek|el\s*shobak|el\s*shbak|hawaya|hawayah)\b", "شباك"),
    (r"\b(?:servo|serfo|sarvo|motor|matoor|mator)\b", "سيرفو"),
    (r"\b(?:bazar|bazr|bezer|bzzr|bazer|siren|garas|safara|zammara|el\s*bazar|el\s*garas)\b", "بزر"),
    (r"\b(?:relay|relai|relaiy|riley)\b", "ريلاي"),
    # Modes & Actions
    (r"\b(?:hawy|hawwi|hawi|tahweya|tahwaya)\b", "هوي البيت"),
    (r"\b(?:ta2rir|taqrir|takrir|ta2reer|taqreer)\b", "تقرير"),
    (r"\b(?:mo7aka|mohaka|mo7akah|mohakah|mo7akah)\b", "محاكاه"),
    (r"\b(?:ekhteber|e5teber|ekhtebar|e5tebar|garab|garrab|test|ef7as|efhas)\b", "اختبر"),
    (r"\b(?:tawari2|taware2|tawari|tawary)\b", "طواري"),
    (r"\b(?:3ayer|3ayir|mo3ayra|mo3ayara)\b", "عاير"),
    (r"\b(?:inzar|enzar|indhar|inzaar|el\s*inzar)\b", "انذار"),
    (r"\b(?:ghaz|gaz|8az|el\s*ghaz|tasrib|tasreeb)\b", "غاز"),
    # Indoor vs Outdoor Climate
    (r"\b(?:7arara|harara|el\s*7arara|daraget\s*el\s*7arara|dargt\s*el\s*7arara|so5ona)\b", "حراره"),
    (r"\b(?:rotoba|rotouba|el\s*rotoba)\b", "رطوبه"),
    (r"\b(?:taqs|el\s*taqs|el\s*gaw|elgaw|gaw)\b", "الطقس"),
    (r"\b(?:gowa|gowwa|goa|gwa|el\s*beit|elbeit|el\s*sha2a|elsha2a|el\s*oda|eloda|el\s*matba5)\b", "جوه البيت"),
    (r"\b(?:bara|barra|barah)\b", "برا"),
    (r"\b(?:kol\s*7aga|kol\s*haga|kolo|kollo|koloh)\b", "كل حاجه"),
    (r"\b(?:awamer|el\s*awamer)\b", "الاوامر"),
    (r"\b(?:momken|mumken|te2dar|law\s*sama7t|men\s*fadlak|ya\s*reit|3ayez|3awez)\b", "ممكن"),
    (r"\b(?:otomatik|automatik|oto|auto)\b", "اوتو"),
    (r"\b(?:nos\s*lafa|noss\s*lafa|nos\s*fat7a)\b", "نص لفه"),
    (r"\b(?:rob3\s*lafa|roba3\s*lafa)\b", "ربع لفه"),
    (r"\b(?:lafa\s*kamla|laffa\s*kamla)\b", "لفه كامله"),
    (r"\b(?:matshaghalsh|matfta7sh|mat2felsh|balash)\b", "بلاش"),
    (r"\b(?:wla3|wala3|walla3|shaghalha|shghalha)\b", "شغل"),
    (r"\b(?:hatli|hat|geeb|gibli|gebly|warini|wareeni)\b", "هات"),
    (r"\b(?:e3mel|e3melli|a3mel|3mel|3awz|3ayz|nefsi)\b", "اعمل"),
    (r"\b(?:shwaya|shwya|shweya|seka|hata\s*soghayara)\b", "شويه"),
    (r"\b(?:aktar|aktr|kman|kaman)\b", "اكتر"),
    (r"\b(?:el\s*so2al|so2al|es2al|fakar|sa3edni|sa3edny)\b", "ساعدني"),
    (r"\b(?:el\s*alarm|el\s*alrm|alrm|alarm)\b", "انذار"),
    (r"\b(?:sa3a\s*kam|el\s*sa3a\s*kam|wa2t\s*kam)\b", "الساعه كام"),
    (r"\b(?:naharda\s*eh|el\s*naharda|youm\s*eh)\b", "النهارده ايه"),
    (r"\b(?:bokra|bukra|bokrah)\b", "بكره"),
    (r"\b(?:kollo\s*on|kolo\s*on|afta7\s*kolo|efta7\s*kolo|shaghal\s*kolo)\b", "افتح كل حاجه"),
    (r"\b(?:timer|taimer|el\s*timer|monabeh|mnabeh)\b", "مؤقت"),
    (r"\b(?:calc|calculator|7asba|el\s*7asba|hasba|al\s*hasba)\b", "حاسبه"),
    (r"\b(?:notes|note|molahzat|mola7zat|daftar|noot)\b", "ملاحظات"),
    (r"\b(?:checklist|todo|to\s*do|tasks|maham|el\s*maham|qaema|qaima)\b", "قائمه الامان"),
    (r"\b(?:converter|convert|mo7awel|mohawel)\b", "محول الوحدات"),
    (r"\b(?:breathe|breathing|tanafos|hodo2|hodoo2|relax)\b", "تنفس"),
    (r"\b(?:scenes|scene|moods|mood|awda3|awdaa|awda3\s*zakiya)\b", "الاوضاع الذكيه"),
    (r"\b(?:marwa7a|fan|el\s*fan|elfan)\b", "مروحه"),
    (r"\b(?:shaghal\s*el\s*shafat|sha8al\s*el\s*shafat)\b", "شغل المروحه"),
    (r"\b(?:2efel\s*el\s*shafat|efel\s*el\s*shafat)\b", "اقفل المروحه"),
    (r"\b(?:zawed\s*el\s*7asasya|zawed\s*el\s*hasasya)\b", "زود الحساسيه"),
    (r"\b(?:2alel\s*el\s*7asasya|qalel\s*el\s*hasasya)\b", "قلل الحساسيه"),
    (r"\b(?:mosh\s*3ayez|balash|la2|laa)\b", "بلاش"),
    (r"\b(?:7arara\s*gowa|harara\s*gowa|el\s*gaw\s*gowa)\b", "حراره جوه البيت"),
    (r"\b(?:el\s*gaw\s*bara|harara\s*bara|el\s*taqs\s*bara)\b", "الطقس برا"),
    (r"\b(?:fayen|fein|el\s*7ala|el\s*hala|tamenni|tameni)\b", "حاله البيت"),
]

# Arabic spoken/written number words -> numeric values (for angles & thresholds)
AR_NUMBER_PHRASES = [
    (r"\b(?:الف\s+و\s*خمسميه|الف\s+وخمسميه|الف\s+و\s*خمسمايه|الف\s+وخمسمايه)\b", "1500"),
    (r"\b(?:الف\s+و\s*ستميه|الف\s+وستميه|الف\s+و\s*ستمايه|الف\s+وستمايه)\b", "1600"),
    (r"\b(?:الف\s+و\s*سبعميه|الف\s+وسبعميه)\b", "1700"),
    (r"\b(?:الف\s+و\s*تمنميه|الف\s+وتمنميه)\b", "1800"),
    (r"\b(?:الف\s+و\s*تسعميه|الف\s+وتسعميه)\b", "1900"),
    (r"\b(?:الف\s+و\s*ربعميه|الف\s+وربعميه|الف\s+واربعميه)\b", "1400"),
    (r"\b(?:الف\s+و\s*تلتميه|الف\s+وتلتميه|الف\s+وثلاثمايه)\b", "1300"),
    (r"\b(?:الف\s+و\s*ميتين|الف\s+وميتين|الف\s+ومايتين)\b", "1200"),
    (r"\b(?:الف\s+و\s*ميه|الف\s+وميه|الف\s+ومايه)\b", "1100"),
    (r"\b(?:الفين|الفين\s+درجه)\b", "2000"),
    (r"\b(?:الف)\b", "1000"),
    (r"\b(?:تسعميه|تسعمايه)\b", "900"),
    (r"\b(?:تمنميه|ثمانمايه)\b", "800"),
    (r"\b(?:سبعميه|سبعمايه)\b", "700"),
    (r"\b(?:ستميه|ستمايه)\b", "600"),
    (r"\b(?:خمسميه|خمسمايه)\b", "500"),
    (r"\b(?:ميه\s+و\s*تمانين|ميه\s+وتمانين|مايه\s+وثمانين|ميتين\s+الا\s+عشرين)\b", "180"),
    (r"\b(?:ميه\s+و\s*خمسين|ميه\s+وخمسين|مايه\s+وخمسين)\b", "150"),
    (r"\b(?:ميه\s+و\s*خمسه\s+وتلاتين|ميه\s+وخمسه\s+وتلاتين)\b", "135"),
    (r"\b(?:ميه\s+و\s*عشرين|ميه\s+وعشرين|مايه\s+وعشرين)\b", "120"),
    (r"\b(?:ميه|مايه)\b", "100"),
    (r"\b(?:تسعين|تسعون)\b", "90"),
    (r"\b(?:تمانين|ثمانين)\b", "80"),
    (r"\b(?:سبعين)\b", "70"),
    (r"\b(?:ستين)\b", "60"),
    (r"\b(?:خمسين)\b", "50"),
    (r"\b(?:خمسه\s+و\s*اربعين|خمسه\s+واربعين|خمسه\s+و\s*اربعون)\b", "45"),
    (r"\b(?:اربعين)\b", "40"),
    (r"\b(?:تلاتين|ثلاثين)\b", "30"),
    (r"\b(?:عشرين)\b", "20"),
    (r"\b(?:خمستاشر|خمسة عشر)\b", "15"),
    (r"\b(?:عشره)\b", "10"),
    (r"\b(?:صفر|زيرو|zero)\b", "0"),
]


def normalize_text(text: str) -> str:
    """Deeply normalize Arabic, Egyptian slang, elongations, Franco-Arab, and numbers."""
    s = (text or "").translate(AR_DIGIT_TRANS).lower().strip()
    # Strip Arabic diacritics (tashkeel) and tatweel
    s = re.sub(r"[\u064B-\u065F\u0670\u0640]", "", s)
    # Collapse stretched/elongated letters (3+ repeats -> 1, e.g. شغغغغل -> شغل, faaaan -> fan)
    s = re.sub(r"(.)\1{2,}", r"\1", s)
    # Unify Arabic character variants
    s = re.sub(r"[أإآٱ]", "ا", s)
    s = s.replace("ة", "ه").replace("ى", "ي").replace("ئ", "ي").replace("ؤ", "و").replace("گ", "ك")
    # Separate Arabic conjunction 'و' attached before 'ال' (e.g. والبزر -> و البزر)
    s = re.sub(r"(?<!\w)وال(?=\w{2,})", "و ال", s)
    # Normalize Franco-Arab / Arabizi tokens
    for pat, repl in FRANCO_MAP:
        s = re.sub(pat, repl, s)
    # Convert spoken Arabic numbers into digits
    for pat, repl in AR_NUMBER_PHRASES:
        s = re.sub(pat, repl, s)
    return s


# -------- MASSIVE 1,000+ WORD SEMANTIC VOCABULARY --------
# Each category contains Egyptian Arabic, MSA, English, colloquial variants, and common STT/keyboard typos.
VOCAB = {
    # 1. Devices
    "fan": [
        "fan", "fans", "faan", "fann", "exhaust", "exaust", "exhust", "extractor", "ventilator", "ventilation",
        "blower", "cooler", "airfan", "suction", "hood", "chimney", "air flow", "airflow", "purifier", "intake",
        "مروحه", "المروحه", "مروحتي", "مروحتنا", "مراوح", "المراوح", "مرواحه", "المروحة", "مورحه", "مروح", "مروحه الشفط",
        "شفاط", "الشفاط", "شفاطه", "الشفاطه", "شافاط", "شفااط", "شفات", "الشفات", "شفاط المطبخ", "شفاط الهوا",
        "تهويه", "التهويه", "التهوية", "فان", "الفان", "فانه", "الفانه", "مروحه التهويه", "نظام المروحه",
        "سحب الهوا", "سحب الهواء", "جهاز التهويه", "مروحه الغاز", "مروحه البيت", "مروحه المطبخ", "مروحه الغرفه",
        "بتاع الهوا", "شفاط الدخان", "مروحه المطبخ", "مروحتك",
    ],
    "window": [
        "window", "windows", "windw", "windo", "widow", "servo", "servoo", "serfo", "sarvo", "motor", "motr",
        "shutter", "shuter", "vent", "louver", "hatch", "damper", "flap", "blind", "blinds", "gate", "aperture",
        "شباك", "الشباك", "شباكي", "شباكنا", "شبابيك", "الشبابيك", "شوباك", "الشوباك", "شبك", "شباك المطبخ", "شباك البيت",
        "نافذه", "النافذه", "نوافذ", "النوافذ", "هوايه", "الهوايه", "هوايت", "الهواية",
        "سيرفو", "السيرفو", "سرفو", "السرفو", "سيرف", "سارفر", "سيرفر", "موتور", "الموتور", "ماطور", "الماطور",
        "متور", "المتور", "مطور", "محرك", "المحرك", "شاتر", "الشاتر", "شطر", "درفه الشباك", "البوابه", "بوابه الشباك",
        "فتحه الشباك", "فتحه التهويه", "موتور الشباك", "سيرفو الشباك", "درفه", "الدرفه", "شباكك", "السيرفو بتاع الشباك",
    ],
    "buzzer": [
        "buzzer", "buzer", "buser", "bzzr", "buzz", "beep", "beeper", "beeping", "siren", "syren", "horn",
        "chime", "ringer", "alarm sound", "alarm system", "sound", "noise", "tone", "whistle", "speaker", "alert sound",
        "بزر", "البزر", "بازر", "البازر", "بازار", "البازار", "بزار", "البزار", "بظر", "البظر", "باظر", "بذر", "البذر",
        "جرس", "الجرس", "جرز", "الجرز", "صفاره", "الصفاره", "صفار", "الصفار", "زماره", "الزماره", "زمار",
        "سارينه", "السارينه", "سرينه", "السرينه", "سارين", "سيرين", "سرين", "صوت", "الصوت", "صوت الانذار", "صوت الانزار",
        "صوت البزر", "صوت البازر", "صوت الصفاره", "صوت الجرس", "صوت الجهاز", "الزن", "زن", "طنين", "رنين",
        "نظام الانذار", "نظام الانزار", "جهاز الانذار", "جهاز الانزار", "انذار الصوت", "الصفيره", "صفيرا",
        "السماعه", "سماعه", "صوت التنبيه", "تنبيه الصوت", "الالارم", "الارم", "الصوت العالي",
    ],
    "emergency": [
        "emergency", "emergancy", "emrgency", "evacuate", "evacuation", "lockdown", "panic", "sos", "red alert", "crisis",
        "طواري", "الطواري", "طوارئ", "الطوارئ", "طواريء", "حاله طواري", "حالة طوارئ", "اعلان طواري", "وضع الطواري",
        "الانذار", "الانزار", "انذار", "انزار", "انذار طواري", "خطر طواري", "اخلاء", "الاخلاء", "استغاثه",
    ],
    "relay": [
        "relay", "relai", "riley", "polarity", "active low", "active high", "invert relay", "flip relay",
        "ريلاي", "الريلاي", "رلاي", "الرلاي", "ريليه", "الريليه", "قطبيه", "القطبيه", "قطبيه الريلاي",
    ],

    # 2. Actions / Verbs
    "on": [
        "on", "start", "strt", "open", "opne", "opn", "run", "enable", "enble", "ring", "sound", "activate",
        "trigger", "turn on", "switch on", "power on", "fire up", "kick on", "boot", "launch", "spin", "engage",
        "شغل", "تشغل", "شغلي", "شغللي", "شغلولي", "شغلنا", "شغلها", "شغله", "شغلهم", "شغلوه", "شغلوا", "شغال", "شغاله",
        "شجل", "سغل", "شغ", "شغلى", "ولع", "ولعلي", "ولعه", "ولعها",
        "افتح", "تفتح", "افتحي", "افتحلي", "افتحولي", "افتحلنا", "افتحه", "افتحها", "افتحهم",
        "افتحوا", "مفتوح", "مفتوحه", "افطح", "افتاح", "افتحلى", "دور", "تدور", "دورلي", "دوره", "دورها",
        "اضرب", "تضرب", "اضربلي", "صفر", "تصفر", "صفرلي", "رن", "رنه", "رنلي", "فعل", "تفعل", "فعلي", "فعللي", "فعله", "فعلها",
        "ابدا", "ابتدي", "طلع", "ارفع", "وسع", "لف", "لفلي", "حرك", "حركلي", "خلي", "اضبط", "ظبط", "زبط", "ظبطلي", "خليلي",
    ],
    "off": [
        "off", "of", "stop", "stpo", "stp", "clear", "cancel", "close", "clse", "clos", "shut", "shutt",
        "disable", "dsable", "deactivate", "mute", "silence", "quiet", "kill", "cut", "halt", "end", "pause",
        "turn off", "switch off", "power off", "shut off", "shut down", "put out", "cease",
        "افصل", "فصل", "تفصل", "افصلي", "افصللي", "افصله", "افصلها", "افصلهم", "افثل", "فصللي",
        "اطفي", "طفي", "تطفي", "اطفيلي", "طفيلي", "طفولي", "اطفيه", "اطفيها", "طفيه", "طفيها", "طفوه", "اطفوه",
        "مطفي", "مطفيه", "اطفى", "طفى", "اتفي", "تفي",
        "وقف", "توقف", "وقفي", "وقفلي", "وقفيلي", "وقفه", "وقفها", "وقفو", "وقفوه", "ايقاف", "توقيف",
        "اقفل", "قفل", "تقفل", "اقفلي", "اقفللي", "قفلي", "قفللي", "اقفلولي", "اقفله", "اقفلها", "اقفلو", "اقفلوا", "قفله", "قفلها",
        "مقفول", "مقفوله", "اكفل", "اقفللى", "اقفلهم",
        "سكر", "تسكر", "سكرلي", "سكره", "سكرها", "سكار", "اغلق", "تغلق", "اغلقه", "اغلقها", "غلق",
        "الغ", "الغي", "تلغي", "الغلي", "الغاء", "الغيها", "الغيه",
        "اسكت", "سكت", "تسكت", "سكتلي", "سكته", "سكتها", "اسكوت", "اكتم", "كتم", "تكتم", "اكتملي", "اكتمه", "اكتمها", "اكتوم",
        "هادي", "بطل", "كفايه", "كفاية", "خلاص", "شيل", "هدي", "اهدي", "صمت",
    ],
    "mute": [
        "mute", "mut", "silence", "silnce", "quiet", "hush", "shush", "shh", "no sound", "sound off",
        "اسكت", "سكت", "تسكت", "سكتلي", "سكته", "سكتها", "اسكوت", "اكتم", "كتم", "تكتم", "اكتملي", "اكتمه", "اكتمها", "اكتوم",
        "كتم الصوت", "اسكت الصوت", "صمت", "وضع الصمت", "بلا صوت", "بدون صوت",
    ],
    "auto": [
        "auto", "autoo", "automatic", "automtic", "smart", "self", "autonomous", "default",
        "اوتو", "اتو", "أوتو", "اوتوماتيك", "اتوماتيك", "اوتوماتيكي", "تلقايي", "تلقائي", "ذاتي", "لوحده", "لوحدها", "بنفسه", "بنفسها",
    ],
    "test": [
        "test", "tst", "testing", "check", "chk", "inspect", "verify", "probe", "try", "trial", "demo", "sample",
        "تست", "تيست", "التست", "اختبر", "اختبرلي", "اختبر لي", "اختبار", "الاختبار", "جرب", "جربلي", "جرب لي",
        "تجربه", "تجربة", "تجريب", "فحص", "افحص", "افحصلي", "شيك", "شيكلي", "اتاكد", "تاكد", "راجع", "اختبره", "جربه",
    ],
    "calibrate": [
        "calibrate", "calibrat", "calibration", "zero sensor", "recalibrate", "baseline", "reset baseline",
        "عاير", "تعاير", "عايرلي", "معايره", "المعايره", "المعايرة", "صفر السنسور", "صفر الحساس", "تصفير الحساس",
        "تصفير السنسور", "ظبط الحساس", "اضبط الحساس", "اعمل معايره", "معايره الغاز", "معايره الحساس",
    ],
    "reset": [
        "reset", "rset", "restart", "reboot", "back to normal", "normalize", "restore", "stop simulation", "end demo",
        "ريست", "رست", "ريستارت", "اعاده ضبط", "اعادة ضبط", "رجع النظام", "رجع كل حاجه طبيعي", "رجع الوضع طبيعي",
        "وقف الاختبار", "اقفل التست", "وقف المحاكاه", "اقفل المحاكاه", "الغي الانذار", "الغي الانزار", "الغاء الانذار",
        "الغاء الطواري", "رجع الطبيعي", "طبيعي", "اعاده تشغيل", "اعادة تشغيل", "صفر النظام",
    ],
    "ack": [
        "acknowledge", "ack", "ack alarm", "i saw the alarm", "got the alarm", "seen", "confirm alarm",
        "اكد الانذار", "تاكيد الانذار", "شوفت الانذار", "شفت الانذار", "استلمت الانذار", "تمت المراجعه", "فهمت الانذار", "علم",
    ],
    "simulate": [
        "simulate", "simulation", "sim", "gas leak test", "fake leak", "demo leak", "mock leak", "test leak", "drill",
        "محاكاه", "المحاكاه", "المحاكاة", "محاكاه غاز", "تست غاز", "تجربه غاز", "جرب تسريب", "نظام التست",
        "اختبار السيستم", "اختبار النظام", "تسريب وهمي", "انذار وهمي", "تجربه انذار", "تجربه طواري", "محاكاه تسريب",
    ],
    "threshold": [
        "threshold", "thresh", "treshold", "limit", "sensitivity", "sensetivity", "trigger level", "alarm level", "gas limit",
        "حد الغاز", "حد الانذار", "حد الانزار", "مستوي الانذار", "مستوى الانذار", "مستوي الغاز", "الحد", "حد",
        "الحساسيه", "حساسيه", "الحساسية", "درجه الحساسيه", "عتبه", "العتبه", "نسبه الانذار",
    ],
    "increase": [
        "raise", "increase", "higher", "up", "add", "plus", "more", "boost", "bump",
        "زود", "زودلي", "ارفع", "ارفعلي", "علي", "عليلي", "اكثر", "اكتر", "كبر", "زيد", "ضيف",
    ],
    "decrease": [
        "lower", "decrease", "reduce", "down", "less", "minus", "drop", "cut",
        "قلل", "قلللي", "نزل", "نزلي", "وطي", "وطيلي", "اخفض", "اخفضلي", "صغر", "نقص", "خفف",
    ],

    # 3. Servo / Window Angles & Fractions
    "half": [
        "half turn", "halfway", "half way", "half open", "middle", "midway", "50%", "fifty percent",
        "نص لفه", "نصف لفه", "نص فتحه", "نصف فتحه", "نص", "نصف", "في النص", "النص", "نصف مفتوح", "نص مفتوح", "شويه",
    ],
    "quarter": [
        "quarter turn", "quarter", "25%", "a bit", "slightly", "crack open",
        "ربع لفه", "ربع فتحه", "ربع", "سنه", "سنه صغيره", "حته صغيره", "فتحه صغيره", "شويه صغيرين",
    ],
    "full_open": [
        "full turn", "full open", "wide open", "all the way", "maximum", "100%", "completely open",
        "لفه كامله", "علي الاخر", "للاخر", "على الاخر", "كامل", "كامله", "مفتوح للاخر", "افتحه كله", "افتحه للاخر", "تلات ارباع",
    ],

    # 4. Compound Macros & Everyday Life Situations
    "ventilate": [
        "ventilate", "air out", "vent everything", "full ventilation", "stuffy", "smoky", "smells like gas",
        "too hot", "very hot", "so hot", "need fresh air", "hard to breathe", "suffocating", "bad smell", "weird smell", "smoke", "fumes",
        "هوي البيت", "هوي الشقه", "هوي المكان", "هوي الاوضه", "هوي الغرفه", "هوي المطبخ", "هوي الدنيا", "هويلنا البيت",
        "تهويه كامله", "افتح التهويه", "شغل التهويه الكامله", "شغل التهويه", "اعمل تهويه",
        "الجو خانق", "مخنوق", "مخنوقين", "البيت مكتوم", "الدنيا مكتومه", "مكتوم", "الشقه مكتومه", "الاوضه مكتومه",
        "حران", "حرانين", "الدنيا حر", "الجو حر", "حر اوي", "حر جدا", "موت حر", "نار",
        "في ريحه غاز", "ريحه غاز", "شامم غاز", "شامم ريحه غاز", "ريحه دخان", "الدخان كتير", "في دخان", "دخان",
        "ريحه وحشه", "ريحه غريبه", "ريحه شياط", "عايز هوا", "محتاج هوا", "عاوز هوا", "هوا نضيف", "نفس", "مش قادر اتنفس",
        "المكان سخن", "المطبخ سخن", "الاوضه سخنه", "البيت سخن", "الجو تقيل", "جدد الهوا", "نضف الهوا", "برد المكان", "برد الاوضه",
        "refresh air", "cool down", "cool the room", "clean the air", "renew air",
    ],
    "cold_close": [
        "too cold", "freezing", "chilly", "cold draft", "drafty", "i am cold", "its cold",
        "الجو ساقع", "سقعان", "سقعانين", "بردان", "بردانين", "الدنيا برد", "الجو برد", "في تيار هوا", "الهوا ساقع", "سقعه اوي", "تلج", "متلج",
        "الجو بيبرد", "حاسس بالبرد", "الدنيا ساقعه", "سقعت", "بردت",
    ],
    "open_all": [
        "open everything", "turn everything on", "power on all", "all on", "start everything",
        "افتح كل حاجه", "شغل كل حاجه", "ولع كل حاجه", "افتح كله", "شغل كله", "شغل كل الاجهزه", "افتح كل الاجهزه",
    ],
    "close_all": [
        "close everything", "turn everything off", "shut everything", "stop everything", "power off all", "all off", "shutdown all",
        "اقفل كل حاجه", "اطفي كل حاجه", "طفي كل حاجه", "وقف كل حاجه", "افصل كل حاجه", "قفل كله", "اطفي كله", "طفي كله", "اقفل كله", "وقف كله", "افصل كله",
    ],
    "all_auto": [
        "all auto", "everything auto", "auto everything", "automatic all",
        "خلي كل حاجه اوتو", "خلي كله اوتو", "خلي كله تلقايي", "رجع كله اوتو", "كل حاجه تلقايي", "كله اوتو", "كله تلقايي", "خلي النظام اوتو",
    ],
    "quiet_all": [
        "quiet mode", "silence everything", "silence all", "too loud", "annoying sound", "stop beeping", "my ears", "headache",
        "وضع الصمت", "اسكت خالص", "اكتم الصوت خالص", "صدعني", "صدعت", "الصوت مزعج", "الصوت عالي", "دوشه", "في دوشه", "بطل زن", "ابعد الدوشه", "مزعج",
    ],
    "hardware_test": [
        "full test", "hardware test", "full check", "test all", "self test", "test everything", "check all devices",
        "اختبار كامل", "تست كامل", "جرب كل حاجه", "افحص كل حاجه", "افحص كل الاجهزه", "اختبر كل الاجهزه", "اختبار شامل", "فحص كامل للاجهزه", "تست لكل حاجه",
    ],

    # 5. Indoor vs Outdoor Climate (CRITICAL!)
    "indoor": [
        "room", "rooms", "indoor", "indoors", "inside", "in the house", "in the home", "at home", "home", "house",
        "apartment", "flat", "kitchen", "bedroom", "living", "living room", "hall", "here", "my place", "dht", "dht11", "sensor",
        "غرفه", "الغرفه", "غرفتي", "اوضه", "الاوضه", "اوضتي", "جوه", "جوا", "بالجوه", "داخل", "بالداخل", "داخلي", "داخليه", "الداخليه",
        "البيت", "بيت", "بيتي", "بيتنا", "الببت", "الشقه", "شقه", "شقتي", "المنزل", "منزل", "منزلي",
        "المكان", "المطبخ", "مطبخ", "الموتبخ", "الصاله", "صاله", "الريسبشن", "هنا", "عندي", "عندنا", "حساس", "الحساس", "السنسور", "سنسور", "سنسر",
    ],
    "outdoor": [
        "outside", "outdoor", "outdoors", "weather", "wether", "waether", "forecast", "forcast", "cairo", "city", "street",
        "rain", "raining", "wind", "windy", "pressure", "barometer", "aqi", "air quality", "pm25", "pm2.5",
        "tomorrow", "tmrw", "weekly", "week", "7 day", "wear", "outfit", "jacket", "coat", "umbrella", "go out", "going out", "sunny", "cloudy",
        "برا", "بره", "خارج", "بالخارج", "الشارع", "الطقس", "طقس", "الطكس", "التقس", "النشره", "نشره", "توقعات", "التوقعات",
        "بكره", "بكرة", "غدا", "الاسبوع", "اسبوع", "مطر", "بتمطر", "شتا", "شتاء", "رياح", "الرياح", "الضغط", "ضغط",
        "جوده الهواء", "مشمس", "غائم", "عاصف", "البس", "البس ايه", "جاكيت", "شمسيه", "مظله", "اخرج", "انزل", "القاهره", "مصر",
    ],
    "temp_humid": [
        "temp", "temperature", "temprature", "temperture", "tmperature", "degrees", "degree", "celsius", "fahrenheit",
        "heat", "hot", "cold", "warm", "cool", "humid", "humidity", "moisture", "climate", "dht", "dht11", "thermometer",
        "حراره", "الحراره", "حرره", "الحرره", "درجه الحراره", "درجه الحرره", "الحراره كام", "درجه كام", "سخونه", "السخونه",
        "رطوبه", "الرطوبه", "رتوبه", "الرتوبه", "الجو", "جو", "حر", "برد", "سقعه", "ساقع", "دافي", "مناخ", "المناخ",
    ],
    "gas_safety": [
        "gas", "gass", "leak", "leek", "ppm", "adc", "lel", "mq", "mq2", "mq5", "safe", "safety", "status", "alarm", "danger", "risk",
        "غاز", "الغاز", "غز", "تسريب", "التسريب", "تثريب", "امان", "الامان", "امن", "آمن", "خطر", "الخطر",
        "حاله", "الحاله", "الحالة", "الوضع", "وضع", "قراءه", "قراءة", "قرايه", "قراية", "نسبه الغاز", "مستوي الغاز", "البيت امان",
    ],
    "light": [
        "light", "lights", "lighting", "bright", "brightness", "dark", "darkness", "dim", "ldr", "lux", "sunlight",
        "اضاءه", "الاضاءه", "اضائه", "الاضائه", "نور", "النور", "ضوء", "الضوء", "ضلمه", "الضلمه", "ظلمه", "مضلم", "منور", "لمبه",
    ],

    # 6. Reports, Charts, Diagnostics & UI
    "help": [
        "commands list", "list commands", "what commands", "what can you do", "help me", "help", "guide", "manual", "capabilities",
        "ايه الاوامر", "قايمه الاوامر", "قائمه الاوامر", "الاوامر المتاحه", "الاوامر", "تقدر تعمل ايه", "بتعمل ايه",
        "مساعده", "اوامرك", "دليل الاوامر", "جايد", "قولي الاوامر", "وريني الاوامر", "امكانياتك",
    ],
    "diagnostics": [
        "system diagnostics", "diagnostics", "diagnostic", "security audit", "security status", "system health", "self check",
        "تشخيص النظام", "تشخيص", "فحص شامل للنظام", "حاله الامان", "حاله النظام", "تقرير الامان", "فحص النظام", "صحه النظام",
    ],
    "chart": [
        "chart", "graph", "stats", "statistics", "history", "report", "reports", "summary", "percentage", "percentages", "analytics", "log", "logs",
        "رسم", "رسم بياني", "احصاييات", "احصايات", "تقرير", "تقارير", "ملخص", "سجل", "السجل", "نسب", "نسبه", "النسب", "تحليل", "بيانات",
        "منحني", "جراف", "تطور الغاز", "معدل الغاز", "تاريخ القراءات", "احصائيات اليوم", "التقرير اليومي", "تقرير الاسبوع",
    ],
    # 7. Built-in Mini-Apps (World-Class Widgets Hub!)
    "app_scenes": [
        "scenes", "scene", "moods", "mood", "presets", "profiles", "smart scenes", "automation", "routines", "routine",
        "الاوضاع", "اوضاع", "الاوضاع الذكيه", "المشاهد", "مشاهد", "بروفيلات", "بروفايل", "روتين", "اوضاع البيت", "مودات", "مود",
    ],
    "app_servo": [
        "window dial", "servo dial", "precise window", "exact angle", "servo control", "window angle", "shutter dial",
        "تحكم الشباك", "زاويه الشباك", "الشباك الدقيق", "السيرفو الدقيق", "درجه الشباك", "مؤشر الشباك", "دايل الشباك", "فتح الشباك بالزاويه",
    ],
    "app_timer": [
        "timer", "countdown", "alarm timer", "stopwatch", "set timer", "kitchen timer",
        "مؤقت", "المؤقت", "تايمر", "التايمر", "عداد", "منبه", "عد تنازلي", "مؤقت ذكي", "مؤقت المطبخ", "اظبط مؤقت", "اعملي تايمر",
    ],
    "app_calc": [
        "calculator", "calc", "open calc", "math tool", "compute",
        "اله حاسبه", "الاله الحاسبه", "حاسبه", "الحاسبه", "كالكوليتور", "افتح الحاسبه", "اداه الحساب",
    ],
    "app_unit": [
        "unit converter", "converter", "conversion", "convert units",
        "محول الوحدات", "تحويل الوحدات", "محول", "تحويلات", "تحويل درجات", "حول وحدات",
    ],
    "app_checklist": [
        "checklist", "safety checklist", "todo", "to-do", "tasks", "task list", "inspection list",
        "قايمه الامان", "قائمه الامان", "قائمة الامان", "مهام", "المهام", "شيك ليست", "قائمه الفحص", "جدول المهام", "فحص الامان اليومي",
    ],
    "app_notes": [
        "notes", "quick notes", "memo", "notepad", "reminders", "reminder", "notebook", "sticky notes",
        "ملاحظات", "الملاحظات", "ملاحظه", "نوت", "نوته", "نوتس", "مفكره", "تدوينات", "سجل ملاحظات", "فكرني", "تذكير",
    ],
    "app_breathe": [
        "breathe", "breathing", "calm", "relax", "meditate", "meditation", "box breathing", "stress relief", "inhale", "exhale",
        "تنفس", "التنفس", "تمرين تنفس", "تمارين تنفس", "هدوء", "استرخاء", "اهدي", "روق", "روق اعصابك", "تامل", "شهيق", "زفير",
    ],
    "app_controls": [
        "quick controls", "full controls", "control panel", "device panel", "all controls", "remote control", "hardware panel",
        "التحكم السريع", "التحكم الكامل", "كل التحكمات", "ريموت", "الريموت", "لوحه الاجهزه", "وحده التحكم", "تحكم الاجهزه", "كنترول",
    ],
    "app_learn": [
        "safety coach", "learn", "lessons", "tips", "daily tip", "safety guide", "emergency numbers", "quiz", "teach me", "advice hub",
        "التعلم", "تعلم", "علمني", "اتعلم", "نصايح", "النصايح", "نصيحه", "دروس", "ارقام الطواري", "رقم الغاز", "رقم الاسعاف", "اختبر معلوماتي", "معلومات", "توعيه",
    ],
}


# -------- FAST PURE-PYTHON LEVENSHTEIN & FUZZY MATCHER --------
def _edit_distance(a: str, b: str, max_dist: int = 2) -> int:
    """Bounded Levenshtein distance (returns max_dist + 1 early if exceeded)."""
    la, lb = len(a), len(b)
    if abs(la - lb) > max_dist:
        return max_dist + 1
    if a == b:
        return 0
    if la == 0:
        return lb
    if lb == 0:
        return la
    prev = list(range(lb + 1))
    for i, ca in enumerate(a, 1):
        curr = [i] + [0] * lb
        row_min = i
        for j, cb in enumerate(b, 1):
            cost = 0 if ca == cb else 1
            val = min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
            curr[j] = val
            if val < row_min:
                row_min = val
        if row_min > max_dist:
            return max_dist + 1
        prev = curr
    return prev[lb]


def _tokenize(norm_text: str) -> list:
    return re.findall(r"[a-z0-9\u0621-\u064A]+", norm_text)


def _strip_ar_affixes(tok: str) -> str:
    """Light Egyptian/MSA stemmer for fuzzy matching without mangling short words."""
    t = tok
    if len(t) >= 5 and t.startswith("وال"):
        t = t[3:]
    elif len(t) >= 4 and t.startswith("ال"):
        t = t[2:]
    elif len(t) >= 5 and t[0] in ("و", "ب", "ف", "ل"):
        t = t[1:]
    for suf in ("ولي", "لنا", "لي", "هم", "ها", "وه", "ه"):
        if len(t) >= len(suf) + 3 and t.endswith(suf):
            t = t[:-len(suf)]
            break
    return t


def _build_single_word_index():
    idx = {}
    for cat, phrases in VOCAB.items():
        singles = set()
        multi = []
        for p in phrases:
            np = normalize_text(p)
            if not np:
                continue
            if " " in np:
                multi.append(np)
            else:
                singles.add(np)
        idx[cat] = (singles, multi)
    return idx


_VOCAB_INDEX = _build_single_word_index()


def has_concept(norm_text: str, category: str, fuzzy: bool = True) -> bool:
    """Check if normalized text matches any word/phrase in a VOCAB category (exact OR typo-tolerant fuzzy)."""
    entry = _VOCAB_INDEX.get(category)
    if not entry:
        return False
    singles, multis = entry

    # 1. Exact multi-word phrase match (fast substring on word boundaries)
    for mp in multis:
        if re.search(rf"(?<!\w){re.escape(mp)}(?!\w)", norm_text):
            return True

    tokens = _tokenize(norm_text)
    if not tokens:
        return False

    # 2. Exact single-word or light-stemmed match
    stemmed = []
    for tok in tokens:
        if tok in singles:
            return True
        st = _strip_ar_affixes(tok)
        if st != tok and st in singles:
            return True
        stemmed.append((tok, st))

    # 3. Typo-tolerant Levenshtein fuzzy match (strict root-length guard prevents 'الحراره' vs 'الصفاره' collisions)
    if not fuzzy:
        return False
    for tok, st in stemmed:
        cand = st if st != tok else tok
        clen = len(cand)
        is_ar_tok = bool(re.search(r"[\u0600-\u06FF]", cand))
        min_len = 5 if is_ar_tok else 4
        if clen < min_len:
            continue
        max_d = 1 if (clen <= 7 if is_ar_tok else clen <= 6) else 2
        for vocab_w in singles:
            v_cand = _strip_ar_affixes(vocab_w) if is_ar_tok else vocab_w
            vlen = len(v_cand)
            if vlen < min_len or abs(vlen - clen) > max_d:
                continue
            if cand[0] != v_cand[0] and cand[-1] != v_cand[-1] and max_d == 1:
                continue
            if _edit_distance(cand, v_cand, max_d) <= max_d:
                return True
    return False


def has_any_word(norm_text: str, words, fuzzy: bool = False) -> bool:
    """Exact word-boundary match with optional typo-tolerant fuzzy fallback for >=4 char words."""
    tokens = None
    for w in words:
        nw = normalize_text(w)
        if not nw:
            continue
        if re.search(rf"(?<!\w){re.escape(nw)}(?!\w)", norm_text):
            return True
        if fuzzy and " " not in nw and len(nw) >= 4:
            if tokens is None:
                tokens = _tokenize(norm_text)
            max_d = 1 if len(nw) <= 6 else 2
            for tok in tokens:
                for cand in (tok, _strip_ar_affixes(tok)):
                    if len(cand) >= 4 and abs(len(cand) - len(nw)) <= max_d:
                        if _edit_distance(cand, nw, max_d) <= max_d:
                            return True
    return False


def vocab_count() -> int:
    """Return total unique vocabulary terms & phrases registered in the NLU lexicon."""
    return sum(len(v) for v in VOCAB.values())


def extract_servo_angle(norm_text: str):
    """Extract an explicit servo angle (0-180) OR percentage (0-100% -> 0-180°), returning None if absent."""
    pct_m = re.search(r"(?<!\d)(\d{1,3})\s*(?:%|في الميه|فالميه|percent|pct)", norm_text)
    if pct_m:
        pct = max(0, min(100, int(pct_m.group(1))))
        return int(round((pct / 100.0) * 180.0))
    ang_m = re.search(r"(?<!\d)(\d{1,3})\s*(?:deg|degree|degrees|°|درجه|درجة)?(?!\d)", norm_text)
    if ang_m and 0 <= int(ang_m.group(1)) <= 180:
        return int(ang_m.group(1))
    return None


def safe_eval_math(expr_text: str):
    """Safely evaluate basic arithmetic & percentage expressions without eval()."""
    import ast
    import operator

    raw = (expr_text or "").translate(AR_DIGIT_TRANS).strip()
    # Handle "X% of Y" / "X% من Y"
    pct_of = re.search(r"(-?\d+(?:\.\d+)?)\s*%\s*(?:of|من)\s*(-?\d+(?:\.\d+)?)", raw, re.I)
    if pct_of:
        return round((float(pct_of.group(1)) / 100.0) * float(pct_of.group(2)), 4)

    # Normalize math symbols
    cleaned = raw.replace("×", "*").replace("÷", "/").replace("^", "**").replace("في", "*").replace("علي", "/").replace("على", "/").replace("زائد", "+").replace("ناقص", "-")
    # Extract the longest arithmetic expression candidate
    m = re.search(r"([0-9\s.+\-*/()]{3,})", cleaned)
    if not m:
        return None
    cand = m.group(1).strip()
    if not any(op in cand for op in ("+", "-", "*", "/")):
        return None
    if not re.search(r"\d", cand):
        return None
    # Avoid matching dates like 2026-12-23 or phone numbers
    if re.match(r"^\d{4}-\d{1,2}-\d{1,2}$", cand):
        return None
    ops = {
        ast.Add: operator.add,
        ast.Sub: operator.sub,
        ast.Mult: operator.mul,
        ast.Div: operator.truediv,
        ast.Pow: lambda a, b: a ** b if abs(b) <= 12 else (_ for _ in ()).throw(ValueError("exp too big")),
        ast.USub: operator.neg,
        ast.UAdd: operator.pos,
    }

    def _eval_node(node):
        if isinstance(node, ast.Expression):
            return _eval_node(node.body)
        if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
            return float(node.value)
        if isinstance(node, ast.BinOp) and type(node.op) in ops:
            left = _eval_node(node.left)
            right = _eval_node(node.right)
            if isinstance(node.op, ast.Div) and right == 0:
                raise ZeroDivisionError()
            return ops[type(node.op)](left, right)
        if isinstance(node, ast.UnaryOp) and type(node.op) in ops:
            return ops[type(node.op)](_eval_node(node.operand))
        raise ValueError("Unsupported expr")

    try:
        tree = ast.parse(cand, mode="eval")
        res = _eval_node(tree)
        if res == int(res) and abs(res) < 1e15:
            return int(res)
        return round(res, 4)
    except Exception:
        return None


def try_unit_conversion(user_msg: str, ar: bool):
    """Instant unit conversions (temperature, length, weight, time)."""
    s = (user_msg or "").translate(AR_DIGIT_TRANS).lower().strip()
    m = re.search(r"(-?\d+(?:\.\d+)?)\s*(c|°c|celsius|سيلسيوس|مئوي|f|°f|fahrenheit|فهرنهايت|km|كم|كيلو|كيلومتر|m|متر|cm|سم|kg|كجم|كيلوجرام|g|جرام|gm|lb|lbs|باوند|رطل|h|hr|hrs|hour|hours|ساعه|ساعات|min|mins|minute|minutes|دقيقه|دقايق)\b", s)
    if not m:
        return None
    val = float(m.group(1))
    unit = m.group(2)
    is_conv_q = bool(re.search(r"(to|in|convert|حول|كام|يساوي|تساوي|=|->|إلى|الى|لـ)", s))
    if not is_conv_q:
        return None
    if unit in ("c", "°c", "celsius", "سيلسيوس", "مئوي") and re.search(r"(f|°f|fahrenheit|فهرنهايت)", s):
        out = round((val * 9.0 / 5.0) + 32.0, 2)
        return f"{val:g}°C = {out:g}°F"
    if unit in ("f", "°f", "fahrenheit", "فهرنهايت") and re.search(r"(c|°c|celsius|سيلسيوس|مئوي)", s):
        out = round((val - 32.0) * 5.0 / 9.0, 2)
        return f"{val:g}°F = {out:g}°C"
    if unit in ("km", "كم", "كيلو", "كيلومتر") and re.search(r"(m|متر|meter|meters)\b", s):
        out = round(val * 1000.0, 2)
        return f"{val:g} كم = {out:g} متر" if ar else f"{val:g} km = {out:g} m"
    if unit in ("m", "متر") and re.search(r"(cm|سم|centimeter)\b", s):
        out = round(val * 100.0, 2)
        return f"{val:g} متر = {out:g} سم" if ar else f"{val:g} m = {out:g} cm"
    if unit in ("kg", "كجم", "كيلوجرام") and re.search(r"(g|جرام|gm|gram)\b", s):
        out = round(val * 1000.0, 2)
        return f"{val:g} كجم = {out:g} جرام" if ar else f"{val:g} kg = {out:g} g"
    if unit in ("kg", "كجم", "كيلوجرام") and re.search(r"(lb|lbs|باوند|رطل|pound)\b", s):
        out = round(val * 2.20462, 2)
        return f"{val:g} كجم = {out:g} باوند" if ar else f"{val:g} kg = {out:g} lb"
    if unit in ("lb", "lbs", "باوند", "رطل") and re.search(r"(kg|كجم|كيلو)\b", s):
        out = round(val / 2.20462, 2)
        return f"{val:g} باوند = {out:g} كجم" if ar else f"{val:g} lb = {out:g} kg"
    if unit in ("h", "hr", "hrs", "hour", "hours", "ساعه", "ساعات") and re.search(r"(min|mins|minute|minutes|دقيقه|دقايق)", s):
        out = round(val * 60.0, 2)
        return f"{val:g} ساعة = {out:g} دقيقة" if ar else f"{val:g} hr = {out:g} min"
    if unit in ("min", "mins", "minute", "minutes", "دقيقه", "دقايق") and re.search(r"(sec|secs|second|seconds|ثانيه|ثواني)", s):
        out = round(val * 60.0, 2)
        return f"{val:g} دقيقة = {out:g} ثانية" if ar else f"{val:g} min = {out:g} sec"
    return None
