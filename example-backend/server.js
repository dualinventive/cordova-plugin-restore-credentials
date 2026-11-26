/*
 * Example relying party (WebAuthn) server for cordova-plugin-restore-credentials.
 *
 * It's a demo: logins are fake, data lives in a JSON file, and there is no rate
 * limiting. The Restore Credentials parts are the bits to copy:
 *   - restore keys are stored with their own type, separate from passkeys
 *   - verification accepts uv=false (Android forces userVerification=discouraged)
 *   - the authentication-options endpoint is unauthenticated (userless discovery)
 *   - several restore keys per user (one per device), with a per-user limit and an
 *     inactivity TTL instead of deleting keys on client sign-out
 *   - session revocation (for example a password reset) leads the app to clear its key
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import express from 'express';
import {
    generateAuthenticationOptions,
    generateRegistrationOptions,
    verifyAuthenticationResponse,
    verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { isoBase64URL } from '@simplewebauthn/server/helpers';

// ---------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------

const PORT = Number(process.env.PORT || 3000);
const RP_ID = process.env.RP_ID || 'localhost';
const RP_NAME = process.env.RP_NAME || 'RestoreCredentials Example';
const ANDROID_PACKAGE = process.env.ANDROID_PACKAGE || 'com.example.restorecredentials';
const MAX_RESTORE_KEYS_PER_USER = Number(process.env.MAX_RESTORE_KEYS_PER_USER || 5);
const RESTORE_KEY_TTL_DAYS = Number(process.env.RESTORE_KEY_TTL_DAYS || 180);
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const DB_FILE = process.env.DB_FILE || path.join(import.meta.dirname, 'data', 'db.json');

/**
 * SHA-256 fingerprints of the APK signing certificate(s), for example
 * "8E:DE:5A:...". They define the Android origin ("android:apk-key-hash:<base64url>")
 * and are served in assetlinks.json. Falls back to the local debug keystore.
 */
