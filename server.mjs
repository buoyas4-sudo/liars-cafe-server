// Liar's CAFE host server: serves the browser game and runs the rooms, open or private,
// over WebSocket. Usage: node server/server.mjs [--port 8080] [--bind 0.0.0.0] [--fast]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { handleUpgrade } from './ws.mjs';
import { loadCore } from './load_core.mjs';

const RB = loadCore();
const folder = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(folder, '..', 'web');

const args = process.argv.slice(2);
const argVal = (k, d) => { const i = args.indexOf(k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const PORT = Number(argVal('--port', process.env.PORT || 8080));
const BIND = argVal('--bind', '0.0.0.0');
const FAST = args.includes('--fast');
const QUIET = args.includes('--quiet');
const RESERVE = Number(argVal('--reserve', 45));
const PAGE = argVal('--page', ''); // where the game is, when this server only runs the rooms (dist/online)
// Discord (see PUBLISH.md): the secret stays in this process and is never sent to a player.
const DISCORD_ID = process.env.DISCORD_CLIENT_ID || '', DISCORD_SECRET = process.env.DISCORD_CLIENT_SECRET || '', DISCORD_API = process.env.DISCORD_API || 'https://discord.com/api';
const log = (...a) => { if (!QUIET) console.log(new Date().toISOString().slice(11, 19), ...a); };

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.aac': 'audio/aac', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.ttf': 'font/ttf' };

const server = http.createServer((req, res) => {
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400); return res.end(); }
  if (p === '/' && /^https:\/\/[\w./-]+$/.test(PAGE)) return signpost(req, res);
  if (p === '/') p = '/index.html';
  if (p === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, rooms: rooms.size, discord: DISCORD_ID, names: !!(DISCORD_ID && DISCORD_SECRET) })); }
  if (p === '/discord/name') return discordName(req, res);
  const file = path.resolve(WEB, '.' + p);
  if (!file.startsWith(WEB + path.sep)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('not found'); }
    // The browser keeps every file and only asks whether it changed, so a second visit loads almost nothing.
    const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`, head = { 'cache-control': 'no-cache', etag };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, head); return res.end(); }
    res.writeHead(200, { ...head, 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'content-length': st.size });
    fs.createReadStream(file).pipe(res);
  });
});

// This server has no game files: send the visitor to the page that has them.
function signpost(req, res) {
  const code = (new URL(req.url, 'http://x').searchParams.get('room') || '').replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase();
  res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-cache' });
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Liar's CAFE</title><style>body{margin:0;min-height:100vh;display:grid;place-content:center;justify-items:start;gap:16px;padding:24px;background:#160c08;color:#f1e3c6;font:18px/1.5 system-ui,sans-serif}h1,p{margin:0}a{background:#1f7a4d;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none}</style><h1>Liar's CAFE</h1><p>${code ? `Open the game, choose Play with friends and type the code <b>${code}</b>` : 'This is the online server of the game'}</p><a href="${PAGE}">Open the game</a></html>`);
}

// Trades the one-time code of a Discord player for their display name. Nothing else is read or kept.
async function discordName(req, res) {
  const done = (status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  if (req.method !== 'POST' || !DISCORD_ID || !DISCORD_SECRET) return done(404, {});
  try {
    let text = '';
    for await (const part of req) { text += part; if (text.length > 4096) { done(413, {}); return req.destroy(); } }
    const code = String(JSON.parse(text).code || '');
    if (!code) return done(400, {});
    const signal = AbortSignal.timeout(8000);
    const t = await fetch(DISCORD_API + '/oauth2/token', { method: 'POST', signal, headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: DISCORD_ID, client_secret: DISCORD_SECRET, grant_type: 'authorization_code', code }) });
    if (!t.ok) { log('discord refused the code:', t.status); return done(502, {}); }
    const u = await (await fetch(DISCORD_API + '/users/@me', { signal, headers: { authorization: 'Bearer ' + (await t.json()).access_token } })).json();
    done(200, { name: RB.cleanText(u.global_name || u.username, 20) });
  } catch (e) { log('discord name failed:', e.message); if (!res.headersSent) done(502, {}); }
}

const rooms = new Map();   // code -> room
const conns = new Map();   // peer -> conn
let peerCounter = 0;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function newCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 6; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
}

function sendTo(peer, msg) { const c = conns.get(peer); if (c && c.ws.open) c.ws.send(msg); }

const MAX_ROOMS = 300, MAX_PLAYERS = 1500;
const newToken = () => crypto.randomBytes(16).toString('hex');
const here = (room, p) => { const c = conns.get(p); return !!c && c.room === room.code; };
const lanAddresses = () => Object.values(os.networkInterfaces()).flat().filter(a => a && a.family === 'IPv4' && !a.internal).map(a => a.address).sort((a, b) => b.startsWith('192.168.') - a.startsWith('192.168.'));

