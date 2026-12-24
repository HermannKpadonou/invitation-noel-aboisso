/* =========================================================
   Serveur du site + API — Éclairer le Monde · Noël à Aboisso
   Stockage : PostgreSQL (Neon) si DATABASE_URL est défini,
   sinon fichiers JSON locaux (data/). Zéro autre dépendance.
   Démarrage local :  node server.js  →  http://localhost:3000
   Déploiement Render : commande "node server.js" (PORT auto)
   ========================================================= */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");

/* ---------- CONFIGURATION ---------- */
const CONFIG = {
  port: process.env.PORT || 3000,
  // ⚠️ Mot de passe du back office : variable d'environnement ADMIN_PASSWORD sur Render
  adminPassword: process.env.ADMIN_PASSWORD || "noel2026",
  isDefaultAdminPassword: !process.env.ADMIN_PASSWORD,
  // 🎟️ Code d'accès réservé au comité d'accueil (validation des billets uniquement)
  comitePassword: (process.env.COMITE_PASSWORD || "accueil2026").trim(),
  isDefaultComitePassword: !process.env.COMITE_PASSWORD,
  dataDir: path.join(__dirname, "data"),
  rsvpGoal: parseInt(process.env.RSVP_GOAL || "520", 10) || 520,
  rsvpMaxCapacity: parseInt(process.env.RSVP_MAX_CAPACITY || "650", 10) || 650,
  googleWebhookUrl: process.env.GOOGLE_SHEETS_WEBHOOK_URL || "",
  vapidPublicKey: (process.env.VAPID_PUBLIC_KEY || "").trim(),
  vapidPrivateKey: (process.env.VAPID_PRIVATE_KEY || "").trim(),
  vapidSubject: (process.env.VAPID_SUBJECT || "mailto:district.aboisso@example.org").trim(),
  cronSecret: (process.env.CRON_SECRET || "").trim(),
  // 🔑 Identifiant client OAuth Google PUBLIC (jamais de client_secret dans le code)
  googleClientId: (process.env.GOOGLE_CLIENT_ID || "1090724891137-d4a0ialqvo24fibge6n8kal3g53eq8gu.apps.googleusercontent.com").trim(),
};

let webpush = null;
try {
  webpush = require("web-push");
  if (CONFIG.vapidPublicKey && CONFIG.vapidPrivateKey) {
    webpush.setVapidDetails(CONFIG.vapidSubject, CONFIG.vapidPublicKey, CONFIG.vapidPrivateKey);
  }
} catch {
  webpush = null;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".ics": "text/calendar; charset=utf-8",
  ".woff2": "font/woff2",
};

const COMPRESSIBLE = new Set([".html", ".css", ".js", ".json", ".webmanifest", ".svg", ".ics"]);

/* =========================================================
   STOCKAGE — PostgreSQL (Neon) ou fichiers JSON
   ========================================================= */
let db = null; // Pool Postgres si disponible
if (process.env.DATABASE_URL) {
  try {
    const { Pool } = require("pg");
    db = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false }, // exigé par Neon
      max: 5,
    });
  } catch {
    console.warn("⚠️  Package pg absent (npm install) — stockage local utilisé");
    db = null;
  }
}

/* Fichiers JSON (mode local / repli) */
function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(CONFIG.dataDir, file), "utf8")); }
  catch { return fallback; }
}
function writeJSON(file, data) {
  fs.mkdirSync(CONFIG.dataDir, { recursive: true });
  fs.writeFileSync(path.join(CONFIG.dataDir, file), JSON.stringify(data, null, 2));
}

/* Création des tables (STRICTEMENT ADDITIF — ne supprime JAMAIS aucune donnée existante) */
async function initDB() {
  if (!db) return;
  await db.query(`
    CREATE TABLE IF NOT EXISTS rsvps (
      id SERIAL PRIMARY KEY,
      num TEXT NOT NULL,
      nom TEXT NOT NULL,
      presence TEXT NOT NULL DEFAULT 'present',
      tel TEXT DEFAULT '',
      people INT NOT NULL DEFAULT 1,
      note TEXT DEFAULT '',
      at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS guestbook (
      id SERIAL PRIMARY KEY,
      nom TEXT NOT NULL,
      msg TEXT NOT NULL,
      at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS photo_wall (
      id SERIAL PRIMARY KEY,
      nom TEXT NOT NULL,
      msg TEXT DEFAULT '',
      photo TEXT NOT NULL,
      at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS invites (
      id SERIAL PRIMARY KEY,
      rsvp_id INT,
      type TEXT NOT NULL DEFAULT 'ami',
      nom TEXT NOT NULL,
      tel TEXT DEFAULT '',
      at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      val TEXT DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS site_visits (
      day TEXT PRIMARY KEY,
      hits INT NOT NULL DEFAULT 0,
      unique_visitors INT NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS site_visit_days (
      day TEXT NOT NULL,
      visitor_hash TEXT NOT NULL,
      PRIMARY KEY (day, visitor_hash)
    );
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id SERIAL PRIMARY KEY,
      endpoint TEXT UNIQUE NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      nom TEXT DEFAULT '',
      rsvp_num TEXT DEFAULT '',
      is_registered BOOLEAN DEFAULT FALSE,
      ua TEXT DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_sent_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS push_logs (
      id SERIAL PRIMARY KEY,
      day TEXT DEFAULT '',
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      sent_count INT NOT NULL DEFAULT 0,
      failed_count INT NOT NULL DEFAULT 0,
      trigger_type TEXT NOT NULL DEFAULT 'manual',
      at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS comite_users (
      id SERIAL PRIMARY KEY,
      google_sub TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE NOT NULL,
      nom TEXT NOT NULL,
      picture TEXT DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_login_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );`);

  /* Migration sécurisée de la colonne num (INT -> TEXT) pour le format PRENOM-4CHIFFRES-001 */
  await db.query(`ALTER TABLE rsvps ALTER COLUMN num TYPE TEXT USING num::text`);

  /* Colonnes RSVP ajoutées avec le formulaire enrichi (statut, branche,
     localite, invités, enfants, transport, découverte, code billet + pointage Jour J + traçabilité comité) */
  for (const col of ["statut", "branche", "localite", "ami_nom", "ami_tel", "inactif_nom", "inactif_tel", "ticket_code", "invited_by", "checked_in_by", "registered_by"]) {
    await db.query(`ALTER TABLE rsvps ADD COLUMN IF NOT EXISTS ${col} TEXT DEFAULT ''`);
  }
  await db.query(`ALTER TABLE rsvps ADD COLUMN IF NOT EXISTS children INT DEFAULT 0`);
  await db.query(`ALTER TABLE rsvps ADD COLUMN IF NOT EXISTS need_transport BOOLEAN DEFAULT FALSE`);
  await db.query(`ALTER TABLE rsvps ADD COLUMN IF NOT EXISTS want_more BOOLEAN DEFAULT FALSE`);
  await db.query(`ALTER TABLE rsvps ADD COLUMN IF NOT EXISTS checked_in BOOLEAN DEFAULT FALSE`);
  await db.query(`ALTER TABLE rsvps ADD COLUMN IF NOT EXISTS checked_in_at TIMESTAMPTZ`);
  await db.query(`ALTER TABLE guestbook ADD COLUMN IF NOT EXISTS approved BOOLEAN DEFAULT TRUE`);
  await db.query(`ALTER TABLE guestbook ADD COLUMN IF NOT EXISTS reported BOOLEAN DEFAULT FALSE`);
  await db.query(`ALTER TABLE photo_wall ADD COLUMN IF NOT EXISTS approved BOOLEAN DEFAULT TRUE`);
  await db.query(`ALTER TABLE photo_wall ADD COLUMN IF NOT EXISTS reported BOOLEAN DEFAULT FALSE`);
}

/* ---------- SESSIONS ADMIN (TOKENS HMAC SANS ÉTAT — SURVIT AUX REDÉMARRAGES RENDER) ---------- */
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 jours
function getTokenSecret() {
  return crypto.createHash("sha256").update(`elw-aboisso-2026:${CONFIG.adminPassword}`).digest();
}

