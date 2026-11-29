// POS Restaurantes — servidor web multi-restaurante (Express + PostgreSQL)
import express from 'express';
import pg from 'pg';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import compression from 'compression';
import { seedDemo } from './seed-demo.js';
import { starter } from './starter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const SECRET = process.env.SESSION_SECRET || 'dev-secret-cambiar';
const PLATFORM_KEY = process.env.PLATFORM_KEY || '';
const AI_KEY = process.env.ANTHROPIC_API_KEY || '';
const AI_MODEL = process.env.AI_MODEL || 'claude-sonnet-5-5';
const PLATFORM_NAME = process.env.PLATFORM_NAME || 'POS Restaurantes';
const BRAND_COLOR = '#1f4d3f'; // un solo color para todos los restaurantes y la página

if (!process.env.DATABASE_URL) { console.error('Falta DATABASE_URL'); process.exit(1); }
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
  max: 10,
});

/* ---------- esquema ---------- */
async function migrate() {
  await pool.query(`
    create table if not exists restaurants(
      id serial primary key, slug text unique not null, name text not null,
      settings jsonb not null default '{}', menu jsonb not null default '{"cats":[],"items":[]}',
      inv jsonb not null default '{"insumos":[],"recetas":{}}',
      pin_admin text not null, pin_op text not null, active boolean not null default true,
      created_at timestamptz not null default now());
    create table if not exists orders(
      rid int not null references restaurants(id) on delete cascade, id text not null,
      data jsonb not null, status text, pay_day text, created_at bigint,
      updated_at timestamptz not null default now(), primary key(rid,id));
    create index if not exists orders_rid_created on orders(rid, created_at desc);
    create index if not exists orders_rid_status on orders(rid, status);
    create table if not exists cierres(
      rid int not null references restaurants(id) on delete cascade, day text not null,
      data jsonb not null, primary key(rid,day));
    alter table restaurants add column if not exists empresa jsonb not null default '{}';
    alter table restaurants add column if not exists empleados jsonb not null default '[]';
    alter table restaurants add column if not exists consec int not null default 0;
    create table if not exists turnos(
      rid int not null references restaurants(id) on delete cascade, id text not null, emp text not null,
      entrada bigint not null, salida bigint, data jsonb not null default '{}', primary key(rid,id));
    create index if not exists turnos_rid_entrada on turnos(rid, entrada desc);
    create table if not exists conteos(
      rid int not null references restaurants(id) on delete cascade, id text not null, data jsonb not null,
      estado text not null, created_at bigint not null, primary key(rid,id));
    create index if not exists conteos_rid_created on conteos(rid, created_at desc);
    create table if not exists documentos(
      rid int not null references restaurants(id) on delete cascade, id text not null, tipo text not null, fecha text not null,
      data jsonb not null, created_at bigint not null, primary key(rid,id));
    create index if not exists documentos_rid_fecha on documentos(rid, fecha);
  `);
}

/* ---------- seguridad ---------- */
const hashPin = pin => { const s = crypto.randomBytes(12).toString('hex'); return s + ':' + crypto.scryptSync(String(pin), s, 32).toString('hex'); };
const checkPin = (pin, stored) => {
  const [s, h] = String(stored).split(':'); if (!s || !h) return false;
  const a = crypto.scryptSync(String(pin), s, 32), b = Buffer.from(h, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
const b64 = s => Buffer.from(s).toString('base64url');
const sign = obj => { const p = b64(JSON.stringify(obj)); return p + '.' + crypto.createHmac('sha256', SECRET).update(p).digest('base64url'); };
const verify = tok => {
  if (!tok || !tok.includes('.')) return null;
  const [p, s] = tok.split('.');
  const exp = crypto.createHmac('sha256', SECRET).update(p).digest('base64url');
  if (s.length !== exp.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(exp))) return null;
  try { const o = JSON.parse(Buffer.from(p, 'base64url').toString()); return o.exp > Date.now() ? o : null; } catch { return null; }
};
const tries = new Map();
function limited(key, max = 8) {
  const now = Date.now(), t = (tries.get(key) || []).filter(x => now - x < 60000);
  t.push(now); tries.set(key, t); return t.length > max;
}

setInterval(() => { const now = Date.now(); for (const [k, t] of tries) if (!t.some(x => now - x < 60000)) tries.delete(k); }, 600000).unref();
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const RESERVED = new Set(['api', 'plataforma', 'registro', 'vendor', 'terminos', 'privacidad', 'manifest', 'sw.js', 'static', 'assets', 'favicon.ico', 'robots.txt']);
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/* ---------- tiempo real (SSE) ---------- */
const subs = new Map(); // rid -> Set(res)
function broadcast(rid, what) {
  for (const res of subs.get(rid) || []) res.write(`event: change\ndata: ${JSON.stringify({ what })}\n\n`);
}

/* ---------- app ---------- */
const app = express();
app.disable('x-powered-by');
app.use(compression({ filter: (req, res) => !['/api/events', '/api/ai'].includes(req.path) && compression.filter(req, res) }));
const jsonSmall = express.json({ limit: '2mb' }), jsonBig = express.json({ limit: '8mb' });
app.use((req, res, next) => (req.path === '/api/ia/leer' ? jsonBig : jsonSmall)(req, res, next));
app.use((req, res, next) => { res.set('X-Content-Type-Options', 'nosniff'); res.set('Referrer-Policy', 'same-origin'); next(); });

function auth(roles) {
  return (req, res, next) => {
    const h = req.headers.authorization || '';
    const tok = h.startsWith('Bearer ') ? h.slice(7) : req.query.t;
    const u = verify(tok);
    if (!u) return res.status(401).json({ error: 'sesion' });
    if (roles && !roles.includes(u.role)) return res.status(403).json({ error: 'permiso' });
    req.u = u; next();
  };
}
const wrap = fn => (req, res) => fn(req, res).catch(e => { console.error(e); res.status(500).json({ error: 'servidor' }); });
const publicSettings = s => { const { ...x } = s || {}; return x; };

app.get('/api/health', wrap(async (req, res) => { await pool.query('select 1'); res.json({ ok: true }); }));

app.get('/api/r/:slug', wrap(async (req, res) => {
  const r = await pool.query("select name, settings->>'color' as color from restaurants where slug=$1 and active", [req.params.slug]);
  if (!r.rowCount) return res.status(404).json({ error: 'no existe' });
  res.json({ name: r.rows[0].name, color: BRAND_COLOR, platform: PLATFORM_NAME });
}));
// búsqueda pública por nombre o código (para entrar desde la página de inicio)
const slugTxt = v => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');
app.get('/api/buscar', wrap(async (req, res) => {
  const q = slugTxt(req.query.q); if (q.length < 2) return res.json([]);
  const r = await pool.query('select slug, name from restaurants where active order by created_at');
  const hits = r.rows.filter(x => slugTxt(x.slug) === q || slugTxt(x.name) === q);
  const near = hits.length ? hits : r.rows.filter(x => slugTxt(x.name).includes(q) || slugTxt(x.slug).includes(q));
  res.json(near.slice(0, 8));
}));

app.post('/api/r/:slug/login', wrap(async (req, res) => {
  const { role, pin, emp } = req.body || {};
  if (!['admin', 'op'].includes(role)) return res.status(400).json({ error: 'rol' });
  if (limited(req.ip + '|' + req.params.slug)) return res.status(429).json({ error: 'Demasiados intentos, espera un minuto' });
  const r = await pool.query('select id,name,pin_admin,pin_op,empleados from restaurants where slug=$1 and active', [req.params.slug]);
  if (!r.rowCount) return res.status(404).json({ error: 'no existe' });
  const row = r.rows[0];
  if (role === 'op' && emp) { // acceso personal de un empleado
    const e = (row.empleados || []).find(x => x.id === emp && x.activo !== false);
    if (!e || !e.pinAccHash) return res.status(401).json({ error: 'Este empleado no tiene PIN de acceso. Pídeselo al administrador.' });
    if (!checkPin(pin, e.pinAccHash)) return res.status(401).json({ error: 'PIN incorrecto' });
    return res.json({ token: sign({ rid: row.id, slug: req.params.slug, role, emp: e.id, ename: e.name, exp: Date.now() + 16 * 36e5 }), role, name: row.name, emp: e.id, ename: e.name });
  }
  if (!checkPin(pin, role === 'admin' ? row.pin_admin : row.pin_op)) return res.status(401).json({ error: 'PIN incorrecto' });
  res.json({ token: sign({ rid: row.id, slug: req.params.slug, role, exp: Date.now() + 30 * 864e5 }), role, name: row.name });
}));

app.get('/api/state', auth(), wrap(async (req, res) => {
  const rid = req.u.rid;
  const [r, o, c] = await Promise.all([
    pool.query('select name,settings,menu,inv,empresa,empleados,consec from restaurants where id=$1', [rid]),
    pool.query(`select data from orders where rid=$1 and (status='abierta' or created_at > $2) order by created_at desc limit 3000`, [rid, Date.now() - 62 * 864e5]),
    pool.query('select data from cierres where rid=$1 order by day desc limit 120', [rid]),
  ]);
  const t = await pool.query('select id,emp,entrada,salida,data from turnos where rid=$1 and (salida is null or entrada > $2) order by entrada desc limit 5000', [rid, Date.now() - 62 * 864e5]);
  const dq = req.u.role === 'admin' ? await pool.query('select data from documentos where rid=$1 order by created_at desc limit 300', [rid]) : { rows: [] };
  const cq = await pool.query('select data from conteos where rid=$1 and (estado=\'pendiente\' or created_at > $2) order by created_at desc limit 200', [rid, Date.now() - 62 * 864e5]);
  if (!r.rowCount) return res.status(401).json({ error: 'sesion' });
  const x = r.rows[0];
  if (req.u.emp && !(x.empleados || []).some(e => e.id === req.u.emp && e.activo !== false)) return res.status(401).json({ error: 'sesion' });
  let inv = x.inv;
  if (req.u.role !== 'admin') inv = { insumos: (x.inv?.insumos || []).map(i => ({ id: i.id, name: i.name, unit: i.unit })), recetas: {}, movs: [] }; // conteo ciego: el equipo no ve existencias
  res.json({ settings: { ...publicSettings(x.settings), name: x.name }, menu: x.menu, inv, orders: o.rows.map(z => z.data), cierres: c.rows.map(z => z.data), role: req.u.role,
    empresa: x.empresa || {}, empleados: publicEmps(x.empleados), turnos: t.rows.map(turnoOut), aiOn: !!AI_KEY, documentos: dq.rows.map(z => z.data), me: req.u.emp ? { id: req.u.emp, name: req.u.ename } : null,
    conteos: req.u.role === 'admin' ? cq.rows.map(z => z.data) : cq.rows.map(z => z.data).filter(c => c.por && c.por.id === req.u.emp).map(({ items, ...c }) => c) });
}));

app.get('/api/events', auth(), (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders(); res.write('retry: 3000\n\n');
  const rid = req.u.rid; if (!subs.has(rid)) subs.set(rid, new Set()); subs.get(rid).add(res);
  const hb = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(hb); subs.get(rid)?.delete(res); });
});

