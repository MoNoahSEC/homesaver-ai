package com.homesaver.ai;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;
import android.view.View;
import android.widget.ImageView;
import android.widget.TextView;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Locale;

public class QuickVoiceActivity extends Activity {
    private static final int REQ_MIC = 301;
    private SpeechRecognizer recognizer;
    private TextToSpeech tts;
    private TextView statusEl;
    private TextView transcriptEl;
    private TextView langEl;
    private ImageView orbEl;
    private String lang = "ar-EG";
    private boolean ttsReady = false;
    private final Handler handler = new Handler(Looper.getMainLooper());

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_quick_voice);

        SharedPreferences prefs = getSharedPreferences("homesaver_qv", MODE_PRIVATE);
        lang = prefs.getString("lang", "ar-EG");

        statusEl = findViewById(R.id.qv_status);
        transcriptEl = findViewById(R.id.qv_transcript);
        langEl = findViewById(R.id.qv_lang);
        orbEl = findViewById(R.id.qv_orb);
        updateLangUi();

        View backdrop = findViewById(R.id.qv_backdrop);
        View pill = findViewById(R.id.qv_pill);
        backdrop.setOnClickListener(v -> finish());
        pill.setOnClickListener(v -> {}); // keep open when tapping pill body
        findViewById(R.id.qv_close).setOnClickListener(v -> finish());
        findViewById(R.id.qv_talk_btn).setOnClickListener(v -> startListening());
        orbEl.setOnClickListener(v -> startListening());
        findViewById(R.id.qv_lang).setOnClickListener(v -> {
            lang = lang.startsWith("ar") ? "en-US" : "ar-EG";
            prefs.edit().putString("lang", lang).apply();
            updateLangUi();
            startListening();
        });
        findViewById(R.id.qv_open_app).setOnClickListener(v -> {
            Intent open = new Intent(this, MainActivity.class);
            open.putExtra("shortcut_path", "/?ai=chat");
            open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            startActivity(open);
            finish();
        });

        tts = new TextToSpeech(this, status -> {
            ttsReady = (status == TextToSpeech.SUCCESS);
        });

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(this, new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
        } else {
            handler.postDelayed(this::startListening, 180);
        }
    }

    private void updateLangUi() {
        langEl.setText(lang.startsWith("ar") ? "AR" : "EN");
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        if (requestCode == REQ_MIC && grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            startListening();
        } else {
            statusEl.setText(lang.startsWith("ar") ? "يرجى السماح بالمايك" : "Mic permission needed");
            transcriptEl.setText(lang.startsWith("ar") ? "افتح إعدادات التطبيق واسمح بالوصول للميكروفون." : "Allow microphone permission in app settings.");
        }
    }

    private void startListening() {
        stopTts();
        destroyRecognizer();
        if (!SpeechRecognizer.isRecognitionAvailable(this)) {
            statusEl.setText("Speech unavailable");
            transcriptEl.setText("Install Google app for voice recognition.");
            return;
        }
        statusEl.setText(lang.startsWith("ar") ? "سامعك... اتكلم" : "Listening...");
        transcriptEl.setText(lang.startsWith("ar") ? "قول أمرك أو سؤالك دلوقتي" : "Say any command or question...");
        orbEl.animate().scaleX(1.12f).scaleY(1.12f).setDuration(220).start();

        recognizer = SpeechRecognizer.createSpeechRecognizer(this);
        recognizer.setRecognitionListener(new RecognitionListener() {
            @Override public void onReadyForSpeech(Bundle params) {}
            @Override public void onBeginningOfSpeech() {}
            @Override public void onRmsChanged(float rmsdB) {}
            @Override public void onBufferReceived(byte[] buffer) {}
            @Override public void onEndOfSpeech() {
                orbEl.animate().scaleX(1f).scaleY(1f).setDuration(180).start();
            }
            @Override public void onError(int error) {
                orbEl.animate().scaleX(1f).scaleY(1f).setDuration(180).start();
                statusEl.setText(lang.startsWith("ar") ? "لم أسمعك بوضوح" : "Didn't catch that");
                transcriptEl.setText(lang.startsWith("ar") ? "اضغط Talk Again وجرب تاني." : "Tap Speak Again to retry.");
            }
            @Override public void onResults(Bundle results) {
                ArrayList<String> matches = results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                if (matches != null && !matches.isEmpty()) {
                    String spoken = matches.get(0);
                    sendToCopilot(spoken);
                }
            }
            @Override public void onPartialResults(Bundle partialResults) {
                ArrayList<String> matches = partialResults.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                if (matches != null && !matches.isEmpty()) {
                    transcriptEl.setText(matches.get(0));
                }
            }
            @Override public void onEvent(int eventType, Bundle params) {}
        });

        Intent ri = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        ri.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        ri.putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang);
        ri.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        recognizer.startListening(ri);
    }

    private void sendToCopilot(String text) {
        statusEl.setText(lang.startsWith("ar") ? "جاري التنفيذ..." : "Thinking...");
        transcriptEl.setText(text);
        new Thread(() -> {
            String replyText = lang.startsWith("ar") ? "تعذر الاتصال بالسيرفر." : "Could not reach HomeSaver server.";
            HttpURLConnection conn = null;
            try {
                String base = "https" + "://" + HomeSaverAlertService.SERVER_HOST;
                conn = (HttpURLConnection) new URL(base + "/api/auth/local-bootstrap").openConnection();
                conn.setConnectTimeout(4500);
                conn.setReadTimeout(4500);
                String token = "";
                if (conn.getResponseCode() == 200) {
                    token = new JSONObject(readStream(conn)).optString("token", "");
                }
                conn.disconnect();

                if (!token.isEmpty()) {
                    conn = (HttpURLConnection) new URL(base + "/api/copilot").openConnection();
                    conn.setConnectTimeout(8000);
                    conn.setReadTimeout(12000);
                    conn.setRequestMethod("POST");
                    conn.setDoOutput(true);
                    conn.setRequestProperty("Content-Type", "application/json");
                    conn.setRequestProperty("X-HomeSaver-Token", token);

                    JSONObject body = new JSONObject();
                    body.put("message", text);
                    body.put("voiceMode", true);
                    body.put("telemetry", new JSONObject());
                    try (OutputStream os = conn.getOutputStream()) {
                        os.write(body.toString().getBytes(StandardCharsets.UTF_8));
                    }
                    if (conn.getResponseCode() == 200) {
                        JSONObject resp = new JSONObject(readStream(conn));
                        String r = resp.optString("reply", "").trim();
                        if (!r.isEmpty()) replyText = r;
                    }
                }
            } catch (Exception ignored) {
            } finally {
                if (conn != null) conn.disconnect();
            }

            final String finalReply = replyText.replaceAll("[*_`#]+", "").trim();
            handler.post(() -> {
                statusEl.setText("HomeSaver AI");
                transcriptEl.setText(finalReply);
                speak(finalReply);
            });
        }).start();
    }

    private void speak(String text) {
        if (!ttsReady || tts == null || text == null || text.isEmpty()) return;
        try {
            boolean hasAr = text.matches(".*[\\u0600-\\u06FF].*");
            tts.setLanguage(hasAr ? new Locale("ar", "EG") : Locale.US);
            tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "hs_qv");
        } catch (Exception ignored) {}
    }

    private void stopTts() {
        try { if (tts != null) tts.stop(); } catch (Exception ignored) {}
    }

    private void destroyRecognizer() {
        if (recognizer != null) {
            try { recognizer.cancel(); } catch (Exception ignored) {}
            try { recognizer.destroy(); } catch (Exception ignored) {}
            recognizer = null;
        }
    }

    private String readStream(HttpURLConnection conn) throws Exception {
        BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream()));
        StringBuilder sb = new StringBuilder();
        String line;
        while ((line = br.readLine()) != null) sb.append(line);
        br.close();
        return sb.toString();
    }

    @Override
    protected void onDestroy() {
        handler.removeCallbacksAndMessages(null);
        destroyRecognizer();
        stopTts();
        if (tts != null) {
            try { tts.shutdown(); } catch (Exception ignored) {}
            tts = null;
        }
        super.onDestroy();
    }
}
