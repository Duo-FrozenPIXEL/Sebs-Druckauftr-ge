'use strict';
/**
 * 3D-Druck-Service – Server
 * - Login mit Benutzername/Passwort (Rollen: admin = "Chef", user = Kunde)
 * - Upload von STL/OBJ-Dateien, automatische Schätzung von Dauer & Filament
 * - Daten liegen in ./data (db.json + uploads/)
 */
const express = require('express');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { analyzeModel } = require('./estimate');
const { MATERIALS, LOCATIONS, PRINTER } = require('./config');

const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const SECRET_FILE = path.join(DATA_DIR, 'secret.key');
const MAX_UPLOAD = 60 * 1024 * 1024; // 60 MB
const SESSION_HOURS = 24 * 7;
const MIN_DAYS_AHEAD = 4; // heute + 3 gesperrte Tage -> frühestens "heute + 4"
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1';

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

/* ---------- kleine JSON-"Datenbank" ---------- */
let db = { users: [], orders: [] };
if (fs.existsSync(DB_FILE)) db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
function saveDb() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

let SECRET;
if (fs.existsSync(SECRET_FILE)) SECRET = fs.readFileSync(SECRET_FILE);
else {
  SECRET = crypto.randomBytes(48);
  fs.writeFileSync(SECRET_FILE, SECRET, { mode: 0o600 });
}

/* ---------- Admin beim ersten Start anlegen ---------- */
if (!db.users.some((u) => u.role === 'admin')) {
  const name = process.env.ADMIN_USER || 'admin';
  const pass = process.env.ADMIN_PASS || crypto.randomBytes(9).toString('base64url');
  db.users.push({
    id: crypto.randomUUID(),
    username: name,
    hash: bcrypt.hashSync(pass, 12),
    role: 'admin',
    created: new Date().toISOString(),
  });
  saveDb();
  console.log('\n=== ERSTER START: Chef-Zugang angelegt ===');
  console.log('Benutzername:', name);
  if (!process.env.ADMIN_PASS) console.log('Passwort:    ', pass, '  (bitte notieren und später ändern)');
  console.log('==========================================\n');
}

/* ---------- Hilfsfunktionen ---------- */
function berlinToday() {
  // "YYYY-MM-DD" in Europe/Berlin
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}
function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}
function isValidYmd(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  return addDays(s, 0) === s;
}
const minDate = () => addDays(berlinToday(), MIN_DAYS_AHEAD);

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return body + '.' + mac;
}
function verify(token) {
  if (typeof token !== 'string') return null;
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  const expect = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  const a = Buffer.from(mac), b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    return p.exp > Date.now() ? p : null;
  } catch { return null; }
}
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((c) => {
    const i = c.indexOf('=');
    if (i > 0) out[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim());
  });
  return out;
}
function setSession(res, user) {
  const token = sign({ uid: user.id, exp: Date.now() + SESSION_HOURS * 3600 * 1000 });
  res.setHeader('Set-Cookie',
    `sid=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_HOURS * 3600}` +
    (COOKIE_SECURE ? '; Secure' : ''));
}
const clearSession = (res) =>
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');

/* Login-Bremse: 6 Fehlversuche -> 15 Minuten Sperre (pro IP + Benutzername) */
const fails = new Map();
function throttleKey(req, username) { return req.ip + '|' + String(username).toLowerCase(); }
function isLocked(key) {
  const f = fails.get(key);
  return f && f.count >= 6 && Date.now() - f.last < 15 * 60 * 1000;
}

/* ---------- App ---------- */
const app = express();
app.disable('x-powered-by');
if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});
app.use(express.json({ limit: '50kb' }));

// Session auslesen
app.use((req, res, next) => {
  const p = verify(parseCookies(req).sid);
  req.user = p ? db.users.find((u) => u.id === p.uid) || null : null;
  next();
});
const needLogin = (req, res, next) =>
  req.user ? next() : res.status(401).json({ error: 'Bitte zuerst anmelden.' });
const needAdmin = (req, res, next) =>
  req.user && req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Nur für den Chef.' });

const publicUser = (u) => ({ id: u.id, username: u.username, role: u.role });