app.put('/api/menu', auth(['admin']), wrap(async (req, res) => {
  const m = req.body; if (!m || !Array.isArray(m.items) || !Array.isArray(m.cats)) return res.status(400).json({ error: 'menu' });
  await pool.query('update restaurants set menu=$2 where id=$1', [req.u.rid, m]); broadcast(req.u.rid, 'menu'); res.json({ ok: true });
}));

app.put('/api/settings', auth(['admin']), wrap(async (req, res) => {
  const b = req.body || {};
  const s = {};
  if (b.mesas !== undefined) s.mesas = Math.max(0, Math.min(80, Number(b.mesas) || 0));
  for (const k of ['impo', 'tipPct', 'metaDia', 'horasMes', 'jornadaDia', 'rExtra', 'rNoct', 'rDom', 'noctIni', 'smmlv', 'auxTransp', 'arl', 'tarifaSimple', 'tarifaRenta', 'capPersona']) if (b[k] !== undefined && b[k] !== '') s[k] = Math.max(0, Number(b[k]) || 0);
  if (b.tribIva !== undefined) s.tribIva = b.tribIva === true || b.tribIva === 'true' || b.tribIva === 'on';
  if (b.exonerado !== undefined) s.exonerado = b.exonerado === true || b.exonerado === 'true' || b.exonerado === 'on';
  if (b.color !== undefined && /^#[0-9a-fA-F]{6}$/.test(b.color)) s.color = b.color;
  for (const k of ['prefijo', 'pie']) if (b[k] !== undefined) s[k] = String(b[k]).slice(0, k === 'pie' ? 200 : 10);
  const name = String(b.name || '').trim().slice(0, 80);
  const sets = ['settings=settings||$2']; const vals = [req.u.rid, s];
  if (name) { vals.push(name); sets.push('name=$' + vals.length); }
  if (b.pinAdmin) { if (!/^\d{4,8}$/.test(b.pinAdmin)) return res.status(400).json({ error: 'El PIN debe tener 4 a 8 dígitos' }); vals.push(hashPin(b.pinAdmin)); sets.push('pin_admin=$' + vals.length); }
  if (b.pinOp) { if (!/^\d{4,8}$/.test(b.pinOp)) return res.status(400).json({ error: 'El PIN debe tener 4 a 8 dígitos' }); vals.push(hashPin(b.pinOp)); sets.push('pin_op=$' + vals.length); }
  await pool.query(`update restaurants set ${sets.join(',')} where id=$1`, vals); broadcast(req.u.rid, 'settings'); res.json({ ok: true });
}));

app.put('/api/inventario', auth(['admin']), wrap(async (req, res) => {
  const v = req.body; if (!v || !Array.isArray(v.insumos)) return res.status(400).json({ error: 'inventario' });
  await pool.query("update restaurants set inv = coalesce(inv,'{}'::jsonb) || $2 where id=$1", [req.u.rid, { insumos: v.insumos, recetas: v.recetas || {} }]); broadcast(req.u.rid, 'inv'); res.json({ ok: true });
}));

app.put('/api/orders/:id', auth(), wrap(async (req, res) => {
  const id = req.params.id, o = req.body;
  if (!ID_RE.test(id) || !o || !Array.isArray(o.items)) return res.status(400).json({ error: 'pedido' });
  o.id = id; delete o.num; delete o.cost;
  const who = req.u.emp ? { id: req.u.emp, name: req.u.ename } : { id: req.u.role, name: req.u.role === 'admin' ? 'Administrador' : 'Operador' };
  if (o.mesero !== undefined && !ID_RE.test(String(o.mesero || 'x'))) delete o.mesero;
  const client = await pool.connect();
  try {
    await client.query('begin');
    const prev = await client.query('select data from orders where rid=$1 and id=$2 for update', [req.u.rid, id]);
    const old = prev.rows[0]?.data;
    if (old && old.status !== 'abierta' && req.u.role !== 'admin') { await client.query('rollback'); return res.status(403).json({ error: 'Solo el administrador puede modificar un pedido cerrado' }); }
    if (!old) o.createdAt = Number(o.createdAt) || Date.now();
    if (o.status === 'pagada' && (!old || old.status !== 'pagada')) {
      // descuento automático de inventario según recetas
      const r = await client.query('select inv from restaurants where id=$1 for update', [req.u.rid]);
      const inv = r.rows[0].inv || { insumos: [], recetas: {} }; let ch = false, cost = 0;
      for (const l of o.items) for (const rc of (inv.recetas || {})[l.pid] || []) {
        const i = inv.insumos.find(x => x.id === rc.iid);
        if (i) { i.stock = Math.round((Number(i.stock) - Number(rc.qty) * Number(l.qty)) * 1000) / 1000; cost += (Number(i.cost) || 0) * Number(rc.qty) * Number(l.qty); ch = true; }
      }
      o.cost = Math.round(cost);
      if (ch) await client.query('update restaurants set inv=$2 where id=$1', [req.u.rid, inv]);
      if (!o.num) { const c = await client.query('update restaurants set consec=consec+1 where id=$1 returning consec', [req.u.rid]); o.num = c.rows[0].consec; }
      o.cobradoPor = who; if (!o.mesero && req.u.emp) o.mesero = req.u.emp;
    } else if (old) { if (old.num) o.num = old.num; if (old.cost !== undefined) o.cost = old.cost; if (old.cobradoPor) o.cobradoPor = old.cobradoPor; }
    if (!old) { o.abiertoPor = who; if (!o.mesero && req.u.emp) o.mesero = req.u.emp; } else if (old.abiertoPor) o.abiertoPor = old.abiertoPor;
    if (o.status === 'anulada' && (!old || old.status !== 'anulada')) o.anuladoPor = who; else if (old && old.anuladoPor) o.anuladoPor = old.anuladoPor;
    await client.query(`insert into orders(rid,id,data,status,pay_day,created_at) values($1,$2,$3,$4,$5,$6)
      on conflict(rid,id) do update set data=$3,status=$4,pay_day=$5,updated_at=now()`,
      [req.u.rid, id, o, o.status || 'abierta', o.payDay || null, Number(o.createdAt) || Date.now()]);
    await client.query('commit');
  } catch (e) { await client.query('rollback').catch(() => {}); throw e; } finally { client.release(); }
  broadcast(req.u.rid, 'orders'); res.json({ ok: true, num: o.num || null, cost: o.cost ?? null });
}));

/* ---------- empleados y reloj ---------- */
const publicEmps = list => (Array.isArray(list) ? list : []).map(({ pinHash, pinAccHash, ...e }) => ({ ...e, hasPin: !!pinHash, hasAcc: !!pinAccHash }));
const turnoOut = r => ({ id: r.id, emp: r.emp, entrada: Number(r.entrada), salida: r.salida == null ? null : Number(r.salida), ...(r.data || {}) });
app.put('/api/empleados', auth(['admin']), wrap(async (req, res) => {
  const list = req.body; if (!Array.isArray(list) || list.length > 300) return res.status(400).json({ error: 'empleados' });
  const cur = await pool.query('select empleados from restaurants where id=$1', [req.u.rid]);
  const old = new Map((cur.rows[0]?.empleados || []).map(e => [e.id, e]));
  const out = [];
  for (const e of list) {
    if (!ID_RE.test(e.id || '') || !String(e.name || '').trim()) return res.status(400).json({ error: 'Cada empleado necesita nombre' });
    const x = { id: e.id, name: String(e.name).trim().slice(0, 80), doc: String(e.doc || '').slice(0, 20), cargo: String(e.cargo || '').slice(0, 40),
      tel: String(e.tel || '').slice(0, 20), tipo: e.tipo === 'mensual' ? 'mensual' : 'hora', valorHora: Math.max(0, Number(e.valorHora) || 0),
      salario: Math.max(0, Number(e.salario) || 0), activo: e.activo !== false, desde: String(e.desde || '').slice(0, 10), color: String(e.color || '').slice(0, 7) };
    if (e.pin) { if (!/^\d{4,8}$/.test(e.pin)) return res.status(400).json({ error: 'El PIN del empleado debe tener 4 a 8 dígitos' }); x.pinHash = hashPin(e.pin); }
    else if (old.get(e.id)?.pinHash) x.pinHash = old.get(e.id).pinHash;
    if (e.pinAcceso) { if (!/^\d{4,8}$/.test(e.pinAcceso)) return res.status(400).json({ error: 'El PIN de acceso debe tener 4 a 8 dígitos' }); if (e.pin && e.pin === e.pinAcceso) return res.status(400).json({ error: 'El PIN de acceso debe ser distinto al PIN del reloj' }); x.pinAccHash = hashPin(e.pinAcceso); }
    else if (e.quitarAcceso) delete x.pinAccHash; else if (old.get(e.id)?.pinAccHash) x.pinAccHash = old.get(e.id).pinAccHash;
    out.push(x);
  }
  await pool.query('update restaurants set empleados=$2 where id=$1', [req.u.rid, JSON.stringify(out)]);
  broadcast(req.u.rid, 'empleados'); res.json({ ok: true });
}));
async function reloj(rid, req, res) {
  const { emp, pin, nota } = req.body || {};
  if (limited('reloj|' + rid + '|' + emp)) return res.status(429).json({ error: 'Demasiados intentos, espera un minuto' });
  const r = await pool.query('select empleados from restaurants where id=$1', [rid]);
  const e = (r.rows[0]?.empleados || []).find(x => x.id === emp && x.activo !== false);
  if (!e) return res.status(404).json({ error: 'Empleado no encontrado' });
  if (!e.pinHash) return res.status(400).json({ error: 'Este empleado no tiene PIN. El administrador debe asignarlo en Empleados.' });
  if (!checkPin(pin, e.pinHash)) return res.status(403).json({ error: 'PIN incorrecto' });
  const now = Date.now(), want = req.body.accion;
  const open = await pool.query('select id,entrada,data from turnos where rid=$1 and emp=$2 and salida is null order by entrada desc limit 1', [rid, emp]);
  const t = open.rows[0], data = t ? (t.data || {}) : null, pausas = data ? (Array.isArray(data.pausas) ? data.pausas : []) : [];
  const enPausa = pausas.length && !pausas[pausas.length - 1].fin;
  let accion, horas = 0;
  if (!t) {
    if (want && want !== 'entrada') return res.status(409).json({ error: 'Primero debes marcar la entrada' });
    await pool.query('insert into turnos(rid,id,emp,entrada,data) values($1,$2,$3,$4,$5)', [rid, crypto.randomBytes(8).toString('hex'), emp, now, { nota: String(nota || '').slice(0, 120) }]);
    accion = 'entrada';
  } else if (want === 'descanso') {
    if (enPausa) return res.status(409).json({ error: 'Ya estás en descanso' });
    pausas.push({ ini: now, fin: null }); accion = 'descanso';
    await pool.query('update turnos set data=$3 where rid=$1 and id=$2', [rid, t.id, { ...data, pausas, manual: true }]);
  } else if (want === 'regreso') {
    if (!enPausa) return res.status(409).json({ error: 'No estás en descanso' });
    pausas[pausas.length - 1].fin = now; accion = 'regreso';
    await pool.query('update turnos set data=$3 where rid=$1 and id=$2', [rid, t.id, { ...data, pausas, manual: true }]);
  } else if (!want || want === 'salida') {
    if (enPausa) pausas[pausas.length - 1].fin = now;
    const pausaMs = pausas.reduce((s2, p) => s2 + ((p.fin || now) - p.ini), 0);
    await pool.query('update turnos set salida=$3, data=$4 where rid=$1 and id=$2', [rid, t.id, now, { ...data, pausas, manual: true }]);
    accion = 'salida'; horas = (now - Number(t.entrada) - pausaMs) / 36e5;
  } else return res.status(409).json({ error: 'Ya tienes un turno abierto' });
  broadcast(rid, 'turnos'); res.json({ ok: true, accion, name: e.name, at: now, horas: Math.round(horas * 100) / 100 });
}
app.post('/api/reloj', auth(), wrap((req, res) => reloj(req.u.rid, req, res)));
const ridOf = async slug => (await pool.query('select id, empleados from restaurants where slug=$1 and active', [slug])).rows[0];
app.post('/api/r/:slug/reloj', wrap(async (req, res) => { const r = await ridOf(req.params.slug); if (!r) return res.status(404).json({ error: 'no existe' }); if (limited('rjip|' + req.ip, 60)) return res.status(429).json({ error: 'Demasiados intentos, espera un minuto' }); return reloj(r.id, req, res); }));
app.get('/api/r/:slug/equipo', wrap(async (req, res) => {
  const r = await ridOf(req.params.slug); if (!r) return res.status(404).json({ error: 'no existe' });
  const t = await pool.query('select emp, entrada, data from turnos where rid=$1 and salida is null', [r.id]);
  const nombre = n => { const p = String(n || '').trim().split(/\s+/); return p[0] + (p[1] ? ' ' + p[1][0] + '.' : ''); };
  res.json((r.empleados || []).filter(e => e.activo !== false).map(e => { const o = t.rows.find(x => x.emp === e.id), pz = o && Array.isArray(o.data?.pausas) ? o.data.pausas : [], last = pz[pz.length - 1];
    return { id: e.id, name: nombre(e.name), cargo: e.cargo || '', color: e.color || '', reloj: !!e.pinHash, acceso: !!e.pinAccHash, estado: !o ? 'fuera' : last && !last.fin ? 'descanso' : 'dentro', desde: !o ? null : last && !last.fin ? last.ini : Number(o.entrada) }; }));
}));

app.put('/api/turnos/:id', auth(['admin']), wrap(async (req, res) => {
  const b = req.body || {}, id = req.params.id; if (!ID_RE.test(id)) return res.status(400).json({ error: 'turno' });
  const ent = Number(b.entrada), sal = b.salida == null || b.salida === '' ? null : Number(b.salida);
  if (!ent || (sal !== null && sal <= ent)) return res.status(400).json({ error: 'La salida debe ser posterior a la entrada' });
  if (b.nuevo) {
    if (!ID_RE.test(b.emp || '')) return res.status(400).json({ error: 'empleado' });
    await pool.query('insert into turnos(rid,id,emp,entrada,salida,data) values($1,$2,$3,$4,$5,$6)', [req.u.rid, id, b.emp, ent, sal, { nota: String(b.nota || '').slice(0, 120), manual: true }]);
  } else {
    await pool.query("update turnos set entrada=$3, salida=$4, data=data||$5 where rid=$1 and id=$2", [req.u.rid, id, ent, sal, { nota: String(b.nota || '').slice(0, 120), editado: Date.now() }]);
  }
  broadcast(req.u.rid, 'turnos'); res.json({ ok: true });
}));
app.delete('/api/turnos/:id', auth(['admin']), wrap(async (req, res) => {
  await pool.query('delete from turnos where rid=$1 and id=$2', [req.u.rid, req.params.id]); broadcast(req.u.rid, 'turnos'); res.json({ ok: true });
}));

/* ---------- compras de inventario (atómico) ---------- */
app.post('/api/inventario/compra', auth(), wrap(async (req, res) => {
  const { iid, qty, total, proveedor, nota } = req.body || {}; const q = Number(qty), t = Math.max(0, Number(total) || 0);
  if (!q || q <= 0) return res.status(400).json({ error: 'Cantidad inválida' });
  const client = await pool.connect();
  try {
    await client.query('begin');
    const r = await client.query('select inv from restaurants where id=$1 for update', [req.u.rid]);
    const inv = r.rows[0].inv || { insumos: [], recetas: {} }; const i = inv.insumos.find(x => x.id === iid);
    if (!i) { await client.query('rollback'); return res.status(404).json({ error: 'Insumo no encontrado' }); }
    const st = Math.max(0, Number(i.stock) || 0), oldCost = Number(i.cost) || 0, unit = t ? t / q : oldCost;
    i.cost = Math.round(((st * oldCost + q * unit) / (st + q || 1)) * 100) / 100; // costo promedio ponderado
    i.stock = Math.round((Number(i.stock) + q) * 1000) / 1000;
    inv.movs = [{ t: Date.now(), tipo: 'compra', iid, insumo: i.name, qty: q, total: t, proveedor: String(proveedor || '').slice(0, 80), nota: String(nota || '').slice(0, 120), por: req.u.emp ? req.u.ename : (req.u.role === 'admin' ? 'Administrador' : 'Operador') }, ...(inv.movs || [])].slice(0, 3000);
    await client.query('update restaurants set inv=$2 where id=$1', [req.u.rid, inv]);
    await client.query('commit');
  } catch (e) { await client.query('rollback').catch(() => {}); throw e; } finally { client.release(); }
  broadcast(req.u.rid, 'inv'); res.json({ ok: true });
}));

/* ---------- documentos de compra y gasto (libro de compras) ---------- */
const CAT_GASTO = ['Arriendo', 'Servicios públicos', 'Internet y telefonía', 'Mantenimiento y reparaciones', 'Aseo y desechables', 'Publicidad', 'Transporte y domicilios', 'Honorarios', 'Impuestos y tasas', 'Comisiones bancarias', 'Otros gastos'];
const normTxt = t => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
app.post('/api/documentos', auth(), wrap(async (req, res) => {
  const b = req.body || {}, tipo = b.tipo === 'gasto' ? 'gasto' : 'compra';
  if (tipo === 'gasto' && req.u.role !== 'admin') return res.status(403).json({ error: 'Solo el administrador registra gastos' });
  const fecha = DAY_RE.test(b.fecha || '') ? b.fecha : new Date(Date.now() - 5 * 36e5).toISOString().slice(0, 10);
  const lineas = (Array.isArray(b.lineas) ? b.lineas : []).slice(0, 300).map(l => ({ desc: String(l.desc || '').slice(0, 160), qty: Number(l.qty) || 0, unidad: String(l.unidad || '').slice(0, 12),
    total: Math.round(Number(l.total) || 0), iva: Math.round(Number(l.iva) || 0), iid: l.iid ? String(l.iid) : null, qtyIns: Number(l.qtyIns) || 0, categoria: l.categoria && CAT_GASTO.includes(l.categoria) ? l.categoria : null }));
  if (!lineas.length) return res.status(400).json({ error: 'El documento no tiene líneas' });
  const prov = { nombre: String(b.proveedor?.nombre || '').slice(0, 120), nit: String(b.proveedor?.nit || '').replace(/[^0-9-]/g, '').slice(0, 15) };
  const numero = String(b.numero || '').slice(0, 40);
  const por = req.u.emp ? req.u.ename : (req.u.role === 'admin' ? 'Administrador' : 'Operador');
  const client = await pool.connect();
  try {
    await client.query('begin');
    if (numero && prov.nit) {
      const d = await client.query("select 1 from documentos where rid=$1 and data->>'numero'=$2 and data->'proveedor'->>'nit'=$3", [req.u.rid, numero, prov.nit]);
      if (d.rowCount) { await client.query('rollback'); return res.status(409).json({ error: 'Esta factura del proveedor ya fue registrada' }); }
    }
    const r = await client.query('select inv from restaurants where id=$1 for update', [req.u.rid]);
    const inv = r.rows[0].inv || { insumos: [], recetas: {} }; inv.movs = inv.movs || []; inv.mapas = inv.mapas || {};
    const t = Date.now(), movs = [];
    for (const l of lineas) {
      if (l.desc) inv.mapas[normTxt(l.desc)] = l.iid ? { iid: l.iid, f: l.qty ? l.qtyIns / l.qty : 1 } : l.categoria ? { cat: l.categoria } : { no: true };
      const i = l.iid && inv.insumos.find(x => x.id === l.iid); if (!i || !(l.qtyIns > 0)) continue;
      const unit = l.total / l.qtyIns, s0 = Math.max(0, Number(i.stock) || 0);
      i.cost = Math.round(((s0 * (Number(i.cost) || unit) + l.qtyIns * unit) / (s0 + l.qtyIns)) * 100) / 100;
      i.stock = Math.round((Number(i.stock) + l.qtyIns) * 1000) / 1000;
      movs.push({ t, tipo: 'compra', iid: i.id, insumo: i.name, qty: l.qtyIns, total: l.total, proveedor: prov.nombre, nota: numero ? 'Factura ' + numero : '', por });
    }
    const keys = Object.keys(inv.mapas); if (keys.length > 800) for (const k of keys.slice(0, keys.length - 800)) delete inv.mapas[k];
    inv.movs = [...movs, ...inv.movs].slice(0, 3000);
    await client.query('update restaurants set inv=$2 where id=$1', [req.u.rid, inv]);
    const id = crypto.randomBytes(8).toString('hex');
    const subtotal = lineas.reduce((x, l) => x + l.total, 0), iva = Math.round(Number(b.iva) || lineas.reduce((x, l) => x + l.iva, 0));
    const doc = { id, tipo, fecha, numero, proveedor: prov, lineas, subtotal, iva, total: Math.round(Number(b.total) || subtotal + iva), origen: ['xml', 'foto', 'manual'].includes(b.origen) ? b.origen : 'manual', formaPago: String(b.formaPago || '').slice(0, 30), por, t };
    await client.query('insert into documentos(rid,id,tipo,fecha,data,created_at) values($1,$2,$3,$4,$5,$6)', [req.u.rid, id, tipo, fecha, doc, t]);
    await client.query('commit');
    broadcast(req.u.rid, 'inv'); res.json({ ok: true, id, insumosActualizados: movs.length });
  } catch (e) { await client.query('rollback').catch(() => {}); throw e; } finally { client.release(); }
}));
app.delete('/api/documentos/:id', auth(['admin']), wrap(async (req, res) => {
  await pool.query('delete from documentos where rid=$1 and id=$2', [req.u.rid, req.params.id]); broadcast(req.u.rid, 'inv'); res.json({ ok: true, nota: 'El inventario no se revierte automáticamente' });
}));
app.get('/api/documentos/mapas', auth(), wrap(async (req, res) => {
  const r = await pool.query("select inv->'mapas' m from restaurants where id=$1", [req.u.rid]); res.json(r.rows[0]?.m || {});
}));

/* ---------- IA: leer foto de factura o documento de identidad ---------- */
app.post('/api/ia/leer', auth(), wrap(async (req, res) => {
  if (!AI_KEY) return res.status(503).json({ error: 'La lectura con IA necesita ANTHROPIC_API_KEY en Render. Mientras tanto usa el archivo XML o registra a mano.' });
  if (limited('ia|' + req.u.rid, 12)) return res.status(429).json({ error: 'Demasiadas lecturas seguidas, espera un momento' });
  const { imagen, tipo, insumos } = req.body || {};
  const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(String(imagen || ''));
  if (!m) return res.status(400).json({ error: 'Imagen inválida' });
  const prompts = {
    factura: `Eres un auxiliar contable colombiano. Lee esta factura o cuenta de cobro de un proveedor y responde SOLO con JSON válido, sin texto adicional, con esta forma:
{"proveedor":{"nombre":"","nit":""},"numero":"","fecha":"AAAA-MM-DD","lineas":[{"desc":"","qty":0,"unidad":"","total":0,"iva":0,"iid":null,"qtyIns":0,"categoria":null}],"subtotal":0,"iva":0,"total":0}
Reglas: valores en pesos colombianos como números sin puntos. "total" de cada línea es el valor antes de IVA. Si una línea corresponde a uno de estos insumos del inventario, pon su "iid" y en "qtyIns" la cantidad convertida a la unidad del insumo (por ejemplo kg a g). Si no es inventario (servicios, arriendo, etc.) pon "categoria" con una de: ${CAT_GASTO.join(', ')}. Insumos: ${JSON.stringify((insumos || []).slice(0, 300))}`,
    cedula: 'Lee este documento de identidad o RUT colombiano y responde SOLO con JSON: {"nombre":"","tipoDoc":"CC|NIT|CE|PAS","numero":"","dv":"","direccion":"","email":"","telefono":""}. Deja vacío lo que no aparezca.',
  };
  const p = prompts[tipo]; if (!p) return res.status(400).json({ error: 'tipo' });
  const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': AI_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: AI_MODEL, max_tokens: 4000, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } }, { type: 'text', text: p }] }] }) });
  if (!r.ok) { console.error('IA leer', r.status, await r.text()); return res.status(502).json({ error: 'La IA no pudo leer el documento (' + r.status + ')' }); }
  const j = await r.json(); const txt = (j.content || []).map(c => c.text || '').join('');
  const js = txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1);
  try { res.json({ ok: true, datos: JSON.parse(js) }); } catch { res.status(502).json({ error: 'La IA no devolvió datos legibles, intenta con una foto más clara' }); }
}));

