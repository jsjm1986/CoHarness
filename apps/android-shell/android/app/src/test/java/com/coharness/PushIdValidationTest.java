package com.coharness;

import static org.junit.Assert.*;

import org.junit.Test;

/** Host-side verification of the push identity bar shared by every push path and the activity entry point. */
public class PushIdValidationTest {

    @Test
    public void genuinePairsPass() {
        assertTrue(PushIdValidation.validSessionRuntimeIds("session-17", "a1b2c3d4-e5f6-7890-abcd-ef1234567890"));
        assertTrue(PushIdValidation.validSessionRuntimeIds(" session-17 ", " a1b2c3d4-e5f6-7890-abcd-ef1234567890 "));
    }

    @Test
    public void emptySessionsFail() {
        assertFalse(PushIdValidation.validSessionRuntimeIds(null, "a1b2c3d4-e5f6-7890-abcd-ef1234567890"));
        assertFalse(PushIdValidation.validSessionRuntimeIds("", "a1b2c3d4-e5f6-7890-abcd-ef1234567890"));
        assertFalse(PushIdValidation.validSessionRuntimeIds("   ", "a1b2c3d4-e5f6-7890-abcd-ef1234567890"));
    }

    @Test
    public void malformedRuntimeIdsFail() {
        assertFalse(PushIdValidation.validSessionRuntimeIds("session-17", null));
        assertFalse(PushIdValidation.validSessionRuntimeIds("session-17", ""));
        assertFalse(PushIdValidation.validSessionRuntimeIds("session-17", "not-a-uuid"));
        assertFalse(PushIdValidation.validSessionRuntimeIds("session-17", "A1B2C3D4-E5F6-7890-ABCD-EF1234567890"));
        assertFalse(PushIdValidation.validSessionRuntimeIds("session-17", "a1b2c3d4e5f67890abcdef1234567890"));
        assertFalse(PushIdValidation.validSessionRuntimeIds("session-17", "a1b2c3d4-e5f6-7890-abcd-ef1234567890-extra"));
        assertFalse(PushIdValidation.validSessionRuntimeIds("session-17", "a1b2c3d4-e5f6-7890-abcd-ef123456789"));
    }

    @Test
    public void onlyTheCurrentRegistrationResolvesToTheSelectedOrigin() {
        String active = "https://team.example";
        org.junit.Assert.assertEquals(active, PushIdValidation.boundOrigin(active, "selected", "selected"));
        org.junit.Assert.assertNull(PushIdValidation.boundOrigin(active, "selected", "old"));
        org.junit.Assert.assertNull(PushIdValidation.boundOrigin(active, null, null));
        org.junit.Assert.assertNull(PushIdValidation.boundOrigin(active, "", ""));
        org.junit.Assert.assertNull(PushIdValidation.boundOrigin(null, "selected", "selected"));
    }
}
