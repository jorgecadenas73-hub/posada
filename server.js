require('dotenv').config();
const express = require('express');
const Database = require('better-sqlite3');
const QRCode = require('qrcode');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

// ---------- Configuración ----------
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
if (ADMIN_PASSWORD.length < 8) {
  console.error('Falta ADMIN_PASSWORD en .env (mínimo 8 caracteres).');
  process.exit(1);
}
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const MAX_CAPACITY = parseInt(process.env.MAX_CAPACITY || '0', 10);
const EVENT = {
  name: process.env.EVENT_NAME || 'Posada Navideña 2026',
  date: process.env.EVENT_DATE || '',
  place: process.env.EVENT_PLACE || ''
};
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'posada.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

// ---------- Base de datos ----------
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS registrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,
  email TEXT,
  address TEXT NOT NULL DEFAULT '',
  view_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  registration_id INTEGER NOT NULL REFERENCES registrations(id) ON DELETE CASCADE,
  code TEXT NOT NULL UNIQUE,
  holder_name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  email TEXT,
  is_main INTEGER NOT NULL DEFAULT 0,
  checked_in_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL,
  result TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT OR IGNORE INTO settings (key, value) VALUES ('open', '1');
`);

// Migración para bases de datos creadas con la versión anterior
function addColumn(table, col, def) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  }
}
addColumn('registrations', 'address', "TEXT NOT NULL DEFAULT ''");
addColumn('tickets', 'phone', "TEXT NOT NULL DEFAULT ''");
addColumn('tickets', 'address', "TEXT NOT NULL DEFAULT ''");
addColumn('tickets', 'email', 'TEXT');

const q = {
  getOpen: db.prepare("SELECT value FROM settings WHERE key='open'"),
  setOpen: db.prepare("UPDATE settings SET value=? WHERE key='open'"),
  countTickets: db.prepare('SELECT COUNT(*) AS n FROM tickets'),
  insReg: db.prepare('INSERT INTO registrations (name, phone, email, address, view_key, created_at) VALUES (?,?,?,?,?,?)'),
  insTicket: db.prepare('INSERT INTO tickets (registration_id, code, holder_name, phone, address, email, is_main, created_at) VALUES (?,?,?,?,?,?,?,?)'),
  regByKey: db.prepare('SELECT * FROM registrations WHERE view_key=?'),
  ticketsByReg: db.prepare('SELECT id, code, holder_name, is_main FROM tickets WHERE registration_id=? ORDER BY is_main DESC, id'),
  ticketByCode: db.prepare(`SELECT t.*, r.name AS owner_name FROM tickets t
                            JOIN registrations r ON r.id=t.registration_id WHERE t.code=?`),
  checkIn: db.prepare('UPDATE tickets SET checked_in_at=? WHERE code=? AND checked_in_at IS NULL'),
  undoCheckIn: db.prepare('UPDATE tickets SET checked_in_at=NULL WHERE id=?'),
  logScan: db.prepare('INSERT INTO scans (code, result, at) VALUES (?,?,?)'),
  allRegs: db.prepare('SELECT * FROM registrations ORDER BY id DESC'),
  allTickets: db.prepare('SELECT * FROM tickets ORDER BY registration_id, is_main DESC, id'),
  delReg: db.prepare('DELETE FROM registrations WHERE id=?'),
  stats: db.prepare(`SELECT
      (SELECT COUNT(*) FROM registrations) AS registrations,
      (SELECT COUNT(*) FROM tickets) AS tickets,
      (SELECT COUNT(*) FROM tickets WHERE checked_in_at IS NOT NULL) AS checked_in`)
};

// ---------- Utilidades ----------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sin 0/O/1/I/L
function randomCode(len) {
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHABET[crypto.randomInt(ALPHABET.length)];
  return s;
}
const newTicketCode = () => 'P26-' + randomCode(10);
const newViewKey = () => crypto.randomBytes(18).toString('base64url');
const isOpen = () => q.getOpen.get().value === '1';

function signToken(ttlMs) {
  const exp = Date.now() + ttlMs;
  const sig = crypto.createHmac('sha256', SECRET).update(String(exp)).digest('base64url');
  return `${exp}.${sig}`;
}
function verifyToken(token) {
  if (!token || typeof token !== 'string') return false;
  const [exp, sig] = token.split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const good = crypto.createHmac('sha256', SECRET).update(exp).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(good);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function requireAdmin(req, res, next) {
  const h = req.headers.authorization || '';
  if (!verifyToken(h.startsWith('Bearer ') ? h.slice(7) : '')) {
    return res.status(401).json({ error: 'Sesión no válida. Inicia sesión de nuevo.' });
  }
  next();
}
function limiter(max, windowMs) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const arr = (hits.get(req.ip) || []).filter(t => now - t < windowMs);
    if (arr.length >= max) return res.status(429).json({ error: 'Demasiados intentos. Intenta más tarde.' });
    arr.push(now);
    hits.set(req.ip, arr);
    next();
  };
}
const cleanName = s => String(s || '').replace(/\s+/g, ' ').trim();
const validName = s => s.length >= 2 && s.length <= 80;

// ---------- App ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '20kb' }));
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'X-Robots-Tag': 'noindex, nofollow'
  });
  next();
});

// --- Público ---
app.get('/api/config', (req, res) => {
  const n = q.countTickets.get().n;
  const full = MAX_CAPACITY > 0 && n >= MAX_CAPACITY;
  res.json({ event: EVENT, open: isOpen() && !full, full });
});

function parsePerson(raw, label) {
  const p = raw || {};
  const name = cleanName(p.name);
  const address = cleanName(p.address);
  const email = cleanName(p.email).slice(0, 120);
  const digits = String(p.phone || '').replace(/\D/g, '');
  const phone = digits.length > 10 ? digits.slice(-10) : digits;
  if (!validName(name)) throw new HttpError(400, `Escribe el nombre completo${label}.`);
  if (address.length < 5 || address.length > 200) throw new HttpError(400, `Escribe el domicilio${label}.`);
  if (phone.length !== 10) throw new HttpError(400, `El teléfono${label} debe tener 10 dígitos.`);
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, `El correo${label} no es válido.`);
  return { name, address, email, phone };
}

app.post('/api/register', limiter(15, 60 * 60 * 1000), (req, res, next) => {
  try {
    if (!isOpen()) throw new HttpError(403, 'El registro está cerrado.');
    const main = parsePerson(req.body, '');
    const guest = req.body.guest ? parsePerson(req.body.guest, ' de tu acompañante') : null;

    const result = db.transaction(() => {
      const total = guest ? 2 : 1;
      if (MAX_CAPACITY > 0 && q.countTickets.get().n + total > MAX_CAPACITY) {
        throw new HttpError(409, 'Ya no hay lugares suficientes para tu grupo.');
      }
      const now = new Date().toISOString();
      const viewKey = newViewKey();
      let regId;
      try {
        regId = q.insReg.run(main.name, main.phone, main.email || null, main.address, viewKey, now).lastInsertRowid;
      } catch (e) {
        if (String(e.code).startsWith('SQLITE_CONSTRAINT')) {
          throw new HttpError(409, 'Este teléfono ya tiene un registro. Si perdiste tu boleto, avisa al organizador.');
        }
        throw e;
      }
      q.insTicket.run(regId, newTicketCode(), main.name, main.phone, main.address, main.email || null, 1, now);
      if (guest) q.insTicket.run(regId, newTicketCode(), guest.name, guest.phone, guest.address, guest.email || null, 0, now);
      return viewKey;
    })();
    res.status(201).json({ viewKey: result });
  } catch (e) { next(e); }
});

app.get('/api/ticket/:key', limiter(120, 60 * 60 * 1000), (req, res) => {
  const reg = q.regByKey.get(req.params.key);
  if (!reg) return res.status(404).json({ error: 'No encontramos ese boleto.' });
  res.json({ event: EVENT, name: reg.name, tickets: q.ticketsByReg.all(reg.id) });
});

app.get('/api/qr/:code.png', async (req, res, next) => {
  try {
    const t = q.ticketByCode.get(req.params.code);
    if (!t) return res.status(404).end();
    const buf = await QRCode.toBuffer(t.code, { width: 600, margin: 2, errorCorrectionLevel: 'M' });
    res.set('Content-Type', 'image/png').set('Cache-Control', 'private, max-age=86400').send(buf);
  } catch (e) { next(e); }
});

// --- Administrador ---
app.post('/api/admin/login', limiter(10, 15 * 60 * 1000), (req, res) => {
  const given = Buffer.from(String(req.body.password || ''));
  const real = Buffer.from(ADMIN_PASSWORD);
  const ok = given.length === real.length && crypto.timingSafeEqual(given, real);
  if (!ok) return res.status(401).json({ error: 'Contraseña incorrecta.' });
  res.json({ token: signToken(12 * 60 * 60 * 1000) });
});

app.get('/api/admin/stats', requireAdmin, (req, res) => {
  res.json({ ...q.stats.get(), open: isOpen(), capacity: MAX_CAPACITY });
});

app.get('/api/admin/registrations', requireAdmin, (req, res) => {
  const byReg = {};
  q.allTickets.all().forEach(t => (byReg[t.registration_id] ||= []).push(t));
  res.json(q.allRegs.all().map(r => ({ ...r, tickets: byReg[r.id] || [] })));
});

app.post('/api/admin/open', requireAdmin, (req, res) => {
  q.setOpen.run(req.body.open ? '1' : '0');
  res.json({ open: isOpen() });
});

app.delete('/api/admin/registrations/:id', requireAdmin, (req, res) => {
  q.delReg.run(Number(req.params.id));
  res.json({ ok: true });
});

app.post('/api/admin/tickets/:id/undo', requireAdmin, (req, res) => {
  q.undoCheckIn.run(Number(req.params.id));
  res.json({ ok: true });
});

app.get('/api/admin/export.csv', requireAdmin, (req, res) => {
  const regs = new Map(q.allRegs.all().map(r => [r.id, r]));
  const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['Código', 'Nombre', 'Tipo', 'Domicilio', 'Teléfono', 'Correo', 'Registrado por', 'Fecha de registro', 'Ingresó', 'Hora de ingreso']];
  q.allTickets.all().forEach(t => {
    const r = regs.get(t.registration_id);
    rows.push([t.code, t.holder_name, t.is_main ? 'Titular' : 'Acompañante', t.address || r.address,
      t.phone || r.phone, t.email, r.name, r.created_at, t.checked_in_at ? 'Sí' : 'No', t.checked_in_at || '']);
  });
  res.set('Content-Type', 'text/csv; charset=utf-8')
     .set('Content-Disposition', 'attachment; filename="asistentes-posada-2026.csv"')
     .send('\ufeff' + rows.map(r => r.map(esc).join(',')).join('\n'));
});

// Escaneo: marca el ingreso de forma atómica
app.post('/api/admin/scan', requireAdmin, (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase();
  const now = new Date().toISOString();
  let out;
  db.transaction(() => {
    const t = q.ticketByCode.get(code);
    if (!t) { out = { status: 'invalid' }; }
    else if (q.checkIn.run(now, code).changes === 1) {
      out = { status: 'accepted', name: t.holder_name, owner: t.owner_name, is_main: !!t.is_main };
    } else {
      out = { status: 'already_used', name: t.holder_name, owner: t.owner_name, checked_in_at: t.checked_in_at };
    }
    q.logScan.run(code.slice(0, 40), out.status, now);
  })();
  res.json({ ...out, ...q.stats.get() });
});

// ---------- Archivos estáticos ----------
app.get('/vendor/html5-qrcode.min.js', (req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules', 'html5-qrcode', 'html5-qrcode.min.js')));
// Los archivos web están en la raíz del proyecto, así que se sirven SOLO los que
// están en esta lista (nunca server.js, .env, la base de datos, etc.).
const PAGES = {
  '/': 'index.html', '/index.html': 'index.html', '/boleto.html': 'boleto.html',
  '/admin.html': 'admin.html', '/scan.html': 'scan.html', '/style.css': 'style.css'
};
app.get(Object.keys(PAGES), (req, res) => res.sendFile(path.join(__dirname, PAGES[req.path])));

app.use('/api', (req, res) => res.status(404).json({ error: 'No encontrado.' }));
app.use((err, req, res, next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: 'Error interno. Intenta de nuevo.' });
});

app.listen(PORT, () => console.log(`Posada 2026 lista en http://localhost:${PORT}`));
