// BIG CART INDIA API v3 - variants, up to 12 images per product, SKU/barcode. One EdgeOne Cloud Function for every /api/* route.
import { createClient } from '@edgeone/makers-pg';
import { scrypt, randomBytes, timingSafeEqual, createHmac } from 'node:crypto';
import { promisify } from 'node:util';

const sc = promisify(scrypt);
const J = (o, s = 200) => Response.json(o, { status: s });
class Err extends Error { constructor(s, m) { super(m); this.s = s; } }
const ok = r => { if (r.error) throw new Err(400, r.error.message); return r.data; };
const b64 = b => Buffer.from(b).toString('base64url');
const MAX_IMAGES = 12;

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

// ---- validation helpers ----
const chkV = v => {
  const c = +v.cost, m = +v.margin, s = +v.stock;
  if (!Number.isInteger(c) || c <= 0) return 'invalid cost';
  if (!Number.isInteger(m) || m < 10 || m > 50) return 'margin must be 10-50';
  if (!Number.isInteger(s) || s < 0) return 'invalid stock';
  return '';
};
// An image is either an https URL, or one of the caller's own uploaded files (admin: any uploaded file).
function imgOk(x, u) {
  x = String(x || ''); if (!x || x.length > 500) return false;
  if (/^https:\/\/[^\s"'<>]+$/.test(x)) return true;
  const m = x.match(/^\/api\/img\/[pd]\/(\d+)\/[a-z0-9]{8,40}\.jpg$/);
  return !!m && (u.role === 'admin' || +m[1] === u.id);
}
function cleanImages(list, u) {
  const a = Array.isArray(list) ? list.map(x => String(x || '').trim()).filter(Boolean) : [];
  if (a.length > MAX_IMAGES) return { e: 'maximum ' + MAX_IMAGES + ' images per product' };
  if (a.some(x => !imgOk(x, u))) return { e: 'invalid image (use an uploaded image or an https link)' };
  return { a: [...new Set(a)] };
}
function cleanExtra(v, u) {   // optional sku, barcode, image of one variant
  const sku = String(v.sku || '').trim(), barcode = String(v.barcode || '').trim(), image = String(v.image || '').trim();
  if (sku.length > 40 || !/^[\w\-. \/]*$/.test(sku)) return { e: 'invalid SKU (letters, digits, - _ . / , max 40)' };
  if (barcode.length > 32 || !/^[A-Za-z0-9\-]*$/.test(barcode)) return { e: 'invalid barcode (letters, digits, -, max 32)' };
  if (image && !imgOk(image, u)) return { e: 'invalid variant image' };
  return { x: { sku: sku || null, barcode: barcode || null, image: image || null } };
}
// Validates one product with its variants and returns a clean copy ({p}) or an error ({e}).
function cleanP(p, u) {
  const name = String(p.name || '').trim(), category = String(p.category || '').trim();
  if (!name) return { e: 'name missing' };
  if (!category) return { e: 'category missing' };
  if (name.length > 150 || category.length > 60) return { e: 'name or category too long' };
  const on = (Array.isArray(p.option_names) ? p.option_names : []).map(x => String(x).trim());
  if (on.length > 3 || on.some(x => !x || x.length > 30) || new Set(on.map(x => x.toLowerCase())).size !== on.length)
    return { e: 'up to 3 distinct option names (max 30 characters)' };
  const im = cleanImages(p.images, u); if (im.e) return { e: im.e };
  const vs = Array.isArray(p.variants) ? p.variants : [];
  if (!vs.length || vs.length > 100) return { e: '1-100 variants required' };
  if (!on.length && vs.length !== 1) return { e: 'several variants need option names' };
  const seen = new Set(), skus = new Set(), out = [];
  for (const v of vs) {
    const e = chkV(v || {}); if (e) return { e };
    const o = {};
    for (const n of on) { const x = String(((v.options || {})[n]) || '').trim(); if (!x || x.length > 40) return { e: 'missing value for ' + n }; o[n] = x; }
    const k = on.map(n => o[n].toLowerCase()).join('|'); if (seen.has(k)) return { e: 'duplicate variant' }; seen.add(k);
    const ex = cleanExtra(v, u); if (ex.e) return { e: ex.e };
    if (ex.x.sku) { const sk = ex.x.sku.toLowerCase(); if (skus.has(sk)) return { e: 'duplicate SKU ' + ex.x.sku }; skus.add(sk); }
    out.push({ options: o, label: on.map(n => o[n]).join(' / ') || 'Default', cost: +v.cost, margin: +v.margin, stock: +v.stock, ...ex.x });
  }
  return { p: { name, category, icon: Array.from(String(p.icon || '📦')).slice(0, 4).join(''), description: String(p.description || '').slice(0, 500), option_names: on, images: im.a, variants: out } };
}
async function importProducts(db, u, list) {
  if (!list.length) throw new Err(400, 'Send at least 1 product');
  const total = list.reduce((s, p) => s + (Array.isArray(p && p.variants) ? p.variants.length : 1), 0);
  if (total > 5000 || list.length > 2000) throw new Err(400, 'Too many rows in one request (max 5000 variants)');
  const good = [], bad = [];
  list.forEach((p, i) => { const r = cleanP(p || {}, u); if (r.e) bad.push({ row: i + 1, name: String((p && p.name) || ''), error: r.e }); else good.push(r.p); });
  let n = 0, nv = 0;
  for (let i = 0; i < good.length; i += 100) {
    const ch = good.slice(i, i + 100);
    n += ok(await db.rpc('bc_import', { vid: u.id, adm: u.role === 'admin', rows: ch }));
    nv += ch.reduce((s, p) => s + p.variants.length, 0);
  }
  return { imported: n, variants: nv, rejected: bad.length, errors: bad.slice(0, 50) };
}

// Indian mobile number: 10 digits starting with 6-9 (a leading +91, 91 or 0 is accepted and removed)
const cleanPhone = v => { const p = String(v || '').replace(/[\s\-()]/g, '').replace(/^(\+91|91|0)(?=\d{10}$)/, ''); return /^[6-9]\d{9}$/.test(p) ? p : ''; };
const isDup = e => !!e && (e.code === '23505' || /duplicate key|unique/i.test(String(e.message || '')));

// GSTIN: 15 characters; the pattern and the check character are both verified
const GST_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
function gstOk(g) {
  if (!GST_RE.test(g)) return false;
  const cs = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'; let sum = 0;
  for (let i = 0; i < 14; i++) { const p = cs.indexOf(g[i]) * (i % 2 ? 2 : 1); sum += Math.floor(p / 36) + (p % 36); }
  return cs[(36 - (sum % 36)) % 36] === g[14];
}
const PAN_RE = /^[A-Z]{3}[ABCFGHJLPT][A-Z]\d{4}[A-Z]$/;
// Seller profile. Registered sellers give a GSTIN. Small sellers who are allowed to sell without GST registration
// give their PAN, the GST enrolment ID issued on the GST portal, and a declaration.
function cleanProfile(b, needPhone) {
  const s = (k, n) => String(b[k] || '').trim().slice(0, n);
  const un = b.gst_status === 'unregistered';
  const a = { business_name: s('business_name', 120), addr_line1: s('addr_line1', 150), addr_line2: s('addr_line2', 150), city: s('city', 60), state: s('state', 60), pincode: s('pincode', 10), gst_status: un ? 'unregistered' : 'registered' };
  if (a.business_name.length < 2) return { e: 'Enter your business name' };
  if (!un) {
    const gstin = String(b.gstin || '').toUpperCase().replace(/[\s-]/g, '');
    if (!gstOk(gstin)) return { e: 'Enter a valid 15-character GSTIN' };
    a.gstin = gstin; a.pan = gstin.slice(2, 12); a.gst_enrolment = null;
  } else {
    const pan = String(b.pan || '').toUpperCase().replace(/\s/g, ''), enr = String(b.gst_enrolment || '').toUpperCase().replace(/[\s-]/g, '');
    if (!PAN_RE.test(pan)) return { e: 'Enter a valid PAN (for example ABCDE1234F)' };
    if (!/^[A-Z0-9]{6,20}$/.test(enr)) return { e: 'Enter your GST enrolment ID (issued on the GST portal)' };
    if (b.declaration !== true) return { e: 'Please tick the declaration' };
    a.gstin = null; a.pan = pan; a.gst_enrolment = enr;
  }
  if (a.addr_line1.length < 3) return { e: 'Enter the address (door number and street)' };
  if (!a.city || !a.state) return { e: 'Enter city and state' };
  if (!/^[1-9]\d{5}$/.test(a.pincode)) return { e: 'Enter a valid 6-digit PIN code' };
  let phone = '';
  if (needPhone) { phone = cleanPhone(b.phone); if (!phone) return { e: 'Enter a valid 10-digit Indian mobile number' }; }
  return { a: { ...a, profile_done: true }, phone };
}
async function needProfile(db, u) {   // sellers must finish the business profile before they list anything
  if (u.role !== 'vendor') return;
  const r = ok(await db.from('users').select('profile_done').eq('id', u.id));
  if (!r.length || !r[0].profile_done) throw new Err(403, 'Complete your business profile (business name, GST details and full address) before listing products.');
}

// ---- OTP through Twilio Verify (SMS) ----
// Needs these environment variables: TWILIO_API_KEY_SID (starts with SK), TWILIO_API_KEY_SECRET, TWILIO_VERIFY_SERVICE_SID (starts with VA).
const otpReady = env => !!(env.TWILIO_API_KEY_SID && env.TWILIO_API_KEY_SECRET && env.TWILIO_VERIFY_SERVICE_SID);
async function twilio(env, method, path, params) {
  const r = await fetch('https://verify.twilio.com/v2/Services/' + env.TWILIO_VERIFY_SERVICE_SID + path, {
    method,
    headers: { Authorization: 'Basic ' + Buffer.from(env.TWILIO_API_KEY_SID + ':' + env.TWILIO_API_KEY_SECRET).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params ? new URLSearchParams(params).toString() : undefined
  });
  let d = {}; try { d = await r.json(); } catch { }
  return { status: r.status, d };
}
async function sendOtp(env, phone) {
  if (!otpReady(env)) throw new Err(500, 'The OTP service is not set up yet. Please contact support.');
  let r; try { r = await twilio(env, 'POST', '/Verifications', { To: '+91' + phone, Channel: 'sms' }); } catch (e) { console.error('Twilio unreachable', e); throw new Err(502, 'Could not send the OTP right now. Please try again in a minute.'); }
  if (r.status >= 200 && r.status < 300) return;
  const code = r.d && r.d.code;
  console.error('Twilio send failed', r.status, code, r.d && r.d.message);
  if (r.status === 429 || code === 60203) throw new Err(429, 'Too many OTP requests for this number. Please wait a few minutes and try again.');
  if (code === 60200 || code === 21211 || code === 60205 || code === 21614) throw new Err(400, 'This mobile number cannot receive OTP messages. Please check the number.');
  if (code === 21608) throw new Err(502, 'The OTP service is still in Twilio trial mode and can message only verified numbers. Upgrade the Twilio account to message everyone.');
  throw new Err(502, 'Could not send the OTP right now. Please try again in a minute.');
}
async function checkOtp(env, phone, code) {
  if (!otpReady(env)) throw new Err(500, 'The OTP service is not set up yet. Please contact support.');
  if (!/^\d{4,10}$/.test(String(code || ''))) throw new Err(400, 'Enter the OTP that was sent to your mobile number');
  let r; try { r = await twilio(env, 'POST', '/VerificationCheck', { To: '+91' + phone, Code: String(code) }); } catch (e) { console.error('Twilio unreachable', e); throw new Err(502, 'Could not verify the OTP right now. Please try again.'); }
  if (r.status === 200 && r.d.status === 'approved') return;
  if (r.status === 200 || r.status === 404) throw new Err(400, 'Incorrect or expired OTP. Please try again or request a new OTP.');
  if (r.status === 429) throw new Err(429, 'Too many wrong attempts. Please request a new OTP.');
  console.error('Twilio check failed', r.status, r.d && r.d.code, r.d && r.d.message);
  throw new Err(502, 'Could not verify the OTP right now. Please try again.');
}
// at most 5 OTP messages per mobile number and 20 per network address in one hour (also protects your Twilio bill)
async function otpThrottle(db, request, phone, purpose) {
  const since = Date.now() - 3600e3;
  const recent = async (col, val, max) => {
    const r = await db.from('otp_sends').select('created_at').eq(col, val).order('id', { ascending: false }).range(0, max);
    if (r.error) { console.error('otp_sends failed', r.error); throw new Err(500, 'The OTP service tables are missing. Run add_otp.sql in the SQL editor.'); }
    return r.data.filter(x => new Date(x.created_at).getTime() > since).length;
  };
  if (await recent('phone', phone, 9) >= 5) throw new Err(429, 'Too many OTP requests for this number. Please try again after an hour.');
  const ip = (request.headers.get('x-forwarded-for') || request.headers.get('x-real-ip') || '').split(',')[0].trim();
  if (ip && await recent('ip', ip, 29) >= 20) throw new Err(429, 'Too many OTP requests from your network. Please try again later.');
  ok(await db.from('otp_sends').insert({ phone, ip: ip || null, purpose }));
}
async function userExists(db, col, val, role) {
  const r = await db.from('users').select('id').eq(col, val).eq('role', role);
  if (r.error) { console.error('lookup failed', r.error); throw new Err(500, 'The account tables are not ready. Run the setup SQL files listed on /api/health and try again.'); }
  return r.data.length > 0;
}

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
const optList = v => (Array.isArray(v) ? v : []).map(x => String(x).trim()).filter(Boolean).slice(0, 3);
async function ownProduct(db, u, pid) {
  const pr = ok(await db.from('products').select('vendor_id,option_names').eq('id', pid));
  if (!pr.length) throw new Err(404, 'Product not found');
  if (u.role !== 'admin' && pr[0].vendor_id !== u.id) throw new Err(403, 'Not your product');
  return pr[0];
}
async function ownVariant(db, u, vid) {
  const vr = ok(await db.from('variants').select('id,product_id').eq('id', vid));
  if (!vr.length) throw new Err(404, 'Variant not found');
  await ownProduct(db, u, vr[0].product_id); return vr[0];
}


// Public setup check: lists what is missing (no secrets are returned).
async function health(db, env) {
  const problems = [], checks = {};
  const probe = async (name, fn, fix) => {
    try { const r = await fn(); if (r && r.error) throw new Error(r.error.message); checks[name] = true; }
    catch (e) { checks[name] = false; problems.push({ what: name, error: String((e && e.message) || e).slice(0, 160), fix }); }
  };
  const SQL = 'Run fix_variants_images.sql once in the PostgreSQL SQL editor.';
  await probe('database connection', () => db.from('users').select('id').eq('id', 0), 'Bind the PostgreSQL database to this project (prefix MY_PG) and redeploy.');
  await probe('mobile number column', () => db.from('users').select('phone').eq('id', 0), 'Run add_mobile_and_vendor_profile.sql once in the PostgreSQL SQL editor.');
  await probe('vendor profile columns', () => db.from('users').select('business_name,gstin,gst_status,pan,gst_enrolment,addr_line1,addr_line2,city,state,pincode,profile_done').eq('id', 0), 'Run add_mobile_and_vendor_profile.sql once in the PostgreSQL SQL editor.');
  await probe('OTP tables', () => db.from('otp_sends').select('phone,ip,purpose,created_at').eq('id', 0), 'Run add_otp.sql once in the PostgreSQL SQL editor.');
  await probe('verified mobile column', () => db.from('users').select('phone_verified').eq('id', 0), 'Run add_otp.sql once in the PostgreSQL SQL editor.');
  await probe('OTP service (Twilio Verify)', async () => {
    if (!otpReady(env)) throw new Error('TWILIO_API_KEY_SID, TWILIO_API_KEY_SECRET or TWILIO_VERIFY_SERVICE_SID is missing');
    if (!/^SK/.test(env.TWILIO_API_KEY_SID)) throw new Error('TWILIO_API_KEY_SID must start with SK');
    if (!/^VA/.test(env.TWILIO_VERIFY_SERVICE_SID)) throw new Error('TWILIO_VERIFY_SERVICE_SID must start with VA');
    const r = await twilio(env, 'GET', '', null);
    if (r.status === 401) throw new Error('Twilio rejected the API key (wrong key SID or secret)');
    if (r.status === 404) throw new Error('Twilio Verify service not found (check TWILIO_VERIFY_SERVICE_SID)');
    if (r.status < 200 || r.status >= 300) throw new Error('Twilio answered with status ' + r.status);
  }, 'Check the Twilio values in Settings > Environment Variables, then redeploy.');
  if (env.TWILIO_ACCOUNT_SID && !/^AC/.test(env.TWILIO_ACCOUNT_SID)) problems.push({ what: 'TWILIO_ACCOUNT_SID', error: 'does not start with AC', fix: 'Use the Account SID shown on the Twilio console home page (it starts with AC). The API key SID (SK...) belongs only in TWILIO_API_KEY_SID.' });
  await probe('variants table', () => db.from('variants').select('id,product_id,label,options,sku,cost,margin,price,stock').eq('id', 0), SQL);
  await probe('variant barcode and image columns', () => db.from('variants').select('barcode,image').eq('id', 0), SQL);
  await probe('product images column', () => db.from('products').select('images,description,option_names').eq('id', 0), SQL);
  await probe('category option names', () => db.from('categories').select('option_names').eq('id', 0), SQL);
  await probe('list function', () => db.rpc('bc_list_products', { cat: null, q: null, lim: 1, off: 0 }), SQL);
  await probe('product function', () => db.rpc('bc_product', { pid: 0 }), SQL);
  await probe('import function', () => db.rpc('bc_import', { vid: 0, adm: false, rows: [] }), SQL);
  await probe('my products function', () => db.rpc('bc_my_products', { vid: 0, lim: 1, off: 0 }), SQL);
  await probe('JWT_SECRET', async () => { if (!env.JWT_SECRET || env.JWT_SECRET.length < 24) throw new Error('missing or too short'); }, 'Add JWT_SECRET (24+ random characters) in Settings > Environment Variables, then redeploy.');
  await probe('ADMIN_EMAIL and ADMIN_PASSWORD', async () => { if (!env.ADMIN_EMAIL || !env.ADMIN_PASSWORD) throw new Error('missing'); }, 'Add ADMIN_EMAIL and ADMIN_PASSWORD in Settings > Environment Variables, then redeploy.');
  let storage = 'none', blobError = '';
  try {
    const { getStore } = await import('@edgeone/pages-blob');
    const st = getStore('product-images'), k = 'health/' + Date.now();
    await st.set(k, 'ok'); const v = await st.get(k, { consistency: 'strong' }); await st.delete(k);
    if (v != null) storage = 'blob';
  } catch (e) { blobError = String((e && e.message) || e).slice(0, 120); }
  if (storage !== 'blob') {
    const r = await db.from('image_files').select('key').eq('key', 'x');
    if (!r.error) storage = 'database';
  }
  checks['image storage'] = storage !== 'none';
  if (storage === 'none') problems.push({ what: 'image storage', error: blobError || 'Blob not available', fix: SQL });
  return { ok: !problems.length, version: '3.1', image_storage: storage, blob_error: blobError, checks, problems };
}

export async function onRequest({ request, env }) {
  try {
    const db = createClient(env.MY_PG_URL, env.MY_PG_SECRET_KEY);
    // unwrap rpc results (the SDK may wrap them as [{fn: value}] or JSON text)
    const rawRpc = db.rpc.bind(db);
    db.rpc = async (fn, args) => {
      const r = await rawRpc(fn, args); if (r.error) return r;
      const js = v => { if (typeof v === 'string') { try { return JSON.parse(v); } catch { } } return v; };
      let d = js(r.data);
      if (Array.isArray(d) && d.length === 1 && d[0] && typeof d[0] === 'object' && fn in d[0]) d = js(d[0][fn]);
      else if (d && typeof d === 'object' && !Array.isArray(d) && Object.keys(d).length === 1 && fn in d) d = js(d[fn]);
      return { data: d, error: null };
    };
    const url = new URL(request.url), q = url.searchParams, m = request.method;
    const seg = url.pathname.split('/').filter(Boolean).slice(1);

    // ---- health check, image upload (raw JPEG body) and image serving ----
    if (seg[0] === 'health' && m === 'GET') return J(await health(db, env));
    if (seg[0] === 'upload' && m === 'POST') {
      const u = await who(request, env, db, ['admin', 'vendor']);
      const buf = Buffer.from(await request.arrayBuffer());
      if (buf.length < 200 || buf.length > 1500000) throw new Err(400, 'Image must be smaller than 1.5 MB');
      if (!(buf[0] === 0xFF && buf[1] === 0xD8)) throw new Err(400, 'Only JPEG images are accepted');
      const name = u.id + '/' + randomBytes(10).toString('hex') + '.jpg';
      try {   // first choice: EdgeOne Blob
        const { getStore } = await import('@edgeone/pages-blob');
        await getStore('product-images').set('p/' + name, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
        return J({ url: '/api/img/p/' + name });
      } catch (e) { console.error('Blob upload failed, using the database instead', e); }
      const r = await db.from('image_files').insert({ key: 'd/' + name, user_id: u.id, data: buf.toString('base64') });
      if (r.error) throw new Err(500, 'Image storage is not ready. Run fix_variants_images.sql in the SQL editor, then try again.');
      return J({ url: '/api/img/d/' + name });
    }
    if (seg[0] === 'img' && m === 'GET') {
      const k = seg.slice(1).join('/');
      if (!/^[pd]\/\d+\/[a-z0-9]{8,40}\.jpg$/.test(k)) throw new Err(404, 'Not found');
      let d = null;
      if (k[0] === 'p') {
        try {
          const { getStore } = await import('@edgeone/pages-blob'); const store = getStore('product-images');
          d = await store.get(k, { type: 'arrayBuffer' });
          if (!d) d = await store.get(k, { type: 'arrayBuffer', consistency: 'strong' });
        } catch (e) { console.error(e); }
      } else {
        const r = ok(await db.from('image_files').select('data').eq('key', k));
        if (r.length) d = Buffer.from(r[0].data, 'base64');
      }
      if (!d) throw new Err(404, 'Not found');
      return new Response(d, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable' } });
    }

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
        const phone = cleanPhone(body.phone);
        if (!phone) throw new Err(400, 'Enter a valid 10-digit Indian mobile number (it starts with 6, 7, 8 or 9)');
        // duplicates are checked first so that a valid OTP is not wasted
        if (await userExists(db, 'email', email.toLowerCase(), role)) throw new Err(409, 'Email already registered');
        if (await userExists(db, 'phone', phone, role)) throw new Err(409, 'This mobile number is already registered');
        await checkOtp(env, phone, body.otp);
        const r = await db.from('users').insert({ role, name: String(name).trim(), email: email.toLowerCase(), phone, phone_verified: true, pw: await hash(String(password)), approved: role === 'customer' });
        if (r.error) {
          const msg = String(r.error.message || '') + ' ' + String(r.error.details || '');
          if (isDup(r.error)) throw new Err(409, /phone/i.test(msg) ? 'This mobile number is already registered' : 'Email already registered');
          console.error('register failed', r.error);
          throw new Err(500, /phone/i.test(msg) ? 'Account storage is not ready. Run add_mobile_and_vendor_profile.sql and add_otp.sql in the SQL editor, then try again.' : 'Could not create the account. Please try again.');
        }
        return J({ ok: true, message: role === 'vendor' ? 'Awaiting admin approval' : 'Registered' });
      }
      case 'POST /auth/otp/send': {
        const role = body.role, purpose = body.purpose === 'reset' ? 'reset' : 'signup';
        if (!['customer', 'vendor'].includes(role)) throw new Err(400, 'role must be customer or vendor');
        const phone = cleanPhone(body.phone);
        if (!phone) throw new Err(400, 'Enter a valid 10-digit Indian mobile number (it starts with 6, 7, 8 or 9)');
        if (purpose === 'signup') {
          if (await userExists(db, 'phone', phone, role)) throw new Err(409, 'This mobile number is already registered. Please login.');
        } else {   // password reset: same answer whether or not the number exists, and no SMS is sent for unknown numbers
          const u = await db.from('users').select('id,phone_verified').eq('phone', phone).eq('role', role);
          if (u.error) throw new Err(500, 'The account tables are not ready. Run the setup SQL files listed on /api/health and try again.');
          if (!u.data.length || !u.data[0].phone_verified) return J({ ok: true, message: 'If this number belongs to a verified account, an OTP has been sent.' });
        }
        await otpThrottle(db, request, phone, purpose);
        await sendOtp(env, phone);
        return J({ ok: true, message: 'OTP sent to +91 ' + phone.slice(0, 2) + 'XXX XX' + phone.slice(7) });
      }
      case 'POST /auth/reset': {
        const role = body.role, pw = String(body.password || '');
        if (!['customer', 'vendor'].includes(role)) throw new Err(400, 'role must be customer or vendor');
        const phone = cleanPhone(body.phone);
        if (!phone) throw new Err(400, 'Enter a valid 10-digit Indian mobile number');
        if (pw.length < 8) throw new Err(400, 'The new password must have at least 8 characters');
        const u = await db.from('users').select('id,phone_verified').eq('phone', phone).eq('role', role);
        if (u.error) throw new Err(500, 'The account tables are not ready. Run the setup SQL files listed on /api/health and try again.');
        if (!u.data.length || !u.data[0].phone_verified) throw new Err(400, 'Incorrect or expired OTP. Please try again or request a new OTP.');
        await checkOtp(env, phone, body.otp);
        ok(await db.from('users').update({ pw: await hash(pw) }).eq('id', u.data[0].id));
        return J({ ok: true, message: 'Password changed' });
      }
      case 'POST /auth/login': {
        const r = ok(await db.from('users').select('id,role,name,pw,approved,profile_done').eq('email', String(body.email || '').toLowerCase()).eq('role', String(body.role || '')));
        const u = r[0];
        if (!u || !(await same(String(body.password || ''), u.pw))) throw new Err(401, 'Invalid credentials');
        if (!u.approved) throw new Err(403, 'Account awaiting approval');
        return J({ token: sign({ id: u.id, role: u.role, name: u.name }, env.JWT_SECRET), user: { id: u.id, role: u.role, name: u.name, profile_done: u.role !== 'vendor' || !!u.profile_done } });
      }
      case 'GET /categories': return J(ok(await db.from('categories').select('id,name,option_names').order('name')));
      case 'POST /categories': {
        await who(request, env, db, ['admin', 'vendor']);
        const n = String(body.name || '').trim(); if (!n) throw new Err(400, 'name required');
        const cid = ok(await db.rpc('bc_cat', { n }));
        const o = optList(body.options);
        if (o.length) ok(await db.from('categories').update({ option_names: o }).eq('id', cid));
        return J({ id: cid });
      }
      case 'PATCH /categories/:id': {
        await who(request, env, db, ['admin']);
        ok(await db.from('categories').update({ option_names: optList(body.options) }).eq('id', id)); return J({ ok: true });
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
      case 'GET /products/:id': {
        const d = ok(await db.rpc('bc_product', { pid: id }));
        if (!d) throw new Err(404, 'Product not found');
        return J(d);
      }
      case 'POST /products': {
        const u = await who(request, env, db, ['admin', 'vendor']); await needProfile(db, u);
        const r = cleanP(body, u); if (r.e) throw new Err(400, r.e);
        await importProducts(db, u, [body]); return J({ ok: true });
      }
      case 'POST /products/bulk': {
        const u = await who(request, env, db, ['admin', 'vendor']); await needProfile(db, u);
        return J(await importProducts(db, u, Array.isArray(body.products) ? body.products : []));
      }
      case 'PATCH /products/:id': {   // edit name, description or the image list (max 12)
        const u = await who(request, env, db, ['admin', 'vendor']); await ownProduct(db, u, id);
        const up = {};
        if (body.name !== undefined) { const n = String(body.name).trim(); if (!n || n.length > 150) throw new Err(400, 'invalid name'); up.name = n; }
        if (body.description !== undefined) up.description = String(body.description).slice(0, 500);
        if (body.images !== undefined) { const im = cleanImages(body.images, u); if (im.e) throw new Err(400, im.e); up.images = im.a; }
        if (!Object.keys(up).length) throw new Err(400, 'nothing to update');
        ok(await db.from('products').update(up).eq('id', id)); return J({ ok: true });
      }
      case 'POST /products/:id/variants': {
        const u = await who(request, env, db, ['admin', 'vendor']); await needProfile(db, u); const pr = await ownProduct(db, u, id);
        const on = pr.option_names || [];
        if (!on.length) throw new Err(400, 'This product has no variant options');
        const e = chkV(body); if (e) throw new Err(400, e);
        const ex = ok(await db.from('variants').select('options').eq('product_id', id));
        if (ex.length >= 100) throw new Err(400, 'Maximum 100 variants per product');
        const o = {}; for (const n of on) { const x = String(((body.options || {})[n]) || '').trim(); if (!x || x.length > 40) throw new Err(400, 'missing value for ' + n); o[n] = x; }
        if (ex.some(v => on.every(n => String((v.options || {})[n] || '').toLowerCase() === o[n].toLowerCase()))) throw new Err(409, 'This variant already exists');
        const xx = cleanExtra(body, u); if (xx.e) throw new Err(400, xx.e);
        ok(await db.from('variants').insert({ product_id: id, label: on.map(n => o[n]).join(' / '), options: o, cost: +body.cost, margin: +body.margin, stock: +body.stock, ...xx.x }));
        return J({ ok: true });
      }
      case 'GET /my/products': {
        const u = await who(request, env, db, ['admin', 'vendor']); const [l, off] = page();
        return J(ok(await db.rpc('bc_my_products', { vid: u.id, lim: Math.min(l, 50), off })));
      }
      case 'PATCH /variants/:id': {
        const u = await who(request, env, db, ['admin', 'vendor']); await ownVariant(db, u, id);
        const up = {};
        if (body.stock !== undefined) { const s = +body.stock; if (!Number.isInteger(s) || s < 0) throw new Err(400, 'invalid stock'); up.stock = s; }
        if (body.cost !== undefined) { const c = +body.cost; if (!Number.isInteger(c) || c <= 0) throw new Err(400, 'invalid cost'); up.cost = c; }
        if (body.margin !== undefined) { const g = +body.margin; if (!Number.isInteger(g) || g < 10 || g > 50) throw new Err(400, 'margin must be 10-50'); up.margin = g; }
        if (body.sku !== undefined || body.barcode !== undefined || body.image !== undefined) {
          const xx = cleanExtra(body, u); if (xx.e) throw new Err(400, xx.e);
          if (body.sku !== undefined) up.sku = xx.x.sku;
          if (body.barcode !== undefined) up.barcode = xx.x.barcode;
          if (body.image !== undefined) up.image = xx.x.image;
        }
        if (!Object.keys(up).length) throw new Err(400, 'nothing to update');
        ok(await db.from('variants').update(up).eq('id', id)); return J({ ok: true });
      }
      case 'DELETE /variants/:id': {
        const u = await who(request, env, db, ['admin', 'vendor']); const v = await ownVariant(db, u, id);
        if (ok(await db.from('variants').select('id').eq('product_id', v.product_id)).length <= 1) throw new Err(400, 'A product needs at least one variant');
        const r = await db.from('variants').delete().eq('id', id);
        if (r.error) throw new Err(409, 'This variant has orders. Set its stock to 0 instead.');
        return J({ ok: true });
      }
      case 'GET /me/profile': {
        const u = await who(request, env, db, ['vendor']);
        const r = ok(await db.from('users').select('name,phone,business_name,gstin,gst_status,pan,gst_enrolment,addr_line1,addr_line2,city,state,pincode,profile_done').eq('id', u.id));
        return J(r[0] || {});
      }
      case 'PUT /me/profile': {   // sellers add their GSTIN and full address after approval
        const u = await who(request, env, db, ['vendor']);
        const cur = ok(await db.from('users').select('phone').eq('id', u.id));
        const c = cleanProfile(body, !(cur[0] && cur[0].phone)); if (c.e) throw new Err(400, c.e);
        const up = { ...c.a }; if (c.phone) up.phone = c.phone;
        const r = await db.from('users').update(up).eq('id', u.id);
        if (r.error) {
          const msg = String(r.error.message || '') + ' ' + String(r.error.details || '');
          if (isDup(r.error)) throw new Err(409, /users_gstin|gstin/i.test(msg) ? 'This GSTIN is already registered with another seller account' : /users_pan/i.test(msg) ? 'This PAN is already registered with another seller account' : /users_enrol/i.test(msg) ? 'This GST enrolment ID is already registered with another seller account' : 'This mobile number is already registered');
          console.error('profile save failed', r.error);
          throw new Err(500, 'Could not save the profile. Run add_mobile_and_vendor_profile.sql in the SQL editor, then try again.');
        }
        return J({ ok: true });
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
        return J(ok(await db.from('users').select('id,name,email,phone,approved,created_at,business_name,gstin,addr_line1,addr_line2,city,state,pincode,profile_done,gst_status,pan,gst_enrolment,phone_verified').eq('role', 'vendor').order('id', { ascending: false })));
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
        return J(ok(await db.rpc('bc_place_order', { cid: u.id, items: items.map(i => ({ variant_id: +i.variant_id, qty: +i.qty })) })));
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
