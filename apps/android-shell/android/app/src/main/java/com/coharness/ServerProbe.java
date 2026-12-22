package com.coharness;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/**
 * Identity probe for candidate servers, mirroring the desktop shell's probe
 * contract: GET /.well-known/coharness must answer JSON with
 * product == "coharness". The probe is what stops typos and foreign addresses
 * from becoming confusing half-broken WebView sessions.
 */
public class ServerProbe {

    public enum Status {
        OK,
        UNREACHABLE,
        HTTP_STATUS,
        NOT_COHARNESS,
        INVALID_BODY
    }

    public static class Result {
        public final Status status;
        public final String instanceName;
        public final String version;
        public final int httpCode;
        public final String detail;

        private Result(Status status, String instanceName, String version, int httpCode, String detail) {
            this.status = status;
            this.instanceName = instanceName;
            this.version = version;
            this.httpCode = httpCode;
            this.detail = detail;
        }

        static Result ok(String instanceName, String version) {
            return new Result(Status.OK, instanceName, version, 200, null);
        }

        static Result fail(Status status, int httpCode, String detail) {
            return new Result(status, null, null, httpCode, detail);
        }
    }

    private static final int TIMEOUT_MS = 8000;
    private static final int MAX_BODY = 16 * 1024;

    /** Run the probe synchronously; callers must stay off the main thread. */
    public static Result probe(String origin) {
        HttpURLConnection connection = null;
        try {
            URL url = new URL(origin + "/.well-known/coharness");
            connection = (HttpURLConnection) url.openConnection();
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            connection.setRequestProperty("Accept", "application/json");
            connection.setInstanceFollowRedirects(false);
            int code = connection.getResponseCode();
            if (code != 200) {
                return Result.fail(Status.HTTP_STATUS, code, null);
            }
            StringBuilder body = new StringBuilder();
            try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8)
            )) {
                char[] buffer = new char[2048];
                int read;
                while ((read = reader.read(buffer)) != -1) {
                    body.append(buffer, 0, read);
                    if (body.length() > MAX_BODY) {
                        return Result.fail(Status.INVALID_BODY, code, "oversized body");
                    }
                }
            }
            JSONObject json = new JSONObject(body.toString());
            if (!"coharness".equals(json.optString("product"))) {
                return Result.fail(Status.NOT_COHARNESS, code, null);
            }
            return Result.ok(json.optString("instanceName", ""), json.optString("version", ""));
        } catch (java.net.SocketTimeoutException | java.net.ConnectException | java.net.UnknownHostException e) {
            return Result.fail(Status.UNREACHABLE, 0, e.getMessage());
        } catch (org.json.JSONException e) {
            return Result.fail(Status.INVALID_BODY, 200, e.getMessage());
        } catch (Exception e) {
            return Result.fail(Status.UNREACHABLE, 0, e.getMessage());
        } finally {
            if (connection != null) connection.disconnect();
        }
    }
}
