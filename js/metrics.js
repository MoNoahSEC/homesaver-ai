/* HomeSaver AI — Unified Client Metrics & BLE Packet Validation (H-06, M-05, M-11) */
(function (global) {
  "use strict";

  const LEL_DIVISOR_PPM = 20000;
  const HEAT_ALERT_ON_C = 45.0;

  function computeRelativeGasIndex(adc, baseline) {
    return Math.max(0, Math.round((Number(adc) || 0) - (Number(baseline) || 420)));
  }

  function estimateLpgPpm(adc, baseline) {
    return Math.round(computeRelativeGasIndex(adc, baseline) * 1.45);
  }

  function estimateLelPct(ppm) {
    return Number(Math.min(100, (Math.max(0, Number(ppm) || 0) / LEL_DIVISOR_PPM) * 100).toFixed(1));
  }

  function computeSafetyScore(params) {
    const gas = Number(params.gas) || 0;
    const thresh = Math.max(1, Number(params.thresh) || 1500);
    const ratio = gas / thresh;
    let score = Math.round(100 - Math.max(0, (ratio - 0.32) * 125));
    if (params.dhtOk) {
      if (params.heatAlert || Number(params.tempC) >= HEAT_ALERT_ON_C) score = Math.min(score, 15);
      else if (Number(params.tempC) >= 38) score -= 18;
      else if (Number(params.tempC) >= 34) score -= 7;
      if (Number(params.humidity) >= 80) score -= 6;
    }
    if (params.dhtOk && Number(params.tempC) >= 36 && ratio >= 0.65) score -= 12;
    if (params.ldrHealth === "OK" && params.lightState === "Dark" && ratio >= 0.65) score -= 6;
    if (params.fault) score = Math.min(score, 45);
    if (params.emergency || params.alarm || params.heatAlert) score = Math.min(score, 18);
    return Math.max(0, Math.min(100, score));
  }

  function parseCompleteTelemetryJson(raw) {
    const trimmed = String(raw || "").trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
      throw new Error("Truncated or incomplete telemetry packet (check BLE MTU)");
    }
    const obj = JSON.parse(trimmed);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      throw new Error("Telemetry payload must be a JSON object");
    }
    if (obj.gas === undefined && obj.adc === undefined && obj.a === undefined) {
      throw new Error("Missing gas reading in telemetry packet");
    }
    return obj;
  }

  global.HomeSaverMetrics = {
    LEL_DIVISOR_PPM,
    computeRelativeGasIndex,
    estimateLpgPpm,
    estimateLelPct,
    computeSafetyScore,
    parseCompleteTelemetryJson,
  };
})(window);
