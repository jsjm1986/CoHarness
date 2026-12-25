package com.coharness;

import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.webkit.CookieManager;
import android.webkit.WebStorage;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.CapConfig;
import com.getcapacitor.PluginHandle;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {

    private static final String PREFS = "coharness_runtime";
    private static final String KEY_LAST_ORIGIN = "lastOrigin";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        ServerStore store = new ServerStore(this);
        String origin = store.getActive();
        if (origin == null) {
            // Process restoration can revive this activity after the active
            // server was removed; route back through configuration.
            super.onCreate(savedInstanceState);
            startActivity(new Intent(this, ServerConfigActivity.class));
            finish();
            return;
        }

        clearStorageIfServerChanged(origin);
        this.config = buildServerConfig(origin);

        if (BuildConfig.NATIVE_PUSH_ENABLED) {
            registerPlugin(NativePushStatusPlugin.class);
        }
        super.onCreate(savedInstanceState);
        if (!BuildConfig.NATIVE_PUSH_ENABLED) return;
        PluginHandle handle = getBridge() == null ? null : getBridge().getPlugin("NativePushStatus");
        if (handle != null && handle.getInstance() instanceof NativePushStatusPlugin) {
            ((NativePushStatusPlugin) handle.getInstance()).handleInitialIntent(getIntent());
        }
    }

    /**
     * Build the runtime configuration for the active server. The Builder does
     * not inherit anything from capacitor.config.json, so every value the
     * declared config carries is copied explicitly — including the plugins
     * object, which would otherwise silently drop the push presentation
     * options, and the logging/initial-focus flags, whose Builder defaults
     * invert the declared ones.
     */
    private CapConfig buildServerConfig(String origin) {
        CapConfig declared = CapConfig.loadDefault(this);
        String host = java.net.URI.create(origin).getHost();
        int port = java.net.URI.create(origin).getPort();
        String allowHost = port == -1 ? host : host + ":" + port;
        CapConfig.Builder builder = new CapConfig.Builder(this)
            .setServerUrl(origin + "/")
            .setAllowNavigation(new String[] { allowHost })
            .setHTML5mode(declared.isHTML5Mode())
            .setHostname(declared.getHostname())
            .setAndroidScheme(declared.getAndroidScheme())
            .setErrorPath(declared.getErrorPath())
            .setStartPath(declared.getStartPath())
            .setLoggingEnabled(declared.isLoggingEnabled())
            .setInitialFocus(declared.isInitialFocus())
            .setCaptureInput(declared.isInputCaptured())
            .setUseLegacyBridge(declared.isUsingLegacyBridge())
            .setResolveServiceWorkerRequests(declared.isResolveServiceWorkerRequests())
            .setZoomableWebView(declared.isZoomableWebView())
            .setAllowMixedContent(declared.isMixedContentAllowed())
            .setWebContentsDebuggingEnabled(declared.isWebContentsDebuggingEnabled());
        if (declared.getOverriddenUserAgentString() != null) {
            builder.setOverriddenUserAgentString(declared.getOverriddenUserAgentString());
        }
        if (declared.getAppendedUserAgentString() != null) {
            builder.setAppendedUserAgentString(declared.getAppendedUserAgentString());
        }
        if (declared.getBackgroundColor() != null) {
            builder.setBackgroundColor(declared.getBackgroundColor());
        }
        try {
            JSONObject root = new JSONObject(readAsset("capacitor.config.json"));
            JSONObject plugins = root.optJSONObject("plugins");
            if (plugins != null) {
                builder.setPluginsConfiguration(plugins);
            }
        } catch (Exception e) {
            // A missing or corrupt asset falls back to no plugin configuration;
            // the bridge logs the parse failure through the standard logger.
        }
        return builder.create();
    }

    /**
     * Mobile keeps one server session at a time: crossing origins replaces the
     * WebView storage wholesale so cookies and site data never leak between
     * deployments. Same-origin reconnects keep their login state.
     */
    private void clearStorageIfServerChanged(String origin) {
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        String last = prefs.getString(KEY_LAST_ORIGIN, null);
        if (origin.equals(last)) return;
        if (last != null) {
            WebStorage.getInstance().deleteAllData();
            CookieManager.getInstance().removeAllCookies(null);
            CookieManager.getInstance().flush();
        }
        prefs.edit().putString(KEY_LAST_ORIGIN, origin).apply();
    }

    private String readAsset(String name) throws java.io.IOException {
        try (InputStream input = getAssets().open(name)) {
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            int read;
            while ((read = input.read(buffer)) != -1) {
                output.write(buffer, 0, read);
            }
            return output.toString(StandardCharsets.UTF_8.name());
        }
    }
}