// The rooms anyone may see. A private room never appears here.
function openRooms() {
  const list = [];
  for (const r of rooms.values()) {
    const S = r.lobby.settings, host = r.lobby.members.get(r.lobby.owner);
    if (!S.open || !roomPeers(r).length) continue;
    list.push({ code: r.code, name: S.name, host: host ? host.name : '', players: r.lobby.order.filter(p => here(r, p)).length, seats: S.seatCount, inMatch: r.lobby.inMatch });
  }
  const rank = (r) => r.inMatch ? 2 : r.players >= r.seats ? 1 : 0;
  return list.sort((a, b) => rank(a) - rank(b)).slice(0, 50);
}
let listSent = '[]';
function pushRooms() {
  const to = [...conns.values()].filter(c => c.browsing);
  if (!to.length) return;
  const list = openRooms(), text = JSON.stringify(list);
  if (text === listSent) return;
  listSent = text;
  for (const c of to) sendTo(c.peer, { t: 'rooms', rooms: list });
}

// The host is gone: the next player still here becomes the host.
function passHost(room) {
  const L = room.lobby;
  if (here(room, L.owner)) return;
  const next = L.order.find(p => here(room, p));
  if (!next) return;
  L.owner = next;
  note(room, 'new_host', L.members.get(next).name);
}
const note = (room, key, name) => broadcastRoom(room, { t: 'room_note', key, name });

function roomPeers(room) {
  const s = new Set(room.lobby.order);
  if (room.session) {
    for (const seat of room.session.seats) if (seat.human && seat.connected && seat.peer) s.add(seat.peer);
    for (const p of room.session.spectators) s.add(p);
  }
  return [...s].filter(p => here(room, p));
}
function broadcastRoom(room, msg) { for (const p of roomPeers(room)) sendTo(p, msg); }
function lobbyState(room) { broadcastRoom(room, { t: 'lobby_state', lobby: room.lobby.publicState() }); }

function closeRoom(room, reason) {
  broadcastRoom(room, { t: 'closed', reason });
  for (const p of roomPeers(room)) { const c = conns.get(p); if (c) c.room = null; }
  rooms.delete(room.code);
  log('room', room.code, 'closed:', reason);
}

function startMatch(room) {
  const seats = room.lobby.buildSeats(new RB.Rng(crypto.randomInt(2 ** 31)));
  const session = new RB.Session({ send: sendTo, botDelay: FAST ? [0, 0] : [1200, 2400], padMs: FAST ? 0 : 3800 });
  session.setup(seats, { turnSeconds: FAST ? 3 : room.lobby.settings.turnSeconds, teaSeconds: FAST ? 2 : 15, reconnectSeconds: RESERVE }, crypto.randomInt(2 ** 31));
  room.session = session;
  room.lobby.inMatch = true;
  lobbyState(room);
  session.start();
  log('room', room.code, 'match started', seats.map(s => s.character + (s.bot ? '(bot)' : '')).join(','));
}

