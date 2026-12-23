package com.homesaver.ai;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.widget.RemoteViews;

public class HomeSaverQuickAppsWidgetProvider extends AppWidgetProvider {
    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] appWidgetIds) {
        for (int widgetId : appWidgetIds) {
            RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_quick_apps);
            views.setOnClickPendingIntent(R.id.wa_btn_controls, HomeSaverWidgetProvider.openPathIntent(context, 340, "/?miniapp=controls"));
            views.setOnClickPendingIntent(R.id.wa_btn_servo, HomeSaverWidgetProvider.openPathIntent(context, 341, "/?miniapp=servo"));
            views.setOnClickPendingIntent(R.id.wa_btn_timer, HomeSaverWidgetProvider.openPathIntent(context, 342, "/?miniapp=timer"));
            views.setOnClickPendingIntent(R.id.wa_btn_coach, HomeSaverWidgetProvider.openPathIntent(context, 343, "/?miniapp=learn"));
            manager.updateAppWidget(widgetId, views);
        }
    }
}
