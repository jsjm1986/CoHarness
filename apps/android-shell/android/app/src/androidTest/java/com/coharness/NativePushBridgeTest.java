package com.coharness;

import static org.junit.Assert.*;
import android.content.Intent;
import android.os.SystemClock;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import cn.jpush.android.api.NotificationMessage;
import com.getcapacitor.JSObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.json.JSONObject;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;

/** Exercises the ordinary variant's notification Intent on a real Android runtime. */
@RunWith(AndroidJUnit4.class)
public class NativePushBridgeTest {
    private static final String TEST_ORIGIN = "http://127.0.0.1:38761";
    private String deviceId;

    @org.junit.Before
    public void selectTestGateway() {
        ServerStore store = new ServerStore(InstrumentationRegistry.getInstrumentation().getTargetContext());
        store.setActive(TEST_ORIGIN);
        deviceId = store.pushDeviceId(TEST_ORIGIN);
        assertNotNull(deviceId);
    }

    @Test
    public void previousServerNotificationCannotOpenAfterSwitch() throws Exception {
        android.content.Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        ServerStore store = new ServerStore(context);
        NotificationMessage message = notification("opened-session", "43");
        assertNotNull(CoHarnessPushReceiver.launchIntent(context, message));
        store.setActive("https://second.example.org");
        assertNull(store.pushOrigin(deviceId));
        assertNull(CoHarnessPushReceiver.launchIntent(context, message));
        assertNull(store.pushDeviceId(TEST_ORIGIN));
        store.setActive(TEST_ORIGIN);
        assertNull(store.pushOrigin(deviceId));
    }

    @Test
    public void realActivityDeliversLaunchIntentThroughTheWebViewBridge() throws Exception {
        String session = UUID.randomUUID().toString();
        android.content.Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        NotificationMessage message = notification(session, "42");
        message.notificationExtras = new JSONObject(message.notificationExtras)
            .put("runtimeId", "a1b2c3d4-e5f6-7890-abcd-ef1234567890").toString();
        Intent intent = CoHarnessPushReceiver.launchIntent(context, message);
        assertNotNull(intent);
        assertEquals(MainActivity.class.getName(), intent.getComponent().getClassName());
        try (ActivityScenario<MainActivity> activity = ActivityScenario.launch(intent)) {
            long deadline = SystemClock.elapsedRealtime() + 20_000;
            JSONObject observed = null;
            while (SystemClock.elapsedRealtime() < deadline && observed == null) {
                HttpURLConnection connection = (HttpURLConnection) new URL("http://127.0.0.1:38761/observed?session=" + session).openConnection(java.net.Proxy.NO_PROXY);
                connection.setConnectTimeout(2_000);
                connection.setReadTimeout(2_000);
                connection.setRequestProperty("connection", "close");
                try {
                    java.io.InputStream in = connection.getInputStream();
                    java.io.ByteArrayOutputStream buffer = new java.io.ByteArrayOutputStream();
                    byte[] chunk = new byte[4096];
                    int read;
                    while ((read = in.read(chunk)) != -1) buffer.write(chunk, 0, read);
                    String body = new String(buffer.toByteArray(), StandardCharsets.UTF_8);
                    observed = new JSONObject(body).optJSONObject("observed");
                } catch (java.io.IOException | org.json.JSONException tunnelFailure) {
                    // The adb-reverse tunnel recycles forwarded connections; a dead pooled socket
                    // must not end the poll before the deadline.
                } finally { connection.disconnect(); }
                if (observed == null) SystemClock.sleep(50);
            }
            assertNotNull("MainActivity must deliver through the real Capacitor listener", observed);
            assertEquals(session, observed.getJSONObject("payload").getString("sessionId"));
            assertEquals("a1b2c3d4-e5f6-7890-abcd-ef1234567890", observed.getJSONObject("payload").getString("runtimeId"));
            assertEquals("42", observed.getJSONObject("payload").getString("eventSeq"));
        }
    }

