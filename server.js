'use strict';
/*
 * Kvitlech — online multiplayer server.
 * No dependencies: run with `node server.js` (Node 18 or newer).
 * All game rules run here, so each player only ever receives their own cards.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_PLAYERS = 8;
const OFFLINE_SKIP_MS = 20000;          // a player offline this long may be skipped (nobody can skip a connected player)
const ROOM_IDLE_MS = 3 * 60 * 60 * 1000; // empty rooms are removed after 3 hours
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const rooms = new Map();

// Every message is kept in English and Hebrew; each player's screen shows their own language.
const HE = require('./messages-he');
const plain = (v, lang) => (v && typeof v === 'object' && 'en' in v ? v[lang] : String(v));
// T`text ${x}` -> { en, he }. The Hebrew text is looked up by the English text with {} for each value.
function T(strs, ...vals) {
  const en = strs.reduce((a, str, i) => a + plain(vals[i - 1], 'en') + str).trim();
  const tpl = HE[strs.join('{}')];
  if (tpl === undefined) console.warn('Missing Hebrew text:', strs.join('{}'));
  const he = tpl === undefined ? strs.reduce((a, str, i) => a + plain(vals[i - 1], 'he') + str)
    : tpl.replace(/\{(\d)\}/g, (_, i) => plain(vals[i], 'he'));
  return { en, he: he.trim() };
}
class GameError extends Error { constructor(msg) { super(msg.en); this.he = msg.he; } }
const fail = (msg) => { throw new GameError(msg); };
const toInt = (x) => { const n = Math.floor(Number(x)); return Number.isFinite(n) ? n : NaN; };

// ------------------------------------------------------------------ cards
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function freshDeck() {
  const d = [];
  for (let v = 1; v <= 12; v++) d.push(v, v); // 24 cards: two each of 1–12
  return shuffle(d);
}
const isFramed = (v) => v === 2 || v === 11;
// Every total a hand can make (a 12 counts as 12, 10 or 9).
function totals(cards) {
  let set = new Set([0]);
  for (const c of cards) {
    const opts = c === 12 ? [12, 10, 9] : [c];
    const next = new Set();
    for (const t of set) for (const o of opts) next.add(t + o);
    set = next;
  }
  return [...set].sort((a, b) => a - b);
}
// Best total that is not over 21, or null if the hand is over 21 every way.
function best(cards) {
  const ok = totals(cards).filter((t) => t <= 21);
  return ok.length ? Math.max(...ok) : null;
}
// First two cards both framed (2s / 11s), or two 12s.
function isNatural(cards) {
  return cards.length === 2 &&
    ((isFramed(cards[0]) && isFramed(cards[1])) || (cards[0] === 12 && cards[1] === 12));
}

// ------------------------------------------------------------------ rooms & players
function makeCode() {
  let c;
  do {
    c = '';
    for (let i = 0; i < 5; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  } while (rooms.has(c));
  return c;
}
function createRoom() {
  const room = {
    code: makeCode(), players: [], hostId: null, phase: 'lobby',
    bankerId: null, bank: 0, bankStart: 0, deck: [], discard: [], turnId: null,
    pending: null, round: 0, log: [], results: null,
    settings: {
      startChips: 100, maxBet: 0,            // maxBet 0 = no limit
      raiseMode: 'any', raiseStep: 2,        // 'any' | 'limit' | 'none'
      lowerMode: 'none', lowerStep: 1,       // 'none' | 'any' | 'limit'
      turnSecs: 0,                           // turn timer in seconds, 0 = off
      elvaroon: true,                        // may a player at 11 reject a drawn 11?
    },
    chat: [], chatSeq: 0, summaryShown: 0, deadline: 0, timerKey: null,
    clients: new Set(), lastActive: Date.now(),
  };
  rooms.set(room.code, room);
  return room;
}
const getPlayer = (room, id) => room.players.find((p) => p.id === id);
const bankerOf = (room) => getPlayer(room, room.bankerId);
// Players in seat order starting with the one to the right of `id` (the next seat).
function seatsAfter(room, id) {
  const i = room.players.findIndex((p) => p.id === id);
  const n = room.players.length, out = [];
  for (let k = 1; k < n; k++) out.push(room.players[(i + k) % n]);
  return out;
}
function log(room, msg) {
  room.log.push(typeof msg === 'string' ? { en: msg, he: msg } : msg); // { en, he }
  if (room.log.length > 60) room.log.shift();
}
const OPEN = new Set(['playing', 'stood']);
function openBets(room, exceptId) {
  return room.players.reduce((s, p) => s + (p.id !== exceptId && OPEN.has(p.status) ? p.bet : 0), 0);
}
// Largest total bet this player may have: limited by their chips, the table's max bet,
// and what the bank can still cover.
function betCap(room, p) {
  const limit = room.settings.maxBet > 0 ? room.settings.maxBet : Infinity;
  return Math.min(p.bet + p.chips, room.bank - openBets(room, p.id), limit);
}
// Allowed bet for the next action, following the host's raising / lowering rules.
function betRange(room, p) {
  const s = room.settings, cap = betCap(room, p);
  if (p.bet === 0) return { min: 1, max: cap };
  let max = s.raiseMode === 'none' ? p.bet : s.raiseMode === 'limit' ? Math.min(cap, p.bet + s.raiseStep) : cap;
  let min = s.lowerMode === 'none' ? p.bet : s.lowerMode === 'limit' ? Math.max(1, p.bet - s.lowerStep) : 1;
  return { min: Math.min(min, p.bet), max: Math.max(max, p.bet) };
}

function cleanName(room, raw) {
  let name = String(raw || '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16);
  if (!name) fail(T`Please enter your name.`);
  const base = name;
  let n = 2;
  while (room.players.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
    name = `${base.slice(0, 13)} ${n++}`;
  }
  return name;
}
const cleanUid = (u) => (/^[a-f0-9]{16,40}$/.test(String(u || '')) ? String(u) : '');
function addPlayer(room, rawName, uid) {
  if (room.players.length >= MAX_PLAYERS) fail(T`This table is full (${MAX_PLAYERS} players).`);
  const p = {
    id: crypto.randomBytes(6).toString('hex'), token: crypto.randomBytes(16).toString('hex'),
    name: cleanName(room, rawName), chips: room.settings.startChips, taken: 0, custom: false,
    conns: 0, offlineSince: Date.now(), hand: [], bet: 0, paid: 0, roundStart: 0,
    status: 'out', note: room.phase === 'lobby' ? '' : 'joins next round',
    uid: cleanUid(uid), base: room.settings.startChips, lastChat: 0, invites: {},
    stats: { rounds: 0, wins: 0, losses: 0, best: 0, worst: 0, bankerRounds: 0 },
  };
  room.players.push(p);
  if (!room.hostId) room.hostId = p.id;
  log(room, T`${p.name} joined the table.`);
  return p;
}

function clearHands(room) {
  for (const p of room.players) { p.hand = []; p.bet = 0; p.paid = 0; p.status = 'out'; p.note = ''; }
  room.pending = null; room.turnId = null; room.results = null;
}
function toLobby(room) {
  const b = bankerOf(room);
  if (b) b.chips += room.bank;
  room.bank = 0; room.bankerId = null; room.phase = 'lobby';
  clearHands(room);
  log(room, T`Back in the lobby — waiting for more players.`);
}

// ------------------------------------------------------------------ game flow
function startGame(room, actor, bankerId) {
  if (actor.id !== room.hostId) fail(T`Only the host can start the game.`);
  if (room.phase !== 'lobby') fail(T`The game has already started.`);
  if (room.players.length < 2) fail(T`You need at least 2 players.`);
  const withChips = room.players.filter((p) => p.chips > 0);
  const b = (bankerId && getPlayer(room, bankerId)) ||
    (withChips.length ? withChips : room.players)[crypto.randomInt(withChips.length || room.players.length)];
  room.bankerId = b.id; room.bank = 0; room.phase = 'bank';
  clearHands(room);
  log(room, T`The game begins! ${b.name} is the first banker.`);
}

function openBank(room, actor, amountIn) {
  if (room.phase !== 'bank') fail(T`The bank is already open.`);
  if (actor.id !== room.bankerId) fail(T`Only the banker opens the bank.`);
  const amount = toInt(amountIn);
  if (!(amount >= 1)) fail(T`The bank must be at least 1 chip.`);
  if (amount > actor.chips) fail(T`You only have ${actor.chips} chips.`);
  actor.chips -= amount;
  room.bank = amount;
  log(room, T`${actor.name} opens a bank of ${amount} chips.`);
  startRound(room);
}

function startRound(room) {
  const b = bankerOf(room);
  room.round++;
  room.deck = freshDeck(); room.discard = []; room.pending = null; room.results = null;
  room.bankStart = room.bank;
  for (const p of room.players) {
    p.hand = []; p.bet = 0; p.paid = 0; p.note = ''; p.roundStart = p.chips;
    if (p.id === b.id) p.status = 'banker';
    else if (p.chips > 0) { p.status = 'waiting'; p.resumed = false; }
    else { p.status = 'out'; p.note = 'no chips'; }
  }
  // Everyone in the round gets one secret card, starting to the banker's right.
  for (const p of [...seatsAfter(room, b.id), b]) if (p.status !== 'out') p.hand.push(room.deck.pop());
  room.phase = 'play';
  log(room, T`Round ${room.round}: everyone gets one secret card.`);
  advanceTurn(room);
}

function advanceTurn(room) {
  room.pending = null;
  const b = bankerOf(room);
  for (const p of seatsAfter(room, b.id)) {
    if (p.status !== 'waiting') continue;
    const cap = betCap(room, p);
    if (cap < 1 && p.bet === 0) {
      p.status = 'out';
      p.note = p.chips < 1 ? 'no chips' : 'bank fully covered';
      log(room, p.chips < 1 ? T`${p.name} sits out — no chips.` : T`${p.name} sits out — the bank is fully covered.`);
      continue;
    }
    p.status = 'playing'; p.resumed = false;
    room.turnId = p.id;
    return;
  }
  if (room.players.some((p) => p.status === 'stood')) {
    room.phase = 'banker';
    room.turnId = b.id;
    log(room, T`All bets are in. ${b.name} plays the bank.`);
    return;
  }
  finishRound(room);
}

function drawCard(room) {
  if (!room.deck.length) {
    if (!room.discard.length) return null;
    room.deck = shuffle(room.discard);
    room.discard = [];
    log(room, T`The used cards are shuffled back into the deck.`);
  }
  return room.deck.pop();
}
// Elvaroon: at 11, a player says "Elvaroon" when taking a card. If that card is an 11
// it is thrown away at once and the next card is drawn instead (again and again while 11s come).
function canElvaroon(room, p) {
  return room.settings.elvaroon !== false && totals(p.hand).includes(11);
}
function drawForElvaroon(room, p, say) {
  if (!say) return drawCard(room);
  if (room.settings.elvaroon === false) fail(T`Elvaroon is turned off at this table.`);
  if (!canElvaroon(room, p)) fail(T`Elvaroon is only possible when you're at 11.`);
  log(room, T`${p.name} says Elvaroon.`);
  let c = drawCard(room);
  // An 11 that would make a natural (two Heads) is a win, so it is kept.
  while (c === 11 && !isNatural([...p.hand, c])) {
    room.discard.push(c);
    log(room, T`Elvaroon! ${p.name} draws an 11 and throws it away.`);
    c = drawCard(room);
  }
  return c;
}

function mustTurn(room, p, phase) {
  if (room.phase !== phase || room.turnId !== p.id) fail(T`It's not your turn.`);
  if (room.pending) fail(T`First decide whether to keep the 11.`);
}
function validateBet(room, p, bet) {
  const s = room.settings, r = betRange(room, p);
  if (!Number.isFinite(bet) || bet < 1) fail(T`Bet at least 1 chip.`);
  if (bet > r.max) {
    if (p.bet > 0 && s.raiseMode === 'none') fail(T`Raising isn't allowed at this table.`);
    if (p.bet > 0 && s.raiseMode === 'limit' && bet - p.bet > s.raiseStep) fail(T`You can raise by at most ${s.raiseStep} per card.`);
    fail(T`The most you can bet right now is ${r.max}.`);
  }
  if (bet < r.min) {
    if (s.lowerMode === 'none') fail(T`You can keep or raise your bet, not lower it.`);
    fail(T`You can lower by at most ${s.lowerStep} per card.`);
  }
}
function applyBet(room, p, bet) {
  if (bet === p.bet) return;
  const first = p.bet === 0, up = bet > p.bet;
  p.chips -= bet - p.bet;
  p.bet = bet;
  log(room, first ? T`${p.name} bets ${bet}.` : up ? T`${p.name} raises to ${bet}.` : T`${p.name} lowers to ${bet}.`);
}

function playerCard(room, p, betIn, say) {
  mustTurn(room, p, 'play');
  const bet = betIn == null ? p.bet : toInt(betIn);
  validateBet(room, p, bet);
  if (say && !canElvaroon(room, p)) fail(room.settings.elvaroon === false ? T`Elvaroon is turned off at this table.` : T`Elvaroon is only possible when you're at 11.`);
  applyBet(room, p, bet);
  const c = drawForElvaroon(room, p, say);
  if (c == null) {
    log(room, T`The deck is empty — ${p.name} stands.`);
    p.status = 'stood';
    return advanceTurn(room);
  }
  giveCard(room, p, c);
}
function giveCard(room, p, c) {
  p.hand.push(c);
  if (isNatural(p.hand)) { settleWin(room, p, 'natural'); return advanceTurn(room); }
  if (totals(p.hand).includes(21)) { settleWin(room, p, 'won21'); return advanceTurn(room); }
  if (best(p.hand) === null) { settleBust(room, p); return advanceTurn(room); }
  log(room, T`${p.name} takes card #${p.hand.length}.`);
}
function settleWin(room, p, kind) {
  room.bank -= p.bet;
  p.chips += 2 * p.bet;
  p.paid = p.bet;
  p.status = kind;
  room.discard.push(...p.hand);
  log(room, kind === 'natural'
    ? T`${p.name} has a natural (${p.hand.join(' + ')}) — the bank pays ${p.bet}!`
    : T`${p.name} hits exactly 21 — the bank pays ${p.bet}!`);
}
function settleBust(room, p) {
  room.bank += p.bet;
  p.status = 'bust';
  room.discard.push(...p.hand);
  log(room, T`${p.name} goes over 21 and loses ${p.bet} to the bank.`);
}
function playerStand(room, p, betIn) {
  mustTurn(room, p, 'play');
  if (p.bet === 0) {
    const bet = toInt(betIn);
    validateBet(room, p, bet);
    applyBet(room, p, bet);
  }
  p.status = 'stood';
  log(room, T`${p.name} stands.`);
  advanceTurn(room);
}
// Changed your mind after standing? Allowed until the banker takes a card.
function canResume(room, p) {
  if (!p || p.status !== 'stood' || p.id === room.bankerId) return false;
  if (room.phase === 'play') return true;
  const b = bankerOf(room);
  return room.phase === 'banker' && !!b && b.hand.length === 1 && !room.pending;
}
function resume(room, p) {
  if (p.status !== 'stood') fail(T`You haven't stood.`);
  if (!canResume(room, p)) fail(T`Too late — the banker has started playing.`);
  p.status = 'waiting'; p.resumed = true;
  log(room, T`${p.name} changed their mind and will take another card.`);
  if (room.phase === 'banker') { room.phase = 'play'; room.turnId = null; advanceTurn(room); }
}
function standAgain(room, p) {
  if (p.status !== 'waiting' || !p.resumed) fail(T`There is nothing to undo.`);
  p.status = 'stood'; p.resumed = false;
  log(room, T`${p.name} stands after all.`);
  if (!room.players.some((x) => x.status === 'playing')) advanceTurn(room);
}
function playerPass(room, p) {
  mustTurn(room, p, 'play');
  if (p.bet > 0) fail(T`You've already bet — take a card or stand.`);
  p.status = 'out'; p.note = 'sat out';
  log(room, T`${p.name} sits out this round.`);
  advanceTurn(room);
}
function elvaroon(room, p, reject) {
  const pend = room.pending;
  if (!pend || pend.id !== p.id) fail(T`There is nothing to decide.`);
  room.pending = null;
  let c = pend.card;
  if (reject) {
    room.discard.push(c);
    log(room, T`Elvaroon! ${p.name} rejects an 11 and takes the next card.`);
    c = drawCard(room);
  }
  if (p.id === room.bankerId) bankerGive(room, p, c); else giveCard(room, p, c);
}

function bankerCard(room, p, say) {
  mustTurn(room, p, 'banker');
  const c = drawForElvaroon(room, p, say);
  if (c == null) { log(room, T`The deck is empty — the banker stands.`); return finishRound(room); }
  bankerGive(room, p, c);
}
function bankerGive(room, p, c) {
  p.hand.push(c);
  log(room, T`${p.name} (banker) takes card #${p.hand.length}.`);
  // A natural, exactly 21 or going over ends the banker's turn automatically.
  if (isNatural(p.hand) || totals(p.hand).includes(21) || best(p.hand) === null) finishRound(room);
}
function bankerStand(room, p) {
  mustTurn(room, p, 'banker');
  log(room, T`${p.name} (banker) stands.`);
  finishRound(room);
}

function finishRound(room) {
  const b = bankerOf(room);
  room.pending = null; room.turnId = null;
  const bBest = best(b.hand), bNat = isNatural(b.hand), bBust = b.hand.length > 0 && bBest === null;
  const contested = room.players.some((p) => p.status === 'stood');
  for (const p of room.players) {
    if (p.status !== 'stood') continue;
    const win = !bNat && (bBust || best(p.hand) > bBest); // ties go to the banker
    if (win) { room.bank -= p.bet; p.chips += 2 * p.bet; p.paid = p.bet; p.status = 'won'; }
    else { room.bank += p.bet; p.status = 'lost'; }
  }
  if (contested) {
    log(room, bNat ? T`${b.name} (banker) has a natural and takes every open bet!`
      : bBust ? T`${b.name} (banker) goes over 21 — every open bet wins!`
      : T`${b.name} (banker) shows ${bBest}.`);
  }
  room.results = {
    round: room.round,
    banker: { id: b.id, name: b.name, cards: b.hand.slice(), best: bBest, natural: bNat, bust: bBust, played: contested, delta: room.bank - room.bankStart },
    lines: seatsAfter(room, b.id).map((p) => ({
      id: p.id, name: p.name, cards: p.hand.slice(), best: p.hand.length ? best(p.hand) : null,
      status: p.status, note: p.note, bet: p.bet, paid: p.paid, delta: p.chips - p.roundStart,
    })),
    bankEmpty: room.bank <= 0,
  };
  // Evening summary: count each hand played and the best / worst round.
  const rec = (pl, d) => { const st = pl.stats; st.best = Math.max(st.best, d); st.worst = Math.min(st.worst, d); if (d > 0) st.wins++; else if (d < 0) st.losses++; };
  for (const l of room.results.lines) {
    const pl = getPlayer(room, l.id);
    if (!pl || !l.cards.length) continue;
    pl.stats.rounds++; rec(pl, l.delta);
  }
  if (room.results.lines.some((l) => l.cards.length)) { b.stats.bankerRounds++; rec(b, room.results.banker.delta); }
  room.phase = 'results';
  if (room.bank <= 0) log(room, T`The bank is empty!`);
}

function passBanker(room, why, chosen) {
  const old = bankerOf(room);
  if (old) old.chips += room.bank;
  room.bank = 0;
  if (room.players.length < 2) return toLobby(room);
  const order = old ? seatsAfter(room, old.id) : room.players;
  const next = chosen || order.find((p) => p.chips > 0) || order[0];
  room.bankerId = next.id;
  room.phase = 'bank';
  clearHands(room);
  log(room, chosen ? T`${why} ${next.name} is the banker now.` : T`${why} The bank passes to ${next.name}.`);
}
function setBanker(room, actor, targetId) {
  if (actor.id !== room.hostId) fail(T`Only the host can choose the banker.`);
  if (room.phase !== 'bank' && room.phase !== 'results') fail(T`You can change the banker between rounds.`);
  const t = getPlayer(room, targetId);
  if (!t) fail(T`Pick a player.`);
  if (t.id === room.bankerId) fail(T`${t.name} is already the banker.`);
  passBanker(room, T`The host makes a change:`, t);
}
function nextRound(room, actor) {
  if (room.phase !== 'results') fail(T`The round is not over yet.`);
  if (actor.id !== room.bankerId && actor.id !== room.hostId) fail(T`The banker deals the next round.`);
  if (room.bank <= 0) passBanker(room, T`${bankerOf(room).name}'s bank is empty.`);
  else startRound(room);
}
function closeBank(room, actor) {
  if (room.phase !== 'results' && room.phase !== 'bank') fail(T`You can pass the bank between rounds.`);
  if (actor.id !== room.bankerId) fail(T`Only the banker can do that.`);
  passBanker(room, room.phase === 'bank' ? T`${actor.name} doesn't want to bank.` : T`${actor.name} closes the bank.`);
}
// Only the host decides how many chips each player has (between rounds).
function setChips(room, actor, map) {
  if (actor.id !== room.hostId) fail(T`Only the host can set players' chips.`);
  if (room.phase === 'play' || room.phase === 'banker') fail(T`You can change chips between rounds.`);
  if (!map || typeof map !== 'object') fail(T`Pick a player.`);
  const changes = [];
  for (const [id, v] of Object.entries(map)) {
    const p = getPlayer(room, id);
    if (!p) continue;
    const n = toInt(v);
    if (!(n >= 0 && n <= 1000000)) fail(T`Chips must be between 0 and 1,000,000.`);
    if (n !== p.chips) changes.push([p, n]);
  }
  for (const [p, n] of changes) {
    const was = p.chips;
    p.chips = n; p.custom = true; p.base += n - was;
    log(room, T`The host set ${p.name}'s chips to ${n} (was ${was}).`);
  }
}
function skip(room, actor) {
  let target = null;
  if (room.phase === 'bank') target = bankerOf(room);
  else if (room.phase === 'play' || room.phase === 'banker') target = getPlayer(room, room.turnId);
  if (!target) fail(T`There is nobody to skip.`);
  if (target.id === actor.id) fail(T`Use the buttons to play your turn.`);
  const offline = target.conns === 0 && Date.now() - target.offlineSince > OFFLINE_SKIP_MS;
  if (!offline) fail(T`${target.name} is still connected, so nobody can skip them.`);
  if (room.phase === 'bank') return passBanker(room, T`${target.name} was skipped.`);
  if (room.pending) { room.deck.push(room.pending.card); room.pending = null; } // undo the undecided draw
  log(room, T`${target.name} was skipped.`);
  if (room.phase === 'banker') return finishRound(room);
  if (target.bet > 0) target.status = 'stood'; else { target.status = 'out'; target.note = 'skipped'; }
  advanceTurn(room);
}
function removePlayer(room, actor, targetId) {
  const t = getPlayer(room, targetId);
  if (!t) fail(T`That player has already left.`);
  if (actor.id !== room.hostId && actor.id !== t.id) fail(T`Only the host can remove other players.`);
  if (room.phase === 'play' || room.phase === 'banker') fail(T`Please wait until this round is over.`);
  if (t.id === room.bankerId) passBanker(room, T`${t.name} is leaving.`);
  room.players = room.players.filter((p) => p.id !== t.id);
  if (room.bankerId === t.id) room.bankerId = null;
  log(room, T`${t.name} left the table.`);
  for (const c of room.clients) {
    if (c.pid === t.id) { try { c.res.end('event: gone\ndata: {}\n\n'); } catch {} room.clients.delete(c); }
  }
  if (!room.players.length) { rooms.delete(room.code); return; }
  if (room.hostId === t.id) {
    room.hostId = (room.players.find((p) => p.conns > 0) || room.players[0]).id;
    log(room, T`${getPlayer(room, room.hostId).name} is now the host.`);
  }
  if (room.phase !== 'lobby' && room.players.length < 2) toLobby(room);
  else if (room.phase === 'bank' && !bankerOf(room)) passBanker(room, T``);
}
function changeSettings(room, actor, body) {
  if (actor.id !== room.hostId) fail(T`Only the host can change the table rules.`);
  if (room.phase === 'play' || room.phase === 'banker') fail(T`You can change the rules between rounds.`);
  const s = { ...room.settings };
  const num = (v, lo, hi, msg) => { const n = toInt(v); if (!(n >= lo && n <= hi)) fail(msg); return n; };
  if (room.phase === 'lobby' && body.startChips != null) s.startChips = num(body.startChips, 10, 100000, T`Starting chips must be between 10 and 100,000.`);
  if (body.maxBet != null) s.maxBet = body.maxBet === '' || Number(body.maxBet) === 0 ? 0 : num(body.maxBet, 1, 100000, T`Max bet must be between 1 and 100,000 (or empty for no limit).`);
  if (body.raiseMode != null) { if (!['any', 'limit', 'none'].includes(body.raiseMode)) fail(T`Bad raising rule.`); s.raiseMode = body.raiseMode; }
  if (s.raiseMode === 'limit' && body.raiseStep != null) s.raiseStep = num(body.raiseStep, 1, 100000, T`The raise limit must be at least 1 chip.`);
  if (body.lowerMode != null) { if (!['none', 'any', 'limit'].includes(body.lowerMode)) fail(T`Bad lowering rule.`); s.lowerMode = body.lowerMode; }
  if (body.elvaroon != null) s.elvaroon = body.elvaroon === true || body.elvaroon === 'on';
  if (body.turnSecs != null) { const t = toInt(body.turnSecs); if (!(t === 0 || (t >= 5 && t <= 300))) fail(T`Bad timer setting.`); s.turnSecs = t; }
  if (s.lowerMode === 'limit' && body.lowerStep != null) s.lowerStep = num(body.lowerStep, 1, 100000, T`The lowering limit must be at least 1 chip.`);
  const chipsChanged = s.startChips !== room.settings.startChips;
  room.settings = s;
  // Players the host gave their own amount keep it.
  if (room.phase === 'lobby' && chipsChanged) for (const p of room.players) if (!p.custom) { p.chips = s.startChips; p.base = s.startChips; }
  log(room, T`The host updated the table rules.`);
}

function chat(room, p, textIn) {
  const text = String(textIn || '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150);
  if (!text) fail(T`Write a message.`);
  const now = Date.now();
  if (now - p.lastChat < 700) fail(T`Slow down a little.`);
  p.lastChat = now;
  room.chat.push({ id: ++room.chatSeq, pid: p.id, name: p.name, text, t: now });
  if (room.chat.length > 40) room.chat.shift();
}
function showSummary(room, actor) {
  if (actor.id !== room.hostId) fail(T`Only the host can share the summary.`);
  room.summaryShown++;
  log(room, T`The host shared the evening summary.`);
}
// ---- turn timer: whoever must act gets turnSecs; when time runs out the game acts for them
function turnKey(room) {
  if (!room.settings.turnSecs) return null;
  const id = room.phase === 'bank' ? room.bankerId : (room.phase === 'play' || room.phase === 'banker') ? room.turnId : null;
  const p = id && getPlayer(room, id);
  return p ? `${room.phase}|${id}|${room.round}|${p.hand.length}|${room.pending ? 1 : 0}` : null;
}
function armTimer(room) {
  const k = turnKey(room);
  if (k !== room.timerKey) { room.timerKey = k; room.deadline = k ? Date.now() + room.settings.turnSecs * 1000 : 0; }
}
function timeUp(room) {
  if (room.phase === 'bank') {
    const b = bankerOf(room);
    if (b) passBanker(room, T`${b.name} ran out of time.`);
    return;
  }
  const p = getPlayer(room, room.turnId);
  if (!p) return;
  log(room, T`${p.name} ran out of time.`);
  if (room.pending) return elvaroon(room, p, false);
  if (room.phase === 'banker') return bankerStand(room, p);
  if (p.bet > 0) return playerStand(room, p);
  return playerPass(room, p);
}

function act(room, p, body) {
  switch (body.type) {
    case 'start': return startGame(room, p, body.banker);
    case 'setBanker': return setBanker(room, p, body.target);
    case 'settings': return changeSettings(room, p, body);
    case 'bank': return openBank(room, p, body.amount);
    case 'card': return room.phase === 'banker' ? bankerCard(room, p, !!body.elvaroon) : playerCard(room, p, body.bet, !!body.elvaroon);
    case 'stand': return room.phase === 'banker' ? bankerStand(room, p) : playerStand(room, p, body.bet);
    case 'pass': return playerPass(room, p);
    case 'elvaroon': return elvaroon(room, p, !!body.reject);
    case 'resume': return resume(room, p);
    case 'standAgain': return standAgain(room, p);
    case 'next': return nextRound(room, p);
    case 'closeBank': return closeBank(room, p);
    case 'setChips': return setChips(room, p, body.chips);
    case 'chat': return chat(room, p, body.text);
    case 'showSummary': return showSummary(room, p);
    case 'skip': return skip(room, p);
    case 'remove': return removePlayer(room, p, body.target);
    default: fail(T`Unknown action.`);
  }
}

// ------------------------------------------------------------------ what each player may see
const SETTLED = new Set(['bust', 'won21', 'natural']);
function view(room, pid) {
  const me = getPlayer(room, pid);
  const reveal = room.phase === 'results';
  const now = Date.now();
  const v = {
    code: room.code, you: pid, hostId: room.hostId, phase: room.phase, bankerId: room.bankerId,
    bank: room.bank, turnId: room.turnId, round: room.round, deck: room.deck.length,
    openBets: openBets(room, null), settings: room.settings, results: room.results,
    log: room.log.slice(-14).map((m) => m.en), logs: room.log.slice(-14),
    chat: room.chat.slice(-30), now, summaryShown: room.summaryShown,
    timeLeft: room.deadline ? Math.max(0, room.deadline - now) : 0,
    summary: room.players.map((p) => ({
      id: p.id, name: p.name, ...p.stats,
      net: p.chips + (OPEN.has(p.status) ? p.bet : 0) + (p.id === room.bankerId ? room.bank : 0) - p.base,
    })),
    players: room.players.map((p) => ({
      id: p.id, uid: p.uid, name: p.name, chips: p.chips, online: p.conns > 0,
      offlineFor: p.conns > 0 ? 0 : now - p.offlineSince,
      status: p.status, note: p.note, bet: p.bet, paid: p.paid, taken: p.taken,
      cardCount: p.hand.length,
      // Cards are secret: you see your own; others' only once their hand is settled or the round ends.
      cards: p.id === pid || reveal || SETTLED.has(p.status) ? p.hand
        : p.id === room.bankerId ? p.hand.map((c, i) => (i === 0 ? null : c)) : null,
    })),
  };
  if (me) {
    v.me = {
      cards: me.hand,
      pending: room.pending && room.pending.id === pid ? room.pending.card : null,
      range: room.phase === 'play' && room.turnId === pid ? betRange(room, me) : null,
      canElvaroon: canElvaroon(room, me) && room.turnId === pid && (room.phase === 'play' || room.phase === 'banker'),
      canResume: canResume(room, me), resumed: me.status === 'waiting' && !!me.resumed,
    };
  }
  return v;
}

// ------------------------------------------------------------------ HTTP + live updates (Server-Sent Events)
function send(client, data) {
  try { client.res.write(`data: ${JSON.stringify(data)}\n\n`); } catch {}
}
function broadcast(room) {
  armTimer(room);
  for (const c of room.clients) {
    if (getPlayer(room, c.pid)) send(c, view(room, c.pid));
  }
}
function openStream(req, res, url) {
  const room = rooms.get(String(url.searchParams.get('room') || '').toUpperCase());
  const token = url.searchParams.get('token');
  const p = room && token && room.players.find((x) => x.token === token);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
  });
  if (!p) { res.end('event: gone\ndata: {}\n\n'); return; }
  res.write('retry: 2000\n\n');
  const client = { res, pid: p.id };
  room.clients.add(client);
  p.conns++;
  room.lastActive = Date.now();
  broadcast(room);
  req.on('close', () => {
    room.clients.delete(client);
    const pl = getPlayer(room, p.id);
    if (pl) {
      pl.conns = Math.max(0, pl.conns - 1);
      if (pl.conns === 0) pl.offlineSince = Date.now();
      broadcast(room);
    }
  });
}
// Who has the game open right now (by device id), so friends can be invited.
const presence = new Map(); // uid -> { res: Set }
function openPresence(req, res, url) {
  const uid = cleanUid(url.searchParams.get('uid'));
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  if (!uid) { res.end(); return; }
  res.write('retry: 4000\n\n');
  let entry = presence.get(uid);
  if (!entry) { entry = { res: new Set() }; presence.set(uid, entry); }
  entry.res.add(res);
  req.on('close', () => { entry.res.delete(res); if (!entry.res.size && presence.get(uid) === entry) presence.delete(uid); });
}
function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', (chunk) => {
      d += chunk;
      if (d.length > 10000) { reject(new Error('too big')); req.destroy(); }
    });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
async function handleApi(req, res, name) {
  let body;
  try { body = await readBody(req); } catch { return json(res, 400, { error: 'Bad request.', error_he: 'בקשה לא תקינה.' }); }
  if (!body || typeof body !== 'object') return json(res, 400, { error: 'Bad request.', error_he: 'בקשה לא תקינה.' });
  try {
    if (name === 'create') {
      if (!String(body.name || '').trim()) fail(T`Please enter your name.`);
      const room = createRoom();
      const p = addPlayer(room, body.name, body.uid);
      return json(res, 200, { room: room.code, token: p.token });
    }
    if (name === 'online') {
      const uids = Array.isArray(body.uids) ? body.uids.slice(0, 100).map(String) : [];
      return json(res, 200, { online: uids.filter((u) => presence.has(u)) });
    }
    const room = rooms.get(String(body.room || '').toUpperCase().trim());
    if (!room) fail(T`No table with that code. Check the code, or ask for a new link.`);
    room.lastActive = Date.now();
    if (name === 'join') {
      const p = addPlayer(room, body.name, body.uid);
      broadcast(room);
      return json(res, 200, { room: room.code, token: p.token });
    }
    if (name === 'invite') {
      const p = room.players.find((x) => x.token === body.token);
      if (!p) fail(T`You are no longer at this table.`);
      const to = cleanUid(body.to);
      if (!to) fail(T`Pick a friend to invite.`);
      const now = Date.now();
      if (now - (p.invites[to] || 0) < 5000) fail(T`You already invited them — wait a few seconds.`);
      p.invites[to] = now;
      const conns = presence.get(to);
      if (conns) for (const r of conns.res) { try { r.write(`event: invite\ndata: ${JSON.stringify({ room: room.code, from: p.name })}\n\n`); } catch {} }
      return json(res, 200, { online: !!conns });
    }
    if (name === 'act') {
      const p = room.players.find((x) => x.token === body.token);
      if (!p) fail(T`You are no longer at this table.`);
      act(room, p, body);
      if (rooms.has(room.code)) broadcast(room);
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: 'Not found.', error_he: 'לא נמצא.' });
  } catch (e) {
    if (e instanceof GameError) return json(res, 400, { error: e.message, error_he: e.he });
    throw e;
  }
}
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};
function serveStatic(req, res, pathname) {
  let rel;
  try { rel = pathname === '/' ? '/index.html' : decodeURIComponent(pathname); } catch { rel = '/index.html'; }
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(404); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  Promise.resolve().then(() => {
    if (req.method === 'GET' && url.pathname === '/events') return openStream(req, res, url);
    if (req.method === 'GET' && url.pathname === '/presence') return openPresence(req, res, url);
    if (req.method === 'GET' && url.pathname === '/ping') return json(res, 200, { ok: true });
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) return handleApi(req, res, url.pathname.slice(5));
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url.pathname);
    res.writeHead(405); res.end();
  }).catch((e) => {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: 'Something went wrong on the server.', error_he: 'משהו השתבש בשרת.' });
  });
});

// Keep live connections open through proxies, and tidy up abandoned tables.
setInterval(() => {
  for (const room of rooms.values()) for (const c of room.clients) { try { c.res.write(': ping\n\n'); } catch {} }
  for (const e of presence.values()) for (const r of e.res) { try { r.write(': ping\n\n'); } catch {} }
}, 20000).unref();
// Turn timer: act for anyone whose time is up.
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (!room.deadline || now < room.deadline) continue;
    room.deadline = 0;
    try { timeUp(room); } catch (e) { if (!(e instanceof GameError)) console.error(e); }
    room.timerKey = null;
    if (rooms.has(room.code)) broadcast(room);
  }
}, 1000).unref();
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.clients.size === 0 && now - room.lastActive > ROOM_IDLE_MS) rooms.delete(code);
  }
}, 5 * 60 * 1000).unref();

if (require.main === module) {
  server.listen(PORT, () => console.log(`Kvitlech is running on http://localhost:${PORT}`));
}
module.exports = { server, rooms, totals, best, isNatural, betRange, presence };
