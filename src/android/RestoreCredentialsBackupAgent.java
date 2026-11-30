package com.dualinventive.cordova.credentials;

import android.app.backup.BackupAgent;
import android.app.backup.BackupDataInput;
import android.app.backup.BackupDataOutput;
import android.content.Context;
import android.os.ParcelFileDescriptor;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;

import org.apache.cordova.ConfigXmlParser;
import org.apache.cordova.CordovaPreferences;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Tier 1 (background) restoration. It runs during device setup, before the user opens the
 * app, and signs the user in with the transferred restore key so a session already exists
 * on first launch.
 *
 * This agent is opt-in. Enable it from the app's config.xml (see README):
 *   - android:backupAgent pointing to this class, plus android:fullBackupOnly="true" so Auto
 *     Backup keeps working
 *   - preference RestoreCredentialsAuthOptionsUrl: GET, returns PublicKeyCredentialRequestOptions JSON
 *   - preference RestoreCredentialsAuthVerifyUrl: POST authenticationResponseJson, returns a session
 *
 * The verify response is stored in noBackupFilesDir. JavaScript collects it with
 * cordova.plugins.RestoreCredentials.consumeBackgroundRestoreResult().
 *
 * Push notifications are not restored automatically. If the app uses FCM, register a fresh
 * token with the backend once a session exists.
 */
public class RestoreCredentialsBackupAgent extends BackupAgent {

    private static final String TAG = "RestoreCredentials";
    private static final String RESULT_FILE = "restore_credentials_background_result.json";
    private static final String PREF_OPTIONS_URL = "RestoreCredentialsAuthOptionsUrl";
    private static final String PREF_VERIFY_URL = "RestoreCredentialsAuthVerifyUrl";
    private static final int HTTP_TIMEOUT_MS = 15_000;
    private static final long CREDENTIAL_TIMEOUT_S = 30;

    // Auto Backup (fullBackupOnly) handles app data; these legacy key/value hooks stay unused.
    @Override
    public void onBackup(ParcelFileDescriptor oldState, BackupDataOutput data, ParcelFileDescriptor newState) {
    }

    @Override
    public void onRestore(BackupDataInput data, int appVersionCode, ParcelFileDescriptor newState) {
    }

    @Override
    public void onRestoreFinished() {
        super.onRestoreFinished();
        if (!RestoreCredentialsHelper.isSupported()) return;

        CordovaPreferences prefs = loadPreferences(this);
        String optionsUrl = prefs.getString(PREF_OPTIONS_URL, null);
        String verifyUrl = prefs.getString(PREF_VERIFY_URL, null);
        if (isBlank(optionsUrl) || isBlank(verifyUrl)) {
            Log.w(TAG, "Background restore skipped: " + PREF_OPTIONS_URL + " / " + PREF_VERIFY_URL + " not configured");
            return;
        }

        // onRestoreFinished() must finish its work synchronously.
        try {
            String requestJson = http("GET", optionsUrl, null).body;
            String authenticationResponseJson = getRestoreCredentialBlocking(requestJson);
            if (authenticationResponseJson == null) {
                Log.i(TAG, "Background restore: no restore key on this device");
                return;
            }
            HttpResult verify = http("POST", verifyUrl, authenticationResponseJson);

            JSONObject result = new JSONObject();
            result.put("status", verify.status);
            result.put("serverResponse", verify.body);
            result.put("timestamp", System.currentTimeMillis());
            writeResult(this, result);
            Log.i(TAG, "Background restore finished with HTTP " + verify.status);
        } catch (Exception e) {
            // Tier 2 (the app calling getRestoreCredential on first launch) covers this.
            Log.w(TAG, "Background restore failed; foreground restore will retry", e);
        }
    }

    @Nullable
    private String getRestoreCredentialBlocking(String requestJson) throws Exception {
        CountDownLatch latch = new CountDownLatch(1);
        AtomicReference<String> value = new AtomicReference<>();
        AtomicReference<String> error = new AtomicReference<>();

        new RestoreCredentialsHelper(this).getRestoreCredential(this, requestJson,
                new RestoreCredentialsHelper.Callback<String>() {
                    @Override
                    public void onSuccess(@Nullable String result) {
                        value.set(result);
                        latch.countDown();
                    }

                    @Override
                    public void onError(@NonNull String code, @NonNull String message, @Nullable String type) {
                        error.set(code + ": " + message);
                        latch.countDown();
                    }
                });

        if (!latch.await(CREDENTIAL_TIMEOUT_S, TimeUnit.SECONDS)) {
            throw new IOException("Timed out waiting for restore credential");
        }
        if (error.get() != null) throw new IOException(error.get());
        return value.get();
    }

    // ---------------------------------------------------------------------------------------

    /** Returns the stored background result and deletes it, or null if there is none. */
    @Nullable
    static JSONObject consumeResult(Context context) {
        File file = resultFile(context);
        if (!file.exists()) return null;
        try (InputStream in = new FileInputStream(file)) {
            return new JSONObject(readAll(in));
        } catch (IOException | JSONException e) {
            Log.w(TAG, "Could not read background restore result", e);
            return null;
        } finally {
            //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
    }

    private static void writeResult(Context context, JSONObject result) throws IOException {
        try (OutputStream out = new FileOutputStream(resultFile(context))) {
            out.write(result.toString().getBytes(StandardCharsets.UTF_8));
        }
    }

    private static File resultFile(Context context) {
        return new File(context.getNoBackupFilesDir(), RESULT_FILE);
    }

    private static CordovaPreferences loadPreferences(Context context) {
        ConfigXmlParser parser = new ConfigXmlParser();
        parser.parse(context);
        return parser.getPreferences();
    }

    private static class HttpResult {
        final int status;
        final String body;

        HttpResult(int status, String body) {
            this.status = status;
            this.body = body;
        }
    }

    private static HttpResult http(String method, String url, @Nullable String jsonBody) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        try {
            conn.setRequestMethod(method);
            conn.setConnectTimeout(HTTP_TIMEOUT_MS);
            conn.setReadTimeout(HTTP_TIMEOUT_MS);
            conn.setRequestProperty("Accept", "application/json");
            if (jsonBody != null) {
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(jsonBody.getBytes(StandardCharsets.UTF_8));
                }
            }
            int status = conn.getResponseCode();
            InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String body = in != null ? readAll(in) : "";
            if (status >= 400 && "GET".equals(method)) {
                throw new IOException(method + " " + url + " returned HTTP " + status);
            }
            return new HttpResult(status, body);
        } finally {
            conn.disconnect();
        }
    }

    private static String readAll(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        byte[] chunk = new byte[4096];
        int n;
        while ((n = in.read(chunk)) != -1) buf.write(chunk, 0, n);
        return buf.toString("UTF-8");
    }

    private static boolean isBlank(@Nullable String s) {
        return s == null || s.trim().isEmpty();
    }
}
