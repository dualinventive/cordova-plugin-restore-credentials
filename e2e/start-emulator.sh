#!/usr/bin/env bash
# Installs a system image, creates an AVD, boots a headless emulator and waits until it's
# ready. Used by CI (.github/workflows/e2e.yml), and works locally too.
#
#   e2e/start-emulator.sh          launch and wait (local use)
#   e2e/start-emulator.sh launch   install, create and start the emulator, return immediately
#   e2e/start-emulator.sh wait     wait for the launched emulator to boot, then configure it
#
# CI runs `launch` before building the app and `wait` after it, so the emulator boots
# while the app builds.
#
# The image matters: Restore Credentials needs a recent Google Play services build in
# the image. android-35 (Play services 24.23) fails with "RestoreCredential.API is not
# available on this device". android-37.0 (Play services 26.11) works without a Google
# account.
set -euo pipefail

MODE="${1:-all}"
SYSTEM_IMAGE="${SYSTEM_IMAGE:-system-images;android-37.0;google_apis_playstore;x86_64}"
AVD_NAME="${AVD_NAME:-rc-e2e}"
PORT="${EMULATOR_PORT:-5554}"
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}"
SDKMANAGER="$SDK/cmdline-tools/latest/bin/sdkmanager"
AVDMANAGER="$SDK/cmdline-tools/latest/bin/avdmanager"
ADB="$SDK/platform-tools/adb"
SERIAL="emulator-$PORT"
EMULATOR_LOG="${EMULATOR_LOG:-/tmp/emulator.log}"
PID_FILE="${TMPDIR:-/tmp}/rc-e2e-emulator-$PORT.pid"
IMAGE_DIR="$SDK/${SYSTEM_IMAGE//;//}"

# avdmanager and the emulator must agree on where AVDs live. Pin it, rather than
# depending on HOME / ANDROID_USER_HOME / ANDROID_SDK_HOME being resolved the same way.
export ANDROID_AVD_HOME="${ANDROID_AVD_HOME:-$HOME/.android/avd}"
mkdir -p "$ANDROID_AVD_HOME"

fail() { echo "::error::$1" >&2; exit 1; }

launch() {
    echo "::group::Install $SYSTEM_IMAGE"
    local packages=("$SYSTEM_IMAGE")
    [ -x "$SDK/emulator/emulator" ] || packages+=("emulator")
    [ -x "$ADB" ] || packages+=("platform-tools")
    # `yes` answers the license prompts. sdkmanager exits 0 even when it skips a package
    # (for example over an unaccepted license), so check the result below instead.
    yes | "$SDKMANAGER" --licenses >/dev/null 2>&1 || true
    yes | "$SDKMANAGER" "${packages[@]}" 2>&1 | grep -vE '^\[=*|^Warning: .*deprecated|^$' || true
    echo "::endgroup::"
    [ -f "$IMAGE_DIR/system.img" ] || fail "System image not installed: $IMAGE_DIR/system.img is missing (see the sdkmanager output above)"

    echo "::group::Create AVD $AVD_NAME in $ANDROID_AVD_HOME"
    echo no | "$AVDMANAGER" create avd -n "$AVD_NAME" -k "$SYSTEM_IMAGE" -d pixel_6 --force 2>&1 | grep -vE '^\[=*|Loading local repository' || true
    echo "::endgroup::"
    [ -f "$ANDROID_AVD_HOME/$AVD_NAME.ini" ] || fail "AVD not created: $ANDROID_AVD_HOME/$AVD_NAME.ini is missing (see the avdmanager output above)"

    # nohup + setsid: keep running after this script (and, on CI, this step) exits.
    nohup setsid "$SDK/emulator/emulator" -avd "$AVD_NAME" -port "$PORT" \
        -no-window -no-snapshot -noaudio -no-boot-anim -gpu swiftshader_indirect -camera-back none \
        > "$EMULATOR_LOG" 2>&1 < /dev/null &
    echo $! > "$PID_FILE"
    echo "Emulator launched ($SERIAL, pid $(cat "$PID_FILE"), log $EMULATOR_LOG)"
}

wait_ready() {
    [ -f "$PID_FILE" ] || fail "No emulator launched on port $PORT (missing $PID_FILE); run '$0 launch' first"
    local pid
    pid="$(cat "$PID_FILE")"

    echo "Waiting for $SERIAL to boot…"
    local start=$SECONDS deadline=$((SECONDS + 600))
    until [ "$("$ADB" -s "$SERIAL" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; do
        if ! kill -0 "$pid" 2>/dev/null; then
            cat "$EMULATOR_LOG" >&2
            fail "Emulator exited during boot (log above)"
        fi
        [ "$SECONDS" -lt "$deadline" ] || { tail -50 "$EMULATOR_LOG" >&2; fail "Emulator didn't boot within 10 minutes"; }
        sleep 2
    done
    echo "Boot completed after waiting $((SECONDS - start))s"

    "$ADB" -s "$SERIAL" shell settings put global window_animation_scale 0
    "$ADB" -s "$SERIAL" shell settings put global transition_animation_scale 0
    "$ADB" -s "$SERIAL" shell settings put global animator_duration_scale 0
    "$ADB" -s "$SERIAL" shell svc power stayon true

    # Keep the image's Play services version: without this, Play Store auto-updates Play
    # services in the middle of a run (it doesn't need a Google account to do so).
    "$ADB" -s "$SERIAL" shell pm disable-user --user 0 com.android.vending >/dev/null

    # Credential Manager talks to Play services' persistent process; make sure it's up.
    deadline=$((SECONDS + 60))
    until "$ADB" -s "$SERIAL" shell pidof com.google.android.gms.persistent >/dev/null 2>&1; do
        [ "$SECONDS" -lt "$deadline" ] || fail "Google Play services didn't start within 60s"
        sleep 2
    done

    echo "Ready: API $("$ADB" -s "$SERIAL" shell getprop ro.build.version.sdk | tr -d '\r'), Play services" \
        "$("$ADB" -s "$SERIAL" shell 'dumpsys package com.google.android.gms | grep -m1 versionName' | tr -d '\r' | sed 's/.*=//')"
    echo "ADB_SERIAL=$SERIAL" >> "${GITHUB_ENV:-/dev/null}"
}

case "$MODE" in
    launch) launch ;;
    wait) wait_ready ;;
    all) launch; wait_ready ;;
    *) fail "Unknown mode '$MODE' (use launch, wait, or nothing for both)" ;;
esac
