package com.dualinventive.cordova.credentials;

import android.content.Context;
import android.os.Build;
import android.os.CancellationSignal;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.credentials.ClearCredentialStateRequest;
import androidx.credentials.CreateCredentialResponse;
import androidx.credentials.CreateRestoreCredentialRequest;
import androidx.credentials.CreateRestoreCredentialResponse;
import androidx.credentials.Credential;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.GetRestoreCredentialOption;
import androidx.credentials.RestoreCredential;
import androidx.credentials.exceptions.ClearCredentialException;
import androidx.credentials.exceptions.CreateCredentialCancellationException;
import androidx.credentials.exceptions.CreateCredentialException;
import androidx.credentials.exceptions.CreateCredentialProviderConfigurationException;
import androidx.credentials.exceptions.GetCredentialCancellationException;
import androidx.credentials.exceptions.GetCredentialException;
import androidx.credentials.exceptions.GetCredentialProviderConfigurationException;
import androidx.credentials.exceptions.NoCredentialException;
import androidx.credentials.exceptions.restorecredential.CreateRestoreCredentialDomException;
import androidx.credentials.exceptions.restorecredential.E2eeUnavailableException;

import java.io.File;
import java.io.IOException;
import java.util.Collections;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Restore Credentials logic shared by the Cordova plugin (foreground, tier 2) and the
 * BackupAgent (background, tier 1).
 */
public class RestoreCredentialsHelper {

    // Error codes surfaced to JavaScript.
    public static final String ERR_UNSUPPORTED = "UNSUPPORTED";
    public static final String ERR_PROVIDER_CONFIGURATION = "PROVIDER_CONFIGURATION";
    public static final String ERR_INVALID_REQUEST = "INVALID_REQUEST";
    public static final String ERR_CANCELLED = "CANCELLED";
    public static final String ERR_UNKNOWN = "UNKNOWN";

    /** Restore Credentials requires Android 9 (API 28) or higher. */
    public static final int MIN_SDK = Build.VERSION_CODES.P;

    // Kept in noBackupFilesDir so Auto Backup never copies it to a new device; otherwise the
    // new device would think it already has a restore key and never create its own.
    private static final String SYNC_MARKER = "has_synced_restore_credential";

    private static final ExecutorService EXECUTOR = Executors.newCachedThreadPool();

    public interface Callback<T> {
        void onSuccess(@Nullable T result);

        void onError(@NonNull String code, @NonNull String message, @Nullable String type);
    }

    public static class CreateResult {
        public final String registrationResponseJson;
        public final boolean isCloudBackupEnabled;

        CreateResult(String registrationResponseJson, boolean isCloudBackupEnabled) {
            this.registrationResponseJson = registrationResponseJson;
            this.isCloudBackupEnabled = isCloudBackupEnabled;
        }
    }

    private final Context context;
    private final CredentialManager credentialManager;

    public RestoreCredentialsHelper(@NonNull Context context) {
        this.context = context;
        this.credentialManager = CredentialManager.create(context);
    }

    public static boolean isSupported() {
        return Build.VERSION.SDK_INT >= MIN_SDK;
    }

    public static Executor executor() {
        return EXECUTOR;
    }

    // ---------------------------------------------------------------------------------------
    // Create
    // ---------------------------------------------------------------------------------------

    /**
     * Creates a restore key. Tries cloud backup first; if end-to-end encryption is unavailable
     * (no Google Backup or no screen lock), retries with cloud backup disabled so the key is
     * still transferred during a device-to-device restore.
     *
     * @param activityContext an Activity context
     */
    public void createRestoreCredential(@NonNull Context activityContext, @NonNull String requestJson,
                                        @NonNull Callback<CreateResult> callback) {
        if (!isSupported()) {
            callback.onError(ERR_UNSUPPORTED, "Restore Credentials requires Android 9 (API 28) or higher.", null);
            return;
        }
        create(activityContext, requestJson, true, callback);
    }

    private void create(Context activityContext, String requestJson, boolean cloudBackup,
                        Callback<CreateResult> callback) {
        final CreateRestoreCredentialRequest request;
        try {
            request = new CreateRestoreCredentialRequest(requestJson, cloudBackup);
        } catch (IllegalArgumentException e) {
            // Empty/invalid JSON or a user.id that isn't valid Base64URL.
            callback.onError(ERR_INVALID_REQUEST, messageOf(e), e.getClass().getName());
            return;
        }

        credentialManager.createCredentialAsync(activityContext, request, new CancellationSignal(), EXECUTOR,
                new CredentialManagerCallback<CreateCredentialResponse, CreateCredentialException>() {
                    @Override
                    public void onResult(CreateCredentialResponse response) {
                        if (response instanceof CreateRestoreCredentialResponse) {
                            String json = ((CreateRestoreCredentialResponse) response).getResponseJson();
                            callback.onSuccess(new CreateResult(json, cloudBackup));
                        } else {
                            callback.onError(ERR_UNKNOWN, "Unexpected response type: " + response.getType(), null);
                        }
                    }

                    @Override
                    public void onError(@NonNull CreateCredentialException e) {
                        if (cloudBackup && e instanceof E2eeUnavailableException) {
                            create(activityContext, requestJson, false, callback);
                            return;
                        }
                        callback.onError(createErrorCode(e), messageOf(e), e.getType());
                    }
                });
    }

