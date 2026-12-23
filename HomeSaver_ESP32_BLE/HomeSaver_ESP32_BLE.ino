/*
 * HomeSaver AI - Hardened ESP32 Gas & High-Temperature Safety System
 * NOTE: Prototype / assistive monitor — NOT a certified life-safety device.
 *
 * Hardware Map (NodeMCU ESP-32S 38-Pin / ESP32 Dev Module):
 *   - MQ-2 / MQ-5 / MQ-6 Gas Sensor AO -> GPIO 34 (ADC1) via 10k / 20k voltage divider (max 3.33V)
 *   - DHT11 Temp & Humidity DATA       -> GPIO 14 (3V3 VCC, GND) [Built-in bit-bang, zero libraries]
 *   - LDR 4-Pin Ambient Light AO       -> GPIO 35 (ADC1, 3V3 VCC, GND)
 *   - 5V Relay Module IN (Exhaust Fan) -> GPIO 26 (RELAY_ACTIVE_LOW persisted in NVS)
 *   - SG90 Servo Motor (Window Shutter)-> GPIO 27 (LEDC 50Hz PWM, 0 deg Closed / 90 deg Open)
 *   - Active/Passive Buzzer (+)        -> GPIO 25 (Pure digitalWrite HIGH/LOW)
 *   - Built-in Status LED              -> GPIO 2
 *
 * Security & Safety Hardening Applied:
 *   - C-03: Fail-loud FAULT state (gas sensor fault & DHT11 timeout) with slow-beep pattern,
 *           latched heatAlert (never cleared on DHT failure), hardware esp_task_wdt watchdog.
 *   - C-04: NVS persistence for baseline/thOn/thOff, single HYSTERESIS_ADC=200, 60s stability
 *           & clean-air ceiling validation before accepting calibration, THRESH capped 400..2500.
 *   - C-05/C-06: BLE LE Secure Connections (passkey + encrypted command write) & firmware-level
 *           alarm interlocks requiring explicit CONFIRM: prefix during active alarms.
 *   - H-06: Firmware-computed rate-of-rise (slope in ADC/s).
 *   - M-01/M-02/M-04/M-05: Static char buffers + snprintf (zero String fragmentation),
 *           non-blocking sensor timers + vTaskDelay, <=160B BLE JSON with seq & thOff.
 */

#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>
#include <BLESecurity.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <esp_task_wdt.h>
#include <stdio.h>
#include <string.h>

// Optional local compile-time Wi-Fi defaults (gitignored wifi_secrets.h) or Dashboard Settings -> Save Wi-Fi to ESP32
#if defined(__has_include) && __has_include("wifi_secrets.h")
#include "wifi_secrets.h"
#endif
#ifndef DEFAULT_WIFI_SSID
#define DEFAULT_WIFI_SSID  ""
#endif
#ifndef DEFAULT_WIFI_PASS
#define DEFAULT_WIFI_PASS  ""
#endif
#ifndef DEFAULT_CLOUD_URL
#define DEFAULT_CLOUD_URL  ""
#endif
#ifndef ESP_DEVICE_KEY
#define ESP_DEVICE_KEY     "homesaver-esp32"
#endif

// -------- PIN CONFIGURATION --------
const int GAS_PIN    = 34;  // ADC1 pin (safe with BLE)
const int DHT_PIN    = 14;  // DHT11 DATA pin
const int LDR_PIN    = 35;  // ADC1 pin (LDR module AO, 3.3V)
const int RELAY_PIN  = 26;  // Relay IN for exhaust fan
const int SERVO_PIN  = 27;  // Servo motor signal (Window Shutter)
const int BUZZER_PIN = 25;  // Active Buzzer (+)
const int LED_PIN    = 2;   // On-board LED

// -------- SAFETY & CALIBRATION CONSTANTS (C-03, C-04) --------
const int HYSTERESIS_ADC          = 200;    // Single consistent hysteresis across all paths
const int THRESH_MIN              = 400;
const int THRESH_MAX              = 2500;   // Cap user thresholds so alarm cannot be disabled
const int CLEAN_AIR_MAX_ADC       = 1200;   // Refuse clean-air baseline above this ceiling
const int CAL_STABILITY_SPREAD    = 40;     // Max ADC spread across 60s stability window
const int CAL_WINDOW_SIZE         = 60;     // 60 samples at 1 Hz = 60 seconds
const unsigned long WARMUP_MS     = 20000;  // 20-second heater warm-up
const unsigned long DHT_FAULT_MS  = 60000;  // 60s without valid DHT -> equipment fault
const unsigned long GAS_FAULT_MS  = 3000;   // 3s sustained rail reading -> gas sensor fault
const unsigned long HEAT_CLEAR_MS = 30000;  // 30s valid cool temp before unlatching heatAlert
const unsigned long WDT_TIMEOUT_S = 10;     // 10s hardware task watchdog

const float HEAT_ALERT_ON_C  = 45.0f;
const float HEAT_ALERT_OFF_C = 42.0f;

// BLE Security Passkey (change before deployment if desired)
#define BLE_PASSKEY         384920

// -------- BLE UUIDs (Must match Dashboard app.js) --------
#define DEVICE_NAME         "HomeSaver-ESP32"
#define SERVICE_UUID        "4fafc201-1fb5-459e-8fcc-c5c9c331914b"
#define CHAR_TELEMETRY_UUID "beb5483e-36e1-4688-b7f5-ea07361b26a8"
#define CHAR_COMMAND_UUID   "1c95d5e3-d8f7-413a-bf3d-7a2e5d7be87e"

Preferences prefs;
bool relayActiveLow = true;
bool fanPinInitialized = false;
bool lastAppliedFanState = false;
bool lastAppliedRelayLow = true;

// Direct Wi-Fi -> Cloud Sync State (Power Bank autonomous mode)
static char wifiSsid[64] = DEFAULT_WIFI_SSID;
static char wifiPass[64] = DEFAULT_WIFI_PASS;
static char cloudUrl[160] = DEFAULT_CLOUD_URL;
unsigned long lastCloudSyncMs = 0;
unsigned long lastWifiAttemptMs = 0;
const unsigned long CLOUD_SYNC_MS = 2500;
const unsigned long WIFI_RETRY_MS = 15000;

