/*
 * Runs the backend for a phone connected over adb (USB or wireless), without a tunnel:
 *   1. adb reverse tcp:PORT tcp:PORT, so the phone's localhost:PORT reaches this machine
 *   2. starts server.js with RP_ID=localhost
 * In the example app, set the server URL to http://localhost:PORT.
 *
 * Set ADB_SERIAL to pick a device when more than one is connected.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const PORT = process.env.PORT || '3000';

function findAdb() {
    const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(homedir(), 'Android', 'Sdk');
    const sdkAdb = path.join(sdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
    // Prefer the SDK's adb: mixing adb versions restarts the adb server and drops wireless connections.
    return existsSync(sdkAdb) ? sdkAdb : 'adb';
}

const adb = findAdb();
const serialArgs = process.env.ADB_SERIAL ? ['-s', process.env.ADB_SERIAL] : [];

try {
    execFileSync(adb, [...serialArgs, 'reverse', `tcp:${PORT}`, `tcp:${PORT}`], { stdio: 'inherit' });
    console.log(`[dev:device] adb reverse tcp:${PORT} -> this machine's port ${PORT}`);
} catch {
    console.error('[dev:device] adb reverse failed. Is exactly one device connected? (`adb devices`, or set ADB_SERIAL)');
    process.exit(1);
}

process.env.PORT = PORT;
process.env.RP_ID ||= 'localhost';
console.log(`[dev:device] In the app, set the server URL to http://localhost:${PORT}`);
await import('../server.js');
