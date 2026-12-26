// The rooms, open or private. Knows nothing about the machine it runs on: server.mjs (Node) and
// worker.mjs (Cloudflare) bring the lines, the clock and the random numbers.
export function createRooms({ RB, randomInt, newToken, fast = false, reserve = 45, log = () => {} }) {
  const rooms = new Map();   // code -> room
  const conns = new Map();   // peer -> conn
  let peerCounter = 0;
  const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

  function newCode() {
    for (;;) {
      let c = '';
      for (let i = 0; i < 6; i++) c += CODE_CHARS[randomInt(CODE_CHARS.length)];
      if (!rooms.has(c)) return c;
    }
  }

  function sendTo(peer, msg) { const c = conns.get(peer); if (c && c.ws.open) c.ws.send(msg); }

  const MAX_ROOMS = 300, MAX_PLAYERS = 1500;
  const here = (room, p) => { const c = conns.get(p); return !!c && c.room === room.code; };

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
    const seats = RB.mixSeats(room.lobby.buildSeats(), new RB.Rng(randomInt(2 ** 31)), room.ring);
    const session = new RB.Session({ send: sendTo, botDelay: fast ? [0, 0] : [1200, 2400], padMs: fast ? 0 : 3800 });
    session.setup(seats, { turnSeconds: fast ? 3 : room.lobby.settings.turnSeconds, teaSeconds: fast ? 2 : 15, reconnectSeconds: reserve }, randomInt(2 ** 31));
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
        if (room.session) room.ring = RB.seatRing(room.session.seats);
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

  // A new line: ws has open, send(object), close(code), ping(silentMs) and the events message and close.
  function connect(ws, lan = '') {
    if (conns.size >= MAX_PLAYERS) return ws.close(1013);
    const peer = 'p' + (++peerCounter);
    const c = { peer, ws, room: null, token: newToken(), name: '', browsing: false, rate: [], lastChat: 0 };
    conns.set(peer, c);
    ws.on('message', raw => { try { handle(c, raw); } catch (e) { log('handler error', e); sendTo(peer, { t: 'error', code: 'server_error' }); } });
    ws.on('close', () => { leaveRoom(c, 'disconnected'); conns.delete(peer); });
    sendTo(peer, { t: 'hello', peer, version: 2, lan });
  }

  function tick() {
    for (const room of [...rooms.values()]) {
      if (room.session) {
        try { room.session.tick(); } catch (e) { log('tick error', e); }
        if (room.session.isAbandoned()) closeRoom(room, 'abandoned');
      } else if (room.lobby.members.size === 0) closeRoom(room, 'empty');
    }
  }
  const pingAll = (silentMs) => { for (const c of [...conns.values()]) c.ws.ping(silentMs); };
  const closeAll = (reason) => { for (const room of [...rooms.values()]) closeRoom(room, reason); };

  return { rooms, conns, connect, tick, pushRooms, pingAll, closeAll };
}
