package com.homesaver.ai;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.content.Intent;
import android.widget.RemoteViews;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;

public class HomeSaverWidgetProvider extends AppWidgetProvider {

    static PendingIntent openPathIntent(Context context, int reqCode, String path) {
        Intent intent = new Intent(context, MainActivity.class);
        intent.setAction(Intent.ACTION_VIEW);
        intent.putExtra("shortcut_path", path);
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(context, reqCode, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    static PendingIntent voiceOverlayIntent(Context context, int reqCode) {
        Intent intent = new Intent(context, QuickVoiceActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(context, reqCode, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    static PendingIntent bgPresetIntent(Context context, int reqCode, String preset) {
        Intent intent = new Intent(context, HomeSaverWidgetActionReceiver.class);
        intent.setAction(HomeSaverWidgetActionReceiver.ACTION_EXEC);
        intent.putExtra("preset", preset);
        return PendingIntent.getBroadcast(context, reqCode, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] appWidgetIds) {
        for (int widgetId : appWidgetIds) {
            RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_homesaver);
            bindClicks(context, views);
            manager.updateAppWidget(widgetId, views);
            refreshTelemetryAsync(context.getApplicationContext(), manager, widgetId);
        }
    }

    private void bindClicks(Context ctx, RemoteViews views) {
        views.setOnClickPendingIntent(R.id.widget_root, openPathIntent(ctx, 200, "/?source=widget"));
        views.setOnClickPendingIntent(R.id.widget_btn_ai, voiceOverlayIntent(ctx, 201));
        views.setOnClickPendingIntent(R.id.widget_btn_vent, bgPresetIntent(ctx, 202, "VENT"));
        views.setOnClickPendingIntent(R.id.widget_btn_mute, bgPresetIntent(ctx, 203, "MUTE"));
    }

    private void refreshTelemetryAsync(Context ctx, AppWidgetManager manager, int widgetId) {
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                String base = "https" + "://" + HomeSaverAlertService.SERVER_HOST;
                conn = (HttpURLConnection) new URL(base + "/api/auth/local-bootstrap").openConnection();
                conn.setConnectTimeout(4500);
                conn.setReadTimeout(4500);
                if (conn.getResponseCode() != 200) return;
                String token = new JSONObject(readStream(conn)).optString("token", "");
                conn.disconnect();
                if (token.isEmpty()) return;

                conn = (HttpURLConnection) new URL(base + "/api/system/diagnostics").openConnection();
                conn.setConnectTimeout(4500);
                conn.setReadTimeout(4500);
                conn.setRequestProperty("X-HomeSaver-Token", token);
                if (conn.getResponseCode() != 200) return;
                JSONObject safety = new JSONObject(readStream(conn)).optJSONObject("safety");
                JSONObject tel = safety != null ? safety.optJSONObject("telemetry") : null;

                RemoteViews views = new RemoteViews(ctx.getPackageName(), R.layout.widget_homesaver);
                if (tel != null && tel.optBoolean("connected", false)) {
                    int gas = tel.optInt("gas", 0);
                    int score = tel.optInt("safetyScore", 0);
                    boolean dhtOk = tel.optBoolean("dhtOk", false);
                    double temp = tel.optDouble("tempC", 0.0);
                    boolean alarm = tel.optBoolean("alarm", false) || tel.optBoolean("emergency", false);
                    views.setTextViewText(R.id.widget_gas, gas + " ADC");
                    views.setTextViewText(R.id.widget_score, score + "%");
                    views.setTextViewText(R.id.widget_temp, dhtOk ? String.format("%.1f C", temp) : "Offline");
                    views.setTextViewText(R.id.widget_status, alarm ? "ALARM" : "Safe");
                } else {
                    views.setTextViewText(R.id.widget_gas, "-- ADC");
                    views.setTextViewText(R.id.widget_score, "Standby");
                    views.setTextViewText(R.id.widget_temp, "-- C");
                    views.setTextViewText(R.id.widget_status, "Offline");
                }
                bindClicks(ctx, views);
                manager.updateAppWidget(widgetId, views);
            } catch (Exception ignored) {
            } finally {
                if (conn != null) conn.disconnect();
            }
        }).start();
    }

    private String readStream(HttpURLConnection conn) throws Exception {
        BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream()));
        StringBuilder sb = new StringBuilder();
        String line;
        while ((line = br.readLine()) != null) sb.append(line);
        br.close();
        return sb.toString();
    }
}
