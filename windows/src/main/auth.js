// UAI cloud sign-in + sync for the Windows app.
//
// Google sign-in uses the system browser with a loopback redirect (the standard
// desktop OAuth flow), exchanges the code for a Google ID token, signs in to
// Firebase (signInWithIdp), and keeps the Firebase refresh token (encrypted with
// safeStorage) so you stay signed in. Sync reads/writes users/{uid}.data in
// Firestore over REST — the same single-JSON-blob shape the web app uses.

const { shell, safeStorage, app } = require("electron");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { URL, URLSearchParams } = require("url");
// cloud-config.js is generated from CI secrets (and gitignored); fall back to
// the example template so a missing file degrades to a clear sign-in error
// instead of crashing the whole app at startup.
let CFG;
try { CFG = require("./cloud-config"); }
catch (e) { try { CFG = require("./cloud-config.example"); } catch (e2) { CFG = {}; } }
const CONFIGURED = CFG.googleClientId && !/^YOUR_/.test(CFG.googleClientId);

const TOKEN_FILE = () => path.join(app.getPath("userData"), "uai-auth.bin");

let session = null; // { uid, idToken, refreshToken, email, name, photo, expiresAt }

// ---- small HTTPS JSON helper ----
function request(urlStr, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const data = body == null ? null : (typeof body === "string" ? body : JSON.stringify(body));
    const req = https.request(
      { method, hostname: u.hostname, path: u.pathname + u.search, headers },
      (res) => {
        let buf = "";
        res.on("data", (c) => (buf += c));
        res.on("end", () => {
          let json = null;
          try { json = buf ? JSON.parse(buf) : null; } catch (e) {}
          if (res.statusCode >= 200 && res.statusCode < 300) resolve({ status: res.statusCode, json, raw: buf });
          else {
            const err = new Error((json && json.error && (json.error.message || json.error)) || ("HTTP " + res.statusCode + ": " + buf));
            err.status = res.statusCode;
            reject(err);
          }
        });
      }
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}
function form(obj) { return new URLSearchParams(obj).toString(); }
const b64url = (b) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// ---- persistence of the Firebase refresh token ----
function saveRefresh(token) {
  try {
    const bytes = safeStorage.isEncryptionAvailable()
      ? safeStorage.encryptString(token)
      : Buffer.from("plain:" + token, "utf8");
    fs.writeFileSync(TOKEN_FILE(), bytes);
  } catch (e) {}
}
function loadRefresh() {
  try {
    const bytes = fs.readFileSync(TOKEN_FILE());
    if (bytes.slice(0, 6).toString() === "plain:") return bytes.slice(6).toString("utf8");
    return safeStorage.decryptString(bytes);
  } catch (e) { return null; }
}
function clearRefresh() { try { fs.unlinkSync(TOKEN_FILE()); } catch (e) {} }

// ---- Firebase token exchange / refresh ----
async function firebaseSignInWithGoogleIdToken(googleIdToken) {
  const r = await request(
    "https://identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=" + CFG.firebaseApiKey,
    { method: "POST", headers: { "Content-Type": "application/json" },
      body: { postBody: "id_token=" + googleIdToken + "&providerId=google.com", requestUri: "http://localhost", returnSecureToken: true } }
  );
  const j = r.json;
  session = {
    uid: j.localId, idToken: j.idToken, refreshToken: j.refreshToken,
    email: j.email || "", name: j.displayName || "", photo: j.photoUrl || "",
    expiresAt: Date.now() + (parseInt(j.expiresIn || "3600", 10) - 60) * 1000,
  };
  saveRefresh(j.refreshToken);
  return publicSession();
}
async function refreshToken() {
  const rt = (session && session.refreshToken) || loadRefresh();
  if (!rt) return null;
  const r = await request(
    "https://securetoken.googleapis.com/v1/token?key=" + CFG.firebaseApiKey,
    { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form({ grant_type: "refresh_token", refresh_token: rt }) }
  );
  const j = r.json;
  session = Object.assign(session || {}, {
    uid: j.user_id, idToken: j.id_token, refreshToken: j.refresh_token,
    expiresAt: Date.now() + (parseInt(j.expires_in || "3600", 10) - 60) * 1000,
  });
  // A session restored from the refresh token carries no profile, so fill it
  // from the claims inside the ID token. Without this the email is empty after
  // every relaunch and the Messages directory entry is never written.
  try {
    const c = JSON.parse(Buffer.from(String(j.id_token).split(".")[1], "base64url").toString("utf8"));
    if (!session.email && c.email) session.email = c.email;
    if (!session.name && c.name) session.name = c.name;
    if (!session.photo && c.picture) session.photo = c.picture;
  } catch (e) {}
  saveRefresh(j.refresh_token);
  return session.idToken;
}
async function validToken() {
  if (session && session.idToken && Date.now() < session.expiresAt) return session.idToken;
  return refreshToken();
}
function publicSession() {
  return session ? { uid: session.uid, email: session.email, name: session.name, photo: session.photo } : null;
}

// ---- interactive Google sign-in via loopback ----
function signIn() {
  return new Promise((resolve, reject) => {
    if (!CONFIGURED) { reject(new Error("Sign-in isn't configured in this build. Please reinstall the latest UAI.")); return; }
    const verifier = b64url(crypto.randomBytes(32));
    const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
    const state = b64url(crypto.randomBytes(16));

    // Captured once the server is listening. Must be read BEFORE server.close(),
    // because server.address() returns null after the server is closed (Node 20),
    // which caused "Cannot read properties of null (reading 'port')".
    let boundPort = null;

    const server = http.createServer(async (req, res) => {
      try {
        const u = new URL(req.url, "http://127.0.0.1");
        if (!u.searchParams.get("code") && !u.searchParams.get("error")) { res.end(); return; }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<!doctype html><meta charset=utf-8><title>UAI</title><body style='font:16px system-ui;background:#0b0b14;color:#e7e9ee;display:flex;height:100vh;align-items:center;justify-content:center'><div style='text-align:center'><h2>You're signed in to UAI</h2><p>You can close this tab and return to the app.</p></div>");
        server.close();
        if (u.searchParams.get("error")) return reject(new Error(u.searchParams.get("error")));
        if (u.searchParams.get("state") !== state) return reject(new Error("State mismatch"));
        const code = u.searchParams.get("code");
        const port = boundPort;
        const tok = await request("https://oauth2.googleapis.com/token", {
          method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: form({
            code, client_id: CFG.googleClientId, client_secret: CFG.googleClientSecret,
            redirect_uri: "http://127.0.0.1:" + port, grant_type: "authorization_code", code_verifier: verifier,
          }),
        });
        if (!tok.json || !tok.json.id_token) return reject(new Error("No Google ID token"));
        resolve(await firebaseSignInWithGoogleIdToken(tok.json.id_token));
      } catch (e) { reject(e); }
    });

    server.listen(0, "127.0.0.1", () => {
      boundPort = server.address().port;
      const port = boundPort;
      const authUrl = "https://accounts.google.com/o/oauth2/v2/auth?" + form({
        client_id: CFG.googleClientId, redirect_uri: "http://127.0.0.1:" + port,
        response_type: "code", scope: "openid email profile",
        code_challenge: challenge, code_challenge_method: "S256", state, prompt: "select_account",
      });
      shell.openExternal(authUrl);
    });
    server.on("error", reject);
    setTimeout(() => { try { server.close(); } catch (e) {} reject(new Error("Sign-in timed out")); }, 300000);
  });
}

async function restore() {
  if (!loadRefresh()) return null;
  try { await refreshToken(); return publicSession(); } catch (e) { return null; }
}
function signOut() { session = null; clearRefresh(); }

// ---- Firestore REST (single JSON blob in users/{uid}.data) ----
function docUrl(uid) {
  return "https://firestore.googleapis.com/v1/projects/" + CFG.projectId + "/databases/(default)/documents/users/" + uid;
}
async function pull() {
  const token = await validToken();
  if (!token || !session) return {};
  try {
    const r = await request(docUrl(session.uid), { headers: { Authorization: "Bearer " + token } });
    const s = r.json && r.json.fields && r.json.fields.data && r.json.fields.data.stringValue;
    return s ? (JSON.parse(s) || {}) : {};
  } catch (e) { return {}; }   // 404 = no doc yet
}
async function push(blob) {
  const token = await validToken();
  if (!token || !session) return false;
  const url = docUrl(session.uid) + "?updateMask.fieldPaths=data&updateMask.fieldPaths=updatedAt";
  const body = { fields: { data: { stringValue: JSON.stringify(blob || {}) }, updatedAt: { timestampValue: new Date().toISOString() } } };
  try {
    await request(url, { method: "PATCH", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body });
    return true;
  } catch (e) { return false; }
}

// Recents live in their own `recents` field (falling back to the old in-blob
// location) so data-blob writes never clobber them.
async function pullRecents() {
  const token = await validToken();
  if (!token || !session) return [];
  try {
    const r = await request(docUrl(session.uid), { headers: { Authorization: "Bearer " + token } });
    const f = (r.json && r.json.fields) || {};
    // Union the new `recents` field AND the old in-blob location (migration-safe).
    let out = [];
    try { if (f.recents && f.recents.stringValue) { const a = JSON.parse(f.recents.stringValue); if (Array.isArray(a)) out = out.concat(a); } } catch (e) {}
    try { if (f.data && f.data.stringValue) { const b = JSON.parse(f.data.stringValue); if (Array.isArray(b.recents)) out = out.concat(b.recents); } } catch (e) {}
    return out;
  } catch (e) { return []; }
}
async function pushRecents(arr) {
  const token = await validToken();
  if (!token || !session) return false;
  const url = docUrl(session.uid) + "?updateMask.fieldPaths=recents&updateMask.fieldPaths=updatedAt";
  const body = { fields: { recents: { stringValue: JSON.stringify(Array.isArray(arr) ? arr : []) }, updatedAt: { timestampValue: new Date().toISOString() } } };
  try {
    await request(url, { method: "PATCH", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body });
    return true;
  } catch (e) { return false; }
}

// ---- Messages (iMessage-style chat between UAI users) ----
// Same Firestore model as the web/Mac apps: directory/{email} maps a Gmail
// address to a uid; conversations/{convId}/messages holds the thread; convId is
// the two uids sorted and joined with "__". Real-time is approximated by the
// renderer polling msgConversations()/msgThread().
const fsBase = () => "https://firestore.googleapis.com/v1/projects/" + CFG.projectId + "/databases/(default)/documents";
const tsMs = (iso) => { if (!iso) return 0; const t = Date.parse(iso); return isNaN(t) ? 0 : t; };
const convIdOf = (a, b) => [a, b].sort().join("__");

async function msgPublishSelf() {
  const token = await validToken();
  if (!token || !session || !session.email) return false;
  const url = fsBase() + "/directory/" + encodeURIComponent(session.email.toLowerCase());
  const body = { fields: {
    uid: { stringValue: session.uid }, email: { stringValue: session.email },
    name: { stringValue: session.name || "" }, photo: { stringValue: session.photo || "" },
    at: { timestampValue: new Date().toISOString() } } };
  try { await request(url, { method: "PATCH", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body }); return true; } catch (e) { return false; }
}

async function msgLookup(email) {
  const token = await validToken(); if (!token) return null;
  const url = fsBase() + "/directory/" + encodeURIComponent(String(email || "").trim().toLowerCase());
  try {
    const r = await request(url, { headers: { Authorization: "Bearer " + token } });
    const f = (r.json && r.json.fields) || {};
    if (!f.uid) return null;
    return { uid: f.uid.stringValue, email: (f.email || {}).stringValue || "", name: (f.name || {}).stringValue || "", photo: (f.photo || {}).stringValue || "" };
  } catch (e) { return null; } // 404 = not a UAI user yet
}

// The free Firestore plan refuses everything (HTTP 429) once the day's quota is
// spent. Callers pass that on so the panel can say so instead of going blank.
const isQuota = (e) => !!e && (e.status === 429 || /quota|resource.?exhausted/i.test(String(e.message || "")));

async function msgConversations() {
  const token = await validToken(); if (!token || !session) return null;
  const body = { structuredQuery: { from: [{ collectionId: "conversations" }],
    where: { fieldFilter: { field: { fieldPath: "participants" }, op: "ARRAY_CONTAINS", value: { stringValue: session.uid } } } } };
  try {
    const r = await request(fsBase() + ":runQuery", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body });
    const rows = Array.isArray(r.json) ? r.json : [];
    const out = [];
    for (const row of rows) {
      const doc = row.document; if (!doc || !doc.fields) continue;
      const f = doc.fields;
      const parts = (((f.participants || {}).arrayValue || {}).values || []).map((v) => v.stringValue);
      const members = ((f.members || {}).mapValue || {}).fields || {};
      const otherUid = parts.find((u) => u !== session.uid) || "";
      const om = ((members[otherUid] || {}).mapValue || {}).fields || {};
      const last = ((f.last || {}).mapValue || {}).fields || {};
      out.push({ id: doc.name.split("/").pop(), participants: parts,
        other: { uid: otherUid, email: (om.email || {}).stringValue || "", name: (om.name || {}).stringValue || "", photo: (om.photo || {}).stringValue || "" },
        lastText: (last.text || {}).stringValue || "", lastFrom: (last.from || {}).stringValue || "", lastAt: tsMs((last.at || {}).timestampValue),
        otherRead: Number((f["read_" + otherUid] || {}).integerValue || (f["read_" + otherUid] || {}).doubleValue || 0) });
    }
    return out;
  } catch (e) { return isQuota(e) ? { error: "quota" } : null; }
}

