package com.homesaver.ai;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.widget.RemoteViews;

public class HomeSaverAiOrbWidgetProvider extends AppWidgetProvider {
    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] appWidgetIds) {
        for (int widgetId : appWidgetIds) {
            RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_ai_orb);
            views.setOnClickPendingIntent(R.id.widget_orb_root, HomeSaverWidgetProvider.voiceOverlayIntent(context, 310));
            manager.updateAppWidget(widgetId, views);
        }
    }
}