// Thread-safe fixed-buffer BLE -> Loop command queue (zero dynamic String in ISR/callback)
portMUX_TYPE cmdMux = portMUX_INITIALIZER_UNLOCKED;
static char pendingBleCmdBuf[256] = {0};

const int WINDOW_CLOSED_ANGLE = 0;
const int WINDOW_OPEN_ANGLE   = 90;
const int SERVO_LEDC_CH       = 0;
portMUX_TYPE dhtMux = portMUX_INITIALIZER_UNLOCKED;

BLECharacteristic* pTelemetryChar = nullptr;
bool bleConnected = false;

// -------- SYSTEM STATE --------
int gasAdc = 0;
int prevSecGas = 0;
float gasSlope = 0.0f;
int baselineAdc = 420;
int thresholdOn = 1500;
int thresholdOff = 1300;
bool calValid = false;

// 60-second baseline stability ring buffer (C-04)
int calWindow[CAL_WINDOW_SIZE];
int calHead = 0;
int calCount = 0;

// DHT11 Climate State
float tempC = 0.0f;
float humidity = 0.0f;
bool dhtOk = false;
bool dhtEverOk = false;
int dhtFailStreak = 0;
unsigned long lastDhtRead = 0;
unsigned long lastValidDht = 0;
unsigned long heatSafeSince = 0;
const unsigned long DHT_INTERVAL_MS = 2500;

// LDR Ambient Light State
int lightRaw = 0;
int lightPct = 0;
const char* lightState = "Dark";

// Health Diagnostics (const char* avoids heap fragmentation)
const char* gasHealth = "OK";
const char* dhtHealth = "DISCONNECTED";
const char* ldrHealth = "OK";
unsigned long gasFaultSince = 0;
bool gasFault = false;
bool dhtFault = false;
bool faultActive = false;

// Safety & Actuator State
bool gasAlarm = false;
bool heatAlert = false;
bool preAlarm = false;
unsigned long preAlarmUntil = 0;
const float PRE_ALARM_SLOPE_ADC_S = 45.0f;
const unsigned long PRE_ALARM_HOLD_MS = 15000UL;
bool alarmActive = false;
bool emergencyMode = false;
const char* fanMode = "AUTO";     // "AUTO", "ON", "OFF"
bool fanState = false;
const char* windowMode = "AUTO";  // "AUTO", "OPEN", "CLOSE"
bool windowOpen = false;
int lastServoAngle = -1;
int customServoAngle = -1;
bool buzzerState = false;
bool buzzerToneActive = false;
bool buzzerForceOn = false;

// Non-blocking timers (M-02)
unsigned long bootTime = 0;
unsigned long lastGasSample = 0;
unsigned long lastLdrSample = 0;
unsigned long muteUntil = 0;
unsigned long lastBeepToggle = 0;
unsigned long lastNotify = 0;
uint32_t telemetrySeq = 0;

const unsigned long GAS_SAMPLE_MS = 150;
const unsigned long LDR_SAMPLE_MS = 500;

// Non-blocking Hardware Diagnostic Test State
enum HwTestMode {
  TEST_NONE = 0,
  TEST_SINGLE_BUZZER,
  TEST_SINGLE_FAN,
  TEST_SINGLE_SERVO,
  TEST_FULL_SEQ
};
HwTestMode activeTest = TEST_NONE;
unsigned long testStartMs = 0;

// -------- WATCHDOG HELPER (C-03, M-03) --------
void initWatchdog() {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  esp_task_wdt_config_t wdt_cfg = {
    .timeout_ms = WDT_TIMEOUT_S * 1000UL,
    .idle_core_mask = 0,
    .trigger_panic = true
  };
  esp_task_wdt_reconfigure(&wdt_cfg);
  esp_task_wdt_add(NULL);
#else
  esp_task_wdt_init(WDT_TIMEOUT_S, true);
  esp_task_wdt_add(NULL);
#endif
}

// -------- NVS PERSISTENCE (C-04) --------
void saveRelayPolarity() {
  prefs.begin("homesaver", false);
  prefs.putBool("relayLow", relayActiveLow);
  prefs.end();
}

void saveCalibration() {
  prefs.begin("homesaver", false);
  prefs.putBool("calValid", true);
  prefs.putUShort("base", (uint16_t)constrain(baselineAdc, 20, CLEAN_AIR_MAX_ADC));
  prefs.putUShort("thOn", (uint16_t)constrain(thresholdOn, THRESH_MIN, THRESH_MAX));
  prefs.putUShort("thOff", (uint16_t)constrain(thresholdOff, 300, THRESH_MAX - 100));
  prefs.end();
  calValid = true;
}

void saveWifiConfig() {
  prefs.begin("homesaver", false);
  prefs.putString("wSsid", wifiSsid);
  prefs.putString("wPass", wifiPass);
  prefs.putString("cUrl", cloudUrl);
  prefs.end();
}

void connectWifiIfConfigured() {
  if (wifiSsid[0] == '\0') return;
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(wifiSsid, wifiPass);
  lastWifiAttemptMs = millis();
  Serial.printf("[WIFI] Connecting to %s...\n", wifiSsid);
}

void loadPersistedConfig() {
  prefs.begin("homesaver", true);
  relayActiveLow = prefs.getBool("relayLow", true);
  calValid = prefs.getBool("calValid", false);
  if (calValid) {
    baselineAdc  = constrain((int)prefs.getUShort("base", 420), 20, CLEAN_AIR_MAX_ADC);
    thresholdOn  = constrain((int)prefs.getUShort("thOn", 1500), THRESH_MIN, THRESH_MAX);
    thresholdOff = max(300, thresholdOn - HYSTERESIS_ADC);
  }
  size_t sLen = prefs.getString("wSsid", wifiSsid, sizeof(wifiSsid));
  if (sLen == 0) strncpy(wifiSsid, DEFAULT_WIFI_SSID, sizeof(wifiSsid) - 1);
  size_t pLen = prefs.getString("wPass", wifiPass, sizeof(wifiPass));
  if (pLen == 0) strncpy(wifiPass, DEFAULT_WIFI_PASS, sizeof(wifiPass) - 1);
  size_t uLen = prefs.getString("cUrl", cloudUrl, sizeof(cloudUrl));
  if (uLen == 0 || strstr(cloudUrl, "localhost") != nullptr || strstr(cloudUrl, "127.0.0.1") != nullptr || strncmp(cloudUrl, "HTTPS://", 8) == 0) {
    strncpy(cloudUrl, DEFAULT_CLOUD_URL, sizeof(cloudUrl) - 1);
    cloudUrl[sizeof(cloudUrl) - 1] = '\0';
  }
  prefs.end();
}