async function msgEnsure(other) {
  const token = await validToken(); if (!token || !session) return;
  const cid = convIdOf(session.uid, other.uid);
  const url = fsBase() + "/conversations/" + cid + "?updateMask.fieldPaths=participants&updateMask.fieldPaths=members&updateMask.fieldPaths=at";
  const mf = {};
  mf[session.uid] = { mapValue: { fields: { email: { stringValue: session.email || "" }, name: { stringValue: session.name || "" }, photo: { stringValue: session.photo || "" } } } };
  mf[other.uid] = { mapValue: { fields: { email: { stringValue: other.email || "" }, name: { stringValue: other.name || "" }, photo: { stringValue: other.photo || "" } } } };
  const body = { fields: {
    participants: { arrayValue: { values: [session.uid, other.uid].sort().map((u) => ({ stringValue: u })) } },
    members: { mapValue: { fields: mf } }, at: { timestampValue: new Date().toISOString() } } };
  try { await request(url, { method: "PATCH", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body }); } catch (e) {}
}

// Every document a read returns counts against the daily quota, so the thread
// is never re-read wholesale: the newest THREAD_FULL messages load once, and
// after that only the newest THREAD_TAIL are fetched (when the conversation
// says something changed) and merged into the cached copy. Attachment bytes are
// fetched once per message and cached too.
const THREAD_FULL = 80, THREAD_TAIL = 12;
const attCache = new Map();
const threadCache = new Map(); // convId -> Map(messageId -> message)
async function fetchMessages(convId, limit, token) {
  const mask = ["from", "text", "at", "att.name", "att.type"].map((m) => "&mask.fieldPaths=" + m).join("");
  const url = fsBase() + "/conversations/" + convId + "/messages?orderBy=" + encodeURIComponent("at desc") + "&pageSize=" + limit + mask;
  const r = await request(url, { headers: { Authorization: "Bearer " + token } });
  const docs = (r.json && r.json.documents) || [];
  const out = [];
  for (const d of docs) {
    const f = d.fields || {};
    const a = ((f.att || {}).mapValue || {}).fields;
    let att = null;
    if (a) {
      if (!attCache.has(d.name)) {
        try {
          const one = await request("https://firestore.googleapis.com/v1/" + d.name + "?mask.fieldPaths=att.data", { headers: { Authorization: "Bearer " + token } });
          const data = ((((one.json || {}).fields || {}).att || {}).mapValue || {}).fields;
          attCache.set(d.name, (data && data.data && data.data.stringValue) || "");
        } catch (e) { /* retried on the next fetch that includes it */ }
      }
      att = { name: (a.name || {}).stringValue || "file", type: (a.type || {}).stringValue || "", data: attCache.get(d.name) || "" };
    }
    out.push({ id: d.name.split("/").pop(), from: (f.from || {}).stringValue || "", text: (f.text || {}).stringValue || "", at: tsMs((f.at || {}).timestampValue), att });
  }
  return out;
}
// Returns the thread oldest-first, { error: "quota" }, or null when the read
// failed (the caller keeps showing what it already has).
async function msgThread(convId) {
  const token = await validToken(); if (!token) return null;
  try {
    let known = threadCache.get(convId);
    let full = !known || known.size === 0;
    let got = await fetchMessages(convId, full ? THREAD_FULL : THREAD_TAIL, token);
    if (!full && got.length >= THREAD_TAIL && !got.some((m) => known.has(m.id))) {
      // Everything fetched is new: more arrived than one tail holds. Start over.
      full = true; got = await fetchMessages(convId, THREAD_FULL, token);
    }
    if (full) known = new Map();
    for (const m of got) known.set(m.id, m);
    threadCache.set(convId, known);
    return Array.from(known.values()).sort((x, y) => (x.at - y.at) || (x.id < y.id ? -1 : 1));
  } catch (e) { return isQuota(e) ? { error: "quota" } : null; }
}

