# RestoreCredentials example app

A minimal Cordova app that uses `cordova-plugin-restore-credentials` from the
parent directory and exercises its API from a small UI.

## Setup

```sh
cd example
npm install
npm run setup        # adds the Android platform and links the plugin
# npm run setup:ios  # macOS only
```

The plugin is added with `cordova plugin add --link --nosave ..`, so it is
**symlinked, not copied**, and not recorded in `package.json`. That matters
because:

- Copying `..` would also copy `example/` into itself, and Cordova fails with
  `ENAMETOOLONG`.
- Edits to `../www` and `../src` get picked up on the next `cordova prepare` /
  `build`. You don't need to re-add the plugin.

If you change `plugin.xml`, re-link the plugin with `npm run link-plugin`.

## Run

```sh
npm run android      # build and run on a connected device or emulator
npm run build        # build a debug APK only
```

cordova-android 15 uses Gradle 8.14, which **won't run on JDK 25**. Use JDK 17 or 21:

```sh
export JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64
```

## What it does

The app runs the whole Restore Credentials lifecycle:

1. **Sign in + create restore key**: sign-in, then `createRestoreCredential`, then the
   server stores the key, then `setRestoreCredentialSynced(true)`.
2. **Sign in with restore key**: `getRestoreCredential`, then the server verifies it
   and returns a session. The app also runs this automatically on launch (tier 2).
3. **Sign out**: `clearRestoreCredential`.
4. **Check session / revoke all sessions**: simulates a password reset. On the 401 that
   follows, the app clears its restore key.
5. **Check background restore result**: `consumeBackgroundRestoreResult` (tier 1).

### Backend

- **Server URL set**: the app talks to [`../example-backend`](../example-backend),
  which does real WebAuthn verification. The quickest setup is
  `npm run dev:device` there, with server URL `http://localhost:3000`. That README
  also covers HTTPS setups for testing a real restore.
- **Server URL empty**: an in-app mock (`www/js/backend.js`) that produces valid
  options JSON but verifies nothing. Google Play services probably won't accept the
  mock's relying party ID (`example.com`) for your app, so expect create to fail
  without a real backend.

`config.xml` registers the plugin's `RestoreCredentialsBackupAgent`. Its server URLs
are commented out until you have a reachable backend.

To test an actual restore, see [Test Restore Credentials](https://developer.android.com/identity/sign-in/test-restore-credentials).
