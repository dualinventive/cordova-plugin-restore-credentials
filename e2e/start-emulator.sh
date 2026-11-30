#!/usr/bin/env bash
# Installs a system image, creates an AVD, boots a headless emulator and waits until it's
# ready. Used by CI (.github/workflows/e2e.yml), and works locally too.
#
# The image matters: Restore Credentials needs a recent Google Play services build in
# the image. android-35 (Play services 24.23) fails with "RestoreCredential.API is not
# available on this device". android-37.0 (Play services 26.11) works without a Google
# account.
set -euo pipefail

SYSTEM_IMAGE="${SYSTEM_IMAGE:-system-images;android-37.0;google_apis_playstore;x86_64}"
AVD_NAME="${AVD_NAME:-rc-e2e}"
PORT="${EMULATOR_PORT:-5554}"
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}"
SDKMANAGER="$SDK/cmdline-tools/latest/bin/sdkmanager"
AVDMANAGER="$SDK/cmdline-tools/latest/bin/avdmanager"
ADB="$SDK/platform-tools/adb"
SERIAL="emulator-$PORT"

echo "::group::Install $SYSTEM_IMAGE"
yes | "$SDKMANAGER" --licenses >/dev/null || true
PACKAGES=("$SYSTEM_IMAGE")
[ -x "$SDK/emulator/emulator" ] || PACKAGES+=("emulator")
[ -x "$ADB" ] || PACKAGES+=("platform-tools")
"$SDKMANAGER" "${PACKAGES[@]}" >/dev/null
echo "::endgroup::"

echo no | "$AVDMANAGER" create avd -n "$AVD_NAME" -k "$SYSTEM_IMAGE" -d pixel_6 --force >/dev/null

"$SDK/emulator/emulator" -avd "$AVD_NAME" -port "$PORT" \
    -no-window -no-snapshot -noaudio -no-boot-anim -gpu swiftshader_indirect -camera-back none \
    > "${EMULATOR_LOG:-/tmp/emulator.log}" 2>&1 &

echo "Waiting for $SERIAL to boot…"
timeout 600 bash -c "until [ \"\$('$ADB' -s $SERIAL shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')\" = 1 ]; do sleep 3; done"

"$ADB" -s "$SERIAL" shell settings put global window_animation_scale 0
"$ADB" -s "$SERIAL" shell settings put global transition_animation_scale 0
"$ADB" -s "$SERIAL" shell settings put global animator_duration_scale 0
"$ADB" -s "$SERIAL" shell svc power stayon true

# Keep the image's Play services version: without this, Play Store auto-updates Play
# services in the middle of a run (it doesn't need a Google account to do so).
"$ADB" -s "$SERIAL" shell pm disable-user --user 0 com.android.vending >/dev/null

# Give Google Play services a moment to finish its post-boot setup.
sleep 30
echo "Booted: API $("$ADB" -s "$SERIAL" shell getprop ro.build.version.sdk | tr -d '\r'), Play services" \
    "$("$ADB" -s "$SERIAL" shell 'dumpsys package com.google.android.gms | grep -m1 versionName' | tr -d '\r' | sed 's/.*=//')"
echo "ADB_SERIAL=$SERIAL" >> "${GITHUB_ENV:-/dev/null}"
