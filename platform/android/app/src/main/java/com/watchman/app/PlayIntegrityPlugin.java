package com.watchman.app;

import android.content.pm.PackageInfo;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.play.core.integrity.IntegrityManager;
import com.google.android.play.core.integrity.IntegrityManagerFactory;
import com.google.android.play.core.integrity.IntegrityTokenRequest;

/**
 * Google Play Integrity token requests for the signed-in Android app.
 * Reject messages are codes only; tokens are returned to the web layer and
 * verified server-side by the verify-play-integrity Edge Function.
 */
@CapacitorPlugin(name = "PlayIntegrity")
public class PlayIntegrityPlugin extends Plugin {

    @PluginMethod
    public void isSupported(PluginCall call) {
        JSObject result = new JSObject();
        result.put("supported", isPlayIntegritySupported());
        call.resolve(result);
    }

    /**
     * Play Integrity can only mint a token when Google Play services is
     * present and enabled on the device (the Play Core integrity client
     * talks to Play services) and the Play Store app itself is installed
     * and enabled. Devices without either (for example sideloaded builds on
     * devices without Play, or a disabled Play services) can never mint a
     * token, so report unsupported instead of letting the caller attempt a
     * request that is bound to fail. play-services-base (GoogleApiAvailability)
     * is not a compile dependency of this app, so probe the two system
     * packages Play Core needs through PackageManager instead.
     */
    private boolean isPlayIntegritySupported() {
        return isPackagePresentAndEnabled("com.google.android.gms")
                && isPackagePresentAndEnabled("com.android.vending");
    }

    private boolean isPackagePresentAndEnabled(String packageName) {
        try {
            PackageInfo info = getContext().getPackageManager().getPackageInfo(packageName, 0);
            return info.applicationInfo != null && info.applicationInfo.enabled;
        } catch (Exception ignored) {
            return false;
        }
    }

    @PluginMethod
    public void requestIntegrityToken(PluginCall call) {
        String nonceText = trimmedOrEmpty(call.getString("nonce"));
        if (nonceText.isEmpty()) {
            call.reject("INVALID_NONCE", "INVALID_NONCE");
            return;
        }
        byte[] nonce;
        try {
            nonce = decodeBase64Url(nonceText);
        } catch (Exception ignored) {
            call.reject("INVALID_NONCE", "INVALID_NONCE");
            return;
        }
        if (nonce == null || nonce.length < 16) {
            call.reject("INVALID_NONCE", "INVALID_NONCE");
            return;
        }

        Long cloudProjectNumber = readCloudProjectNumber(call);
        if (cloudProjectNumber != null && cloudProjectNumber.longValue() <= 0L) {
            call.reject("INVALID_CLOUD_PROJECT_NUMBER", "INVALID_CLOUD_PROJECT_NUMBER");
            return;
        }

        try {
            IntegrityTokenRequest.Builder builder = IntegrityTokenRequest.builder()
                    .setNonce(nonceText);
            if (cloudProjectNumber != null) {
                builder.setCloudProjectNumber(cloudProjectNumber.longValue());
            }
            IntegrityManager manager = IntegrityManagerFactory.create(getContext());
            manager.requestIntegrityToken(builder.build())
                    .addOnSuccessListener(result -> {
                        JSObject data = new JSObject();
                        data.put("token", result.token());
                        call.resolve(data);
                    })
                    .addOnFailureListener(error -> call.reject("INTEGRITY_TOKEN_FAILED", "INTEGRITY_TOKEN_FAILED"));
        } catch (Exception ignored) {
            call.reject("INTEGRITY_TOKEN_FAILED", "INTEGRITY_TOKEN_FAILED");
        }
    }

    /** Accepts a JS number (org.json may surface it as Long/Double/Integer) or a numeric string. */
    private static Long readCloudProjectNumber(PluginCall call) {
        Object value = call.getData().opt("cloudProjectNumber");
        if (value == null || (value instanceof String && ((String) value).trim().isEmpty())) {
            return null;
        }
        if (value instanceof Number) {
            return Long.valueOf(((Number) value).longValue());
        }
        try {
            return Long.valueOf(((String) value).trim());
        } catch (Exception ignored) {
            return Long.valueOf(-1L);
        }
    }

    private static byte[] decodeBase64Url(String value) {
        // Normalise the URL-safe alphabet and restore any stripped padding
        // before decoding with the standard decoder.
        String normalized = value.trim().replace('-', '+').replace('_', '/');
        int padding = (4 - (normalized.length() % 4)) % 4;
        StringBuilder padded = new StringBuilder(normalized);
        for (int i = 0; i < padding; i++) {
            padded.append('=');
        }
        return Base64.decode(padded.toString(), Base64.DEFAULT);
    }

    private static String trimmedOrEmpty(String value) {
        return value == null ? "" : value.trim();
    }
}
