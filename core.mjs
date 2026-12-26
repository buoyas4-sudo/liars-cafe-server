// Made by tools/online.mjs from web/js/core. Do not edit.
// Seeded deterministic RNG (mulberry32). Shared by browser and Node.
(function (RB) {
  'use strict';
  class Rng {
    constructor(seed) { this.s = (seed >>> 0) || 0x9e3779b9; }
    next() {
      let t = (this.s = (this.s + 0x6D2B79F5) >>> 0);
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    int(n) { return Math.floor(this.next() * n); }
    range(a, b) { return a + this.int(b - a + 1); }
    shuffle(arr) {
      for (let i = arr.length - 1; i > 0; i--) {
        const j = this.int(i + 1);
        const tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
      }
      return arr;
    }
    pick(arr) { return arr[this.int(arr.length)]; }
  }
  RB.Rng = Rng;
})(globalThis.RB = globalThis.RB || {});

;
// Card identities. 20 unique ids: 0-5 Tea Ace, 6-11 Tea King, 12-17 Tea Queen, 18-19 Tea Joker (matches everything).
(function (RB) {
  'use strict';
  const PER_SYMBOL = 6, JOKERS = 2, DECK_SIZE = PER_SYMBOL * 3 + JOKERS;
  const Cards = {
    ACE: 0, KING: 1, QUEEN: 2, JOKER: 3,
    SYMBOLS: ['ace', 'king', 'queen', 'joker'],
    PER_SYMBOL, JOKERS, DECK_SIZE,
    TRUE_CARDS: PER_SYMBOL + JOKERS, // cards that match any one target
    symbolOf(id) { return Math.floor(id / PER_SYMBOL); },
    matches(id, target) { const s = Math.floor(id / PER_SYMBOL); return s === target || s === 3; },
    fullDeck() { const d = []; for (let i = 0; i < DECK_SIZE; i++) d.push(i); return d; },
  };
  RB.Cards = Cards;
})(globalThis.RB = globalThis.RB || {});

;
// Tea of Destiny rules. Pure, deterministic, rendering-free.
// createMatch / validate / apply / timeoutAction operate on a host-only MatchState.
(function (RB) {
  'use strict';
  const Cards = RB.Cards;
  const Phase = { PLAY: 'play', TEA: 'tea', OVER: 'over' };

  // maxStrikes 1: one toxic glass and you are out.
  function defaultConfig() {
    return {
      seatCount: 4, handSize: 5, maxPlay: 3, startCursed: 1, maxCursed: 5, glasses: 6,
      maxStrikes: 1, turnSeconds: 30, teaSeconds: 15, reconnectSeconds: 45,
    };
  }

  function emit(st, ev, e) { e.seq = ++st.seq; ev.push(e); return e; }

  function activeCount(st) { let n = 0; for (const a of st.active) if (a) n++; return n; }

  function nextActive(st, seat) {
    const n = st.config.seatCount;
    for (let i = 1; i <= n; i++) {
      const s = (seat + i) % n;
      if (st.active[s]) return s;
    }
    return -1;
  }

  // The next player who can still act this round. Players without cards sit out until the next deal.
  function nextHolder(st, seat) {
    const n = st.config.seatCount;
    for (let i = 1; i < n; i++) {
      const s = (seat + i) % n;
      if (st.active[s] && st.hands[s].length) return s;
    }
    return -1;
  }

  function createMatch(config, seed, matchId) {
    const cfg = Object.assign(defaultConfig(), config || {});
    const n = cfg.seatCount;
    if (!(n >= 2 && n <= 4)) throw new Error('seatCount must be 2-4');
    if (cfg.handSize * n > Cards.DECK_SIZE) throw new Error('hand size too large');
    const st = {
      config: cfg,
      matchId: matchId >>> 0,
      seed: seed >>> 0,
      rng: new RB.Rng(seed),
      phase: Phase.PLAY,
      round: 0, turnId: 0, seq: 0,
      target: 0, current: 0, opening: true,
      hands: [], pile: [], aside: [], lastPlay: null,
      strikes: new Array(n).fill(0),
      cursed: new Array(n).fill(cfg.startCursed),
      active: new Array(n).fill(true),
      eliminatedOrder: [],
      teaSeat: -1, teaLayout: null,
      winner: -1,
      history: [],
      stats: Array.from({ length: n }, () => ({
        plays: 0, cardsPlayed: 0, lies: 0, truths: 0, challenges: 0,
        challengesWon: 0, drinks: 0, cursedDrinks: 0,
      })),
    };
    const ev = [];
    const first = st.rng.int(n);
    startRound(st, first, ev);
    return { state: st, events: ev };
  }

  function startRound(st, opener, ev) {
    const cfg = st.config;
    const deck = st.rng.shuffle(Cards.fullDeck());
    st.hands = st.active.map(() => []);
    st.pile = []; st.lastPlay = null; st.opening = true;
    let k = 0;
    for (let r = 0; r < cfg.handSize; r++) {
      for (let s = 0; s < cfg.seatCount; s++) if (st.active[s]) st.hands[s].push(deck[k++]);
    }
    st.aside = deck.slice(k);
    for (const h of st.hands) h.sort((a, b) => a - b);
    st.target = st.rng.int(3); // never the Joker
    st.round++;
    st.phase = Phase.PLAY;
    st.current = opener;
    st.turnId++;
    emit(st, ev, { type: 'round_start', round: st.round, target: st.target, opener, counts: st.hands.map(h => h.length) });
    for (let s = 0; s < cfg.seatCount; s++) {
      if (st.active[s]) emit(st, ev, { type: 'hand', to: s, cards: st.hands[s].slice() });
    }
    emit(st, ev, { type: 'turn', seat: opener, turnId: st.turnId, canChallenge: false });
  }

  function validate(st, a) {
    if (!a || typeof a !== 'object') return 'malformed';
    if (st.phase === Phase.OVER) return 'match_over';
    const n = st.config.seatCount;
    const seat = a.seat;
    if (!Number.isInteger(seat) || seat < 0 || seat >= n) return 'bad_seat';
    if (!st.active[seat]) return 'inactive_seat';
    switch (a.type) {
      case 'play': {
        if (st.phase !== Phase.PLAY) return 'wrong_phase';
        if (seat !== st.current) return 'not_your_turn';
        if (!Array.isArray(a.cards)) return 'malformed';
        if (a.cards.length < 1 || a.cards.length > st.config.maxPlay) return 'bad_count';
        if (!a.cards.every(Number.isInteger)) return 'malformed';
        if (new Set(a.cards).size !== a.cards.length) return 'duplicate_cards';
        const hand = st.hands[seat];
        if (!a.cards.every(c => hand.includes(c))) return 'foreign_card';
        return '';
      }
      case 'challenge': {
        if (st.phase !== Phase.PLAY) return 'wrong_phase';
        if (seat !== st.current) return 'not_your_turn';
        if (!st.lastPlay || st.opening) return 'nothing_to_challenge';
        return '';
      }
      case 'tea': {
        if (st.phase !== Phase.TEA) return 'wrong_phase';
        if (seat !== st.teaSeat) return 'not_your_tea';
        if (!Number.isInteger(a.choice) || a.choice < 0 || a.choice >= st.config.glasses) return 'bad_choice';
        return '';
      }
      default: return 'unknown_action';
    }
  }

  function apply(st, a) {
    const err = validate(st, a);
    if (err) throw new Error('illegal action: ' + err);
    const ev = [];
    if (a.type === 'play') doPlay(st, a, ev);
    else if (a.type === 'challenge') resolveChallenge(st, a.seat, st.lastPlay.seat, ev);
    else if (a.type === 'tea') doTea(st, a, ev);
    return ev;
  }

  function doPlay(st, a, ev) {
    const seat = a.seat;
    const hand = st.hands[seat];
    for (const c of a.cards) hand.splice(hand.indexOf(c), 1);
    st.pile.push(...a.cards);
    st.lastPlay = { seat, cards: a.cards.slice() };
    st.opening = false;
    st.stats[seat].plays++;
    st.stats[seat].cardsPlayed += a.cards.length;
    emit(st, ev, { type: 'play', seat, count: a.cards.length, pileCount: st.pile.length, handCount: hand.length, timeout: !!a.timeout });
    if (hand.length === 0) emit(st, ev, { type: 'out_of_cards', seat });
    const next = nextHolder(st, seat);
    if (next < 0) { // nobody left to answer: no tea, deal again
      emit(st, ev, { type: 'round_over' });
      startRound(st, nextActive(st, seat), ev);
      return;
    }
    st.current = next;
    st.turnId++;
    emit(st, ev, { type: 'turn', seat: next, turnId: st.turnId, canChallenge: true });
  }

  function resolveChallenge(st, challenger, claimant, ev) {
    const cards = st.lastPlay.cards.slice();
    const liar = cards.some(c => !Cards.matches(c, st.target));
    const loser = liar ? claimant : challenger;
    st.stats[challenger].challenges++;
    if (liar) { st.stats[claimant].lies++; st.stats[challenger].challengesWon++; }
    else st.stats[claimant].truths++;
    st.history.push({ round: st.round, claimant, challenger, cards, liar, target: st.target });
    emit(st, ev, { type: 'challenge', challenger, claimant });
    emit(st, ev, { type: 'reveal', claimant, challenger, cards, liar, loser, target: st.target });
    startTea(st, loser, ev);
  }

  function startTea(st, seat, ev) {
    const g = st.config.glasses;
    const c = Math.min(st.cursed[seat], g);
    const layout = new Array(g).fill(false);
    for (let i = 0; i < c; i++) layout[i] = true;
    st.rng.shuffle(layout); // secret, host-only, shuffled before selection
    st.teaLayout = layout;
    st.teaSeat = seat;
    st.phase = Phase.TEA;
    st.turnId++;
    emit(st, ev, { type: 'tea_start', seat, cursed: c, glasses: g, turnId: st.turnId });
  }

  function doTea(st, a, ev) {
    const seat = a.seat;
    const cfg = st.config;
    const hit = st.teaLayout[a.choice];
    const layout = st.teaLayout.slice();
    st.stats[seat].drinks++;
    if (hit) {
      st.strikes[seat]++;
      st.stats[seat].cursedDrinks++;
    } else {
      st.cursed[seat] = Math.min(st.cursed[seat] + 1, cfg.maxCursed);
    }
    st.teaLayout = null;
    st.teaSeat = -1;
    emit(st, ev, { type: 'tea_result', seat, choice: a.choice, cursedHit: hit, strikes: st.strikes[seat], cursedNext: st.cursed[seat], layout, timeout: !!a.timeout });
    if (st.strikes[seat] >= cfg.maxStrikes) {
      st.active[seat] = false;
      st.hands[seat] = st.hands[seat] || [];
      st.eliminatedOrder.push(seat);
      emit(st, ev, { type: 'eliminated', seat });
    }
    if (activeCount(st) === 1) {
      st.phase = Phase.OVER;
      st.winner = st.active.indexOf(true);
      st.turnId++;
      const standings = [st.winner].concat(st.eliminatedOrder.slice().reverse());
      emit(st, ev, { type: 'match_over', winner: st.winner, standings });
      return;
    }
    const opener = st.active[seat] ? seat : nextActive(st, seat);
    startRound(st, opener, ev);
  }

  // Timeout: play one random legal card, or pick a random glass.
  function timeoutAction(st) {
    if (st.phase === Phase.PLAY) {
      const seat = st.current;
      return { type: 'play', seat, cards: [st.rng.pick(st.hands[seat])], timeout: true };
    }
    if (st.phase === Phase.TEA) {
      return { type: 'tea', seat: st.teaSeat, choice: st.rng.int(st.config.glasses), timeout: true };
    }
    return null;
  }

  function actorSeat(st) {
    if (st.phase === Phase.PLAY) return st.current;
    if (st.phase === Phase.TEA) return st.teaSeat;
    return -1;
  }

  // Invariant check used by tests and debug builds. Returns '' or an error description.
  function checkInvariants(st) {
    const seen = new Set();
    const all = [].concat(...st.hands, st.pile, st.aside);
    for (const c of all) {
      if (!Number.isInteger(c) || c < 0 || c >= Cards.DECK_SIZE) return 'bad card id ' + c;
      if (seen.has(c)) return 'duplicate card ' + c;
      seen.add(c);
    }
    if (seen.size !== Cards.DECK_SIZE) return 'card count ' + seen.size;
    for (let s = 0; s < st.config.seatCount; s++) {
      if (st.strikes[s] < 0 || st.strikes[s] > st.config.maxStrikes) return 'strikes out of range';
      if (st.cursed[s] < st.config.startCursed || st.cursed[s] > st.config.maxCursed) return 'cursed out of range';
      if (!st.active[s] && st.strikes[s] < st.config.maxStrikes) return 'inactive without a toxic drink';
    }
    if (st.phase === Phase.PLAY && !st.active[st.current]) return 'inactive current seat';
    if (st.phase === Phase.PLAY && !st.hands[st.current].length) return 'current seat has no cards';
    if (st.phase === Phase.TEA && (!st.teaLayout || st.teaLayout.filter(Boolean).length !== Math.min(st.cursed[st.teaSeat], st.config.glasses))) return 'bad tea layout';
    if (st.phase === Phase.OVER && activeCount(st) !== 1) return 'over without single winner';
    if (st.phase !== Phase.OVER && activeCount(st) < 2) return 'fewer than two active';
    return '';
  }

  RB.Rules = { Phase, defaultConfig, createMatch, validate, apply, timeoutAction, actorSeat, nextActive, nextHolder, activeCount, checkInvariants };
})(globalThis.RB = globalThis.RB || {});

;
// PrivateView: the only data that ever leaves the host. Never includes the deck,
// set-aside cards, RNG, tea layout (before selection) or other seats' hands.
(function (RB) {
  'use strict';
  function snapshot(st, viewer) {
    const seated = Number.isInteger(viewer) && viewer >= 0 && viewer < st.config.seatCount;
    return {
      matchId: st.matchId,
      phase: st.phase,
      round: st.round,
      turnId: st.turnId,
      lastSeq: st.seq,
      target: st.target,
      current: st.current,
      opening: st.opening,
      seatCount: st.config.seatCount,
      counts: st.hands.map(h => h.length),
      strikes: st.strikes.slice(),
      cursed: st.cursed.slice(),
      active: st.active.slice(),
      pileCount: st.pile.length,
      lastPlay: st.lastPlay ? Object.assign({ seat: st.lastPlay.seat, count: st.lastPlay.cards.length }, st.lastPlay.look ? { look: st.lastPlay.look } : {}) : null,
      teaSeat: st.teaSeat,
      winner: st.winner,
      eliminatedOrder: st.eliminatedOrder.slice(),
      history: st.history.map(h => ({ round: h.round, claimant: h.claimant, challenger: h.challenger, cards: h.cards.slice(), liar: h.liar, target: h.target })),
      stats: st.stats.map(s => Object.assign({}, s)),
      config: { seatCount: st.config.seatCount, handSize: st.config.handSize, maxPlay: st.config.maxPlay, glasses: st.config.glasses, maxStrikes: st.config.maxStrikes, turnSeconds: st.config.turnSeconds, teaSeconds: st.config.teaSeconds, startCursed: st.config.startCursed },
      you: seated ? viewer : -1,
      hand: seated ? st.hands[viewer].slice() : [],
    };
  }

  function filterEvents(events, viewer) {
    const out = [];
    for (const e of events) {
      if (e.to !== undefined && e.to !== viewer) continue;
      const c = Object.assign({}, e);
      delete c.to;
      if (c.cards) c.cards = c.cards.slice();
      if (c.layout) c.layout = c.layout.slice();
      out.push(c);
    }
    return out;
  }

  RB.PrivateView = { snapshot, filterEvents };
})(globalThis.RB = globalThis.RB || {});

;
// BotPolicy: decides from a filtered PrivateView snapshot only (own hand, public
// counts, revealed history, opponent tendencies). Each character plays in their own way.
(function (RB) {
  'use strict';
  const Cards = RB.Cards;
  const STYLES = ['cautious', 'daring', 'unpredictable'];

  // thr: how sure before calling a liar (jitter: moods). sneak: slips a wrong card in with good ones.
  // bluff: lies although an honest play exists. play: how many good cards at once. bad: most cards in a pure lie.
  // fear: how much toxic odds calm them down. read: weight on what this player did before.
  // tell / fake: chance to look nervous when lying / when honest.
  // mood: how much a face another player makes adds to the doubt. Some believe it, some see an act.
  const TRAITS = {
    cautious: { thr: 0.62, sneak: 0.05, play: 'few', bad: 1, fear: 1, tell: 0.35, fake: 0.12 },
    daring: { thr: 0.45, sneak: 0.35, play: 'most', bad: 2, fear: 1, tell: 0.35, fake: 0.12 },
    unpredictable: { thr: 0.3, jitter: 0.4, sneak: 0.25, play: 'any', bad: 3, fear: 1, tell: 0.35, fake: 0.12 },
    omar: { thr: 0.5, jitter: 0.06, sneak: 0.25, bluff: 0.05, play: 'most', bad: 2, fear: 0, tell: 0.32, fake: 0.14, mood: { nervous: 0.08, laugh: 0.14 } }, // big plays, no fear
    ahmed: { thr: 0.44, jitter: 0.12, sneak: 0.2, bluff: 0.06, play: 'any', bad: 2, fear: 0.4, tell: 0.4, fake: 0.3, mood: { nervous: 0.16, laugh: 0.05 } }, // calls everyone a liar, and acts
    zoubir: { thr: 0.52, jitter: 0.1, sneak: 0.42, bluff: 0.25, play: 'any', bad: 2, fear: 1, tell: 0.55, fake: 0.08, mood: { nervous: 0.05, laugh: -0.12 } }, // lies a lot and sweats
    aya: { thr: 0.52, sneak: 0.03, play: 'few', bad: 2, fear: 1, read: 0.5, tell: 0.12, fake: 0.08, mood: { nervous: -0.08, laugh: 0.04 } }, // honest, remembers, hard to read
  };

  function comb(n, k) {
    if (k < 0 || k > n) return 0;
    let r = 1;
    for (let i = 1; i <= k; i++) r = r * (n - k + i) / i;
    return r;
  }

  // P(at least k successes when drawing h from a population N containing K successes)
  function hyperAtLeast(N, K, h, k) {
    if (h > N) h = N;
    const total = comb(N, h);
    if (total <= 0) return 0;
    let p = 0;
    for (let x = k; x <= Math.min(h, K); x++) p += comb(K, x) * comb(N - K, h - x) / total;
    return Math.min(1, p);
  }

  function lieProbability(v, read = 0.4) {
    const lp = v.lastPlay;
    if (!lp) return 0;
    const k = lp.count;
    const myGood = v.hand.filter(c => Cards.matches(c, v.target)).length;
    const unknownGood = Cards.TRUE_CARDS - myGood;
    const unknownTotal = Cards.DECK_SIZE - v.hand.length;
    if (unknownGood < k) return 1;
    const heldBefore = v.counts[lp.seat] + k;
    const canBeHonest = hyperAtLeast(unknownTotal, unknownGood, heldBefore, k);
    const prior = 1 - canBeHonest * 0.85;
    let lies = 0, truths = 0;
    for (const h of v.history) if (h.claimant === lp.seat) { if (h.liar) lies++; else truths++; }
    const tendency = (lies + 1) / (lies + truths + 2);
    let p = (1 - read) * prior + read * tendency;
    if (k === 3) p += 0.08; // big claims are suspicious
    return Math.max(0, Math.min(1, p));
  }

  function decide(v, style, rng) {
    const me = v.you, T = TRAITS[style] || TRAITS.cautious;
    if (me < 0 || !v.active[me]) return null;
    if (v.phase === 'tea') {
      if (v.teaSeat !== me) return null;
      return { type: 'tea', choice: rng.int(v.config.glasses) };
    }
    if (v.phase !== 'play' || v.current !== me) return null;
    const hand = v.hand.slice();
    const good = hand.filter(c => Cards.matches(c, v.target));
    const bad = hand.filter(c => !Cards.matches(c, v.target));
    // Keep jokers for later: play natural matches first.
    good.sort((a, b) => (Cards.symbolOf(a) === 3) - (Cards.symbolOf(b) === 3));
    rng.shuffle(bad);
    const maxPlay = v.config.maxPlay;

    if (!v.opening && v.lastPlay) {
      const p = lieProbability(v, T.read) + (T.mood && T.mood[v.lastPlay.look] || 0);
      let thr = T.thr + (T.jitter ? rng.next() * T.jitter : 0);
      if (good.length === 0) thr -= 0.12;
      // Fear of the tea: worse personal odds make bots less eager to risk a challenge.
      thr += (v.cursed[me] - 1) * 0.03 * T.fear;
      // Rounds can now end without tea. Every quiet round makes bots more suspicious, so no match goes on forever.
      const last = v.history[v.history.length - 1];
      thr -= Math.max(0, v.round - 1 - (last ? last.round : 0)) * 0.08;
      if (p >= thr) return { type: 'challenge' };
    }

    let cards;
    if (good.length > 0 && !(T.bluff && bad.length && rng.next() < T.bluff)) {
      const maxTrue = Math.min(good.length, maxPlay);
      let n;
      if (T.play === 'few') n = Math.min(maxTrue, rng.next() < 0.4 ? 2 : 1);
      else if (T.play === 'most') n = maxTrue;
      else n = 1 + rng.int(maxTrue);
      cards = good.slice(0, n);
      if (bad.length && cards.length < maxPlay && rng.next() < T.sneak) cards.push(bad[0]);
    } else {
      const most = Math.min(maxPlay, T.bad, bad.length), n = T.play === 'any' ? 1 + rng.int(most) : most;
      cards = bad.slice(0, n);
    }
    return { type: 'play', cards };
  }

  // Does this play come with a nervous look? Mostly on lies, sometimes as an act.
  function looksNervous(style, lie, rng) { const T = TRAITS[style] || TRAITS.cautious; return rng.next() < (lie ? T.tell : T.fake); }

  RB.BotPolicy = { STYLES, TRAITS, looksNervous, decide, lieProbability, hyperAtLeast };
})(globalThis.RB = globalThis.RB || {});

;
// ServerSession: authoritative match host. Transport-agnostic: the same code runs
// in the browser for offline play and in the Node server for online play.
// Ownership is derived from the peer id the transport authenticated, never from the message.
(function (RB) {
  'use strict';
  const Rules = RB.Rules, PV = RB.PrivateView, Bot = RB.BotPolicy;

  // Who sits next to whom, whichever chair the round is read from.
  function ring(seats) {
    const ids = seats.map(s => s.character), i = ids.indexOf(ids.slice().sort()[0]);
    return ids.slice(i).concat(ids.slice(0, i)).join();
  }
  // A new order round the table, never the one in before (a ring) while another is possible.
  function mixSeats(seats, rng, before) {
    do rng.shuffle(seats); while (seats.length > 2 && ring(seats) === before);
    return seats;
  }

  class Session {
    constructor(opts) {
      opts = opts || {};
      this.send = opts.send || (() => {});
      this.now = opts.now || (() => Date.now());
      this.botDelay = opts.botDelay || [1200, 2400];
      this.padMs = opts.padMs === undefined ? 3800 : opts.padMs; // presentation time after reveals / deals
      this.seats = [];
      this.spectators = new Set();
      this.state = null;
      this.config = null;
      this.deadline = 0;
      this.botAt = 0;
      this.cmdSeen = new Map();
      this.botRng = new RB.Rng(1);
      this.matchCounter = 0;
      this.lastHumanSeen = this.now();
      this.ended = false;
    }

    // seatInfos: [{peer, name, character, bot, style, token}]
    setup(seatInfos, config, seed) {
      this.config = Object.assign(Rules.defaultConfig(), config || {}, { seatCount: seatInfos.length });
      this.seats = seatInfos.map(s => ({
        peer: s.peer === undefined ? null : s.peer,
        name: String(s.name || 'Player'),
        character: s.character,
        human: !s.bot,
        bot: !!s.bot,
        style: s.style || 'cautious',
        token: s.token || null,
        connected: !s.bot,
        dcAt: 0,
        takenOver: false,
      }));
      this.seed = seed >>> 0;
      this.botRng = new RB.Rng((seed ^ 0x5bd1e995) >>> 0);
    }

    start() {
      this.matchCounter++;
      const matchId = ((this.seed + this.matchCounter * 7919) >>> 0) || 1;
      const res = Rules.createMatch(this.config, (this.seed + this.matchCounter * 104729) >>> 0, matchId);
      this.state = res.state;
      this.cmdSeen.clear();
      this.afterEvents(res.events);
    }

    rematch() {
      for (const s of this.seats) if (s.human && s.takenOver && s.connected) { s.bot = false; s.takenOver = false; }
      mixSeats(this.seats, this.botRng, ring(this.seats)); // new neighbours for every game
      if (this.keepPlace) while (this.seatOfPeer(this.keepPlace) > 0) this.seats.push(this.seats.shift()); // the only person at the table keeps their view
      this.start();
    }

    seatOfPeer(peer) {
      for (let i = 0; i < this.seats.length; i++) if (this.seats[i].peer === peer && this.seats[i].human) return i;
      return -1;
    }

    publicSeats() {
      return this.seats.map(s => ({ name: s.name, character: s.character, bot: s.bot, human: s.human, connected: s.connected, style: s.bot ? s.style : null }));
    }

    // Returns '' on success or an error code (also sent to the peer as a reject).
    handleCommand(peer, msg) {
      const st = this.state;
      const cmdId = msg && typeof msg === 'object' ? msg.cmdId : undefined;
      const reject = (code) => { this.send(peer, { t: 'reject', cmdId, code }); return code; };
      if (!st) return reject('no_match');
      if (!msg || typeof msg !== 'object' || !msg.action || typeof msg.action !== 'object') return reject('malformed');
      const seat = this.seatOfPeer(peer);
      if (seat < 0) return reject('not_seated');
      if (typeof cmdId !== 'string' && !Number.isInteger(cmdId)) return reject('malformed');
      let seen = this.cmdSeen.get(peer);
      if (!seen) { seen = new Set(); this.cmdSeen.set(peer, seen); }
      if (seen.has(cmdId)) return reject('duplicate_command');
      seen.add(cmdId);
      if (seen.size > 256) seen.delete(seen.values().next().value);
      if (msg.matchId !== st.matchId) return reject('stale_match');
      if (msg.turnId !== st.turnId) return reject('stale_turn');
      if (this.seats[seat].bot) return reject('seat_is_bot');
      const a = msg.action;
      const action = { type: a.type, seat };
      if (a.type === 'play') action.cards = a.cards;
      const face = a.type === 'play' && (a.face === 'nervous' || a.face === 'laugh') ? a.face : ''; // chosen by the player, never checked against the cards
      if (a.type === 'tea') action.choice = a.choice;
      const err = Rules.validate(st, action);
      if (err) return reject(err);
      this.applyAction(action, face, true);
      return '';
    }

    // look: 'nervous' or 'laugh', a public sign and never proof. Bots react to the faces people make.
    applyAction(action, look, human) {
      const events = Rules.apply(this.state, action);
      if (look) for (const e of events) if (e.type === 'play') { if (look === 'laugh') e.face = 'laugh'; else e.nervous = true; }
      if (look && human && this.state.lastPlay) this.state.lastPlay.look = look;
      this.afterEvents(events);
    }

    afterEvents(events) {
      const st = this.state;
      const now = this.now();
      const slow = events.some(e => e.type === 'reveal' || e.type === 'round_start' || e.type === 'tea_result');
      const pad = !slow ? events.some(e => e.nervous || e.face) ? this.padMs * 0.6 : 0 : events.some(e => e.type === 'tea_result') ? this.padMs * 2 : events.some(e => e.type === 'reveal') ? this.padMs * 1.4 : this.padMs; // the tea scene is long
      if (st.phase === 'play') this.deadline = now + st.config.turnSeconds * 1000 + pad;
      else if (st.phase === 'tea') this.deadline = now + st.config.teaSeconds * 1000 + pad;
      else this.deadline = 0;
      const [a, b] = this.botDelay;
      this.botAt = now + pad + a + this.botRng.int(Math.max(1, b - a + 1));
      this.broadcast(events);
    }

    viewerPeers() {
      const list = [];
      this.seats.forEach((s, i) => { if (s.human && s.connected && s.peer !== null) list.push([s.peer, i]); });
      for (const p of this.spectators) list.push([p, -1]);
      return list;
    }

    updateFor(viewer, events) {
      const now = this.now();
      return {
        t: 'update',
        events: PV.filterEvents(events, viewer),
        snap: PV.snapshot(this.state, viewer),
        deadlineIn: this.deadline ? Math.max(0, this.deadline - now) : 0,
        seats: this.publicSeats(),
      };
    }

    broadcast(events) {
      for (const [peer, viewer] of this.viewerPeers()) this.send(peer, this.updateFor(viewer, events));
    }

    notice(key, seat) {
      for (const [peer] of this.viewerPeers()) this.send(peer, { t: 'notice', key, seat });
    }

    sendFull(peer) {
      const seat = this.seatOfPeer(peer);
      this.send(peer, this.updateFor(seat, []));
    }

    addSpectator(peer) { this.spectators.add(peer); if (this.state) this.sendFull(peer); }
    removeSpectator(peer) { this.spectators.delete(peer); }

    disconnect(peer) {
      this.spectators.delete(peer);
      const seat = this.seatOfPeer(peer);
      if (seat < 0) return;
      const s = this.seats[seat];
      s.connected = false;
      s.dcAt = this.now();
      this.notice('player_disconnected', seat);
    }

    // Left on purpose: a bot plays on at once, nobody waits for the reserve time.
    release(peer) {
      const seat = this.seatOfPeer(peer);
      this.spectators.delete(peer);
      if (seat >= 0) Object.assign(this.seats[seat], { connected: false, dcAt: -Infinity, peer: null });
    }

    // Rebind a reserved seat with its private reconnect token. Returns seat or -1.
    reconnect(token, peer) {
      if (!token) return -1;
      const seat = this.seats.findIndex(s => s.human && s.token === token);
      if (seat < 0) return -1;
      const s = this.seats[seat];
      s.peer = peer;
      s.connected = true;
      if (s.takenOver) { s.bot = false; s.takenOver = false; }
      this.notice('player_reconnected', seat);
      this.sendFull(peer);
      return seat;
    }

    humansConnected() { return this.seats.some(s => s.human && s.connected) || this.spectators.size > 0; }

    tick() {
      const st = this.state;
      if (!st || this.ended) return;
      const now = this.now();
      if (this.humansConnected()) this.lastHumanSeen = now;
      const reserve = this.config.reconnectSeconds * 1000;
      this.seats.forEach((s, i) => {
        if (s.human && !s.connected && !s.bot && now - s.dcAt >= reserve) {
          s.bot = true; s.takenOver = true;
          this.notice('bot_takeover', i);
        }
      });
      if (st.phase === 'over') return;
      const actor = Rules.actorSeat(st);
      if (this.deadline && now >= this.deadline) {
        this.applyAction(Rules.timeoutAction(st));
        return;
      }
      const s = this.seats[actor];
      if (s && s.bot && now >= this.botAt) {
        const v = PV.snapshot(st, actor);
        const d = Bot.decide(v, s.style, this.botRng);
        if (d) {
          d.seat = actor;
          if (!Rules.validate(st, d)) this.applyAction(d, d.type === 'play' && Bot.looksNervous(s.style, d.cards.some(c => !RB.Cards.matches(c, st.target)), this.botRng) ? 'nervous' : '');
          else this.applyAction(Rules.timeoutAction(st));
        }
      }
    }

    isAbandoned() {
      return !this.humansConnected() && this.now() - this.lastHumanSeen >= this.config.reconnectSeconds * 1000;
    }
  }

  RB.Session = Session; RB.mixSeats = mixSeats; RB.seatRing = ring;
})(globalThis.RB = globalThis.RB || {});

;
// Lobby: private room state (members, unique character picks, ready checks, settings, chat).
(function (RB) {
  'use strict';
  const PLAYER_CHARACTERS = ['omar', 'ahmed', 'zoubir', 'aya'];
  const BOT_STYLES = ['cautious', 'daring', 'unpredictable'];

  function cleanText(s, max) {
    return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max);
  }

  class Lobby {
    constructor(code, ownerPeer) {
      this.code = code;
      this.owner = ownerPeer;
      this.members = new Map();
      this.order = [];
      this.settings = { seatCount: 4, botStyle: 'mixed', turnSeconds: 30, name: '', open: false }; // open: listed for everyone, otherwise the code is needed
      this.inMatch = false;
    }

    join(peer, name, token) {
      if (this.members.has(peer)) return 'already_joined';
      if (this.members.size >= this.settings.seatCount) return 'lobby_full';
      const taken = new Set([...this.members.values()].map(m => m.character));
      const free = PLAYER_CHARACTERS.find(c => !taken.has(c)) || null;
      this.members.set(peer, { peer, name: cleanText(name, 20) || 'Player', character: free, ready: false, token });
      this.order.push(peer);
      return '';
    }

    leave(peer) {
      this.members.delete(peer);
      this.order = this.order.filter(p => p !== peer);
    }

    pick(peer, character) {
      const m = this.members.get(peer);
      if (!m) return 'not_member';
      if (!PLAYER_CHARACTERS.includes(character)) return 'bad_character';
      for (const o of this.members.values()) if (o !== m && o.character === character) return 'character_taken';
      m.character = character;
      m.ready = false;
      return '';
    }

    setReady(peer, ready) {
      const m = this.members.get(peer);
      if (!m) return 'not_member';
      if (!m.character) return 'pick_character';
      m.ready = !!ready;
      return '';
    }

    setSettings(peer, s) {
      if (peer !== this.owner) return 'not_owner';
      if (!s || typeof s !== 'object') return 'malformed';
      s = Object.assign({}, this.settings, s); // what is not named stays as it is
      const seatCount = Number(s.seatCount);
      const turnSeconds = Number(s.turnSeconds);
      if (!Number.isInteger(seatCount) || seatCount < 2 || seatCount > 4) return 'bad_seat_count';
      if (seatCount < this.members.size) return 'bad_seat_count';
      if (turnSeconds !== 30) return 'bad_timer';
      if (!['mixed'].concat(BOT_STYLES).includes(s.botStyle)) return 'bad_style';
      this.settings = { seatCount, turnSeconds, botStyle: s.botStyle, name: cleanText(s.name, 24), open: s.open === true };
      return '';
    }

    canStart(peer) {
      if (peer !== this.owner) return 'not_owner';
      if (this.inMatch) return 'in_match';
      const n = this.settings.seatCount;
      if (n < 2 || n > 4 || this.members.size > n) return 'bad_seat_count';
      for (const m of this.members.values()) {
        if (!m.character) return 'pick_character';
        if (!m.ready && m.peer !== this.owner) return 'not_ready'; // the host is ready when they press Start
      }
      return '';
    }

    buildSeats() {
      const seats = this.order.map(p => {
        const m = this.members.get(p);
        return { peer: p, name: m.name, character: m.character, bot: false, token: m.token };
      });
      const taken = new Set(seats.map(s => s.character));
      const free = PLAYER_CHARACTERS.filter(c => !taken.has(c));
      while (seats.length < this.settings.seatCount) {
        const ch = free.shift();
        const style = this.settings.botStyle === 'mixed' ? ch : this.settings.botStyle; // everyone plays in character
        seats.push({ peer: null, name: ch, character: ch, bot: true, style });
      }
      return seats;
    }

    publicState() {
      return {
        code: this.code,
        owner: this.owner,
        inMatch: this.inMatch,
        settings: Object.assign({}, this.settings),
        members: this.order.map(p => {
          const m = this.members.get(p);
          return { peer: p, name: m.name, character: m.character, ready: m.ready, owner: p === this.owner };
        }),
      };
    }
  }

  RB.PLAYER_CHARACTERS = PLAYER_CHARACTERS;
  RB.BOT_STYLES = BOT_STYLES;
  RB.cleanText = cleanText;
  RB.Lobby = Lobby;
})(globalThis.RB = globalThis.RB || {});