// -------- SERVO LEDC (50Hz, Core 2.0.x & 3.x) --------
void initServo() {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcAttach(SERVO_PIN, 50, 16);
#else
  ledcSetup(SERVO_LEDC_CH, 50, 16);
  ledcAttachPin(SERVO_PIN, SERVO_LEDC_CH);
#endif
}

void writeServoAngle(int angle) {
  angle = constrain(angle, 0, 180);
  if (angle == lastServoAngle) return;
  lastServoAngle = angle;
  uint32_t pulseUs = map(angle, 0, 180, 500, 2400);
  uint32_t duty = (pulseUs * 65535UL) / 20000UL;
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcWrite(SERVO_PIN, duty);
#else
  ledcWrite(SERVO_LEDC_CH, duty);
#endif
}

// -------- BUZZER --------
void initBuzzer() {
  pinMode(BUZZER_PIN, OUTPUT);
  digitalWrite(BUZZER_PIN, LOW);
  buzzerToneActive = false;
}

void setBuzzerTone(bool on) {
  if (on == buzzerToneActive) return;
  buzzerToneActive = on;
  digitalWrite(BUZZER_PIN, on ? HIGH : LOW);
}

void applyWindow(bool open) {
  windowOpen = open;
  writeServoAngle(open ? WINDOW_OPEN_ANGLE : WINDOW_CLOSED_ANGLE);
}

void applyFan(bool on, bool force = false) {
  fanState = on;
  if (!force && fanPinInitialized && on == lastAppliedFanState && relayActiveLow == lastAppliedRelayLow) {
    return;
  }
  fanPinInitialized = true;
  lastAppliedFanState = on;
  lastAppliedRelayLow = relayActiveLow;

  if (relayActiveLow) {
    digitalWrite(RELAY_PIN, on ? LOW : HIGH);
    pinMode(RELAY_PIN, OUTPUT_OPEN_DRAIN);
    digitalWrite(RELAY_PIN, on ? LOW : HIGH);
  } else {
    pinMode(RELAY_PIN, OUTPUT);
    digitalWrite(RELAY_PIN, on ? HIGH : LOW);
  }
  Serial.printf("[RELAY] Fan=%s Polarity=%s\n", on ? "ON" : "OFF", relayActiveLow ? "ACTIVE_LOW" : "ACTIVE_HIGH");
}

// -------- BUILT-IN BIT-BANG DHT11 READER --------
bool readDht11Raw(float &outTemp, float &outHum) {
  uint8_t data[5] = {0, 0, 0, 0, 0};

  pinMode(DHT_PIN, OUTPUT);
  digitalWrite(DHT_PIN, LOW);
  vTaskDelay(pdMS_TO_TICKS(20));
  digitalWrite(DHT_PIN, HIGH);
  delayMicroseconds(40);
  pinMode(DHT_PIN, INPUT_PULLUP);

  portENTER_CRITICAL(&dhtMux);

  unsigned long t = micros();
  while (digitalRead(DHT_PIN) == HIGH) {
    if (micros() - t > 200) { portEXIT_CRITICAL(&dhtMux); return false; }
  }
  t = micros();
  while (digitalRead(DHT_PIN) == LOW) {
    if (micros() - t > 200) { portEXIT_CRITICAL(&dhtMux); return false; }
  }
  t = micros();
  while (digitalRead(DHT_PIN) == HIGH) {
    if (micros() - t > 200) { portEXIT_CRITICAL(&dhtMux); return false; }
  }

  for (int i = 0; i < 40; i++) {
    t = micros();
    while (digitalRead(DHT_PIN) == LOW) {
      if (micros() - t > 160) { portEXIT_CRITICAL(&dhtMux); return false; }
    }
    unsigned long highStart = micros();
    while (digitalRead(DHT_PIN) == HIGH) {
      if (micros() - highStart > 180) { portEXIT_CRITICAL(&dhtMux); return false; }
    }
    unsigned long highDur = micros() - highStart;
    data[i / 8] <<= 1;
    if (highDur > 45) {
      data[i / 8] |= 1;
    }
  }

  portEXIT_CRITICAL(&dhtMux);

  uint8_t checksum = (uint8_t)((data[0] + data[1] + data[2] + data[3]) & 0xFF);
  if (checksum != data[4]) return false;

  float humVal = (float)data[0] + ((float)data[1] * 0.1f);
  float tempVal = (float)data[2] + ((float)data[3] * 0.1f);
  if (humVal < 0.0f || humVal > 100.0f || tempVal < -10.0f || tempVal > 85.0f) return false;

  outHum = humVal;
  outTemp = tempVal;
  return true;
}

void updateDht11(unsigned long now) {
  if (lastDhtRead != 0 && (now - lastDhtRead) < DHT_INTERVAL_MS) return;
  lastDhtRead = now;

  float t = 0.0f, h = 0.0f;
  if (readDht11Raw(t, h)) {
    tempC = t;
    humidity = h;
    dhtOk = true;
    dhtEverOk = true;
    lastValidDht = now;
    dhtFailStreak = 0;
    dhtHealth = "OK";
  } else {
    dhtFailStreak++;
    if (dhtFailStreak >= 2 || !dhtOk) {
      dhtOk = false;
      dhtHealth = (dhtEverOk && (now - lastValidDht > DHT_FAULT_MS)) ? "FAULT" : "DISCONNECTED";
    }
  }
}

// -------- NON-BLOCKING SENSOR FILTERS (M-02) --------
int readGasFast() {
  long sum = 0;
  for (int i = 0; i < 4; i++) {
    sum += analogRead(GAS_PIN);
    delayMicroseconds(200);
  }
  return (int)(sum / 4);
}

int readLdrFast() {
  long sum = 0;
  for (int i = 0; i < 4; i++) {
    sum += analogRead(LDR_PIN);
    delayMicroseconds(100);
  }
  return (int)(sum / 4);
}

