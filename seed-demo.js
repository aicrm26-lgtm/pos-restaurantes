// Restaurante de demostración "en vivo": se crea con un año de historia y cada pocos minutos
// el servidor simula la operación (ventas, mesas abiertas, cocina, turnos con descanso, compras y cierres).
// Desactívalo con SEED_DEMO=false. Código: DEMO_SLUG (por defecto "demo").

const TZ = 5; // Colombia = UTC-5
const pad = n => String(n).padStart(2, '0');
const H = 36e5, DAY = 864e5, MIN = 6e4;
const local = ts => new Date(ts - TZ * H); // fecha "de pared" en Colombia (usar métodos UTC)
const dayOf = ts => { const d = local(ts); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
const midnight = ts => { const d = local(ts); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + TZ * H; };
const hourOf = ts => local(ts).getUTCHours();
const wdOf = ts => local(ts).getUTCDay();
function seeded(str) { let h = 2166136261; for (const c of str) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } let s = h >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
const R = Math.random;
const pick = (a, r = R) => a[Math.floor(r() * a.length)];

const CATS = [{ id: 'c1', name: 'Entradas' }, { id: 'c2', name: 'Platos fuertes' }, { id: 'c3', name: 'Bebidas' }, { id: 'c4', name: 'Postres' }];
const ITEMS = [
  ['p1', 'c1', 'Empanadas x3', 12000], ['p2', 'c1', 'Patacón con hogao', 14000], ['p3', 'c1', 'Arepa con chicharrón', 16000],
  ['p4', 'c2', 'Bandeja paisa', 38000], ['p5', 'c2', 'Churrasco 300 g', 45000], ['p6', 'c2', 'Pechuga a la plancha', 32000],
  ['p7', 'c2', 'Hamburguesa de la casa', 29000], ['p8', 'c2', 'Ajiaco santafereño', 30000], ['p9', 'c2', 'Mojarra frita', 42000],
  ['p10', 'c3', 'Limonada de coco', 11000], ['p11', 'c3', 'Jugo natural', 8000], ['p12', 'c3', 'Gaseosa', 5000], ['p13', 'c3', 'Cerveza nacional', 7000],
  ['p14', 'c4', 'Postre de natas', 12000], ['p15', 'c4', 'Brownie con helado', 14000],
].map(([id, cat, name, price]) => ({ id, cat, name, desc: '', price, active: true, mods: [] }));
const INS = [
  ['i1', 'Carne de res', 'g', 38], ['i2', 'Carne de cerdo', 'g', 26], ['i3', 'Pollo', 'g', 18], ['i4', 'Pescado (mojarra)', 'und', 9500],
  ['i5', 'Arroz', 'g', 4.2], ['i6', 'Fríjol', 'g', 9], ['i7', 'Plátano', 'und', 900], ['i8', 'Papa', 'g', 3.5],
  ['i9', 'Harina de maíz', 'g', 4], ['i10', 'Pan hamburguesa', 'und', 1200], ['i11', 'Limón', 'und', 400], ['i12', 'Leche de coco', 'ml', 14],
  ['i13', 'Fruta para jugo', 'g', 6], ['i14', 'Gaseosa 350 ml', 'und', 2200], ['i15', 'Cerveza 330 ml', 'und', 3000], ['i16', 'Leche', 'ml', 4.5], ['i17', 'Helado', 'g', 22],
];
const BASE_COST = Object.fromEntries(INS.map(i => [i[0], i[3]]));
const RECETAS = {
  p1: [['i2', 90], ['i9', 120], ['i8', 60]], p2: [['i7', 1]], p3: [['i9', 100], ['i2', 120]],
  p4: [['i1', 120], ['i2', 150], ['i5', 150], ['i6', 150], ['i7', 0.5]], p5: [['i1', 300], ['i8', 200]], p6: [['i3', 250], ['i5', 150]],
  p7: [['i1', 150], ['i10', 1], ['i8', 150]], p8: [['i3', 150], ['i8', 300]], p9: [['i4', 1], ['i7', 1], ['i5', 120]],
  p10: [['i11', 2], ['i12', 120]], p11: [['i13', 200]], p12: [['i14', 1]], p13: [['i15', 1]], p14: [['i16', 200]], p15: [['i17', 80], ['i16', 50]],
};
const WEIGHT = { p1: 6, p2: 4, p3: 5, p4: 9, p5: 6, p6: 6, p7: 8, p8: 4, p9: 4, p10: 7, p11: 8, p12: 9, p13: 10, p14: 3, p15: 4 };
const WLIST = Object.entries(WEIGHT).flatMap(([p, w]) => Array(w).fill(p));
const HOURW = { 11: .04, 12: .16, 13: .19, 14: .12, 15: .04, 16: .03, 17: .04, 18: .08, 19: .12, 20: .1, 21: .06, 22: .02 };
const DAYF = [1.35, 0.55, 0.75, 0.8, 0.95, 1.3, 1.5]; // dom..sáb
const EMP = 'emp1';
const PROVS = ['Central Mayorista', 'Carnes El Rodeo', 'Distribuidora La 70', 'Lácteos del Valle', 'Plaza Minorista'];
// consumo diario aproximado por insumo (para mínimos y compras)
const AVG = {}; for (const p of WLIST) for (const [iid, q] of RECETAS[p]) AVG[iid] = (AVG[iid] || 0) + q * 40 * 3.1 / WLIST.length;

const growthAt = (ts, start) => 1 + Math.min(1.2, Math.max(0, (ts - start) / (365 * DAY))) * 0.28;
const seasonAt = ts => { const m = local(ts).getUTCMonth(); return m === 11 ? 1.35 : m === 0 ? 0.85 : (m === 5 || m === 6) ? 1.1 : 1; };
const dailyTarget = (ts, start) => { const r = seeded('n' + dayOf(ts)); return Math.max(4, Math.round((28 + r() * 10) * DAYF[wdOf(ts)] * growthAt(ts, start) * seasonAt(ts))); };
function shiftOf(day0) { // turno de la empleada para el día (medianoche local en ms); null si descansa (lunes)
  if (wdOf(day0 + 12 * H) === 1) return null;
  const r = seeded('t' + dayOf(day0 + 12 * H)), wd = wdOf(day0 + 12 * H);
  const ent = day0 + 11 * H - 5 * MIN + Math.floor(r() * 18) * MIN;
  const pIni = day0 + 15 * H + 20 * MIN + Math.floor(r() * 20) * MIN, pFin = pIni + (30 + Math.floor(r() * 16)) * MIN;
  const sal = ent + Math.round(((wd === 5 || wd === 6 ? 10.5 : 8.5) + (r() - 0.4)) * 60) * MIN;
  return { id: 'dt-' + dayOf(day0 + 12 * H), ent, sal, pIni, pFin };
}

function makeOrder(st, paidAt, opts = {}) {
  const lines = [], used = {}, n = 1 + Math.floor(R() * 4);
  for (let q = 0; q < n; q++) { const p = pick(WLIST); used[p] = (used[p] || 0) + 1 + (R() < 0.25 ? 1 : 0); }
  let sub = 0;
  const priceF = paidAt > st.start + 182 * DAY ? 1.06 : 1;
  for (const [p, qty] of Object.entries(used)) {
    const it = ITEMS.find(x => x.id === p), unit = Math.round(it.price * priceF / 500) * 500;
    lines.push({ k: 'l' + p, pid: p, cat: it.cat, name: it.name, unit, qty, mods: [], note: '', st: opts.st ? opts.st(lines.length) : 'entregado', t: paidAt - 25 * MIN }); sub += unit * qty;
  }
  const mesa = opts.mesa || String(1 + Math.floor(R() * 12));
  const working = st.workingAt(paidAt);
  return { id: opts.id || ('dm' + paidAt.toString(36) + Math.floor(R() * 1e6).toString(36)), mesa, label: 'Mesa ' + mesa, status: 'abierta', items: lines,
    createdAt: paidAt - (30 + Math.floor(R() * 30)) * MIN, day: dayOf(paidAt), mesero: working ? EMP : '', sub };
}
function payOrder(st, o, paidAt) {
  let cost = 0;
  for (const l of o.items) for (const [iid, rq] of RECETAS[l.pid] || []) { const i = st.inv.insumos.find(x => x.id === iid); if (!i) continue; i.stock = Math.round((i.stock - rq * l.qty) * 1000) / 1000; cost += (i.cost || 0) * rq * l.qty; }
  const sub = o.items.reduce((s, l) => s + l.unit * l.qty, 0), tip = R() < 0.55 ? Math.round(sub * 0.1 / 100) * 100 : 0, total = sub + tip;
  const pm = R(), method = pm < 0.36 ? 'Efectivo' : pm < 0.66 ? 'Tarjeta' : pm < 0.86 ? 'Nequi' : 'Transferencia';
  const recv = method === 'Efectivo' ? Math.ceil(total / 10000) * 10000 : total;
  delete o.sub;
  Object.assign(o, { status: 'pagada', paidAt, payDay: dayOf(paidAt), subtotal: sub, tip, total, impo: Math.round(sub - sub / 1.08), pay: { method, recv, change: recv - total }, num: ++st.consec, cost: Math.round(cost) });
  o.items.forEach(l => { l.st = 'entregado'; });
  if (R() < 0.012) { o.status = 'anulada'; o.anuladaAt = paidAt; }
  return o;
}
function buyIfNeeded(st, ts) {
  const h = hourOf(ts), wd = wdOf(ts), d = dayOf(ts), g = growthAt(ts, st.start) * seasonAt(ts), infl = 1 + Math.min(1.2, (ts - st.start) / (365 * DAY)) * 0.06;
  if (h < 8 || h > 17) return;
  for (const i of st.inv.insumos) {
    const scheduled = (wd === 1 || wd === 4) && h === 9 && i.stock < (AVG[i.id] || 1) * 5 * g;
    if (!(scheduled || i.stock <= i.min) || st.bought[i.id] === d) continue;
    const need = Math.max(0, (AVG[i.id] || 1) * 6 * g - i.stock); if (need <= 0) continue;
    const qty = Math.ceil(need / 10) * 10, unit = Math.round(BASE_COST[i.id] * infl * (0.95 + R() * 0.1) * 100) / 100, total = Math.round(unit * qty / 50) * 50, s0 = Math.max(0, i.stock);
    i.cost = Math.round(((s0 * (i.cost || unit) + qty * unit) / (s0 + qty)) * 100) / 100; i.stock = Math.round((i.stock + qty) * 1000) / 1000;
    st.inv.movs.unshift({ t: ts, tipo: 'compra', iid: i.id, insumo: i.name, qty, total, proveedor: pick(PROVS) });
    st.bought[i.id] = d;
  }
}

// simula desde st.last hasta "to" en franjas de 10 minutos
function simulate(st, to) {
  const out = { paid: [], snaps: {} };
  const SLOT = 10 * MIN;
  let t = Math.ceil(st.last / SLOT) * SLOT;
  for (; t + SLOT <= to; t += SLOT) {
    buyIfNeeded(st, t);
    const h = hourOf(t), w = HOURW[h] || 0;
    if (w) {
      const exp = dailyTarget(t, st.start) * w / 6;
      const n = Math.floor(exp) + (R() < exp - Math.floor(exp) ? 1 : 0);
      for (let k = 0; k < n; k++) { const at = t + Math.floor(R() * SLOT); out.paid.push(payOrder(st, makeOrder(st, at), at)); }
    }
    if (h === 23 && local(t).getUTCMinutes() === 0) out.snaps[dayOf(t)] = st.inv.insumos.map(i => ({ id: i.id, name: i.name, stock: i.stock, cost: i.cost }));
  }
  st.last = t;
  return out;
}

async function bulkInsert(client, rid, orders) {
  for (let i = 0; i < orders.length; i += 400) {
    const ch = orders.slice(i, i + 400), vals = [], args = [];
    ch.forEach((o, j) => { vals.push(`($1,$${j * 5 + 2},$${j * 5 + 3},$${j * 5 + 4},$${j * 5 + 5},$${j * 5 + 6})`); args.push(o.id, o, o.status, o.payDay || null, o.createdAt); });
    await client.query(`insert into orders(rid,id,data,status,pay_day,created_at) values ${vals.join(',')} on conflict(rid,id) do update set data=excluded.data,status=excluded.status,pay_day=excluded.pay_day,updated_at=now()`, [rid, ...args]);
  }
}

async function upsertShifts(client, rid, from, to) {
  // turnos de la empleada en los días que tocan la ventana [from, to]
  const manual = await client.query("select to_char(to_timestamp(entrada/1000) at time zone 'America/Bogota','YYYY-MM-DD') d from turnos where rid=$1 and emp=$2 and id not like 'dt-%' and entrada > $3", [rid, EMP, from - DAY]);
  const skip = new Set(manual.rows.map(r => r.d));
  for (let d0 = midnight(from); d0 <= to; d0 += DAY) {
    const s = shiftOf(d0); if (!s || s.ent > to || skip.has(dayOf(d0 + 12 * H))) continue;
    const pausas = s.pIni <= to ? [{ ini: s.pIni, fin: s.pFin <= to ? s.pFin : null }] : [];
    const sal = s.sal <= to ? s.sal : null;
    await client.query('insert into turnos(rid,id,emp,entrada,salida,data) values($1,$2,$3,$4,$5,$6) on conflict(rid,id) do update set salida=$5, data=$6 where not (turnos.data ? \'manual\' or turnos.data ? \'editado\')',
      [rid, s.id, EMP, s.ent, sal, { pausas, demo: true }]);
  }
}

async function closeDays(client, rid, days, snaps) {
  if (!days.length) return;
  const q = await client.query(`select pay_day d, count(*)::int n, coalesce(sum((data->>'total')::numeric),0)::bigint v,
      coalesce(sum((data->>'total')::numeric) filter (where data->'pay'->>'method'='Efectivo'),0)::bigint ef
      from orders where rid=$1 and status='pagada' and pay_day = any($2) group by pay_day`, [rid, days]);
  const by = Object.fromEntries(q.rows.map(r => [r.d, r]));
  for (const d of days) {
    const r = by[d] || { n: 0, v: 0, ef: 0 }, rr = seeded('c' + d), base = 200000, ef = Number(r.ef);
    const dif = rr() < 0.82 ? 0 : (rr() < 0.5 ? -1 : 1) * Math.round(rr() * 30) * 1000;
    const [y, m, dd] = d.split('-').map(Number);
    const c = { day: d, ventas: Number(r.v), pedidos: r.n, base, efectivo: ef, esperado: base + ef, contado: base + ef + dif, nota: dif < 0 ? 'Faltante en caja' : dif > 0 ? 'Sobrante sin identificar' : '',
      at: Date.UTC(y, m - 1, dd, 22 + TZ, 40), inv: snaps[d] || null, demo: true };
    await client.query('insert into cierres(rid,day,data) values($1,$2,$3) on conflict(rid,day) do nothing', [rid, d, c]);
  }
}

// mantiene 3 mesas abiertas en horario de servicio y cobra las que llevan rato
function openTables(st, now, open) {
  const h = hourOf(now), toPay = [], toAdd = [];
  for (const o of open) if (o.id.startsWith('dl-') && (now - o.createdAt > 70 * MIN || h < 11 || h >= 22)) toPay.push(o);
  if (h >= 11 && h < 22) {
    const busy = new Set(open.filter(o => !toPay.includes(o)).map(o => o.mesa)), mine = open.filter(o => o.id.startsWith('dl-') && !toPay.includes(o)).length;
    const states = [['nuevo'], ['cocina', 'cocina'], ['listo', 'cocina'], ['entregado', 'entregado']];
    for (let k = mine; k < 4; k++) {
      let mesa; for (let tries = 0; tries < 30; tries++) { mesa = String(1 + Math.floor(R() * 12)); if (!busy.has(mesa)) break; }
      busy.add(mesa); const sts = states[k % states.length];
      const o = makeOrder(st, now, { id: 'dl-' + now.toString(36) + k, mesa, st: i => sts[i % sts.length] });
      o.createdAt = now - (5 + Math.floor(R() * 40)) * MIN; delete o.sub; o.items.forEach(l => { if (l.st === 'cocina') l.sent = o.createdAt + 3 * MIN; });
      toAdd.push(o);
    }
  }
  return { toPay, toAdd };
}

async function load(client, slug, lock) {
  const r = await client.query(`select id, inv, empresa, consec from restaurants where slug=$1 ${lock ? 'for update' : ''}`, [slug]);
  return r.rows[0];
}

export async function demoTick(pool, slug, log = console.log) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const row = await load(client, slug, true);
    if (!row || !row.empresa?.demo) { await client.query('rollback'); return; }
    const now = Date.now(), meta = row.empresa.demo;
    if (now - meta.last < 9 * MIN) { await client.query('rollback'); return; }
    const inv = row.inv || { insumos: [], recetas: {}, movs: [] }; inv.movs = inv.movs || [];
    const st = { start: meta.start, last: meta.last, inv, consec: row.consec, bought: meta.bought || {}, workingAt: ts => { const s = shiftOf(midnight(ts)); return s && ts >= s.ent && ts <= s.sal && !(ts >= s.pIni && ts <= s.pFin); } };
    const from = st.last, sim = simulate(st, now);
    // mesas abiertas
    const oq = await client.query("select data from orders where rid=$1 and status='abierta'", [row.id]);
    const { toPay, toAdd } = openTables(st, now, oq.rows.map(x => x.data));
    for (const o of toPay) payOrder(st, o, Math.min(now, o.createdAt + 60 * MIN));
    await bulkInsert(client, row.id, [...sim.paid, ...toPay, ...toAdd]);
    await upsertShifts(client, row.id, from, now);
    const closed = Object.keys(sim.snaps).filter(d => d < dayOf(now) || hourOf(now) >= 23);
    await closeDays(client, row.id, closed, sim.snaps);
    inv.movs = inv.movs.slice(0, 3000);
    await client.query('update restaurants set inv=$2, consec=$3, empresa=empresa||$4 where id=$1', [row.id, inv, st.consec, { demo: { start: st.start, last: st.last, bought: st.bought } }]);
    await client.query('commit');
    if (sim.paid.length + toAdd.length + toPay.length) log(`Demo /${slug}: +${sim.paid.length + toPay.length} ventas, ${toAdd.length} mesas nuevas`);
    return { rid: row.id, changed: sim.paid.length + toAdd.length + toPay.length };
  } catch (e) { await client.query('rollback').catch(() => {}); throw e; } finally { client.release(); }
}

