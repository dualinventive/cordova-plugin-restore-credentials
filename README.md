# cordova-plugin-restore-credentials

Cordova wrapper for Android Credential Manager's
[Restore Credentials](https://developer.android.com/identity/credential-manager/restore-credentials).
When a user restores your app on a new device, it signs them back in silently,
whatever sign-in method you normally use.

> [!NOTE]
> This project was generated using AI ([Claude Code](https://claude.com/claude-code)).
> That includes the plugin, the example app, the example backend and the end-to-end
> tests. It has been tested on a physical Android device and an emulator, but review
> the code before using it in production.

| Platform                                         | Support                                                                                               |
|--------------------------------------------------|-------------------------------------------------------------------------------------------------------|
| Android 9+ (API 28), Google Play services 24.22+ | Full                                                                                                  |
| Android < 9                                      | `isSupported()` resolves `false`; create and get reject with `UNSUPPORTED`                            |
| iOS                                              | No equivalent API. Create and get reject with `UNSUPPORTED`; clear and the sync-flag calls are no-ops |

This plugin is the client side only. **You need a WebAuthn relying party server**
(see [Backend requirements](#backend-requirements)).

## Install

```sh
cordova plugin add cordova-plugin-restore-credentials
# optional: pin the androidx.credentials version (>= 1.5.0, default 1.7.0-alpha03)
cordova plugin add cordova-plugin-restore-credentials --variable ANDROIDX_CREDENTIALS_VERSION=1.5.0
```

## API

All methods are on `cordova.plugins.RestoreCredentials`. Each returns a Promise and
also accepts optional `(success, error)` callbacks. Rejections have the shape
`{ code, message, type? }`, where `code` is one of `UNSUPPORTED`,
`PROVIDER_CONFIGURATION` (Google Play services is missing or too old: fall back to
normal sign-in), `INVALID_REQUEST`, `CANCELLED` or `UNKNOWN`.

| Method                                     | Resolves to                                                            |
|--------------------------------------------|------------------------------------------------------------------------|
| `isSupported()`                            | `boolean`                                                              |
| `createRestoreCredential(creationOptions)` | `{ registrationResponseJson, isCloudBackupEnabled }`                   |
| `getRestoreCredential(requestOptions)`     | `{ authenticationResponseJson }`, or `null` if there is no restore key |
| `clearRestoreCredential()`                 | `undefined`                                                            |
| `isRestoreCredentialSynced()`              | `boolean`                                                              |
| `setRestoreCredentialSynced(bool)`         | `undefined`                                                            |
| `consumeBackgroundRestoreResult()`         | `{ status, serverResponse, timestamp }` or `null`                      |

Options can be passed as an object or as a JSON string.

## Usage

### 1. Create a restore key (previous device)

Do this after sign-in or registration, and on startup if the user is signed in but no
key has been synced yet:

```js
const RC = cordova.plugins.RestoreCredentials;

async function ensureRestoreKey() {
  if (await RC.isRestoreCredentialSynced()) return;
  const options = await api.get('/webauthn/restore/register-options');  // authenticated
  const { registrationResponseJson } = await RC.createRestoreCredential(options);
  await api.post('/webauthn/restore/register', registrationResponseJson);
  await RC.setRestoreCredentialSynced(true);
}
```

The plugin tries cloud backup first. If end-to-end encryption isn't available (no
Google Backup or no screen lock), it falls back to `isCloudBackupEnabled = false`, so
the key still moves over in a device-to-device transfer.

The sync flag is stored in `noBackupFilesDir`, so Auto Backup never copies it. A
restored device therefore always creates its own key.

The full flow between client and server (server steps follow the
[example backend](example-backend)):

```mermaid
sequenceDiagram
    autonumber
    box Client (Android device)
        participant App as Cordova App (JS)
        participant RC as RestoreCredentials Plugin
        participant CM as Credential Manager
    end
    box Server
        participant API as Backend (WebAuthn RP)
        participant DB as Credential Store
    end

    Note over App: Trigger: after sign-in/registration,<br/>or on startup when signed in

    App->>RC: isRestoreCredentialSynced()
    RC-->>App: false (flag lives in noBackupFilesDir)

    App->>API: GET /webauthn/restore/register-options (session token)
    API->>API: requireSession, 401 if not signed in
    API->>API: generateRegistrationOptions<br/>(userID = user.id, residentKey required,<br/>algs ES256/RS256, excludeCredentials = [])
    API->>API: rememberChallenge(challenge, 'register', userId)
    API-->>App: PublicKeyCredentialCreationOptions<br/>(challenge + user.id as unpadded Base64URL)

    App->>RC: createRestoreCredential(options)
    RC->>CM: createCredential(CreateRestoreCredentialRequest,<br/>isCloudBackupEnabled = true)
    alt E2E-encrypted cloud backup available
        CM-->>RC: Registration response
    else No Google Backup or no screen lock
        CM-->>RC: Error
        RC->>CM: Retry with isCloudBackupEnabled = false
        CM-->>RC: Registration response (device-to-device transfer only)
    end
    RC-->>App: { registrationResponseJson, isCloudBackupEnabled }

    App->>API: POST /webauthn/restore/register (session token, registrationResponseJson)
    API->>API: verifyRegistrationResponse<br/>(consume challenge, check origin + RP ID,<br/>requireUserVerification = false)
    alt Verification fails
        API-->>App: 400 { error }
        Note over App: Sync flag stays false, so it retries on next startup
    else Verified
        API->>DB: Store credential<br/>(type = 'restore', userId, publicKey,<br/>counter, backedUp, createdAt, lastUsedAt)
        API->>DB: pruneRestoreKeys(userId): remove old/orphaned keys
        API-->>App: 200 { ok: true }
        App->>RC: setRestoreCredentialSynced(true)
        RC-->>App: undefined
    end
```

### 2. Sign in with the restore key (new device)

**Tier 2, foreground (always do this).** On launch without a session, before you show
the login screen:

```js
const bg = await RC.consumeBackgroundRestoreResult();   // only if you enabled tier 1
if (bg && bg.status === 200) { /* read the session from bg.serverResponse */ }

if (!session) {
  const options = await api.get('/webauthn/restore/auth-options');      // unauthenticated
  const cred = await RC.getRestoreCredential(options);
  if (cred) {
    session = await api.post('/webauthn/restore/verify', cred.authenticationResponseJson);
    await ensureRestoreKey();
  }
}
```

**Tier 1, background (optional, needs `allowBackup="true"`, which is the Android default).**
The plugin includes `RestoreCredentialsBackupAgent`, which signs the user in during
device setup, before the app is opened. A BackupAgent can't call into JS, so the agent
talks to your server directly. Enable it in your app's `config.xml`:

```xml
<widget xmlns:android="http://schemas.android.com/apk/res/android">
  <platform name="android">
    <edit-config file="app/src/main/AndroidManifest.xml" target="/manifest/application" mode="merge">
      <application android:backupAgent="com.dualinventive.cordova.credentials.RestoreCredentialsBackupAgent"
                   android:fullBackupOnly="true" />
    </edit-config>
    <!-- GET: returns PublicKeyCredentialRequestOptions JSON -->
    <preference name="RestoreCredentialsAuthOptionsUrl" value="https://example.com/webauthn/restore/auth-options" />
    <!-- POST: receives authenticationResponseJson as the body, returns your session -->
    <preference name="RestoreCredentialsAuthVerifyUrl" value="https://example.com/webauthn/restore/verify" />
  </platform>
</widget>
```

- Keep `fullBackupOnly="true"`, otherwise registering an agent switches the app from
  Auto Backup to key/value backup.
- **Skip tier 1 if your app already has a BackupAgent**, or if `allowBackup="false"`.
  Don't change `allowBackup` for this plugin: restore keys transfer regardless of it.
- The verify response is saved for `consumeBackgroundRestoreResult()`. If the agent
  fails (for example, no network during setup), tier 2 handles sign-in.
- Push notifications aren't restored automatically. If you use FCM, register a fresh
  token with your backend as soon as a session exists.

The full flow for both tiers (server steps follow the [example backend](example-backend)):

```mermaid
sequenceDiagram
    autonumber
    box Client (new Android device)
        participant OS as Android Restore
        participant Agent as RestoreCredentialsBackupAgent
        participant App as Cordova App (JS)
        participant RC as RestoreCredentials Plugin
        participant CM as Credential Manager
    end
    box Server
        participant API as Backend (WebAuthn RP)
        participant DB as Credential Store
    end

    Note over OS,CM: Restore key arrives via cloud backup or device-to-device transfer

    opt Tier 1: background, during device setup
        OS->>Agent: onRestoreFinished()
        Agent->>API: GET RestoreCredentialsAuthOptionsUrl
        API-->>Agent: PublicKeyCredentialRequestOptions (allowCredentials = [])
        Agent->>CM: getCredential(GetRestoreCredentialOption) (blocking)
        alt Restore key present
            CM-->>Agent: authenticationResponseJson
            Agent->>API: POST RestoreCredentialsAuthVerifyUrl
            API-->>Agent: HTTP status + session body
            Agent->>Agent: Save { status, serverResponse, timestamp } to file
        else No key, network error or timeout
            Agent->>Agent: Log and return (tier 2 takes over)
        end
    end

    Note over App: Tier 2: foreground, first app launch without a session
    App->>RC: consumeBackgroundRestoreResult()
    RC-->>App: Saved result (file deleted after read) or null
    alt status == 200
        App->>App: Read session from serverResponse
    else No session yet
        App->>API: GET /webauthn/restore/auth-options (unauthenticated)
        API->>API: rememberChallenge(challenge, 'authenticate')
        API-->>App: PublicKeyCredentialRequestOptions<br/>(allowCredentials = [], userVerification = discouraged)
        App->>RC: getRestoreCredential(options)
        RC->>CM: getCredential(GetRestoreCredentialOption)
        alt Restore key present
            CM-->>RC: RestoreCredential
            RC-->>App: { authenticationResponseJson }
        else NoCredentialException
            CM-->>RC: No credential
            RC-->>App: null
            App->>App: Show normal login screen
        else Play services missing or too old
            RC-->>App: reject PROVIDER_CONFIGURATION
            App->>App: Show normal login screen
        end
    end

    opt Got authenticationResponseJson
        App->>API: POST /webauthn/restore/verify
        API->>DB: Look up credential by id
        DB-->>API: Stored key (type = 'restore', userId, publicKey, counter)
        API->>API: Check userHandle == stored userId
        API->>API: verifyAuthenticationResponse<br/>(consume challenge, check origin + RP ID,<br/>requireUserVerification = false)
        alt Verified
            API->>DB: Update counter and lastUsedAt
            API-->>App: 200 { token, user }
            App->>App: ensureRestoreKey(): create this device's own key (see step 1)
        else Unknown key or bad signature
            API-->>App: 400 { error }
            App->>App: Show normal login screen
        end
    end
```

### 3. Delete the restore key (sign-out)

```js
await RC.clearRestoreCredential();
```

This resets the sync flag, then clears the provider session state, then deletes the
restore key (`TYPE_CLEAR_RESTORE_CREDENTIAL`). Also call it when the
server invalidates the session (password reset, HTTP 401). Otherwise the user is
signed back in silently.

```mermaid
sequenceDiagram
    autonumber
    actor User
    box Client (Android device)
        participant App as Cordova App (JS)
        participant RC as RestoreCredentials Plugin
        participant CM as Credential Manager
    end
    box Server
        participant API as Backend
        participant DB as Session / Credential Store
    end

    alt User signs out
        User->>App: Tap "Sign out"
        App->>API: POST /auth/logout (session token)
        API->>DB: Delete session
        API-->>App: 200 { ok: true }
    else Session revoked remotely (password reset, revoke-all)
        App->>API: Any authenticated request
        API-->>App: 401 Unauthorized
    end

    App->>RC: clearRestoreCredential()
    RC->>RC: setSynced(false): delete local sync marker
    RC->>CM: clearCredentialState(ClearCredentialStateRequest)
    CM-->>RC: Done (errors ignored)
    RC->>CM: clearCredentialState(TYPE_CLEAR_RESTORE_CREDENTIAL)
    CM-->>RC: Restore key deleted on device
    RC-->>App: undefined
    App->>User: Show login screen

    Note over API,DB: The server keeps its copy of the public key: a device restored<br/>from an earlier backup may still need it. Old keys are removed<br/>by pruneRestoreKeys (TTL / max keys per user) hourly and on each registration.
```

## Server JSON requirements

- Creation options: `challenge` and `user.id` must be **unpadded Base64URL**. Include
  `pubKeyCredParams` for alg `-7` (ES256) and `-257` (RS256).
- Request options: leave out `allowCredentials` or send `[]`, because the user isn't
  known yet. Identify the user from `response.userHandle` and the key from `id`.
- Android forces `userVerification` to `discouraged` for restore keys, so your verifier
  must accept `uv = false` for these assertions.

## Backend requirements

1. **Differentiate Restore Credentials from passkeys in backend storage.** Store restore
   keys with their own credential type or flag. Hide them from user-facing passkey
   management, and don't require user verification for them.
2. **Prevent orphaned keys.** Uninstalling the app or clearing its data deletes the
   local key without telling your server. Clean up old keys when a new one is
   registered, or based on inactivity (for example, one key per user per device).
3. **Balance key lifespan and TTL.** After a transfer the user may sign out on the old
   device, which deletes the key there. The server copy must stay valid so the new
   device can still authenticate. Base deletion on registration and usage, not on
   client-side callbacks.
4. **Support multiple devices.** Allow several active restore keys per user, for
   example one per device. Don't assume one key per user.
5. **Server-side session invalidation.** When a session is revoked remotely (password
   reset, HTTP 401), make sure the app clears the restore key on the phone.

## Testing

Use Android Studio's Backup and Restore tool, or `adb shell bmgr`. Cloud backup testing
needs `allowBackup="true"`; device-to-device testing works either way. See
[Test Restore Credentials](https://developer.android.com/identity/sign-in/test-restore-credentials).

There's a runnable example app in [`example/`](example), an example WebAuthn
backend in [`example-backend/`](example-backend), and an end-to-end test that runs
both on an Android emulator in CI ([`e2e/`](e2e)).