function handle(c, raw) {
  const now = Date.now();
  c.rate = c.rate.filter(t => now - t < 1000);
  c.rate.push(now);
  if (c.rate.length > 40) return sendTo(c.peer, { t: 'error', code: 'rate_limited' });
  let m;
  try { m = JSON.parse(raw); } catch { return sendTo(c.peer, { t: 'error', code: 'malformed' }); }
  if (!m || typeof m !== 'object' || typeof m.t !== 'string') return sendTo(c.peer, { t: 'error', code: 'malformed' });
  if (m.t === 'alive') return; // someone is waiting quietly
  const room = c.room ? rooms.get(c.room) : null;

  // One Discord call or chat is one table: the first player opens it, the others sit down at it.
  let instance = '';
  if (m.t === 'instance') {
    if (typeof m.id !== 'string' || !/^[\w-]{6,150}$/.test(m.id)) return sendTo(c.peer, { t: 'error', code: 'malformed' });
    const id = m.id, table = [...rooms.values()].find(r => r.instance === id);
    if (table) m = { t: 'join', code: table.code, name: m.name, token: m.token };
    else { m = { t: 'host', name: m.name, seatCount: 4, open: false }; instance = id; }
  }

  switch (m.t) {
    case 'browse':
      if (room) return sendTo(c.peer, { t: 'error', code: 'already_in_room' });
      c.browsing = true;
      return sendTo(c.peer, { t: 'rooms', rooms: openRooms() });
    case 'host': {
      if (room) return sendTo(c.peer, { t: 'error', code: 'already_in_room' });
      if (rooms.size >= MAX_ROOMS) return sendTo(c.peer, { t: 'error', code: 'server_full' });
      const code = newCode();
      const lobby = new RB.Lobby(code, c.peer);
      const r = { code, lobby, session: null, created: now, kicked: new Set(), instance };
      rooms.set(code, r);
      lobby.join(c.peer, m.name, c.token);
      c.name = lobby.members.get(c.peer).name;
      lobby.setSettings(c.peer, { seatCount: m.seatCount === undefined ? 4 : m.seatCount, open: m.open === true });
      lobby.setSettings(c.peer, { name: RB.cleanText(m.room, 24) || RB.cleanText(c.name + "'s room", 24) });
      c.room = code; c.browsing = false;
      sendTo(c.peer, { t: 'welcome', peer: c.peer, token: c.token, code, owner: true });
      lobbyState(r);
      log('room', code, 'hosted by', c.peer);
      return;
    }
    case 'join': {
      if (room) return sendTo(c.peer, { t: 'error', code: 'already_in_room' });
      const code = String(m.code || '').toUpperCase().trim();
      const r = rooms.get(code);
      if (!r) return sendTo(c.peer, { t: 'error', code: 'no_such_lobby' });
      if (r.kicked.has(c.peer)) return sendTo(c.peer, { t: 'error', code: 'kicked' });
      c.name = RB.cleanText(m.name, 20) || 'Player';
      // Reconnect with a private token to a reserved seat.
      if (r.session && typeof m.token === 'string' && m.token.length >= 16) {
        const oldPeer = r.session.seats.find(s => s.token === m.token);
        if (oldPeer) {
          const prev = oldPeer.peer;
          c.token = m.token;
          c.room = code; c.browsing = false;
          if (prev && prev !== c.peer && here(r, prev)) { conns.get(prev).room = null; conns.get(prev).ws.close(4000); }
          // move lobby membership to the new peer id
          const mem = r.lobby.members.get(prev);
          if (mem) { r.lobby.members.delete(prev); mem.peer = c.peer; r.lobby.members.set(c.peer, mem); r.lobby.order = r.lobby.order.map(p => p === prev ? c.peer : p); if (r.lobby.owner === prev) r.lobby.owner = c.peer; }
          else if (!r.lobby.join(c.peer, oldPeer.name, c.token)) r.lobby.members.get(c.peer).character = oldPeer.character; // they had left the table, now they are back
          passHost(r);
          sendTo(c.peer, { t: 'welcome', peer: c.peer, token: c.token, code, owner: r.lobby.owner === c.peer, reconnected: true });
          r.session.reconnect(m.token, c.peer);
          lobbyState(r);
          log('room', code, 'reconnect', c.peer);
          return;
        }
      }
      if (r.lobby.inMatch) {
        c.room = code; c.browsing = false;
        sendTo(c.peer, { t: 'welcome', peer: c.peer, token: c.token, code, owner: false, spectator: true });
        r.session.addSpectator(c.peer);
        sendTo(c.peer, { t: 'lobby_state', lobby: r.lobby.publicState() });
        return;
      }
      const err = r.lobby.join(c.peer, m.name, c.token);
      if (err) return sendTo(c.peer, { t: 'error', code: err });
      c.room = code; c.browsing = false;
      sendTo(c.peer, { t: 'welcome', peer: c.peer, token: c.token, code, owner: false });
      note(r, 'joined', c.name);
      lobbyState(r);
      return;
    }
  }

  if (!room) return sendTo(c.peer, { t: 'error', code: 'not_in_room' });
  const L = room.lobby;
  const reply = (err) => { if (err) sendTo(c.peer, { t: 'error', code: err }); else lobbyState(room); };
  switch (m.t) {
    case 'pick': if (L.inMatch) return reply('in_match'); return reply(L.pick(c.peer, m.character));
    case 'ready': if (L.inMatch) return reply('in_match'); return reply(L.setReady(c.peer, m.ready));
    case 'settings': if (L.inMatch) return reply('in_match'); return reply(L.setSettings(c.peer, m.settings));
    case 'kick': {
      if (c.peer !== L.owner) return reply('not_owner');
      if (L.inMatch) return reply('in_match');
      const mem = L.members.get(m.peer);
      if (!mem || m.peer === c.peer) return reply('not_member');
      room.kicked.add(m.peer);
      L.leave(m.peer);
      const k = conns.get(m.peer);
      if (k) { k.room = null; k.token = newToken(); sendTo(m.peer, { t: 'closed', reason: 'kicked' }); }
      note(room, 'kicked', mem.name);
      return lobbyState(room);
    }
    case 'start': { const err = L.canStart(c.peer); if (err) return reply(err); return startMatch(room); }
    case 'cmd': if (!room.session) return sendTo(c.peer, { t: 'reject', cmdId: m.cmdId, code: 'no_match' }); room.session.handleCommand(c.peer, m); return;
    case 'chat': {
      if (now - c.lastChat < 400) return;
      c.lastChat = now;
      const text = RB.cleanText(m.text, 200);
      if (!text) return;
      const mem = L.members.get(c.peer);
      broadcastRoom(room, { t: 'chat', name: mem ? mem.name : 'spectator', peer: c.peer, text });
      return;
    }
    case 'emote': {
      const id = RB.cleanText(m.id, 16);
      if (!['laugh', 'angry', 'tea', 'clap', 'shh'].includes(id)) return;
      const seat = room.session ? room.session.seatOfPeer(c.peer) : -1;
      broadcastRoom(room, { t: 'emote', peer: c.peer, seat, id });
      return;
    }
    case 'rematch': {
      if (!room.session || room.session.state.phase !== 'over') return reply('not_over');
      if (here(room, L.owner) && c.peer !== L.owner) return reply('not_owner');
      room.session.rematch();
      return;
    }
    case 'to_lobby': {
      if (c.peer !== L.owner) return reply('not_owner');
      if (room.session && room.session.state.phase !== 'over') return reply('in_match');
      const watching = room.session ? [...room.session.spectators] : [];
      room.session = null; L.inMatch = false;
      for (const mem of L.members.values()) mem.ready = false;
      // drop members whose connection is gone
      for (const p of [...L.order]) if (!here(room, p)) L.leave(p);
      // those who were watching take the free chairs
      for (const p of watching) if (here(room, p)) {
        const w = conns.get(p);
        if (L.join(p, w.name, w.token)) { w.room = null; sendTo(p, { t: 'closed', reason: 'full' }); }
      }
      broadcastRoom(room, { t: 'to_lobby' });
      lobbyState(room);
      return;
    }
    case 'leave': return leaveRoom(c, 'left');
    default: return sendTo(c.peer, { t: 'error', code: 'unknown_message' });
  }
}