/* ---------- conteo físico de inventario (debe cuadrar) ---------- */
app.post('/api/inventario/conteo', auth(), wrap(async (req, res) => {
  const { items, modo, nota } = req.body || {};
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'Cuenta al menos un insumo' });
  const r = await pool.query('select inv from restaurants where id=$1', [req.u.rid]);
  const ins = r.rows[0]?.inv?.insumos || [];
  const det = [];
  for (const it of items) { const i = ins.find(x => x.id === it.iid); if (!i) continue; const c = Number(it.contado); if (!Number.isFinite(c) || c < 0) return res.status(400).json({ error: 'Cantidad inválida en ' + i.name });
    const teo = Math.round(Number(i.stock) * 1000) / 1000, dif = Math.round((c - teo) * 1000) / 1000;
    det.push({ iid: i.id, insumo: i.name, unidad: i.unit, contado: c, teorico: teo, dif, valor: Math.round(dif * (Number(i.cost) || 0)) }); }
  const malos = det.filter(x => x.dif !== 0);
  if (modo === 'verificar') return res.json({ ok: true, cuadra: !malos.length, revisar: malos.map(x => x.iid) }); // no revela cantidades esperadas
  const id = crypto.randomBytes(8).toString('hex'), por = req.u.emp ? { id: req.u.emp, name: req.u.ename } : { id: req.u.role, name: req.u.role === 'admin' ? 'Administrador' : 'Operador' };
  const c = { id, t: Date.now(), por, estado: malos.length ? 'pendiente' : 'cuadrado', items: det, faltantes: malos.filter(x => x.dif < 0).length, sobrantes: malos.filter(x => x.dif > 0).length,
    valorDif: malos.reduce((s, x) => s + x.valor, 0), nota: String(nota || '').slice(0, 200) };
  await pool.query('insert into conteos(rid,id,data,estado,created_at) values($1,$2,$3,$4,$5)', [req.u.rid, id, c, c.estado, c.t]);
  broadcast(req.u.rid, 'inv'); res.json({ ok: true, estado: c.estado, revisar: malos.map(x => x.iid) });
}));
app.post('/api/inventario/conteo/:id/resolver', auth(['admin']), wrap(async (req, res) => {
  const { accion, nota } = req.body || {}; if (!['ajustar', 'rechazar'].includes(accion)) return res.status(400).json({ error: 'acción' });
  const client = await pool.connect();
  try {
    await client.query('begin');
    const q = await client.query("select data from conteos where rid=$1 and id=$2 and estado='pendiente' for update", [req.u.rid, req.params.id]);
    if (!q.rowCount) { await client.query('rollback'); return res.status(404).json({ error: 'El conteo ya fue resuelto' }); }
    const c = q.rows[0].data;
    if (accion === 'ajustar') {
      const r = await client.query('select inv from restaurants where id=$1 for update', [req.u.rid]); const inv = r.rows[0].inv; const movs = [];
      for (const d of c.items.filter(x => x.dif !== 0)) { const i = inv.insumos.find(x => x.id === d.iid); if (!i) continue; i.stock = Math.round((Number(i.stock) + d.dif) * 1000) / 1000;
        movs.push({ t: Date.now(), tipo: 'ajuste', iid: i.id, insumo: i.name, qty: d.dif, total: d.valor, proveedor: '', nota: 'Ajuste por conteo de ' + c.por.name + (nota ? ' · ' + String(nota).slice(0, 100) : ''), por: 'Administrador' }); }
      inv.movs = [...movs, ...(inv.movs || [])].slice(0, 3000);
      await client.query('update restaurants set inv=$2 where id=$1', [req.u.rid, inv]);
    }
    c.estado = accion === 'ajustar' ? 'ajustado' : 'rechazado'; c.resuelto = { t: Date.now(), nota: String(nota || '').slice(0, 200) };
    await client.query('update conteos set data=$3, estado=$4 where rid=$1 and id=$2', [req.u.rid, req.params.id, c, c.estado]);
    await client.query('commit');
  } catch (e) { await client.query('rollback').catch(() => {}); throw e; } finally { client.release(); }
  broadcast(req.u.rid, 'inv'); res.json({ ok: true });
}));

