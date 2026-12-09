'use strict';
/**
 * Google sign-in via DEVICE-CODE LINKING (Phase 4) -- no Godot plugins.
 *
 * Flow:
 *  1. The game opens GET /auth/google in the phone browser
 *     (OS.shell_open). The page loads the Firebase Web SDK, the player
 *     signs in with Google (signInWithPopup), and the page POSTs the
 *     Firebase ID token to POST /auth/code.
 *  2. The server VERIFIES the ID token itself -- RS256 signature against
 *     Google's published x509 certs (the securetoken JWKS endpoint),
 *     iss/aud/exp checks, pure Node `crypto`. NO firebase-admin, NO
 *     service account. On success it mints a 6-digit link code
 *     (code -> {firebaseUid, name, email}, 10-minute TTL, single use)
 *     and the page displays it big.
 *  3. The player types the code in the game; the game sends
 *     {t:'link_google', code} over its WebSocket; the server links
 *     accounts.firebaseUid (+ googleName/googleEmail) to the SAME guest
 *     account -- the HAC- UID and all progress stay.
 *
 * Config: FIREBASE_WEB_CONFIG env = the Firebase WEB app config JSON
 * (from Firebase console -> project settings -> web app). If it is not
 * set, /auth/google honestly says "not configured yet" instead of
 * faking a sign-in. FIREBASE_PROJECT_ID env overrides the project id
 * (default: the config's projectId, else 'hero-auction-clash').
 *
 * TEST BYPASS: only when env HAC_AUTH_TEST=1, tokens of the form
 *   test:<firebaseUid>:<name>:<email>
 * are accepted as pre-verified. NEVER set that env in production.
 */
const crypto = require('crypto');
const accounts = require('./accounts');

const CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const CODE_TTL_MS = 10 * 60 * 1000;
const TEST_MODE = process.env.HAC_AUTH_TEST === '1';