async function msgMarkRead(convId, at) {
  const token = await validToken(); if (!token || !session) return false;
  const field = "read_" + session.uid;
  const body = { fields: {} }; body.fields[field] = { integerValue: String(Math.round(Number(at) || 0)) };
  try { await request(fsBase() + "/conversations/" + convId + "?updateMask.fieldPaths=" + encodeURIComponent(field),
    { method: "PATCH", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body }); return true; } catch (e) { return false; }
}

async function msgSend(convId, text, att) {
  const token = await validToken(); if (!token || !session) return false;
  const now = new Date().toISOString();
  try {
    await request(fsBase() + "/conversations/" + convId + "/messages", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: { fields: Object.assign({ from: { stringValue: session.uid }, text: { stringValue: String(text || "") }, at: { timestampValue: now } },
        att && att.data ? { att: { mapValue: { fields: { name: { stringValue: String(att.name || "file") }, type: { stringValue: String(att.type || "") }, data: { stringValue: String(att.data) } } } } } : {}) } });
    const url = fsBase() + "/conversations/" + convId + "?updateMask.fieldPaths=last&updateMask.fieldPaths=at";
    await request(url, { method: "PATCH", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: { fields: { last: { mapValue: { fields: { text: { stringValue: String(text || "📎 Attachment") }, from: { stringValue: session.uid }, at: { timestampValue: now } } } }, at: { timestampValue: now } } } });
    return true;
  } catch (e) { return isQuota(e) ? "quota" : false; }
}

module.exports = { signIn, signOut, restore, current: publicSession, pull, push, pullRecents, pushRecents,
  msgPublishSelf, msgLookup, msgConversations, msgEnsure, msgThread, msgSend, msgMarkRead };
