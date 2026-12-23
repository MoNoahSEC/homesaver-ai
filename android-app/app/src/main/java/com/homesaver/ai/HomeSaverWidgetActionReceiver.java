package com.homesaver.ai;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

public class HomeSaverWidgetActionReceiver extends BroadcastReceiver {
    public static final String ACTION_EXEC = "com.homesaver.ai.WIDGET_ACTION_EXEC";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !ACTION_EXEC.equals(intent.getAction())) return;
        final String preset = intent.getStringExtra("preset");
        if (preset == null || preset.isEmpty()) return;

        final PendingResult pending = goAsync();
        final Context appCtx = context.getApplicationContext();
        new Thread(() -> {
            String message = "Command sent";
            try {
                String[] cmds;
                switch (preset) {
                    case "VENT":
                        cmds = new String[]{"FAN:ON", "WINDOW:OPEN"};
                        message = "Ventilating home (Fan ON + Window Open)";
                        break;
                    case "SLEEP":
                        cmds = new String[]{"THRESH:1100", "FAN:AUTO", "WINDOW:AUTO"};
                        message = "Sleep Guard active (1100 ADC)";
                        break;
                    case "AUTO":
                        cmds = new String[]{"THRESH:1500", "FAN:AUTO", "WINDOW:AUTO"};
                        message = "All devices set to AUTO";
                        break;
                    case "MUTE":
                        cmds = new String[]{"BUZZER:MUTE"};
                        message = "Buzzer muted for 30s";
                        break;
                    default:
                        cmds = new String[0];
                        message = "Unknown preset";
                }

                if (cmds.length > 0) {
                    String base = "https" + "://" + HomeSaverAlertService.SERVER_HOST;
                    String token = fetchToken(base);
                    if (token.isEmpty()) {
                        message = "Server unreachable";
                    } else {
                        for (String cmd : cmds) {
                            sendCmd(base, token, cmd);
                        }
                    }
                }
            } catch (Exception e) {
                message = "Could not reach HomeSaver";
            }
            final String finalMsg = message;
            new Handler(Looper.getMainLooper()).post(() ->
                Toast.makeText(appCtx, finalMsg, Toast.LENGTH_SHORT).show()
            );
            pending.finish();
        }).start();
    }

    private String fetchToken(String base) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(base + "/api/auth/local-bootstrap").openConnection();
            conn.setConnectTimeout(4500);
            conn.setReadTimeout(4500);
            if (conn.getResponseCode() == 200) {
                BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream()));
                StringBuilder sb = new StringBuilder();
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
                br.close();
                return new JSONObject(sb.toString()).optString("token", "");
            }
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
        return "";
    }

    private void sendCmd(String base, String token, String cmd) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(base + "/api/sync/command").openConnection();
            conn.setConnectTimeout(4500);
            conn.setReadTimeout(4500);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("X-HomeSaver-Token", token);
            JSONObject body = new JSONObject();
            body.put("cmd", cmd);
            byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bytes);
            }
            conn.getResponseCode();
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}