/* ---------- datos de empresa ---------- */
app.put('/api/empresa', auth(['admin']), wrap(async (req, res) => {
  const b = req.body || {}, e = {};
  for (const [k, n] of [['razonSocial', 120], ['direccion', 120], ['telefono', 20], ['email', 120], ['ciudad', 60], ['regimen', 20], ['tipoPersona', 10]]) if (b[k] !== undefined) e[k] = String(b[k]).trim().slice(0, n);
  if (b.nit !== undefined) { const nit = String(b.nit).replace(/\D/g, ''); if (nit && !/^\d{5,10}$/.test(nit)) return res.status(400).json({ error: 'NIT inválido' }); e.nit = nit; e.dv = nit ? dvNit(nit) : ''; }
  await pool.query('update restaurants set empresa=empresa||$2 where id=$1', [req.u.rid, e]);
  broadcast(req.u.rid, 'settings'); res.json({ ok: true });
}));

/* ---------- consultas por rango (reportes) ---------- */
app.get('/api/rango', auth(['admin']), wrap(async (req, res) => {
  const { desde, hasta } = req.query;
  if (!DAY_RE.test(desde || '') || !DAY_RE.test(hasta || '') || desde > hasta) return res.status(400).json({ error: 'Rango de fechas inválido' });
  const [o, t, c] = await Promise.all([
    pool.query("select data from orders where rid=$1 and ((status='pagada' and pay_day between $2 and $3) or (status='anulada' and to_char(to_timestamp(created_at/1000) at time zone 'America/Bogota','YYYY-MM-DD') between $2 and $3)) order by created_at limit 50000", [req.u.rid, desde, hasta]),
    pool.query("select id,emp,entrada,salida,data from turnos where rid=$1 and to_char(to_timestamp(entrada/1000) at time zone 'America/Bogota','YYYY-MM-DD') between $2 and $3 order by entrada limit 20000", [req.u.rid, desde, hasta]),
    pool.query('select data from cierres where rid=$1 and day between $2 and $3 order by day', [req.u.rid, desde, hasta]),
  ]);
  const dq = await pool.query('select data from documentos where rid=$1 and fecha between $2 and $3 order by fecha', [req.u.rid, desde, hasta]);
  res.json({ orders: o.rows.map(z => z.data), turnos: t.rows.map(turnoOut), cierres: c.rows.map(z => z.data), documentos: dq.rows.map(z => z.data) });
}));