    private static class Listener extends NativePushStatusPlugin {
        int deliveries;
        String event;
        JSObject payload;
        boolean retained;

        @Override
        protected void notifyListeners(String name, JSObject data, boolean retainUntilConsumed) {
            deliveries++;
            event = name;
            payload = data;
            retained = retainUntilConsumed;
        }
    }

    @Test
    public void coldStartDeliversSessionOnceAndRetainsUntilWebListener() {
        assertTrue("diagnostic APKs cannot supply native proof", BuildConfig.NATIVE_PUSH_ENABLED);
        assertEquals("com.coharness", InstrumentationRegistry.getInstrumentation().getTargetContext().getPackageName());
        Listener listener = new Listener();
        Intent intent = new Intent()
            .putExtra(NativePushStatusPlugin.EXTRA_SESSION_ID, " session-17 ")
            .putExtra(NativePushStatusPlugin.EXTRA_RUNTIME_ID, " a1b2c3d4-e5f6-7890-abcd-ef1234567890 ")
            .putExtra(NativePushStatusPlugin.EXTRA_EVENT_SEQ, " 42 ");
        listener.handleInitialIntent(intent);
        assertEquals("notificationAction", listener.event);
        assertEquals("session-17", listener.payload.getString("sessionId"));
        assertEquals("a1b2c3d4-e5f6-7890-abcd-ef1234567890", listener.payload.getString("runtimeId"));
        assertEquals("42", listener.payload.getString("eventSeq"));
        assertTrue(listener.retained);
        assertFalse(intent.hasExtra(NativePushStatusPlugin.EXTRA_SESSION_ID));
        assertFalse(intent.hasExtra(NativePushStatusPlugin.EXTRA_RUNTIME_ID));
        listener.handleInitialIntent(intent);
        assertEquals(1, listener.deliveries);
    }

    @Test
    public void warmStartUsesTheSamePayloadAndRejectsEmptySessions() {
        Listener listener = new Listener();
        listener.handleOnNewIntent(new Intent().putExtra(NativePushStatusPlugin.EXTRA_SESSION_ID, " "));
        listener.handleInitialIntent(null);
        listener.handleOnNewIntent(new Intent()
            .putExtra(NativePushStatusPlugin.EXTRA_SESSION_ID, "warm-session")
            .putExtra(NativePushStatusPlugin.EXTRA_RUNTIME_ID, " "));
        listener.handleOnNewIntent(new Intent().putExtra(NativePushStatusPlugin.EXTRA_SESSION_ID, "warm-session"));
        assertEquals(0, listener.deliveries);
        listener.handleOnNewIntent(new Intent()
            .putExtra(NativePushStatusPlugin.EXTRA_SESSION_ID, "warm-session")
            .putExtra(NativePushStatusPlugin.EXTRA_RUNTIME_ID, "a1b2c3d4-e5f6-7890-abcd-ef1234567890"));
        assertEquals("warm-session", listener.payload.getString("sessionId"));
        assertEquals("a1b2c3d4-e5f6-7890-abcd-ef1234567890", listener.payload.getString("runtimeId"));
        assertFalse(listener.payload.has("eventSeq"));
    }
    @Test
    public void forgedMalformedRuntimeIdsNeverReachTheWebLayer() {
        Listener listener = new Listener();
        // The exported launcher activity accepts intents from any installed application;
        // malformed runtime identities must die before the web layer or receipt reporting,
        // under the same UUID bar the genuine push services enforce.
        for (String forged : new String[] {
            "not-a-uuid",
            "A1B2C3D4-E5F6-7890-ABCD-EF1234567890",
            "a1b2c3d4e5f67890abcdef1234567890",
            "a1b2c3d4-e5f6-7890-abcd-ef1234567890-extra",
            "../../../../etc/passwd",
        }) {
            listener.handleOnNewIntent(new Intent()
                .putExtra(NativePushStatusPlugin.EXTRA_SESSION_ID, "warm-session")
                .putExtra(NativePushStatusPlugin.EXTRA_RUNTIME_ID, forged));
        }
        assertEquals(0, listener.deliveries);
        listener.handleOnNewIntent(new Intent()
            .putExtra(NativePushStatusPlugin.EXTRA_SESSION_ID, "warm-session")
            .putExtra(NativePushStatusPlugin.EXTRA_RUNTIME_ID, "a1b2c3d4-e5f6-7890-abcd-ef1234567890"));
        assertEquals(1, listener.deliveries);
    }

