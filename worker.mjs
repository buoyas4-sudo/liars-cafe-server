// The rooms on Cloudflare Workers, for players on itch.io (rooms only) and in Discord (with the
// game files beside it, which Cloudflare serves by itself). One Durable Object is the whole café, so
// everybody meets in the same memory. tools/online.mjs packs this file with the rules (core.mjs).
import './core.mjs';
import { createRooms } from './rooms.mjs';
import { discordName } from './discord.mjs';

const MAX_MESSAGE = 32 * 1024;
const randomInt = (n) => crypto.getRandomValues(new Uint32Array(1))[0] % n;
const newToken = () => [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

class Line {
  constructor(ws) {
    this.ws = ws; this.open = true; this.heard = Date.now(); this.on_ = {};
    ws.addEventListener('message', (e) => {
      this.heard = Date.now();
      if (typeof e.data !== 'string' || e.data.length > MAX_MESSAGE) return this.close(1009);
      if (this.open) this.on_.message(e.data);
    });
    ws.addEventListener('close', () => this.close(1000));
    ws.addEventListener('error', () => this.close(1011));
  }
  on(name, fn) { this.on_[name] = fn; }
  send(o) { try { this.ws.send(JSON.stringify(o)); } catch { this.close(1011); } }
  close(code) {
    if (!this.open) return;
    this.open = false;
    try { this.ws.close(code); } catch { /* already gone */ }
    if (this.on_.close) this.on_.close();
  }
  // The game sends a sign of life every 15 s; background tabs may only manage one a minute.
  ping(silentMs) { if (Date.now() - this.heard > silentMs) this.close(1001); }
}

export class Cafe {
  constructor(ctx, env) {
    this.cafe = createRooms({ RB: globalThis.RB, randomInt, newToken, fast: env.FAST === '1', reserve: Number(env.RESERVE || 45) });
    this.timer = null;
  }
  async fetch(req) {
    if ((req.headers.get('upgrade') || '').toLowerCase() !== 'websocket') return json({ ok: true, rooms: this.cafe.rooms.size });
    const [theirs, ours] = Object.values(new WebSocketPair());
    ours.accept();
    this.cafe.connect(new Line(ours));
    this.run();
    return new Response(null, { status: 101, webSocket: theirs });
  }
  // The clock only runs while somebody is here, so an empty café costs nothing.
  run() {
    if (this.timer) return;
    let n = 0;
    this.timer = setInterval(() => {
      const c = this.cafe; c.tick(); n++;
      if (n % 5 === 0) c.pushRooms();
      if (n % 100 === 0) c.pingAll(130000);
      if (!c.conns.size && !c.rooms.size) { clearInterval(this.timer); this.timer = null; }
    }, 100);
  }
}

// There are no game files here: send visitors to the page that has them.
function signpost(url, page) {
  const code = (url.searchParams.get('room') || '').replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase();
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Liar's CAFE</title><style>body{margin:0;min-height:100vh;display:grid;place-content:center;justify-items:start;gap:16px;padding:24px;background:#160c08;color:#f1e3c6;font:18px/1.5 system-ui,sans-serif}h1,p{margin:0}a{background:#1f7a4d;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none}</style><h1>Liar's CAFE</h1><p>${code ? `Open the game, choose Play with friends and type the code <b>${code}</b>` : 'This is the online server of the game'}</p><a href="${page}">Open the game</a></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const cafe = () => env.CAFE.get(env.CAFE.idFromName('cafe'), { locationHint: 'weur' }).fetch(req);
    const id = env.DISCORD_CLIENT_ID || '', secret = env.DISCORD_CLIENT_SECRET || '';
    if (url.pathname === '/ws') return cafe();
    if (url.pathname === '/health') return json({ ...await (await cafe()).json(), discord: id, names: !!id });
    if (url.pathname === '/discord/name' && req.method === 'POST') {
      const text = await req.text();
      if (text.length > 4096) return json({}, 413);
      const r = await discordName({ id, secret, api: env.DISCORD_API }, text, globalThis.RB.cleanText);
      if (r.why) console.log(r.why);
      return json(r.body, r.status);
    }
    if (url.pathname === '/') return signpost(url, env.PAGE);
    return new Response('not found', { status: 404 });
  },
};