export async function seedDemo(pool, hashPin, log = console.log, onChange = () => {}) {
  if (process.env.SEED_DEMO === 'false') return;
  const slug = process.env.DEMO_SLUG || 'demo';
  const ex = await pool.query("select id, empresa->'demo' as demo, empresa->>'origen' as origen from restaurants where slug=$1", [slug]);
  if (ex.rowCount && !ex.rows[0].demo && ex.rows[0].origen === 'demo') { // demo de la versión anterior: se reemplaza
    await pool.query('delete from restaurants where id=$1', [ex.rows[0].id]); log('Demo anterior reemplazado');
  } else if (ex.rowCount && !ex.rows[0].demo) return; // el código lo usa un restaurante real: no tocar
  if (ex.rowCount && ex.rows[0].demo) { // asegura el PIN de acceso de la empleada demo (versiones anteriores no lo tenían)
    const q = await pool.query('select empleados from restaurants where id=$1', [ex.rows[0].id]); const emps = q.rows[0].empleados || [];
    const e = emps.find(x => x.id === EMP); if (e && !e.pinAccHash) { e.pinAccHash = hashPin(process.env.DEMO_PIN_ACC || '8264'); await pool.query('update restaurants set empleados=$2 where id=$1', [ex.rows[0].id, JSON.stringify(emps)]); }
  }
  if (!ex.rowCount || !ex.rows[0].demo) {
    const t0 = Date.now(), now = Date.now(), start = midnight(now) - 365 * DAY;
    const inv = { insumos: INS.map(([id, name, unit, cost]) => ({ id, name, unit, cost, stock: Math.round((AVG[id] || 1) * 6), min: Math.round((AVG[id] || 1) * 2) })),
      recetas: Object.fromEntries(Object.entries(RECETAS).map(([p, r]) => [p, r.map(([iid, qty]) => ({ iid, qty }))])), movs: [] };
    const settings = { mesas: 12, impo: 8, tipPct: 10, metaDia: 1800000, prefijo: 'DEMO-', color: '#0f766e', pie: '¡Gracias por tu visita!', horasMes: 210, jornadaDia: 8, rExtra: 25, rNoct: 35, rDom: 90, noctIni: 19, smmlv: 1750905, auxTransp: 249095, arl: 0.522, exonerado: true };
    const empresa = { nit: '901999888', dv: 9, tipoPersona: 'juridica', regimen: 'simple', razonSocial: 'Restaurante Demo Zuppy SAS', direccion: 'Cra 70 #45-20, Medellín', telefono: '3000000000', email: 'demo@zuppy.co', ciudad: 'Medellín', origen: 'demo', plan: 'demo', demo: { start, last: start, bought: {} } };
    const empleados = [{ id: EMP, name: 'Valentina Restrepo', doc: '1036999000', cargo: 'Mesera', tel: '3001234567', tipo: 'mensual', valorHora: 0, salario: 1750905, activo: true, desde: dayOf(start + 12 * H), color: '#7c3aed', pinHash: hashPin(process.env.DEMO_PIN_EMP || '5173'), pinAccHash: hashPin(process.env.DEMO_PIN_ACC || '8264') }];
    await pool.query('insert into restaurants(slug,name,settings,menu,inv,empresa,empleados,consec,pin_admin,pin_op) values($1,$2,$3,$4,$5,$6,$7,0,$8,$9)',
      [slug, 'Restaurante Demo Zuppy', settings, { cats: CATS, items: ITEMS }, inv, empresa, JSON.stringify(empleados), hashPin(process.env.DEMO_PIN_ADMIN || '7391'), hashPin(process.env.DEMO_PIN_OP || '2846')]);
    await pool.query("update restaurants set empresa = jsonb_set(empresa,'{demo,last}', to_jsonb($2::bigint)) where slug=$1", [slug, start]);
    const r = await demoTick(pool, slug, () => {});
    log(`Restaurante demo creado: /${slug} con un año de operación (${Date.now() - t0} ms)`);
    if (r) onChange(r.rid);
  }
  const loop = async () => { try { const r = await demoTick(pool, slug, log); if (r && r.changed) onChange(r.rid); } catch (e) { console.error('Demo:', e.message); } };
  setInterval(loop, 5 * MIN).unref();
}