app.put('/api/cierres/:day', auth(['admin']), wrap(async (req, res) => {
  if (!DAY_RE.test(req.params.day)) return res.status(400).json({ error: 'día' });
  const c = { ...req.body, day: req.params.day };
  await pool.query('insert into cierres(rid,day,data) values($1,$2,$3) on conflict(rid,day) do update set data=$3', [req.u.rid, req.params.day, c]);
  broadcast(req.u.rid, 'cierres'); res.json({ ok: true });
}));

/* ---------- asistente IA (Claude API, streaming) ---------- */
app.post('/api/ai', auth(['admin']), wrap(async (req, res) => {
  if (!AI_KEY) return res.status(503).json({ error: 'Falta configurar ANTHROPIC_API_KEY en Render' });
  const { system, messages } = req.body || {};
  if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ error: 'mensajes' });
  if (limited('ai|' + req.u.rid)) return res.status(429).json({ error: 'Demasiadas consultas seguidas, espera un momento' });
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': AI_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: AI_MODEL, max_tokens: 2000, stream: true, system: String(system || '').slice(0, 400000), messages: messages.slice(-20) }),
  });
  if (!r.ok) { const t = await r.text(); console.error('IA', r.status, t); return res.status(502).json({ error: 'La IA no respondió (' + r.status + ')' }); }
  res.set({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  const dec = new TextDecoder(); let buf = '';
  for await (const chunk of r.body) {
    buf += dec.decode(chunk, { stream: true });
    let i; while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      try { const ev = JSON.parse(line.slice(5)); if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') res.write(ev.delta.text); } catch {}
    }
  }
  res.end();
}));

