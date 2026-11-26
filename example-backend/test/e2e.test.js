/*
 * End-to-end test of the Restore Credentials flow against the real server, using a
 * software authenticator that builds the same WebAuthn JSON that Credential Manager
 * returns (registrationResponseJson / authenticationResponseJson). It reports the
 * Android origin and sets uv=false on assertions, like a restore key.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { isoBase64URL, isoCBOR } from '@simplewebauthn/server/helpers';

const PORT = 3000 + Math.floor(Math.random() * 1000);
const BASE = `http://localhost:${PORT}`;
const RP_ID = 'restore.example.test';
// Any 32-byte fingerprint will do; the server derives the Android origin from it.
const CERT_SHA256 = randomBytes(32).toString('hex').toUpperCase().match(/../g).join(':');
const ANDROID_ORIGIN = 'android:apk-key-hash:' + isoBase64URL.fromBuffer(Buffer.from(CERT_SHA256.replace(/:/g, ''), 'hex'));

let server;
let dataDir;

before(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'rc-backend-'));
    server = spawn(process.execPath, ['server.js'], {
        cwd: path.join(import.meta.dirname, '..'),
        env: { ...process.env, PORT: String(PORT), RP_ID, ANDROID_CERT_SHA256: CERT_SHA256, DB_FILE: path.join(dataDir, 'db.json') },
        stdio: ['ignore', 'pipe', 'inherit'],
    });
    await new Promise((resolve, reject) => {
        server.stdout.on('data', (d) => { if (String(d).includes('backend on')) resolve(); });
        server.on('exit', (code) => reject(new Error('server exited with ' + code)));
    });
});

after(() => {
    server?.kill();
    rmSync(dataDir, { recursive: true, force: true });
});

async function api(method, url, { body, token } = {}) {
    const res = await fetch(BASE + url, {
        method,
        headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: 'Bearer ' + token } : {}),
        },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
}

// ---- Software authenticator ------------------------------------------------------------

const sha256 = (data) => createHash('sha256').update(data).digest();

class SoftAuthenticator {
    constructor() {
        this.keys = []; // { credId, privateKey, userHandle, rpId, counter }
    }

    // Build the response for navigator.credentials.create / CreateRestoreCredentialRequest.
    create(options, origin = ANDROID_ORIGIN) {
        const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
        const jwk = publicKey.export({ format: 'jwk' });
        const credId = randomBytes(16);
        const cose = new Map([
            [1, 2], [3, -7], [-1, 1],
            [-2, Buffer.from(jwk.x, 'base64url')],
            [-3, Buffer.from(jwk.y, 'base64url')],
        ]);
        const authData = Buffer.concat([
            sha256(options.rp.id),
            Buffer.from([0x01 | 0x04 | 0x08 | 0x10 | 0x40]), // UP, UV, BE, BS, AT
            Buffer.alloc(4),                                // signCount 0
            Buffer.alloc(16),                               // AAGUID
            Buffer.from([0, credId.length]), credId,
            Buffer.from(isoCBOR.encode(cose)),
        ]);
        const attestationObject = isoCBOR.encode(new Map([
            ['fmt', 'none'], ['attStmt', new Map()], ['authData', new Uint8Array(authData)],
        ]));
        const clientDataJSON = JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin });
        this.keys.push({ credId, privateKey, userHandle: options.user.id, rpId: options.rp.id });
        const id = isoBase64URL.fromBuffer(credId);
        return JSON.stringify({
            id, rawId: id, type: 'public-key',
            response: {
                clientDataJSON: isoBase64URL.fromUTF8String(clientDataJSON),
                attestationObject: isoBase64URL.fromBuffer(attestationObject),
                transports: ['internal'],
            },
            clientExtensionResults: {},
            authenticatorAttachment: 'platform',
        });
    }

    // Build the response for GetRestoreCredentialOption (userless, uv=false).
    get(options, origin = ANDROID_ORIGIN) {
        const key = this.keys.find((k) => k.rpId === options.rpId);
        if (!key) return null;
        const authData = Buffer.concat([
            sha256(options.rpId),
            Buffer.from([0x01 | 0x08 | 0x10]), // UP, BE, BS; no UV
            Buffer.alloc(4),
        ]);
        const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin }));
        const signature = sign('sha256', Buffer.concat([authData, sha256(clientDataJSON)]), key.privateKey);
        const id = isoBase64URL.fromBuffer(key.credId);
        return JSON.stringify({
            id, rawId: id, type: 'public-key',
            response: {
                clientDataJSON: isoBase64URL.fromBuffer(clientDataJSON),
                authenticatorData: isoBase64URL.fromBuffer(authData),
                signature: isoBase64URL.fromBuffer(signature),
                userHandle: key.userHandle,
            },
            clientExtensionResults: {},
            authenticatorAttachment: 'platform',
        });
    }
}

// ---- Tests -----------------------------------------------------------------------------

test('full lifecycle: register on old device, restore on new device, revoke', async () => {
    const device = new SoftAuthenticator();

    // Old device: sign in, then create and register a restore key.
    const login = await api('POST', '/auth/login', { body: { username: 'alice' } });
    assert.equal(login.status, 200);
    const token = login.json.token;

    const regOpts = await api('GET', '/webauthn/restore/register-options', { token });
    assert.equal(regOpts.status, 200);
    assert.equal(regOpts.json.rp.id, RP_ID);
    assert.deepEqual(regOpts.json.pubKeyCredParams.map((p) => p.alg), [-7, -257]);
    assert.match(regOpts.json.challenge, /^[A-Za-z0-9_-]+$/, 'challenge is unpadded base64url');
    assert.match(regOpts.json.user.id, /^[A-Za-z0-9_-]+$/, 'user.id is unpadded base64url');

    const reg = await api('POST', '/webauthn/restore/register', { token, body: device.create(regOpts.json) });
    assert.equal(reg.status, 200, JSON.stringify(reg.json));

    // New device: the key was transferred, there's no session yet. Userless sign-in.
    const authOpts = await api('GET', '/webauthn/restore/auth-options');
    assert.equal(authOpts.status, 200);
    assert.deepEqual(authOpts.json.allowCredentials, []);
    assert.equal(authOpts.json.userVerification, 'discouraged');

    const verify = await api('POST', '/webauthn/restore/verify', { body: device.get(authOpts.json) });
    assert.equal(verify.status, 200, JSON.stringify(verify.json));
    assert.equal(verify.json.user.username, 'alice');
    assert.ok(verify.json.token);

    // The restore key doesn't appear as a passkey, and the session works.
    const me = await api('GET', '/me', { token: verify.json.token });
    assert.equal(me.status, 200);
    assert.equal(me.json.restoreKeys, 1);

    // Password reset: every session gets a 401, so the app clears its restore key.
    assert.equal((await api('POST', '/auth/revoke-all', { token: verify.json.token })).status, 200);
    assert.equal((await api('GET', '/me', { token })).status, 401);
    assert.equal((await api('GET', '/me', { token: verify.json.token })).status, 401);
});

test('rejects a replayed challenge', async () => {
    const device = new SoftAuthenticator();
    const { json: { token } } = await api('POST', '/auth/login', { body: { username: 'bob' } });
    const regOpts = await api('GET', '/webauthn/restore/register-options', { token });
    await api('POST', '/webauthn/restore/register', { token, body: device.create(regOpts.json) });

    const authOpts = await api('GET', '/webauthn/restore/auth-options');
    const assertion = device.get(authOpts.json);
    assert.equal((await api('POST', '/webauthn/restore/verify', { body: assertion })).status, 200);
    assert.equal((await api('POST', '/webauthn/restore/verify', { body: assertion })).status, 400);
});

test('rejects an unexpected origin (app signed with a different key)', async () => {
    const device = new SoftAuthenticator();
    const { json: { token } } = await api('POST', '/auth/login', { body: { username: 'carol' } });
    const regOpts = await api('GET', '/webauthn/restore/register-options', { token });
    const reg = await api('POST', '/webauthn/restore/register', {
        token, body: device.create(regOpts.json, 'android:apk-key-hash:not-the-right-app'),
    });
    assert.equal(reg.status, 400);
    assert.match(reg.json.error, /origin/i);
});

test('register endpoints require a session', async () => {
    assert.equal((await api('GET', '/webauthn/restore/register-options')).status, 401);
    assert.equal((await api('POST', '/webauthn/restore/register', { body: {} })).status, 401);
});

test('keeps at most MAX_RESTORE_KEYS_PER_USER keys per user', async () => {
    const { json: { token } } = await api('POST', '/auth/login', { body: { username: 'dave' } });
    for (let i = 0; i < 7; i++) {
        const device = new SoftAuthenticator();
        const regOpts = await api('GET', '/webauthn/restore/register-options', { token });
        assert.equal((await api('POST', '/webauthn/restore/register', { token, body: device.create(regOpts.json) })).status, 200);
    }
    const me = await api('GET', '/me', { token });
    assert.equal(me.json.restoreKeys, 5);
});

test('serves assetlinks.json for the app', async () => {
    const res = await api('GET', '/.well-known/assetlinks.json');
    assert.equal(res.json[0].target.package_name, 'com.example.restorecredentials');
    assert.deepEqual(res.json[0].target.sha256_cert_fingerprints, [CERT_SHA256]);
});
