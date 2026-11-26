var exec = require('cordova/exec');

var SERVICE = 'RestoreCredentials';

function toJson(value) {
    return typeof value === 'string' ? value : JSON.stringify(value);
}

/**
 * Calls a native action. Returns a Promise, and also calls the optional
 * success/error callbacks.
 */
function call(action, args, success, error) {
    return new Promise(function (resolve, reject) {
        exec(
            function (result) {
                if (typeof success === 'function') success(result);
                resolve(result);
            },
            function (err) {
                if (typeof err === 'string') err = { code: 'UNKNOWN', message: err };
                if (typeof error === 'function') error(err);
                reject(err);
            },
            SERVICE,
            action,
            args
        );
    });
}

/** Error codes that may appear in a rejection's `code` field. */
exports.ErrorCode = {
    UNSUPPORTED: 'UNSUPPORTED',                       // not Android 9+ (or not Android)
    PROVIDER_CONFIGURATION: 'PROVIDER_CONFIGURATION', // no / outdated Google Play services
    INVALID_REQUEST: 'INVALID_REQUEST',               // request JSON isn't valid WebAuthn
    CANCELLED: 'CANCELLED',
    UNKNOWN: 'UNKNOWN'
};

/** Resolves true when the device supports Restore Credentials (Android 9+). */
exports.isSupported = function (success, error) {
    return call('isSupported', [], success, error);
};

/**
 * Creates a restore key on the current device. Call it after sign-in or registration,
 * and on startup when the user is signed in but isRestoreCredentialSynced() is false.
 *
 * @param {string|object} requestJson PublicKeyCredentialCreationOptions from your server
 * @returns {Promise<{registrationResponseJson: string, isCloudBackupEnabled: boolean}>}
 *   Send registrationResponseJson to your server, then call setRestoreCredentialSynced(true).
 */
exports.createRestoreCredential = function (requestJson, success, error) {
    return call('createRestoreCredential', [toJson(requestJson)], success, error);
};

/**
 * Gets the restore key transferred from the previous device. Call it on first launch
 * when there is no local session.
 *
 * @param {string|object} requestJson PublicKeyCredentialRequestOptions from your server
 *   (unauthenticated endpoint, allowCredentials empty)
 * @returns {Promise<{authenticationResponseJson: string} | null>} null if there is no
 *   restore key. Send authenticationResponseJson to your server to get a session.
 */
exports.getRestoreCredential = function (requestJson, success, error) {
    return call('getRestoreCredential', [toJson(requestJson)], success, error);
};

/**
 * Deletes the restore key and the local sync flag. Call it on sign-out, including when
 * the server invalidates the session (for example HTTP 401).
 */
exports.clearRestoreCredential = function (success, error) {
    return call('clearRestoreCredential', [], success, error);
};

/**
 * Resolves true when this device has already registered its restore key with the server.
 * The flag is stored outside of Auto Backup, so it is false on a newly restored device.
 */
exports.isRestoreCredentialSynced = function (success, error) {
    return call('isRestoreCredentialSynced', [], success, error);
};

/** Sets the local sync flag. Call it after your server has stored the restore key. */
exports.setRestoreCredentialSynced = function (synced, success, error) {
    return call('setRestoreCredentialSynced', [synced !== false], success, error);
};

/**
 * Returns what the background BackupAgent stored during device setup, and removes it:
 * { status, serverResponse, timestamp }, or null. Only relevant if the app enabled
 * RestoreCredentialsBackupAgent.
 */
exports.consumeBackgroundRestoreResult = function (success, error) {
    return call('consumeBackgroundRestoreResult', [], success, error);
};