function leaveRoom(c, why) {
  const room = c.room ? rooms.get(c.room) : null;
  c.room = null;
  if (!room) return;
  c.token = newToken(); // the old one still opens the old seat, and only that
  if (room.session) {
    room.session.removeSpectator(c.peer);
    if (why === 'left') { room.session.release(c.peer); room.lobby.leave(c.peer); } else room.session.disconnect(c.peer);
    passHost(room);
    lobbyState(room);
    return;
  }
  room.lobby.leave(c.peer);
  if (room.lobby.members.size === 0) return closeRoom(room, 'empty');
  note(room, 'left', c.name);
  passHost(room);
  lobbyState(room);
  log('room', room.code, c.peer, why);
}

server.on('upgrade', (req, socket) => {
  if (!req.url.startsWith('/ws') || conns.size >= MAX_PLAYERS) { socket.destroy(); return; }
  handleUpgrade(req, socket, (ws) => {
    const peer = 'p' + (++peerCounter);
    const c = { peer, ws, room: null, token: newToken(), name: '', browsing: false, rate: [], lastChat: 0 };
    conns.set(peer, c);
    ws.on('message', raw => { try { handle(c, raw); } catch (e) { log('handler error', e); sendTo(peer, { t: 'error', code: 'server_error' }); } });
    ws.on('close', () => { leaveRoom(c, 'disconnected'); conns.delete(peer); });
    // Someone playing on the host's own computer needs its network address to invite the others.
    const own = /^(localhost|127\.0\.0\.1)(:|$)/.test(req.headers.host || '');
    sendTo(peer, { t: 'hello', peer, version: 2, lan: own && lanAddresses()[0] ? lanAddresses()[0] + ':' + PORT : '' });
  });
});

setInterval(() => {
  for (const room of [...rooms.values()]) {
    if (room.session) {
      try { room.session.tick(); } catch (e) { log('tick error', e); }
      if (room.session.isAbandoned()) closeRoom(room, 'abandoned');
    } else if (room.lobby.members.size === 0) closeRoom(room, 'empty');
  }
}, 100);

setInterval(pushRooms, 500);
setInterval(() => { for (const c of [...conns.values()]) c.ws.ping(35000); }, 10000);

function shutdown() {
  for (const room of [...rooms.values()]) closeRoom(room, 'server_shutdown');
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, BIND, () => {
  const addrs = lanAddresses();
  console.log(`Liar's CAFE server on port ${PORT}`);
  console.log(`  This PC:      http://localhost:${PORT}`);
  for (const a of addrs) console.log(`  Same network: http://${a}:${PORT}`);
  console.log('  Internet play needs port forwarding of TCP ' + PORT + ' on your router (see README).');
});