void updateLdr() {
  lightRaw = readLdrFast();
  int pct = map(4095 - lightRaw, 0, 4095, 0, 100);
  lightPct = constrain(pct, 0, 100);

  if (lightPct >= 65) lightState = "Bright";
  else if (lightPct >= 25) lightState = "Dim";
  else lightState = "Dark";

  ldrHealth = (lightRaw <= 2 || lightRaw >= 4093) ? "DISCONNECTED" : "OK";
}

bool isBaselineStable() {
  if (calCount < CAL_WINDOW_SIZE) return false;
  int mn = 4095, mx = 0;
  for (int i = 0; i < CAL_WINDOW_SIZE; i++) {
    if (calWindow[i] < mn) mn = calWindow[i];
    if (calWindow[i] > mx) mx = calWindow[i];
  }
  return (mx - mn) <= CAL_STABILITY_SPREAD && gasAdc > 20 && gasAdc < CLEAN_AIR_MAX_ADC;
}

int estimatePPM(int adc) {
  int delta = max(0, adc - baselineAdc);
  return (int)(delta * 1.45f);
}

// -------- HARDENED COMMAND PROCESSOR WITH INTERLOCKS (C-04, C-05, C-06) --------
void processCommand(const char* rawCmd) {
  // Handle case-sensitive Wi-Fi credential update: WIFI:ssid|pass|url
  if (strncmp(rawCmd, "WIFI:", 5) == 0 || strncmp(rawCmd, "wifi:", 5) == 0) {
    char wbuf[240];
    strncpy(wbuf, rawCmd + 5, sizeof(wbuf) - 1);
    wbuf[sizeof(wbuf) - 1] = '\0';
    int wlen = (int)strlen(wbuf);
    while (wlen > 0 && (wbuf[wlen - 1] == '\r' || wbuf[wlen - 1] == '\n' || wbuf[wlen - 1] == ' ')) wbuf[--wlen] = '\0';
    char* p1 = strchr(wbuf, '|');
    if (p1) {
      *p1 = '\0';
      char* p2 = strchr(p1 + 1, '|');
      if (p2) *p2 = '\0';
      strncpy(wifiSsid, wbuf, sizeof(wifiSsid) - 1); wifiSsid[sizeof(wifiSsid) - 1] = '\0';
      strncpy(wifiPass, p1 + 1, sizeof(wifiPass) - 1); wifiPass[sizeof(wifiPass) - 1] = '\0';
      if (p2 && *(p2 + 1) != '\0') {
        strncpy(cloudUrl, p2 + 1, sizeof(cloudUrl) - 1); cloudUrl[sizeof(cloudUrl) - 1] = '\0';
      }
      saveWifiConfig();
      WiFi.disconnect(true);
      delay(50);
      connectWifiIfConfigured();
      Serial.printf("[WIFI] Saved SSID=%s Cloud=%s\n", wifiSsid, cloudUrl);
    }
    return;
  }

  char buf[64];
  strncpy(buf, rawCmd, sizeof(buf) - 1);
  buf[sizeof(buf) - 1] = '\0';

  // Trim & uppercase in-place
  char* start = buf;
  while (*start == ' ' || *start == '\t' || *start == '\r' || *start == '\n') start++;
  int len = (int)strlen(start);
  while (len > 0 && (start[len - 1] == ' ' || start[len - 1] == '\t' || start[len - 1] == '\r' || start[len - 1] == '\n')) {
    start[--len] = '\0';
  }
  if (len == 0) return;
  for (int i = 0; i < len; i++) {
    if (start[i] >= 'a' && start[i] <= 'z') start[i] -= 32;
  }

  bool confirmed = false;
  if (strncmp(start, "CONFIRM:", 8) == 0) {
    confirmed = true;
    start += 8;
  }

  Serial.printf("[CMD] %s%s\n", confirmed ? "CONFIRM:" : "", start);
  bool inAlarm = (alarmActive || emergencyMode);

  // Safe commands always permitted
  if (strcmp(start, "FAN:ON") == 0) {
    fanMode = "ON";
  } else if (strcmp(start, "FAN:AUTO") == 0) {
    if (!inAlarm || confirmed) {
      emergencyMode = false;
      fanMode = "AUTO";
    }
  } else if (strcmp(start, "WINDOW:OPEN") == 0) {
    customServoAngle = -1;
    windowMode = "OPEN";
  } else if (strncmp(start, "SERVO:", 6) == 0) {
    int reqAngle = constrain(atoi(start + 6), 0, 180);
    if (!inAlarm || confirmed || reqAngle >= WINDOW_OPEN_ANGLE) {
      customServoAngle = reqAngle;
      windowMode = "CUSTOM";
      writeServoAngle(customServoAngle);
      windowOpen = (customServoAngle > 15);
    }
  } else if (strcmp(start, "WINDOW:AUTO") == 0) {
    if (!inAlarm || confirmed) {
      emergencyMode = false;
      customServoAngle = -1;
      windowMode = "AUTO";
    }
  } else if (strcmp(start, "RELAY:FLIP") == 0) {
    relayActiveLow = !relayActiveLow;
    saveRelayPolarity();
    applyFan(fanState, true);
  } else if (strcmp(start, "RELAY:LOW") == 0) {
    relayActiveLow = true;
    saveRelayPolarity();
    applyFan(fanState, true);
  } else if (strcmp(start, "RELAY:HIGH") == 0) {
    relayActiveLow = false;
    saveRelayPolarity();
    applyFan(fanState, true);
  } else if (strcmp(start, "BUZZER:MUTE") == 0 || strcmp(start, "MUTE") == 0) {
    buzzerForceOn = false;
    if (activeTest == TEST_SINGLE_BUZZER) activeTest = TEST_NONE;
    muteUntil = millis() + 30000UL;
    setBuzzerTone(false);
    buzzerState = false;
  } else if (strcmp(start, "ACK_ALARM") == 0) {
    muteUntil = millis() + 30000UL;
    setBuzzerTone(false);
    buzzerState = false;
    // Allow human acknowledgement to unlatch heatAlert if DHT is currently cool or disconnected
    if (heatAlert && (!dhtOk || tempC <= HEAT_ALERT_OFF_C)) {
      heatAlert = false;
    }
  } else if (strcmp(start, "BUZZER:TEST") == 0 || strcmp(start, "TEST_BEEP") == 0 || strcmp(start, "TEST_BUZZER") == 0) {
    muteUntil = 0;
    activeTest = TEST_SINGLE_BUZZER;
    testStartMs = millis();
  } else if (strcmp(start, "TEST_FAN") == 0) {
    activeTest = TEST_SINGLE_FAN;
    testStartMs = millis();
  } else if (strcmp(start, "TEST_SERVO") == 0) {
    activeTest = TEST_SINGLE_SERVO;
    testStartMs = millis();
  } else if (strcmp(start, "HARDWARE_TEST") == 0) {
    muteUntil = 0;
    activeTest = TEST_FULL_SEQ;
    testStartMs = millis();
  } else if (strcmp(start, "EMERGENCY:ON") == 0 || strcmp(start, "EMERGENCY") == 0) {
    emergencyMode = true;
    muteUntil = 0;
    fanMode = "ON";
    windowMode = "OPEN";
  }
  // Guarded commands: blocked during active alarm unless explicit CONFIRM: prefix
  else if (strcmp(start, "FAN:OFF") == 0) {
    if (inAlarm && !confirmed) { Serial.println("[INTERLOCK] Refused FAN:OFF during alarm"); return; }
    emergencyMode = false;
    fanMode = "OFF";
  } else if (strcmp(start, "WINDOW:CLOSE") == 0) {
    if (inAlarm && !confirmed) { Serial.println("[INTERLOCK] Refused WINDOW:CLOSE during alarm"); return; }
    emergencyMode = false;
    windowMode = "CLOSE";
  } else if (strcmp(start, "BUZZER:ON") == 0) {
    muteUntil = 0;
    buzzerForceOn = true;
  } else if (strcmp(start, "BUZZER:OFF") == 0) {
    // Always clear manual buzzerForceOn & test beep; only interlock real gas/heat alarm
    buzzerForceOn = false;
    if (activeTest == TEST_SINGLE_BUZZER) activeTest = TEST_NONE;
    if (inAlarm && !confirmed) { Serial.println("[INTERLOCK] Refused BUZZER:OFF during alarm"); return; }
    if (faultActive) muteUntil = millis() + 30000UL;
    setBuzzerTone(false);
    buzzerState = false;
  } else if (strcmp(start, "EMERGENCY:OFF") == 0) {
    if (inAlarm && !confirmed) { Serial.println("[INTERLOCK] Refused EMERGENCY:OFF during alarm"); return; }
    emergencyMode = false;
    buzzerForceOn = false;
    fanMode = "AUTO";
    windowMode = "AUTO";
  } else if (strcmp(start, "RESET") == 0) {
    if (inAlarm && !confirmed) { Serial.println("[INTERLOCK] Refused RESET during alarm"); return; }
    emergencyMode = false;
    buzzerForceOn = false;
    gasAlarm = false;
    heatAlert = false;
    alarmActive = false;
    activeTest = TEST_NONE;
    fanMode = "AUTO";
    windowMode = "AUTO";
    muteUntil = 0;
  } else if (strcmp(start, "CALIBRATE") == 0) {
    bool warmingUp = (millis() - bootTime) < WARMUP_MS;
    if (inAlarm || warmingUp || !isBaselineStable()) {
      Serial.println("[CAL] Refused CALIBRATE (alarm active, warming up, or unstable reading)");
      return;
    }
    baselineAdc = gasAdc;
    thresholdOn = constrain(baselineAdc + 550, THRESH_MIN, THRESH_MAX);
    thresholdOff = max(300, thresholdOn - HYSTERESIS_ADC);
    saveCalibration();
    Serial.printf("[CAL] Saved baseline=%d thOn=%d thOff=%d\n", baselineAdc, thresholdOn, thresholdOff);
  } else if (strncmp(start, "THRESH:", 7) == 0) {
    if (inAlarm) {
      Serial.println("[INTERLOCK] Refused THRESH change during alarm");
      return;
    }
    int val = atoi(start + 7);
    if (val >= THRESH_MIN && val <= THRESH_MAX) {
      thresholdOn = val;
      thresholdOff = max(300, thresholdOn - HYSTERESIS_ADC);
      saveCalibration();
      Serial.printf("[THRESH] Saved thOn=%d thOff=%d\n", thresholdOn, thresholdOff);
    } else {
      Serial.printf("[THRESH] Rejected out-of-range value %d (allowed %d..%d)\n", val, THRESH_MIN, THRESH_MAX);
      return;
    }
  } else {
    Serial.printf("[CMD] Unknown command rejected: %s\n", start);
    return;
  }

  lastNotify = 0;
}