    private static String createErrorCode(CreateCredentialException e) {
        if (e instanceof CreateRestoreCredentialDomException) return ERR_INVALID_REQUEST;
        if (e instanceof CreateCredentialProviderConfigurationException) return ERR_PROVIDER_CONFIGURATION;
        if (e instanceof CreateCredentialCancellationException) return ERR_CANCELLED;
        return ERR_UNKNOWN;
    }

    // ---------------------------------------------------------------------------------------
    // Get
    // ---------------------------------------------------------------------------------------

    /**
     * Gets the restore key transferred from the previous device. Calls back with {@code null}
     * when this device has no restore key.
     */
    public void getRestoreCredential(@NonNull Context context, @NonNull String requestJson,
                                     @NonNull Callback<String> callback) {
        if (!isSupported()) {
            callback.onError(ERR_UNSUPPORTED, "Restore Credentials requires Android 9 (API 28) or higher.", null);
            return;
        }

        final GetCredentialRequest request;
        try {
            // GetRestoreCredentialOption must be the only option in the request.
            request = new GetCredentialRequest(
                    Collections.<androidx.credentials.CredentialOption>singletonList(
                            new GetRestoreCredentialOption(requestJson)));
        } catch (IllegalArgumentException e) {
            callback.onError(ERR_INVALID_REQUEST, messageOf(e), e.getClass().getName());
            return;
        }

        credentialManager.getCredentialAsync(context, request, new CancellationSignal(), EXECUTOR,
                new CredentialManagerCallback<GetCredentialResponse, GetCredentialException>() {
                    @Override
                    public void onResult(GetCredentialResponse response) {
                        Credential credential = response.getCredential();
                        // The credential is a RestoreCredential, not a PublicKeyCredential.
                        if (credential instanceof RestoreCredential) {
                            callback.onSuccess(((RestoreCredential) credential).getAuthenticationResponseJson());
                        } else {
                            callback.onError(ERR_UNKNOWN, "Unexpected credential type: " + credential.getType(), null);
                        }
                    }

                    @Override
                    public void onError(@NonNull GetCredentialException e) {
                        if (e instanceof NoCredentialException) {
                            callback.onSuccess(null);
                        } else if (e instanceof GetCredentialProviderConfigurationException) {
                            callback.onError(ERR_PROVIDER_CONFIGURATION, messageOf(e), e.getType());
                        } else if (e instanceof GetCredentialCancellationException) {
                            callback.onError(ERR_CANCELLED, messageOf(e), e.getType());
                        } else {
                            callback.onError(ERR_UNKNOWN, messageOf(e), e.getType());
                        }
                    }
                });
    }

    // ---------------------------------------------------------------------------------------
    // Clear
    // ---------------------------------------------------------------------------------------

    /**
     * Signs out fully: clears the credential provider session state, then deletes the restore
     * key (a default ClearCredentialStateRequest leaves the restore key in place), then deletes
     * the local sync marker.
     */
    public void clearRestoreCredential(@NonNull Callback<Void> callback) {
        setSynced(false);
        if (!isSupported()) {
            callback.onSuccess(null);
            return;
        }

        credentialManager.clearCredentialStateAsync(new ClearCredentialStateRequest(), new CancellationSignal(), EXECUTOR,
                new CredentialManagerCallback<Void, ClearCredentialException>() {
                    @Override
                    public void onResult(Void unused) {
                        clearRestoreKey(callback);
                    }

                    @Override
                    public void onError(@NonNull ClearCredentialException e) {
                        // Still delete the restore key: that is the security-critical part.
                        clearRestoreKey(callback);
                    }
                });
    }

    private void clearRestoreKey(Callback<Void> callback) {
        ClearCredentialStateRequest request =
                new ClearCredentialStateRequest(ClearCredentialStateRequest.TYPE_CLEAR_RESTORE_CREDENTIAL);
        credentialManager.clearCredentialStateAsync(request, new CancellationSignal(), EXECUTOR,
                new CredentialManagerCallback<Void, ClearCredentialException>() {
                    @Override
                    public void onResult(Void unused) {
                        callback.onSuccess(null);
                    }

                    @Override
                    public void onError(@NonNull ClearCredentialException e) {
                        callback.onError(ERR_UNKNOWN, messageOf(e), e.getType());
                    }
                });
    }

    // ---------------------------------------------------------------------------------------
    // Local sync marker
    // ---------------------------------------------------------------------------------------

    public boolean isSynced() {
        return markerFile().exists();
    }

    public void setSynced(boolean synced) {
        File marker = markerFile();
        if (synced) {
            try {
                //noinspection ResultOfMethodCallIgnored
                marker.createNewFile();
            } catch (IOException ignored) {
                // Worst case the app creates the restore key again on next launch.
            }
        } else {
            //noinspection ResultOfMethodCallIgnored
            marker.delete();
        }
    }

    private File markerFile() {
        return new File(context.getNoBackupFilesDir(), SYNC_MARKER);
    }

    static String messageOf(Throwable t) {
        CharSequence msg = t instanceof CreateCredentialException
                ? ((CreateCredentialException) t).getErrorMessage()
                : t instanceof GetCredentialException
                ? ((GetCredentialException) t).getErrorMessage()
                : t instanceof ClearCredentialException
                ? ((ClearCredentialException) t).getErrorMessage()
                : t.getMessage();
        return msg != null ? msg.toString() : t.getClass().getSimpleName();
    }
}
