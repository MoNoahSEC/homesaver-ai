"""Single source of truth for HomeSaver AI telemetry normalization & derived metrics.

Addresses:
- H-06: Single LEL divisor (20,000), single Safety Score formula, timestamp-based slope,
        and honest labeling ("Relative Gas Index" alongside estimated LPG ppm).
- M-08: Safe numeric/boolean coercion so null or malformed fields never raise TypeError.
"""
from typing import Any, Dict, Optional

LEL_DIVISOR_PPM = 20000.0  # Single consistent LPG ~2% LEL divisor across server, bridge, AI & UI
DEFAULT_BASELINE_ADC = 420
DEFAULT_THRESH_ON = 1500
DEFAULT_HYSTERESIS_ADC = 200
MIN_THRESH_ADC = 400
MAX_THRESH_ADC = 2500
HEAT_ALERT_ON_C = 45.0


def safe_int(val: Any, default: int = 0) -> int:
    if val is None or isinstance(val, bool):
        return default
    try:
        return int(round(float(val)))
    except (ValueError, TypeError):
        return default


def safe_float(val: Any, default: float = 0.0) -> float:
    if val is None or isinstance(val, bool):
        return default
    try:
        return float(val)
    except (ValueError, TypeError):
        return default


def safe_bool(val: Any, default: bool = False) -> bool:
    if val is None:
        return default
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        return val != 0
    if isinstance(val, str):
        return val.strip().lower() in ("1", "true", "yes", "on")
    return default


def compute_relative_gas_index(adc: int, baseline: int) -> int:
    """Honest uncalibrated relative gas index (0..1000+ above clean-air baseline)."""
    return max(0, adc - baseline)


def estimate_lpg_ppm(adc: int, baseline: int) -> int:
    """Rough uncalibrated LPG estimate derived from Relative Gas Index.
    Note: MQ sensors are logarithmic in Rs/R0; treat as indicative estimate unless calibrated with R0."""
    return int(round(compute_relative_gas_index(adc, baseline) * 1.45))


def estimate_lel_pct(ppm: int) -> float:
    return round(min(100.0, (max(0, ppm) / LEL_DIVISOR_PPM) * 100.0), 1)


def compute_slope(curr_gas: int, prev_gas: Optional[int], curr_ts: float, prev_ts: Optional[float]) -> float:
    """True timestamp-based rate of rise in ADC/s."""
    if prev_gas is None or prev_ts is None or prev_gas <= 0:
        return 0.0
    dt = curr_ts - prev_ts
    if dt <= 0.05:
        return 0.0
    return round((curr_gas - prev_gas) / dt, 1)


def compute_safety_score(
    gas: int,
    thresh: int,
    dht_ok: bool,
    temp_c: float,
    humidity: float,
    heat_alert: bool,
    ldr_health: str,
    light_state: str,
    alarm: bool,
    emergency: bool,
    fault: bool = False,
) -> int:
    """Unified multi-sensor composite safety score (0-100), identical across bridge, server & UI."""
    ratio = gas / max(1, thresh)
    score = int(round(100.0 - max(0.0, (ratio - 0.32) * 125.0)))
    if dht_ok:
        if heat_alert or temp_c >= HEAT_ALERT_ON_C:
            score = min(score, 15)
        elif temp_c >= 38.0:
            score -= 18
        elif temp_c >= 34.0:
            score -= 7
        if humidity >= 80.0:
            score -= 6
    if dht_ok and temp_c >= 36.0 and ratio >= 0.65:
        score -= 12
    if ldr_health == "OK" and light_state == "Dark" and ratio >= 0.65:
        score -= 6
    if fault:
        score = min(score, 45)
    if emergency or alarm or heat_alert:
        score = min(score, 18)
    return max(0, min(100, score))


def coerce_telemetry(raw: Dict[str, Any]) -> Dict[str, Any]:
    """Return a type-safe telemetry dictionary with unified derived metrics."""
    if not isinstance(raw, dict):
        return {}
    gas = safe_int(raw.get("gas", raw.get("adc")), 0)
    base = safe_int(raw.get("base", raw.get("baseline")), DEFAULT_BASELINE_ADC)
    thresh = safe_int(raw.get("thOn", raw.get("thresh")), DEFAULT_THRESH_ON)
    th_off = safe_int(raw.get("thOff"), max(300, thresh - DEFAULT_HYSTERESIS_ADC))
    gas_index = compute_relative_gas_index(gas, base)
    ppm = safe_int(raw.get("ppm"), estimate_lpg_ppm(gas, base))
    lel = estimate_lel_pct(ppm)
    temp_c = round(safe_float(raw.get("tempC"), 0.0), 1)
    humidity = round(safe_float(raw.get("humidity"), 0.0), 0)
    dht_ok = safe_bool(raw.get("dhtOk"), False)
    light_pct = safe_int(raw.get("lightPct"), 0)
    light_raw = safe_int(raw.get("lightRaw"), 0)
    light_state = str(raw.get("lightState") or "Dark")
    heat_alert = safe_bool(raw.get("heatAlert"), False)
    warming_up = safe_bool(raw.get("warmingUp", raw.get("warmup")), False)
    gas_health = str(raw.get("gasHealth") or ("GND_OPEN" if gas >= 4090 else ("DISCONNECTED" if gas <= 5 else "OK")))
    dht_health = str(raw.get("dhtHealth") or ("OK" if dht_ok else "DISCONNECTED"))
    ldr_health = str(raw.get("ldrHealth") or "OK")
    fault = safe_bool(raw.get("fault"), gas_health != "OK")
    # Trust firmware alarm, preAlarm & emergency flags (never override warmup/hysteresis)
    alarm = safe_bool(raw.get("alarm"), False)
    pre_alarm = safe_bool(raw.get("preAlarm", raw.get("pa")), False)
    emergency = safe_bool(raw.get("emergency"), False)
    slope = round(safe_float(raw.get("slope"), 0.0), 1)
    peak = safe_int(raw.get("peak"), gas)
    is_test = safe_bool(raw.get("test"), False) or str(raw.get("source") or "").strip().lower() == "demo sim"

    score = compute_safety_score(
        gas=gas,
        thresh=thresh,
        dht_ok=dht_ok,
        temp_c=temp_c,
        humidity=humidity,
        heat_alert=heat_alert,
        ldr_health=ldr_health,
        light_state=light_state,
        alarm=alarm,
        emergency=emergency,
        fault=fault,
    )

    out = dict(raw)
    out.update({
        "adc": gas,
        "gas": gas,
        "gasIndex": gas_index,
        "baseline": base,
        "base": base,
        "thresh": thresh,
        "thOn": thresh,
        "thOff": th_off,
        "ppm": ppm,
        "lel": lel,
        "slope": slope,
        "peak": peak,
        "safetyScore": score,
        "tempC": temp_c,
        "humidity": humidity,
        "dhtOk": dht_ok,
        "lightPct": light_pct,
        "lightRaw": light_raw,
        "lightState": light_state,
        "heatAlert": heat_alert,
        "warmingUp": warming_up,
        "gasHealth": gas_health,
        "dhtHealth": dht_health,
        "ldrHealth": ldr_health,
        "fault": fault,
        "alarm": alarm,
        "preAlarm": pre_alarm,
        "emergency": emergency,
        "test": is_test,
    })
    return out
