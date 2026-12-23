package com.homesaver.ai;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.widget.RemoteViews;

public class HomeSaverScenesWidgetProvider extends AppWidgetProvider {
    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] appWidgetIds) {
        for (int widgetId : appWidgetIds) {
            RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_scenes);
            views.setOnClickPendingIntent(R.id.ws_btn_vent, HomeSaverWidgetProvider.bgPresetIntent(context, 320, "VENT"));
            views.setOnClickPendingIntent(R.id.ws_btn_sleep, HomeSaverWidgetProvider.bgPresetIntent(context, 321, "SLEEP"));
            views.setOnClickPendingIntent(R.id.ws_btn_auto, HomeSaverWidgetProvider.bgPresetIntent(context, 322, "AUTO"));
            views.setOnClickPendingIntent(R.id.ws_btn_mute, HomeSaverWidgetProvider.bgPresetIntent(context, 323, "MUTE"));
            manager.updateAppWidget(widgetId, views);
        }
    }
}
