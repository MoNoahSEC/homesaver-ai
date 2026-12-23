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
    public static final String CHANNEL_URGENT = "homesaver_emergency_alarm_v3";
    public static final String CHANNEL_INFO = "homesaver_status_test_v3";
    public static final String CHANNEL_MONITOR = "homesaver_monitor_fg_v2";
    public static final int FG_NOTIFICATION_ID = 1001;
    public static final int URGENT_ALERT_ID = 2001;
    public static final int INFO_ALERT_ID = 2002;

    private AlertNotifier() {}

    public static void ensureChannels(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        // Clean up legacy channels that had icon badges enabled by default
        String[] legacyChannels = new String[]{
            "homesaver_emergency_alarm",
            "homesaver_emergency_alarm_v2",
            "homesaver_status_test",
            "homesaver_status_test_v2",
            "homesaver_monitor_fg_v1"
        };
        for (String oldId : legacyChannels) {
            try { nm.deleteNotificationChannel(oldId); } catch (Exception ignored) {}
        }

        Uri alarmSound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
        if (alarmSound == null) {
            alarmSound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
        }
        AudioAttributes alarmAttrs = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build();

        NotificationChannel urgent = new NotificationChannel(
            CHANNEL_URGENT,
            "HomeSaver Critical Gas & Heat Alarms",
            NotificationManager.IMPORTANCE_HIGH
        );
        urgent.setDescription("High-priority red emergency alarms for gas leaks, overheating, and critical safety events.");
        urgent.enableLights(true);
        urgent.setLightColor(Color.rgb(200, 30, 43));
        urgent.enableVibration(true);
        urgent.setVibrationPattern(new long[]{0, 700, 150, 700, 150, 1000, 200, 700});
        urgent.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        urgent.setSound(alarmSound, alarmAttrs);
        urgent.setShowBadge(false);
        nm.createNotificationChannel(urgent);

        Uri infoSound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
        AudioAttributes infoAttrs = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION_EVENT)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build();

        NotificationChannel info = new NotificationChannel(
            CHANNEL_INFO,
            "HomeSaver System Status & Tests",
            NotificationManager.IMPORTANCE_HIGH
        );
        info.setDescription("Verification alerts, telemetry snapshots, and device status updates.");
        info.enableLights(true);
        info.setLightColor(Color.rgb(240, 138, 93));
        info.enableVibration(true);
        info.setVibrationPattern(new long[]{0, 240, 110, 240});
        info.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        info.setSound(infoSound, infoAttrs);
        info.setShowBadge(false);
        nm.createNotificationChannel(info);

        NotificationChannel fg = new NotificationChannel(
            CHANNEL_MONITOR,
            "HomeSaver Live Protection",
            NotificationManager.IMPORTANCE_MIN
        );
        fg.setDescription("Keeps live HomeSaver gas & heat monitoring active in the background.");
        fg.setShowBadge(false);
        fg.setSound(null, null);
        fg.enableVibration(false);
        nm.createNotificationChannel(fg);
    }

    public static void clearAllAlerts(Context ctx) {
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        try {
            nm.cancel(URGENT_ALERT_ID);
            nm.cancel(INFO_ALERT_ID);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                for (android.service.notification.StatusBarNotification sbn : nm.getActiveNotifications()) {
                    if (sbn != null && sbn.getId() != FG_NOTIFICATION_ID) {
                        nm.cancel(sbn.getTag(), sbn.getId());
                    }
                }
            }
        } catch (Exception ignored) {}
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
            .setContentText("Monitoring live gas, thermal & auto-mitigation sensors")
            .setColor(0xFFF08A5D)
            .setOngoing(true)
            .setSilent(true)
            .setBadgeIconType(NotificationCompat.BADGE_ICON_NONE)
            .setNumber(0)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setContentIntent(pi)
            .build();
    }

    public static void showAlert(Context ctx, String title, String body, boolean isTest) {
        showAlert(ctx, title, body, isTest, !isTest);
    }

    public static void showAlert(Context ctx, String title, String body, boolean isTest, boolean urgent) {
        ensureChannels(ctx);
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        String safeTitle = (title != null && !title.trim().isEmpty()) ? title : "HomeSaver Safety Alert";
        String safeBody = (body != null && !body.trim().isEmpty()) ? body : "Check your HomeSaver live dashboard immediately.";
        String upper = safeTitle.toUpperCase();
        boolean isStatusOnly = !isTest && (!urgent || upper.contains("OFFLINE") || upper.contains("ONLINE") || upper.contains("ALL CLEAR"));
        boolean isCritical = !isTest && !isStatusOnly;

        int notifId = isCritical ? URGENT_ALERT_ID : INFO_ALERT_ID;
        Intent openIntent = new Intent(ctx, MainActivity.class);
        openIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(
            ctx, notifId, openIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        String channelId = isCritical ? CHANNEL_URGENT : CHANNEL_INFO;
        int accentColor = isCritical ? 0xFFC81E2B : (isTest ? 0xFF168468 : 0xFFF08A5D);
        String subText = isCritical ? "CRITICAL GAS & HEAT ALARM" : (isTest ? "SYSTEM VERIFIED" : "LIVE STATUS");

        Bitmap largeIcon = BitmapFactory.decodeResource(ctx.getResources(), R.mipmap.ic_launcher);
        Bitmap banner = null;
        if (isCritical) {
            banner = BitmapFactory.decodeResource(ctx.getResources(), R.drawable.notif_banner_alert);
        } else if (isTest) {
            banner = BitmapFactory.decodeResource(ctx.getResources(), R.drawable.notif_banner_test);
        }

        // Crisp 1-line collapsed summary; full structured multi-line telemetry when expanded
        String collapsedLine = safeBody.contains("\n") ? safeBody.substring(0, safeBody.indexOf('\n')).trim() : safeBody;

        NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, channelId)
            .setSmallIcon(R.drawable.ic_stat_homesaver)
            .setLargeIcon(largeIcon)
            .setContentTitle(safeTitle)
            .setContentText(collapsedLine)
            .setSubText(subText)
            .setColor(accentColor)
            .setColorized(isCritical)
            .setBadgeIconType(NotificationCompat.BADGE_ICON_NONE)
            .setNumber(0)
            .setPriority(isCritical ? NotificationCompat.PRIORITY_MAX : NotificationCompat.PRIORITY_HIGH)
            .setCategory(isCritical ? NotificationCompat.CATEGORY_ALARM : NotificationCompat.CATEGORY_STATUS)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setShowWhen(true)
            .setWhen(System.currentTimeMillis())
            .setAutoCancel(true)
            .setVibrate(isCritical ? new long[]{0, 700, 150, 700, 150, 1000, 200, 700} : new long[]{0, 220, 100, 220})
            .setContentIntent(pi)
            .addAction(R.drawable.ic_stat_homesaver, isCritical ? "Open Emergency View" : "Open Dashboard", pi);

        if (isCritical) {
            Intent dialIntent = new Intent(Intent.ACTION_DIAL, Uri.parse("tel:112"));
            dialIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            PendingIntent dialPi = PendingIntent.getActivity(
                ctx, notifId + 100, dialIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            );
            b.addAction(android.R.drawable.ic_menu_call, "Call Emergency", dialPi);
            b.addAction(R.drawable.ic_stat_homesaver, "Inspect Sensors", pi);
        }

        if (banner != null) {
            b.setStyle(new NotificationCompat.BigPictureStyle()
                .bigPicture(banner)
                .bigLargeIcon((Bitmap) null)
                .setBigContentTitle(safeTitle)
                .setSummaryText(safeBody));
        } else {
            b.setStyle(new NotificationCompat.BigTextStyle()
                .setBigContentTitle(safeTitle)
                .setSummaryText(subText)
                .bigText(safeBody));
        }

        nm.notify(notifId, b.build());
    }
}
