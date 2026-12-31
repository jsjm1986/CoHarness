package com.coharness;

import android.content.Context;
import android.content.Intent;
import cn.jpush.android.api.NotificationMessage;
import cn.jpush.android.service.JPushMessageReceiver;
import org.json.JSONException;
import org.json.JSONObject;

/** Routes a JPush notification click into the existing Capacitor activity. */
public final class CoHarnessPushReceiver extends JPushMessageReceiver {
    @Override
    public void onNotifyMessageArrived(Context context, NotificationMessage message) {
        super.onNotifyMessageArrived(context, message);
        PushReceiptReporter.reportMessage(context, "arrived", message);
    }

    @Override
    public void onNotifyMessageOpened(Context context, NotificationMessage message) {
        super.onNotifyMessageOpened(context, message);
        if (message == null) return;
        PushReceiptReporter.reportMessage(context, "opened", message);
        Intent launch = launchIntent(context, message);
        if (launch != null) context.startActivity(launch);
    }

    static Intent launchIntent(Context context, NotificationMessage message) {
        JSONObject extras;
        try {
            extras = new JSONObject(message.notificationExtras == null ? "{}" : message.notificationExtras);
        } catch (JSONException error) {
            return null;
        }
        String sessionId = extras.optString("sessionId", "").trim();
        String runtimeId = extras.optString("runtimeId", "").trim();
        if (!PushIdValidation.validSessionRuntimeIds(sessionId, runtimeId)) return null;

        String deviceId = extras.optString("pushDeviceId", "");
        if (new ServerStore(context).pushOrigin(deviceId) == null) return null;
        Intent launch = new Intent(context, MainActivity.class);
        launch.putExtra(NativePushStatusPlugin.EXTRA_PUSH_DEVICE, deviceId);
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        launch.putExtra(NativePushStatusPlugin.EXTRA_SESSION_ID, sessionId);
        launch.putExtra(NativePushStatusPlugin.EXTRA_RUNTIME_ID, runtimeId);
        String eventSeq = extras.optString("eventSeq", "").trim();
        if (!eventSeq.isEmpty()) launch.putExtra(NativePushStatusPlugin.EXTRA_EVENT_SEQ, eventSeq);
        return launch;
    }
}