// -------- BLE SECURITY & CALLBACKS (C-06) --------
class HomeSaverSecurityCallbacks : public BLESecurityCallbacks {
  uint32_t onPassKeyRequest() override {
    Serial.printf("[BLE SEC] Passkey requested: %06u\n", (unsigned)BLE_PASSKEY);
    return BLE_PASSKEY;
  }
  void onPassKeyNotify(uint32_t pass_key) override {
    Serial.printf("[BLE SEC] Pairing Passkey: %06u\n", (unsigned)pass_key);
  }
  bool onConfirmPIN(uint32_t pass_key) override {
    return pass_key == BLE_PASSKEY;
  }
  bool onSecurityRequest() override {
    return true;
  }
  void onAuthenticationComplete(esp_ble_auth_cmpl_t cmpl) override {
    Serial.printf("[BLE SEC] Auth %s\n", cmpl.success ? "SUCCESS" : "FAILED");
  }
};

class ServerCallbacks : public BLEServerCallbacks {
  void onConnect(BLEServer* pServer) override {
    bleConnected = true;
    Serial.println("[BLE] Dashboard connected");
  }
  void onDisconnect(BLEServer* pServer) override {
    bleConnected = false;
    Serial.println("[BLE] Dashboard disconnected - restarting advertising");
    pServer->getAdvertising()->start();
  }
};

class CommandCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic* pCharacteristic) override {
    const char* raw = pCharacteristic->getValue().c_str();
    if (!raw || raw[0] == '\0') return;
    portENTER_CRITICAL(&cmdMux);
    size_t curLen = strlen(pendingBleCmdBuf);
    size_t addLen = strlen(raw);
    if (curLen + addLen + 2 < sizeof(pendingBleCmdBuf)) {
      if (curLen > 0) pendingBleCmdBuf[curLen++] = '\n';
      memcpy(pendingBleCmdBuf + curLen, raw, addLen + 1);
    }
    portEXIT_CRITICAL(&cmdMux);
  }
};

