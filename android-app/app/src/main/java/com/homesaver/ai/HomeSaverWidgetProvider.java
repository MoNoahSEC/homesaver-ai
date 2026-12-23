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

    private static PendingIntent openPathIntent(Context context, int reqCode, String path) {
        Intent intent = new Intent(context, MainActivity.class);
        intent.setAction(Intent.ACTION_VIEW);
        intent.putExtra("shortcut_path", path);
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(
            context,
            reqCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] appWidgetIds) {
        for (int widgetId : appWidgetIds) {
            RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_homesaver);
            views.setOnClickPendingIntent(R.id.widget_root, openPathIntent(context, 200, "/?source=widget"));
            views.setOnClickPendingIntent(R.id.widget_btn_ai, openPathIntent(context, 201, "/?ai=chat"));
            views.setOnClickPendingIntent(R.id.widget_btn_vent, openPathIntent(context, 202, "/?scene=vent"));
            views.setOnClickPendingIntent(R.id.widget_btn_timer, openPathIntent(context, 203, "/?miniapp=timer"));
            manager.updateAppWidget(widgetId, views);
            refreshTelemetryAsync(context.getApplicationContext(), manager, widgetId);
        }
    }

    private void refreshTelemetryAsync(Context ctx, AppWidgetManager manager, int widgetId) {
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                String base = "https" + "://" + HomeSaverAlertService.SERVER_HOST;
                // 1) Fetch bootstrap token
                conn = (HttpURLConnection) new URL(base + "/api/auth/local-bootstrap").openConnection();
                conn.setConnectTimeout(4500);
                conn.setReadTimeout(4500);
                if (conn.getResponseCode() != 200) return;
                String token = new JSONObject(readStream(conn)).optString("token", "");
                conn.disconnect();
                if (token.isEmpty()) return;

                // 2) Fetch live diagnostics / telemetry snapshot
                conn = (HttpURLConnection) new URL(base + "/api/system/diagnostics").openConnection();
                conn.setConnectTimeout(4500);
                conn.setReadTimeout(4500);
                conn.setRequestProperty("X-HomeSaver-Token", token);
                if (conn.getResponseCode() != 200) return;
                JSONObject root = new JSONObject(readStream(conn));
                JSONObject safety = root.optJSONObject("safety");
                JSONObject tel = safety != null ? safety.optJSONObject("telemetry") : null;

                RemoteViews views = new RemoteViews(ctx.getPackageName(), R.layout.widget_homesaver);
                if (tel != null && tel.optBoolean("connected", false)) {
                    int gas = tel.optInt("gas", 0);
                    int score = tel.optInt("safetyScore", 0);
                    boolean dhtOk = tel.optBoolean("dhtOk", false);
                    double temp = tel.optDouble("tempC", 0.0);
                    boolean alarm = tel.optBoolean("alarm", false) || tel.optBoolean("emergency", false);

                    views.setTextViewText(R.id.widget_gas, gas + " ADC");
                    views.setTextViewText(R.id.widget_score, score + "% Safe");
                    views.setTextViewText(R.id.widget_temp, dhtOk ? String.format("%.1f C", temp) : "Offline");
                    views.setTextViewText(R.id.widget_status, alarm ? "ALARM" : "Safe");
                } else {
                    views.setTextViewText(R.id.widget_gas, "-- ADC");
                    views.setTextViewText(R.id.widget_score, "Standby");
                    views.setTextViewText(R.id.widget_temp, "-- C");
                    views.setTextViewText(R.id.widget_status, "Offline");
                }
                views.setOnClickPendingIntent(R.id.widget_root, openPathIntent(ctx, 200, "/?source=widget"));
                views.setOnClickPendingIntent(R.id.widget_btn_ai, openPathIntent(ctx, 201, "/?ai=chat"));
                views.setOnClickPendingIntent(R.id.widget_btn_vent, openPathIntent(ctx, 202, "/?scene=vent"));
                views.setOnClickPendingIntent(R.id.widget_btn_timer, openPathIntent(ctx, 203, "/?miniapp=timer"));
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
