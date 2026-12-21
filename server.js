// BIG CART INDIA - marketplace API (Express + SQLite). Prices are whole rupees.
const express = require('express'), cors = require('cors'), bcrypt = require('bcryptjs'),
  jwt = require('jsonwebtoken'), Database = require('better-sqlite3');

const SECRET = process.env.JWT_SECRET;
if (!SECRET || SECRET.length < 24) { console.error('Set JWT_SECRET (24+ random chars)'); process.exit(1); }

const db = new Database(process.env.DB_FILE || 'bigcart.db');
db.pragma('journal_mode = WAL'); db.pragma('foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, role TEXT NOT NULL CHECK(role IN('admin','vendor','customer')),
  name TEXT NOT NULL, email TEXT NOT NULL, pw TEXT NOT NULL, approved INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(email, role));
CREATE UNIQUE INDEX IF NOT EXISTS one_admin ON users(role) WHERE role='admin';
CREATE TABLE IF NOT EXISTS categories(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY, vendor_id INTEGER NOT NULL REFERENCES users(id),
  category_id INTEGER NOT NULL REFERENCES categories(id), name TEXT NOT NULL, icon TEXT DEFAULT '📦',
  cost INTEGER NOT NULL CHECK(cost>0), margin INTEGER NOT NULL CHECK(margin BETWEEN 10 AND 50),
  price INTEGER NOT NULL, stock INTEGER NOT NULL CHECK(stock>=0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN('pending','approved','rejected')),
  created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS p_list ON products(status, category_id, id);
CREATE INDEX IF NOT EXISTS p_vendor ON products(vendor_id, id);
CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES users(id),
  total INTEGER NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS order_items(id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id),
  product_id INTEGER NOT NULL REFERENCES products(id), vendor_id INTEGER NOT NULL,
  qty INTEGER NOT NULL CHECK(qty>0), price INTEGER NOT NULL, cost INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT);