function androidCertFingerprints() {
    if (process.env.ANDROID_CERT_SHA256) {
        return process.env.ANDROID_CERT_SHA256.split(',').map((s) => s.trim()).filter(Boolean);
    }
    const keystore = path.join(homedir(), '.android', 'debug.keystore');
    if (!existsSync(keystore)) return [];
    try {
        const out = execFileSync('keytool', [
            '-list', '-v', '-keystore', keystore, '-alias', 'androiddebugkey', '-storepass', 'android',
        ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        const match = out.match(/SHA256:\s*([0-9A-F:]{95})/i);
        if (match) {
            console.log('[config] ANDROID_CERT_SHA256 not set, using the debug keystore fingerprint');
            return [match[1].toUpperCase()];
        }
    } catch {
        // keytool isn't on PATH
    }
    return [];
}

const CERT_FINGERPRINTS = androidCertFingerprints();

const EXPECTED_ORIGINS = [
    `https://${RP_ID}`,
    ...CERT_FINGERPRINTS.map((fp) =>
        'android:apk-key-hash:' + isoBase64URL.fromBuffer(Buffer.from(fp.replace(/:/g, ''), 'hex'))),
    ...(process.env.EXTRA_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
];

// ---------------------------------------------------------------------------------------
// Storage (a JSON file; use a real database in production)
// ---------------------------------------------------------------------------------------

/**
 * @typedef {{ id: string, username: string, createdAt: number }} User
 *   id is the WebAuthn user handle (base64url). It comes back as response.userHandle.
 * @typedef {{
 *   id: string, userId: string, type: 'restore' | 'passkey', publicKey: string,
 *   counter: number, transports?: string[], backedUp: boolean,
 *   createdAt: number, lastUsedAt: number
 * }} StoredCredential
 * @typedef {{ userId: string, createdAt: number }} Session
 */

const db = loadDb();

function loadDb() {
    if (existsSync(DB_FILE)) return JSON.parse(readFileSync(DB_FILE, 'utf8'));
    return { users: {}, credentials: {}, sessions: {} };
}

function saveDb() {
    mkdirSync(path.dirname(DB_FILE), { recursive: true });
    const tmp = DB_FILE + '.tmp';
    writeFileSync(tmp, JSON.stringify(db, null, 2));
    renameSync(tmp, DB_FILE);
}

/** @returns {User} */
function findOrCreateUser(username) {
    const existing = Object.values(db.users).find((u) => u.username === username);
    if (existing) return existing;
    const user = { id: isoBase64URL.fromBuffer(randomBytes(32)), username, createdAt: Date.now() };
    db.users[user.id] = user;
    saveDb();
    return user;
}

function restoreKeysOf(userId) {
    return Object.values(db.credentials).filter((c) => c.userId === userId && c.type === 'restore');
}

/**
 * Restore keys are system-managed. Uninstalling the app or clearing its data deletes
 * the key on the device without telling the server, so prune here:
 *   - keys unused for RESTORE_KEY_TTL_DAYS. The TTL is long so a key outlives a device
 *     upgrade, even if the user signs out on the old device after the transfer.
 *   - keys beyond MAX_RESTORE_KEYS_PER_USER (oldest first). A user can have several
 *     devices, so allow a few.
 */
function pruneRestoreKeys(userId) {
    const cutoff = Date.now() - RESTORE_KEY_TTL_DAYS * 24 * 60 * 60 * 1000;
    const all = Object.values(db.credentials).filter((c) => c.type === 'restore' && (!userId || c.userId === userId));
    let removed = 0;
    for (const c of all) {
        if (c.lastUsedAt < cutoff) {
            delete db.credentials[c.id];
            removed++;
        }
    }
    const userIds = userId ? [userId] : [...new Set(all.map((c) => c.userId))];
    for (const uid of userIds) {
        const keys = restoreKeysOf(uid).sort((a, b) => b.lastUsedAt - a.lastUsedAt);
        for (const c of keys.slice(MAX_RESTORE_KEYS_PER_USER)) {
            delete db.credentials[c.id];
            removed++;
        }
    }
    if (removed) {
        saveDb();
        console.log(`[prune] removed ${removed} stale restore key(s)`);
    }
}

// Challenges are short-lived and single-use. Kept in memory.
/** @type {Map<string, { purpose: 'register' | 'authenticate', userId?: string, expires: number }>} */
const challenges = new Map();

function rememberChallenge(challenge, purpose, userId) {
    challenges.set(challenge, { purpose, userId, expires: Date.now() + CHALLENGE_TTL_MS });
}

/** Consumes the challenge if it was issued for this purpose (and user) and hasn't expired. */
function consumeChallenge(challenge, purpose, userId) {
    const entry = challenges.get(challenge);
    if (!entry) return false;
    challenges.delete(challenge);
    return entry.purpose === purpose && entry.expires > Date.now() && (!userId || entry.userId === userId);
}

function newSession(userId) {
    const token = isoBase64URL.fromBuffer(randomBytes(32));
    db.sessions[token] = { userId, createdAt: Date.now() };
    saveDb();
    return token;
}

// ---------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------

const app = express();
app.use(express.json({ limit: '100kb' }));

// The Cordova WebView runs on https://localhost, so allow cross-origin requests.
app.use((req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, ngrok-skip-browser-warning');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

app.use((req, _res, next) => {
    console.log(`${req.method} ${req.path}`);
    next();
});

function requireSession(req, res, next) {
    const token = (req.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    const session = token && db.sessions[token];
    const user = session && db.users[session.userId];
    // A 401 tells the app its session is gone. The app must then call
    // clearRestoreCredential() so it doesn't silently sign back in.
    if (!user) return res.status(401).json({ error: 'Not signed in' });
    req.user = user;
    req.token = token;
    next();
}

const publicUser = (u) => ({ id: u.id, username: u.username });

// Digital Asset Links: associates RP_ID with the Android app (same as for passkeys).
app.get('/.well-known/assetlinks.json', (_req, res) => {
    res.json([{
        relation: ['delegate_permission/common.handle_all_urls', 'delegate_permission/common.get_login_creds'],
        target: { namespace: 'android_app', package_name: ANDROID_PACKAGE, sha256_cert_fingerprints: CERT_FINGERPRINTS },
    }]);
});

// --- Regular sign-in (demo: any username, no password check) ---------------------------

app.post('/auth/login', (req, res) => {
    const username = String(req.body?.username || '').trim();
    if (!username) return res.status(400).json({ error: 'username is required' });
    const user = findOrCreateUser(username);
    res.json({ token: newSession(user.id), user: publicUser(user) });
});

app.get('/me', requireSession, (req, res) => {
    res.json({ user: publicUser(req.user), restoreKeys: restoreKeysOf(req.user.id).length });
});

// Sign-out ends the session but keeps the restore key on the server: the key may
// still be needed by a device that was just restored (TTL pruning deletes it later).
// The app deletes its local key with clearRestoreCredential().
app.post('/auth/logout', requireSession, (req, res) => {
    delete db.sessions[req.token];
    saveDb();
    res.json({ ok: true });
});

// Simulates a password reset or remote sign-out: every session for the user becomes
// invalid, so each device gets a 401 on its next request and clears its restore key.
app.post('/auth/revoke-all', requireSession, (req, res) => {
    for (const [token, s] of Object.entries(db.sessions)) {
        if (s.userId === req.user.id) delete db.sessions[token];
    }
    saveDb();
    res.json({ ok: true });
});

// --- Restore key registration (previous device, authenticated) ------------------------

app.get('/webauthn/restore/register-options', requireSession, async (req, res) => {
    const options = await generateRegistrationOptions({
        rpName: RP_NAME,
        rpID: RP_ID,
        userName: req.user.username,
        userDisplayName: req.user.username,
        userID: isoBase64URL.toBuffer(req.user.id),
        attestationType: 'none',
        // Left empty on purpose: a restored device already holds the old device's key,
        // and excluding it would stop the new device from creating its own.
        excludeCredentials: [],
        authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
        supportedAlgorithmIDs: [-7, -257], // ES256, RS256
    });
    rememberChallenge(options.challenge, 'register', req.user.id);
    res.json(options);
});

app.post('/webauthn/restore/register', requireSession, async (req, res) => {
    const response = req.body;
    let verification;
    try {
        verification = await verifyRegistrationResponse({
            response,
            expectedChallenge: (c) => consumeChallenge(c, 'register', req.user.id),
            expectedOrigin: EXPECTED_ORIGINS,
            expectedRPID: RP_ID,
            // Restore keys are created silently, without biometrics or screen-lock UI.
            requireUserVerification: false,
        });
    } catch (e) {
        console.warn('[register] verification failed:', e.message);
        return res.status(400).json({ error: e.message });
    }
    if (!verification.verified) return res.status(400).json({ error: 'Verification failed' });

    const { credential, credentialBackedUp } = verification.registrationInfo;
    const now = Date.now();
    db.credentials[credential.id] = {
        id: credential.id,
        userId: req.user.id,
        type: 'restore', // keeps it out of user-facing passkey lists
        publicKey: isoBase64URL.fromBuffer(credential.publicKey),
        counter: credential.counter,
        transports: credential.transports,
        backedUp: credentialBackedUp,
        createdAt: now,
        lastUsedAt: now,
    };
    saveDb();
    pruneRestoreKeys(req.user.id);
    console.log(`[register] restore key ${credential.id.slice(0, 12)}… stored for ${req.user.username}`);
    res.json({ ok: true });
});

// --- Restore key sign-in (new device, unauthenticated) --------------------------------
// The BackupAgent calls the same two endpoints (RestoreCredentialsAuthOptionsUrl /
// RestoreCredentialsAuthVerifyUrl).

app.get('/webauthn/restore/auth-options', async (_req, res) => {
    const options = await generateAuthenticationOptions({
        rpID: RP_ID,
        allowCredentials: [], // the user isn't known yet
        userVerification: 'discouraged',
    });
    rememberChallenge(options.challenge, 'authenticate');
    res.json(options);
});

app.post('/webauthn/restore/verify', async (req, res) => {
    const response = req.body;
    const stored = response?.id && db.credentials[response.id];
    if (!stored || stored.type !== 'restore') {
        return res.status(400).json({ error: 'Unknown restore key' });
    }
    // userHandle is the user.id registered at creation; it must match the key's owner.
    if (response.response?.userHandle && response.response.userHandle !== stored.userId) {
        return res.status(400).json({ error: 'userHandle does not match restore key' });
    }
    const user = db.users[stored.userId];
    if (!user) return res.status(400).json({ error: 'Unknown user' });

    let verification;
    try {
        verification = await verifyAuthenticationResponse({
            response,
            expectedChallenge: (c) => consumeChallenge(c, 'authenticate'),
            expectedOrigin: EXPECTED_ORIGINS,
            expectedRPID: RP_ID,
            credential: {
                id: stored.id,
                publicKey: isoBase64URL.toBuffer(stored.publicKey),
                counter: stored.counter,
                transports: stored.transports,
            },
            // Android overrides userVerification to "discouraged": expect uv=false.
            requireUserVerification: false,
        });
    } catch (e) {
        console.warn('[verify] verification failed:', e.message);
        return res.status(400).json({ error: e.message });
    }
    if (!verification.verified) return res.status(400).json({ error: 'Verification failed' });

    stored.counter = verification.authenticationInfo.newCounter;
    stored.lastUsedAt = Date.now();
    saveDb();
    console.log(`[verify] ${user.username} signed in with restore key ${stored.id.slice(0, 12)}…`);
    res.json({ token: newSession(user.id), user: publicUser(user) });
});

// --- Demo only: inspect state (no secrets) --------------------------------------------

app.get('/debug/state', (_req, res) => {
    res.json({
        config: { RP_ID, ANDROID_PACKAGE, EXPECTED_ORIGINS },
        users: Object.values(db.users).map((u) => ({
            ...publicUser(u),
            sessions: Object.values(db.sessions).filter((s) => s.userId === u.id).length,
            restoreKeys: restoreKeysOf(u.id).map((c) => ({
                id: c.id, backedUp: c.backedUp,
                createdAt: new Date(c.createdAt).toISOString(),
                lastUsedAt: new Date(c.lastUsedAt).toISOString(),
            })),
        })),
    });
});

app.use((err, _req, res, _next) => {
    console.error(err);
    res.status(err.status || 500).json({ error: err.message || 'Internal error' });
});

pruneRestoreKeys();
setInterval(() => pruneRestoreKeys(), 60 * 60 * 1000).unref();

// Express 5 passes listen errors (e.g. EADDRINUSE) to this callback instead of throwing.
app.listen(PORT, (err) => {
    if (err) {
        console.error(`Could not listen on port ${PORT}: ${err.code || err.message}` +
            (err.code === 'EADDRINUSE' ? ' (another server is already running there; set PORT=...)' : ''));
        process.exit(1);
    }
    console.log(`Restore Credentials example backend on http://localhost:${PORT}`);
    console.log(`  RP_ID            ${RP_ID}`);
    console.log(`  Android package  ${ANDROID_PACKAGE}`);
    console.log(`  Expected origins ${EXPECTED_ORIGINS.join(', ')}`);
    if (!CERT_FINGERPRINTS.length) {
        console.warn('  ! No ANDROID_CERT_SHA256: requests from the Android app will fail the origin check');
    }
});