/* ---------- plataforma (dueño del SaaS) ---------- */
function platform(req, res, next) {
  const k = req.headers['x-platform-key'] || '';
  if (!PLATFORM_KEY || k.length !== PLATFORM_KEY.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(PLATFORM_KEY))) {
    limited('plat|' + req.ip); return res.status(401).json({ error: 'Clave de plataforma inválida' });
  }
  next();
}
app.get('/api/platform/restaurants', platform, wrap(async (req, res) => {
  const r = await pool.query(`select r.slug,r.name,r.active,r.created_at,r.empresa,
    (select count(*) from orders o where o.rid=r.id and o.status='pagada')::int as ventas,
    (select coalesce(sum((o.data->>'total')::numeric),0) from orders o where o.rid=r.id and o.status='pagada' and o.created_at > $1)::bigint as ventas_30d
    from restaurants r order by r.created_at`, [Date.now() - 30 * 864e5]);
  res.json(r.rows);
}));
app.post('/api/platform/restaurants', platform, wrap(async (req, res) => {
  const { slug, name, pinAdmin, pinOp, mesas } = req.body || {};
  if (!SLUG_RE.test(slug || '') || RESERVED.has(slug)) return res.status(400).json({ error: 'Código inválido: minúsculas, números y guiones (2-40)' });
  if (!name || !/^\d{4,8}$/.test(pinAdmin || '') || !/^\d{4,8}$/.test(pinOp || '')) return res.status(400).json({ error: 'Nombre y PINs de 4 a 8 dígitos son obligatorios' });
  try {
    const st = starter();
    await pool.query('insert into restaurants(slug,name,settings,pin_admin,pin_op,menu,inv) values($1,$2,$3,$4,$5,$6,$7)',
      [slug, String(name).slice(0, 80), { mesas: Number(mesas) || 8, impo: 8, tipPct: 10 }, hashPin(pinAdmin), hashPin(pinOp), st.menu, st.inv]);
  } catch (e) { if (e.code === '23505') return res.status(409).json({ error: 'Ese código ya existe' }); throw e; }
  res.json({ ok: true, url: '/' + slug });
}));
app.post('/api/platform/restaurants/:slug/pins', platform, wrap(async (req, res) => {
  const { pinAdmin, pinOp } = req.body || {};
  if ((pinAdmin && !/^\d{4,8}$/.test(pinAdmin)) || (pinOp && !/^\d{4,8}$/.test(pinOp)) || (!pinAdmin && !pinOp)) return res.status(400).json({ error: 'PINs de 4 a 8 dígitos' });
  if (pinAdmin && pinAdmin === pinOp) return res.status(400).json({ error: 'Los PIN deben ser distintos' });
  const r = await pool.query('update restaurants set pin_admin=coalesce($2,pin_admin), pin_op=coalesce($3,pin_op) where slug=$1', [req.params.slug, pinAdmin ? hashPin(pinAdmin) : null, pinOp ? hashPin(pinOp) : null]);
  if (!r.rowCount) return res.status(404).json({ error: 'no existe' });
  res.json({ ok: true });
}));
app.patch('/api/platform/restaurants/:slug', platform, wrap(async (req, res) => {
  await pool.query('update restaurants set active=$2 where slug=$1', [req.params.slug, !!req.body.active]); res.json({ ok: true });
}));

