// Route builder: plans running loops around the runner's position.
// Data: OpenStreetMap through Overpass (streets, paths, green areas, trees, shops, traffic lights)
// with the FOSSGIS Valhalla walking router as a fallback when every Overpass server is down,
// and Open-Meteo for elevation. Everything is computed in the browser; no keys needed.
(function () {
  'use strict';
  const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
  const VALHALLA = 'https://valhalla1.openstreetmap.de/';
  const rad = x => x * Math.PI / 180;

  // Flat local projection in metres around the start point (accurate enough within a few km).
  function projector(lat0) {
    const kx = 111320 * Math.cos(rad(lat0)), ky = 110540;
    return (lat, lon) => [lon * kx, lat * ky];
  }

  // Fixed-radius neighbour counts on a hash grid.
  function pointGrid(pts, cell) {
    const m = new Map();
    for (const p of pts) {
      const k = Math.floor(p[0] / cell) + ',' + Math.floor(p[1] / cell);
      let a = m.get(k); if (!a) m.set(k, a = []); a.push(p);
    }
    return (p, r) => {
      let n = 0; const cx = Math.floor(p[0] / cell), cy = Math.floor(p[1] / cell), rr = r * r;
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
        const a = m.get((cx + i) + ',' + (cy + j));
        if (a) for (const q of a) { const dx = q[0] - p[0], dy = q[1] - p[1]; if (dx * dx + dy * dy <= rr) n++; }
      }
      return n;
    };
  }

  // Point-in-green-area test with a bounding-box grid.
  function polygonIndex(polys, cell) {
    const m = new Map();
    polys.forEach((pg, i) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const [x, y] of pg) { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
      pg.bb = [x0, y0, x1, y1];
      const cx0 = Math.floor(x0 / cell), cx1 = Math.floor(x1 / cell), cy0 = Math.floor(y0 / cell), cy1 = Math.floor(y1 / cell);
      if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > 20000) return;
      for (let cx = cx0; cx <= cx1; cx++) for (let cy = cy0; cy <= cy1; cy++) {
        const k = cx + ',' + cy; let a = m.get(k); if (!a) m.set(k, a = []); a.push(i);
      }
    });
    const inside = (p, pg) => {
      let c = false;
      for (let i = 0, j = pg.length - 1; i < pg.length; j = i++) {
        const [xi, yi] = pg[i], [xj, yj] = pg[j];
        if ((yi > p[1]) !== (yj > p[1]) && p[0] < (xj - xi) * (p[1] - yi) / (yj - yi) + xi) c = !c;
      }
      return c;
    };
    return p => {
      const a = m.get(Math.floor(p[0] / cell) + ',' + Math.floor(p[1] / cell));
      if (!a) return false;
      for (const i of a) {
        const pg = polys[i], b = pg.bb;
        if (p[0] < b[0] || p[0] > b[2] || p[1] < b[1] || p[1] > b[3]) continue;
        if (inside(p, pg)) return true;
      }
      return false;
    };
  }

  // How much motor traffic a way carries, 0 (none) to about 1.2 (major road).
  const BASE = { footway: 0, path: 0, pedestrian: 0.05, cycleway: 0.1, track: 0.05, steps: 0, living_street: 0.2, service: 0.25, residential: 0.35, road: 0.4, unclassified: 0.45, tertiary: 0.65, tertiary_link: 0.6, secondary: 0.85, secondary_link: 0.8, primary: 1, primary_link: 0.95 };
  function trafficOf(t) {
    let v = BASE[t.highway] ?? 0.4;
    if (t.highway === 'footway' && (t.footway === 'sidewalk' || t.footway === 'crossing')) v = 0.45;
    const sp = parseInt(t.maxspeed, 10);
    if (sp >= 60) v += 0.15;
    if (+t.lanes >= 3) v += 0.1;
    if (v >= 0.6 && t.sidewalk === 'no') v += 0.2;
    return Math.min(1.2, v);
  }

  // ---------- download ----------
  async function fetchOSM(lat, lon, R, progress, deadline) {
    const A = `(around:${R},${lat},${lon})`;
    const q = `[out:json][timeout:90];
(way["highway"~"^(footway|path|pedestrian|living_street|residential|service|tertiary|tertiary_link|secondary|secondary_link|primary|primary_link|unclassified|track|cycleway|steps|road)$"]${A};)->.r;
.r out body geom qt;
(way["leisure"~"^(park|garden|nature_reserve|recreation_ground)$"]${A};way["landuse"~"^(grass|forest|meadow|recreation_ground|village_green|orchard)$"]${A};way["natural"~"^(wood|scrub|grassland|beach)$"]${A};relation["leisure"~"^(park|garden|nature_reserve)$"]${A};relation["landuse"="forest"]${A};relation["natural"="wood"]${A};)->.g;
.g out geom qt;
(node["shop"]${A};node["amenity"~"^(cafe|restaurant|fast_food|bar|pub|ice_cream|marketplace)$"]${A};node["natural"="tree"]${A};node["highway"="traffic_signals"]${A};)->.p;
.p out qt;`;
    let lastErr = null;
    for (const ep of OVERPASS) {
      const left = deadline - Date.now(); if (left < 3000) break;
      const ac = new AbortController(); let tm = setTimeout(() => ac.abort(), left);
      try {
        const res = await fetch(ep, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ac.signal });
        if (!res.ok) { lastErr = new Error('HTTP ' + res.status); continue; }
        // data is arriving: give the body time to finish even past the deadline
        clearTimeout(tm); tm = setTimeout(() => ac.abort(), 45000);
        const rd = res.body.getReader(), chunks = []; let n = 0;
        for (;;) { const { done, value } = await rd.read(); if (done) break; chunks.push(value); n += value.length; progress('download', n); }
        const j = JSON.parse(await new Blob(chunks).text());
        // overloaded servers answer 200 with an error remark and no data
        if (j.remark && /error|timed out|out of memory/i.test(j.remark) && !(j.elements || []).length) { lastErr = new Error('remark'); continue; }
        return j;
      } catch (e) { lastErr = e; } finally { clearTimeout(tm); }
    }
    throw lastErr || new Error('overpass');
  }

  // ---------- graph ----------
  function buildGraph(data, lat0) {
    const P = projector(lat0);
    const ways = [], greens = [], pois = [], trees = [], signals = [];
    for (const e of data.elements || []) {
      const t = e.tags || {};
      if (e.type === 'way' && t.highway && e.nodes && e.geometry) ways.push(e);
      else if (e.type === 'way' && e.geometry) greens.push(e.geometry.filter(Boolean).map(g => P(g.lat, g.lon)));
      else if (e.type === 'relation' && e.members) { for (const m of e.members) if (m.role !== 'inner' && m.geometry) greens.push(m.geometry.filter(Boolean).map(g => P(g.lat, g.lon))); }
      else if (e.type === 'node') { const p = P(e.lat, e.lon); if (t.natural === 'tree') trees.push(p); else if (t.highway === 'traffic_signals') signals.push(p); else pois.push(p); }
    }
    const inGreen = polygonIndex(greens.filter(g => g.length > 2), 150);
    const treeN = pointGrid(trees, 30), poiN = pointGrid(pois, 60), sigN = pointGrid(signals, 25);
    const id = new Map(), X = [], Y = [], LAT = [], LON = [], adj = [], E = [];
    const nid = (osm, g) => {
      let i = id.get(osm);
      if (i == null) { i = X.length; id.set(osm, i); const p = P(g.lat, g.lon); X.push(p[0]); Y.push(p[1]); LAT.push(g.lat); LON.push(g.lon); adj.push([]); }
      return i;
    };
    for (const w of ways) {
      const t = w.tags;
      const footOk = /^(yes|designated|permissive)$/.test(t.foot || '');
      if (t.foot === 'no' || (/^(private|no)$/.test(t.access || '') && !footOk)) continue;
      if (/^(motorway|trunk)/.test(t.highway)) continue;
      const tr = trafficOf(t), crowd0 = t.highway === 'pedestrian' ? 0.5 : 0, steps = t.highway === 'steps';
      for (let k = 1; k < w.nodes.length; k++) {
        const ga = w.geometry[k - 1], gb = w.geometry[k];
        if (!ga || !gb) continue;
        const a = nid(w.nodes[k - 1], ga), b = nid(w.nodes[k], gb);
        if (a === b) continue;
        const len = Math.hypot(X[a] - X[b], Y[a] - Y[b]);
        const mid = [(X[a] + X[b]) / 2, (Y[a] + Y[b]) / 2];
        const g = inGreen(mid) ? 1 : Math.min(1, treeN(mid, 25) / 4) * 0.7;
        const c = Math.min(1, crowd0 + poiN(mid, 50) / 8);
        const sig = sigN(mid, 15) > 0 ? 1 : 0;
        E.push({ a, b, len, g, t: tr, c, sig, steps });
        adj[a].push(E.length - 1); adj[b].push(E.length - 1);
      }
    }
    // keep the largest connected piece of the network
    const comp = new Int32Array(X.length).fill(-1); let best = -1, bestN = 0, cid = 0;
    for (let s = 0; s < X.length; s++) {
      if (comp[s] !== -1) continue;
      let n = 0; const st = [s]; comp[s] = cid;
      while (st.length) { const u = st.pop(); n++; for (const ei of adj[u]) { const e = E[ei], v = e.a === u ? e.b : e.a; if (comp[v] === -1) { comp[v] = cid; st.push(v); } } }
      if (n > bestN) { bestN = n; best = cid; } cid++;
    }
    const main = []; for (let i = 0; i < X.length; i++) if (comp[i] === best) main.push(i);
    return { X, Y, LAT, LON, adj, E, main, P };
  }

  // ---------- routing ----------
  class Heap {
    constructor() { this.k = []; this.v = []; }
    get size() { return this.k.length; }
    push(k, v) { const K = this.k, V = this.v; let i = K.length; K.push(k); V.push(v); while (i > 0) { const p = (i - 1) >> 1; if (K[p] <= k) break; K[i] = K[p]; V[i] = V[p]; i = p; } K[i] = k; V[i] = v; }
    pop() {
      const K = this.k, V = this.v, rk = K[0], rv = V[0], lk = K.pop(), lv = V.pop(), n = K.length;
      if (n) { let i = 0; for (;;) { let c = 2 * i + 1; if (c >= n) break; if (c + 1 < n && K[c + 1] < K[c]) c++; if (K[c] >= lk) break; K[i] = K[c]; V[i] = V[c]; i = c; } K[i] = lk; V[i] = lv; }
      return [rk, rv];
    }
  }
  function shortest(G, src, dst, pen) {
    const n = G.X.length, d = new Float64Array(n).fill(Infinity), pe = new Int32Array(n).fill(-1), h = new Heap();
    d[src] = 0; h.push(0, src);
    const tx = G.X[dst], ty = G.Y[dst];
    while (h.size) {
      const [, u] = h.pop();
      if (u === dst) break;
      const du = d[u];
      for (const ei of G.adj[u]) {
        const e = G.E[ei], v = e.a === u ? e.b : e.a, nd = du + e.cost * (pen.has(ei) ? 5 : 1);
        if (nd < d[v]) { d[v] = nd; pe[v] = ei; h.push(nd + Math.hypot(G.X[v] - tx, G.Y[v] - ty), v); }
      }
    }
    if (!isFinite(d[dst])) return null;
    const path = []; let v = dst;
    while (v !== src) { const ei = pe[v]; path.push(ei); const e = G.E[ei]; v = e.a === v ? e.b : e.a; }
    return path.reverse();
  }
  function nearest(G, x, y) {
    let bi = -1, bd = Infinity;
    for (const i of G.main) { const dx = G.X[i] - x, dy = G.Y[i] - y, dd = dx * dx + dy * dy; if (dd < bd) { bd = dd; bi = i; } }
    return bi;
  }
  function loop(G, start, theta, a) {
    const at = (b, r) => nearest(G, G.X[start] + r * Math.sin(b), G.Y[start] + r * Math.cos(b));
    const A = at(theta, a), B = at(theta + Math.PI / 3, a);
    if (A === start || B === start || A === B) return null;
    const pen = new Set(), edges = [];
    for (const [s, t] of [[start, A], [A, B], [B, start]]) {
      const p = shortest(G, s, t, pen); if (!p) return null;
      p.forEach(e => pen.add(e)); edges.push(...p);
    }
    return edges;
  }
  function measure(G, edges) {
    let L = 0, g = 0, t = 0, c = 0, sig = 0, rep = 0, cost = 0; const seen = new Set();
    for (const ei of edges) {
      const e = G.E[ei]; L += e.len; g += e.g * e.len; t += Math.min(1, e.t) * e.len; c += e.c * e.len; sig += e.sig; cost += e.cost;
      if (seen.has(ei)) rep += e.len; seen.add(ei);
    }
    return { L, green: g / L, traffic: t / L, crowd: c / L, signals: sig, repeat: rep / L, cpm: cost / L };
  }
  function geometry(G, start, edges) {
    const coords = [[G.LAT[start], G.LON[start]]], segs = []; let u = start, cur = null;
    for (const ei of edges) {
      const e = G.E[ei], v = e.a === u ? e.b : e.a, pt = [G.LAT[v], G.LON[v]];
      const cls = e.t >= 0.6 ? 'busy' : e.g >= 0.5 ? 'green' : 'normal';
      if (!cur || cur.cls !== cls) { cur = { cls, coords: [[G.LAT[u], G.LON[u]]] }; segs.push(cur); }
      cur.coords.push(pt); coords.push(pt); u = v;
    }
    return { coords, segs };
  }

  // ---------- elevation ----------
  const hav = (a, b) => { const r = 6371000, dl = rad(b[0] - a[0]), dn = rad(b[1] - a[1]), h = Math.sin(dl / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dn / 2) ** 2; return 2 * r * Math.asin(Math.sqrt(h)); };
  async function elevation(coords) {
    const cum = [0]; for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + hav(coords[i - 1], coords[i]));
    const total = cum[cum.length - 1], N = Math.min(100, Math.max(2, Math.round(total / 40))), pts = [], ds = [];
    for (let k = 0, j = 0; k < N; k++) { const d = total * k / (N - 1); while (j < cum.length - 2 && cum[j + 1] < d) j++; const f = cum[j + 1] > cum[j] ? (d - cum[j]) / (cum[j + 1] - cum[j]) : 0; pts.push([coords[j][0] + (coords[j + 1][0] - coords[j][0]) * f, coords[j][1] + (coords[j + 1][1] - coords[j][1]) * f]); ds.push(d); }
    const url = 'https://api.open-meteo.com/v1/elevation?latitude=' + pts.map(p => p[0].toFixed(5)).join(',') + '&longitude=' + pts.map(p => p[1].toFixed(5)).join(',');
    const res = await fetch(url); if (!res.ok) throw new Error('elevation');
    const raw = (await res.json()).elevation || [];
    const el = raw.map((v, i) => (v + (raw[i - 1] ?? v) + (raw[i + 1] ?? v)) / 3);
    let up = 0, down = 0, maxGrade = 0;
    for (let i = 1; i < el.length; i++) { const dz = el[i] - el[i - 1]; if (dz > 0) up += dz; else down -= dz; }
    // grade over stretches of at least 100 m: elevation data is too coarse for shorter spans
    for (let i = 0, j = 0; i < el.length; i++) { while (j < el.length && ds[j] - ds[i] < 100) j++; if (j >= el.length) break; maxGrade = Math.max(maxGrade, Math.abs(el[j] - el[i]) / (ds[j] - ds[i]) * 100); }
    return { up: Math.round(up), down: Math.round(down), maxGrade: Math.round(maxGrade * 10) / 10, profile: ds.map((d, i) => [d, el[i]]), min: Math.min(...el), max: Math.max(...el) };
  }

  // ---------- fallback: Valhalla walking router ----------
  function decode6(str) {
    const out = []; let i = 0, lat = 0, lon = 0;
    while (i < str.length) {
      for (const k of [0, 1]) {
        let b, sh = 0, r = 0;
        do { b = str.charCodeAt(i++) - 63; r |= (b & 31) << sh; sh += 5; } while (b >= 32);
        const d = r & 1 ? ~(r >> 1) : r >> 1;
        if (k === 0) lat += d; else lon += d;
      }
      out.push([lat / 1e6, lon / 1e6]);
    }
    return out;
  }
  async function vpost(path, body) {
    const res = await fetch(VALHALLA + path, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(25000) });
    if (!res.ok) throw new Error('valhalla ' + res.status);
    return res.json();
  }
  const offset = (p, b, r) => [p.lat + r * Math.cos(b) / 110540, p.lon + r * Math.sin(b) / (111320 * Math.cos(rad(p.lat)))];
  function vcosting(opt) {
    const lv = opt.green ?? 1;
    return { pedestrian: { use_hills: opt.hills === 'flat' ? 0 : opt.hills === 'hilly' ? 1 : 0.5, walkway_factor: [1, 0.7, 0.45][lv], sidewalk_factor: [1, 1, 1.2][lv], alley_factor: 2, driveway_factor: 3, step_penalty: 30, use_ferry: 0 } };
  }
  async function vloop(pos, theta, a, opt) {
    const A = offset(pos, theta, a), B = offset(pos, theta + Math.PI / 3, a);
    const locations = [{ lat: pos.lat, lon: pos.lon }, { lat: A[0], lon: A[1] }, { lat: B[0], lon: B[1] }, { lat: pos.lat, lon: pos.lon }];
    const j = await vpost('route', { locations, costing: 'pedestrian', costing_options: vcosting(opt), directions_type: 'none' });
    const coords = [];
    for (const leg of j.trip.legs) { const c = decode6(leg.shape); coords.push(...(coords.length ? c.slice(1) : c)); }
    return { coords, legs: j.trip.legs.map(l => l.shape), L: j.trip.summary.length * 1000 };
  }
  // share of the route that runs over ground already covered (out-and-back stretches)
  function repeatShare(coords) {
    const seen = new Map(); let rep = 0, tot = 0;
    for (let i = 1; i < coords.length; i++) {
      const d = hav(coords[i - 1], coords[i]); tot += d;
      const k = Math.round(coords[i][0] * 4000) + ',' + Math.round(coords[i][1] * 3400);
      const j = seen.get(k); if (j != null && i - j > 8) rep += d; else if (j == null) seen.set(k, i);
    }
    return tot ? rep / tot : 0;
  }
  const QUIET_USE = /^(footway|path|pedestrian|living_street|track|cycleway|steps|mountain_bike|pedestrian_crossing|elevator|bridleway)$/;
  function edgeTraffic(e) {
    if (QUIET_USE.test(e.use || '')) return 0;
    return { motorway: 1, trunk: 1, primary: 1, secondary: 0.8, tertiary: 0.6, unclassified: 0.3, residential: 0.2, service_other: 0.1 }[e.road_class] ?? 0.3;
  }
  async function vattrs(legs) {
    let L = 0, t = 0, sig = 0; const segs = []; let cur = null;
    const res = await Promise.all(legs.map(enc => vpost('trace_attributes', { encoded_polyline: enc, costing: 'pedestrian', shape_match: 'edge_walk', filters: { attributes: ['edge.use', 'edge.road_class', 'edge.length', 'edge.begin_shape_index', 'edge.end_shape_index', 'node.type'], action: 'include' } })));
    for (let li = 0; li < legs.length; li++) {
    const j = res[li], shape = decode6(legs[li]);
    for (const e of j.edges || []) {
      const len = (e.length || 0) * 1000, tr = edgeTraffic(e); L += len; t += tr * len;
      if (e.end_node && /signal/.test(e.end_node.type || '')) sig++;
      const cls = tr >= 0.6 ? 'busy' : 'normal';
      const part = shape.slice(e.begin_shape_index, e.end_shape_index + 1);
      if (!cur || cur.cls !== cls) { cur = { cls, coords: part.slice() }; segs.push(cur); } else cur.coords.push(...part.slice(1));
    }
    }
    if (!L) throw new Error('attrs');
    return { quiet: 1 - t / L, signals: sig, segs };
  }
  async function buildValhalla(opt, pos, progress) {
    const D = opt.km * 1000;
    progress('fallback'); await tick();
    const tries = await Promise.all([0, 1, 2, 3, 4, 5].map(async k => {
      const theta = k * Math.PI / 3; let a = D / 4.2, best = null;
      for (let it = 0; it < 2; it++) {
        let r; try { r = await vloop(pos, theta, a, opt); } catch (e) { break; }
        const err = Math.abs(r.L - D) / D;
        if (!best || err < best.err) best = { ...r, err, theta };
        if (err < 0.08) break;
        a *= D / r.L;
      }
      return best;
    }));
    const cands = tries.filter(c => c && c.err < 0.25);
    if (!cands.length) throw new Error(tries.some(Boolean) ? 'noloop' : 'router');
    for (const c of cands) { c.repeat = repeatShare(c.coords); c.score = 2.5 * c.err + 1.5 * c.repeat; }
    cands.sort((a, b) => a.score - b.score);
    const top = cands.slice(0, opt.hills === 'any' ? 3 : 4);
    progress('elev'); await tick();
    const out = [];
    for (const c of top) {
      let at = null; try { at = await vattrs(c.legs); } catch (e) { /* stats are optional */ }
      let elev = null; try { elev = await elevation(c.coords); } catch (e) { /* elevation is optional */ }
      const quiet = at ? at.quiet : null;
      const dirDeg = ((c.theta * 180 / Math.PI) + 30) % 360;
      out.push({ coords: c.coords, segs: at ? at.segs : [{ cls: 'normal', coords: c.coords }], km: c.L / 1000, green: null, quiet, crowd: null, signals: null, repeat: c.repeat, dir: BEARINGS[Math.round(dirDeg / 45) % 8], elev, approx: true, score: c.score + (quiet == null ? 0 : (1 - quiet) * [0.5, 1, 2][opt.green ?? 1]) });
    }
    if (opt.hills !== 'any') for (const r of out) if (r.elev) r.score += (opt.hills === 'flat' ? 1 : -1) * r.elev.up / 25;
    out.sort((a, b) => a.score - b.score);
    return out.slice(0, 3);
  }

  // ---------- main ----------
  let cache = null;
  const BEARINGS = ['צפון', 'צפון-מזרח', 'מזרח', 'דרום-מזרח', 'דרום', 'דרום-מערב', 'מערב', 'צפון-מערב'];
  const tick = () => new Promise(r => setTimeout(r, 0));

  let overpassDownUntil = 0;
  async function build(opt, pos, progress = () => {}) {
    if (Date.now() < overpassDownUntil) return buildValhalla(opt, pos, progress);
    // If Overpass is slow, start the fallback router in the background so it is ready when Overpass gives up.
    let vp = null;
    const startV = () => { if (!vp) { vp = buildValhalla(opt, pos, () => {}); vp.catch(() => {}); } return vp; };
    const tv = setTimeout(startV, 20000);
    try { const r = await buildOverpass(opt, pos, progress, Date.now() + 60000); clearTimeout(tv); return r; }
    catch (e) {
      clearTimeout(tv);
      const dataProblem = e && (e.message === 'sparse' || e.message === 'noloop');
      if (!dataProblem) overpassDownUntil = Date.now() + 10 * 60000;
      progress('fallback');
      try { const r = await startV(); progress('elev'); return r; } catch (e2) { throw dataProblem ? e : e2; }
    }
  }
  async function buildOverpass(opt, pos, progress, deadline) {
    const D = opt.km * 1000;
    const R = Math.round(Math.min(3200, Math.max(900, D * 0.42)));
    let G;
    if (cache && hav([cache.lat, cache.lon], [pos.lat, pos.lon]) < 250 && cache.R >= R) G = cache.G;
    else {
      progress('download', 0);
      const data = await fetchOSM(pos.lat, pos.lon, R, progress, deadline);
      progress('graph'); await tick();
      G = buildGraph(data, pos.lat);
      if (G.main.length < 30) throw new Error('sparse');
      cache = { lat: pos.lat, lon: pos.lon, R, G };
    }
    const lv = opt.green ?? 1, wG = [0.15, 0.7, 1.5][lv], wT = [0.3, 1.0, 2.2][lv], wC = opt.crowd ? 1.5 : 0.2;
    for (const e of G.E) e.cost = e.len * (1 + wG * (1 - e.g) + wT * e.t + wC * e.c + (e.steps ? 2 : 0)) + e.sig * 25;
    const p0 = G.P(pos.lat, pos.lon), start = nearest(G, p0[0], p0[1]);
    progress('routes'); await tick();
    const cands = [];
    for (let k = 0; k < 8; k++) {
      const theta = k * Math.PI / 4; let a = D / 3.6, best = null;
      for (let it = 0; it < 3; it++) {
        const edges = loop(G, start, theta, a); if (!edges) break;
        const m = measure(G, edges), err = Math.abs(m.L - D) / D;
        if (!best || err < best.err) best = { edges, m, err, theta };
        if (err < 0.06) break;
        a *= D / m.L;
      }
      if (best && best.err < 0.25) cands.push(best);
      await tick();
    }
    if (!cands.length) throw new Error('noloop');
    for (const c of cands) c.score = c.m.cpm + 2.5 * c.err + 1.5 * c.m.repeat;
    cands.sort((a, b) => a.score - b.score);
    const top = cands.slice(0, opt.hills === 'any' ? 3 : 5);
    progress('elev'); await tick();
    const out = [];
    for (const c of top) {
      const geo = geometry(G, start, c.edges);
      let elev = null; try { elev = await elevation(geo.coords); } catch (e) { /* elevation is optional */ }
      const dirDeg = ((c.theta * 180 / Math.PI) + 30) % 360;
      out.push({ ...geo, km: c.m.L / 1000, green: c.m.green, quiet: 1 - c.m.traffic, crowd: c.m.crowd, signals: c.m.signals, repeat: c.m.repeat, dir: BEARINGS[Math.round(dirDeg / 45) % 8], elev, score: c.score });
    }
    if (opt.hills !== 'any') for (const r of out) if (r.elev) r.score += (opt.hills === 'flat' ? 1 : -1) * r.elev.up / 25;
    out.sort((a, b) => a.score - b.score);
    return out.slice(0, 3);
  }

  window.RouteBuilder = { build };
})();
