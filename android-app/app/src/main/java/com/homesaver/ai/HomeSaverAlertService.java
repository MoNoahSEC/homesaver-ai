package com.homesaver.ai;

import android.app.Service;
import android.content.Intent;
import android.os.IBinder;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;

public class HomeSaverAlertService extends Service {
    public static final String SERVER_HOST = "homeai.up.railway.app";
    private volatile boolean running = false;
    private Thread worker;
    private String authToken = "";
    private int lastAlertId = -1;

    private static String serverUrl(String path) {
        return "https" + "://" + SERVER_HOST + path;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
            startForeground(
                AlertNotifier.FG_NOTIFICATION_ID,
                AlertNotifier.buildForegroundNotification(this),
                android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            );
        } else {
            startForeground(AlertNotifier.FG_NOTIFICATION_ID, AlertNotifier.buildForegroundNotification(this));
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (!running) {
            running = true;
            worker = new Thread(this::pollLoop, "HomeSaverAlertPoller");
            worker.start();
        }
        return START_STICKY;
    }

    private void pollLoop() {
        while (running) {
            try {
                if (authToken == null || authToken.isEmpty()) {
                    fetchAuthToken();
                }
                if (authToken != null && !authToken.isEmpty()) {
                    pollAlertsOnce();
                }
            } catch (Exception ignored) {
                // Retry smoothly on transient network blips
            }
            try {
                Thread.sleep(3000);
            } catch (InterruptedException e) {
                break;
            }
        }
    }

    private void fetchAuthToken() {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(serverUrl("/api/auth/local-bootstrap"));
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(5000);
            conn.setReadTimeout(5000);
            conn.setRequestMethod("GET");
            if (conn.getResponseCode() == 200) {
                String body = readStream(conn);
                JSONObject obj = new JSONObject(body);
                String tok = obj.optString("token", "");
                if (!tok.isEmpty()) authToken = tok;
            }
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void pollAlertsOnce() {
        HttpURLConnection conn = null;
        try {
            int since = Math.max(0, lastAlertId);
            URL url = new URL(serverUrl("/api/android/alerts?since=" + since));
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(5000);
            conn.setReadTimeout(5000);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("X-HomeSaver-Token", authToken);
            int code = conn.getResponseCode();
            if (code == 401) {
                authToken = "";
                return;
            }
            if (code != 200) return;
            String body = readStream(conn);
            JSONObject obj = new JSONObject(body);
            int latest = obj.optInt("latestId", 0);
            if (lastAlertId < 0) {
                // First sync: baseline to latest so old historical alerts do not fire on startup
                lastAlertId = latest;
                return;
            }
            JSONArray arr = obj.optJSONArray("alerts");
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject item = arr.optJSONObject(i);
                    if (item == null) continue;
                    int id = item.optInt("id", 0);
                    if (id > lastAlertId) {
                        lastAlertId = id;
                        AlertNotifier.showAlert(
                            this,
                            item.optString("title", "HomeSaver Safety Alert"),
                            item.optString("body", "Check HomeSaver immediately."),
                            item.optBoolean("isTest", false),
                            item.optBoolean("urgent", true)
                        );
                    }
                }
            }
            if (latest > lastAlertId) lastAlertId = latest;
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String readStream(HttpURLConnection conn) throws Exception {
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream()))) {
            String line;
            while ((line = br.readLine()) != null) sb.append(line);
        }
        return sb.toString();
    }

    @Override
    public void onDestroy() {
        running = false;
        if (worker != null) worker.interrupt();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
