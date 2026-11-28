/* Radio MRP · servidor de voz y señalización
 * - Salas con clave opcional
 * - Grupos (canal + unidad), susurros, espera de asignación y QRR con prioridad
 * - Reenvío de audio (Opus o PCM) solo a quien escucha ese grupo
 * - Enlace opcional con ER:LC (la server-key vive SOLO aquí, nunca en los clientes)
 */
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

/* ---------- configuración ---------- */
let file = {};
try { file = JSON.parse(fs.readFileSync(process.env.CONFIG || path.join(__dirname, "config.json"), "utf8")); } catch (e) {}
const CFG = {
  port: +(process.env.PORT || file.port || 8787),
  maxTalkMs: +(file.maxTalkSeconds || 45) * 1000,
  maxTalkQrrMs: +(file.maxTalkQrrSeconds || 90) * 1000,
  idleMs: 3000,
  erlcBase: process.env.ERLC_BASE || file.erlcBase || "https://api.erlc.gg",
  erlcEveryMs: Math.max(3000, +(file.erlcPollSeconds || 6) * 1000),
  rooms: file.rooms || { principal: { pass: process.env.ROOM_PASS || "", erlcKey: process.env.ERLC_SERVER_KEY || "" } }
};

/* ---------- estado ---------- */
const rooms = new Map();
for (const [name, rc] of Object.entries(CFG.rooms)) {
  rooms.set(name, { name, pass: String(rc.pass || ""), erlcKey: String(rc.erlcKey || ""), clients: new Map(), floors: new Map(), nextId: 1,
    erlc: { ts: 0, ok: false, err: "", server: null, players: [], calls: [] }, backoff: 0, nextPoll: 0 });
}
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const safeEq = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const clip = (s, n) => String(s == null ? "" : s).slice(0, n);
const tgKey = t => t.ch + "/" + (t.unit || "");
function cleanTg(t) { t = t || {}; return { ch: clip(t.ch, 24), unit: clip(t.unit, 24), ser: clip(t.ser, 24), scan: Array.isArray(t.scan) ? t.scan.slice(0, 10).map(x => clip(x, 24)).filter(Boolean) : [] }; }

/* ¿oye rx una transmisión tx? Mismo canal y (alguno en «General» o misma unidad/serie) */
function hears(rx, tx) {
  if (!rx.ch) return false;
  if (rx.scan && rx.scan.includes(tx.ch)) return true;          // scan: oye el canal entero
  if (rx.ch !== tx.ch) return false;
  if (!rx.unit || !tx.unit) return true;
  return rx.unit === tx.unit || rx.unit === tx.ser || tx.unit === rx.ser;
}

/* ---------- utilidades de envío ---------- */
const sendJ = (c, o) => { if (c.ws.readyState === 1) c.ws.send(JSON.stringify(o)); };
const bcast = (room, o, filter) => { const s = JSON.stringify(o); for (const c of room.clients.values()) if (c.ws.readyState === 1 && (!filter || filter(c))) c.ws.send(s); };
const pub = c => ({ id: c.id, name: c.name, callsign: c.callsign, roblox: c.roblox, tg: c.tg, qrr: c.qrr, status: c.status || "", erlc: c.erlcInfo || null });
const roster = room => [...room.clients.values()].map(pub);
const floorPub = (f, busy) => ({ t: "floor", key: f.key, ch: f.tx.ch, unit: f.tx.unit, ser: f.tx.ser, busy, id: f.holder ? f.holder.id : 0,
  name: f.holder ? f.holder.name : "", callsign: f.holder ? f.holder.callsign : "", qrr: !!(f.holder && f.holder.tx && f.holder.tx.qrr) });

