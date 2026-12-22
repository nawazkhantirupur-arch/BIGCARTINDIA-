// BIG CART INDIA API - one EdgeOne Cloud Function that serves every /api/* route.
import { createClient } from '@edgeone/makers-pg';
import { scrypt, randomBytes, timingSafeEqual, createHmac } from 'node:crypto';
import { promisify } from 'node:util';

const sc = promisify(scrypt);
const J = (o, s = 200) => Response.json(o, { status: s });
class Err extends Error { constructor(s, m) { super(m); this.s = s; } }
const ok = r => { if (r.error) throw new Err(400, r.error.message); return r.data; };
const b64 = b => Buffer.from(b).toString('base64url');

async function hash(pw) { const salt = randomBytes(16).toString('hex'); return salt + ':' + (await sc(pw, salt, 32)).toString('hex'); }
async function same(pw, stored) {
  const [salt, h] = String(stored).split(':'); if (!salt || !h) return false;
  const a = Buffer.from(h, 'hex'), b = await sc(pw, salt, 32); return a.length === b.length && timingSafeEqual(a, b);
}
function sign(p, secret) {
  if (!secret) throw new Err(500, 'Server not configured: set JWT_SECRET');
  const h = b64('{"alg":"HS256","typ":"JWT"}'), body = b64(JSON.stringify({ ...p, exp: Math.floor(Date.now() / 1000) + 7 * 86400 }));
  return h + '.' + body + '.' + createHmac('sha256', secret).update(h + '.' + body).digest('base64url');
}
function verify(t, secret) {
  const s = String(t).split('.'); if (s.length !== 3 || !secret) return null;
  const e = createHmac('sha256', secret).update(s[0] + '.' + s[1]).digest(), g = Buffer.from(s[2], 'base64url');
  if (e.length !== g.length || !timingSafeEqual(e, g)) return null;
  try { const p = JSON.parse(Buffer.from(s[1], 'base64url').toString()); return p.exp > Date.now() / 1000 ? p : null; } catch { return null; }
}
const chk = p => {
  const c = +p.cost, m = +p.margin, s = +p.stock;
  if (!String(p.name || '').trim()) return 'name missing';
  if (!String(p.category || '').trim()) return 'category missing';
  if (!Number.isInteger(c) || c <= 0) return 'invalid cost';
  if (!Number.isInteger(m) || m < 10 || m > 50) return 'margin must be 10-50';
  if (!Number.isInteger(s) || s < 0) return 'invalid stock';
  return '';
};

let seeded = false;   // the single admin comes from ADMIN_EMAIL / ADMIN_PASSWORD
async function seed(db, env) {
  if (seeded || !env.ADMIN_EMAIL || !env.ADMIN_PASSWORD) return;
  const a = ok(await db.from('users').select('id').eq('role', 'admin'));
  if (!a.length) await db.from('users').insert({ role: 'admin', name: 'Admin', email: env.ADMIN_EMAIL.toLowerCase(), pw: await hash(env.ADMIN_PASSWORD), approved: true });
  seeded = true;
}
async function who(request, env, db, roles) {
  const u = verify((request.headers.get('authorization') || '').replace('Bearer ', ''), env.JWT_SECRET);
  if (!u) throw new Err(401, 'Login required');
  if (!roles.includes(u.role)) throw new Err(403, 'Not allowed');
  const r = ok(await db.from('users').select('approved').eq('id', u.id));
  if (!r.length || !r[0].approved) throw new Err(403, 'Account not approved');
  return u;
}
async function importRows(db, u, rows) {
  if (!rows.length || rows.length > 5000) throw new Err(400, 'Send 1-5000 rows');
  const good = [], bad = [];
  rows.forEach((p, i) => { const e = chk(p || {}); if (e) bad.push({ row: i + 1, error: e });
    else good.push({ name: String(p.name).trim(), category: String(p.category).trim(), icon: p.icon || '📦', cost: +p.cost, margin: +p.margin, stock: +p.stock }); });
  let n = 0;
  for (let i = 0; i < good.length; i += 500) n += ok(await db.rpc('bc_import', { vid: u.id, adm: u.role === 'admin', rows: good.slice(i, i + 500) }));
  return { imported: n, rejected: bad.length, errors: bad.slice(0, 50) };
}