/* ---------- registro público de restaurantes ---------- */
// Dígito de verificación DIAN (NIT Colombia)
function dvNit(nit) {
  const w = [3, 7, 13, 17, 19, 23, 29, 37, 41, 43, 47, 53, 59, 67, 71];
  const d = String(nit).split('').reverse(); let sum = 0;
  d.forEach((c, i) => { sum += Number(c) * w[i]; });
  const r = sum % 11; return r > 1 ? 11 - r : r;
}
const regTries = new Map();
function regLimited(ip) { // máx. 5 registros por hora por IP
  const now = Date.now(), t = (regTries.get(ip) || []).filter(x => now - x < 3600000);
  t.push(now); regTries.set(ip, t); return t.length > 5;
}
app.get('/api/registro/disponible/:slug', wrap(async (req, res) => {
  const slug = String(req.params.slug || '').toLowerCase();
  if (!SLUG_RE.test(slug) || RESERVED.has(slug)) return res.json({ ok: false });
  const r = await pool.query('select 1 from restaurants where slug=$1', [slug]); res.json({ ok: !r.rowCount });
}));
app.post('/api/registro', wrap(async (req, res) => {
  const b = req.body || {};
  if (b.website) return res.status(400).json({ error: 'Solicitud inválida' }); // trampa anti-bots
  const slug = String(b.slug || '').trim().toLowerCase();
  const name = String(b.name || '').trim().slice(0, 80);
  const nit = String(b.nit || '').replace(/\D/g, '');
  const tipoPersona = b.tipoPersona === 'juridica' ? 'juridica' : 'natural';
  const regimen = ['simple', 'ordinario', 'no_responsable'].includes(b.regimen) ? b.regimen : 'no_responsable';
  const email = String(b.email || '').trim().slice(0, 120);
  const tel = String(b.telefono || '').replace(/[^\d+ ]/g, '').slice(0, 20);
  const ciudad = String(b.ciudad || '').trim().slice(0, 60);
  const razon = String(b.razonSocial || '').trim().slice(0, 120) || name;
  if (!name) return res.status(400).json({ error: 'Escribe el nombre del restaurante' });
  if (!SLUG_RE.test(slug) || RESERVED.has(slug)) return res.status(400).json({ error: 'Código inválido: minúsculas, números y guiones (2 a 40)' });
  if (!/^\d{5,10}$/.test(nit)) return res.status(400).json({ error: 'El NIT o cédula debe tener entre 5 y 10 dígitos (sin dígito de verificación)' });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Correo inválido' });
  if (!/^\d{4,8}$/.test(b.pinAdmin || '') || !/^\d{4,8}$/.test(b.pinOp || '')) return res.status(400).json({ error: 'Los PIN deben tener de 4 a 8 dígitos' });
  if (b.pinAdmin === b.pinOp) return res.status(400).json({ error: 'El PIN de administrador y el de operador deben ser distintos' });
  if (b.acepta !== true && b.acepta !== 'on') return res.status(400).json({ error: 'Debes aceptar los términos y la política de tratamiento de datos' });
  if (regLimited(req.ip)) return res.status(429).json({ error: 'Demasiados registros desde esta conexión. Intenta más tarde.' });
  const dup = await pool.query("select 1 from restaurants where empresa->>'nit'=$1", [nit]);
  if (dup.rowCount) return res.status(409).json({ error: 'Ya hay un restaurante registrado con ese NIT/cédula. Escríbenos si es un error.' });
  const empresa = { nit, dv: dvNit(nit), tipoPersona, regimen, razonSocial: razon, email, telefono: tel, ciudad, origen: 'registro', registradoEn: new Date().toISOString(), plan: 'prueba', aceptoTerminos: { fecha: new Date().toISOString(), version: LEGAL['{{FECHA_LEGAL}}'], ip: req.ip }, pruebaHasta: new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10) };
  const impo = regimen === 'no_responsable' ? 0 : 8;
  try {
    const st = starter();
    await pool.query('insert into restaurants(slug,name,settings,empresa,pin_admin,pin_op,menu,inv) values($1,$2,$3,$4,$5,$6,$7,$8)',
      [slug, name, { mesas: Math.max(1, Math.min(80, Number(b.mesas) || 8)), impo, tipPct: 10 }, empresa, hashPin(b.pinAdmin), hashPin(b.pinOp), st.menu, st.inv]);
  } catch (e) { if (e.code === '23505') return res.status(409).json({ error: 'Ese código ya está en uso, elige otro' }); throw e; }
  console.log('Nuevo restaurante registrado:', slug);
  res.json({ ok: true, url: '/' + slug, dv: empresa.dv });
}));