INSERT OR IGNORE INTO settings VALUES('commission','8');
`);

// The single admin is created from environment variables.
if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD &&
    !db.prepare("SELECT 1 FROM users WHERE role='admin'").get()) {
  db.prepare("INSERT INTO users(role,name,email,pw,approved) VALUES('admin','Admin',?,?,1)")
    .run(process.env.ADMIN_EMAIL.toLowerCase(), bcrypt.hashSync(process.env.ADMIN_PASSWORD, 10));
}

const app = express();
app.use(cors({ origin: process.env.CORS_ORIGIN || false }));
app.use(express.json({ limit: '5mb' }));

const tok = u => jwt.sign({ id: u.id, role: u.role, name: u.name }, SECRET, { expiresIn: '7d' });
const A = (...roles) => (req, res, next) => {
  try { req.u = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), SECRET); }
  catch { return res.status(401).json({ error: 'Login required' }); }
  if (roles.length && !roles.includes(req.u.role)) return res.status(403).json({ error: 'Not allowed' });
  const r = db.prepare('SELECT approved FROM users WHERE id=?').get(req.u.id);
  if (!r || !r.approved) return res.status(403).json({ error: 'Account not approved' });
  next();
};
const price = (c, m) => Math.round(c * (1 + m / 100));
const catId = n => { n = String(n).trim(); db.prepare('INSERT OR IGNORE INTO categories(name) VALUES(?)').run(n);
  return db.prepare('SELECT id FROM categories WHERE name=?').get(n).id; };
const chk = p => {
  const c = +p.cost, m = +p.margin, s = +p.stock;
  if (!String(p.name || '').trim()) return 'name missing';
  if (!String(p.category || '').trim()) return 'category missing';
  if (!Number.isInteger(c) || c <= 0) return 'invalid cost';
  if (!Number.isInteger(m) || m < 10 || m > 50) return 'margin must be 10-50';
  if (!Number.isInteger(s) || s < 0) return 'invalid stock';
  return '';
};

// ---------- Auth ----------
app.post('/api/auth/register', (req, res) => {
  const { role, name, email, password } = req.body || {};
  if (!['customer', 'vendor'].includes(role)) return res.status(400).json({ error: 'role must be customer or vendor' });
  if (!name || !/^\S+@\S+$/.test(email || '') || String(password || '').length < 8)
    return res.status(400).json({ error: 'name, valid email and 8+ char password required' });
  try {
    db.prepare('INSERT INTO users(role,name,email,pw,approved) VALUES(?,?,?,?,?)')
      .run(role, String(name).trim(), email.toLowerCase(), bcrypt.hashSync(password, 10), role === 'customer' ? 1 : 0);
    res.json({ ok: true, message: role === 'vendor' ? 'Awaiting admin approval' : 'Registered' });
  } catch { res.status(409).json({ error: 'Email already registered' }); }
});
app.post('/api/auth/login', (req, res) => {
  const { role, email, password } = req.body || {};
  const u = db.prepare('SELECT * FROM users WHERE email=? AND role=?').get(String(email || '').toLowerCase(), role);
  if (!u || !bcrypt.compareSync(String(password || ''), u.pw)) return res.status(401).json({ error: 'Invalid credentials' });
  if (!u.approved) return res.status(403).json({ error: 'Account awaiting approval' });
  res.json({ token: tok(u), user: { id: u.id, role: u.role, name: u.name } });
});

// ---------- Categories (admin + vendors create, admin deletes) ----------
app.get('/api/categories', (q, r) => r.json(db.prepare('SELECT * FROM categories ORDER BY name').all()));
app.post('/api/categories', A('admin', 'vendor'), (req, res) => {
  const n = String(req.body.name || '').trim();
  if (!n) return res.status(400).json({ error: 'name required' });
  res.json({ id: catId(n) });
});
app.delete('/api/categories/:id', A('admin'), (req, res) => {
  try { db.prepare('DELETE FROM categories WHERE id=?').run(req.params.id); res.json({ ok: true }); }
  catch { res.status(409).json({ error: 'Category has products' }); }
});

// ---------- Products ----------
app.get('/api/products', (req, res) => {   // public, paginated
  const l = Math.min(+req.query.limit || 24, 100), off = ((+req.query.page || 1) - 1) * l;
  const w = ["p.status='approved'", 'u.approved=1', 'p.stock>0'], a = [];
  if (req.query.category) { w.push('p.category_id=?'); a.push(+req.query.category); }
  if (req.query.q) { w.push('p.name LIKE ?'); a.push('%' + req.query.q + '%'); }
  res.json(db.prepare(`SELECT p.id,p.name,p.icon,p.price,p.stock,c.name category,u.name vendor FROM products p
    JOIN categories c ON c.id=p.category_id JOIN users u ON u.id=p.vendor_id
    WHERE ${w.join(' AND ')} ORDER BY p.id DESC LIMIT ? OFFSET ?`).all(...a, l, off));
});
const ins = db.prepare('INSERT INTO products(vendor_id,category_id,name,icon,cost,margin,price,stock,status) VALUES(?,?,?,?,?,?,?,?,?)');
const add = (u, p) => ins.run(u.id, catId(p.category), String(p.name).trim(), p.icon || '📦', +p.cost, +p.margin,
  price(+p.cost, +p.margin), +p.stock, u.role === 'admin' ? 'approved' : 'pending');
app.post('/api/products', A('admin', 'vendor'), (req, res) => {
  const e = chk(req.body); if (e) return res.status(400).json({ error: e });
  add(req.u, req.body); res.json({ ok: true });
});
app.post('/api/products/bulk', A('admin', 'vendor'), (req, res) => {   // up to 5000 rows per request
  const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
  if (!rows.length || rows.length > 5000) return res.status(400).json({ error: 'Send 1-5000 rows' });
  const bad = []; let ok = 0;
  db.transaction(() => rows.forEach((p, i) => { const e = chk(p || {}); if (e) bad.push({ row: i + 1, error: e }); else { add(req.u, p); ok++; } }))();
  res.json({ imported: ok, rejected: bad.length, errors: bad.slice(0, 50) });
});
app.get('/api/my/products', A('admin', 'vendor'), (req, res) => {
  const l = Math.min(+req.query.limit || 50, 200), off = ((+req.query.page || 1) - 1) * l;
  res.json(db.prepare('SELECT * FROM products WHERE vendor_id=? ORDER BY id DESC LIMIT ? OFFSET ?').all(req.u.id, l, off));
});

// ---------- Admin ----------
app.get('/api/admin/products', A('admin'), (req, res) => {
  const l = Math.min(+req.query.limit || 100, 200), off = ((+req.query.page || 1) - 1) * l;
  res.json(db.prepare(`SELECT p.*,u.name vendor FROM products p JOIN users u ON u.id=p.vendor_id
    WHERE (?='' OR p.status=?) ORDER BY p.id DESC LIMIT ? OFFSET ?`).all(req.query.status || '', req.query.status || '', l, off));
});
app.patch('/api/admin/products/:id', A('admin'), (req, res) => {
  if (!['approved', 'rejected', 'pending'].includes(req.body.status)) return res.status(400).json({ error: 'bad status' });
  db.prepare('UPDATE products SET status=? WHERE id=?').run(req.body.status, req.params.id); res.json({ ok: true });
});
app.post('/api/admin/products/approve-all', A('admin'), (q, res) =>
  res.json({ approved: db.prepare("UPDATE products SET status='approved' WHERE status='pending'").run().changes }));
app.get('/api/admin/vendors', A('admin'), (q, res) =>
  res.json(db.prepare("SELECT id,name,email,approved,created_at FROM users WHERE role='vendor' ORDER BY id DESC").all()));
app.patch('/api/admin/vendors/:id', A('admin'), (req, res) => {
  db.prepare("UPDATE users SET approved=? WHERE id=? AND role='vendor'").run(req.body.approved ? 1 : 0, req.params.id); res.json({ ok: true });
});
app.put('/api/admin/commission', A('admin'), (req, res) => {
  const c = +req.body.percent; if (!(c >= 0 && c <= 30)) return res.status(400).json({ error: '0-30 only' });
  db.prepare("UPDATE settings SET v=? WHERE k='commission'").run(String(c)); res.json({ ok: true });
});
app.get('/api/admin/stats', A('admin'), (q, res) => {
  const c = +db.prepare("SELECT v FROM settings WHERE k='commission'").get().v;
  const s = db.prepare('SELECT COALESCE(SUM(qty*price),0) sales, COUNT(*) items FROM order_items').get();
  res.json({ commission_percent: c, sales: s.sales, commission_earned: Math.round(s.sales * c / 100),
    vendors: db.prepare("SELECT COUNT(*) n FROM users WHERE role='vendor'").get().n,
    customers: db.prepare("SELECT COUNT(*) n FROM users WHERE role='customer'").get().n,
    products: db.prepare('SELECT COUNT(*) n FROM products').get().n });
});

// ---------- Orders (stock is decremented atomically; prices come from the database) ----------
app.post('/api/orders', A('customer'), (req, res) => {
  const items = req.body.items;
  if (!Array.isArray(items) || !items.length || items.length > 50) return res.status(400).json({ error: '1-50 items' });
  try {
    res.json(db.transaction(() => {
      const o = db.prepare('INSERT INTO orders(customer_id,total) VALUES(?,0)').run(req.u.id).lastInsertRowid; let total = 0;
      for (const it of items) {
        const q = +it.qty;
        const p = db.prepare("SELECT p.* FROM products p JOIN users u ON u.id=p.vendor_id WHERE p.id=? AND p.status='approved' AND u.approved=1").get(it.product_id);
        if (!p || !Number.isInteger(q) || q < 1) throw new Error('Invalid item');
        if (!db.prepare('UPDATE products SET stock=stock-? WHERE id=? AND stock>=?').run(q, p.id, q).changes) throw new Error(p.name + ' is out of stock');
        db.prepare('INSERT INTO order_items(order_id,product_id,vendor_id,qty,price,cost) VALUES(?,?,?,?,?,?)').run(o, p.id, p.vendor_id, q, p.price, p.cost);
        total += p.price * q;
      }
      db.prepare('UPDATE orders SET total=? WHERE id=?').run(total, o);
      return { order_id: Number(o), total };
    })());
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/orders/me', A('customer'), (req, res) =>
  res.json(db.prepare('SELECT * FROM orders WHERE customer_id=? ORDER BY id DESC LIMIT 100').all(req.u.id)));
app.get('/api/vendor/orders', A('vendor'), (req, res) =>
  res.json(db.prepare('SELECT oi.*,p.name FROM order_items oi JOIN products p ON p.id=oi.product_id WHERE oi.vendor_id=? ORDER BY oi.id DESC LIMIT 100').all(req.u.id)));

app.use((e, q, res, n) => { console.error(e); res.status(500).json({ error: 'Server error' }); });
app.listen(process.env.PORT || 3000, () => console.log('BIG CART API running'));