function createAdminToken() {
  const exp = String(Date.now() + TOKEN_TTL_MS);
  const nonce = crypto.randomBytes(12).toString("hex");
  const payload = `${exp}.${nonce}`;
  const sig = crypto.createHmac("sha256", getTokenSecret()).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

function isAuth(req) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [expStr, nonce, sig] = parts;
  const exp = parseInt(expStr, 10);
  if (!exp || Date.now() > exp || !nonce || !sig) return false;
  const expectedSig = crypto.createHmac("sha256", getTokenSecret()).update(`${expStr}.${nonce}`).digest("hex");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/* Sessions dédiées Comité d'accueil (accès limité au pointage et inscriptions sur place, sans droits admin) */
function getComiteTokenSecret() {
  return crypto.createHash("sha256").update(`elw-aboisso-2026-comite:${CONFIG.comitePassword}:${CONFIG.adminPassword}`).digest();
}

function createComiteToken(user = null) {
  const exp = String(Date.now() + TOKEN_TTL_MS);
  const nonce = crypto.randomBytes(12).toString("hex");
  let payload = `comite.${exp}.${nonce}`;
  if (user && (user.email || user.nom)) {
    const profileB64 = Buffer.from(JSON.stringify({
      sub: String(user.sub || "").slice(0, 80),
      email: String(user.email || "").slice(0, 120),
      nom: String(user.nom || "").slice(0, 80),
      picture: String(user.picture || "").slice(0, 300),
    }), "utf8").toString("base64url");
    payload = `comite.${exp}.${nonce}.${profileB64}`;
  }
  const sig = crypto.createHmac("sha256", getComiteTokenSecret()).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

function getComiteSession(req) {
  if (isAuth(req)) {
    return { mode: "admin", nom: "Administrateur", email: "", picture: "" };
  }
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  if (!token) return null;
  const parts = token.split(".");
  if ((parts.length !== 4 && parts.length !== 5) || parts[0] !== "comite") return null;

  const expStr = parts[1];
  const nonce = parts[2];
  const profileB64 = parts.length === 5 ? parts[3] : "";
  const sig = parts[parts.length - 1];
  const exp = parseInt(expStr, 10);
  if (!exp || Date.now() > exp || !nonce || !sig) return null;

  const signedPayload = parts.slice(0, -1).join(".");
  const expectedSig = crypto.createHmac("sha256", getComiteTokenSecret()).update(signedPayload).digest("hex");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  if (profileB64) {
    try {
      const p = JSON.parse(Buffer.from(profileB64, "base64url").toString("utf8"));
      return {
        mode: "google",
        sub: String(p.sub || ""),
        email: String(p.email || ""),
        nom: String(p.nom || p.email || "Agent accueil"),
        picture: String(p.picture || ""),
      };
    } catch {
      return null;
    }
  }
  return { mode: "code", nom: "Comité d'accueil", email: "", picture: "" };
}

function isComiteAuth(req) {
  return !!getComiteSession(req);
}

/* Vérification officielle d'un jeton d'identité Google (Google Identity Services ID Token) */
async function verifyGoogleIdToken(idToken) {
  const token = String(idToken || "").trim();
  if (!token || !CONFIG.googleClientId || typeof fetch !== "function") return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(token)}`,
      { method: "GET", signal: ctrl.signal }
    );
    if (!res.ok) return null;
    const info = await res.json().catch(() => null);
    if (!info || typeof info !== "object") return null;
    if (info.aud !== CONFIG.googleClientId) return null;
    if (info.iss !== "https://accounts.google.com" && info.iss !== "accounts.google.com") return null;
    if (info.email_verified !== true && info.email_verified !== "true") return null;
    if (!info.sub || !info.email) return null;
    if (info.exp && Number(info.exp) * 1000 < Date.now()) return null;
    return {
      sub: clean(info.sub, 80),
      email: clean(info.email, 120).toLowerCase(),
      nom: clean(info.name || info.given_name || info.email.split("@")[0], 80),
      picture: clean(info.picture || "", 300),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function findComiteUser({ sub, email }) {
  const cleanSub = clean(sub, 80);
  const cleanEmail = clean(email, 120).toLowerCase();
  if (db) {
    const r = await db.query(
      `SELECT id, google_sub AS sub, email, nom, picture, created_at, last_login_at
       FROM comite_users WHERE google_sub = $1 OR LOWER(email) = $2 LIMIT 1`,
      [cleanSub, cleanEmail]
    );
    return r.rows[0] || null;
  }
  const all = readJSON("comite_users.json", []);
  return all.find((u) => u.sub === cleanSub || (u.email || "").toLowerCase() === cleanEmail) || null;
}

async function upsertComiteUser({ sub, email, nom, picture }) {
  const cleanSub = clean(sub, 80);
  const cleanEmail = clean(email, 120).toLowerCase();
  const cleanNom = clean(nom || cleanEmail.split("@")[0], 80);
  const cleanPic = clean(picture || "", 300);
  const now = new Date().toISOString();
  if (db) {
    const r = await db.query(
      `INSERT INTO comite_users (google_sub, email, nom, picture, last_login_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (google_sub) DO UPDATE
         SET email = EXCLUDED.email, nom = EXCLUDED.nom, picture = EXCLUDED.picture, last_login_at = NOW()
       RETURNING id, google_sub AS sub, email, nom, picture, created_at, last_login_at`,
      [cleanSub, cleanEmail, cleanNom, cleanPic]
    );
    return r.rows[0];
  }
  const all = readJSON("comite_users.json", []);
  let found = all.find((u) => u.sub === cleanSub || (u.email || "").toLowerCase() === cleanEmail);
  if (found) {
    found.sub = cleanSub;
    found.email = cleanEmail;
    found.nom = cleanNom;
    found.picture = cleanPic;
    found.last_login_at = now;
  } else {
    found = {
      id: (all.reduce((m, u) => Math.max(m, u.id || 0), 0) || 0) + 1,
      sub: cleanSub,
      email: cleanEmail,
      nom: cleanNom,
      picture: cleanPic,
      created_at: now,
      last_login_at: now,
    };
    all.push(found);
  }
  writeJSON("comite_users.json", all);
  return found;
}

async function listComiteUsers() {
  if (db) {
    const r = await db.query(
      `SELECT id, email, nom, picture, created_at, last_login_at FROM comite_users ORDER BY last_login_at DESC`
    );
    return r.rows;
  }
  return readJSON("comite_users.json", []);
}

/* Comparaison à temps constant pour éviter les attaques temporelles */
function verifyPassword(input, expected) {
  const a = Buffer.from(String(input || ""), "utf8");
  const b = Buffer.from(String(expected || ""), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/* Limitation de débit (Rate-Limiting) en mémoire par IP et par route */
const rateMap = new Map();
function checkRateLimit(req, keySuffix, maxReq = 15, windowMs = 60_000) {
  const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "local").split(",")[0].trim();
  const key = `${ip}:${keySuffix}`;
  const now = Date.now();
  const entry = rateMap.get(key) || { count: 0, resetAt: now + windowMs };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + windowMs;
  }
  entry.count += 1;
  rateMap.set(key, entry);
  return entry.count <= maxReq;
}

/* Nettoyage périodique de la table de rate-limiting */
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateMap.entries()) {
    if (now > v.resetAt) rateMap.delete(k);
  }
}, 120_000).unref();

/* ---------- HELPERS HTTP ---------- */
function send(req, res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const isObj = typeof body === "object" && body !== null && !isBuf;
  const raw = isObj ? Buffer.from(JSON.stringify(body), "utf8") : isBuf ? body : Buffer.from(String(body ?? ""), "utf8");
  const contentType = isObj
    ? "application/json; charset=utf-8"
    : headers["Content-Type"] || "text/plain; charset=utf-8";

  const baseHeaders = {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  };

  /* Compression Gzip automatique pour les réponses JSON/texte > 1 Ko */
  const acceptGzip = (req.headers["accept-encoding"] || "").includes("gzip");
  if (acceptGzip && raw.length > 1024 && !baseHeaders["Content-Encoding"] && /^(application\/json|text\/)/.test(contentType)) {
    zlib.gzip(raw, (err, compressed) => {
      if (err) {
        res.writeHead(status, { ...baseHeaders, "Content-Length": raw.length });
        return res.end(raw);
      }
      res.writeHead(status, { ...baseHeaders, "Content-Encoding": "gzip", "Content-Length": compressed.length });
      res.end(compressed);
    });
    return;
  }

  res.writeHead(status, { ...baseHeaders, "Content-Length": raw.length });
  res.end(raw);
}

function readBody(req, max = 1e6) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => { raw += c; if (raw.length > max) req.destroy(); });
    req.on("end", () => {
      try { resolve(JSON.parse(raw || "{}")); } catch { resolve({}); }
    });
  });
}
function clean(s, max = 200) { return String(s ?? "").trim().slice(0, max); }

/* ---------- FICHIERS STATIQUES (avec garde-fous, Gzip & HTTP 206 Range) ---------- */
const BLOCKED = ["server.js", "data", "package.json", "package-lock.json", "node_modules", ".git", "rename.ps1"];
function serveStatic(req, res, urlPath) {
  const cleanUrlPath = urlPath === "/accueil" || urlPath === "/accueil/" || urlPath === "/comite" || urlPath === "/comite/"
    ? "/accueil.html"
    : urlPath;
  const safe = path.normalize(decodeURIComponent(cleanUrlPath)).replace(/^(\.\.[\/\\])+/, "");
  if (BLOCKED.some((b) => safe.toLowerCase().startsWith(b) || ("/" + safe).toLowerCase().includes("/" + b))) {
    return send(req, res, 404, "Not found");
  }
  let filePath = path.join(__dirname, safe === "/" ? "index.html" : safe);
  if (!filePath.startsWith(__dirname)) return send(req, res, 403, "Forbidden");
  fs.stat(filePath, (err, st) => {
    if (err) return send(req, res, 404, "Not found");
    if (st.isDirectory()) {
      filePath = path.join(filePath, "index.html");
      return fs.stat(filePath, (err2, st2) => {
        if (err2) return send(req, res, 404, "Not found");
        streamStaticFile(req, res, filePath, st2);
      });
    }
    streamStaticFile(req, res, filePath, st);
  });
}

function streamStaticFile(req, res, filePath, st) {
  const ext = path.extname(filePath).toLowerCase();
  const baseName = path.basename(filePath).toLowerCase();
  const contentType = MIME[ext] || "application/octet-stream";
  const cacheControl = (ext === ".html" || baseName === "sw.js") ? "no-store, must-revalidate" : "public, max-age=86400";

  /* Support HTTP 206 Partial Content (streaming fluide des MP3 et vidéos MP4 sur mobile/Safari) */
  const isMedia = ext === ".mp3" || ext === ".mp4";
  if (isMedia && req.headers.range) {
    const [startStr, endStr] = req.headers.range.replace(/bytes=/, "").split("-");
    const start = Math.max(0, parseInt(startStr, 10) || 0);
    const end = endStr ? Math.min(st.size - 1, parseInt(endStr, 10)) : st.size - 1;
    if (start >= st.size || start > end) {
      res.writeHead(416, { "Content-Range": `bytes */${st.size}` });
      return res.end();
    }
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${st.size}`,
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1,
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
    });
    return fs.createReadStream(filePath, { start, end }).pipe(res);
  }

  const extraHeaders = baseName === "accueil.html"
    ? { "Cross-Origin-Opener-Policy": "same-origin-allow-popups" }
    : {};

  /* Compression Gzip à la volée pour les ressources textuelles */
  const acceptGzip = (req.headers["accept-encoding"] || "").includes("gzip");
  if (acceptGzip && COMPRESSIBLE.has(ext) && st.size > 512) {
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Encoding": "gzip",
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    });
    return fs.createReadStream(filePath).pipe(zlib.createGzip()).pipe(res);
  }

  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": st.size,
    "Accept-Ranges": isMedia ? "bytes" : "none",
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  fs.createReadStream(filePath).pipe(res);
}

/* ---------- API : couche données ---------- */
const HONORIFIC_PREFIXES = new Set([
  "frere", "soeur", "sr", "fr", "mr", "m", "mme", "mlle", "madame", "monsieur",
  "president", "presidente", "eveque", "branche", "famille", "les", "la", "le", "dr",
]);