/* ---------- páginas ---------- */
const pub = path.join(__dirname, 'public');
const page = f => (req, res) => res.set('Cache-Control', 'no-cache').sendFile(path.join(pub, f));
const clean = v => String(v || '').replace(/[<>&"]/g, '');
const LEGAL = {
  '{{PLATFORM}}': clean(PLATFORM_NAME),
  '{{LEGAL_NAME}}': clean(process.env.LEGAL_NAME || PLATFORM_NAME),
  '{{LEGAL_ID}}': process.env.LEGAL_ID ? ', identificado con NIT ' + clean(process.env.LEGAL_ID) : '',
  '{{LEGAL_CONTACT}}': process.env.LEGAL_EMAIL ? `<a href="mailto:${clean(process.env.LEGAL_EMAIL)}">${clean(process.env.LEGAL_EMAIL)}</a>` : 'los canales de contacto publicados en este sitio',
  '{{FECHA_LEGAL}}': clean(process.env.LEGAL_DATE || '15 de noviembre de 2026'),
};
const tpl = f => (req, res) => {
  let h = fs.readFileSync(path.join(pub, f), 'utf8');
  for (const [k, v] of Object.entries(LEGAL)) h = h.replaceAll(k, v);
  res.set({ 'Cache-Control': 'no-cache', 'Content-Type': 'text/html; charset=utf-8' }).send(h);
};
const VENDOR = { 'exceljs.js': 'exceljs/dist/exceljs.min.js', 'chart.js': 'chart.js/dist/chart.umd.js', 'xlsx.js': 'xlsx/dist/xlsx.full.min.js', 'jspdf.js': 'jspdf/dist/jspdf.umd.min.js', 'autotable.js': 'jspdf-autotable/dist/jspdf.plugin.autotable.min.js' };
app.get('/vendor/:f', (req, res, next) => VENDOR[req.params.f] ? res.set('Cache-Control', 'public, max-age=604800').sendFile(path.join(__dirname, 'node_modules', VENDOR[req.params.f])) : next());
app.get('/sw.js', (req, res) => res.set({ 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' }).sendFile(path.join(pub, 'sw.js')));
app.get(['/icon-192.png', '/icon-512.png'], (req, res) => res.set('Cache-Control', 'public, max-age=604800').sendFile(path.join(pub, req.path.slice(1))));
app.get('/manifest/:slug.webmanifest', wrap(async (req, res) => {
  const r = await pool.query("select name, settings->>'color' c from restaurants where slug=$1", [req.params.slug]);
  const name = r.rows[0]?.name || PLATFORM_NAME, color = BRAND_COLOR;
  res.set('Content-Type', 'application/manifest+json').json({ name: name + ' · POS', short_name: name.slice(0, 12), start_url: '/' + req.params.slug, scope: '/', display: 'standalone',
    background_color: '#f6f4ef', theme_color: color, lang: 'es-CO', icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }] });
}));
app.get('/', tpl('home.html'));
app.get('/plataforma', page('plataforma.html'));
app.get('/registro', tpl('registro.html'));
app.get('/terminos', tpl('terminos.html'));
app.get('/privacidad', tpl('privacidad.html'));
app.get('/:slug', (req, res, next) => SLUG_RE.test(req.params.slug) && !RESERVED.has(req.params.slug) ? page('pos.html')(req, res) : next());
app.use((req, res) => res.status(404).send('No encontrado'));

/* ---------- arranque ---------- */
async function seed() {
  const n = await pool.query('select count(*)::int c from restaurants');
  if (n.rows[0].c > 0 || process.env.SEED_FLORDELI === 'false') return;
  const menu = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed', 'flordeli-menu.json'), 'utf8'));
  await pool.query('insert into restaurants(slug,name,settings,menu,pin_admin,pin_op) values($1,$2,$3,$4,$5,$6)',
    ['flordeli', "Flor de'li", { mesas: 8, impo: 8, tipPct: 10 }, menu,
      hashPin(process.env.FLORDELI_PIN_ADMIN || '1234'), hashPin(process.env.FLORDELI_PIN_OP || '0000')]);
  console.log("Restaurante inicial creado: /flordeli");
}
await migrate(); await seed();
app.listen(PORT, () => console.log(`${PLATFORM_NAME} escuchando en :${PORT}`));
seedDemo(pool, hashPin, console.log, rid => broadcast(rid, 'orders')).catch(e => console.error('No se pudo crear el demo:', e.message));
