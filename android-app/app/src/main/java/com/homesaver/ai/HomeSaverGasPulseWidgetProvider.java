package com.homesaver.ai;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.widget.RemoteViews;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;

public class HomeSaverGasPulseWidgetProvider extends AppWidgetProvider {
    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] appWidgetIds) {
        for (int widgetId : appWidgetIds) {
            RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_gas_pulse);
            views.setOnClickPendingIntent(R.id.wp_root, HomeSaverWidgetProvider.openPathIntent(context, 330, "/?view=logs"));
            manager.updateAppWidget(widgetId, views);
            refreshAsync(context.getApplicationContext(), manager, widgetId);
        }
    }

    private void refreshAsync(Context ctx, AppWidgetManager manager, int widgetId) {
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

                RemoteViews views = new RemoteViews(ctx.getPackageName(), R.layout.widget_gas_pulse);
                if (tel != null && tel.optBoolean("connected", false)) {
                    views.setTextViewText(R.id.wp_score, tel.optInt("safetyScore", 0) + "%");
                    views.setTextViewText(R.id.wp_gas, tel.optInt("gas", 0) + " ADC");
                    boolean dhtOk = tel.optBoolean("dhtOk", false);
                    views.setTextViewText(R.id.wp_temp, dhtOk ? String.format("%.1f C", tel.optDouble("tempC", 0.0)) : "--");
                    boolean alarm = tel.optBoolean("alarm", false) || tel.optBoolean("emergency", false);
                    views.setTextViewText(R.id.wp_status, alarm ? "ALARM" : "Safe");
                } else {
                    views.setTextViewText(R.id.wp_score, "--%");
                    views.setTextViewText(R.id.wp_gas, "Offline");
                    views.setTextViewText(R.id.wp_temp, "--");
                    views.setTextViewText(R.id.wp_status, "Standby");
                }
                views.setOnClickPendingIntent(R.id.wp_root, HomeSaverWidgetProvider.openPathIntent(ctx, 330, "/?view=logs"));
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
