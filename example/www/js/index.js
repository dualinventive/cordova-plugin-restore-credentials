/*
 * Example of the Restore Credentials lifecycle:
 *
 *  Previous device: sign in -> createRestoreCredential -> server stores key -> setRestoreCredentialSynced
 *  New device:      first launch, no session -> getRestoreCredential -> server verifies -> session
 *  Sign-out:        clearRestoreCredential (also when the server answers 401)
 *
 * The backend is ../../example-backend when a server URL is set, otherwise an in-app mock.
 * The session is kept in memory here. A real app persists its session token.
 */
document.addEventListener('deviceready', onDeviceReady, false);

var RC;
var session = null; // { token, username }

function $(id) { return document.getElementById(id); }

function log(msg, kind) {
    var line = document.createElement('div');
    line.className = kind || '';
    line.textContent = '[' + new Date().toLocaleTimeString() + '] ' + msg;
    $('log').prepend(line);
}

function logError(prefix, err) {
    log(prefix + ': ' + (err && err.code ? err.code + ' – ' + err.message : String(err && err.message || err)), 'error');
}

function storageGet(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
function storageSet(key, value) { try { localStorage.setItem(key, value); } catch (e) { /* ignore */ } }

// Reuse one instance per server URL / mock rp.id. The mock keeps its sessions in memory,
// so a new instance per call wouldn't know the token from sign-in (-> 401).
var backendCache = { key: null, api: null };

function backend() {
    var url = $('serverUrl').value.trim();
    var rpId = $('rpId').value.trim();
    var key = url ? 'http:' + url : 'mock:' + rpId;
    if (backendCache.key !== key) {
        backendCache = { key: key, api: url ? HttpBackend(url) : MockBackend(rpId) };
    }
    return backendCache.api;
}

function refreshState() {
    $('stUser').textContent = session ? session.username : 'not signed in';
    RC.isRestoreCredentialSynced().then(function (synced) {
        $('stSynced').textContent = synced ? 'yes' : 'no';
    });
}

// Use the session if it's still valid. On 401 the server ended it (sign-out elsewhere,
// password reset), so delete the restore key too, or the app would sign back in silently.
function handleUnauthorized(err) {
    if (err && err.status === 401) {
        session = null;
        log('Server returned 401: session revoked, clearing restore key', 'error');
        return RC.clearRestoreCredential().then(function () {
            log('Restore key deleted', 'ok');
        });
    }
    throw err;
}

// Create and register this device's restore key, unless that was already done.
function ensureRestoreKey() {
    return RC.isRestoreCredentialSynced().then(function (synced) {
        if (synced) {
            log('Restore key already synced for this device');
            return;
        }
        var api = backend();
        return api.registerOptions(session.token)
            .then(function (options) {
                log('createRestoreCredential(rp.id=' + options.rp.id + ')');
                return RC.createRestoreCredential(options);
            })
            .then(function (res) {
                log('Restore key created (cloud backup: ' + res.isCloudBackupEnabled + ')', 'ok');
                return api.register(session.token, res.registrationResponseJson);
            })
            .then(function () { return RC.setRestoreCredentialSynced(true); })
            .then(function () { log('Server stored the restore key; marked as synced', 'ok'); })
            .catch(handleUnauthorized);
    });
}

// Tier 2 (foreground) restore: on launch without a session, try the restore key
// before showing the login screen.
function tryRestore() {
    var api = backend();
    log('Restoring via ' + api.name);
    return api.authOptions().then(function (options) {
        log('getRestoreCredential(rpId=' + options.rpId + ')');
        return RC.getRestoreCredential(options);
    }).then(function (res) {
        if (!res) {
            log('No restore key on this device; show the normal login screen');
            return null;
        }
        log('Got restore credential, verifying with server…', 'ok');
        return api.verify(res.authenticationResponseJson).then(function (result) {
            session = { token: result.token, username: result.user.username };
            log('Signed in silently as ' + session.username, 'ok');
            // This device also needs a restore key of its own.
            return ensureRestoreKey();
        });
    });
}

function signIn() {
    var api = backend();
    return api.login($('username').value.trim()).then(function (result) {
        session = { token: result.token, username: result.user.username };
        log('Signed in as ' + session.username + ' via ' + api.name);
        return ensureRestoreKey();
    });
}

function signOut() {
    var token = session && session.token;
    session = null;
    // The server keeps the key until TTL pruning (the restored device may still need it).
    // Locally: clear provider state, delete the restore key, reset the sync flag.
    return RC.clearRestoreCredential()
        .then(function () { log('Signed out; restore key deleted', 'ok'); })
        .then(function () { if (token) return backend().logout(token).catch(function () { /* already gone */ }); });
}

function checkSession() {
    if (!session) {
        log('Not signed in');
        return;
    }
    return backend().me(session.token)
        .then(function (res) { log('Session valid for ' + res.user.username, 'ok'); })
        .catch(handleUnauthorized);
}

function revokeAll() {
    if (!session) {
        log('Not signed in');
        return;
    }
    return backend().revokeAll(session.token).then(function () {
        log('All sessions revoked on the server. Tap "Check session" to see the app react.');
    });
}

function checkBackgroundResult() {
    return RC.consumeBackgroundRestoreResult().then(function (result) {
        if (!result) {
            log('No background (BackupAgent) restore result');
            return;
        }
        log('Background restore result: HTTP ' + result.status, result.status === 200 ? 'ok' : 'error');
        if (result.status === 200) {
            var body = JSON.parse(result.serverResponse);
            session = { token: body.token, username: body.user.username };
            log('Signed in from background restore as ' + session.username, 'ok');
        }
    });
}

function wire(id, fn) {
    var btn = $(id);
    btn.disabled = false;
    btn.addEventListener('click', function () {
        btn.disabled = true;
        Promise.resolve()
            .then(fn)
            .catch(function (err) { logError(id, err); })
            .then(function () { btn.disabled = false; refreshState(); });
    });
}

function onDeviceReady() {
    $('status').textContent = 'Running cordova-' + cordova.platformId + '@' + cordova.version;
    $('status').classList.add('ready');

    RC = cordova.plugins && cordova.plugins.RestoreCredentials;
    if (!RC) {
        log('Plugin not found. Run "npm run link-plugin".', 'error');
        return;
    }

    $('serverUrl').value = storageGet('serverUrl') || '';
    $('serverUrl').addEventListener('change', function () { storageSet('serverUrl', $('serverUrl').value.trim()); });
    $('clearBtn').addEventListener('click', function () { $('log').textContent = ''; });
    wire('signInBtn', signIn);
    wire('restoreBtn', tryRestore);
    wire('signOutBtn', signOut);
    wire('sessionBtn', checkSession);
    wire('revokeBtn', revokeAll);
    wire('bgBtn', checkBackgroundResult);

    RC.isSupported().then(function (supported) {
        $('stSupported').textContent = supported ? 'yes' : 'no (needs Android 9+)';
        refreshState();
        if (!supported) return;
        // App start: collect any background result, then try a foreground restore.
        return checkBackgroundResult().then(function () {
            if (!session) return tryRestore();
        });
    }).catch(function (err) { logError('startup', err); refreshState(); });
}