/* ----- Auth ----- */
app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string')
    return res.status(400).json({ error: 'Benutzername und Passwort angeben.' });
  const key = throttleKey(req, username);
  if (isLocked(key)) return res.status(429).json({ error: 'Zu viele Versuche. Bitte in 15 Minuten erneut probieren.' });
  const user = db.users.find((u) => u.username.toLowerCase() === username.trim().toLowerCase());
  // immer einen Hash vergleichen, damit die Antwortzeit nichts verrät
  const ok = bcrypt.compareSync(password, user ? user.hash : '$2a$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalidi');
  if (!user || !ok) {
    const f = fails.get(key) || { count: 0, last: 0 };
    fails.set(key, { count: f.count + 1, last: Date.now() });
    return res.status(401).json({ error: 'Benutzername oder Passwort falsch.' });
  }
  fails.delete(key);
  setSession(res, user);
  res.json({ user: publicUser(user) });
});
app.post('/api/logout', (req, res) => { clearSession(res); res.json({ ok: true }); });
app.get('/api/me', (req, res) => res.json({ user: req.user ? publicUser(req.user) : null }));

app.post('/api/password', needLogin, (req, res) => {
  const { oldPassword, newPassword } = req.body || {};
  if (typeof newPassword !== 'string' || newPassword.length < 8)
    return res.status(400).json({ error: 'Das neue Passwort braucht mindestens 8 Zeichen.' });
  if (!bcrypt.compareSync(String(oldPassword || ''), req.user.hash))
    return res.status(400).json({ error: 'Das alte Passwort stimmt nicht.' });
  req.user.hash = bcrypt.hashSync(newPassword, 12);
  saveDb();
  res.json({ ok: true });
});

/* ----- Konfiguration für den Bestell-Assistenten ----- */
app.get('/api/config', needLogin, (req, res) => {
  res.json({
    materials: MATERIALS.map((m) => m.name),
    locations: LOCATIONS,
    minDate: minDate(),
    today: berlinToday(),
    printer: PRINTER,
    maxUploadMB: MAX_UPLOAD / 1024 / 1024,
  });
});

/* ----- Bestellungen ----- */
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomUUID() + path.extname(file.originalname).toLowerCase()),
  }),
  limits: { fileSize: MAX_UPLOAD, files: 1 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(ext === '.stl' || ext === '.obj' ? null : new Error('Bitte eine .stl- oder .obj-Datei hochladen.'), true);
  },
});

function orderView(o, admin) {
  const base = {
    id: o.id, user: o.username, material: o.material, location: o.location,
    date: o.date, fileName: o.fileName, created: o.created,
  };
  if (admin) {
    base.durationMin = o.est.durationMin;
    base.filamentG = o.est.filamentG;         // inkl. +20 %
    base.filamentBaseG = o.est.filamentBaseG; // ohne Aufschlag
    base.size = o.est.size;
  }
  return base;
}

app.get('/api/orders', needLogin, (req, res) => {
  const admin = req.user.role === 'admin';
  const list = db.orders
    .filter((o) => admin || o.userId === req.user.id)
    .sort((a, b) => a.date.localeCompare(b.date) || a.created.localeCompare(b.created))
    .map((o) => orderView(o, admin));
  res.json({ orders: list });
});

app.post('/api/orders', needLogin, (req, res) => {
  upload.single('file')(req, res, (err) => {
    const cleanup = () => req.file && fs.unlink(req.file.path, () => {});
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Datei zu groß (max. 60 MB).' : err.message });
    if (!req.file) return res.status(400).json({ error: 'Keine Datei erhalten.' });

    const { material, location, date } = req.body || {};
    const mat = MATERIALS.find((m) => m.name === material);
    if (!mat) { cleanup(); return res.status(400).json({ error: 'Ungültiges Material.' }); }
    if (!LOCATIONS.includes(location)) { cleanup(); return res.status(400).json({ error: 'Ungültiger Ort.' }); }
    if (!isValidYmd(date) || date < minDate() || date > addDays(berlinToday(), 365)) {
      cleanup();
      return res.status(400).json({ error: 'Das Wunschdatum ist nicht erlaubt (frühestens ' + minDate() + ').' });
    }

    let est;
    try {
      est = analyzeModel(fs.readFileSync(req.file.path), path.extname(req.file.originalname).toLowerCase(), mat);
    } catch (e) { cleanup(); return res.status(400).json({ error: 'Die Datei konnte nicht gelesen werden: ' + e.message }); }
    if (!est.fits) {
      cleanup();
      return res.status(400).json({
        error: `Das Modell (${est.size.map((v) => v.toFixed(0)).join(' × ')} mm) passt nicht auf den Drucker (${PRINTER.volume.join(' × ')} mm).`,
      });
    }

    const order = {
      id: crypto.randomUUID(),
      userId: req.user.id,
      username: req.user.username,
      material: mat.name, location, date,
      fileName: path.basename(req.file.originalname).slice(0, 120),
      stored: req.file.filename,
      est,
      created: new Date().toISOString(),
    };
    db.orders.push(order);
    saveDb();
    res.json({ order: orderView(order, req.user.role === 'admin') });
  });
});

