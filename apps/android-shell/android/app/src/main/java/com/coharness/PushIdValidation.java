package com.coharness;

import java.util.regex.Pattern;

/**
 * Validates the session/runtime identity pair that every push path forwards into the internal
 * MainActivity. Genuine notification payloads are validated before their launch Intent is built;
 * this predicate gives the activity-side entry point the same bar, so a forged Intent from another
 * installed application cannot inject malformed identities into the web layer or a receipt report.
 */
public final class PushIdValidation {
    static String boundOrigin(String origin, String registered, String delivered) {
        if (origin == null || origin.isEmpty() || registered == null || registered.isEmpty()) return null;
        return registered.equals(delivered) ? origin : null;
    }

    private static final Pattern RUNTIME_ID = Pattern.compile("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$");

    private PushIdValidation() {}

    /**
     * @param sessionId - session identity extra; surrounding whitespace is ignored, only emptiness is rejected.
     * @param runtimeId - runtime identity extra; surrounding whitespace is ignored, the core must be a canonical lowercase UUID.
     * @return whether the pair is well-formed enough to reach the web layer or a receipt report.
     */
    public static boolean validSessionRuntimeIds(String sessionId, String runtimeId) {
        if (sessionId == null || sessionId.trim().isEmpty()) return false;
        return runtimeId != null && RUNTIME_ID.matcher(runtimeId.trim()).matches();
    }
}
