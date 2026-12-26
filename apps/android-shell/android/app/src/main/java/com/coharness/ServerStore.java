package com.coharness;

import android.content.Context;
import android.content.SharedPreferences;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Persisted server registry for the shell. Mirrors the desktop shell's
 * servers.json contract: a list of normalized origin entries plus the active
 * selection. Mobile keeps one active server at a time (switching replaces the
 * WebView storage) instead of the desktop's parallel partitions.
 */
public class ServerStore {

    public static class Entry {
        public final String origin;
        public final String label;
        public final long addedAt;

        Entry(String origin, String label, long addedAt) {
            this.origin = origin;
            this.label = label;
            this.addedAt = addedAt;
        }

        JSONObject toJson() throws JSONException {
            JSONObject json = new JSONObject();
            json.put("origin", origin);
            json.put("label", label);
            json.put("addedAt", addedAt);
            return json;
        }
    }

    private static final String PREFS = "coharness_servers";
    private static final String KEY_SERVERS = "servers";
    private static final String KEY_ACTIVE = "active";
    private static final String KEY_PUSH_DEVICE = "pushDeviceId";

    // WebView and notification callbacks may hold different ServerStore instances.
    private static final Object SELECTION_LOCK = new Object();
    private final SharedPreferences prefs;

    public ServerStore(Context context) {
        this.prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** Normalize user input to a bare https/http origin, or null when invalid. */
    public static String normalizeOrigin(String raw) {
        if (raw == null) return null;
        String input = raw.trim();
        if (input.isEmpty()) return null;
        if (!input.contains("://")) input = "https://" + input;
        java.net.URI uri;
        try {
            uri = new java.net.URI(input);
        } catch (java.net.URISyntaxException e) {
            return null;
        }
        String scheme = uri.getScheme();
        if (scheme == null || !(scheme.equals("https") || scheme.equals("http"))) return null;
        String host = uri.getHost();
        if (host == null || host.isEmpty()) return null;
        int port = uri.getPort();
        boolean defaultPort = (scheme.equals("https") && port == 443) || (scheme.equals("http") && port == 80);
        StringBuilder origin = new StringBuilder(scheme).append("://").append(host);
        if (port != -1 && !defaultPort) origin.append(':').append(port);
        return origin.toString();
    }

    public List<Entry> list() {
        List<Entry> entries = new ArrayList<>();
        String raw = prefs.getString(KEY_SERVERS, "[]");
        try {
            JSONArray array = new JSONArray(raw);
            for (int i = 0; i < array.length(); i++) {
                JSONObject item = array.getJSONObject(i);
                entries.add(new Entry(item.getString("origin"), item.optString("label", ""), item.optLong("addedAt", 0)));
            }
        } catch (JSONException ignored) {
            // A corrupted registry is equivalent to an empty one; the next save rewrites it.
        }
        return entries;
    }

    public Entry find(String origin) {
        for (Entry entry : list()) {
            if (entry.origin.equals(origin)) return entry;
        }
        return null;
    }

    public void add(Entry entry) {
        List<Entry> entries = list();
        entries.removeIf(e -> e.origin.equals(entry.origin));
        entries.add(entry);
        save(entries);
    }

    public void remove(String origin) {
        List<Entry> entries = list();
        entries.removeIf(e -> e.origin.equals(origin));
        save(entries);
        synchronized (SELECTION_LOCK) {
            if (origin.equals(getActive())) {
                prefs.edit().remove(KEY_ACTIVE).remove(KEY_PUSH_DEVICE).apply();
            }
        }
    }

    public String getActive() {
        return prefs.getString(KEY_ACTIVE, null);
    }

    public void setActive(String origin) {
        synchronized (SELECTION_LOCK) {
            SharedPreferences.Editor editor = prefs.edit().putString(KEY_ACTIVE, origin);
            if (!origin.equals(getActive()) || !prefs.contains(KEY_PUSH_DEVICE)) {
                editor.putString(KEY_PUSH_DEVICE, "ch-" + java.util.UUID.randomUUID());
            }
            editor.apply();
        }
    }

    /** Return a registration id only to the WebView displaying the active server. */
    String pushDeviceId(String webOrigin) {
        synchronized (SELECTION_LOCK) {
            String active = getActive();
            if (active == null || !active.equals(normalizeOrigin(webOrigin))) return null;
            if (!prefs.contains(KEY_PUSH_DEVICE)) setActive(active);
            return prefs.getString(KEY_PUSH_DEVICE, null);
        }
    }

    /** Resolve both fields from one snapshot so a server switch cannot retarget an old delivery. */
    String pushOrigin(String deviceId) {
        java.util.Map<String, ?> values = prefs.getAll();
        return PushIdValidation.boundOrigin((String) values.get(KEY_ACTIVE), (String) values.get(KEY_PUSH_DEVICE), deviceId);
    }

    private void save(List<Entry> entries) {
        JSONArray array = new JSONArray();
        for (Entry entry : entries) {
            try {
                array.put(entry.toJson());
            } catch (JSONException ignored) {
                // Entry fields are plain strings and longs; serialization cannot fail.
            }
        }
        prefs.edit().putString(KEY_SERVERS, array.toString()).apply();
    }
}