function findOrder(req, res) {
  const o = db.orders.find((x) => x.id === req.params.id);
  if (!o || (req.user.role !== 'admin' && o.userId !== req.user.id)) {
    res.status(404).json({ error: 'Bestellung nicht gefunden.' });
    return null;
  }
  return o;
}
app.get('/api/orders/:id/file', needLogin, (req, res) => {
  const o = findOrder(req, res);
  if (!o) return;
  const file = path.join(UPLOAD_DIR, path.basename(o.stored));
  res.setHeader('Content-Type', 'application/octet-stream');
  if (req.query.download) res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(o.fileName) + '"');
  res.setHeader('X-File-Name', encodeURIComponent(o.fileName));
  res.sendFile(file);
});
app.delete('/api/orders/:id', needAdmin, (req, res) => {
  const i = db.orders.findIndex((x) => x.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'Bestellung nicht gefunden.' });
  const [o] = db.orders.splice(i, 1);
  fs.unlink(path.join(UPLOAD_DIR, path.basename(o.stored)), () => {});
  saveDb();
  res.json({ ok: true });
});

/* ----- Benutzerverwaltung (nur Chef) ----- */
app.get('/api/users', needAdmin, (req, res) => {
  res.json({
    users: db.users.map((u) => ({
      ...publicUser(u), created: u.created,
      orders: db.orders.filter((o) => o.userId === u.id).length,
    })),
  });
});
app.post('/api/users', needAdmin, (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || !/^[A-Za-z0-9_.-]{3,32}$/.test(username))
    return res.status(400).json({ error: 'Benutzername: 3–32 Zeichen (Buchstaben, Zahlen, _ . -).' });
  if (typeof password !== 'string' || password.length < 8)
    return res.status(400).json({ error: 'Passwort: mindestens 8 Zeichen.' });
  if (db.users.some((u) => u.username.toLowerCase() === username.toLowerCase()))
    return res.status(409).json({ error: 'Diesen Benutzernamen gibt es schon.' });
  const u = { id: crypto.randomUUID(), username, hash: bcrypt.hashSync(password, 12), role: 'user', created: new Date().toISOString() };
  db.users.push(u);
  saveDb();
  res.json({ user: publicUser(u) });
});
app.post('/api/users/:id/password', needAdmin, (req, res) => {
  const u = db.users.find((x) => x.id === req.params.id);
  const { password } = req.body || {};
  if (!u) return res.status(404).json({ error: 'Benutzer nicht gefunden.' });
  if (typeof password !== 'string' || password.length < 8)
    return res.status(400).json({ error: 'Passwort: mindestens 8 Zeichen.' });
  u.hash = bcrypt.hashSync(password, 12);
  saveDb();
  res.json({ ok: true });
});
app.delete('/api/users/:id', needAdmin, (req, res) => {
  const u = db.users.find((x) => x.id === req.params.id);
  if (!u) return res.status(404).json({ error: 'Benutzer nicht gefunden.' });
  if (u.role === 'admin') return res.status(400).json({ error: 'Der Chef-Zugang kann nicht gelöscht werden.' });
  db.orders.filter((o) => o.userId === u.id).forEach((o) => fs.unlink(path.join(UPLOAD_DIR, path.basename(o.stored)), () => {}));
  db.orders = db.orders.filter((o) => o.userId !== u.id);
  db.users = db.users.filter((x) => x.id !== u.id);
  saveDb();
  res.json({ ok: true });
});

/* ----- Frontend ----- */
app.use('/vendor/three', express.static(path.join(__dirname, 'node_modules', 'three'), { index: false }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/api', (req, res) => res.status(404).json({ error: 'Nicht gefunden.' }));

app.listen(PORT, () => console.log(`3D-Druck-Service läuft auf http://localhost:${PORT}`));