export async function onRequest({ request, env }) {
  try {
    const db = createClient(env.MY_PG_URL, env.MY_PG_SECRET_KEY);
    const url = new URL(request.url), q = url.searchParams, m = request.method;
    const seg = url.pathname.split('/').filter(Boolean).slice(1);
    const id = +(seg.find(x => /^\d+$/.test(x)) || 0);
    const key = m + ' /' + seg.map(x => /^\d+$/.test(x) ? ':id' : x).join('/');
    let body = {}; if (m !== 'GET' && m !== 'DELETE') { try { body = (await request.json()) || {}; } catch { body = {}; } }
    await seed(db, env);
    const page = () => { const l = Math.min(+q.get('limit') || 24, 200); return [l, ((+q.get('page') || 1) - 1) * l]; };

    switch (key) {
      case 'POST /auth/register': {
        const { role, name, email, password } = body;
        if (!['customer', 'vendor'].includes(role)) throw new Err(400, 'role must be customer or vendor');
        if (!name || !/^\S+@\S+$/.test(email || '') || String(password || '').length < 8) throw new Err(400, 'name, valid email and 8+ char password required');
        const r = await db.from('users').insert({ role, name: String(name).trim(), email: email.toLowerCase(), pw: await hash(String(password)), approved: role === 'customer' });
        if (r.error) throw new Err(409, 'Email already registered');
        return J({ ok: true, message: role === 'vendor' ? 'Awaiting admin approval' : 'Registered' });
      }
      case 'POST /auth/login': {
        const r = ok(await db.from('users').select('id,role,name,pw,approved').eq('email', String(body.email || '').toLowerCase()).eq('role', String(body.role || '')));
        const u = r[0];
        if (!u || !(await same(String(body.password || ''), u.pw))) throw new Err(401, 'Invalid credentials');
        if (!u.approved) throw new Err(403, 'Account awaiting approval');
        return J({ token: sign({ id: u.id, role: u.role, name: u.name }, env.JWT_SECRET), user: { id: u.id, role: u.role, name: u.name } });
      }
      case 'GET /categories': return J(ok(await db.from('categories').select('id,name').order('name')));
      case 'POST /categories': {
        await who(request, env, db, ['admin', 'vendor']);
        const n = String(body.name || '').trim(); if (!n) throw new Err(400, 'name required');
        return J({ id: ok(await db.rpc('bc_cat', { n })) });
      }
      case 'DELETE /categories/:id': {
        await who(request, env, db, ['admin']);
        const r = await db.from('categories').delete().eq('id', id);
        if (r.error) throw new Err(409, 'Category has products');
        return J({ ok: true });
      }
      case 'GET /products': {
        const [l, off] = page();
        return J(ok(await db.rpc('bc_list_products', { cat: q.get('category') ? +q.get('category') : null, q: q.get('q') || null, lim: Math.min(l, 100), off })));
      }
      case 'POST /products': {
        const u = await who(request, env, db, ['admin', 'vendor']);
        const e = chk(body); if (e) throw new Err(400, e);
        await importRows(db, u, [body]); return J({ ok: true });
      }
      case 'POST /products/bulk': {
        const u = await who(request, env, db, ['admin', 'vendor']);
        return J(await importRows(db, u, Array.isArray(body.rows) ? body.rows : []));
      }
      case 'GET /my/products': {
        const u = await who(request, env, db, ['admin', 'vendor']); const [l, off] = page();
        return J(ok(await db.from('products').select('id,name,icon,cost,margin,price,stock,status').eq('vendor_id', u.id).order('id', { ascending: false }).range(off, off + l - 1)));
      }
      case 'GET /admin/products': {
        await who(request, env, db, ['admin']); const [l, off] = page();
        return J(ok(await db.rpc('bc_admin_products', { st: q.get('status') || '', lim: l, off })));
      }
      case 'PATCH /admin/products/:id': {
        await who(request, env, db, ['admin']);
        if (!['approved', 'rejected', 'pending'].includes(body.status)) throw new Err(400, 'bad status');
        ok(await db.from('products').update({ status: body.status }).eq('id', id)); return J({ ok: true });
      }
      case 'POST /admin/products/approve-all': {
        await who(request, env, db, ['admin']); return J({ approved: ok(await db.rpc('bc_approve_all', {})) });
      }
      case 'GET /admin/vendors': {
        await who(request, env, db, ['admin']);
        return J(ok(await db.from('users').select('id,name,email,approved,created_at').eq('role', 'vendor').order('id', { ascending: false })));
      }
      case 'PATCH /admin/vendors/:id': {
        await who(request, env, db, ['admin']);
        ok(await db.from('users').update({ approved: !!body.approved }).eq('id', id).eq('role', 'vendor')); return J({ ok: true });
      }
      case 'PUT /admin/commission': {
        await who(request, env, db, ['admin']); const c = +body.percent;
        if (!(c >= 0 && c <= 30)) throw new Err(400, '0-30 only');
        ok(await db.from('settings').update({ v: String(c) }).eq('k', 'commission')); return J({ ok: true });
      }
      case 'GET /admin/stats': { await who(request, env, db, ['admin']); return J(ok(await db.rpc('bc_stats', {}))); }
      case 'POST /orders': {
        const u = await who(request, env, db, ['customer']); const items = body.items;
        if (!Array.isArray(items) || !items.length || items.length > 50) throw new Err(400, '1-50 items');
        return J(ok(await db.rpc('bc_place_order', { cid: u.id, items: items.map(i => ({ product_id: +i.product_id, qty: +i.qty })) })));
      }
      case 'GET /orders/me': {
        const u = await who(request, env, db, ['customer']);
        return J(ok(await db.from('orders').select('id,total,created_at').eq('customer_id', u.id).order('id', { ascending: false }).range(0, 99)));
      }
      case 'GET /vendor/orders': { const u = await who(request, env, db, ['vendor']); return J(ok(await db.rpc('bc_vendor_orders', { vid: u.id }))); }
      default: throw new Err(404, 'Not found');
    }
  } catch (e) {
    if (e instanceof Err) return J({ error: e.message }, e.s);
    console.error(e); return J({ error: 'Server error' }, 500);
  }
}
