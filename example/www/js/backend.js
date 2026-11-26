/*
 * Client for ../../example-backend. MockBackend has the same interface for running
 * without a server (it generates valid options JSON but verifies nothing).
 */
function HttpError(status, message) {
    this.status = status;
    this.code = 'HTTP_' + status;
    this.message = message;
}

function HttpBackend(baseUrl) {
    baseUrl = baseUrl.replace(/\/+$/, '');

    function request(method, path, opts) {
        opts = opts || {};
        // The ngrok header skips ngrok's free-tier browser warning page; other servers ignore it.
        var headers = { 'Content-Type': 'application/json', 'ngrok-skip-browser-warning': '1' };
        if (opts.token) headers.Authorization = 'Bearer ' + opts.token;
        return fetch(baseUrl + path, {
            method: method,
            headers: headers,
            // Credential Manager's response JSON is already a string: send it as-is.
            body: opts.body === undefined ? undefined
                : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)
        }).then(function (res) {
            return res.json().catch(function () { return {}; }).then(function (json) {
                if (!res.ok) throw new HttpError(res.status, json.error || res.statusText);
                return json;
            });
        });
    }

    return {
        name: baseUrl,
        login: function (username) { return request('POST', '/auth/login', { body: { username: username } }); },
        me: function (token) { return request('GET', '/me', { token: token }); },
        logout: function (token) { return request('POST', '/auth/logout', { token: token }); },
        revokeAll: function (token) { return request('POST', '/auth/revoke-all', { token: token }); },
        registerOptions: function (token) { return request('GET', '/webauthn/restore/register-options', { token: token }); },
        register: function (token, json) { return request('POST', '/webauthn/restore/register', { token: token, body: json }); },
        authOptions: function () { return request('GET', '/webauthn/restore/auth-options'); },
        verify: function (json) { return request('POST', '/webauthn/restore/verify', { body: json }); }
    };
}

function MockBackend(rpId) {
    function base64url(bytes) {
        var bin = '';
        for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }
    function random(len) {
        var b = new Uint8Array(len);
        crypto.getRandomValues(b);
        return base64url(b);
    }
    function fromBase64url(s) {
        return new TextDecoder().decode(Uint8Array.from(
            atob(s.replace(/-/g, '+').replace(/_/g, '/')), function (c) { return c.charCodeAt(0); }));
    }
    var sessions = {};

    function session(token) {
        return sessions[token] ? Promise.resolve(sessions[token])
            : Promise.reject(new HttpError(401, 'Not signed in'));
    }
    function newSession(username) {
        var token = random(16);
        sessions[token] = { username: username };
        return { token: token, user: { username: username } };
    }

    return {
        name: 'mock (rp.id ' + rpId + ')',
        login: function (username) { return Promise.resolve(newSession(username)); },
        me: function (token) { return session(token).then(function (u) { return { user: u }; }); },
        logout: function (token) { delete sessions[token]; return Promise.resolve({ ok: true }); },
        revokeAll: function () { sessions = {}; return Promise.resolve({ ok: true }); },
        registerOptions: function (token) {
            return session(token).then(function (u) {
                return {
                    challenge: random(32),
                    rp: { name: 'RestoreCredentials Example', id: rpId },
                    user: { id: base64url(new TextEncoder().encode('user:' + u.username)), name: u.username, displayName: u.username },
                    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
                    attestation: 'none',
                    excludeCredentials: [],
                    authenticatorSelection: { requireResidentKey: true, residentKey: 'required', userVerification: 'required' }
                };
            });
        },
        register: function (token) { return session(token).then(function () { return { ok: true }; }); },
        authOptions: function () {
            return Promise.resolve({ challenge: random(32), allowCredentials: [], rpId: rpId, userVerification: 'discouraged' });
        },
        verify: function (json) {
            var handle = JSON.parse(json).response.userHandle;
            return Promise.resolve(newSession(handle ? fromBase64url(handle).replace(/^user:/, '') : 'unknown'));
        }
    };
}