    private static List<JSONObject> awaitReceipt(List<JSONObject> captured) throws Exception {
        return awaitReceipt(captured, 5_000);
    }

    private static List<JSONObject> awaitReceipt(List<JSONObject> captured, long timeoutMs) throws Exception {
        long deadline = SystemClock.elapsedRealtime() + timeoutMs;
        while (captured.isEmpty() && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(25);
        return captured;
    }

    private NotificationMessage notification(String sessionId, String eventSeq) throws Exception {
        NotificationMessage message = new NotificationMessage();
        message.notificationExtras = new JSONObject()
            .put("pushDeviceId", deviceId)
            .put("sessionId", sessionId)
            .put("runtimeId", UUID.randomUUID().toString())
            .put("eventSeq", eventSeq)
            .toString();
        return message;
    }

    @Test
    public void arrivalReportsThroughTheReceiptSink() throws Exception {
        assertTrue("diagnostic APKs cannot supply native proof", BuildConfig.NATIVE_PUSH_ENABLED);
        List<JSONObject> captured = new CopyOnWriteArrayList<>();
        PushReceiptReporter.setSink((origin, payload) -> { if (TEST_ORIGIN.equals(origin)) captured.add(payload); });
        PushReceiptReporter.setRegistrationIdLookup(context -> "test-jpush-registration");
        try {
            new CoHarnessPushReceiver().onNotifyMessageArrived(
                InstrumentationRegistry.getInstrumentation().getTargetContext(),
                notification("arrival-session", "41"));
            List<JSONObject> receipts = awaitReceipt(captured);
            assertEquals(1, receipts.size());
            JSONObject payload = receipts.get(0);
            assertEquals("arrived", payload.getString("kind"));
            assertEquals("jpush", payload.getString("provider"));
            assertEquals("arrival-session", payload.getString("sessionId"));
            assertEquals(41L, payload.getLong("eventSeq"));
            assertEquals("test-jpush-registration", payload.getString("token"));
        } finally {
            PushReceiptReporter.setSink(null);
            PushReceiptReporter.setRegistrationIdLookup(null);
        }
    }

    @Test
    public void openedReportsThroughTheReceiptSink() throws Exception {
        List<JSONObject> captured = new CopyOnWriteArrayList<>();
        PushReceiptReporter.setSink((origin, payload) -> { if (TEST_ORIGIN.equals(origin)) captured.add(payload); });
        PushReceiptReporter.setRegistrationIdLookup(context -> "test-jpush-registration");
        try {
            PushReceiptReporter.reportMessage(
                InstrumentationRegistry.getInstrumentation().getTargetContext(),
                "opened", notification("opened-session", "42"));
            JSONObject payload = awaitReceipt(captured).get(0);
            assertEquals("opened", payload.getString("kind"));
            assertEquals("opened-session", payload.getString("sessionId"));
            assertEquals(42L, payload.getLong("eventSeq"));
        } finally {
            PushReceiptReporter.setSink(null);
            PushReceiptReporter.setRegistrationIdLookup(null);
        }
    }

    @Test
    public void unifiedpushMessageReportsArrivedAndDropsMalformed() throws Exception {
        android.content.Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String endpoint = "https://ntfy.example.com/upTESTTOKEN";
        context.getSharedPreferences(CoHarnessPushService.UP_PREFERENCES, android.content.Context.MODE_PRIVATE)
            .edit().putString(CoHarnessPushService.UP_ENDPOINT, endpoint).apply();
        List<JSONObject> captured = new CopyOnWriteArrayList<>();
        PushReceiptReporter.setSink((origin, payload) -> { if (TEST_ORIGIN.equals(origin)) captured.add(payload); });
        try {
            String runtimeId = UUID.randomUUID().toString();
            CoHarnessPushService.handleUpMessage(context, new JSONObject()
                .put("title", "AI 回复完成").put("body", "点击查看回复")
                .put("sessionId", "up-arrival-session").put("runtimeId", runtimeId)
                .put("pushDeviceId", deviceId).put("eventSeq", "77").toString());
            List<JSONObject> receipts = awaitReceipt(captured);
            assertEquals(1, receipts.size());
            JSONObject payload = receipts.get(0);
            assertEquals("arrived", payload.getString("kind"));
            assertEquals("unifiedpush", payload.getString("provider"));
            assertEquals(endpoint, payload.getString("token"));
            assertEquals("up-arrival-session", payload.getString("sessionId"));
            assertEquals(runtimeId, payload.getString("runtimeId"));
            assertEquals(77L, payload.getLong("eventSeq"));
            CoHarnessPushService.handleUpMessage(context, "{not-json");
            CoHarnessPushService.handleUpMessage(context, new JSONObject()
                .put("sessionId", "no-runtime").toString());
            CoHarnessPushService.handleUpMessage(context, new JSONObject()
                .put("sessionId", "no-seq").put("runtimeId", runtimeId).toString());
            SystemClock.sleep(300);
            assertEquals(1, captured.size());
        } finally {
            PushReceiptReporter.setSink(null);
            context.getSharedPreferences(CoHarnessPushService.UP_PREFERENCES, android.content.Context.MODE_PRIVATE)
                .edit().remove(CoHarnessPushService.UP_ENDPOINT).apply();
        }
    }

    @Test
    public void unifiedpushLaunchIntentReportsOpenedOnce() throws Exception {
        android.content.Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String endpoint = "https://ntfy.example.com/upTESTTOKEN";
        context.getSharedPreferences(CoHarnessPushService.UP_PREFERENCES, android.content.Context.MODE_PRIVATE)
            .edit().putString(CoHarnessPushService.UP_ENDPOINT, endpoint).apply();
        List<JSONObject> captured = new CopyOnWriteArrayList<>();
        PushReceiptReporter.setSink((origin, payload) -> { if (TEST_ORIGIN.equals(origin)) captured.add(payload); });
        try (ActivityScenario<MainActivity> activity = ActivityScenario.launch(
            new Intent(context, MainActivity.class)
                .putExtra(NativePushStatusPlugin.EXTRA_PUSH_DEVICE, deviceId)
                .putExtra(NativePushStatusPlugin.EXTRA_SESSION_ID, "up-opened-session")
                .putExtra(NativePushStatusPlugin.EXTRA_RUNTIME_ID, "a1b2c3d4-e5f6-7890-abcd-ef1234567890")
                .putExtra(NativePushStatusPlugin.EXTRA_EVENT_SEQ, "88")
                .putExtra(NativePushStatusPlugin.EXTRA_PUSH_PROVIDER, "unifiedpush"))) {
            List<JSONObject> receipts = awaitReceipt(captured);
            assertEquals(1, receipts.size());
            JSONObject payload = receipts.get(0);
            assertEquals("opened", payload.getString("kind"));
            assertEquals("unifiedpush", payload.getString("provider"));
            assertEquals(endpoint, payload.getString("token"));
            assertEquals("a1b2c3d4-e5f6-7890-abcd-ef1234567890", payload.getString("runtimeId"));
            assertEquals(88L, payload.getLong("eventSeq"));
        } finally {
            PushReceiptReporter.setSink(null);
            context.getSharedPreferences(CoHarnessPushService.UP_PREFERENCES, android.content.Context.MODE_PRIVATE)
                .edit().remove(CoHarnessPushService.UP_ENDPOINT).apply();
        }
    }

    @Test
    public void unifiedpushRealDistributorDeliversPostedMessage() throws Exception {
        android.content.Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        java.util.List<String> distributors = org.unifiedpush.android.connector.UnifiedPush.getDistributors(context);
        org.junit.Assume.assumeTrue("no UnifiedPush distributor installed", !distributors.isEmpty());
        org.unifiedpush.android.connector.UnifiedPush.saveDistributor(context, distributors.get(0));
        try {
            org.unifiedpush.android.connector.UnifiedPush.register(
                context, org.unifiedpush.android.connector.ConstantsKt.INSTANCE_DEFAULT, null, null);
            String endpoint = null;
            long deadline = SystemClock.elapsedRealtime() + 15_000;
            while (SystemClock.elapsedRealtime() < deadline && endpoint == null) {
                String stored = CoHarnessPushService.storedEndpoint(context);
                if (!stored.isEmpty()) endpoint = stored;
                else SystemClock.sleep(100);
            }
            assertNotNull("distributor must issue an endpoint", endpoint);
            List<JSONObject> captured = new CopyOnWriteArrayList<>();
            PushReceiptReporter.setSink((origin, payload) -> { if (TEST_ORIGIN.equals(origin)) captured.add(payload); });
            try {
                String runtimeId = UUID.randomUUID().toString();
                String payload = new JSONObject()
                    .put("title", "AI 回复完成").put("body", "点击查看回复")
                    .put("sessionId", "up-e2e-session").put("runtimeId", runtimeId)
                    .put("pushDeviceId", deviceId).put("eventSeq", "99").toString();
                String deliveryEndpoint = endpoint;
                Exception[] postFailure = new Exception[1];
                Thread poster = new Thread(() -> {
                    try {
                        HttpURLConnection connection = (HttpURLConnection) new URL(deliveryEndpoint).openConnection();
                        connection.setRequestMethod("POST");
                        connection.setRequestProperty("content-type", "application/json");
                        connection.setConnectTimeout(10_000);
                        connection.setReadTimeout(10_000);
                        connection.setDoOutput(true);
                        connection.getOutputStream().write(payload.getBytes(StandardCharsets.UTF_8));
                        connection.getOutputStream().close();
                        connection.getInputStream().close();
                        connection.disconnect();
                    } catch (Exception error) {
                        postFailure[0] = error;
                    }
                }, "up-e2e-post");
                poster.start();
                poster.join(15_000);
                if (postFailure[0] != null) throw postFailure[0];
                List<JSONObject> receipts = awaitReceipt(captured, 30_000);
                assertEquals(1, receipts.size());
                JSONObject receipt = receipts.get(0);
                assertEquals("arrived", receipt.getString("kind"));
                assertEquals("unifiedpush", receipt.getString("provider"));
                assertEquals("up-e2e-session", receipt.getString("sessionId"));
                assertEquals(99L, receipt.getLong("eventSeq"));
            } finally {
                PushReceiptReporter.setSink(null);
            }
        } finally {
            context.getSharedPreferences(CoHarnessPushService.UP_PREFERENCES, android.content.Context.MODE_PRIVATE)
                .edit().remove(CoHarnessPushService.UP_ENDPOINT).apply();
        }
    }

    @Test
    public void malformedExtrasAndBadSequencesReportNothing() throws Exception {
        List<JSONObject> captured = new CopyOnWriteArrayList<>();
        PushReceiptReporter.setSink((origin, payload) -> { if (TEST_ORIGIN.equals(origin)) captured.add(payload); });
        try {
            android.content.Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
            NotificationMessage malformed = new NotificationMessage();
            malformed.notificationExtras = "{not-json";
            PushReceiptReporter.reportMessage(context, "arrived", malformed);
            PushReceiptReporter.reportMessage(context, "arrived", notification("missing-seq", ""));
            PushReceiptReporter.reportMessage(context, "arrived", notification("bad-seq-session", "not-a-number"));
            SystemClock.sleep(300);
            assertTrue(captured.isEmpty());
        } finally {
            PushReceiptReporter.setSink(null);
        }
    }
}
