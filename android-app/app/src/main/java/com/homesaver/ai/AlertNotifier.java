package com.homesaver.ai;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;

import androidx.core.app.NotificationCompat;

public final class AlertNotifier {
    public static final String CHANNEL_URGENT = "homesaver_urgent_alerts_v1";
    public static final String CHANNEL_MONITOR = "homesaver_monitor_fg_v1";
    public static final int FG_NOTIFICATION_ID = 1001;
    private static int nextAlertId = 2000;

    private AlertNotifier() {}

    public static void ensureChannels(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        NotificationChannel urgent = new NotificationChannel(
            CHANNEL_URGENT,
            "HomeSaver Urgent Gas & Heat Alerts",
            NotificationManager.IMPORTANCE_HIGH
        );
        urgent.setDescription("Instant red-alert lock-screen notifications for gas leaks, high temperature, and tests.");
        urgent.enableLights(true);
        urgent.setLightColor(Color.rgb(217, 35, 50));
        urgent.enableVibration(true);
        urgent.setVibrationPattern(new long[]{0, 600, 140, 600, 140, 900});
        urgent.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        Uri alarmSound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
        AudioAttributes attrs = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION_EVENT)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build();
        urgent.setSound(alarmSound, attrs);
        nm.createNotificationChannel(urgent);

        NotificationChannel fg = new NotificationChannel(
            CHANNEL_MONITOR,
            "HomeSaver Live Protection",
            NotificationManager.IMPORTANCE_MIN
        );
        fg.setDescription("Keeps live HomeSaver gas & heat monitoring active in the background.");
        fg.setShowBadge(false);
        nm.createNotificationChannel(fg);
    }

    public static Notification buildForegroundNotification(Context ctx) {
        ensureChannels(ctx);
        Intent openIntent = new Intent(ctx, MainActivity.class);
        PendingIntent pi = PendingIntent.getActivity(
            ctx, 0, openIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        return new NotificationCompat.Builder(ctx, CHANNEL_MONITOR)
            .setSmallIcon(R.drawable.ic_stat_homesaver)
            .setContentTitle("HomeSaver Protection Active")
            .setContentText("Monitoring live gas & temperature alerts")
            .setColor(0xFFF08A5D)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(pi)
            .build();
    }

    public static void showAlert(Context ctx, String title, String body, boolean isTest) {
        ensureChannels(ctx);
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        Intent openIntent = new Intent(ctx, MainActivity.class);
        openIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(
            ctx, nextAlertId, openIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Bitmap largeIcon = BitmapFactory.decodeResource(ctx.getResources(), R.mipmap.ic_launcher);
        Bitmap banner = BitmapFactory.decodeResource(
            ctx.getResources(),
            isTest ? R.drawable.notif_banner_test : R.drawable.notif_banner_alert
        );

        String safeTitle = (title != null && !title.trim().isEmpty()) ? title : "HomeSaver Safety Alert";
        String safeBody = (body != null && !body.trim().isEmpty()) ? body : "Check your HomeSaver live dashboard immediately.";

        NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, CHANNEL_URGENT)
            .setSmallIcon(R.drawable.ic_stat_homesaver)
            .setLargeIcon(largeIcon)
            .setContentTitle(safeTitle)
            .setContentText(safeBody)
            .setColor(0xFFD92332)
            .setColorized(true)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setAutoCancel(true)
            .setVibrate(new long[]{0, 600, 140, 600, 140, 900})
            .setDefaults(NotificationCompat.DEFAULT_SOUND | NotificationCompat.DEFAULT_LIGHTS)
            .setContentIntent(pi)
            .addAction(R.drawable.ic_stat_homesaver, "Open HomeSaver", pi);

        if (banner != null) {
            b.setStyle(new NotificationCompat.BigPictureStyle()
                .bigPicture(banner)
                .bigLargeIcon((Bitmap) null)
                .setBigContentTitle(safeTitle)
                .setSummaryText(safeBody));
        } else {
            b.setStyle(new NotificationCompat.BigTextStyle().bigText(safeBody));
        }

        nm.notify(nextAlertId++, b.build());
    }
}