/* ---------- control de turno (floor) ---------- */
function getFloor(room, key, tx) {
  let f = room.floors.get(key);
  if (!f) { f = { key, tx, holder: null, queue: [] }; room.floors.set(key, f); }
  return f;
}
function grant(room, c, f, tx, qrr) {
  f.holder = c; f.tx = tx;
  c.tx = { key: f.key, tg: tx, qrr, since: Date.now(), last: Date.now(), frames: 0, win: Date.now(), winN: 0 };
  c.queued = null;
  sendJ(c, { t: "grant", key: f.key, qrr });
  bcast(room, floorPub(f, true));
}
function releaseHolder(room, c, why) {
  if (!c.tx) return;
  const f = room.floors.get(c.tx.key);
  c.tx = null;
  if (!f || f.holder !== c) return;
  f.holder = null;
  bcast(room, { t: "floor", key: f.key, ch: f.tx.ch, unit: f.tx.unit, busy: false, id: 0, name: "", callsign: "", qrr: false });
  if (why) sendJ(c, { t: "revoked", why });
  nextInQueue(room, f);
}
function nextInQueue(room, f) {
  while (f.queue.length) {
    const n = f.queue.shift();
    if (!room.clients.has(n.id) || !n.queued || n.queued.key !== f.key) continue;
    grant(room, n, f, n.queued.tx, n.queued.qrr);
    queuePositions(f);
    return;
  }
}
function queuePositions(f) { f.queue.forEach((c, i) => sendJ(c, { t: "queued", key: f.key, pos: i + 1 })); }
function dequeue(room, c) {
  if (!c.queued) return;
  const f = room.floors.get(c.queued.key);
  if (f) { f.queue = f.queue.filter(x => x !== c); queuePositions(f); }
  c.queued = null;
}
function ptt(room, c, m) {
  if (!m.on) { dequeue(room, c); releaseHolder(room, c); return; }
  const tx = cleanTg(m.tg); if (!tx.ch) return;
  const key = tgKey(tx), qrr = !!m.qrr;
  if ((c.tx && c.tx.key === key) || (c.queued && c.queued.key === key)) return;
  dequeue(room, c); releaseHolder(room, c);
  const f = getFloor(room, key, tx);
  if (!f.holder) return grant(room, c, f, tx, qrr);
  if (qrr && !(f.holder.tx && f.holder.tx.qrr)) {          // prioridad: corta al que habla y pasa delante de la cola
    const old = f.holder;
    old.tx = null; f.holder = null;
    sendJ(old, { t: "revoked", why: "qrr" });
    return grant(room, c, f, tx, true);
  }
  c.queued = { key, tx, qrr };
  if (qrr) f.queue.unshift(c); else f.queue.push(c);
  queuePositions(f);
}

/* ---------- audio ---------- */
function audio(room, c, buf) {
  const t = c.tx; if (!t || buf.length < 2 || buf.length > 4000) return;
  const now = Date.now();
  if (now - t.win > 1000) { t.win = now; t.winN = 0; }
  if (++t.winN > 130) return;                                 // anti-inundación (~50 fps normales)
  t.last = now;
  const head = Buffer.from([1, c.id >> 8, c.id & 255]);
  const out = Buffer.concat([head, buf]);
  for (const r of room.clients.values())
    if (r !== c && r.ws.readyState === 1 && r.ws.bufferedAmount < 262144 && hears(r.tg, t.tg)) r.ws.send(out, { binary: true });
}