void setup() {
  Serial.begin(115200);
  Serial.setTimeout(40);
  bootTime = millis();

  pinMode(GAS_PIN, INPUT);
  pinMode(LDR_PIN, INPUT);
  pinMode(DHT_PIN, INPUT_PULLUP);
  pinMode(LED_PIN, OUTPUT);

  loadPersistedConfig();
  initWatchdog();

  applyFan(false, true);
  initServo();
  applyWindow(false);
  initBuzzer();
  digitalWrite(LED_PIN, LOW);

  // Brief startup beep confirming buzzer
  setBuzzerTone(true);
  vTaskDelay(pdMS_TO_TICKS(200));
  setBuzzerTone(false);

  // BLE with LE Secure Connections + Passkey + Encrypted Command Write (C-06)
  BLEDevice::init(DEVICE_NAME);
  BLEDevice::setMTU(517);
  BLEDevice::setEncryptionLevel(ESP_BLE_SEC_ENCRYPT_MITM);
  BLEDevice::setSecurityCallbacks(new HomeSaverSecurityCallbacks());

  BLESecurity* pSecurity = new BLESecurity();
  pSecurity->setStaticPIN(BLE_PASSKEY);
  pSecurity->setAuthenticationMode(ESP_LE_AUTH_REQ_SC_MITM_BOND);
  pSecurity->setCapability(ESP_IO_CAP_OUT);
  pSecurity->setInitEncryptionKey(ESP_BLE_ENC_KEY_MASK | ESP_BLE_ID_KEY_MASK);

  BLEServer* pServer = BLEDevice::createServer();
  pServer->setCallbacks(new ServerCallbacks());

  BLEService* pService = pServer->createService(SERVICE_UUID);

  pTelemetryChar = pService->createCharacteristic(
    CHAR_TELEMETRY_UUID,
    BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_NOTIFY
  );
  pTelemetryChar->addDescriptor(new BLE2902());

  BLECharacteristic* pCommandChar = pService->createCharacteristic(
    CHAR_COMMAND_UUID,
    BLECharacteristic::PROPERTY_WRITE | BLECharacteristic::PROPERTY_WRITE_NR
  );
  pCommandChar->setAccessPermissions(ESP_GATT_PERM_WRITE_ENC_MITM);
  pCommandChar->setCallbacks(new CommandCallbacks());

  pService->start();
  BLEAdvertising* pAdvertising = BLEDevice::getAdvertising();
  pAdvertising->addServiceUUID(SERVICE_UUID);
  pAdvertising->setScanResponse(true);
  pAdvertising->start();
  connectWifiIfConfigured();

  Serial.printf("HomeSaver-ESP32 Hardened Ready! (calValid=%d base=%d thOn=%d thOff=%d BLE_PIN=%06u WiFi=%s)\n",
                calValid ? 1 : 0, baselineAdc, thresholdOn, thresholdOff, (unsigned)BLE_PASSKEY, wifiSsid[0] ? wifiSsid : "UNSET");
}

void syncTelemetryToCloud(const char* jsonPayload) {
  if (wifiSsid[0] == '\0' || cloudUrl[0] == '\0') return;
  unsigned long now = millis();
  static bool wifiLoggedConnected = false;
  if (WiFi.status() != WL_CONNECTED) {
    wifiLoggedConnected = false;
    if (now - lastWifiAttemptMs >= WIFI_RETRY_MS) connectWifiIfConfigured();
    return;
  }
  if (!wifiLoggedConnected) {
    wifiLoggedConnected = true;
    Serial.printf("[WIFI] Connected! IP=%s -> %s\n", WiFi.localIP().toString().c_str(), cloudUrl);
  }
  if (now - lastCloudSyncMs < CLOUD_SYNC_MS) return;
  lastCloudSyncMs = now;

  esp_task_wdt_reset();
  WiFiClientSecure client;
  client.setInsecure();
  client.setHandshakeTimeout(5);
  HTTPClient http;
  http.setTimeout(5000);
  http.setFollowRedirects(HTTPC_STRICT_FOLLOW_REDIRECTS);
  if (http.begin(client, cloudUrl)) {
    http.addHeader("Content-Type", "application/json");
    http.addHeader("X-ESP-Key", ESP_DEVICE_KEY);
    int code = http.POST((uint8_t*)jsonPayload, strlen(jsonPayload));
    if (code == 200) {
      String resp = http.getString();
      int idx = resp.indexOf("\"commands\"");
      if (idx >= 0) {
        int startArr = resp.indexOf('[', idx);
        int endArr = resp.indexOf(']', startArr);
        if (startArr >= 0 && endArr > startArr + 1) {
          String arr = resp.substring(startArr + 1, endArr);
          int pos = 0;
          while (pos < (int)arr.length()) {
            int q1 = arr.indexOf('"', pos);
            if (q1 < 0) break;
            int q2 = arr.indexOf('"', q1 + 1);
            if (q2 < 0) break;
            String c = arr.substring(q1 + 1, q2);
            processCommand(c.c_str());
            pos = q2 + 1;
          }
        }
      }
    } else {
      Serial.printf("[CLOUD] POST %s failed: HTTP %d\n", cloudUrl, code);
    }
    http.end();
  }
  esp_task_wdt_reset();
}

bool evalTripleBeepPattern(unsigned long elapsed) {
  if (elapsed < 220) return true;
  if (elapsed < 360) return false;
  if (elapsed < 580) return true;
  if (elapsed < 720) return false;
  if (elapsed < 940) return true;
  return false;
}

