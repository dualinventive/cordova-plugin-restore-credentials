# End-to-end tests

`run.mjs` installs the real example app on an Android device or emulator, runs it
against the real example backend, and drives it through WebView remote debugging.
It calls the app's own `signIn()`, `tryRestore()`, `revokeAll()`, `checkSession()` and
`signOut()`, then checks the app state, the plugin state and the backend state:

1. the plugin is available and supported
2. invalid request JSON is rejected with `INVALID_REQUEST`
3. the app switches to the example backend
4. sign-in creates a restore key, and the server verifies and stores it
5. the restore key signs the user in silently (the server verifies the assertion)
6. server-side session revocation (401) clears the restore key
7. sign-out deletes the restore key

No test framework and no dependencies: just Node 22+ (`fetch`, `WebSocket`) and adb.

## Run locally

```sh
(cd example-backend && npm install)
(cd example && npm install && npm run setup && npx cordova build android)

node e2e/run.mjs                          # any connected device (phone or emulator)
ADB_SERIAL=emulator-5554 node e2e/run.mjs # pick one if several are connected
```

**Warning:** this uninstalls the example app first, which deletes its data and its
restore key.

For a headless emulator like CI uses, run `e2e/start-emulator.sh` first. It installs
the system image, creates the AVD, boots it, and prints the `ADB_SERIAL` to use.

Logs, logcat and a screenshot go to `e2e/artifacts/`.

## Emulator image

CI uses `system-images;android-37.0;google_apis_playstore;x86_64`. The image matters:

| Image                              | Play services | Result                                                                        |
|------------------------------------|---------------|-------------------------------------------------------------------------------|
| android-35 google_apis_playstore   | 24.23.35      | `RestoreCredential.API is not available on this device` (API_UNAVAILABLE, 17) |
| android-37.0 google_apis_playstore | 26.11.36      | all tests pass, no Google account needed                                      |

`start-emulator.sh` disables Play Store on the emulator, so Play Store can't update Play
services in the middle of a run.

## CI

`.github/workflows/e2e.yml` runs two jobs:
- the backend tests (`example-backend`, `npm test`)
- this suite: build the example app, then `start-emulator.sh`, then `run.mjs`. Artifacts
  are uploaded on every run.