/* ---------- ER:LC ---------- */
async function pollErlc(room) {
  const now = Date.now();
  if (!room.erlcKey || now < room.nextPoll) return;
  const watchers = [...room.clients.values()].filter(c => c.map || c.roblox);
  if (!watchers.length) return;
  room.nextPoll = now + CFG.erlcEveryMs;
  try {
    const r = await fetch(CFG.erlcBase + "/v2/server?Players=true&EmergencyCalls=true", { headers: { "server-key": room.erlcKey }, signal: AbortSignal.timeout(8000) });
    if (r.status === 429) {
      const ra = +r.headers.get("retry-after") || 0;
      room.backoff = Math.min(60000, Math.max(room.backoff * 2, (ra || 5) * 1000));
      room.nextPoll = now + room.backoff; room.erlc.ok = false; room.erlc.err = "límite de peticiones (429)";
      return;
    }
    if (!r.ok) throw new Error("HTTP " + r.status);
    room.backoff = 0;
    const j = await r.json();
    room.erlc = {
      ts: Date.now(), ok: true, err: "",
      server: { name: j.Name, current: j.CurrentPlayers, max: j.MaxPlayers },
      players: (j.Players || []).map(p => {
        const [nm, id] = String(p.Player || "").split(":");
        const L = p.Location || {};
        return { name: nm, id: id || "", team: p.Team || "", callsign: p.Callsign || "", perm: p.Permission || "", wanted: p.WantedStars || 0,
          x: L.LocationX, z: L.LocationZ, postal: L.PostalCode || "", street: L.StreetName || "", bld: L.BuildingNumber || "" };
      }),
      calls: (j.EmergencyCalls || []).map(c => ({ n: c.CallNumber, team: c.Team, pos: c.Position, desc: c.Description, where: c.PositionDescriptor, at: c.StartedAt }))
    };
    linkPlayers(room);
    bcast(room, erlcPayload(room), c => c.map);
  } catch (e) {
    room.erlc.ok = false; room.erlc.err = String(e.message || e);
    room.nextPoll = now + Math.min(60000, CFG.erlcEveryMs * 2);
  }
}
/* instantánea ER:LC para los clientes: cada jugador lleva su estado de radio (si está conectado aquí) */
function erlcPayload(room) {
  const byName = new Map();
  for (const c of room.clients.values()) if (c.roblox) byName.set(c.roblox.toLowerCase(), c);
  return { t: "erlc", ts: room.erlc.ts, ok: room.erlc.ok, err: room.erlc.err, server: room.erlc.server, calls: room.erlc.calls,
    players: room.erlc.players.map(p => { const c = byName.get(String(p.name).toLowerCase());
      return c ? { ...p, radio: { callsign: c.callsign, name: c.name, ch: c.tg.ch, unit: c.tg.unit, status: c.status || "", qrr: !!c.qrr } } : p; }) };
}
/* vincula cada cliente con su jugador de ER:LC (por nombre de Roblox) */
function linkPlayers(room) {
  for (const c of room.clients.values()) {
    if (!c.roblox) continue;
    const p = room.erlc.players.find(x => x.name.toLowerCase() === c.roblox.toLowerCase());
    const info = p ? { team: p.team, callsign: p.callsign, perm: p.perm } : null;
    if (JSON.stringify(info) !== JSON.stringify(c.erlcInfo || null)) {
      c.erlcInfo = info; sendJ(c, { t: "me", info });
      bcast(room, { t: "user", u: pub(c) });
    }
  }
}

/* ---------- conexiones ---------- */
const server = http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true })); return; }
  res.writeHead(404); res.end("Radio MRP");
});
const wss = new WebSocketServer({ server, maxPayload: 8192 });

