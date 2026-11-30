#!/usr/bin/env node
/*
 * End-to-end test: the real example app on an Android device or emulator, against the
 * real example backend.
 *
 *   1. starts example-backend (RP_ID=localhost) and connects it with `adb reverse`
 *   2. installs the example APK with clean app data, launches it, and attaches to the
 *      WebView over the Chrome DevTools Protocol (debug builds allow WebView debugging)
 *   3. calls the app's own functions (signIn, tryRestore, revokeAll, checkSession,
 *      signOut) and checks the app state, the plugin state and the backend state
 *
 * Usage: node e2e/run.mjs   (after building the example: cd example && npx cordova build android)
 *
 * Env: APK, PORT (3100), DEVTOOLS_PORT (9229), ADB_SERIAL, ARTIFACTS_DIR (e2e/artifacts)
 * Needs Node 22+ (global WebSocket). The device needs Google Play services 24.22+ and Android 9+.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const ROOT = path.resolve(import.meta.dirname, '..');
const APP_ID = 'com.example.restorecredentials';
const APK = process.env.APK || path.join(ROOT, 'example/platforms/android/app/build/outputs/apk/debug/app-debug.apk');
const PORT = Number(process.env.PORT || 3100);
const DEVTOOLS_PORT = Number(process.env.DEVTOOLS_PORT || 9229);
const ARTIFACTS = process.env.ARTIFACTS_DIR || path.join(ROOT, 'e2e/artifacts');
const SERVER_URL = `http://localhost:${PORT}`;

mkdirSync(ARTIFACTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- adb ---------------------------------------------------------------------------------

const SDK = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(homedir(), 'Android', 'Sdk');

function findAdb() {
    const sdkAdb = path.join(SDK, 'platform-tools', 'adb');
    return existsSync(sdkAdb) ? sdkAdb : 'adb';
}

/**
 * SHA-256 of the certificate that signed the APK ("AA:BB:…"). The app's WebAuthn origin
 * is derived from it, so the backend must know it. Read from the APK itself rather than
 * guessing which keystore Gradle used (on CI it isn't necessarily ~/.android/debug.keystore).
 */
function apkCertSha256(apk) {
    if (process.env.ANDROID_CERT_SHA256) return process.env.ANDROID_CERT_SHA256;
    const buildTools = path.join(SDK, 'build-tools');
    const versions = existsSync(buildTools)
        ? readdirSync(buildTools).filter((v) => existsSync(path.join(buildTools, v, 'apksigner')))
            .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        : [];
    if (!versions.length) throw new Error(`apksigner not found in ${buildTools}; set ANDROID_CERT_SHA256`);
    const apksigner = path.join(buildTools, versions.at(-1), 'apksigner');
    const out = execFileSync(apksigner, ['verify', '--print-certs', apk], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 60000 });
    const match = out.match(/certificate SHA-256 digest: ([0-9a-f]{64})/i);
    if (!match) throw new Error(`No signer certificate in apksigner output for ${apk}`);
    return match[1].toUpperCase().match(/../g).join(':');
}
const ADB = findAdb();
const SERIAL = process.env.ADB_SERIAL ? ['-s', process.env.ADB_SERIAL] : [];

function adb(...args) {
    // A timeout on every call, so an unresponsive device (for example, a dropped wireless
    // adb connection) fails the run instead of hanging it.
    const timeout = args[0] === 'install' ? 180000 : 30000;
    return execFileSync(ADB, [...SERIAL, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout }).trim();
}
function adbQuiet(...args) {
    try { return adb(...args); } catch { return ''; }
}

async function waitFor(what, fn, { timeout = 30000, interval = 500 } = {}) {
    const end = Date.now() + timeout;
    let last;
    while (Date.now() < end) {
        try {
            const v = await fn();
            if (v) return v;
        } catch (e) {
            last = e;
        }
        await sleep(interval);
    }
    throw new Error(`Timed out waiting for ${what}${last ? ': ' + last.message : ''}`);
}

// ---- backend -------------------------------------------------------------------------------

let backend;
let backendOutput = '';