;
// Five-angle sprite direction selection with mirroring and 4 degree hysteresis.
// Yaw convention: forward(yaw) = (sin yaw, 0, -cos yaw). Billboards rotate about vertical only.
(function (RB) {
  'use strict';
  const DIRS = ['front', 'front_right', 'right', 'back_right', 'back'];
  const HYSTERESIS = 4;

  function wrapDeg(a) { a = ((a + 180) % 360 + 360) % 360 - 180; return a === -180 ? 180 : a; }

  function yawTo(from, to) { return Math.atan2(to.x - from.x, -(to.z - from.z)); }

  // Angle (deg) of the camera relative to the actor's facing; +90 = camera at the actor's right side.
  function relativeAngle(actorYaw, actorPos, camPos) {
    return wrapDeg((yawTo(actorPos, camPos) - actorYaw) * 180 / Math.PI);
  }

  // prev: {idx, mirror} or null. lock: direction index to force (temporary direction lock) or -1.
  function pick(rel, prev, lock) {
    const a = Math.abs(rel);
    let idx = Math.min(4, Math.round(a / 45));
    if (prev && prev.idx >= 0) {
      const center = prev.idx * 45;
      if (Math.abs(a - center) <= 22.5 + HYSTERESIS) idx = prev.idx;
    }
    if (Number.isInteger(lock) && lock >= 0) idx = lock;
    let mirror = idx > 0 && idx < 4 && rel < 0;
    // Keep the mirrored side stable near the front/back seam as well.
    if (prev && prev.idx === idx && idx > 0 && idx < 4 && Math.abs(rel) < HYSTERESIS) mirror = prev.mirror;
    return { idx, mirror, name: DIRS[idx] };
  }

  RB.Direction = { DIRS, HYSTERESIS, wrapDeg, yawTo, relativeAngle, pick };
})(globalThis.RB = globalThis.RB || {});
