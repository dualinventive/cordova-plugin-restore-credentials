# Restore Credentials example backend

A small WebAuthn relying party server (Node + Express +
[SimpleWebAuthn](https://simplewebauthn.dev)) for the example app in [`../example`](../example).
It's a demo: logins are fake and data lives in `data/db.json`. The restore-key handling
is the part meant to be copied.

```sh
npm install
npm test     # end-to-end test with a software authenticator
npm start
```

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/auth/login` | – | Demo sign-in: `{ username }` → `{ token, user }` (no password check) |
| GET | `/me` | Bearer | Session check. Returns **401** when the session was revoked |
| POST | `/auth/logout` | Bearer | Ends this session. Keeps the restore key on the server |
| POST | `/auth/revoke-all` | Bearer | Simulates a password reset: ends every session for the user |
| GET | `/webauthn/restore/register-options` | Bearer | `PublicKeyCredentialCreationOptions` for `createRestoreCredential` |
| POST | `/webauthn/restore/register` | Bearer | Body: `registrationResponseJson`. Verifies and stores the key |
| GET | `/webauthn/restore/auth-options` | **none** | `PublicKeyCredentialRequestOptions` for `getRestoreCredential` |
| POST | `/webauthn/restore/verify` | **none** | Body: `authenticationResponseJson` → `{ token, user }` |
| GET | `/.well-known/assetlinks.json` | – | Digital Asset Links for the app |
| GET | `/debug/state` | – | Demo only: users, sessions and restore keys (no secrets) |

The two unauthenticated endpoints are also what the plugin's BackupAgent expects
(`RestoreCredentialsAuthOptionsUrl` / `RestoreCredentialsAuthVerifyUrl`).

## How it follows the Restore Credentials backend guidelines

1. **Separate from passkeys.** Credentials are stored with `type: 'restore'`.
   Verification uses `requireUserVerification: false`, because Android forces
   `userVerification: discouraged` and assertions arrive with `uv = false`.
2. **Orphaned keys.** The server never hears about an uninstall, so keys unused for
   `RESTORE_KEY_TTL_DAYS` (default 180) are pruned hourly.
3. **Lifespan.** `/auth/logout` deliberately keeps the key: a device that was just
   restored may still need it after the user signs out on the old device.
4. **Multiple devices.** Each user can have up to `MAX_RESTORE_KEYS_PER_USER` keys
   (default 5). When a new key goes over the limit, the least recently used one is
   dropped.
5. **Session invalidation.** A revoked session gets a 401. The example app responds by
   calling `clearRestoreCredential()`.

It also checks that `userHandle` matches the key's owner, accepts each challenge only
once, and expires challenges after 5 minutes. `excludeCredentials` is left empty on
purpose: a restored device holds the old device's key and must still be able to create
its own.

## Configuration

| Env var | Default | |
|---|---|---|
| `RP_ID` | `localhost` | Your domain. It must be the host serving `assetlinks.json` |
| `ANDROID_CERT_SHA256` | from `~/.android/debug.keystore` | APK signing cert SHA-256 (`AA:BB:…`); comma-separated for several |
| `ANDROID_PACKAGE` | `com.example.restorecredentials` | App ID, used in `assetlinks.json` |
| `EXTRA_ORIGINS` | – | Extra accepted origins, comma-separated |
| `PORT` | `3000` | |
| `MAX_RESTORE_KEYS_PER_USER` | `5` | |
| `RESTORE_KEY_TTL_DAYS` | `180` | |
| `DB_FILE` | `data/db.json` | |

Android apps don't send an `https://` origin. They send
`android:apk-key-hash:<base64url SHA-256 of the signing cert>`. The server derives that
from `ANDROID_CERT_SHA256`. A release build is signed with a different key, so add its
fingerprint (from Play Console → App integrity, if Google signs your app).

## Using it from a phone

### Over adb, no tunnel (quickest)

```sh
npm run dev:device          # adb reverse tcp:3000 + server with RP_ID=localhost
# PORT=3001 npm run dev:device   if port 3000 is taken
```

In the example app, set the server URL to `http://localhost:3000`. This works over USB
or wireless adb. The example app's `network_security_config.xml` allows plain HTTP to
`localhost` only. The WebView allows `http://localhost` from the `https://localhost`
app page, because Chromium treats localhost as a secure origin.

Tested on a physical Android 16 device (API 37, Play services 26.45): with
`rp.id = localhost`, creating a key, signing in with it, and the 401 → clear path all
work. Google Play services did not ask for `assetlinks.json` for a restore key.

This mode can't test a real restore to a new phone: the new phone isn't connected to
adb during setup, and the BackupAgent can't reach `localhost`. A key registered under
`RP_ID=localhost` also only works with a server using that same RP ID.

### Over HTTPS (needed for a real device-to-device or cloud restore)

The phone needs to reach the server over HTTPS. Use a stable domain, so keys don't break
when the URL changes: Cloudflare Tunnel or Tailscale Funnel on your own domain, ngrok's
free static domain, or deploy `server.js` anywhere. With ngrok:

```sh
ngrok http 3000                                  # note the https://<id>.ngrok-free.app URL
RP_ID=<id>.ngrok-free.app npm start
```

Then, in the example app, enter `https://<id>.ngrok-free.app` as the server URL. To try
the background (BackupAgent) restore, put the same host into `example/config.xml`:

```xml
<preference name="RestoreCredentialsAuthOptionsUrl" value="https://<id>.ngrok-free.app/webauthn/restore/auth-options" />
<preference name="RestoreCredentialsAuthVerifyUrl" value="https://<id>.ngrok-free.app/webauthn/restore/verify" />
```

If `RP_ID` changes (for example, a new free ngrok URL), keys registered under the old
value stop working, so sign in again to create a new one.