async function startBackend() {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'rc-e2e-'));
    backend = spawn(process.execPath, ['server.js'], {
        cwd: path.join(ROOT, 'example-backend'),
        env: {
            ...process.env,
            PORT: String(PORT),
            RP_ID: 'localhost',
            DB_FILE: path.join(dataDir, 'db.json'),
            ANDROID_CERT_SHA256: apkCertSha256(APK),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const stream of [backend.stdout, backend.stderr]) {
        stream.on('data', (d) => { backendOutput += d; });
    }
    let exited = false;
    backend.on('exit', () => { exited = true; });
    await waitFor('backend', async () => {
        if (exited) throw new Error('backend exited, see backend.log');
        return (await fetch(`http://127.0.0.1:${PORT}/debug/state`)).ok;
    }, { timeout: 60000 }); // generous: CI runners are slow while the emulator settles
}

async function backendState() {
    return (await fetch(`http://127.0.0.1:${PORT}/debug/state`)).json();
}

async function restoreKeysOf(username) {
    const user = (await backendState()).users.find((u) => u.username === username);
    return user ? user.restoreKeys : [];
}

// ---- Chrome DevTools Protocol --------------------------------------------------------------

class Cdp {
    static async connect(wsUrl) {
        const cdp = new Cdp();
        cdp.ws = new WebSocket(wsUrl);
        cdp.nextId = 1;
        cdp.pending = new Map();
        cdp.ws.onmessage = (m) => {
            const msg = JSON.parse(m.data);
            const p = msg.id && cdp.pending.get(msg.id);
            if (!p) return;
            cdp.pending.delete(msg.id);
            msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
        };
        await new Promise((resolve, reject) => {
            cdp.ws.onopen = resolve;
            cdp.ws.onerror = () => reject(new Error('CDP connection failed'));
        });
        return cdp;
    }

    send(method, params = {}) {
        const id = this.nextId++;
        this.ws.send(JSON.stringify({ id, method, params }));
        return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    }

    /** Evaluates an expression in the app (awaiting promises) and returns its value. */
    async eval(expression) {
        // Errors are caught in the page so that plugin/backend rejections, which are plain
        // objects like { code, message }, arrive readable.
        const wrapped = `(async () => {
            try { return { ok: true, value: await (${expression}) }; }
            catch (e) { return { ok: false, error: e instanceof Error ? (e.stack || String(e)) : JSON.stringify(e) }; }
        })()`;
        const res = await this.send('Runtime.evaluate', { expression: wrapped, awaitPromise: true, returnByValue: true });
        if (res.exceptionDetails) throw new Error(`in app: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
        const { ok, value, error } = res.result.value;
        if (!ok) throw new Error(`in app: ${error}`);
        return value ?? null;
    }

    close() { this.ws.close(); }
}

async function attachToApp() {
    // Uninstall first: clean state (no session, restore key, sync flag or saved server
    // URL). It also avoids the update path: on API 37, replacing an app that's in the
    // foreground shows a system "package update" screen that blocks relaunching it.
    adbQuiet('uninstall', APP_ID);
    adb('install', APK);
    adb('reverse', `tcp:${PORT}`, `tcp:${PORT}`);
    adb('shell', 'am', 'start', '-W', '-n', `${APP_ID}/.MainActivity`);

    const pid = await waitFor('app process', () => adbQuiet('shell', 'pidof', APP_ID));
    await waitFor('WebView devtools socket', () =>
        adbQuiet('shell', 'cat', '/proc/net/unix').includes(`webview_devtools_remote_${pid}`));
    adb('forward', `tcp:${DEVTOOLS_PORT}`, `localabstract:webview_devtools_remote_${pid}`);

    const page = await waitFor('app page', async () => {
        const pages = await (await fetch(`http://127.0.0.1:${DEVTOOLS_PORT}/json`)).json();
        return pages.find((p) => p.url === 'https://localhost/index.html');
    });
    const cdp = await Cdp.connect(page.webSocketDebuggerUrl);

    // Wait for deviceready and for the app's own startup restore attempt to finish.
    // With no saved server URL that attempt uses the in-app mock and finds no key.
    await waitFor('deviceready + startup restore', () => cdp.eval(`
        !!(window.RC && document.getElementById('status').classList.contains('ready') &&
           /No restore key|startup:|Signed in/.test(document.getElementById('log').innerText))`), { timeout: 45000 });
    return cdp;
}

// ---- tests ---------------------------------------------------------------------------------

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const synced = (app) => app.eval('RC.isRestoreCredentialSynced()');
const sessionUser = (app) => app.eval('session && session.username');

test('plugin is available and supported', async (app) => {
    assert.equal(await app.eval('typeof cordova.plugins.RestoreCredentials'), 'object');
    assert.equal(await app.eval('RC.isSupported()'), true);
    assert.equal(await synced(app), false, 'fresh install has no synced restore key');
});

test('invalid request JSON is rejected with INVALID_REQUEST', async (app) => {
    const code = await app.eval(`RC.createRestoreCredential('not json').then(() => 'resolved', (e) => e.code)`);
    assert.equal(code, 'INVALID_REQUEST');
});

test('use the example backend', async (app) => {
    await app.eval(`(() => {
        const input = document.getElementById('serverUrl');
        input.value = ${JSON.stringify(SERVER_URL)};
        input.dispatchEvent(new Event('change'));
        document.getElementById('log').textContent = '';
    })()`);
    assert.equal(await app.eval('backend().name'), SERVER_URL);
});

test('sign-in creates a restore key and registers it with the server', async (app) => {
    await app.eval('signIn()');
    assert.equal(await sessionUser(app), 'alice@example.com');
    assert.equal(await synced(app), true);
    const keys = await restoreKeysOf('alice@example.com');
    assert.equal(keys.length, 1, 'server stored one restore key');
});

test('restore key signs the user in silently', async (app) => {
    const [key] = await restoreKeysOf('alice@example.com');
    await app.eval('session = null');
    await app.eval('tryRestore()');
    assert.equal(await sessionUser(app), 'alice@example.com');
    assert.match(backendOutput, new RegExp(`\\[verify\\] alice@example\\.com signed in with restore key ${key.id.slice(0, 12)}`),
        'server verified the assertion with the registered key');
    assert.match(await app.eval(`document.getElementById('log').innerText`), /Signed in silently as alice@example\.com/);
});

test('server-side session revocation (401) clears the restore key', async (app) => {
    await app.eval('revokeAll()');
    await app.eval('checkSession()');
    assert.equal(await sessionUser(app), null);
    assert.equal(await synced(app), false);
    await app.eval('tryRestore()');
    assert.equal(await sessionUser(app), null, 'no silent sign-in after the key was cleared');
});

test('sign-out deletes the restore key', async (app) => {
    await app.eval('signIn()');
    assert.equal(await synced(app), true);
    await app.eval('signOut()');
    assert.equal(await synced(app), false);
    await app.eval('tryRestore()');
    assert.equal(await sessionUser(app), null);
});

// ---- main ----------------------------------------------------------------------------------

async function collectArtifacts(app) {
    // Written synchronously: the process exits right after this.
    writeFileSync(path.join(ARTIFACTS, 'backend.log'), backendOutput);
    if (app) {
        try {
            writeFileSync(path.join(ARTIFACTS, 'app-log.txt'), await app.eval(`document.getElementById('log').innerText`));
        } catch { /* app gone */ }
    }
    try {
        writeFileSync(path.join(ARTIFACTS, 'screenshot.png'), execFileSync(ADB, [...SERIAL, 'exec-out', 'screencap', '-p'], { timeout: 30000 }));
    } catch { /* no screen */ }
    writeFileSync(path.join(ARTIFACTS, 'logcat.txt'), adbQuiet('logcat', '-d', '-v', 'time'));
}

let app;
let failed = 0;
try {
    console.log(`device: ${adb('shell', 'getprop', 'ro.product.model')} (API ${adb('shell', 'getprop', 'ro.build.version.sdk')}), ` +
        `GMS ${(adbQuiet('shell', 'dumpsys package com.google.android.gms | grep -m1 versionName').match(/versionName=(\S+)/) || [])[1] || 'none'}`);
    adbQuiet('logcat', '-c');
    await startBackend();
    app = await attachToApp();

    for (const t of tests) {
        const start = Date.now();
        try {
            await t.fn(app);
            console.log(`✔ ${t.name} (${Date.now() - start}ms)`);
        } catch (e) {
            failed++;
            console.log(`✖ ${t.name}\n    ${e.message.split('\n').join('\n    ')}`);
            break; // later tests depend on earlier state
        }
    }
} catch (e) {
    failed++;
    console.log(`✖ setup failed: ${e.message}`);
    console.log(`--- backend output ---\n${backendOutput || '(none)'}\n---`);
} finally {
    await collectArtifacts(app);
    app?.close();
    backend?.kill();
    adbQuiet('forward', '--remove', `tcp:${DEVTOOLS_PORT}`);
    adbQuiet('reverse', '--remove', `tcp:${PORT}`);
}

console.log(failed ? `\nFAILED (artifacts in ${ARTIFACTS})` : `\nall ${tests.length} tests passed`);
process.exit(failed ? 1 : 0);
