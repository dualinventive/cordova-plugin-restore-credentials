package com.dualinventive.cordova.credentials;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;

import org.apache.cordova.CallbackContext;
import org.apache.cordova.CordovaPlugin;
import org.apache.cordova.PluginResult;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Cordova bridge for Android Credential Manager Restore Credentials.
 *
 * Actions:
 *   isSupported                      -> boolean
 *   createRestoreCredential(json)    -> { registrationResponseJson, isCloudBackupEnabled }
 *   getRestoreCredential(json)       -> { authenticationResponseJson } | null (no restore key)
 *   clearRestoreCredential           -> void
 *   isRestoreCredentialSynced        -> boolean
 *   setRestoreCredentialSynced(bool) -> void
 *   consumeBackgroundRestoreResult   -> object | null (what the BackupAgent left behind)
 *
 * Errors are { code, message, type }.
 */
public class RestoreCredentials extends CordovaPlugin {

    private RestoreCredentialsHelper helper;

    @Override
    protected void pluginInitialize() {
        helper = new RestoreCredentialsHelper(cordova.getContext().getApplicationContext());
    }

    @Override
    public boolean execute(String action, JSONArray args, CallbackContext callbackContext) throws JSONException {
        switch (action) {
            case "isSupported":
                callbackContext.sendPluginResult(new PluginResult(PluginResult.Status.OK, RestoreCredentialsHelper.isSupported()));
                return true;

            case "createRestoreCredential":
                createRestoreCredential(args.optString(0, ""), callbackContext);
                return true;

            case "getRestoreCredential":
                getRestoreCredential(args.optString(0, ""), callbackContext);
                return true;

            case "clearRestoreCredential":
                helper.clearRestoreCredential(new RestoreCredentialsHelper.Callback<Void>() {
                    @Override
                    public void onSuccess(@Nullable Void result) {
                        callbackContext.success();
                    }

                    @Override
                    public void onError(@NonNull String code, @NonNull String message, @Nullable String type) {
                        sendError(callbackContext, code, message, type);
                    }
                });
                return true;

            case "isRestoreCredentialSynced":
                callbackContext.sendPluginResult(new PluginResult(PluginResult.Status.OK, helper.isSynced()));
                return true;

            case "setRestoreCredentialSynced":
                helper.setSynced(args.optBoolean(0, true));
                callbackContext.success();
                return true;

            case "consumeBackgroundRestoreResult":
                cordova.getThreadPool().execute(() -> {
                    JSONObject result = RestoreCredentialsBackupAgent.consumeResult(cordova.getContext());
                    if (result == null) {
                        callbackContext.sendPluginResult(new PluginResult(PluginResult.Status.OK, (String) null));
                    } else {
                        callbackContext.success(result);
                    }
                });
                return true;

            default:
                return false;
        }
    }

    private void createRestoreCredential(String requestJson, CallbackContext callbackContext) {
        helper.createRestoreCredential(cordova.getActivity(), requestJson,
                new RestoreCredentialsHelper.Callback<RestoreCredentialsHelper.CreateResult>() {
                    @Override
                    public void onSuccess(@Nullable RestoreCredentialsHelper.CreateResult result) {
                        try {
                            JSONObject json = new JSONObject();
                            json.put("registrationResponseJson", result.registrationResponseJson);
                            json.put("isCloudBackupEnabled", result.isCloudBackupEnabled);
                            callbackContext.success(json);
                        } catch (JSONException e) {
                            sendError(callbackContext, RestoreCredentialsHelper.ERR_UNKNOWN, e.getMessage(), null);
                        }
                    }

                    @Override
                    public void onError(@NonNull String code, @NonNull String message, @Nullable String type) {
                        sendError(callbackContext, code, message, type);
                    }
                });
    }

    private void getRestoreCredential(String requestJson, CallbackContext callbackContext) {
        helper.getRestoreCredential(cordova.getActivity(), requestJson,
                new RestoreCredentialsHelper.Callback<String>() {
                    @Override
                    public void onSuccess(@Nullable String authenticationResponseJson) {
                        if (authenticationResponseJson == null) {
                            callbackContext.sendPluginResult(new PluginResult(PluginResult.Status.OK, (String) null));
                            return;
                        }
                        try {
                            JSONObject json = new JSONObject();
                            json.put("authenticationResponseJson", authenticationResponseJson);
                            callbackContext.success(json);
                        } catch (JSONException e) {
                            sendError(callbackContext, RestoreCredentialsHelper.ERR_UNKNOWN, e.getMessage(), null);
                        }
                    }

                    @Override
                    public void onError(@NonNull String code, @NonNull String message, @Nullable String type) {
                        sendError(callbackContext, code, message, type);
                    }
                });
    }

    private static void sendError(CallbackContext callbackContext, String code, String message, @Nullable String type) {
        JSONObject err = new JSONObject();
        try {
            err.put("code", code);
            err.put("message", message);
            if (type != null) err.put("type", type);
        } catch (JSONException ignored) {
        }
        callbackContext.error(err);
    }
}