function extractFirstNameCode(nom) {
  const words = String(nom || "")
    .replace(/[œŒ]/g, "oe")
    .replace(/[æÆ]/g, "ae")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z\s'-]/g, " ")
    .trim()
    .split(/[\s']+/)
    .filter(Boolean);
  if (!words.length) return "INVITE";
  let chosen = words[0];
  if (words.length > 1 && HONORIFIC_PREFIXES.has(chosen.toLowerCase())) {
    chosen = words[1];
  }
  const cleanFirst = chosen.replace(/[^a-zA-Z]/g, "").toUpperCase().slice(0, 12);
  return cleanFirst || "INVITE";
}

function extractLast4Phone(tel) {
  const digits = String(tel || "").replace(/\D/g, "");
  if (!digits) return "0000";
  return digits.length >= 4 ? digits.slice(-4) : digits.padStart(4, "0");
}

function extractTrailingSeq(numVal) {
  const s = String(numVal || "").trim();
  const m = s.match(/-(\d+)$/);
  if (m) return parseInt(m[1], 10) || 0;
  if (/^\d+$/.test(s)) return parseInt(s, 10) || 0;
  return 0;
}

/* Numérotation officielle : PRENOM + 4 derniers chiffres du téléphone + comptage normal (001, 002, …) */
async function generateUniqueTicketNum(nom, tel) {
  const existing = new Set();
  let maxSeq = 0;
  let totalCount = 0;
  if (db) {
    const r = await db.query(`SELECT num FROM rsvps`);
    totalCount = r.rows.length;
    r.rows.forEach((row) => {
      const key = String(row.num || "").toUpperCase();
      existing.add(key);
      const seq = extractTrailingSeq(row.num);
      if (seq > maxSeq) maxSeq = seq;
    });
  } else {
    const rows = readJSON("rsvps.json", []);
    totalCount = rows.length;
    rows.forEach((row) => {
      const key = String(row.num || "").toUpperCase();
      existing.add(key);
      const seq = extractTrailingSeq(row.num);
      if (seq > maxSeq) maxSeq = seq;
    });
  }

  const prenom = extractFirstNameCode(nom);
  const last4 = extractLast4Phone(tel);
  let nextSeq = Math.max(maxSeq, totalCount) + 1;
  while (nextSeq < 100000) {
    const seqStr = String(nextSeq).padStart(3, "0");
    const candidate = `${prenom}-${last4}-${seqStr}`;
    if (!existing.has(candidate.toUpperCase())) return candidate;
    nextSeq += 1;
  }
  return `${prenom}-${last4}-${Date.now().toString().slice(-4)}`;
}

async function addRsvp(d) {
  const checkedIn = !!d.checked_in;
  const checkedInAt = checkedIn ? (d.checked_in_at || new Date().toISOString()) : null;
  const checkedInBy = checkedIn ? clean(d.checked_in_by || "", 80) : "";
  const registeredBy = clean(d.registered_by || "", 80);
  if (db) {
    const r = await db.query(
      `INSERT INTO rsvps (num, nom, presence, tel, people, children, need_transport, want_more, note, statut, branche, localite, ami_nom, ami_tel, inactif_nom, inactif_tel, ticket_code, invited_by, checked_in, checked_in_at, checked_in_by, registered_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
       RETURNING id, num, nom, presence, tel, people, children, need_transport, want_more, note, statut, branche, localite, ami_nom, ami_tel, inactif_nom, inactif_tel, ticket_code, invited_by, checked_in, checked_in_at, COALESCE(checked_in_by, '') AS checked_in_by, COALESCE(registered_by, '') AS registered_by, at`,
      [
        String(d.num), d.nom, d.presence, d.tel, d.people, d.children || 0, !!d.need_transport, !!d.want_more,
        d.note, d.statut || "membre", d.branche || "", d.localite || "",
        d.ami_nom || "", d.ami_tel || "", d.inactif_nom || "", d.inactif_tel || "", d.ticket_code || "",
        d.invited_by || "", checkedIn, checkedInAt, checkedInBy, registeredBy,
      ]
    );
    return r.rows[0];
  }
  const all = readJSON("rsvps.json", []);
  const entry = {
    id: (all.reduce((m, r) => Math.max(m, r.id || 0), 0) || 0) + 1,
    ...d,
    num: String(d.num),
    children: d.children || 0,
    need_transport: !!d.need_transport,
    want_more: !!d.want_more,
    ticket_code: d.ticket_code || "",
    invited_by: d.invited_by || "",
    checked_in: checkedIn,
    checked_in_at: checkedInAt,
    checked_in_by: checkedInBy,
    registered_by: registeredBy,
    at: new Date().toISOString(),
  };
  all.push(entry);
  writeJSON("rsvps.json", all);
  return entry;
}

async function listRsvps() {
  if (db) return (await db.query(
    `SELECT id, num, nom, presence, tel, people, COALESCE(children, 0) AS children, COALESCE(need_transport, FALSE) AS need_transport, COALESCE(want_more, FALSE) AS want_more, note, statut, branche, localite, ami_nom, ami_tel, inactif_nom, inactif_tel, ticket_code, COALESCE(invited_by, '') AS invited_by, checked_in, checked_in_at, COALESCE(checked_in_by, '') AS checked_in_by, COALESCE(registered_by, '') AS registered_by, at FROM rsvps ORDER BY id ASC`
  )).rows;
  return readJSON("rsvps.json", []);
}

async function findRsvpByIdOrNum({ id, num }) {
  const cleanNum = String(num || "").trim().toUpperCase();
  const digitsOnly = /^\d+$/.test(cleanNum) ? String(parseInt(cleanNum, 10)).padStart(3, "0") : "";
  if (db) {
    const cols = `id, num, nom, presence, tel, people, COALESCE(children, 0) AS children, note, statut, branche, localite, ami_nom, ami_tel, inactif_nom, inactif_tel, COALESCE(invited_by, '') AS invited_by, checked_in, checked_in_at, COALESCE(checked_in_by, '') AS checked_in_by, COALESCE(registered_by, '') AS registered_by, at`;
    if (id) {
      const r = await db.query(`SELECT ${cols} FROM rsvps WHERE id = $1 LIMIT 1`, [parseInt(id, 10)]);
      return r.rows[0] || null;
    }
    if (!cleanNum) return null;
    let r = await db.query(`SELECT ${cols} FROM rsvps WHERE UPPER(num) = $1 ORDER BY id DESC LIMIT 1`, [cleanNum]);
    if (r.rows[0]) return r.rows[0];
    if (digitsOnly) {
      r = await db.query(`SELECT ${cols} FROM rsvps WHERE UPPER(num) LIKE $1 ORDER BY id DESC LIMIT 1`, [`%-${digitsOnly}`]);
      return r.rows[0] || null;
    }
    return null;
  }
  const all = readJSON("rsvps.json", []);
  if (id) return all.find((r) => String(r.id) === String(id)) || null;
  if (!cleanNum) return null;
  return all.find((r) => String(r.num || "").toUpperCase() === cleanNum)
    || (digitsOnly ? all.find((r) => String(r.num || "").toUpperCase().endsWith(`-${digitsOnly}`)) : null)
    || null;
}

async function setRsvpCheckin({ id, num, checked_in = true, actor = "" }) {
  const flag = !!checked_in;
  const ts = flag ? new Date().toISOString() : null;
  const by = flag ? clean(actor || "", 80) : "";
  const cleanNum = String(num || "").trim().toUpperCase();
  const digitsOnly = /^\d+$/.test(cleanNum) ? String(parseInt(cleanNum, 10)).padStart(3, "0") : "";

  if (db) {
    const retCols = `id, num, nom, presence, tel, people, COALESCE(children, 0) AS children, note, statut, branche, localite, ami_nom, ami_tel, inactif_nom, inactif_tel, COALESCE(invited_by, '') AS invited_by, checked_in, checked_in_at, COALESCE(checked_in_by, '') AS checked_in_by, COALESCE(registered_by, '') AS registered_by, at`;
    if (id) {
      const r = await db.query(
        `UPDATE rsvps SET checked_in = $1, checked_in_at = $2, checked_in_by = $3 WHERE id = $4
         RETURNING ${retCols}`,
        [flag, ts, by, parseInt(id, 10)]
      );
      return r.rows[0] || null;
    }
    if (!cleanNum) return null;
    /* 1) Correspondance exacte sur le numéro complet (ex. HERMANN-2955-001) */
    let r = await db.query(
      `UPDATE rsvps SET checked_in = $1, checked_in_at = $2, checked_in_by = $3 WHERE UPPER(num) = $4
       RETURNING ${retCols}`,
      [flag, ts, by, cleanNum]
    );
    if (r.rows[0]) return r.rows[0];

    /* 2) Si saisie du seul compteur de fin (ex. 1 ou 001), recherche par suffixe -001 */
    if (digitsOnly) {
      const match = await db.query(
        `SELECT id FROM rsvps WHERE UPPER(num) LIKE $1 ORDER BY id DESC LIMIT 1`,
        [`%-${digitsOnly}`]
      );
      if (match.rows[0]) {
        r = await db.query(
          `UPDATE rsvps SET checked_in = $1, checked_in_at = $2, checked_in_by = $3 WHERE id = $4
           RETURNING ${retCols}`,
          [flag, ts, by, match.rows[0].id]
        );
        return r.rows[0] || null;
      }
    }
    return null;
  }

  const all = readJSON("rsvps.json", []);
  let target = null;
  if (id) {
    target = all.find((r) => String(r.id) === String(id));
  } else if (cleanNum) {
    target = all.find((r) => String(r.num || "").toUpperCase() === cleanNum)
      || (digitsOnly ? all.find((r) => String(r.num || "").toUpperCase().endsWith(`-${digitsOnly}`)) : null);
  }
  if (!target) return null;
  target.checked_in = flag;
  target.checked_in_at = ts;
  target.checked_in_by = by;
  writeJSON("rsvps.json", all);
  return target;
}

function maskPublicName(fullName) {
  const parts = String(fullName || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return parts[0] || "Participant";
  return `${parts[0]} ${parts[1][0].toUpperCase()}.`;
}

async function findTicketByNum(num, code = "") {
  const cleanNum = String(num || "").trim().toUpperCase();
  if (!cleanNum) return null;
  let found = null;
  if (db) {
    const r = await db.query(
      `SELECT num, nom, presence, people, COALESCE(children, 0) AS children, statut, branche, ticket_code, checked_in, at FROM rsvps WHERE UPPER(num) = $1 ORDER BY id DESC LIMIT 1`,
      [cleanNum]
    );
    found = r.rows[0] || null;
  } else {
    const all = readJSON("rsvps.json", []);
    found = all.filter((r) => String(r.num || "").toUpperCase() === cleanNum).pop() || null;
  }
  if (!found) return null;

  /* Protection anti-énumération : si la carte a un code de sécurité, il doit correspondre */
  const cleanCode = String(code || "").trim();
  const hasCode = Boolean(found.ticket_code);
  if (hasCode && cleanCode !== found.ticket_code) {
    return null;
  }

  return {
    num: found.num,
    nom: hasCode ? found.nom : maskPublicName(found.nom),
    presence: found.presence,
    people: found.people,
    children: found.children || 0,
    statut: found.statut || "membre",
    branche: found.branche || "",
    ticket_code: found.ticket_code || "",
    checked_in: !!found.checked_in,
    at: found.at,
  };
}

/* Filtre anti-mots interdits / spam sur les messages publics */
const BAD_WORDS_RE = /\b(con|connard|connasse|merde|putain|pute|salope|encul|fdp|ntm|bâtard|batard|arnaque|sexe|porn|casino|bitcoin|viagra)\b/i;
function hasBadWords(text) {
  return BAD_WORDS_RE.test(String(text || ""));
}

async function listGuestbook(includeUnapproved = false) {
  if (db) {
    const where = includeUnapproved ? "" : "WHERE COALESCE(approved, TRUE) = TRUE";
    const r = await db.query(
      `SELECT id, nom, msg, COALESCE(approved, TRUE) AS approved, COALESCE(reported, FALSE) AS reported, at FROM (SELECT id, nom, msg, approved, reported, at FROM guestbook ${where} ORDER BY id DESC LIMIT 80) t ORDER BY id ASC`
    );
    return r.rows;
  }
  const raw = readJSON("guestbook.json", []);
  const filtered = includeUnapproved ? raw : raw.filter((g) => g.approved !== false);
  return filtered.slice(-80);
}

async function addGuestbook(entry) {
  const approved = entry.approved !== undefined ? !!entry.approved : false;
  if (db) {
    const r = await db.query(
      `INSERT INTO guestbook (nom, msg, approved, reported) VALUES ($1,$2,$3,FALSE) RETURNING id, nom, msg, approved, reported, at`,
      [entry.nom, entry.msg, approved]
    );
    return r.rows[0];
  }
  const all = readJSON("guestbook.json", []);
  const item = { ...entry, approved, reported: false };
  all.push(item);
  writeJSON("guestbook.json", all);
  return item;
}

/* Liste légère des métadonnées du Mur des sourires (aucun exemple factice : 100 % vraies publications) */
async function listWallMeta(includeUnapproved = false) {
  if (db) {
    const where = includeUnapproved ? "" : "WHERE COALESCE(approved, TRUE) = TRUE";
    const r = await db.query(`SELECT id, nom, msg, COALESCE(approved, TRUE) AS approved, COALESCE(reported, FALSE) AS reported, at FROM photo_wall ${where} ORDER BY id ASC`);
    return r.rows.map((row) => ({
      id: row.id,
      nom: row.nom,
      msg: row.msg,
      approved: row.approved,
      reported: row.reported,
      photo: `/api/photo-wall/img?id=${encodeURIComponent(row.id)}`,
      at: row.at,
    }));
  }
  const all = readJSON("photo-wall.json", []);
  const filtered = includeUnapproved ? all : all.filter((row) => row.approved !== false);
  return filtered.map((row) => ({
    id: row.id,
    nom: row.nom,
    msg: row.msg,
    approved: row.approved !== false,
    reported: !!row.reported,
    photo: row.id ? `/api/photo-wall/img?id=${encodeURIComponent(row.id)}` : row.photo,
    at: row.at,
  }));
}

/* Remise à zéro complète (uniquement manuelle depuis l'onglet Outils, protégée par double confirmation) */
async function resetAllData() {
  if (db) {
    await db.query(`TRUNCATE TABLE invites, rsvps, guestbook, photo_wall RESTART IDENTITY CASCADE`);
    return;
  }
  for (const file of ["rsvps.json", "invites.json", "guestbook.json", "photo-wall.json"]) {
    writeJSON(file, []);
  }
}

/* ---------- COMPTEUR DE VISITES DU SITE (HEURE D'ABIDJAN / GMT) ---------- */
function getAbidjanDateStr(d = new Date()) {
  return d.toISOString().slice(0, 10); // Abidjan est en UTC+0 toute l'année
}

function makeVisitorHash(req, clientVid = "") {
  const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "local").split(",")[0].trim();
  const ua = String(req.headers["user-agent"] || "").slice(0, 120);
  const seed = clientVid ? `vid:${clientVid}` : `ip:${ip}|ua:${ua}`;
  return crypto.createHash("sha256").update(seed).digest("hex").slice(0, 24);
}

async function recordSiteVisit(req, clientVid = "") {
  const day = getAbidjanDateStr();
  const vhash = makeVisitorHash(req, clean(clientVid, 64));
  if (db) {
    const ins = await db.query(
      `INSERT INTO site_visit_days (day, visitor_hash) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING visitor_hash`,
      [day, vhash]
    );
    const isNewToday = ins.rows.length > 0 ? 1 : 0;
    await db.query(
      `INSERT INTO site_visits (day, hits, unique_visitors) VALUES ($1, 1, $2)
       ON CONFLICT (day) DO UPDATE SET hits = site_visits.hits + 1, unique_visitors = site_visits.unique_visitors + $2`,
      [day, isNewToday]
    );
    return { ok: true, day };
  }
  const store = readJSON("visits.json", { days: {}, hashes: {} });
  if (!store.days[day]) store.days[day] = { hits: 0, unique_visitors: 0 };
  if (!store.hashes[day]) store.hashes[day] = [];
  store.days[day].hits += 1;
  if (!store.hashes[day].includes(vhash)) {
    store.hashes[day].push(vhash);
    store.days[day].unique_visitors += 1;
  }
  writeJSON("visits.json", store);
  return { ok: true, day };
}

async function getVisitStats() {
  const today = getAbidjanDateStr();
  if (db) {
    const [totals, todayRow, uniqAll, recent] = await Promise.all([
      db.query(`SELECT COALESCE(SUM(hits), 0)::int AS total_hits FROM site_visits`),
      db.query(`SELECT hits, unique_visitors FROM site_visits WHERE day = $1`, [today]),
      db.query(`SELECT COUNT(DISTINCT visitor_hash)::int AS unique_total FROM site_visit_days`),
      db.query(`SELECT day, hits, unique_visitors FROM site_visits ORDER BY day DESC LIMIT 7`),
    ]);
    return {
      totalHits: totals.rows[0]?.total_hits || 0,
      todayHits: todayRow.rows[0]?.hits || 0,
      uniqueToday: todayRow.rows[0]?.unique_visitors || 0,
      uniqueTotal: uniqAll.rows[0]?.unique_total || 0,
      last7Days: recent.rows.reverse(),
    };
  }
  const store = readJSON("visits.json", { days: {}, hashes: {} });
  const daysEntries = Object.entries(store.days || {}).sort(([a], [b]) => a.localeCompare(b));
  const totalHits = daysEntries.reduce((s, [, v]) => s + (v.hits || 0), 0);
  const allHashes = new Set();
  Object.values(store.hashes || {}).forEach((arr) => (arr || []).forEach((h) => allHashes.add(h)));
  const todayObj = store.days[today] || { hits: 0, unique_visitors: 0 };
  return {
    totalHits,
    todayHits: todayObj.hits || 0,
    uniqueToday: todayObj.unique_visitors || 0,
    uniqueTotal: allHashes.size,
    last7Days: daysEntries.slice(-7).map(([day, v]) => ({ day, hits: v.hits || 0, unique_visitors: v.unique_visitors || 0 })),
  };
}

/* ---------- NOTIFICATIONS PUSH (WEB PUSH VAPID + RAPPEL MATINAL 06h30 GMT) ---------- */
function isPushConfigured() {
  return Boolean(webpush && CONFIG.vapidPublicKey && CONFIG.vapidPrivateKey);
}

async function savePushSubscription({ endpoint, p256dh, auth, nom = "", rsvp_num = "", is_registered = false, ua = "" }) {
  if (!endpoint || !p256dh || !auth) return null;
  if (db) {
    const r = await db.query(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, nom, rsvp_num, is_registered, ua)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (endpoint) DO UPDATE SET
         p256dh = EXCLUDED.p256dh,
         auth = EXCLUDED.auth,
         nom = CASE WHEN EXCLUDED.nom <> '' THEN EXCLUDED.nom ELSE push_subscriptions.nom END,
         rsvp_num = CASE WHEN EXCLUDED.rsvp_num <> '' THEN EXCLUDED.rsvp_num ELSE push_subscriptions.rsvp_num END,
         is_registered = push_subscriptions.is_registered OR EXCLUDED.is_registered,
         ua = EXCLUDED.ua
       RETURNING id, endpoint, nom, rsvp_num, is_registered, created_at`,
      [endpoint, p256dh, auth, clean(nom, 80), clean(rsvp_num, 40), !!is_registered, clean(ua, 180)]
    );
    return r.rows[0];
  }
  const all = readJSON("push-subs.json", []);
  const idx = all.findIndex((s) => s.endpoint === endpoint);
  const existing = idx >= 0 ? all[idx] : {};
  const item = {
    id: existing.id || Date.now(),
    endpoint,
    p256dh,
    auth,
    nom: clean(nom, 80) || existing.nom || "",
    rsvp_num: clean(rsvp_num, 40) || existing.rsvp_num || "",
    is_registered: !!is_registered || !!existing.is_registered,
    ua: clean(ua, 180) || existing.ua || "",
    created_at: existing.created_at || new Date().toISOString(),
    last_sent_at: existing.last_sent_at || null,
  };
  if (idx >= 0) all[idx] = item;
  else all.push(item);
  writeJSON("push-subs.json", all);
  return item;
}

async function removePushSubscription(endpoint) {
  if (!endpoint) return;
  if (db) {
    await db.query(`DELETE FROM push_subscriptions WHERE endpoint = $1`, [endpoint]);
    return;
  }
  const all = readJSON("push-subs.json", []).filter((s) => s.endpoint !== endpoint);
  writeJSON("push-subs.json", all);
}

async function listPushSubscriptions() {
  if (db) {
    const r = await db.query(
      `SELECT id, endpoint, p256dh, auth, nom, rsvp_num, is_registered, created_at, last_sent_at FROM push_subscriptions ORDER BY id ASC`
    );
    return r.rows;
  }
  return readJSON("push-subs.json", []);
}

async function listPushLogs() {
  if (db) {
    const r = await db.query(
      `SELECT id, day, title, body, sent_count, failed_count, trigger_type, at FROM push_logs ORDER BY id DESC LIMIT 20`
    );
    return r.rows;
  }
  return readJSON("push-logs.json", []).slice(-20).reverse();
}

async function hasMorningPushSentToday(dayStr) {
  if (db) {
    const r = await db.query(
      `SELECT 1 FROM push_logs WHERE day = $1 AND trigger_type = 'morning_cron' LIMIT 1`,
      [dayStr]
    );
    return r.rows.length > 0;
  }
  return readJSON("push-logs.json", []).some((l) => l.day === dayStr && l.trigger_type === "morning_cron");
}

async function logPushBroadcast({ day = "", title, body, sent_count, failed_count, trigger_type = "manual" }) {
  if (db) {
    await db.query(
      `INSERT INTO push_logs (day, title, body, sent_count, failed_count, trigger_type) VALUES ($1,$2,$3,$4,$5,$6)`,
      [day, title, body, sent_count, failed_count, trigger_type]
    );
    return;
  }
  const all = readJSON("push-logs.json", []);
  all.push({ id: Date.now(), day, title, body, sent_count, failed_count, trigger_type, at: new Date().toISOString() });
  writeJSON("push-logs.json", all.slice(-50));
}

async function getPushSummary() {
  const [subs, logs] = await Promise.all([listPushSubscriptions(), listPushLogs()]);
  const registeredSubs = subs.filter((s) => s.is_registered).length;
  return {
    configured: isPushConfigured(),
    totalSubs: subs.length,
    registeredSubs,
    visitorSubs: subs.length - registeredSubs,
    logs,
  };
}

const MORNING_MESSAGES = [
  "Qui pouvez-vous inviter aujourd'hui pour célébrer la naissance de Jésus-Christ avec nous le 24 décembre ?",
  "Éclairer le Monde commence par un simple geste : partagez votre lien d'invitation avec un voisin ou un ami !",
  "« Gloire à Dieu dans les lieux Très-Hauts, et paix sur la terre » (Luc 2:14). Pensez à confirmer votre présence !",
  "Avez-vous déjà pris votre selfie « J'y serai, et toi ? » sur le mur des sourires ? Partagez-le à vos proches !",
  "Chants de la Nativité, théâtre des enfants et repas fraternel nous attendent à la mairie d'Aboisso le 24 décembre.",
  "Une pensée de lumière ce matin : invitez un ami ou un membre moins actif à vivre la joie de Noël avec nous.",
  "Prenez 2 minutes pour écouter un cantique de Noël ou regarder un court film de la Nativité sur le site.",
  "L'entrée est libre et gratuite pour tous : familles, enfants, voisins et amis sont les bienvenus le 24 décembre !",
  "Laissez vos vœux de Noël sur le site pour encourager les frères, sœurs et amis du District d'Aboisso.",
  "Jésus-Christ est la lumière du monde. Invitons un proche à découvrir Son amour lors de notre célébration !",
];

function buildMorningPushMessage() {
  const todayStr = getAbidjanDateStr();
  const todayUtc = new Date(`${todayStr}T00:00:00Z`);
  const eventUtc = new Date("2026-12-24T00:00:00Z");
  const diffDays = Math.round((eventUtc - todayUtc) / 86_400_000);

  if (diffDays < 0) return { skip: true, reason: "event_passed", day: todayStr };
  if (diffDays === 0) {
    return {
      skip: false,
      day: todayStr,
      title: "🎄 C'est aujourd'hui ! Noël à Aboisso",
      body: "Rendez-vous dès 10h00 à la Salle des fêtes de la mairie d'Aboisso avec votre invité ! Bonne célébration ✨",
      url: "/#programme",
    };
  }
  if (diffDays === 1) {
    return {
      skip: false,
      day: todayStr,
      title: "✨ Demain c'est Noël à Aboisso !",
      body: "Préparez votre carte d'invitation et rappelez l'heure (10h00) à votre invité. Nous avons hâte de vous accueillir !",
      url: "/#rsvp",
    };
  }
  const idx = Math.abs(diffDays) % MORNING_MESSAGES.length;
  return {
    skip: false,
    day: todayStr,
    title: `🌟 J-${diffDays} · Noël à Aboisso (24 déc.)`,
    body: MORNING_MESSAGES[idx],
    url: "/#rsvp",
  };
}

async function sendPushBroadcast({ title, body, url = "/", triggerType = "manual", day = "" }) {
  if (!isPushConfigured()) {
    return { ok: false, error: "Clés VAPID non configurées sur le serveur (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY)." };
  }
  const subs = await listPushSubscriptions();
  const payload = JSON.stringify({
    title: clean(title, 100) || "✨ Noël à Aboisso",
    body: clean(body, 240) || "Rejoignez-nous le jeudi 24 décembre 2026 à Aboisso !",
    url: clean(url, 120) || "/",
  });

  let sent = 0;
  let failed = 0;
  const expiredEndpoints = [];

  await Promise.all(
    subs.map(async (sub) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          payload,
          { TTL: 43200 }
        );
        sent += 1;
      } catch (err) {
        failed += 1;
        if (err && (err.statusCode === 404 || err.statusCode === 410)) {
          expiredEndpoints.push(sub.endpoint);
        }
      }
    })
  );

  for (const ep of expiredEndpoints) {
    await removePushSubscription(ep);
  }
  if (db && sent > 0) {
    await db.query(`UPDATE push_subscriptions SET last_sent_at = NOW()`).catch(() => {});
  }
  await logPushBroadcast({
    day: day || getAbidjanDateStr(),
    title: clean(title, 100),
    body: clean(body, 240),
    sent_count: sent,
    failed_count: failed,
    trigger_type: triggerType,
  });

  return { ok: true, sent, failed, pruned: expiredEndpoints.length, total: subs.length };
}

async function getWallPhotoData(id) {
  if (!id) return null;
  if (db) {
    const r = await db.query(`SELECT photo FROM photo_wall WHERE id = $1 LIMIT 1`, [id]);
    return r.rows[0] ? r.rows[0].photo : null;
  }
  const found = readJSON("photo-wall.json", []).find((r) => String(r.id) === String(id));
  return found ? found.photo : null;
}

/* ---------- Invitations (amis & membres inactifs proposés par les membres) ---------- */
function normTel(t) { return String(t || "").replace(/\D/g, ""); }
function normName(n) {
  return String(n || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
}

async function listInvitesRaw() {
  if (db) return (await db.query(
    `SELECT i.id, i.rsvp_id, i.type, i.nom, i.tel, i.at, r.nom AS par
     FROM invites i LEFT JOIN rsvps r ON r.id = i.rsvp_id ORDER BY i.id ASC`
  )).rows;
  const invites = readJSON("invites.json", []);
  const rsvps = readJSON("rsvps.json", []);
  return invites.map((i) => ({ ...i, par: (rsvps.find((r) => r.id === i.rsvp_id) || {}).nom || "" }));
}

/* Un invité est un doublon si son téléphone OU son nom correspond déjà
   (inscriptions comme invitations précédentes) */
async function findInviteDup(nom, tel) {
  const nk = normName(nom), tk = normTel(tel);
  if (!nk && !tk) return null;
  const invites = db ? (await db.query(`SELECT nom, tel, at FROM invites`)).rows : readJSON("invites.json", []);
  const rsvps = db ? (await db.query(`SELECT nom, tel, at FROM rsvps`)).rows : readJSON("rsvps.json", []);
  const scan = (list, label) => {
    for (const r of list) {
      const sameTel = tk && normTel(r.tel) === tk;
      const sameNom = nk && normName(r.nom) === nk;
      if (sameTel || (sameNom && (!tk || !normTel(r.tel)))) {
        return { src: label };
      }
    }
    return null;
  };
  return scan(invites, "invitations") || scan(rsvps, "inscriptions");
}

async function addInvites(rsvpId, list) {
  const saved = [], skipped = [];
  for (const inv of Array.isArray(list) ? list.slice(0, 40) : []) {
    const nom = clean(inv.nom, 80);
    const tel = clean(inv.tel, 30);
    if (!nom && !tel) continue;
    if (!nom) continue; /* sans nom on ne peut pas personnaliser l'invitation */
    const dup = await findInviteDup(nom, tel);
    if (dup) { skipped.push(nom); continue; }
    const type = inv.type === "inactif" ? "inactif" : "ami";
    if (db) {
      await db.query(`INSERT INTO invites (rsvp_id, type, nom, tel) VALUES ($1,$2,$3,$4)`,
        [rsvpId || null, type, nom, tel]);
    } else {
      const all = readJSON("invites.json", []);
      all.push({ id: Date.now() + saved.length, rsvp_id: rsvpId || null, type, nom, tel, at: new Date().toISOString() });
      writeJSON("invites.json", all);
    }
    saved.push({ type, nom, tel });
  }
  return { saved, skipped };
}

async function addWall(entry) {
  const approved = entry.approved !== undefined ? !!entry.approved : true;
  if (db) {
    const r = await db.query(
      `INSERT INTO photo_wall (nom, msg, photo, approved, reported) VALUES ($1,$2,$3,$4,FALSE) RETURNING id, nom, msg, approved, reported, at`,
      [entry.nom, entry.msg, entry.photo, approved]
    );
    const row = r.rows[0];
    return {
      id: row.id,
      nom: row.nom,
      msg: row.msg,
      approved: row.approved,
      reported: row.reported,
      photo: `/api/photo-wall/img?id=${encodeURIComponent(row.id)}`,
      at: row.at,
    };
  }
  const all = readJSON("photo-wall.json", []);
  if (all.length >= 300) all.shift();
  const item = { ...entry, approved, reported: false };
  all.push(item);
  writeJSON("photo-wall.json", all);
  return {
    id: item.id,
    nom: item.nom,
    msg: item.msg,
    approved: item.approved,
    reported: item.reported,
    photo: `/api/photo-wall/img?id=${encodeURIComponent(item.id)}`,
    at: item.at,
  };
}

async function setCommunityModeration(type, id, { approved, reported }) {
  const numId = parseInt(id, 10);
  if (!numId) return null;
  if (db) {
    const table = type === "photo-wall" ? "photo_wall" : type === "guestbook" ? "guestbook" : null;
    if (!table) return null;
    if (approved !== undefined) {
      await db.query(`UPDATE ${table} SET approved = $1, reported = FALSE WHERE id = $2`, [!!approved, numId]);
    } else if (reported !== undefined) {
      await db.query(`UPDATE ${table} SET reported = $1 WHERE id = $2`, [!!reported, numId]);
    }
    return { id: numId, approved, reported };
  }
  const file = type === "photo-wall" ? "photo-wall.json" : type === "guestbook" ? "guestbook.json" : null;
  if (!file) return null;
  const all = readJSON(file, []);
  const target = all.find((x) => Number(x.id) === numId);
  if (!target) return null;
  if (approved !== undefined) {
    target.approved = !!approved;
    target.reported = false;
  } else if (reported !== undefined) {
    target.reported = !!reported;
  }
  writeJSON(file, all);
  return target;
}

/* Détection de doublon d'inscription : même personne (même nom + même téléphone, ou même nom + même branche).
   Un même numéro de téléphone peut ainsi servir à inscrire plusieurs membres d'une famille sans blocage. */
async function findExistingRsvp(nom, tel, branche) {
  const nk = normName(nom), tk = normTel(tel), bk = normName(branche);
  if (!nk) return null;
  const all = await listRsvps();
  for (const r of all) {
    if (normName(r.nom) !== nk) continue;
    const rTel = normTel(r.tel);
    const rBr = normName(r.branche);
    if (tk && rTel && tk === rTel) return r;
    if (!bk || !rBr || rBr === bk) return r;
  }
  return null;
}

async function getCurrentExpectedPeople() {
  const all = await listRsvps();
  return all.filter((r) => r.presence === "present").reduce((s, r) => s + (r.people || 1), 0);
}

async function deleteRow(table, id) {
  if (db) {
    const allowed = { rsvp: "rsvps", guestbook: "guestbook", "photo-wall": "photo_wall", invite: "invites" };
    const t = allowed[table];
    if (!t) return;
    if (t === "rsvps") {
      await db.query(`DELETE FROM invites WHERE rsvp_id = $1`, [id]);
    }
    await db.query(`DELETE FROM ${t} WHERE id = $1`, [id]);
    return;
  }
  const files = { rsvp: "rsvps.json", guestbook: "guestbook.json", "photo-wall": "photo-wall.json", invite: "invites.json" };
  const file = files[table];
  if (!file) return;
  const numId = parseInt(id, 10);
  if (table === "rsvp") {
    writeJSON("invites.json", readJSON("invites.json", []).filter((i) => i.rsvp_id !== numId));
  }
  writeJSON(file, readJSON(file, []).filter((r) => r.id !== numId));
}

/* Échappement CSV sécurisé contre l'injection de formules Excel (=, +, -, @, TAB, CR) */
function escCSV(v) {
  let s = String(v ?? "").replace(/"/g, '""');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s}"`;
}

/* ---------- API ---------- */
async function handleAPI(req, res, url) {
  const { pathname, searchParams } = url;

  /* --- Santé / Keep-Alive anti-sommeil Render (pour UptimeRobot / cron-job.org) --- */
  if (pathname === "/api/health" && req.method === "GET") {
    return send(req, res, 200, { ok: true, status: "awake", ts: new Date().toISOString() });
  }

  /* --- Connexion admin (avec protection anti-bruteforce et token HMAC sans état) --- */
  if (pathname === "/api/login" && req.method === "POST") {
    if (!checkRateLimit(req, "login", 10, 60_000)) {
      return send(req, res, 429, { ok: false, error: "Trop de tentatives. Réessayez dans une minute." });
    }
    const body = await readBody(req);
    if (verifyPassword(clean(body.password), CONFIG.adminPassword)) {
      const token = createAdminToken();
      return send(req, res, 200, { ok: true, token });
    }
    return send(req, res, 401, { ok: false, error: "Mot de passe incorrect" });
  }

  /* --- Consultation publique d'un billet par numéro + code (anti-énumération) --- */
  if (pathname === "/api/ticket" && req.method === "GET") {
    if (!checkRateLimit(req, "ticket", 30, 60_000)) {
      return send(req, res, 429, { ok: false, error: "Trop de requêtes. Veuillez patienter." });
    }
    const entry = await findTicketByNum(searchParams.get("num"), searchParams.get("code") || "");
    if (!entry) return send(req, res, 404, { ok: false, error: "Billet introuvable" });
    return send(req, res, 200, { ok: true, entry });
  }

  /* --- RSVP (public : envoi — Entrée gratuite et ouverte à tous, invité encouragé mais facultatif) --- */
  if (pathname === "/api/rsvp" && req.method === "POST") {
    if (!checkRateLimit(req, "rsvp", 20, 60_000)) {
      return send(req, res, 429, { ok: false, error: "Trop de requêtes. Veuillez patienter un instant." });
    }
    const body = await readBody(req);
    const nom = clean(body.nom, 80);
    if (!nom || nom.length < 2) return send(req, res, 400, { ok: false, error: "Veuillez indiquer votre nom complet (au moins 2 caractères)." });
    const presence = body.presence === "absent" ? "absent" : "present";
    const statut = body.statut === "ami" ? "ami" : "membre";
    const tel = clean(body.tel, 30);
    const branche = clean(body.branche, 80);

    if (statut === "membre" && !branche) {
      return send(req, res, 400, { ok: false, error: "Veuillez choisir votre branche dans la liste." });
    }

    const rawInvites = Array.isArray(body.invites) ? body.invites.filter((i) => i && clean(i.nom, 80)) : [];

    /* Au moins 1 invité obligatoire pour les membres (les amis/visiteurs peuvent s'inscrire seuls) */
    if (statut === "membre" && presence === "present" && rawInvites.length < 1) {
      return send(req, res, 400, {
        ok: false,
        error: "En tant que membre de l'Église, veuillez indiquer le nom et le numéro de téléphone d'au moins une personne invitée.",
      });
    }

    /* Numéro de téléphone obligatoire et valide pour chaque invité renseigné */
    for (const inv of rawInvites) {
      const invNom = clean(inv.nom, 80);
      const invTel = clean(inv.tel, 30);
      const digits = normTel(invTel);
      if (!invTel) {
        return send(req, res, 400, {
          ok: false,
          error: `Veuillez indiquer le numéro de téléphone de votre invité(e) (« ${invNom} »).`,
        });
      }
      if (digits.length < 8 || digits.length > 15) {
        return send(req, res, 400, {
          ok: false,
          error: `Le numéro de téléphone de « ${invNom} » est invalide (ex. 07 00 00 00 00 ou +225…).`,
        });
      }
    }

    /* Détection de doublon : si la personne s'est déjà inscrite (même téléphone ou même nom + branche), on lui renvoie sa carte existante */
    const existing = await findExistingRsvp(nom, tel, branche);
    if (existing) {
      return send(req, res, 200, { ok: true, duplicate: true, entry: existing, saved: [], skipped: [] });
    }

    /* Vérification de la capacité maximale de la salle */
    const minPeople = statut === "membre" && presence === "present" ? 2 : 1;
    const requestedPeople = presence === "present"
      ? Math.min(Math.max(parseInt(body.people, 10) || Math.max(minPeople, 1 + rawInvites.length), minPeople), 30)
      : 1;
    const requestedChildren = presence === "present"
      ? Math.min(Math.max(parseInt(body.children, 10) || 0, 0), requestedPeople)
      : 0;
    const needTransport = presence === "present" && !!body.need_transport;
    const wantMore = !!body.want_more;

    if (presence === "present" && CONFIG.rsvpMaxCapacity > 0) {
      const currentPeople = await getCurrentExpectedPeople();
      if (currentPeople >= CONFIG.rsvpMaxCapacity) {
        return send(req, res, 409, {
          ok: false,
          full: true,
          error: `La capacité maximale de la salle (${CONFIG.rsvpMaxCapacity} places) est atteinte. Contactez-nous sur WhatsApp pour la liste d'attente.`,
        });
      }
    }

    const num = await generateUniqueTicketNum(nom, tel);
    const ticket_code = crypto.randomBytes(4).toString("hex");
    const entry = await addRsvp({
      num,
      ticket_code,
      nom,
      presence,
      statut,
      tel,
      people: requestedPeople,
      children: requestedChildren,
      need_transport: needTransport,
      want_more: wantMore,
      branche,
      localite: clean(body.localite, 80),
      ami_nom: clean(body.ami_nom || rawInvites[0]?.nom, 80),
      ami_tel: clean(body.ami_tel || rawInvites[0]?.tel, 30),
      inactif_nom: clean(body.inactif_nom || rawInvites[1]?.nom, 80),
      inactif_tel: clean(body.inactif_tel || rawInvites[1]?.tel, 30),
      note: clean(body.note, 150),
    });
    /* Invitations dynamiques : doublons filtrés (nom / téléphone déjà connus) */
    const { saved, skipped } = await addInvites(entry.id, body.invites);

    /* Sauvegarde externe optionnelle vers Google Sheets / Webhook */
    if (CONFIG.googleWebhookUrl && typeof fetch === "function") {
      fetch(CONFIG.googleWebhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "rsvp", entry, saved }),
      }).catch(() => {});
    }

    return send(req, res, 200, { ok: true, entry, saved, skipped });
  }

  /* --- Invitations : vérifier si une personne a déjà été invitée (public, sans fuite de date) --- */
  if (pathname === "/api/invites/check" && req.method === "POST") {
    if (!checkRateLimit(req, "invites-check", 45, 60_000)) {
      return send(req, res, 429, { ok: false, error: "Trop de vérifications." });
    }
    const body = await readBody(req);
    const nom = clean(body.nom, 80);
    const tel = clean(body.tel, 30);
    if (!nom) return send(req, res, 400, { ok: false, error: "Nom requis" });
    const dup = await findInviteDup(nom, tel);
    const info = dup
      ? (dup.src === "inscriptions" ? "déjà inscrit" : "déjà dans les invitations")
      : "";
    return send(req, res, 200, { ok: true, dup: !!dup, info });
  }

  /* --- Livre d'or (public : lire / écrire avec pré-modération) --- */
  if (pathname === "/api/guestbook" && req.method === "GET") {
    return send(req, res, 200, await listGuestbook(false));
  }
  if (pathname === "/api/guestbook" && req.method === "POST") {
    if (!checkRateLimit(req, "guestbook", 12, 60_000)) {
      return send(req, res, 429, { ok: false, error: "Veuillez patienter avant d'envoyer un autre message." });
    }
    const body = await readBody(req);
    const nom = clean(body.nom, 60);
    const msg = clean(body.msg, 200);
    if (!nom || !msg) return send(req, res, 400, { ok: false, error: "Nom et message requis" });
    if (hasBadWords(nom) || hasBadWords(msg)) {
      return send(req, res, 400, { ok: false, error: "Merci d'utiliser un langage respectueux et bienveillant." });
    }
    const entry = await addGuestbook({ id: Date.now(), nom, msg, approved: false, at: new Date().toISOString() });
    return send(req, res, 200, { ok: true, pending: true, entry });
  }

  /* --- Signalement public d'une photo ou d'un vœu --- */
  if (pathname === "/api/report" && req.method === "POST") {
    if (!checkRateLimit(req, "report", 10, 60_000)) {
      return send(req, res, 429, { ok: false, error: "Trop de signalements." });
    }
    const body = await readBody(req);
    const type = body.type === "photo-wall" ? "photo-wall" : "guestbook";
    await setCommunityModeration(type, body.id, { reported: true });
    return send(req, res, 200, { ok: true });
  }

  /* --- Mur photo « Je serai là ! » (public : lire métadonnées / servir image binaire / ajouter avec pré-modération) --- */
  if (pathname === "/api/photo-wall" && req.method === "GET") {
    return send(req, res, 200, await listWallMeta(false));
  }
  if (pathname === "/api/photo-wall/img" && req.method === "GET") {
    const id = searchParams.get("id");
    const dataUrl = await getWallPhotoData(id);
    if (!dataUrl || !dataUrl.startsWith("data:image/")) {
      return send(req, res, 404, "Image introuvable");
    }
    const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
    if (!match) return send(req, res, 404, "Format d'image invalide");
    const mime = match[1];
    const buf = Buffer.from(match[2], "base64");
    const etag = `"pw-${id}-${buf.length}"`;
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304);
      return res.end();
    }
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": buf.length,
      "Cache-Control": "public, max-age=31536000, immutable",
      "ETag": etag,
      "X-Content-Type-Options": "nosniff",
    });
    return res.end(buf);
  }
  if (pathname === "/api/photo-wall" && req.method === "POST") {
    if (!checkRateLimit(req, "photo-wall", 10, 60_000)) {
      return send(req, res, 429, { ok: false, error: "Trop d'envois de photos. Réessayez dans une minute." });
    }
    const body = await readBody(req, 5e5); // ~500 Ko max (photo base64)
    const nom = clean(body.nom, 40);
    const msg = clean(body.msg, 80);
    const photo = typeof body.photo === "string" ? body.photo : "";
    if (!nom) return send(req, res, 400, { ok: false, error: "Nom requis" });
    if (hasBadWords(nom) || hasBadWords(msg)) {
      return send(req, res, 400, { ok: false, error: "Merci d'utiliser un langage respectueux." });
    }
    if (!photo.startsWith("data:image/")) return send(req, res, 400, { ok: false, error: "Photo requise (formats JPG, PNG ou WebP)" });
    if (photo.length > 45e4) return send(req, res, 413, { ok: false, error: "Photo trop lourde — choisissez-en une plus petite" });
    const entry = await addWall({ id: Date.now(), nom, msg, photo, approved: false, at: new Date().toISOString() });
    return send(req, res, 200, { ok: true, pending: true, entry });
  }

  /* --- Compteur de visites du site (1 appel léger par session) --- */
  if (pathname === "/api/visit" && req.method === "POST") {
    if (!checkRateLimit(req, "visit", 30, 60_000)) {
      return send(req, res, 200, { ok: true, throttled: true });
    }
    const body = await readBody(req, 4096);
    await recordSiteVisit(req, body.vid || "");
    return send(req, res, 200, { ok: true });
  }

  /* --- Notifications Push (clé publique VAPID + inscription / désinscription) --- */
  if (pathname === "/api/push/public-key" && req.method === "GET") {
    return send(req, res, 200, {
      ok: true,
      enabled: isPushConfigured(),
      publicKey: CONFIG.vapidPublicKey || "",
    });
  }

  if (pathname === "/api/push/subscribe" && req.method === "POST") {
    if (!checkRateLimit(req, "push-sub", 20, 60_000)) {
      return send(req, res, 429, { ok: false, error: "Trop de tentatives." });
    }
    const body = await readBody(req, 16384);
    const sub = body.subscription || body;
    const endpoint = typeof sub?.endpoint === "string" ? sub.endpoint.trim() : "";
    const p256dh = typeof sub?.keys?.p256dh === "string" ? sub.keys.p256dh.trim() : "";
    const auth = typeof sub?.keys?.auth === "string" ? sub.keys.auth.trim() : "";
    if (!endpoint.startsWith("https://") || !p256dh || !auth) {
      return send(req, res, 400, { ok: false, error: "Abonnement Push invalide." });
    }
    const saved = await savePushSubscription({
      endpoint,
      p256dh,
      auth,
      nom: body.nom || "",
      rsvp_num: body.rsvp_num || "",
      is_registered: !!body.is_registered,
      ua: req.headers["user-agent"] || "",
    });
    return send(req, res, 200, { ok: true, saved: !!saved });
  }

  if (pathname === "/api/push/unsubscribe" && req.method === "POST") {
    const body = await readBody(req, 8192);
    const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : "";
    if (endpoint) await removePushSubscription(endpoint);
    return send(req, res, 200, { ok: true });
  }

  /* --- Déclencheur automatique du rappel Push du matin (06h30 Abidjan / GMT via GitHub Actions) --- */
  if (pathname === "/api/cron/morning-push" && (req.method === "POST" || req.method === "GET")) {
    const authHeader = req.headers.authorization || "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const headerSecret = (req.headers["x-cron-secret"] || "").toString().trim();
    const provided = bearer || headerSecret;
    if (!CONFIG.cronSecret || !verifyPassword(provided, CONFIG.cronSecret)) {
      return send(req, res, 401, { ok: false, error: "Clé cron invalide ou non configurée." });
    }
    const morning = buildMorningPushMessage();
    if (morning.skip) {
      return send(req, res, 200, { ok: true, skipped: morning.reason, day: morning.day });
    }
    const force = searchParams.get("force") === "1";
    if (!force && await hasMorningPushSentToday(morning.day)) {
      return send(req, res, 200, { ok: true, skipped: "already_sent_today", day: morning.day });
    }
    const result = await sendPushBroadcast({
      title: morning.title,
      body: morning.body,
      url: morning.url,
      triggerType: "morning_cron",
      day: morning.day,
    });
    return send(req, res, result.ok ? 200 : 503, { ...result, day: morning.day, title: morning.title });
  }

  /* --- Comité d'accueil : configuration publique OAuth Google --- */
  if (pathname === "/api/comite/config" && req.method === "GET") {
    return send(req, res, 200, {
      ok: true,
      googleEnabled: !!CONFIG.googleClientId,
      googleClientId: CONFIG.googleClientId,
    });
  }

  /* --- Comité d'accueil : inscription / connexion officielle avec compte Google (Gmail) --- */
  if (pathname === "/api/comite/google" && req.method === "POST") {
    if (!checkRateLimit(req, "comite-google", 25, 60_000)) {
      return send(req, res, 429, { ok: false, error: "Trop de tentatives. Réessayez dans une minute." });
    }
    if (!CONFIG.googleClientId) {
      return send(req, res, 503, {
        ok: false,
        error: "La connexion Google n'est pas encore activée sur le serveur (variable GOOGLE_CLIENT_ID manquante sur Render).",
      });
    }
    const body = await readBody(req);
    const credential = clean(body.credential, 4096);
    const code = clean(body.code, 80);
    if (!credential) {
      return send(req, res, 400, { ok: false, error: "Jeton Google manquant." });
    }

    const googleUser = await verifyGoogleIdToken(credential);
    if (!googleUser) {
      return send(req, res, 401, { ok: false, error: "Impossible de vérifier votre compte Google. Réessayez." });
    }

    /* Compte Gmail déjà inscrit au comité -> accès direct sans redemander le code ! */
    const existingAgent = await findComiteUser({ sub: googleUser.sub, email: googleUser.email });
    if (existingAgent) {
      const saved = await upsertComiteUser(googleUser);
      const token = createComiteToken(saved);
      return send(req, res, 200, {
        ok: true,
        isNew: false,
        token,
        user: { nom: saved.nom, email: saved.email, picture: saved.picture || "" },
      });
    }

    /* Première inscription avec ce compte Gmail -> demander le code du comité une seule fois */
    if (!code) {
      return send(req, res, 200, {
        ok: false,
        needsCode: true,
        profile: { nom: googleUser.nom, email: googleUser.email, picture: googleUser.picture || "" },
      });
    }

    if (!verifyPassword(code, CONFIG.comitePassword) && !verifyPassword(code, CONFIG.adminPassword)) {
      return send(req, res, 401, {
        ok: false,
        needsCode: true,
        error: "Code d'accès du comité incorrect. Vérifiez le code auprès de la Présidence.",
      });
    }

    const created = await upsertComiteUser(googleUser);
    const token = createComiteToken(created);
    return send(req, res, 200, {
      ok: true,
      isNew: true,
      token,
      user: { nom: created.nom, email: created.email, picture: created.picture || "" },
    });
  }

  /* --- Comité d'accueil : connexion classique par code d'accès (secours) --- */
  if (pathname === "/api/comite/login" && req.method === "POST") {
    if (!checkRateLimit(req, "comite-login", 15, 60_000)) {
      return send(req, res, 429, { ok: false, error: "Trop de tentatives. Réessayez dans une minute." });
    }
    const body = await readBody(req);
    const pwd = clean(body.password, 80);
    if (verifyPassword(pwd, CONFIG.comitePassword) || verifyPassword(pwd, CONFIG.adminPassword)) {
      const token = createComiteToken();
      return send(req, res, 200, {
        ok: true,
        token,
        user: { nom: "Comité d'accueil", email: "", picture: "", mode: "code" },
      });
    }
    return send(req, res, 401, { ok: false, error: "Code d'accès du comité incorrect" });
  }

  /* --- Comité d'accueil : liste des billets & validation Jour J (protégé par token Comité ou Admin) --- */
  if (pathname.startsWith("/api/comite/")) {
    const comiteSession = getComiteSession(req);
    if (!comiteSession) return send(req, res, 401, { ok: false, error: "Session comité expirée ou non autorisée" });

    if (pathname === "/api/comite/me" && req.method === "GET") {
      return send(req, res, 200, { ok: true, user: comiteSession });
    }

    if (pathname === "/api/comite/list" && req.method === "GET") {
      const [rsvps, invites] = await Promise.all([listRsvps(), listInvitesRaw()]);
      const invitesByRsvp = new Map();
      for (const inv of invites) {
        if (!inv.rsvp_id) continue;
        if (!invitesByRsvp.has(inv.rsvp_id)) invitesByRsvp.set(inv.rsvp_id, []);
        invitesByRsvp.get(inv.rsvp_id).push({ nom: inv.nom, tel: inv.tel || "" });
      }

      const presentRsvps = rsvps.filter((r) => r.presence === "present");
      const tickets = presentRsvps.map((r) => {
        const linked = invitesByRsvp.get(r.id) || [];
        const fallbackInvites = [];
        if (!linked.length) {
          if (r.ami_nom) fallbackInvites.push({ nom: r.ami_nom, tel: r.ami_tel || "" });
          if (r.inactif_nom) fallbackInvites.push({ nom: r.inactif_nom, tel: r.inactif_tel || "" });
        }
        return {
          id: r.id,
          num: r.num,
          nom: r.nom,
          tel: r.tel || "",
          statut: r.statut || "membre",
          branche: r.branche || "",
          localite: r.localite || "",
          invited_by: r.invited_by || "",
          people: r.people || 1,
          children: r.children || 0,
          note: r.note || "",
          invites: linked.length ? linked : fallbackInvites,
          checked_in: !!r.checked_in,
          checked_in_at: r.checked_in_at || null,
          checked_in_by: r.checked_in_by || "",
          registered_by: r.registered_by || "",
        };
      });

      const checkedList = tickets.filter((t) => t.checked_in);
      const stats = {
        totalTickets: tickets.length,
        checkedInTickets: checkedList.length,
        expectedPeople: tickets.reduce((s, t) => s + t.people, 0),
        checkedInPeople: checkedList.reduce((s, t) => s + t.people, 0),
        goal: CONFIG.rsvpGoal,
      };
      return send(req, res, 200, { ok: true, stats, tickets, user: comiteSession });
    }

    if (pathname === "/api/comite/checkin" && req.method === "POST") {
      const body = await readBody(req);
      const desired = body.checked_in !== undefined ? !!body.checked_in : true;
      const existing = await findRsvpByIdOrNum({ id: body.id, num: body.num });
      if (!existing) {
        return send(req, res, 404, { ok: false, error: "Aucun billet correspondant trouvé. Vérifiez le numéro ou recherchez par nom." });
      }
      if (existing.presence === "absent") {
        return send(req, res, 400, { ok: false, error: `Le billet ${existing.num} (${existing.nom}) a été enregistré comme absent.` });
      }

      /* Détection anti-doublon à l'entrée : si déjà validé, on ne réécrit pas l'heure initiale */
      if (desired && existing.checked_in) {
        return send(req, res, 200, {
          ok: true,
          alreadyCheckedIn: true,
          previousCheckedInAt: existing.checked_in_at || null,
          entry: existing,
        });
      }

      const actorName = comiteSession.mode === "google"
        ? comiteSession.nom
        : (comiteSession.mode === "admin" ? "Administrateur" : "");
      const updated = await setRsvpCheckin({ id: existing.id, checked_in: desired, actor: actorName });
      return send(req, res, 200, {
        ok: true,
        alreadyCheckedIn: false,
        entry: updated,
      });
    }

    /* Inscription directe sur place par le comité d'accueil (participants non encore enregistrés) */
    if (pathname === "/api/comite/register" && req.method === "POST") {
      if (!checkRateLimit(req, "comite-register", 60, 60_000)) {
        return send(req, res, 429, { ok: false, error: "Trop d'inscriptions rapides. Patientez quelques secondes." });
      }
      const body = await readBody(req);
      const nom = clean(body.nom, 80);
      const tel = clean(body.tel, 30);
      const domicile = clean(body.domicile || body.localite, 80);
      const invitedBy = clean(body.invited_by, 80);
      const statut = body.statut === "membre" ? "membre" : "ami";
      const branche = statut === "membre" ? clean(body.branche, 60) : "";
      const people = Math.min(Math.max(parseInt(body.people, 10) || 1, 1), 20);
      const checkInNow = body.check_in_now !== false;

      if (nom.length < 2) {
        return send(req, res, 400, { ok: false, error: "Veuillez saisir le nom et prénom du participant." });
      }
      if (tel.replace(/\D/g, "").length < 8) {
        return send(req, res, 400, { ok: false, error: "Veuillez saisir un numéro de téléphone valide (au moins 8 chiffres)." });
      }
      if (domicile.length < 2) {
        return send(req, res, 400, { ok: false, error: "Veuillez indiquer le domicile / quartier du participant." });
      }

      const num = await generateUniqueTicketNum(nom, tel);
      const ticket_code = crypto.randomBytes(4).toString("hex");
      const actorName = comiteSession.mode === "google"
        ? comiteSession.nom
        : (comiteSession.mode === "admin" ? "Administrateur" : "");
      const noteText = clean(
        invitedBy
          ? `Inscrit sur place (accueil) — Invité par : ${invitedBy}`
          : "Inscrit sur place (accueil)",
        150
      );

      const entry = await addRsvp({
        num,
        ticket_code,
        nom,
        presence: "present",
        statut,
        tel,
        people,
        children: 0,
        need_transport: false,
        want_more: false,
        branche,
        localite: domicile,
        invited_by: invitedBy,
        ami_nom: "",
        ami_tel: "",
        inactif_nom: "",
        inactif_tel: "",
        note: noteText,
        checked_in: checkInNow,
        checked_in_at: checkInNow ? new Date().toISOString() : null,
        checked_in_by: checkInNow ? actorName : "",
        registered_by: actorName,
      });

      if (CONFIG.googleWebhookUrl && typeof fetch === "function") {
        fetch(CONFIG.googleWebhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "rsvp_walkin", entry }),
        }).catch(() => {});
      }

      return send(req, res, 200, { ok: true, entry });
    }

    return send(req, res, 404, { ok: false, error: "Route comité inconnue" });
  }

  /* --- Back office (protégé par header Authorization: Bearer uniquement) --- */
  if (pathname.startsWith("/api/admin/")) {
    if (!isAuth(req)) return send(req, res, 401, { ok: false, error: "Non autorisé" });

    if (pathname === "/api/admin/summary" && req.method === "GET") {
      const [rsvps, guestbook, wall, invites, visits, push] = await Promise.all([
        listRsvps(),
        listGuestbook(true),
        listWallMeta(true),
        listInvitesRaw(),
        getVisitStats(),
        getPushSummary(),
      ]);
      const presentList = rsvps.filter((r) => r.presence === "present");
      const checkedInList = rsvps.filter((r) => r.checked_in);

      /* Récapitulatif par branche pour la Présidence du District */
      const branchMap = new Map();
      for (const r of rsvps) {
        const label = r.statut === "ami"
          ? "Amis / Visiteurs invités"
          : (r.branche || "Branche non précisée");
        if (!branchMap.has(label)) {
          branchMap.set(label, { branche: label, rsvps: 0, presents: 0, people: 0, children: 0, checkedInPeople: 0, transport: 0 });
        }
        const b = branchMap.get(label);
        b.rsvps += 1;
        if (r.presence === "present") {
          b.presents += 1;
          b.people += (r.people || 1);
          b.children += (r.children || 0);
          if (r.need_transport) b.transport += 1;
        }
        if (r.checked_in) {
          b.checkedInPeople += (r.people || 1);
        }
      }
      const branchStats = [...branchMap.values()].sort((a, b) => b.people - a.people);

      const stats = {
        total: rsvps.length,
        presents: presentList.length,
        absents: rsvps.filter((r) => r.presence === "absent").length,
        people: presentList.reduce((s, r) => s + (r.people || 1), 0),
        children: presentList.reduce((s, r) => s + (r.children || 0), 0),
        needTransport: presentList.filter((r) => r.need_transport).length,
        wantMore: rsvps.filter((r) => r.want_more).length,
        goal: CONFIG.rsvpGoal,
        maxCapacity: CONFIG.rsvpMaxCapacity,
        checkedInRsvps: checkedInList.length,
        checkedInPeople: checkedInList.reduce((s, r) => s + (r.people || 1), 0),
        messages: guestbook.length,
        pendingGuestbook: guestbook.filter((g) => g.approved === false).length,
        pendingWall: wall.filter((w) => w.approved === false).length,
        invites: invites.length,
        visitsTotal: visits.totalHits,
        visitsToday: visits.todayHits,
        uniqueVisitors: visits.uniqueTotal,
        uniqueToday: visits.uniqueToday,
        pushSubs: push.totalSubs,
      };
      return send(req, res, 200, { ok: true, rsvps, guestbook, wall, invites, stats, branchStats, visits, push });
    }

    /* Envoi manuel ou test de notification Push depuis le Back-office */
    if (pathname === "/api/admin/push/send" && req.method === "POST") {
      const body = await readBody(req, 8192);
      if (body.useMorningTemplate) {
        const morning = buildMorningPushMessage();
        const result = await sendPushBroadcast({
          title: morning.title || "🌟 Rappel · Noël à Aboisso",
          body: morning.body || "Rejoignez-nous le jeudi 24 décembre 2026 à Aboisso !",
          url: morning.url || "/#rsvp",
          triggerType: "manual_morning",
        });
        return send(req, res, result.ok ? 200 : 400, result);
      }
      const title = clean(body.title, 100);
      const msgBody = clean(body.body, 240);
      const url = clean(body.url, 120) || "/";
      if (!title || !msgBody) {
        return send(req, res, 400, { ok: false, error: "Veuillez saisir un titre et un message pour le rappel." });
      }
      const result = await sendPushBroadcast({ title, body: msgBody, url, triggerType: "manual" });
      return send(req, res, result.ok ? 200 : 400, result);
    }

    /* Modération admin (approuver / masquer une photo ou un vœu) */
    if (pathname === "/api/admin/moderate" && req.method === "POST") {
      const body = await readBody(req);
      const updated = await setCommunityModeration(body.type, body.id, { approved: !!body.approved });
      return send(req, res, 200, { ok: true, updated });
    }

    /* Pointage Jour J (Check-in par ID ou par N° de billet scanné au QR code) */
    if (pathname === "/api/admin/checkin" && req.method === "POST") {
      const body = await readBody(req);
      const updated = await setRsvpCheckin({
        id: body.id,
        num: body.num,
        checked_in: body.checked_in !== undefined ? !!body.checked_in : true,
        actor: "Administrateur",
      });
      if (!updated) {
        return send(req, res, 404, { ok: false, error: "Aucun billet correspondant trouvé" });
      }
      return send(req, res, 200, { ok: true, entry: updated });
    }

    if (pathname === "/api/admin/export.csv" && req.method === "GET") {
      const [rsvps, invites] = await Promise.all([listRsvps(), listInvitesRaw()]);
      const invitesByRsvp = new Map();
      for (const inv of invites) {
        if (!inv.rsvp_id) continue;
        if (!invitesByRsvp.has(inv.rsvp_id)) invitesByRsvp.set(inv.rsvp_id, []);
        invitesByRsvp.get(inv.rsvp_id).push(inv);
      }
      const lines = [
        [
          "N° billet", "Nom", "Statut", "Présence", "Pointage Jour J", "Pointé par", "Inscrit sur place par", "Personnes", "Dont enfants",
          "Besoin transport", "Découverte / Livre de Mormon", "Téléphone", "Branche", "Localité", "Invité par (accueil)",
          "Personnes invitées (toutes)", "Ami invité (1er)", "Contact ami", "Membre moins actif invité (1er)", "Contact membre", "Note", "Date",
        ].join(";"),
        ...rsvps.map((r) => {
          const linked = invitesByRsvp.get(r.id) || [];
          const allInvText = linked.length
            ? linked.map((i) => `${i.type === "inactif" ? "[Moins actif]" : "[Ami]"} ${i.nom}${i.tel ? ` (${i.tel})` : ""}`).join(" | ")
            : [
                r.ami_nom ? `[Ami] ${r.ami_nom}${r.ami_tel ? ` (${r.ami_tel})` : ""}` : "",
                r.inactif_nom ? `[Moins actif] ${r.inactif_nom}${r.inactif_tel ? ` (${r.inactif_tel})` : ""}` : "",
              ].filter(Boolean).join(" | ");
          return [
            r.num,
            escCSV(r.nom),
            escCSV(r.statut === "ami" ? "Ami·e / visiteur·se" : "Membre"),
            r.presence === "present" ? "Présent(e)" : "Absent(e)",
            r.checked_in ? "Arrivé(e)" : "En attente",
            escCSV(r.checked_in_by || ""),
            escCSV(r.registered_by || ""),
            r.people,
            r.children || 0,
            r.need_transport ? "Oui" : "Non",
            r.want_more ? "Oui" : "Non",
            escCSV(r.tel),
            escCSV(r.branche || ""),
            escCSV(r.localite || ""),
            escCSV(r.invited_by || ""),
            escCSV(allInvText),
            escCSV(r.ami_nom || ""),
            escCSV(r.ami_tel || ""),
            escCSV(r.inactif_nom || ""),
            escCSV(r.inactif_tel || ""),
            escCSV(r.note),
            escCSV(new Date(r.at).toLocaleString("fr-FR")),
          ].join(";");
        }),
      ];
      return send(req, res, 200, "\uFEFF" + lines.join("\r\n"), {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": "attachment; filename=inscriptions-noel-aboisso.csv",
      });
    }

    if (pathname === "/api/admin/rsvp" && req.method === "DELETE") {
      await deleteRow("rsvp", searchParams.get("id"));
      return send(req, res, 200, { ok: true });
    }

    if (pathname === "/api/admin/guestbook" && req.method === "DELETE") {
      await deleteRow("guestbook", searchParams.get("id"));
      return send(req, res, 200, { ok: true });
    }

    if (pathname === "/api/admin/photo-wall" && req.method === "DELETE") {
      await deleteRow("photo-wall", searchParams.get("id"));
      return send(req, res, 200, { ok: true });
    }

    if (pathname === "/api/admin/invite" && req.method === "DELETE") {
      await deleteRow("invite", searchParams.get("id"));
      return send(req, res, 200, { ok: true });
    }

    if (pathname === "/api/admin/reset-all" && req.method === "POST") {
      await resetAllData();
      return send(req, res, 200, { ok: true });
    }
    return send(req, res, 404, { ok: false, error: "Route inconnue" });
  }

  return send(req, res, 404, { ok: false, error: "Route inconnue" });
}

/* ---------- SERVEUR ---------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  try {
    if (url.pathname.startsWith("/api/")) return await handleAPI(req, res, url);
    return serveStatic(req, res, url.pathname);
  } catch (e) {
    console.error(e);
    return send(req, res, 500, { ok: false, error: "Erreur serveur" });
  }
});

initDB()
  .then(() => {
    server.listen(CONFIG.port, () => {
      console.log(`✦ Site        : http://localhost:${CONFIG.port}`);
      console.log(`✦ Back office : http://localhost:${CONFIG.port}/admin.html`);
      console.log(db
        ? "✦ Stockage    : PostgreSQL (Neon) ✨"
        : `✦ Stockage    : fichiers JSON locaux (data/) — définissez DATABASE_URL pour Neon`);
      console.log(`✦ Mot de passe admin : ${CONFIG.isDefaultAdminPassword ? "⚠️ par défaut (définissez ADMIN_PASSWORD sur Render)" : "personnalisé ✅"}`);
    });
  })
  .catch((e) => {
    console.error("⚠️  Impossible d'initialiser la base :", e.message);
    server.listen(CONFIG.port, () => console.log(`✦ Démarré en mode dégradé : http://localhost:${CONFIG.port}`));
  });