function b64urlJson(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

class GoogleAuth {
  constructor(store) {
    this.store = store;
    this.codes = new Map(); // code -> {firebaseUid, name, email, expiresAt}
    this.certs = null; // kid -> PEM
    this.certsExp = 0;
  }

  webConfig() {
    const raw = process.env.FIREBASE_WEB_CONFIG;
    if (!raw) return null;
    try {
      const cfg = JSON.parse(raw);
      if (cfg && cfg.apiKey && cfg.authDomain && cfg.appId) return cfg;
      return null;
    } catch (e) {
      return null;
    }
  }

  projectId() {
    if (process.env.FIREBASE_PROJECT_ID) return process.env.FIREBASE_PROJECT_ID;
    const cfg = this.webConfig();
    if (cfg && cfg.projectId) return cfg.projectId;
    return 'hero-auction-clash';
  }

  configured() {
    return !!this.webConfig();
  }

  // ------------------------------------------------------------ certs
  async _certs() {
    const now = Date.now();
    if (this.certs && now < this.certsExp) return this.certs;
    const res = await fetch(CERTS_URL);
    if (!res.ok) throw new Error('certs fetch failed: ' + res.status);
    const map = await res.json();
    const cc = res.headers.get('cache-control') || '';
    const m = /max-age=(\d+)/.exec(cc);
    this.certs = map;
    this.certsExp = now + (m ? parseInt(m[1], 10) * 1000 : 3600 * 1000);
    return this.certs;
  }

  /**
   * Verify a Firebase ID token. Returns the claims
   * {sub, name, email} or throws. Test tokens only in HAC_AUTH_TEST=1.
   */
  async verifyIdToken(token) {
    if (typeof token !== 'string' || !token) throw new Error('token missing');
    if (TEST_MODE && token.startsWith('test:')) {
      const parts = token.split(':');
      // test:<uid>:<name>:<email> (name/email may contain ':' -> rejoin tail carefully:
      // format is fixed 4 fields; email is last, name is third)
      if (parts.length < 4 || !parts[1]) throw new Error('bad test token');
      return { sub: parts[1], name: parts[2] || '', email: parts.slice(3).join(':') || '' };
    }
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error('malformed token');
    const header = b64urlJson(parts[0]);
    const payload = b64urlJson(parts[1]);
    if (header.alg !== 'RS256') throw new Error('unexpected alg');
    if (!header.kid) throw new Error('missing kid');
    const certs = await this._certs();
    const pem = certs[header.kid];
    if (!pem) throw new Error('unknown kid');
    const key = crypto.createPublicKey(pem);
    const ok = crypto.verify(
      'RSA-SHA256',
      Buffer.from(parts[0] + '.' + parts[1]),
      key,
      Buffer.from(parts[2], 'base64url'),
    );
    if (!ok) throw new Error('bad signature');
    const projectId = this.projectId();
    const now = Math.floor(Date.now() / 1000);
    if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw new Error('bad iss');
    if (payload.aud !== projectId) throw new Error('bad aud');
    if (typeof payload.exp !== 'number' || payload.exp <= now) throw new Error('token expired');
    if (typeof payload.iat === 'number' && payload.iat > now + 300) throw new Error('token from the future');
    if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 128) throw new Error('bad sub');
    return {
      sub: payload.sub,
      name: typeof payload.name === 'string' ? payload.name.slice(0, 80) : '',
      email: typeof payload.email === 'string' ? payload.email.slice(0, 120) : '',
    };
  }

  // ------------------------------------------------------------- codes
  _prune() {
    const now = Date.now();
    for (const [code, rec] of this.codes) {
      if (rec.expiresAt <= now) this.codes.delete(code);
    }
  }

  /** Verify the token, then mint a fresh 6-digit code. */
  async createCode(idToken) {
    const claims = await this.verifyIdToken(idToken);
    this._prune();
    let code = '';
    for (let tries = 0; tries < 50; tries++) {
      code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      if (!this.codes.has(code)) break;
    }
    this.codes.set(code, {
      firebaseUid: claims.sub,
      name: claims.name,
      email: claims.email,
      expiresAt: Date.now() + CODE_TTL_MS,
    });
    return { code, name: claims.name, email: claims.email };
  }

  /**
   * Link a code to the session's account. Single-use: the code is
   * consumed on ANY link attempt outcome except a malformed code.
   * Returns {ok, msg}.
   */
  async link(session, rawCode) {
    const acc = session.account;
    if (!acc) return { ok: false, msg: 'Pehle connect karo' };
    const code = String(rawCode || '').trim();
    if (!/^\d{6}$/.test(code)) return { ok: false, msg: 'Code 6-digit ka hona chahiye' };
    this._prune();
    const rec = this.codes.get(code);
    if (!rec) return { ok: false, msg: 'Code galat hai ya expire ho gaya' };
    this.codes.delete(code); // single-use
    if (acc.firebaseUid && acc.firebaseUid !== rec.firebaseUid) {
      return { ok: false, msg: 'Is account par pehle se dusra Google linked hai' };
    }
    const other = await this.store.getByFirebaseUid(rec.firebaseUid);
    if (other && other.uid !== acc.uid) {
      return { ok: false, msg: 'Ye Google account kisi aur HAC account se linked hai' };
    }
    acc.firebaseUid = rec.firebaseUid;
    acc.googleName = rec.name || acc.googleName;
    acc.googleEmail = rec.email || acc.googleEmail;
    accounts.ensureShape(acc);
    await this.store.save(acc);
    return { ok: true, msg: `Google linked ho gaya! ✅ ${rec.name || rec.email || ''}`.trim() };
  }

  // -------------------------------------------------------------- page
  pageHtml() {
    const cfg = this.webConfig();
    if (!cfg) {
      return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Hero Auction Clash — Google Sign-In</title></head>
<body style="font-family:sans-serif;background:#0d1020;color:#eef1ff;text-align:center;padding:32px">
<h2>🔧 Google Sign-In abhi configured nahi hai</h2>
<p>Server par FIREBASE_WEB_CONFIG set nahi hai. Game admin ko bolo —<br>
Firebase console se web app config chahiye. Tab tak guest account se khelo,<br>
tumhara progress isi device par safe hai.</p>
</body></html>`;
    }
    const cfgJson = JSON.stringify(cfg).replace(/</g, '\\u003c');
    return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Hero Auction Clash — Google Sign-In</title></head>
<body style="font-family:sans-serif;background:#0d1020;color:#eef1ff;text-align:center;padding:24px">
<h2>⚔️ Hero Auction Clash</h2>
<p id="status">Google se sign in karo…</p>
<button id="btn" style="font-size:18px;padding:14px 28px;border-radius:10px;border:0;background:#f5c542;color:#191204;font-weight:700">
Google se Sign In Karo</button>
<div id="codebox" style="display:none;margin-top:28px">
<p>Game me ye code daalo (10 minute valid hai):</p>
<div id="code" style="font-size:52px;font-weight:800;letter-spacing:10px;color:#7dff9a"></div>
<p id="who" style="color:#9aa3c7"></p>
<p>Ab game par wapas jao aur code daal do. Ye tab band kar sakte ho.</p>
</div>
<script src="https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js"></script>
<script src="https://www.gstatic.com/firebasejs/10.12.2/firebase-auth-compat.js"></script>
<script>
firebase.initializeApp(${cfgJson});
var statusEl = document.getElementById('status');
document.getElementById('btn').addEventListener('click', function () {
  statusEl.textContent = 'Google popup khul raha hai…';
  var provider = new firebase.auth.GoogleAuthProvider();
  firebase.auth().signInWithPopup(provider).then(function (result) {
    return result.user.getIdToken();
  }).then(function (idToken) {
    statusEl.textContent = 'Link code ban raha hai…';
    return fetch('/auth/code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: idToken })
    });
  }).then(function (res) {
    return res.json().then(function (j) {
      if (!res.ok) throw new Error(j.error || 'server error');
      return j;
    });
  }).then(function (j) {
    document.getElementById('code').textContent = j.code;
    document.getElementById('who').textContent = (j.name || '') + ' ' + (j.email || '');
    document.getElementById('codebox').style.display = 'block';
    statusEl.textContent = '✅ Ho gaya!';
  }).catch(function (e) {
    statusEl.textContent = '❌ Kuch gadbad: ' + e.message;
  });
});
</script>
</body></html>`;
  }
}

module.exports = { GoogleAuth, TEST_MODE };