void loop() {
  esp_task_wdt_reset();
  unsigned long now = millis();

  // 0. Drain queued BLE commands safely on Core 1
  static char bleLocalBuf[192];
  bleLocalBuf[0] = '\0';
  portENTER_CRITICAL(&cmdMux);
  if (pendingBleCmdBuf[0] != '\0') {
    strncpy(bleLocalBuf, pendingBleCmdBuf, sizeof(bleLocalBuf) - 1);
    bleLocalBuf[sizeof(bleLocalBuf) - 1] = '\0';
    pendingBleCmdBuf[0] = '\0';
  }
  portEXIT_CRITICAL(&cmdMux);

  if (bleLocalBuf[0] != '\0') {
    char* saveptr = nullptr;
    char* tok = strtok_r(bleLocalBuf, "\n", &saveptr);
    while (tok != nullptr) {
      processCommand(tok);
      tok = strtok_r(nullptr, "\n", &saveptr);
    }
  }

  // Drain USB serial commands using static buffer (zero String alloc)
  static char serLine[64];
  static size_t serPos = 0;
  while (Serial.available()) {
    char ch = (char)Serial.read();
    if (ch == '\n' || ch == '\r') {
      if (serPos > 0) {
        serLine[serPos] = '\0';
        processCommand(serLine);
        serPos = 0;
      }
    } else if (serPos < sizeof(serLine) - 1) {
      serLine[serPos++] = ch;
    }
  }

  // 1. Non-blocking Sensor Sampling (M-02)
  if (now - lastGasSample >= GAS_SAMPLE_MS) {
    lastGasSample = now;
    gasAdc = readGasFast();
  }
  updateDht11(now);
  if (now - lastLdrSample >= LDR_SAMPLE_MS) {
    lastLdrSample = now;
    updateLdr();
  }

  // Gas Wiring Health & Fail-Loud Fault Detection (C-03)
  bool rawGasFault = (gasAdc >= 4090 || gasAdc <= 5);
  if (gasAdc >= 4090) gasHealth = "GND_OPEN";
  else if (gasAdc <= 5) gasHealth = "DISCONNECTED";
  else gasHealth = "OK";

  if (rawGasFault) {
    if (gasFaultSince == 0) gasFaultSince = now;
    if (now - gasFaultSince >= GAS_FAULT_MS) gasFault = true;
  } else {
    gasFaultSince = 0;
    gasFault = false;
  }

  dhtFault = (dhtEverOk && (now - lastValidDht > DHT_FAULT_MS));
  faultActive = gasFault || dhtFault;

  bool warmingUp = (now - bootTime) < WARMUP_MS;

  // 2. Hysteresis Safety Logic (Gas + Latched High-Temperature Warning) (C-03, C-04)
  if (!warmingUp && !gasFault) {
    if (!gasAlarm && gasAdc >= thresholdOn) {
      gasAlarm = true;
    } else if (gasAlarm && gasAdc <= thresholdOff) {
      gasAlarm = false;
    }
  }

  // Latch heatAlert: NEVER clear heatAlert simply because DHT11 stopped responding!
  if (dhtOk) {
    if (!heatAlert && tempC >= HEAT_ALERT_ON_C) {
      heatAlert = true;
      heatSafeSince = 0;
    } else if (heatAlert && tempC <= HEAT_ALERT_OFF_C) {
      if (heatSafeSince == 0) heatSafeSince = now;
      if (now - heatSafeSince >= HEAT_CLEAR_MS) {
        heatAlert = false;
        heatSafeSince = 0;
      }
    } else {
      heatSafeSince = 0;
    }
  }

  alarmActive = gasAlarm || heatAlert;

  // Predictive Rate-of-Rise Pre-Alarm: proactively ventilate before threshold breach
  if (!warmingUp && !gasFault && !alarmActive && gasSlope >= PRE_ALARM_SLOPE_ADC_S && gasAdc >= (baselineAdc + 250)) {
    preAlarmUntil = now + PRE_ALARM_HOLD_MS;
  }
  preAlarm = (!warmingUp && !gasFault && !alarmActive && now < preAlarmUntil);

  // 3. Actuator Decisions
  bool shouldFanRun = false;
  if (emergencyMode || strcmp(fanMode, "ON") == 0) shouldFanRun = true;
  else if (strcmp(fanMode, "OFF") == 0) shouldFanRun = false;
  else shouldFanRun = (alarmActive || preAlarm);

  bool shouldWindowOpen = false;
  if (emergencyMode || strcmp(windowMode, "OPEN") == 0) shouldWindowOpen = true;
  else if (strcmp(windowMode, "CLOSE") == 0) shouldWindowOpen = false;
  else shouldWindowOpen = (alarmActive || preAlarm || shouldFanRun);

  bool isMuted = now < muteUntil;
  bool shouldBuzz = false;
  if ((alarmActive || emergencyMode || buzzerForceOn) && !isMuted) {
    // Rapid urgent alarm beep (260ms)
    if (now - lastBeepToggle >= 260) {
      lastBeepToggle = now;
      buzzerState = !buzzerState;
    }
    shouldBuzz = buzzerState;
  } else if (faultActive && !isMuted) {
    // Distinct fail-loud slow fault beep: 150ms ON every 2000ms (C-03)
    shouldBuzz = ((now % 2000UL) < 150UL);
    buzzerState = shouldBuzz;
  } else {
    buzzerState = false;
    shouldBuzz = false;
  }

  // 4. Non-Blocking Hardware Diagnostic Test Overrides
  if (activeTest != TEST_NONE) {
    unsigned long elapsed = now - testStartMs;
    if (activeTest == TEST_SINGLE_BUZZER) {
      if (elapsed < 1050) { shouldBuzz = evalTripleBeepPattern(elapsed); buzzerState = shouldBuzz; }
      else activeTest = TEST_NONE;
    } else if (activeTest == TEST_SINGLE_FAN) {
      if (elapsed < 2000) shouldFanRun = true;
      else activeTest = TEST_NONE;
    } else if (activeTest == TEST_SINGLE_SERVO) {
      if (elapsed < 1500) shouldWindowOpen = true;
      else if (elapsed < 2300) shouldWindowOpen = false;
      else activeTest = TEST_NONE;
    } else if (activeTest == TEST_FULL_SEQ) {
      if (elapsed < 1100) { shouldBuzz = evalTripleBeepPattern(elapsed); buzzerState = shouldBuzz; }
      else if (elapsed < 3100) { shouldBuzz = false; buzzerState = false; shouldFanRun = true; }
      else if (elapsed < 4600) shouldWindowOpen = true;
      else if (elapsed < 5400) shouldWindowOpen = false;
      else activeTest = TEST_NONE;
    }
  }

  if (customServoAngle >= 0 && !alarmActive && !emergencyMode && activeTest == TEST_NONE) {
    writeServoAngle(customServoAngle);
    windowOpen = (customServoAngle > 15);
  } else {
    applyWindow(shouldWindowOpen);
  }
  applyFan(shouldFanRun);
  setBuzzerTone(shouldBuzz);
  digitalWrite(LED_PIN, (alarmActive || emergencyMode || faultActive || activeTest != TEST_NONE) ? HIGH : LOW);

  // 5. 1 Hz Telemetry, Slope & Stability Calibration Window (M-01, M-04, M-05, H-06)
  if (now - lastNotify >= 1000) {
    lastNotify = now;
    telemetrySeq++;

    gasSlope = (prevSecGas > 0) ? (float)(gasAdc - prevSecGas) : 0.0f;
    prevSecGas = gasAdc;

    // Record 1 Hz sample into 60s stability ring buffer
    calWindow[calHead] = gasAdc;
    calHead = (calHead + 1) % CAL_WINDOW_SIZE;
    if (calCount < CAL_WINDOW_SIZE) calCount++;

    // Auto-calibrate ONLY if no NVS calibration exists AND 60s clean-air stability is met (C-04)
    if (!calValid && !warmingUp && !gasFault && isBaselineStable()) {
      baselineAdc = gasAdc;
      thresholdOn = constrain(baselineAdc + 550, THRESH_MIN, THRESH_MAX);
      thresholdOff = max(300, thresholdOn - HYSTERESIS_ADC);
      saveCalibration();
      Serial.printf("[CAL] Auto-calibrated & saved: base=%d thOn=%d thOff=%d\n", baselineAdc, thresholdOn, thresholdOff);
    }

    int ppm = estimatePPM(gasAdc);
    static char usbBuf[672];
    snprintf(
      usbBuf, sizeof(usbBuf),
      "{\"seq\":%lu,\"adc\":%d,\"gas\":%d,\"ppm\":%d,\"slope\":%.1f,"
      "\"baseline\":%d,\"base\":%d,\"thresh\":%d,\"thOn\":%d,\"thOff\":%d,"
      "\"alarm\":%d,\"preAlarm\":%d,\"emergency\":%d,\"fault\":%d,"
      "\"fan\":%d,\"fanMode\":\"%s\",\"relayLow\":%s,"
      "\"window\":%d,\"windowMode\":\"%s\",\"buzzer\":%d,\"muted\":%d,"
      "\"tempC\":%.1f,\"humidity\":%.0f,\"dhtOk\":%s,"
      "\"lightPct\":%d,\"lightState\":\"%s\",\"lightRaw\":%d,"
      "\"heatAlert\":%s,\"warmingUp\":%s,\"warmup\":%d,"
      "\"gasHealth\":\"%s\",\"dhtHealth\":\"%s\",\"ldrHealth\":\"%s\",\"uptime\":%lu}",
      (unsigned long)telemetrySeq, gasAdc, gasAdc, ppm, gasSlope,
      baselineAdc, baselineAdc, thresholdOn, thresholdOn, thresholdOff,
      alarmActive ? 1 : 0, preAlarm ? 1 : 0, emergencyMode ? 1 : 0, faultActive ? 1 : 0,
      fanState ? 1 : 0, fanMode, relayActiveLow ? "true" : "false",
      windowOpen ? 1 : 0, windowMode, (buzzerForceOn || buzzerState) ? 1 : 0, isMuted ? 1 : 0,
      dhtOk ? tempC : 0.0f, dhtOk ? humidity : 0.0f, dhtOk ? "true" : "false",
      lightPct, lightState, lightRaw,
      heatAlert ? "true" : "false", warmingUp ? "true" : "false", warmingUp ? 1 : 0,
      gasHealth, dhtHealth, ldrHealth, (unsigned long)(now / 1000UL)
    );
    Serial.println(usbBuf);
    syncTelemetryToCloud(usbBuf);

    if (bleConnected) {
      char fm = (strcmp(fanMode, "ON") == 0) ? '1' : (strcmp(fanMode, "OFF") == 0 ? '0' : 'A');
      char wm = (strcmp(windowMode, "OPEN") == 0) ? '1' : (strcmp(windowMode, "CLOSE") == 0 ? '0' : 'A');
      int gh = (strcmp(gasHealth, "GND_OPEN") == 0) ? 1 : (strcmp(gasHealth, "DISCONNECTED") == 0 ? 2 : 0);
      int dh = (strcmp(dhtHealth, "OK") == 0) ? 0 : (strcmp(dhtHealth, "FAULT") == 0 ? 2 : 1);
      int lh = (strcmp(ldrHealth, "OK") == 0) ? 0 : 1;

      // Compact BLE JSON strictly <= 170 bytes with sequence number (sq), thOff (to) & preAlarm (pa)
      static char bleBuf[192];
      int n = snprintf(
        bleBuf, sizeof(bleBuf),
        "{\"sq\":%lu,\"a\":%d,\"b\":%d,\"t\":%d,\"to\":%d,\"sl\":%d,"
        "\"al\":%d,\"pa\":%d,\"em\":%d,\"fl\":%d,\"f\":%d,\"fm\":\"%c\",\"rl\":%d,"
        "\"w\":%d,\"wm\":\"%c\",\"bz\":%d,\"m\":%d,"
        "\"tc\":%.1f,\"h\":%d,\"do\":%d,\"lp\":%d,\"ha\":%d,\"wu\":%d,\"gh\":%d,\"dh\":%d,\"lh\":%d}",
        (unsigned long)(telemetrySeq % 100000UL), gasAdc, baselineAdc, thresholdOn, thresholdOff, (int)gasSlope,
        alarmActive ? 1 : 0, preAlarm ? 1 : 0, emergencyMode ? 1 : 0, faultActive ? 1 : 0,
        fanState ? 1 : 0, fm, relayActiveLow ? 1 : 0,
        windowOpen ? 1 : 0, wm, buzzerState ? 1 : 0, isMuted ? 1 : 0,
        dhtOk ? tempC : 0.0f, dhtOk ? (int)humidity : 0, dhtOk ? 1 : 0,
        lightPct, heatAlert ? 1 : 0, warmingUp ? 1 : 0, gh, dh, lh
      );
      if (n > 0 && n < (int)sizeof(bleBuf)) {
        pTelemetryChar->setValue((uint8_t*)bleBuf, (size_t)n);
        pTelemetryChar->notify();
      }
    }
  }

  vTaskDelay(pdMS_TO_TICKS(10));
}