wss.on("connection", ws => {
  let c = null, room = null;
  const helloTimer = setTimeout(() => { if (!c) ws.close(4000, "hello"); }, 8000);
  ws.on("message", (data, isBinary) => {
    if (isBinary) { if (c) audio(room, c, data); return; }
    let m; try { m = JSON.parse(data.toString()); } catch (e) { return; }
    if (!c) {
      if (m.t !== "hello") return;
      const r = rooms.get(clip(m.room, 40));
      if (!r) { sendJ({ ws }, { t: "err", code: "room", msg: "Sala inexistente" }); return ws.close(4001, "room"); }
      if (r.pass && !safeEq(r.pass, String(m.pass || ""))) { sendJ({ ws }, { t: "err", code: "pass", msg: "Clave incorrecta" }); return ws.close(4002, "pass"); }
      let id = r.nextId; while (r.clients.has(id)) id = id >= 65000 ? 1 : id + 1; r.nextId = id >= 65000 ? 1 : id + 1;
      clearTimeout(helloTimer);
      room = r;
      c = { id, ws, name: clip(m.name, 24) || "Anónimo", callsign: clip(m.callsign, 14), roblox: clip(m.roblox, 24), tg: cleanTg(m.tg), tx: null, queued: null, qrr: false, map: false, erlcInfo: null, ping: 0 };
      room.clients.set(id, c);
      const floors = [...room.floors.values()].filter(f => f.holder).map(f => floorPub(f, true));
      sendJ(c, { t: "welcome", id, room: room.name, roster: roster(room), floors, erlc: { linked: !!room.erlcKey, ok: room.erlc.ok, err: room.erlc.err }, limits: { maxTalk: CFG.maxTalkMs } });
      bcast(room, { t: "user", u: pub(c) }, x => x !== c);
      log(`+ ${c.name} (${c.callsign || "-"}) en ${room.name} [${room.clients.size}]`);
      if (room.erlcKey && c.roblox) pollErlc(room);
      return;
    }
    switch (m.t) {
      case "tg": c.tg = cleanTg(m); bcast(room, { t: "user", u: pub(c) }); break;
      case "id": c.callsign = clip(m.callsign, 14); c.name = clip(m.name, 24) || c.name; c.roblox = clip(m.roblox, 24); bcast(room, { t: "user", u: pub(c) }); if (c.roblox) { linkPlayers(room); pollErlc(room); } break;
      case "ptt": ptt(room, c, m); break;
      case "qrr":
        c.qrr = !!m.on; bcast(room, { t: "qrr", id: c.id, name: c.name, callsign: c.callsign, tg: c.tg, on: c.qrr });
        bcast(room, { t: "user", u: pub(c) });
        log(`${c.qrr ? "QRR" : "fin QRR"} ${c.callsign || c.name} en ${c.tg.ch}`); break;
      case "sub": c.map = !!m.map; if (c.map && room.erlc.ts) sendJ(c, erlcPayload(room)); if (c.map) pollErlc(room); break;
      case "status": c.status = clip(m.s, 24); bcast(room, { t: "user", u: pub(c) }); break;
      case "msg": {
        const text = clip(m.text, 120), now = Date.now(); if (!text || now - (c.lastMsg || 0) < 800) break; c.lastMsg = now;
        const tg = cleanTg(m.tg), out = { t: "msg", id: c.id, name: c.name, callsign: c.callsign, tg, text, ts: now };
        bcast(room, out, r => r !== c && hears(r.tg, tg)); break;
      }
      case "ping": sendJ(c, { t: "pong", ts: m.ts }); break;
    }
  });
  ws.on("close", () => {
    clearTimeout(helloTimer);
    if (!c || !room) return;
    dequeue(room, c); releaseHolder(room, c);
    room.clients.delete(c.id);
    bcast(room, { t: "bye", id: c.id });
    log(`- ${c.name} [${room.clients.size}]`);
  });
  ws.on("error", () => {});
});

/* vigilancia: tiempo máximo de habla y silencio de cliente caído */
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    for (const c of room.clients.values()) {
      if (!c.tx) continue;
      const max = c.tx.qrr ? CFG.maxTalkQrrMs : CFG.maxTalkMs;
      if (now - c.tx.since > max) releaseHolder(room, c, "timeout");
      else if (now - c.tx.last > CFG.idleMs && now - c.tx.since > CFG.idleMs) releaseHolder(room, c, "idle");
    }
    pollErlc(room);
  }
}, 500);

if (require.main === module) {
  server.listen(CFG.port, () => {
    log(`Servidor listo en el puerto ${CFG.port}`);
    for (const r of rooms.values()) log(`  sala «${r.name}» ${r.pass ? "con clave" : "sin clave"} · ER:LC ${r.erlcKey ? "enlazado" : "no configurado"}`);
  });
}
module.exports = { server, wss, rooms, hears, CFG };
