// Offline single-player match simulation: rounds, economy, bomb, bots. Runs in the browser.
import * as S from './shared.js';

const TICK = 1 / 30;
const SNAP_EVERY = 1; // ticks (30 Hz)
const BOT_NAMES = ['Viper', 'Kestrel', 'Onyx', 'Rook', 'Mako', 'Juno', 'Talon', 'Nyx', 'Bishop', 'Cinder', 'Vega', 'Ghost', 'Rift', 'Sable', 'Echo', 'Drift', 'Flint', 'Hex', 'Orbit', 'Quill'];
const r2 = (v) => Math.round(v * 100) / 100, r3 = (v) => Math.round(v * 1000) / 1000;
const rnd = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[(Math.random() * arr.length) | 0];
let simT = 0;
const now = () => simT;
const angDiff = (a, b) => { let d = b - a; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return d; };
const gauss = () => { let u = 0, v = 0; while (!u) u = Math.random(); while (!v) v = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };


export const DIFFICULTY = {
  easy:   { label: 'Recruit', skill: 0.5,  react: 1.9,  fov: 0.85, range: 45,  head: 0.06, dmg: 0.7 },
  normal: { label: 'Regular', skill: 1.0,  react: 1.0,  fov: 1.15, range: 80,  head: 0.25, dmg: 1.0 },
  hard:   { label: 'Veteran', skill: 1.45, react: 0.75, fov: 1.35, range: 100, head: 0.4,  dmg: 1.0 },
  elite:  { label: 'Elite',   skill: 2.1,  react: 0.55, fov: 1.55, range: 120, head: 0.55, dmg: 1.0 },
};
let nextId = 1;

class Room {
  constructor(code, difficulty) {
    this.code = code; this.mode = '5v5'; this.game = 'sd'; // game: 'sd' (Search & Destroy) | 'tdm' (Team Deathmatch)
    this.rockets = []; this.mines = [];
    this.ff = true; // friendly fire (hosted lobbies can turn it off)
    this.setDifficulty(difficulty || 'normal');
    this.players = new Map();
    this.tick = 0;
    this.emptySince = now();
    this.botNameIdx = (Math.random() * BOT_NAMES.length) | 0;
    this.resetMatch();
  }
  setDifficulty(key) {
    this.diffKey = DIFFICULTY[key] ? key : 'normal';
    this.diff = DIFFICULTY[this.diffKey];
    if (this.players) for (const p of this.players.values()) if (p.isBot) p.skill = this.diff.skill * rnd(0.88, 1.12);
  }
  setMode(v) {
    const m = v === '1v5' ? '1v5' : '5v5';
    if (m === this.mode) return;
    this.mode = m; this.resetMatch();
  }
  setFF(v) { this.ff = !!v; this.broadcast({ t: 'event', kind: 'ff', on: this.ff ? 1 : 0 }); }
  // ------------------------------------------------------------------ roles
  freeRole(team, except) {
    const used = new Set(this.team(team).filter((q) => q !== except).map((q) => q.role));
    const free = S.ROLE_KEYS.filter((k) => !used.has(k));
    return pick(free.length ? free : S.ROLE_KEYS);
  }
  assignMatchRoles() { // a fresh role for everyone at the start of every match, no repeats inside a team
    for (const team of ['T', 'D']) {
      const keys = shuffle([...S.ROLE_KEYS]);
      const members = this.team(team);
      const taken = new Set(members.filter((p) => !p.isBot && p.rolePref).map((p) => p.rolePref));
      const free = keys.filter((k) => !taken.has(k));
      let i = 0;
      for (const p of members) p.role = (!p.isBot && p.rolePref) || free[i++ % free.length] || keys[0];
    }
  }
  // gadget uses and perk state refill every round (S&D) or every life (TDM)
  refreshKit(p) {
    if (!p.role) p.role = this.freeRole(p.team, p);
    p.gad = S.ROLES[p.role].uses; p.boostUntil = 0; p.predUntil = 0; p.focusUntil = 0; p.marks = {};
    if (p.role === 'anchor') p.armor = Math.max(p.armor || 0, S.PERK.anchorArmor);
  }
  mark(q, team, dur) {
    if (!q.alive || q.team === team || q.role === 'ghost') return; // Cold Blood
    q.marks = q.marks || {};
    q.marks[team] = Math.max(q.marks[team] || 0, now() + dur);
    this.shareMark(q, team);
  }
  shareMark(q, team) { // bots on the marking team learn where the target is
    for (const b of this.players.values()) {
      if (!b.isBot || !b.alive || b.team !== team || b.brain?.target) continue;
      if (Math.hypot(b.x - q.x, b.z - q.z) < 50) b.brain.mem = { id: q.id, x: q.x, y: q.y, z: q.z, until: now() + 1.5, fragged: b.brain.mem?.fragged };
    }
  }
  eyeOf(p, o) {
    const e = [p.x, p.y + S.eyeH(p.crouch), p.z];
    if (!Array.isArray(o) || o.length !== 3 || o.some((v) => !Number.isFinite(+v))) return e;
    const oo = o.map(Number);
    return Math.hypot(oo[0] - e[0], oo[1] - e[1], oo[2] - e[2]) < 2 ? oo : e;
  }
  // the player (if any) a ray from o along d hits first, before walls
  rayFirstPlayer(o, d, maxD, skip) {
    const tWall = S.rayWorld(o, d, maxD);
    let best = null;
    for (const q of this.players.values()) {
      if (q === skip || !q.alive) continue;
      const h = S.rayPlayer(o, d, q);
      if (h && h.t < tWall && (!best || h.t < best.t)) best = { t: h.t, q };
    }
    return { best, tWall };
  }
  useGadget(p, o, d) {
    if (!p.alive || this.phase !== 'live' || !(p.gad > 0) || !p.role) return false;
    const t = now(), P = S.PERK, R = S.ROLES[p.role];
    let dir = Array.isArray(d) && d.length === 3 ? d.map(Number) : [Math.sin(p.yaw), 0, Math.cos(p.yaw)];
    const L = Math.hypot(...dir); if (!(L > 0.01)) return false; dir = dir.map((v) => v / L);
    const eye = this.eyeOf(p, o);
    const done = (extra) => { p.gad--; this.sendTo(p, { t: 'event', kind: 'gadget', role: p.role, left: p.gad, ...extra }); return true; };
    const fail = (msg) => { this.sendTo(p, { t: 'event', kind: 'gadgetFail', msg }); return false; };
    switch (p.role) {
      case 'rusher':
        p.boostUntil = t + P.boostTime;
        this.broadcast({ t: 'event', kind: 'overdrive', id: p.id });
        return done();
      case 'support': {
        const { best } = this.rayFirstPlayer(eye, dir, P.stimRange, p);
        let q = best && best.q.team === p.team ? best.q : p;
        if (q.hp >= 100) return fail(q === p ? 'You are at full health' : q.name + ' is at full health');
        const before = q.hp; q.hp = Math.min(100, q.hp + P.stimHeal);
        this.broadcast({ t: 'event', kind: 'stim', id: p.id, tid: q.id, by: p.name, amt: Math.round(q.hp - before) });
        return done({ tid: q.id });
      }
      case 'anchor': {
        if (p.y > 0.6 && S.propTop(p.x, p.z) < p.y - 0.3) return fail('Stand on solid ground to plant a mine');
        const mine = this.mines.filter((m) => m.owner === p.id);
        if (mine.length >= S.MINE.max) this.mines.splice(this.mines.indexOf(mine[0]), 1); // oldest one goes
        this.mines.push({ id: nextId++, owner: p.id, team: p.team, x: p.x, y: p.y, z: p.z, armAt: t + S.MINE.arm });
        return done();
      }
      case 'flanker': {
        const tw = S.rayWorld(eye, dir, 70);
        const hit = [eye[0] + dir[0] * tw, eye[1] + dir[1] * tw, eye[2] + dir[2] * tw];
        let n = 0;
        for (const q of this.players.values()) if (q.alive && q.team !== p.team && Math.hypot(q.x - hit[0], q.y - hit[1], q.z - hit[2]) < P.dartR) { this.mark(q, p.team, P.dartTime); n++; }
        this.broadcast({ t: 'event', kind: 'scan', tm: p.team, x: r2(hit[0]), y: r2(hit[1]), z: r2(hit[2]), r: P.dartR, n, by: p.id });
        return done({ n });
      }
      case 'roamer': {
        let n = 0;
        for (const q of this.players.values()) if (q.alive && q.team !== p.team && Math.hypot(q.x - p.x, q.z - p.z) < P.pulseR) { this.mark(q, p.team, P.pulseTime); n++; }
        this.broadcast({ t: 'event', kind: 'scan', tm: p.team, x: r2(p.x), y: r2(p.y + 1), z: r2(p.z), r: P.pulseR, n, by: p.id });
        return done({ n });
      }
      case 'juggernaut':
        if ((p.armor || 0) >= 100) return fail('Armor is already full');
        p.armor = Math.min(100, (p.armor || 0) + P.platingArmor);
        return done();
      case 'demolisher': {
        const tw = S.rayWorld(eye, dir, 25);
        if (tw >= 25) return fail('Aim at a surface within 25 m');
        const k = Math.max(0.1, tw - 0.3);
        this.explodeRocket(eye[0] + dir[0] * k, eye[1] + dir[1] * k, eye[2] + dir[2] * k, p.id, null, S.BREACH, 'mine');
        return done();
      }
      case 'reaper':
        if (p.hp >= 100) return fail('You are at full health');
        p.hp = Math.min(100, p.hp + P.pactHeal); p.boostUntil = t + P.boostTime;
        this.broadcast({ t: 'event', kind: 'overdrive', id: p.id });
        return done();
      case 'quartermaster': {
        let any = false;
        for (const k of ['frag', 'flash', 'smoke']) if ((p[k] || 0) < S.GEAR[k].max) { p[k] = (p[k] || 0) + 1; any = true; }
        if (!any) return fail('Grenades are full');
        return done();
      }
      case 'berserker':
        p.adrenUntil = t + S.ADREN.time; p.healLeft = S.ADREN.heal;
        this.broadcast({ t: 'event', kind: 'adren', id: p.id });
        return done();
      case 'ghost':
        this.smokes.push({ id: nextId++, x: p.x, z: p.z, t: S.NADE.smokeTime * 0.7, grow: 0 });
        return done();
      case 'marksman': {
        let n = 0;
        for (const q of this.players.values()) if (q.alive && q.team !== p.team && Math.hypot(q.x - p.x, q.z - p.z) < P.sweepR) { this.mark(q, p.team, P.sweepTime); n++; }
        this.broadcast({ t: 'event', kind: 'scan', tm: p.team, x: r2(p.x), y: r2(p.y + 1), z: r2(p.z), r: P.sweepR, n, by: p.id });
        return done({ n });
      }
      case 'duelist':
        p.focusUntil = t + P.focusTime;
        return done();
      case 'predator': {
        const { best } = this.rayFirstPlayer(eye, dir, 90, p);
        if (!best || best.q.team === p.team) return fail('No enemy in your sights');
        this.mark(best.q, p.team, P.huntTime);
        return done({ tid: best.q.id });
      }
    }
    return false;
  }
  updateMines() {
    if (!this.mines.length) return;
    const t = now();
    for (let i = this.mines.length - 1; i >= 0; i--) {
      const m = this.mines[i];
      if (t < m.armAt) continue;
      const trip = [...this.players.values()].some((q) => q.alive && q.team !== m.team && Math.hypot(q.x - m.x, q.z - m.z) < S.MINE.trigger && Math.abs(q.y - m.y) < 1.6);
      if (!trip) continue;
      this.mines.splice(i, 1);
      this.explodeRocket(m.x, m.y + 0.2, m.z, m.owner, null, S.MINE, 'mine');
    }
  }
  setGame(v) {
    const g = v === 'tdm' ? 'tdm' : 'sd';
    if (g === this.game) return;
    this.game = g; this.resetMatch();
  }
  resetMatch() {
    this.score = { T: 0, D: 0 };
    this.round = 0;
    this.lossStreak = { T: 0, D: 0 };
    this.rockets = [];
    const tdm = this.game === 'tdm';
    for (const p of this.players.values()) {
      p.money = tdm ? S.TDM.start : S.ECON.start; p.primary = null; p.secondary = 'sidearm'; p.armor = 0; p.kit = false; stripGear(p);
      p.kills = 0; p.deaths = 0; p.alive = false; p.tdmArmor = false; p.respawnAt = null;
    }
    this.assignMatchRoles();
    this.mines = [];
    this.matchNo = (this.matchNo || 0) + 1;
    if (tdm) this.startTdm(); else this.startRound();
  }
  // ------------------------------------------------------------------ team deathmatch
  startTdm() {
    this.round = 1;
    this.rebalance();
    this.phase = 'live';
    this.timer = S.TDM.time;
    this.roundWinner = null;
    this.bomb = { state: 'none', carrier: null, x: 0, z: 0, timer: 0, site: null };
    this.planter = null; this.hit = null;
    this.nades = []; this.smokes = []; this.fires = []; this.rockets = []; this.mines = [];
    this.targetSite = pick(['A', 'B']);
    for (const team of ['T', 'D']) {
      const list = this.team(team);
      list.forEach((p, i) => { p.brain = null; this.spawnTdm(p, i); });
      assignRoles(list, team);
    }
    this.broadcast({ t: 'event', kind: 'tdmStart', kills: S.TDM.kills });
    this.sendSnap(true);
  }
  // safest spawn: away from enemies and out of their sight, with a preference for the team's own spawn
  pickSpawn(team) {
    const enemies = [...this.players.values()].filter((q) => q.alive && q.team !== team);
    const cands = S.SPAWNS[team].map((t) => ({ t, home: true }));
    for (const t of S.SPAWNS[team === 'T' ? 'D' : 'T']) cands.push({ t });
    for (let i = 0; i < 40; i++) {
      const tx = (Math.random() * S.W) | 0, tz = (Math.random() * S.H) | 0;
      if (!S.navBlocked(tx, tz) && S.propTop(...S.tileCenter(tx, tz)) === 0) cands.push({ t: [tx, tz] });
    }
    let best = cands[0], bs = -Infinity;
    for (const c of cands) {
      const [x, z] = S.tileCenter(...c.t);
      let minD = 60, seen = false;
      for (const e of enemies) {
        const d = Math.hypot(e.x - x, e.z - z);
        if (d < minD) minD = d;
        if (d < 50 && S.losClear(e.x, e.z, x, z)) seen = true;
      }
      const sc = Math.min(minD, 32) - (seen ? 45 : 0) + (c.home ? 6 : 0) - (inFire(this, x, z, 1) ? 50 : 0) + rnd(0, 4);
      if (sc > bs) { bs = sc; best = c; }
    }
    return S.tileCenter(...best.t);
  }
  spawnTdm(p, idx) {
    let x, z;
    if (idx != null) [x, z] = S.tileCenter(...S.SPAWNS[p.team][idx % 5]);
    else [x, z] = this.pickSpawn(p.team);
    x += rnd(-0.3, 0.3); z += rnd(-0.3, 0.3);
    Object.assign(p, { x, y: 0, z, hp: 100, alive: true, using: false, useProg: 0, pitch: 0, crouch: false, sprint: false, molly: 1, adren: 1, adrenUntil: 0, healLeft: 0, burnAcc: 0 });
    p.armor = p.tdmArmor ? 100 : 0;
    this.refreshKit(p);
    p.yaw = idx != null ? (p.team === 'T' ? Math.PI : 0) : Math.atan2(S.W * S.TILE / 2 - x, S.H * S.TILE / 2 - z);
    p.cur = p.primary ? 'primary' : 'secondary';
    const role = p.brain?.role || 'roamer';
    p.brain = { path: null, pi: 0, goal: null, target: null, reactAt: 0, think: 0, site: pick(['A', 'B']), hold: null, stuck: 0, lastPos: [x, z], alertYaw: null, alertUntil: 0, burst: 0, role, aggr: role === 'rusher' || p.role === 'predator', roleT: 0 };
    p.protectUntil = now() + S.TDM.protect;
    p.buyUntil = now() + S.TDM.buyWindow;
    p.respawnAt = null;
    p.resync = true;
    if (p.isBot) botBuy(p);
  }
  endTdm() {
    if (this.phase === 'matchEnd') return;
    this.phase = 'matchEnd';
    this.timer = S.TDM.endTime;
    const w = this.score.T === this.score.D ? 'draw' : this.score.T > this.score.D ? 'T' : 'D';
    this.broadcast({ t: 'event', kind: 'matchEnd', winner: w, score: this.score, tdm: 1 });
  }
  updateTdm(dt) {
    if (this.phase === 'live') {
      for (const p of this.players.values()) if (p.isBot && p.alive) updateBot(this, p, dt);
      this.updateNades(dt);
      this.updateFires(dt);
      this.updateBuffs(dt);
      this.updateRockets(dt);
      const t = now();
      for (const p of this.players.values()) if (!p.alive && p.respawnAt != null && t >= p.respawnAt) this.spawnTdm(p);
      if (this.timer <= 0) this.endTdm();
    } else if (this.phase === 'matchEnd') {
      this.updateRockets(dt);
      if (this.timer <= 0) this.resetMatch();
    }
  }
  humans(team) { return [...this.players.values()].filter((p) => !p.isBot && (!team || p.team === team)); }
  bots(team) { return [...this.players.values()].filter((p) => p.isBot && (!team || p.team === team)); }
  team(team) { return [...this.players.values()].filter((p) => p.team === team); }

  newBot(team, money) {
    const name = 'BOT ' + BOT_NAMES[this.botNameIdx++ % BOT_NAMES.length];
    const p = makePlayer(name, team, null);
    p.isBot = true; p.money = money ?? S.ECON.start;
    p.skill = this.diff.skill * rnd(0.88, 1.12);
    p.role = this.freeRole(team);
    this.players.set(p.id, p);
    return p;
  }
  rebalance() {
    for (const team of ['T', 'D']) {
      const hs = this.humans(team);
      let bs = this.bots(team);
      const need = this.mode === '1v5' && hs.length ? 0 : Math.max(0, 5 - hs.length); // 1v5: the human's side gets no bots
      while (bs.length > need) { const b = bs.pop(); this.players.delete(b.id); }
      const avg = this.team(team).length ? this.team(team).reduce((s, p) => s + p.money, 0) / this.team(team).length : S.ECON.start;
      while (bs.length < need) bs.push(this.newBot(team, Math.round(avg / 50) * 50));
    }
  }
  startRound() {
    this.round++;
    this.rebalance();
    this.phase = 'buy';
    this.timer = S.ROUND.buyTime;
    this.roundWinner = null;
    const ts = this.team('T');
    // a human attacker always gets the bomb so the player can plant (random among humans in multiplayer)
    const humans = ts.filter((q) => q.ws);
    const carrier = humans.length ? pick(humans) : ts.length ? pick(ts) : null;
    this.bomb = { state: carrier ? 'carried' : 'none', carrier: carrier?.id, x: 0, z: 0, timer: 0, site: null };
    this.planter = null;
    this.hit = null; // last place defenders saw attackers: { site, t }
    this.nades = []; this.smokes = []; this.fires = []; this.rockets = []; this.mines = [];
    this.targetSite = pick(['A', 'B']);
    for (const team of ['T', 'D']) {
      const list = this.team(team);
      const sites = ['A', 'A', 'B', 'B', Math.random() < 0.5 ? 'A' : 'B'];
      list.forEach((p, i) => {
        const [tx, tz] = S.SPAWNS[team][i % 5];
        const [x, z] = S.tileCenter(tx, tz);
        Object.assign(p, { x: x + rnd(-0.3, 0.3), y: 0, z: z + rnd(-0.3, 0.3), hp: 100, alive: true, using: false, useProg: 0, pitch: 0, crouch: false, sprint: false, molly: 1, adren: 1, adrenUntil: 0, healLeft: 0, burnAcc: 0 });
        p.yaw = team === 'T' ? Math.PI : 0; // T faces -z (north), D faces +z
        p.cur = p.primary ? 'primary' : 'secondary';
        p.brain = { path: null, pi: 0, goal: null, target: null, reactAt: 0, think: 0, site: sites[i % 5], hold: null, stuck: 0, lastPos: [x, z], alertYaw: null, alertUntil: 0, burst: 0 };
        p.roundMoney = p.money;
        if (p.isBot) botBuy(p);
        this.refreshKit(p);
      });
      assignRoles(list, team);
    }
    this.broadcast({ t: 'event', kind: 'roundStart', round: this.round });
    this.sendSnap(true);
  }
  endRound(winner, reason) {
    if (this.phase === 'end' || this.phase === 'matchEnd') return;
    this.phase = 'end';
    this.timer = S.ROUND.endTime;
    this.roundWinner = winner;
    this.score[winner]++;
    const loser = winner === 'T' ? 'D' : 'T';
    this.lossStreak[winner] = 0;
    this.lossStreak[loser] = Math.min(this.lossStreak[loser] + 1, 4);
    const lossPay = Math.min(S.ECON.loss + S.ECON.lossBonus * (this.lossStreak[loser] - 1), S.ECON.lossMax);
    for (const p of this.players.values()) {
      if (p.team === winner) addMoney(p, S.ECON.win);
      else addMoney(p, lossPay + (p.team === 'T' && this.bomb.state === 'exploded' ? 0 : 0));
      if (p.team === 'T' && this.bomb.state === 'defused') addMoney(p, 600); // plant consolation
    }
    this.broadcast({ t: 'event', kind: 'roundEnd', winner, reason, score: this.score });
  }
  afterRound() {
    const played = this.score.T + this.score.D;
    if (this.score.T >= S.ROUND.winRounds || this.score.D >= S.ROUND.winRounds || played >= S.ROUND.halftime * 2) {
      this.phase = 'matchEnd';
      this.timer = S.ROUND.matchEndTime;
      const w = this.score.T === this.score.D ? 'draw' : this.score.T > this.score.D ? 'T' : 'D';
      this.broadcast({ t: 'event', kind: 'matchEnd', winner: w, score: this.score });
      return;
    }
    // dead players lose gear
    for (const p of this.players.values()) if (!p.alive) { p.primary = null; p.secondary = 'sidearm'; p.armor = 0; p.kit = false; stripGear(p); }
    if (played === S.ROUND.halftime) {
      for (const p of this.players.values()) {
        p.team = p.team === 'T' ? 'D' : 'T';
        p.money = S.ECON.start; p.primary = null; p.secondary = 'sidearm'; p.armor = 0; p.kit = false; stripGear(p);
      }
      this.score = { T: this.score.D, D: this.score.T };
      this.lossStreak = { T: 0, D: 0 };
      this.broadcast({ t: 'event', kind: 'halftime', score: this.score });
    }
    this.startRound();
  }

  addHuman(ws, name, pref, rolePref) {
    if (this.humans().length >= 10) return null;
    const hT = this.humans('T').length, hD = this.humans('D').length;
    let team = pref === 'T' || pref === 'D' ? pref : (hT <= hD ? 'T' : 'D');
    if (this.humans(team).length >= 5) team = team === 'T' ? 'D' : 'T';
    const p = makePlayer(name, team, ws);
    p.rolePref = S.ROLE_KEYS.includes(rolePref) ? rolePref : null;
    p.role = p.rolePref;
    if (this.game === 'tdm') {
      const b = this.bots(team)[0];
      if (b) { this.players.delete(b.id); p.role = p.rolePref || b.role; }
      p.money = S.TDM.start;
      if (this.phase === 'live') { this.players.set(p.id, p); this.spawnTdm(p); }
      else { p.alive = false; }
    } else if (this.phase === 'buy') {
      // take over a bot immediately
      const bots = this.bots(team);
      const b = bots[0];
      if (b) {
        Object.assign(p, { x: b.x, y: 0, z: b.z, yaw: b.yaw, money: b.roundMoney ?? b.money, primary: null, secondary: 'sidearm', alive: true, hp: 100, cur: 'secondary', role: p.rolePref || b.role });
        this.refreshKit(p);
        if (this.bomb.carrier === b.id) this.bomb.carrier = p.id;
        this.players.delete(b.id);
      }
      // the bomb goes to a human attacker if only bots held it
      const holder = this.players.get(this.bomb.carrier);
      if (team === 'T' && this.bomb.state === 'carried' && (!holder || !holder.ws)) this.bomb.carrier = p.id;
    } else {
      p.alive = false;
      const t = this.team(team);
      p.money = t.length ? Math.round(t.reduce((s, q) => s + q.money, 0) / t.length / 50) * 50 : S.ECON.start;
    }
    if (!p.role) p.role = this.freeRole(team, p);
    this.players.set(p.id, p);
    // a bot holding the picked role switches to a free one
    if (p.rolePref) for (const q of this.bots(team)) if (q.role === p.rolePref) { q.role = this.freeRole(team, q); this.refreshKit(q); }
    this.emptySince = null;
    this.broadcast({ t: 'event', kind: 'joined', name: p.name, team });
    return p;
  }
  removeHuman(p) {
    if (!this.players.has(p.id)) return;
    // a bot takes over the slot right where the player left off
    p.isBot = true; p.ws = null; p.name = 'BOT ' + p.name.slice(0, 10); p.skill = this.diff.skill;
    p.using = false;
    p.brain = { path: null, pi: 0, goal: null, target: null, reactAt: 0, think: 0, site: pick(['A', 'B']), hold: null, stuck: 0, lastPos: [p.x, p.z], alertYaw: null, alertUntil: 0, burst: 0 };
    this.broadcast({ t: 'event', kind: 'left', name: p.name });
    if (!this.humans().length) this.emptySince = now();
  }

  broadcast(msg) {
    const s = [...this.players.values()].some((p) => p.ws && !p.ws.local) ? JSON.stringify(msg) : null;
    for (const p of this.players.values()) if (p.ws && p.ws.readyState === 1) p.ws.send(p.ws.local ? msg : s);
  }

  // ------------------------------------------------------------------ simulation
  update(dt) {
    this.tick++;
    if (this.online) this.recordHistory();
    this.timer -= dt;
    if (this.game === 'tdm') {
      this.updateTdm(dt);
      if (this.tick % SNAP_EVERY === 0) this.sendSnap();
      return;
    }
    if (this.phase === 'buy') {
      if (this.timer <= 0) { this.phase = 'live'; this.timer = S.ROUND.liveTime; this.broadcast({ t: 'event', kind: 'live' }); }
    } else if (this.phase === 'live') {
      for (const p of this.players.values()) if (p.isBot && p.alive) updateBot(this, p, dt);
      this.updateNades(dt);
      this.updateFires(dt);
      this.updateBuffs(dt);
      this.updateRockets(dt);
      this.updateObjective(dt);
      if (this.bomb.state === 'planted') {
        this.bomb.timer -= dt;
        if (this.bomb.timer <= 0) this.explode();
      } else if (this.timer <= 0) {
        this.endRound('D', 'Time ran out');
      }
      this.checkElimination();
    } else if (this.phase === 'end') {
      for (const p of this.players.values()) if (p.isBot && p.alive) updateBot(this, p, dt);
      this.updateNades(dt);
      this.updateFires(dt);
      this.updateBuffs(dt);
      this.updateRockets(dt);
      if (this.bomb.state === 'planted') { this.bomb.timer -= dt; if (this.bomb.timer <= 0) this.explode(); }
      if (this.timer <= 0) this.afterRound();
    } else if (this.phase === 'matchEnd') {
      if (this.timer <= 0) this.resetMatch();
    }
    if (this.tick % SNAP_EVERY === 0) this.sendSnap();
  }
  updateObjective(dt) {
    const b = this.bomb;
    // pick up dropped bomb
    if (b.state === 'dropped') {
      for (const p of this.team('T')) if (p.alive && Math.hypot(p.x - b.x, p.z - b.z) < 1.4) {
        b.state = 'carried'; b.carrier = p.id;
        this.sendTo(p, { t: 'event', kind: 'bombPickup' });
        break;
      }
    }
    for (const p of this.players.values()) {
      if (!p.alive || !p.using) { p.useProg = 0; continue; }
      const moved = Math.hypot(p.x - (p.useX ?? p.x), p.z - (p.useZ ?? p.z)) > 0.25;
      if (moved) { p.useProg = 0; p.useX = p.x; p.useZ = p.z; continue; }
      if (p.team === 'T' && b.state === 'carried' && b.carrier === p.id && S.inSite(p.x, p.z) && p.y < 0.3) {
        p.useProg += dt;
        if (p.useProg >= S.ROUND.plantTime) {
          b.state = 'planted'; b.x = p.x; b.z = p.z; b.y = 0; b.timer = S.ROUND.bombTime; b.site = S.inSite(p.x, p.z); b.carrier = null;
          p.using = false; p.useProg = 0; addMoney(p, S.ECON.plant);
          this.planter = p.id;
          this.broadcast({ t: 'event', kind: 'planted', site: b.site, by: p.name });
        }
      } else if (p.team === 'D' && b.state === 'planted' && Math.hypot(p.x - b.x, p.z - b.z) < 1.8 && Math.abs(p.y - (b.y || 0)) < 1.2) {
        p.useProg += dt;
        if (p.useProg >= (p.kit ? S.ROUND.defuseKitTime : S.ROUND.defuseTime)) {
          b.state = 'defused'; p.using = false; p.useProg = 0; addMoney(p, S.ECON.defuse);
          this.broadcast({ t: 'event', kind: 'defused', by: p.name });
          this.endRound('D', 'Bomb defused');
        }
      } else p.useProg = 0;
    }
  }
  explode() {
    const b = this.bomb;
    b.state = 'exploded';
    this.broadcast({ t: 'event', kind: 'exploded', x: b.x, z: b.z });
    // The attackers win the moment the bomb goes off. This has to be decided BEFORE the blast damage is
    // applied: otherwise attackers standing near their own bomb die in the blast, the "attackers
    // eliminated" check fires first and the defenders are handed the round.
    this.endRound('T', 'Target destroyed');
    for (const p of this.players.values()) {
      if (!p.alive) continue;
      const d = Math.hypot(p.x - b.x, p.z - b.z);
      if (d < 22) this.damage(p, null, Math.round(500 * (1 - d / 22) ** 1.5), false, 'bomb');
    }
  }
  checkElimination() {
    if (this.phase !== 'live' || this.game === 'tdm') return;
    const tAlive = this.team('T').some((p) => p.alive);
    const dAlive = this.team('D').some((p) => p.alive);
    if (!dAlive) this.endRound('T', 'Defenders eliminated');
    else if (!tAlive && this.bomb.state !== 'planted' && this.bomb.state !== 'exploded') this.endRound('D', 'Attackers eliminated');
  }
  damage(target, attacker, dmg, head, weapon, burn) {
    if (!target.alive) return;
    if (this.game === 'tdm' && (target.protectUntil || 0) > now()) return; // spawn protection
    const foe = attacker && attacker !== target && attacker.team !== target.team;
    if (!this.ff && attacker && attacker !== target && attacker.team === target.team) return; // friendly fire off
    if (foe && weapon !== 'bomb') {
      if ((attacker.predUntil || 0) > now()) dmg *= S.PERK.predBuff; // Bloodlust
      if (attacker.role === 'flanker' && !burn) { // Backstab: the target is facing away from the attacker
        const dx = attacker.x - target.x, dz = attacker.z - target.z, l = Math.hypot(dx, dz) || 1;
        if ((Math.sin(target.yaw) * dx + Math.cos(target.yaw) * dz) / l < -0.2) dmg *= S.PERK.backstab;
      }
      if ((attacker.focusUntil || 0) > now()) dmg *= S.PERK.focusMul; // Focus
      if (attacker.role === 'berserker' && attacker.hp < S.PERK.rampageHp) dmg *= S.PERK.rampage; // Rampage
      if (attacker.role === 'marksman' && head) dmg *= S.PERK.eagle; // Eagle Eye
      if (attacker.role === 'duelist' && attacker.crouch) dmg *= S.PERK.duelCrouch; // Steady Aim
      if (target.role === 'roamer') this.mark(attacker, target.team, S.PERK.trackTime); // Tracker
    }
    if (target.role === 'juggernaut' && weapon !== 'bomb') dmg *= S.PERK.juggTaken; // Thick Skin
    if (target.role === 'demolisher' && (weapon === 'rpg' || weapon === 'mine' || weapon === 'frag')) dmg *= S.PERK.blastTaken; // Blast Plating
    target.lastHurt = now();
    if (target.cheats?.immortal) { target.hp = 100; if (attacker && attacker !== target && !burn) this.sendTo(attacker, { t: 'hitConfirm', head, kill: false }); return; }
    let hpDmg = dmg;
    if (target.armor > 0 && weapon !== 'bomb' && weapon !== 'fire' && weapon !== 'melee') {
      const absorbed = Math.min(target.armor, dmg * (weapon === 'rpg' ? S.ROCKET.armor : 0.45));
      target.armor = Math.max(0, Math.round(target.armor - absorbed));
      hpDmg = dmg - absorbed;
    }
    hpDmg = Math.max(1, Math.round(hpDmg));
    target.hp -= hpDmg;
    if (attacker && attacker !== target) {
      if (!burn || target.hp <= 0) this.sendTo(attacker, { t: 'hitConfirm', head, kill: target.hp <= 0 });
      if (target.isBot && !burn) { target.brain.alertYaw = Math.atan2(attacker.x - target.x, attacker.z - target.z); target.brain.alertUntil = now() + 2.5; target.brain.alertId = attacker.id; }
    }
    this.sendTo(target, { t: 'hurt', dmg: hpDmg, burn: burn ? 1 : 0, fx: attacker ? attacker.x : target.x, fz: attacker ? attacker.z : target.z });
    if (target.isBot && burn) target.brain.burning = now() + 0.4;
    if (target.hp <= 0) {
      target.hp = 0; target.alive = false; target.using = false; target.deaths++;
      if (attacker && attacker !== target) {
        attacker.kills++;
        if (attacker.team !== target.team) {
          addMoney(attacker, S.WEAPONS[weapon]?.reward ?? 300);
          if (this.game === 'tdm' && this.phase === 'live') this.score[attacker.team]++;
          if (attacker.role === 'quartermaster') addMoney(attacker, S.PERK.qmBonus); // Payday
          if (attacker.role === 'reaper' && attacker.alive) attacker.hp = Math.min(100, attacker.hp + S.PERK.reaperHeal); // Soul Harvest
          if (attacker.role === 'predator' && attacker.alive) { // Bloodlust: damage buff + one mark pulse
            attacker.predUntil = now() + S.PERK.predTime;
            let n = 0;
            for (const q of this.players.values()) if (q.alive && q.team !== attacker.team && Math.hypot(q.x - attacker.x, q.z - attacker.z) < S.PERK.predR) { this.mark(q, attacker.team, S.PERK.predMark); n++; }
            this.sendTo(attacker, { t: 'event', kind: 'bloodlust', n });
          }
        }
        else { attacker.kills--; attacker.money = Math.max(0, attacker.money - 300); } // team kill: no credit, $300 fine
      }
      if (this.game === 'tdm') { target.respawnAt = now() + S.TDM.respawn; target.useProg = 0; }
      if (this.bomb.state === 'carried' && this.bomb.carrier === target.id) {
        this.bomb.state = 'dropped'; this.bomb.carrier = null; this.bomb.y = 0;
        let bx = target.x, bz = target.z, tx = Math.floor(bx / S.TILE), tz = Math.floor(bz / S.TILE);
        if (S.navBlocked(tx, tz) || S.propTop(bx, bz) > 0) { const [nx, nz] = nearTile(bx, bz, 2); [bx, bz] = S.tileCenter(nx, nz); }
        this.bomb.x = bx; this.bomb.z = bz;
      }
      this.broadcast({ t: 'kill', killer: attacker?.name ?? 'World', kt: attacker?.team, victim: target.name, vt: target.team, w: weapon, head, vid: target.id });
      this.checkElimination();
      if (this.game === 'tdm' && this.phase === 'live' && (this.score.T >= S.TDM.kills || this.score.D >= S.TDM.kills)) this.endTdm();
    }
  }
  // melee: short-range strike in front of you. Front ~55, from behind 100. A raised shield facing you blocks it.
  melee(p) {
    if (!p.alive || this.phase === 'buy' || this.phase === 'matchEnd') return false;
    const t = now();
    if (t - (p.lastMelee || 0) < 0.65) return false;
    p.lastMelee = t; p.sprint = false;
    const fx = Math.sin(p.yaw), fz = Math.cos(p.yaw), bash = shieldUp(p);
    const reach = bash ? 1.9 : 1.7;
    let best = null, bd = 1e9;
    for (const q of this.players.values()) {
      if (q === p || !q.alive) continue;
      const dx = q.x - p.x, dz = q.z - p.z, d = Math.hypot(dx, dz);
      if (d > reach || d < 1e-3 || Math.abs(q.y - p.y) > 1.3) continue;
      if ((dx * fx + dz * fz) / d < 0.62) continue; // ~50° cone
      if (!S.segClear([p.x, p.y + 1.2, p.z], [q.x, q.y + 1.0, q.z])) continue;
      if (d < bd) { bd = d; best = q; }
    }
    let r = 0;
    if (best) {
      const dx = best.x - p.x, dz = best.z - p.z, d = Math.hypot(dx, dz) || 1;
      const facing = (Math.sin(best.yaw) * dx + Math.cos(best.yaw) * dz) / d; // > 0: target faces away from us
      if (shieldUp(best) && facing < -0.35) r = 2;
      else {
        r = 1;
        const dmg = facing > 0.5 ? 100 : bash ? 40 : 55;
        // armor doesn't stop a melee hit
        this.damage(best, p, dmg, facing > 0.5, 'melee');
      }
    }
    this.broadcast({ t: 'event', kind: 'melee', id: p.id, x: p.x, z: p.z, r });
    return !!best;
  }
  fire(p, o, dirs, wKey) {
    const w = S.WEAPONS[wKey];
    if (!Array.isArray(dirs[0])) dirs = [dirs];
    p.protectUntil = 0; // shooting ends spawn protection
    if (w.rocket) { this.launchRocket(p, o, dirs[0], wKey); return; }
    const hits = new Map(), ends = [];
    let anyHit = false;
    const undo = this.rewind(p);
    for (const d of dirs) {
      const tWall = S.rayWorld(o, d, 250);
      let best = null;
      let tShield = Infinity;
      for (const q of this.players.values()) {
        if (q === p || !q.alive) continue;
        const h = S.rayPlayer(o, d, q);
        if (h && h.t < tWall && (!best || h.t < best.t)) best = { ...h, q };
        if (shieldUp(q)) { const ts = S.rayShield(o, d, q.x, q.y, q.z, q.yaw, q.crouch, q.ads); if (ts !== null && ts < tShield) tShield = ts; }
      }
      // a raised ballistic shield stops the bullet before it reaches anyone behind it
      const blocked = tShield < tWall && (!best || tShield < best.t);
      if (blocked) best = null;
      const tEnd = best ? best.t : blocked ? tShield : tWall;
      ends.push([r2(o[0] + d[0] * tEnd), r2(o[1] + d[1] * tEnd), r2(o[2] + d[2] * tEnd), best ? 1 : blocked ? 2 : 0]);
      if (best) {
        anyHit = true;
        { // friendly fire: teammates take full damage too
          let dmg = w.dmg;
          if (best.t > w.range) dmg *= Math.max(w.falloff, 1 - (best.t - w.range) / (w.range * 2));
          if (best.head) dmg *= w.head;
          if (p.isBot && !best.q.isBot) dmg *= this.diff.dmg;
          const hh = hits.get(best.q) || { dmg: 0, head: false };
          hh.dmg += dmg; hh.head = hh.head || best.head; hits.set(best.q, hh);
        }
      }
    }
    undo();
    const e = ends[0];
    const slot = S.WEAPONS[wKey].slot;
    const quiet = S.ATTACH[p.att?.[slot]?.muzzle]?.quiet;
    this.broadcast({ t: 'shot', id: p.id, o, e, ex: ends.length > 1 ? ends.slice(1) : undefined, w: wKey, hitP: e[3] === 1, q: quiet ? 1 : 0 });
    if (!quiet) for (const q of this.players.values()) {
      if (!q.isBot || !q.alive || q.team === p.team || q.brain.target) continue;
      if (Math.hypot(q.x - p.x, q.z - p.z) < 38 && now() > (q.brain.alertUntil || 0)) {
        q.brain.alertYaw = Math.atan2(p.x - q.x, p.z - q.z); q.brain.alertUntil = now() + 1.6; q.brain.alertId = p.id;
      }
    }
    for (const [q, h] of hits) this.damage(q, p, h.dmg, h.head, wKey);
  }
  throwNade(p, k, o, d) {
    if (!p.alive || !(p[k] > 0) || (this.phase !== 'live' && this.phase !== 'end')) return;
    if (now() - p.lastThrow < 0.6) return;
    p.lastThrow = now(); p.protectUntil = 0;
    if (!p.cheats?.grenade) p[k]--;
    const sp = S.NADE.speed;
    const dh = Math.hypot(d[0], d[2]) || 1;
    this.nades.push({ id: nextId++, k, owner: p.id, x: o[0], y: o[1], z: o[2], vx: d[0] * sp, vy: d[1] * sp + 2, vz: d[2] * sp, t: 0, rest: 0, dx: d[0] / dh, dz: d[2] / dh });
    this.broadcast({ t: 'event', kind: 'throw', id: p.id, k });
  }
  throwAt(p, k, tx, tz) {
    // ballistic lob that lands near (tx, tz)
    if (p.isBot && (k === 'frag' || k === 'molly') && mateNear(this, p, tx, tz, k === 'frag' ? S.FRAG.r * 0.7 : S.FIRE.r + 1.5)) return;
    const dx = tx - p.x, dz = tz - p.z, dh = Math.hypot(dx, dz) || 1;
    const T = Math.max(0.5, Math.min(1.5, dh / 13));
    const vh = dh / T, g = S.NADE.gravity, y0 = p.y + S.eyeH(p.crouch);
    const vy = (0.3 - y0 + 0.5 * g * T * T) / T;
    const sp = S.NADE.speed;
    if (!(p[k] > 0)) return;
    const yaw = Math.atan2(dx, dz);
    p.yaw = yaw;
    this.throwNade(p, k, [p.x, y0, p.z], [Math.sin(yaw) * vh / sp, (vy - 2) / sp, Math.cos(yaw) * vh / sp]);
  }
  updateNades(dt) {
    const g = S.NADE.gravity;
    for (let i = this.nades.length - 1; i >= 0; i--) {
      const n = this.nades[i];
      n.t += dt;
      const sub = 4, h = dt / sub;
      for (let k = 0; k < sub; k++) {
        n.vy -= g * h;
        const nx = n.x + n.vx * h;
        if (S.solidPoint(nx, n.y, n.z)) n.vx *= -0.45; else n.x = nx;
        const nz = n.z + n.vz * h;
        if (S.solidPoint(n.x, n.y, nz)) n.vz *= -0.45; else n.z = nz;
        n.y += n.vy * h;
        const gy = S.propTop(n.x, n.z) + 0.08;
        if (n.y < gy) {
          n.y = gy;
          if (n.k === 'molly' && n.t > 0.12) { n.landed = true; break; }
          n.vy = Math.abs(n.vy) > 1.2 ? -n.vy * 0.35 : 0; n.vx *= 0.7; n.vz *= 0.7;
        }
      }
      const speed = Math.hypot(n.vx, n.vy, n.vz);
      if (speed < 0.6) n.rest += dt;
      if (n.k === 'flash' && n.t >= S.NADE.flashFuse) { this.detonateFlash(n); this.nades.splice(i, 1); }
      else if (n.k === 'frag' && n.t >= S.FRAG.fuse) { this.detonateFrag(n); this.nades.splice(i, 1); }
      else if (n.k === 'molly' && (n.landed || n.t >= S.FIRE.fuse)) {
        this.nades.splice(i, 1);
        const gy = S.propTop(n.x, n.z);
        const inSmoke = this.smokes.some((m) => m.grow > 0.4 && S.smokeDist(m, n.x, n.z) < S.smokeRad(m));
        if (inSmoke) { this.broadcast({ t: 'event', kind: 'fizzle', x: n.x, z: n.z }); continue; }
        if (n.y - gy > 2.5) { this.broadcast({ t: 'event', kind: 'fizzle', x: n.x, z: n.z }); continue; } // burst in the air
        this.fires.push({ id: n.id, x: n.x, y: gy, z: n.z, t: S.FIRE.time, owner: n.owner, team: this.players.get(n.owner)?.team });
        this.broadcast({ t: 'event', kind: 'ignite', x: n.x, y: gy, z: n.z });
      }
      else if (n.k === 'smoke' && (n.t >= S.NADE.smokeFuse || n.rest > 0.4)) {
        this.smokes.push({ id: n.id, x: n.x, z: n.z, t: S.NADE.smokeTime, grow: 0 });
        this.broadcast({ t: 'event', kind: 'smoke', x: n.x, z: n.z });
        this.nades.splice(i, 1);
      }
      else if (n.k === 'smokewall' && (n.t >= S.NADE.smokeFuse || n.rest > 0.4)) {
        // the wall spreads sideways, perpendicular to the throw, and stops at walls
        const ux = -n.dz, uz = n.dx, L = S.NADE.wallLen;
        const a0 = Math.max(0.6, Math.min(L, S.rayGrid(n.x, n.z, -ux, -uz, L + 1) - 0.3));
        const a1 = Math.max(0.6, Math.min(L, S.rayGrid(n.x, n.z, ux, uz, L + 1) - 0.3));
        this.smokes.push({ id: n.id, k: 'wall', x: n.x, z: n.z, ux, uz, a0, a1, t: S.NADE.smokeTime, grow: 0 });
        this.broadcast({ t: 'event', kind: 'smoke', x: n.x, z: n.z });
        this.nades.splice(i, 1);
      }
    }
    for (let i = this.smokes.length - 1; i >= 0; i--) {
      const s = this.smokes[i]; s.t -= dt; s.grow = Math.min(1, s.grow + dt / 1.2);
      if (s.t <= 0) this.smokes.splice(i, 1);
    }
  }
  updateFires(dt) {
    for (let i = this.fires.length - 1; i >= 0; i--) {
      const f = this.fires[i];
      f.t -= dt;
      // smoke puts the fire out
      if (this.smokes.some((m) => m.grow > 0.5 && S.smokeDist(m, f.x, f.z) < S.smokeRad(m) + (m.k === 'wall' ? S.FIRE.r * 0.5 : 0))) f.t = Math.min(f.t, 0.4);
      if (f.t <= 0) { this.fires.splice(i, 1); continue; }
      const owner = this.players.get(f.owner);
      for (const p of this.players.values()) {
        if (!p.alive) continue;
        if (Math.hypot(p.x - f.x, p.z - f.z) > S.FIRE.r || Math.abs(p.y - f.y) > 1.1) continue;
        p.burnAcc = (p.burnAcc || 0) + S.FIRE.dps * dt * (p.isBot ? 1 : this.diff.dmg);
        if (p.burnAcc >= 6) { const d = p.burnAcc; p.burnAcc = 0; this.damage(p, owner && owner !== p ? owner : null, d, false, 'fire', true); }
      }
    }
  }
  updateBuffs(dt) {
    for (const p of this.players.values()) {
      if (!p.alive || !(p.healLeft > 0)) continue;
      const h = Math.min(p.healLeft, (S.ADREN.heal / S.ADREN.healTime) * dt);
      p.healLeft -= h; p.hp = Math.min(100, p.hp + h);
    }
    // Field Medic: supports slowly heal themselves and teammates close by who are out of combat
    const t = now(), P = S.PERK, healed = new Set();
    for (const s of this.players.values()) {
      if (s.role !== 'support' || !s.alive) continue;
      for (const q of this.players.values()) {
        if (!q.alive || q.team !== s.team || healed.has(q) || q.hp >= 100) continue;
        if (t - (q.lastHurt ?? -99) < P.medicDelay || Math.hypot(q.x - s.x, q.z - s.z) > P.medicR) continue;
        q.hp = Math.min(100, q.hp + P.medicRate * dt); healed.add(q);
      }
    }
    // marked enemies stay on the marking bots' minds
    if (this.tick % 10 === 0) for (const q of this.players.values()) {
      if (!q.alive || !q.marks) continue;
      for (const team of ['T', 'D']) if ((q.marks[team] || 0) > t) this.shareMark(q, team);
    }
  }
  useAdrenaline(p) {
    if (!p.alive || !(p.adren > 0) || (this.phase !== 'live' && this.phase !== 'end')) return;
    p.adren--; p.adrenUntil = now() + S.ADREN.time; p.healLeft = S.ADREN.heal;
    this.broadcast({ t: 'event', kind: 'adren', id: p.id });
  }
  detonateFrag(n) {
    const c = [n.x, n.y + 0.25, n.z], owner = this.players.get(n.owner);
    this.broadcast({ t: 'event', kind: 'frag', x: n.x, y: n.y, z: n.z });
    for (const p of this.players.values()) {
      if (!p.alive) continue;
      const H = p.crouch ? S.PLAYER_H_CROUCH : S.PLAYER_H;
      // closest exposed body part: feet, chest or head must have a clear line to the blast
      let best = Infinity;
      for (const fy of [0.25, H * 0.55, H - 0.15]) {
        const q = [p.x, p.y + fy, p.z], d = Math.hypot(q[0] - c[0], q[1] - c[1], q[2] - c[2]);
        if (d < best && d < S.FRAG.r && S.segClear(c, q)) best = d;
      }
      if (best < S.FRAG.r) {
        const k = 1 - best / S.FRAG.r;
        let dmg = S.FRAG.dmg * k * k * (p.isBot ? 1 : this.diff.dmg);
        // a raised shield facing the blast soaks most of it
        if (shieldUp(p)) { const bx = n.x - p.x, bz = n.z - p.z, bl = Math.hypot(bx, bz) || 1; if ((bx * Math.sin(p.yaw) + bz * Math.cos(p.yaw)) / bl > 0.3) dmg *= 0.4; }
        if (dmg >= 2) this.damage(p, owner || null, dmg, false, 'frag');
      }
      // bots hear the blast and turn toward it
      if (p.alive && p.isBot && !p.brain.target && Math.hypot(p.x - n.x, p.z - n.z) < 30) { p.brain.alertYaw = Math.atan2(n.x - p.x, n.z - p.z); p.brain.alertUntil = now() + 1.5; }
    }
  }
  // ------------------------------------------------------------------ RPG rockets
  launchRocket(p, o, d, wKey) {
    const sp = S.ROCKET.speed;
    this.rockets.push({ id: nextId++, owner: p.id, x: o[0], y: o[1] - 0.05, z: o[2], vx: d[0] * sp, vy: d[1] * sp, vz: d[2] * sp, t: 0 });
    this.broadcast({ t: 'shot', id: p.id, o, e: [r2(o[0]), r2(o[1]), r2(o[2]), 0], w: wKey, hitP: false, q: 0, rk: 1 });
    // everyone nearby hears the launch
    for (const q of this.players.values()) {
      if (!q.isBot || !q.alive || q.team === p.team || q.brain.target) continue;
      if (Math.hypot(q.x - p.x, q.z - p.z) < 45) { q.brain.alertYaw = Math.atan2(p.x - q.x, p.z - q.z); q.brain.alertUntil = now() + 1.6; q.brain.alertId = p.id; }
    }
  }
  updateRockets(dt) {
    this.updateMines();
    const R = S.ROCKET, maxX = S.W * S.TILE, maxZ = S.H * S.TILE;
    for (let i = this.rockets.length - 1; i >= 0; i--) {
      const r = this.rockets[i];
      r.t += dt;
      r.vy -= R.drop * dt;
      const v = Math.hypot(r.vx, r.vy, r.vz) || 1, step = v * dt;
      const d = [r.vx / v, r.vy / v, r.vz / v], o = [r.x, r.y, r.z];
      const tw = S.rayWorld(o, d, step + 0.05);
      let tHit = tw <= step ? tw : Infinity, direct = null;
      for (const q of this.players.values()) {
        if (!q.alive || (q.id === r.owner && r.t < 0.3)) continue;
        const h = S.rayPlayer(o, d, q);
        if (h && h.t <= step && h.t < tHit) { tHit = h.t; direct = q; }
        if (shieldUp(q)) { const ts = S.rayShield(o, d, q.x, q.y, q.z, q.yaw, q.crouch, q.ads); if (ts !== null && ts <= step && ts < tHit) { tHit = ts; direct = null; } }
      }
      if (tHit !== Infinity) {
        const back = Math.min(tHit, 0.25); // pull the blast centre out of the surface so the line-of-sight checks work
        this.rockets.splice(i, 1);
        this.explodeRocket(o[0] + d[0] * (tHit - back), Math.max(0.05, o[1] + d[1] * (tHit - back)), o[2] + d[2] * (tHit - back), r.owner, direct);
        continue;
      }
      r.x += r.vx * dt; r.y += r.vy * dt; r.z += r.vz * dt;
      if (r.t > R.life || r.x < -5 || r.z < -5 || r.x > maxX + 5 || r.z > maxZ + 5 || r.y > 40) {
        this.rockets.splice(i, 1);
        if (r.t > R.life && r.y < 30) this.explodeRocket(r.x, r.y, r.z, r.owner, null);
      }
    }
  }
  explodeRocket(x, y, z, ownerId, direct, R = S.ROCKET, wKey = 'rpg') {
    const owner = this.players.get(ownerId), c = [x, y, z];
    this.broadcast({ t: 'event', kind: 'rocket', x: r2(x), y: r2(y), z: r2(z) });
    for (const p of this.players.values()) {
      if (!p.alive) continue;
      const H = p.crouch ? S.PLAYER_H_CROUCH : S.PLAYER_H;
      let best = Infinity;
      for (const fy of [0.25, H * 0.55, H - 0.15]) {
        const q = [p.x, p.y + fy, p.z], d = Math.hypot(q[0] - c[0], q[1] - c[1], q[2] - c[2]);
        if (d < best && d < R.r && S.segClear(c, q)) best = d;
      }
      let dmg = 0;
      if (best < R.r) dmg = R.dmg * Math.pow(1 - best / R.r, 1.5);
      if (p === direct) dmg = Math.max(dmg, R.dmg * 0.6) + R.direct;
      if (dmg <= 0) continue;
      if (owner?.isBot && !p.isBot) dmg *= this.diff.dmg;
      if (p.id === ownerId) dmg *= R.self;
      if (shieldUp(p) && p !== direct) { const bx = x - p.x, bz = z - p.z, bl = Math.hypot(bx, bz) || 1; if ((bx * Math.sin(p.yaw) + bz * Math.cos(p.yaw)) / bl > 0.3) dmg *= 0.4; }
      if (dmg >= 2) this.damage(p, owner || null, dmg, false, wKey);
    }
    for (const p of this.players.values()) {
      if (p.alive && p.isBot && !p.brain.target && Math.hypot(p.x - x, p.z - z) < 35) { p.brain.alertYaw = Math.atan2(x - p.x, z - p.z); p.brain.alertUntil = now() + 1.5; }
    }
  }
  detonateFlash(n) {
    this.broadcast({ t: 'event', kind: 'flash', x: n.x, y: n.y, z: n.z });
    for (const p of this.players.values()) {
      if (!p.alive) continue;
      if (p.isBot && p.id === n.owner) continue; // bots look away from their own flashes
      const ex = p.x, ey = p.y + S.EYE, ez = p.z;
      const dx = n.x - ex, dy = n.y - ey, dz = n.z - ez, d = Math.hypot(dx, dy, dz);
      if (d > S.NADE.flashRange) continue;
      if (!S.losClear(ex, ez, n.x, n.z) && Math.hypot(dx, dz) > 0.8) continue;
      const fx = Math.sin(p.yaw) * Math.cos(p.pitch), fy = Math.sin(p.pitch), fz = Math.cos(p.yaw) * Math.cos(p.pitch);
      const dot = (fx * dx + fy * dy + fz * dz) / (d || 1);
      const face = dot > 0.6 ? 1 : dot > 0.1 ? 0.55 : 0.18;
      const amt = Math.min(1, face * (1 - d / S.NADE.flashRange) * 1.35);
      if (amt < 0.08) continue;
      const dur = 0.3 + amt * 3.4;
      if (p.isBot) {
        if (p.team === this.players.get(n.owner)?.team) continue; // bots don't flash their own team
        p.brain.blindUntil = now() + dur; p.brain.target = null;
        p.brain.alertYaw = Math.atan2(n.x - p.x, n.z - p.z) + Math.PI; p.brain.alertUntil = now() + dur;
      } else this.sendTo(p, { t: 'flashed', amt, dur });
    }
  }
  // ------------------------------------------------------------------ lag compensation
  // remote players see everyone ~100 ms (interpolation) + half their ping in the past; their shots are
  // checked against where targets were at that moment, not where they are now on the host
  recordHistory() {
    const t = now();
    for (const q of this.players.values()) {
      const h = q.hist || (q.hist = []);
      h.push([t, q.x, q.y, q.z, q.crouch, q.yaw, q.ads, q.alive]);
      if (h.length > 24) h.shift();
    }
  }
  rewind(p) {
    if (!p.ws || p.ws.local || p.isBot) return () => {};
    const back = Math.min(0.35, 0.1 + TICK + (p.rtt || 0) / 2), t = now() - back;
    const saved = [];
    for (const q of this.players.values()) {
      if (q === p || !q.alive || !q.hist?.length) continue;
      const h = q.hist;
      let i = h.length - 1; while (i > 0 && h[i][0] > t) i--;
      const a = h[i], b = h[Math.min(i + 1, h.length - 1)];
      if (!a[7]) continue;
      const f = b[0] > a[0] ? Math.max(0, Math.min(1, (t - a[0]) / (b[0] - a[0]))) : 0;
      saved.push([q, q.x, q.y, q.z, q.crouch, q.yaw, q.ads]);
      q.x = a[1] + (b[1] - a[1]) * f; q.y = a[2] + (b[2] - a[2]) * f; q.z = a[3] + (b[3] - a[3]) * f;
      q.crouch = a[4]; q.yaw = a[5]; q.ads = a[6];
    }
    return () => { for (const [q, x, y, z, cr, yw, ad] of saved) { q.x = x; q.y = y; q.z = z; q.crouch = cr; q.yaw = yw; q.ads = ad; } };
  }

  sendTo(p, msg) { if (p.ws && p.ws.readyState === 1) p.ws.send(p.ws.local ? msg : JSON.stringify(msg)); }
  sendSnap(force) {
    const list = [...this.players.values()].map((p) => ({
      id: p.id, n: p.name, tm: p.team, b: p.isBot ? 1 : 0,
      x: r2(p.x), y: r2(p.y), z: r2(p.z), yw: r3(p.yaw), pt: r3(p.pitch),
      hp: Math.ceil(p.hp), a: p.alive ? 1 : 0, w: heldGun(p), sh: shieldUp(p) ? (p.ads ? 2 : 1) : 0,
      k: p.kills, d: p.deaths, mv: p.moving ? 1 : 0, u: p.useProg > 0 ? 1 : 0, ar: p.armor > 0 ? 1 : 0, m: p.money,
      cr: p.crouch ? 1 : 0, sp: p.sprint ? 1 : 0, ln: r2(p.ln || 0), ad: (p.adrenUntil || 0) > now() ? 1 : 0, ro: S.ROLES[p.role]?.name || '', rl: p.role || '',
      mk: (p.alive && p.marks ? ((p.marks.T || 0) > now() ? 'T' : '') + ((p.marks.D || 0) > now() ? 'D' : '') : ''), bo: (p.boostUntil || 0) > now() ? 1 : 0,
    }));
    const b = this.bomb;
    const base = {
      t: 'snap', ph: this.phase, tm: r2(this.timer), r: this.round, sc: this.score, ts: this.targetSite, gm: this.game, md: this.mode, df: this.diffKey, tk: S.TDM.kills, ff: this.ff ? 1 : 0, mn: this.mines.map((m) => ({ id: m.id, x: r2(m.x), y: r2(m.y), z: r2(m.z), tm: m.team, ar: now() >= m.armAt ? 1 : 0 })),
      rk: this.rockets.map((r) => ({ id: r.id, x: r2(r.x), y: r2(r.y), z: r2(r.z), vx: r2(r.vx), vy: r2(r.vy), vz: r2(r.vz) })),
      bomb: { s: b.state, c: b.carrier, x: r2(b.x), y: r2(b.y || 0), z: r2(b.z), tm: r2(b.timer), site: b.site },
      pl: list, room: this.code,
      nd: this.nades.map((n) => ({ id: n.id, k: n.k, x: r2(n.x), y: r2(n.y), z: r2(n.z) })),
      sm: this.smokes.map((m) => (m.k === 'wall' ? { id: m.id, k: 'wall', x: r2(m.x), z: r2(m.z), ux: r3(m.ux), uz: r3(m.uz), a0: r2(m.a0), a1: r2(m.a1), t: r2(m.t), grow: r2(m.grow) } : { id: m.id, x: r2(m.x), z: r2(m.z), t: r2(m.t), grow: r2(m.grow) })),
      fi: this.fires.map((f) => ({ id: f.id, x: r2(f.x), y: r2(f.y), z: r2(f.z), t: r2(f.t) })),
    };
    const remoteTick = force || this.tick % 2 === 0; // guests get 15 Hz snapshots (they interpolate ~100 ms behind)
    for (const p of this.players.values()) {
      if (!p.ws || p.ws.readyState !== 1) continue;
      if (!p.ws.local && !remoteTick && !p.resync) continue;
      if (p.cheats?.grenade) for (const k of NADE_KEYS) if (!(p[k] > 0)) p[k] = 1;
      const you = { id: p.id, money: p.money, armor: p.armor, hp: Math.ceil(p.hp), kit: p.kit, primary: p.primary, secondary: p.secondary, team: p.team, alive: p.alive, att: p.att, flash: p.flash, smoke: p.smoke, smokewall: p.smokewall, frag: p.frag, molly: p.molly, adren: p.adren, adrT: Math.max(0, (p.adrenUntil || 0) - now()), role: p.role, gad: p.gad || 0, boT: r2(Math.max(0, (p.boostUntil || 0) - now())), prT: r2(Math.max(0, (p.predUntil || 0) - now())), mn: this.matchNo, useProg: p.useProg, force: force ? 1 : 0,
        buyT: this.game === 'tdm' && p.alive ? r2(Math.max(0, (p.buyUntil || 0) - now())) : 0,
        rsp: this.game === 'tdm' && !p.alive && p.respawnAt != null ? r2(Math.max(0, p.respawnAt - now())) : 0,
        prot: this.game === 'tdm' && p.alive && (p.protectUntil || 0) > now() ? 1 : 0, rs: p.resync ? 1 : 0, x: p.x, y: p.y, z: p.z, yaw: p.yaw };
      p.resync = false;
      const out = { ...base, you };
      p.ws.send(p.ws.local ? out : JSON.stringify(out));
    }
  }

  // ------------------------------------------------------------------ client messages
  onMessage(p, m) {
    if (m.t === 'state') {
      if (!p.alive || this.phase === 'buy' || this.phase === 'matchEnd') { if (p.alive) { p.yaw = +m.yaw || 0; p.pitch = +m.pitch || 0; p.ads = !!m.ad; if (m.c === 'primary' || m.c === 'secondary') p.cur = m.c; } return; }
      const nx = +m.x, nz = +m.z;
      if (!Number.isFinite(nx) || !Number.isFinite(nz)) return;
      const dist = Math.hypot(nx - p.x, nz - p.z);
      const ch = p.cheats || {};
      const ny = Math.max(0, Math.min(ch.flight ? 36 : 4, +m.y || 0));
      if (dist < 4 && (ch.noclip || !S.collides(nx, nz, S.PLAYER_R * 0.8, ny))) {
        p.x = Math.max(0.3, Math.min(S.W * S.TILE - 0.3, nx)); p.z = Math.max(0.3, Math.min(S.H * S.TILE - 0.3, nz)); p.badSince = 0;
      } else if (!p.badSince) p.badSince = now();
      else if (now() - p.badSince > 0.5) { p.badSince = 0; p.resync = true; } // client drifted: snap it back to the server position
      p.y = ny;
      p.crouch = !!m.cr; p.sprint = !!m.sp;
      p.yaw = +m.yaw || 0; p.pitch = Math.max(-1.5, Math.min(1.5, +m.pitch || 0));
      { // lean: clamp and refuse to lean through walls
        let ln = Math.max(-1, Math.min(1, +m.ln || 0));
        if (p.sprint) ln = 0;
        if (Math.abs(ln) > 0.05) { const e = [p.x, p.y + S.eyeH(p.crouch), p.z], [lx, lz] = S.leanOff(p.yaw, ln); if (!S.segClear(e, [e[0] + lx * 1.3, e[1], e[2] + lz * 1.3])) ln *= 0.4; }
        p.ln = ln;
      }
      p.moving = !!m.mv;
      p.ads = !!m.ad;
      if (m.c === 'primary' || m.c === 'secondary') p.cur = m.c;
    } else if (m.t === 'cheat') {
      if (this.online) return; // no cheats in online matches
      const k = m.k;
      if (k === 'immortal' || k === 'noclip' || k === 'flight' || k === 'wallhacks' || k === 'grenade') { p.cheats = p.cheats || {}; p.cheats[k] = !!m.on; if (k === 'immortal' && m.on && p.alive) p.hp = 100; }
    } else if (m.t === 'melee') {
      this.melee(p);
    } else if (m.t === 'shoot') {
      if (!p.alive || this.phase === 'buy' || this.phase === 'matchEnd') return;
      const wKey = m.w;
      if (wKey !== p.primary && wKey !== p.secondary) return;
      const w = S.WEAPONS[wKey];
      if (!w || w.shield) return;
      if (shieldUp(p) && !(m.ad || p.ads)) return; // no hip fire from behind a shield
      const t = now();
      p.sprint = false;
      if (t - (p.lastShot || 0) < (60 / w.rpm) * 0.75) return;
      p.lastShot = t;
      let o = Array.isArray(m.o) ? m.o.map(Number) : null;
      if (!o || o.some((v) => !Number.isFinite(v)) || Math.hypot(o[0] - p.x, o[2] - p.z) > 2) o = [p.x, p.y + S.EYE, p.z];
      let d = Array.isArray(m.d) ? m.d.map(Number) : [0, 0, 1];
      const l = Math.hypot(...d) || 1; d = d.map((v) => v / l);
      if (w.pellets && Array.isArray(m.ds)) {
        const dirs = m.ds.slice(0, w.pellets).map((v) => { const a = Array.isArray(v) ? v.map(Number) : [0, 0, 1]; const L = Math.hypot(...a) || 1; return a.map((x) => x / L); });
        this.fire(p, o, dirs, wKey);
      } else this.fire(p, o, d, wKey);
    } else if (m.t === 'gadget') {
      this.useGadget(p, m.o, m.d);
    } else if (m.t === 'ability') {
      if (m.k === 'adren') this.useAdrenaline(p);
    } else if (m.t === 'throw') {
      if (m.k !== 'flash' && m.k !== 'smoke' && m.k !== 'smokewall' && m.k !== 'molly' && m.k !== 'frag') return;
      let o = Array.isArray(m.o) ? m.o.map(Number) : null;
      if (!o || o.some((v) => !Number.isFinite(v))) o = [p.x, p.y + S.EYE, p.z];
      let d = Array.isArray(m.d) ? m.d.map(Number) : [0, 0, 1];
      const l = Math.hypot(...d) || 1; d = d.map((v) => v / l);
      this.throwNade(p, m.k, o, d);
    } else if (m.t === 'buy') {
      const canBuy = this.game === 'tdm' ? this.phase === 'live' && p.alive && now() < (p.buyUntil || 0) : this.phase === 'buy' && p.alive;
      if (!canBuy) return;
      buyItem(p, m.item, m.slot);
      this.sendSnap();
    } else if (m.t === 'use') {
      p.using = !!m.on; p.useX = p.x; p.useZ = p.z;
      if (!p.using) p.useProg = 0;
    }
  }
}

const NADE_KEYS = ['flash', 'smoke', 'smokewall', 'frag', 'molly'];
function makePlayer(name, team, ws) {
  return {
    id: nextId++, name, team, ws, isBot: false, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, hp: 100, armor: 0, alive: false,
    money: S.ECON.start, primary: null, secondary: 'sidearm', cur: 'secondary', kit: false, kills: 0, deaths: 0,
    lastShot: 0, moving: false, using: false, useProg: 0, brain: null, skill: 1,
    att: { primary: {}, secondary: {} }, flash: 0, smoke: 0, smokewall: 0, frag: 0, lastThrow: 0,
    crouch: false, sprint: false, molly: 1, adren: 1, adrenUntil: 0, healLeft: 0, burnAcc: 0,
  };
}
// the gun actually in hand: with a shield equipped you fight with the sidearm
function heldGun(p) { return p.cur === 'primary' && p.primary && p.primary !== 'shield' ? p.primary : p.secondary; }
function shieldUp(p) { return p.alive && p.primary === 'shield' && p.cur === 'primary'; }
// a teammate standing between the bot and its target (friendly fire is on, so bots hold fire)
function mateInLine(room, bot, tgt) {
  const e = eyeOf(bot), H = tgt.crouch ? S.PLAYER_H_CROUCH : S.PLAYER_H, t = [tgt.x, tgt.y + H * 0.6, tgt.z];
  const d = [t[0] - e[0], t[1] - e[1], t[2] - e[2]], L = Math.hypot(...d) || 1, u = d.map((v) => v / L);
  for (const q of room.players.values()) {
    if (q === bot || !q.alive || q.team !== bot.team) continue;
    const h = S.rayPlayer(e, u, { ...q, x: q.x, z: q.z, cr: q.crouch }); // slightly padded below
    if (h && h.t < L) return true;
    // pad: don't spray right past a mate's shoulder
    const px = q.x - e[0], pz = q.z - e[2], along = px * u[0] + pz * u[2];
    if (along > 0 && along < L && Math.hypot(px - u[0] * along, pz - u[2] * along) < S.PLAYER_R + 0.35) return true;
  }
  return false;
}
// don't lob grenades / fire onto your own teammates
function mateNear(room, bot, x, z, r) { for (const q of room.players.values()) if (q !== bot && q.alive && q.team === bot.team && Math.hypot(q.x - x, q.z - z) < r) return true; return false; }
function addMoney(p, v) { p.money = Math.min(S.ECON.max, p.money + v); }
function stripGear(p) { p.att = { primary: {}, secondary: {} }; p.flash = 0; p.smoke = 0; p.smokewall = 0; p.frag = 0; }
function buyItem(p, item, slot) {
  const w = S.WEAPONS[item];
  if (w) {
    if (p[w.slot] === item || p.money < w.price) return false;
    p.money -= w.price; p[w.slot] = item; p.cur = w.slot; p.att[w.slot] = {}; return true;
  }
  if (item === 'flash' || item === 'smoke' || item === 'smokewall' || item === 'frag') {
    const g = S.GEAR[item];
    if (p[item] >= g.max || p.money < g.price) return false;
    // bubble and wall smokes share one limit: 2 smokes total
    if ((item === 'smoke' || item === 'smokewall') && (p.smoke || 0) + (p.smokewall || 0) >= S.SMOKE_CAP) return false;
    p.money -= g.price; p[item]++; return true;
  }
  if (typeof item === 'string' && item.startsWith('att:')) {
    const a = S.ATTACH[item.slice(4)], ws = slot === 'secondary' ? 'secondary' : 'primary', wk = p[ws];
    if (!a || !wk || !a.for.includes(wk) || p.money < a.price || p.att[ws][a.slot] === item.slice(4)) return false;
    p.money -= a.price; p.att[ws][a.slot] = item.slice(4); return true;
  }
  if (item === 'armor' && p.armor < 100 && p.money >= S.GEAR.armor.price) { p.money -= S.GEAR.armor.price; p.armor = 100; p.tdmArmor = true; return true; }
  if (item === 'kit' && p.team === 'D' && !p.kit && p.money >= S.GEAR.kit.price) { p.money -= S.GEAR.kit.price; p.kit = true; return true; }
  return false;
}
function botBuy(p) {
  const m = p.money;
  if (!p.primary) {
    const r = Math.random();
    if (m >= 5600 && r < 0.15) buyItem(p, 'longbow');
    else if (m >= 4600 && r < 0.24) buyItem(p, 'rpg');
    else if (m >= 4400 && r < 0.3) buyItem(p, r < 0.22 ? 'warden' : 'sentinel');
    else if (m >= 3700) buyItem(p, 'raptor');
    else if (m >= 2700 && r < 0.6) buyItem(p, r < 0.35 ? 'raptor' : 'bulldog');
    else if (m >= 2100 && r < 0.75) buyItem(p, r < 0.45 ? 'bulldog' : r < 0.6 ? 'breacher' : 'vector');
    else if (m >= 1600 && r < 0.5) buyItem(p, Math.random() < 0.5 ? 'vector' : 'breacher');
  }
  if (p.money >= 1000 && p.armor < 100 && (p.primary || p.money > 2000 || Math.random() < 0.3)) buyItem(p, 'armor');
  if (p.team === 'D' && p.money >= 400 && p.primary) buyItem(p, 'kit');
  if (!p.primary && p.money >= 700 && p.secondary === 'sidearm' && Math.random() < 0.5) buyItem(p, Math.random() < 0.55 ? 'cannon' : 'hornet');
  if (p.money >= 200 && p.flash < 1 && Math.random() < 0.65) buyItem(p, 'flash');
  if (p.team === 'T' && p.money >= 300 && p.smoke + p.smokewall < 1 && Math.random() < 0.55) buyItem(p, Math.random() < 0.3 ? 'smokewall' : 'smoke');
  if (p.team === 'T' && p.money >= 2200 && p.smoke + p.smokewall === 1 && Math.random() < 0.4) buyItem(p, Math.random() < 0.35 ? 'smokewall' : 'smoke');
  if (p.money >= 300 && p.frag < 1 && (p.primary || p.money > 1500) && Math.random() < 0.45) buyItem(p, 'frag');
  if (p.money >= 2600 && p.frag === 1 && p.primary && Math.random() < 0.3) buyItem(p, 'frag');
  p.cur = p.primary ? 'primary' : 'secondary';
}

// ------------------------------------------------------------------ bot AI
function eyeOf(p) { const [lx, lz] = S.leanOff(p.yaw || 0, p.ln || 0); return [p.x + lx, p.y + S.eyeH(p.crouch), p.z + lz]; }
function inFire(room, x, z, pad = 0) { for (const f of room.fires) if (f.t > 0.5 && Math.hypot(x - f.x, z - f.z) < S.FIRE.r + pad) return f; return null; }
// which part of q (if any) the bot can see over cover: 'head' | 'body' | null
function visiblePart(room, bot, q) {
  const e = eyeOf(bot), H = q.crouch ? S.PLAYER_H_CROUCH : S.PLAYER_H;
  const [lx, lz] = S.leanOff(q.yaw || 0, q.ln || 0);
  if (S.segClear(e, [q.x + lx, q.y + H - 0.15, q.z + lz])) {
    return S.segClear(e, [q.x + lx * 0.6, q.y + H * 0.6, q.z + lz * 0.6]) || S.segClear(e, [q.x, q.y + H * 0.3, q.z]) ? 'body' : 'head';
  }
  // body visible even if head hidden (e.g. leaning back behind a corner)
  if (Math.abs(q.ln || 0) > 0.3 && S.segClear(e, [q.x, q.y + H * 0.35, q.z])) return 'body';
  return null;
}
function botSee(room, bot) {
  if (now() < (bot.brain.blindUntil || 0)) return null;
  let best = null, bd = Infinity;
  for (const q of room.players.values()) {
    if (!q.alive || q.team === bot.team) continue;
    const dx = q.x - bot.x, dz = q.z - bot.z, d = Math.hypot(dx, dz);
    if (d > room.diff.range) continue;
    const yawTo = Math.atan2(dx, dz);
    const inFov = Math.abs(angDiff(bot.yaw, yawTo)) < room.diff.fov || d < 5 || (bot.brain.alertId === q.id && now() < bot.brain.alertUntil);
    if (!inFov) {
      // footsteps: sprinting / running enemies are heard nearby (crouch to stay quiet)
      const loud = q.moving && !q.crouch && q.role !== 'flanker' && (q.sprint ? d < 17 : d < 9); // Flankers move silently
      if (loud && now() > (bot.brain.alertUntil || 0) && S.losClear(bot.x, bot.z, q.x, q.z)) {
        bot.brain.alertYaw = yawTo; bot.brain.alertUntil = now() + 1.2; bot.brain.alertId = q.id;
      }
      continue;
    }
    if (!S.losClear(bot.x, bot.z, q.x, q.z)) continue;
    if (S.smokeBlocks(bot.x, bot.z, q.x, q.z, room.smokes)) continue;
    const part = visiblePart(room, bot, q);
    if (!part) continue;
    if (d < bd) { bd = d; best = q; bot.brain.seePart = part; }
  }
  return best;
}
function setGoal(bot, tx, tz) {
  const b = bot.brain;
  if (b.goal && b.goal[0] === tx && b.goal[1] === tz && b.path) return;
  const sx = Math.floor(bot.x / S.TILE), sz = Math.floor(bot.z / S.TILE);
  b.goal = [tx, tz];
  b.path = S.findPath(sx, sz, tx, tz);
  b.pi = 1;
}
function randSiteTile(site) {
  const s = S.SITES[site];
  for (let i = 0; i < 30; i++) {
    const tx = Math.floor(rnd(s.x0 + 1, s.x1)), tz = Math.floor(rnd(s.z0 + 1, s.z1));
    if (!S.navBlocked(tx, tz)) return [tx, tz];
  }
  return [Math.floor((s.x0 + s.x1) / 2), Math.floor((s.z0 + s.z1) / 2)];
}
function nearTile(x, z, r) {
  for (let i = 0; i < 30; i++) {
    const tx = Math.floor(x / S.TILE + rnd(-r, r)), tz = Math.floor(z / S.TILE + rnd(-r, r));
    if (!S.navBlocked(tx, tz)) return [tx, tz];
  }
  return [Math.floor(x / S.TILE), Math.floor(z / S.TILE)];
}
// ------------------------------------------------------------------ bot roles
// Every round each bot gets a role that changes where it goes and how it plays:
//   anchor  - holds a site and never leaves it (attackers: stages outside the site, then covers the plant)
//   rusher  - first through the door, pushes the opposing hold spots hard and fast
//   support - sticks to the bomb carrier / entry, throws a flash for the push, rotates to help on defence
//   flanker - takes a side lane and hits from behind (or catches attackers from the rear on defence)
//   roamer  - controls mid, rotates between lanes, then joins the fight where it is needed
const ROLE_LABEL = { anchor: 'Anchor', rusher: 'Rusher', support: 'Support', flanker: 'Flanker', roamer: 'Roamer' };
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; };
// nearest walkable tile to (tx, tz)
function openTile(tx, tz) {
  if (!S.navBlocked(tx, tz)) return [tx, tz];
  for (let r = 1; r < 6; r++) for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
    if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
    if (!S.navBlocked(tx + dx, tz + dz)) return [tx + dx, tz + dz];
  }
  return [tx, tz];
}
const LANE = {
  mid: [22, 12], midUp: [22, 17], midLow: [25, 25], tunLink: [13, 24],
  aShort: [29, 11], bShort: [12, 11],
  longUp: [39, 13], longBend: [38, 22], tunUp: [3, 14], tunBend: [5, 23],
  ctA: [29, 3], ctB: [15, 3],
};
const STAGE = { A: LANE.longUp, B: LANE.tunUp }; // where an attacking anchor sets up outside each site
function assignRoles(list, team) {
  const bots = shuffle(list.filter((p) => p.isBot));
  const pool = team === 'D'
    ? ['anchor', 'anchor', ...shuffle(['support', 'roamer', Math.random() < 0.5 ? 'flanker' : 'rusher'])]
    : ['rusher', 'support', ...shuffle(['flanker', 'roamer', 'anchor'])];
  let anchors = 0;
  bots.forEach((p, i) => {
    // a bot plays its match role; Predators hunt like an aggressive roamer
    const b = p.brain, role = p.role ? (S.ROLES[p.role]?.bot || p.role) : pool[i % pool.length];
    b.role = role; b.aggr = role === 'rusher' || p.role === 'predator' || p.role === 'reaper'; b.roleT = 0;
    if (team === 'D' && role === 'anchor') b.site = anchors++ % 2 === 0 ? 'A' : 'B'; // one anchor per site
  });
}
// returns true when the role picked this bot's destination, false to fall back to the default behaviour
function roleObjective(room, bot) {
  const b = bot.brain, t = now(), role = b.role;
  if (!role) return false;
  const bomb = room.bomb;
  const elapsed = S.ROUND.liveTime - room.timer;
  const go = (tile) => { setGoal(bot, ...openTile(tile[0], tile[1])); return true; };
  const due = (every) => { if (t < b.roleT) return false; b.roleT = t + every; return true; };
  if (bot.team === 'T') {
    const site = room.targetSite, alive = room.team('T').filter((p) => p.alive && p !== bot);
    const carrier = bomb.state === 'carried' ? room.players.get(bomb.carrier) : null;
    const siteTile = () => (b.hold ||= randSiteTile(site));
    if (role === 'rusher') {
      if (!b.rGoal || (b.atGoal && due(rnd(3, 6)))) b.rGoal = Math.random() < 0.7 ? pick(S.HOLDS[site]) : randSiteTile(site);
      return go(b.rGoal);
    }
    if (role === 'support') {
      const lead = carrier && carrier !== bot && carrier.alive ? carrier
        : alive.filter((p) => p.brain?.role === 'rusher')[0] || alive[0];
      if (!lead) return go(siteTile());
      if (!b.sGoal || due(rnd(1.2, 2.2))) b.sGoal = nearTile(lead.x, lead.z, 3);
      return go(b.sGoal);
    }
    if (role === 'flanker') {
      // take the side lane, wait for the main push to pull defenders, then hit from the side
      if (elapsed > 32 || alive.length <= 2 || b.flPush) { b.flPush = true; return go(siteTile()); }
      return go(site === 'A' ? LANE.aShort : LANE.bShort);
    }
    if (role === 'roamer') {
      if (elapsed > 55 || alive.length <= 1) return go(siteTile());
      if (!b.rGoal || due(rnd(7, 13))) b.rGoal = pick([LANE.mid, LANE.midUp, LANE.midLow, LANE.tunLink, site === 'A' ? LANE.aShort : LANE.bShort]);
      return go(b.rGoal);
    }
    if (role === 'anchor') {
      // sits outside the site until the carrier is about to plant (or time is running out), then covers them
      const planting = carrier && S.inSite(carrier.x, carrier.z);
      if (elapsed > 38 || planting || alive.length <= 1) return go(siteTile());
      return go(STAGE[site]);
    }
    return false;
  }
  // defenders
  const hit = room.hit && t - room.hit.t < 12 ? room.hit.site : null;
  if (role === 'support') {
    if (hit) { if (b.sHitSite !== hit) { b.sHitSite = hit; b.sHold = pick(S.HOLDS[hit]); } return go(b.sHold); }
    return go(b.site === 'A' ? LANE.ctA : LANE.ctB);
  }
  if (role === 'roamer') {
    if (hit) { if (b.sHitSite !== hit) { b.sHitSite = hit; b.sHold = pick(S.HOLDS[hit]); } return go(b.sHold); }
    if (!b.rGoal || due(rnd(8, 14))) b.rGoal = pick([LANE.mid, LANE.midUp, LANE.aShort, LANE.bShort, LANE.midLow]);
    return go(b.rGoal);
  }
  if (role === 'flanker') {
    if (!b.flLane) b.flLane = pick([LANE.longBend, LANE.tunBend, LANE.midLow]);
    if (elapsed < 45 && !hit) return go(b.flLane);
    return false; // falls back to its site
  }
  if (role === 'rusher') {
    if (elapsed < 22) return go(LANE.mid); // grab mid early, then drop back to the site
    return false;
  }
  return false; // anchors stay on their site's hold spots
}

// Human-like reaction windows (seconds) per difficulty, before the bot starts moving its crosshair.
const REACT = { easy: [0.5, 0.85], normal: [0.3, 0.5], hard: [0.17, 0.3], elite: [0.12, 0.21] };
// Watch angles from a tile: for each likely enemy approach, the farthest point of the route still in
// view — i.e. the corner an enemy would appear from. Cached since the map is static.
const angleCache = new Map();
function holdAngles(tx, tz, team) {
  const key = tx + ',' + tz + team;
  if (angleCache.has(key)) return angleCache.get(key);
  const [cx, cz] = S.tileCenter(tx, tz), out = [];
  const enemy = S.SPAWNS[team === 'D' ? 'T' : 'D'][2];
  const targets = [enemy, [22, 20], [7, 5], [36, 5]];
  for (const g of targets) {
    const path = S.findPath(tx, tz, g[0], g[1]);
    if (!path || path.length < 3) continue;
    let last = null;
    for (let i = 1; i < path.length; i++) {
      const [px, pz] = S.tileCenter(...path[i]);
      if (!S.losClear(cx, cz, px, pz)) break;
      last = [px, pz];
    }
    if (!last || Math.hypot(last[0] - cx, last[1] - cz) < 3) continue;
    const yaw = Math.atan2(last[0] - cx, last[1] - cz);
    if (!out.some((a) => Math.abs(angDiff(a, yaw)) < 0.35)) out.push(yaw);
  }
  if (!out.length) out.push(Math.atan2(S.tileCenter(...enemy)[0] - cx, S.tileCenter(...enemy)[1] - cz));
  angleCache.set(key, out);
  return out;
}
function turnToward(bot, yaw, dt, k, maxRate) {
  let dy = angDiff(bot.yaw, yaw) * (1 - Math.exp(-k * dt));
  if (maxRate) dy = Math.max(-maxRate * dt, Math.min(maxRate * dt, dy));
  bot.yaw += dy;
}
// run from a live frag the bot has noticed (better bots notice more often)
function fleeFrag(room, bot, dt, w) {
  const b = bot.brain;
  for (const n of room.nades) {
    if (n.k !== 'frag' || n.t < 0.25) continue;
    const d = Math.hypot(n.x - bot.x, n.z - bot.z);
    if (d > 5.5 || Math.abs(n.y - bot.y) > 3) continue;
    b.noticed = b.noticed || {};
    if (b.noticed[n.id] == null) b.noticed[n.id] = Math.random() < 0.4 + 0.28 * bot.skill;
    if (!b.noticed[n.id]) continue;
    let ex = bot.x - n.x, ez = bot.z - n.z; const el = Math.hypot(ex, ez) || 1;
    if (el < 0.2) { ex = Math.sin(bot.yaw + Math.PI); ez = Math.cos(bot.yaw + Math.PI); }
    const sp = w.speed * S.SPRINT_MUL * dt;
    const ox = bot.x, oz = bot.z;
    [bot.x, bot.z] = S.moveCollide(bot.x, bot.z, (ex / el) * sp, (ez / el) * sp, S.PLAYER_R * 0.9);
    if (Math.hypot(bot.x - ox, bot.z - oz) < sp * 0.3) [bot.x, bot.z] = S.moveCollide(bot.x, bot.z, (-ez / el) * sp, (ex / el) * sp, S.PLAYER_R * 0.9);
    bot.moving = true; bot.sprint = true; bot.crouch = false; b.path = null; b.goal = null;
    if (bot.using) { bot.using = false; bot.useProg = 0; }
    return true;
  }
  return false;
}
// bots use their role gadget when it makes sense
function botGadget(room, bot, seen, t) {
  const b = bot.brain;
  if (!(bot.gad > 0) || room.phase !== 'live' || t < (b.gadT || 0) || !bot.role) return;
  const eye = [bot.x, bot.y + S.eyeH(bot.crouch), bot.z];
  const aimAt = (q) => { const d = [q.x - eye[0], q.y + 1.1 - eye[1], q.z - eye[2]], l = Math.hypot(...d) || 1; return d.map((v) => v / l); };
  let use = false, dir = null;
  switch (bot.role) {
    case 'rusher': use = (seen || (b.mem && t < b.mem.until)) && !((bot.boostUntil || 0) > t) && Math.random() < 0.3; break;
    case 'support': {
      if (bot.hp < 55) { use = true; dir = [0, 1, 0]; break; }
      const mate = [...room.players.values()].find((q) => q !== bot && q.alive && q.team === bot.team && q.hp < 55 && Math.hypot(q.x - bot.x, q.z - bot.z) < 22 && S.segClear(eye, [q.x, q.y + 1.1, q.z]));
      if (mate) { use = true; dir = aimAt(mate); }
      break;
    }
    case 'anchor': use = !seen && (b.hold || room.game === 'tdm') && Math.random() < (room.game === 'tdm' ? 0.015 : 0.08) && room.mines.filter((m) => m.owner === bot.id).length < S.MINE.max; break;
    case 'flanker': if (!seen && b.mem && t < b.mem.until && Math.random() < 0.3) { use = true; dir = aimAt(b.mem); } break;
    case 'roamer': use = !seen && (b.alertUntil > t || (b.mem && t < b.mem.until)) && Math.random() < 0.25; break;
    case 'juggernaut': use = seen && (bot.armor || 0) < 50 && Math.random() < 0.3; break;
    case 'demolisher': if (seen && Math.hypot(seen.x - bot.x, seen.z - bot.z) > 6 && Math.hypot(seen.x - bot.x, seen.z - bot.z) < 22 && Math.random() < 0.12) { use = true; dir = aimAt(seen); } break;
    case 'reaper': use = bot.hp < 55 && !!(seen || (b.mem && t < b.mem.until)); break;
    case 'quartermaster': use = !seen && Math.random() < 0.01; break;
    case 'berserker': use = !!seen && bot.hp < 60; break;
    case 'ghost': use = !!seen && bot.hp < 70 && room.smokes.length < 2 && Math.random() < 0.3; break;
    case 'marksman': use = !seen && (b.alertUntil > t || (b.mem && t < b.mem.until)) && Math.random() < 0.25; break;
    case 'duelist': use = !!seen && !((bot.focusUntil || 0) > t) && Math.random() < 0.3; break;
    case 'predator': if (seen && !((seen.marks?.[bot.team] || 0) > t) && Math.random() < 0.3) { use = true; dir = aimAt(seen); } break;
  }
  if (!use) return;
  b.gadT = t + 4;
  room.useGadget(bot, eye, dir || [Math.sin(bot.yaw), 0, Math.cos(bot.yaw)]);
}
function updateBot(room, bot, dt) {
  const b = bot.brain, t = now();
  // RPG carriers fall back to the pistol up close, so they don't blow themselves up
  if (bot.primary === 'rpg') { const tg = b.target; bot.cur = tg && tg.alive && Math.hypot(tg.x - bot.x, tg.z - bot.z) < 9 ? 'secondary' : 'primary'; }
  const wKey = heldGun(bot), w0 = S.WEAPONS[wKey];
  const w = { ...w0, speed: w0.speed * (shieldUp(bot) ? S.SHIELD.speedMul : 1) * S.roleSpeed(bot.role, (bot.boostUntil || 0) > t) };
  const sniper = w.rpm < 120 && !w.pellets;
  // perception
  if (t >= b.think) {
    b.think = t + 0.12 + Math.random() * 0.08;
    const seen = botSee(room, bot);
    botGadget(room, bot, seen, t);
    if (seen) b.mem = { id: seen.id, x: seen.x, y: seen.y, z: seen.z, until: t + rnd(2.5, 3.5), fragged: b.mem?.id === seen.id ? b.mem.fragged : false };
    if (seen && bot.team === 'D') {
      let best = null, bd = Infinity;
      for (const k of ['A', 'B']) { const s = S.SITES[k], [cx, cz] = S.tileCenter((s.x0 + s.x1) / 2, (s.z0 + s.z1) / 2), dd = Math.hypot(seen.x - cx, seen.z - cz); if (dd < bd) { bd = dd; best = k; } }
      if (bd < 32) room.hit = { site: best, t };
    }
    if (seen && (!b.target || b.target.id !== seen.id)) {
      const d = Math.hypot(seen.x - bot.x, seen.z - bot.z), yawTo = Math.atan2(seen.x - bot.x, seen.z - bot.z);
      const off = Math.abs(angDiff(bot.yaw, yawTo));
      // pre-aimed: the enemy showed up right where we were already looking (held angle / last-seen spot)
      const pre = off < 0.3;
      const [lo, hi] = REACT[room.diffKey] || REACT.normal;
      b.perceiveAt = t + rnd(lo, hi) * (pre ? 0.65 : 1) + Math.min(off, 2.2) * 0.05 / Math.sqrt(bot.skill) + d * 0.002 + (seen.moving && !pre ? 0.04 : 0);
      // first flick over- or under-shoots in proportion to how far the crosshair has to travel
      const sgn = Math.sign(angDiff(bot.yaw, yawTo)) || 1;
      b.errY = (gauss() * 0.035 + sgn * Math.min(off, 2) * rnd(-0.1, 0.16)) / Math.pow(bot.skill, 1.5);
      b.errP = (gauss() * 0.03) / bot.skill;
      b.cs = null;
      if (bot.flash > 0 && d > 9 && d < 28 && Math.random() < 0.3 && t - bot.lastThrow > 4) {
        room.throwAt(bot, 'flash', seen.x, seen.z); b.perceiveAt += 0.5;
      } else if (bot.frag > 0 && d > 8 && d < 25 && t - bot.lastThrow > 3 && Math.random() < 0.18) {
        room.throwAt(bot, 'frag', seen.x, seen.z); b.perceiveAt += 0.45;
      } else if (bot.molly > 0 && d > 8 && d < 22 && t - bot.lastThrow > 3 && Math.random() < (bot.team === 'D' ? 0.3 : 0.15)) {
        room.throwAt(bot, 'molly', seen.x, seen.z); b.perceiveAt += 0.45;
      }
    }
    // molly a defuser / planter we can see
    if (seen && seen.using && bot.molly > 0 && t - bot.lastThrow > 2) {
      const d = Math.hypot(seen.x - bot.x, seen.z - bot.z);
      if (d > 5 && d < 24) room.throwAt(bot, 'molly', seen.x, seen.z);
    }
    // enemy ducked behind cover: frag where we last saw them
    if (!seen && b.mem && t < b.mem.until && !b.mem.fragged && bot.frag > 0 && t - bot.lastThrow > 2.5 && Math.random() < 0.12) {
      const d = Math.hypot(b.mem.x - bot.x, b.mem.z - bot.z);
      if (d > 8 && d < 25) { b.mem.fragged = true; room.throwAt(bot, 'frag', b.mem.x, b.mem.z); }
    }
    if (bot.adren > 0 && ((seen && bot.hp < 55) || (bot.hp < 40 && Math.random() < 0.3))) room.useAdrenaline(bot);
    b.target = seen;
    if (!seen) planObjective(room, bot);
  }
  if (t < (b.blindUntil || 0)) b.target = null;
  if (b.mem && (t > b.mem.until || !room.players.get(b.mem.id)?.alive)) b.mem = null;
  bot.moving = false;
  if (fleeFrag(room, bot, dt, w)) return;
  const tgt = b.target && b.target.alive ? b.target : null;
  if (tgt && t >= b.perceiveAt) {
    // combat
    b.holdT = null;
    const tH = tgt.crouch ? S.PLAYER_H_CROUCH : S.PLAYER_H;
    if (b.aimHeadFor !== tgt.id || t > (b.aimHeadUntil || 0)) { b.aimHeadFor = tgt.id; b.aimHeadUntil = t + rnd(0.6, 1.4); b.aimHead = Math.random() < room.diff.head; }
    const aimHead = b.seePart === 'head' || b.aimHead;
    let aimY = aimHead ? tH - 0.18 : tH * 0.66;
    if (w.rocket) aimY = 0.45; // aim low with rockets: a miss still splashes the floor next to them
    // a shield facing us covers the body: go for the exposed feet instead
    // a shield facing us: go for the head when they aim over it, otherwise the exposed feet
    if (shieldUp(tgt)) { const fx = bot.x - tgt.x, fz = bot.z - tgt.z, fl = Math.hypot(fx, fz) || 1; if ((fx * Math.sin(tgt.yaw) + fz * Math.cos(tgt.yaw)) / fl > 0.4) aimY = tgt.ads ? tH - 0.15 : tgt.crouch ? aimY : 0.15; }
    const [tlx, tlz] = S.leanOff(tgt.yaw || 0, tgt.ln || 0), lf = aimHead ? 1 : 0.6;
    const dx = tgt.x + tlx * lf - bot.x, dz = tgt.z + tlz * lf - bot.z, dh = Math.hypot(dx, dz);
    if (b.crouchUntil == null || t > b.crouchUntil + 1.2) b.crouchUntil = t + (dh > 12 && Math.random() < 0.2 + 0.12 * bot.skill ? rnd(0.8, 2) : 0);
    bot.sprint = false;
    const yawTo = Math.atan2(dx, dz), pitchTo = Math.atan2(tgt.y + aimY - (bot.y + S.eyeH(bot.crouch)), dh);
    // smooth crosshair travel toward a slightly-wrong point that converges as the bot settles
    const k = 6 + 4 * bot.skill;
    turnToward(bot, yawTo + b.errY, dt, k, 4 + 3.5 * bot.skill);
    bot.pitch += (pitchTo + b.errP - bot.pitch) * (1 - Math.exp(-k * dt));
    const dec = Math.exp(-(2 + 1.5 * bot.skill) * dt); b.errY *= dec; b.errP *= dec;
    if (bot.using) { bot.using = false; bot.useProg = 0; }
    // counter-strafe: short strafe, full stop, shoot while planted, repeat
    if (!b.cs || t > b.cs.until) {
      const moving = b.cs ? !b.cs.move : false;
      const wantMove = moving && dh > 4 && !sniper && !w.pellets && Math.random() < 0.35 + 0.22 * bot.skill;
      b.cs = wantMove ? { move: true, dir: Math.random() < 0.5 ? -1 : 1, until: t + rnd(0.2, 0.45) / Math.sqrt(bot.skill) } : { move: false, until: t + rnd(0.3, 0.7) / Math.min(1.4, bot.skill) };
    }
    bot.crouch = t < b.crouchUntil && !b.cs.move;
    if (b.cs.move) {
      const sp = w.speed * 0.62 * dt * (bot.adrenUntil > t ? S.ADREN_MUL : 1);
      const ox = bot.x;
      [bot.x, bot.z] = S.moveCollide(bot.x, bot.z, Math.cos(bot.yaw) * sp * b.cs.dir, -Math.sin(bot.yaw) * sp * b.cs.dir);
      if (Math.abs(bot.x - ox) < 1e-4) b.cs.dir *= -1;
      bot.moving = true;
    } else if (w.pellets && dh > 7) {
      const sp = w.speed * 0.8 * dt;
      [bot.x, bot.z] = S.moveCollide(bot.x, bot.z, (dx / dh) * sp, (dz / dh) * sp, S.PLAYER_R * 0.9);
      bot.moving = true;
    }
    const off = Math.abs(angDiff(bot.yaw, yawTo)), tol = Math.min(0.1, Math.atan2(0.3, dh) + 0.012 / bot.skill);
    // up close: sometimes go for a melee strike instead of shooting
    if (dh < 1.4 && off < 0.5 && t - (bot.lastMelee || 0) > 1.1 && Math.random() < 0.04 + 0.04 * bot.skill && room.melee(bot)) return;
    const canShoot = !b.cs.move || bot.skill < 0.8 || w.pellets;
    if (canShoot && !mateInLine(room, bot, tgt) && !(w.rocket && mateNear(room, bot, tgt.x, tgt.z, S.ROCKET.r * 0.8)) && off < tol && Math.abs(bot.pitch - pitchTo) < tol * 1.4 && t - bot.lastShot >= 60 / w.rpm * (w.auto ? 1.15 : 1.6) && t >= (b.burstPause || 0)) {
      bot.lastShot = t;
      const sigma = (0.012 + (bot.moving ? 0.02 : 0) + (w.auto && b.burst > 4 ? 0.018 : 0) + (w.pellets ? 0 : w.spread)) / bot.skill * (bot.crouch ? 0.8 : 1);
      const yaw = bot.yaw + gauss() * sigma, pitch = bot.pitch + gauss() * sigma * 0.7;
      if (w.pellets) {
        const dirs = [];
        for (let i = 0; i < w.pellets; i++) { const py = yaw + gauss() * w.spread * 0.6, pp = pitch + gauss() * w.spread * 0.6; dirs.push([Math.sin(py) * Math.cos(pp), Math.sin(pp), Math.cos(py) * Math.cos(pp)]); }
        room.fire(bot, eyeOf(bot), dirs, wKey);
      } else room.fire(bot, eyeOf(bot), [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)], wKey);
      b.burst = (b.burst || 0) + 1;
      if (b.burst > 6 + Math.random() * 6) { b.burst = 0; b.burstPause = t + rnd(0.2, 0.45); }
    }
    return;
  }
  b.burst = 0;
  if (!tgt) bot.crouch = false;
  // get out of fire
  const fireHere = inFire(room, bot.x, bot.z, 0.4);
  if (fireHere && Math.abs(bot.y - fireHere.y) < 1.2) {
    let ex = bot.x - fireHere.x, ez = bot.z - fireHere.z; const el = Math.hypot(ex, ez) || 1;
    if (el < 0.2) { ex = Math.sin(bot.yaw + Math.PI); ez = Math.cos(bot.yaw + Math.PI); }
    const sp = w.speed * 1.2 * dt;
    [bot.x, bot.z] = S.moveCollide(bot.x, bot.z, (ex / el) * sp, (ez / el) * sp, S.PLAYER_R * 0.9);
    bot.moving = true; bot.sprint = true; b.path = null; b.goal = null;
    if (bot.using) { bot.using = false; bot.useProg = 0; }
    return;
  }
  if (tgt) return; // still reacting: frozen for a split second, like a real player who just got surprised
  // attackers burn a defender angle on the way into the site
  const sd = room.game !== 'tdm';
  if (sd && bot.team === 'T' && bot.molly > 0 && room.phase === 'live' && !b.mollied && room.bomb.state !== 'planted' && Math.random() < 0.02) {
    const st = S.SITES[room.targetSite];
    const [cx, cz] = S.tileCenter((st.x0 + st.x1) / 2, (st.z0 + st.z1) / 2);
    const dSite = Math.hypot(cx - bot.x, cz - bot.z);
    if (dSite < 22 && dSite > 9) {
      b.mollied = true;
      if (Math.random() < 0.45) { const [hx, hz] = S.tileCenter(...pick(S.HOLDS[room.targetSite])); room.throwAt(bot, 'molly', hx, hz); }
    }
  }
  // attackers smoke off defender angles on the way into the site (a second smoke goes on another angle)
  if (sd && bot.team === 'T' && (bot.smoke > 0 || bot.smokewall > 0) && room.phase === 'live' && (b.smoked || 0) < 2 && t > (b.nextSmoke || 0) && room.bomb.state !== 'planted') {
    const st = S.SITES[room.targetSite];
    const [cx, cz] = S.tileCenter((st.x0 + st.x1) / 2, (st.z0 + st.z1) / 2);
    const dSite = Math.hypot(cx - bot.x, cz - bot.z);
    if (dSite < 24 && dSite > 8) {
      b.smoked = (b.smoked || 0) + 1; b.nextSmoke = t + rnd(1.2, 2.5);
      const [hx, hz] = S.tileCenter(...pick(S.HOLDS[room.targetSite]));
      if (bot.smokewall > 0 && (bot.smoke <= 0 || Math.random() < 0.5)) room.throwAt(bot, 'smokewall', hx * 0.5 + bot.x * 0.5, hz * 0.5 + bot.z * 0.5);
      else room.throwAt(bot, 'smoke', hx * 0.75 + bot.x * 0.25, hz * 0.75 + bot.z * 0.25);
    }
  }
  // support attackers flash the site just before the team goes in
  if (sd && b.role === 'support' && bot.team === 'T' && bot.flash > 0 && room.phase === 'live' && !b.supFlash && room.bomb.state !== 'planted') {
    const st = S.SITES[room.targetSite], [cx, cz] = S.tileCenter((st.x0 + st.x1) / 2, (st.z0 + st.z1) / 2), dSite = Math.hypot(cx - bot.x, cz - bot.z);
    if (dSite < 22 && dSite > 8 && Math.random() < 0.03) { b.supFlash = true; room.throwAt(bot, 'flash', ...S.tileCenter(...pick(S.HOLDS[room.targetSite]))); }
  }
  // turn toward recent damage source / noise
  if (b.alertYaw != null && t < b.alertUntil) {
    const dy = angDiff(bot.yaw, b.alertYaw);
    turnToward(bot, b.alertYaw, dt, 5 + 2 * bot.skill, 3 + 2.5 * bot.skill);
    if (Math.abs(dy) > 0.3) return;
  }
  // objective actions
  const bomb = room.bomb;
  if (bot.team === 'T' && bomb.state === 'carried' && bomb.carrier === bot.id && S.inSite(bot.x, bot.z) && b.atGoal) {
    if (!bot.using) { bot.using = true; bot.useX = bot.x; bot.useZ = bot.z; }
    return;
  }
  if (bot.team === 'D' && bomb.state === 'planted' && Math.hypot(bot.x - bomb.x, bot.z - bomb.z) < 1.5) {
    if (!bot.using) { bot.using = true; bot.useX = bot.x; bot.useZ = bot.z; }
    return;
  }
  if (bot.using) { bot.using = false; bot.useProg = 0; }
  // pre-aim where an enemy was last seen; defenders hold that spot for a moment instead of walking off
  let lookYaw = null, lookPitch = 0;
  if (b.mem) {
    const mx = b.mem.x - bot.x, mz = b.mem.z - bot.z, md = Math.hypot(mx, mz);
    lookYaw = Math.atan2(mx, mz);
    lookPitch = Math.atan2(b.mem.y + S.PLAYER_H - 0.2 - (bot.y + S.eyeH(bot.crouch)), md);
    if ((bot.team === 'D' || !sd) && room.bomb.state !== 'planted' && t < b.mem.until - 1.2 && (sd || !b.aggr)) {
      turnToward(bot, lookYaw, dt, 5 + 2 * bot.skill, 3 + 3 * bot.skill);
      bot.pitch += (lookPitch - bot.pitch) * Math.min(1, 6 * dt);
      bot.crouch = !!b.holdCrouch;
      return;
    }
  }
  // follow path
  if (!b.path || b.pi >= b.path.length) {
    b.atGoal = true; bot.sprint = false;
    holdPosition(room, bot, dt, lookYaw);
    return;
  }
  b.atGoal = false; b.holdT = null;
  const [nx, nz] = S.tileCenter(...b.path[b.pi]);
  const dx = nx - bot.x, dz = nz - bot.z, d = Math.hypot(dx, dz);
  if (d < 0.45) { b.pi++; return; }
  const urgent = room.bomb.state === 'planted' && room.bomb.timer < 14;
  if (!urgent && inFire(room, nx, nz, 0.6)) { bot.sprint = false; return; } // wait for the fire to burn out
  const left = b.path.length - b.pi;
  const early = sd && room.timer > S.ROUND.liveTime - 14;
  // contact zones: near the target site (attackers) or anywhere after the opening rush — walk and clear
  const st = S.SITES[bot.team === 'T' ? room.targetSite : b.site] || S.SITES.A;
  const [scx, scz] = S.tileCenter((st.x0 + st.x1) / 2, (st.z0 + st.z1) / 2);
  // TDM: walk and clear whenever an enemy is somewhere close
  const contact = sd ? room.phase === 'live' && !urgent && !early && Math.hypot(scx - bot.x, scz - bot.z) < 26
    : [...room.players.values()].some((q) => q.alive && q.team !== bot.team && Math.hypot(q.x - bot.x, q.z - bot.z) < 22);
  bot.sprint = room.phase === 'live' && left > 8 && t > (b.alertUntil || 0) && !contact && !b.mem && (early || urgent || (room.bomb.state === 'planted' && bot.team === 'D'));
  // pause at corners to check them before walking around
  if (contact && !b.aggr && b.pauseAt !== b.pi && b.pi + 2 < b.path.length) {
    const [ax, az] = S.tileCenter(...b.path[b.pi - 1] || b.path[b.pi]), [cx2, cz2] = S.tileCenter(...b.path[b.pi + 2]);
    const turn = Math.abs(angDiff(Math.atan2(nx - ax, nz - az), Math.atan2(cx2 - nx, cz2 - nz)));
    if (turn > 0.7 && d < 1.2 && Math.random() < 0.65) { b.pauseAt = b.pi; b.pauseUntil = t + rnd(0.35, 0.9); }
  }
  const moveYaw = Math.atan2(dx, dz);
  if (lookYaw == null && contact && b.pi + 3 < b.path.length) {
    // look a few tiles ahead along the route: this naturally pre-aims around the next corner
    const [lx, lz] = S.tileCenter(...b.path[b.pi + 3]);
    lookYaw = Math.atan2(lx - bot.x, lz - bot.z);
  }
  if (t < (b.pauseUntil || 0)) {
    if (lookYaw != null) turnToward(bot, lookYaw, dt, 5, 4);
    return;
  }
  const faceYaw = lookYaw ?? moveYaw;
  const sideways = Math.abs(angDiff(faceYaw, moveYaw)) > 0.6;
  const mul = (bot.sprint && !sideways ? S.SPRINT_MUL * 0.92 : contact || b.mem ? (b.aggr ? 0.9 : 0.72) : 0.95) * (sideways ? 0.8 : 1) * (bot.adrenUntil > t ? S.ADREN_MUL : 1);
  const sp = Math.min(d, w.speed * mul * dt);
  const ox = bot.x, oz = bot.z;
  [bot.x, bot.z] = S.moveCollide(bot.x, bot.z, (dx / d) * sp, (dz / d) * sp, S.PLAYER_R * 0.9);
  bot.moving = true;
  turnToward(bot, faceYaw, dt, b.mem ? 5 : 4, 3 + 2 * bot.skill);
  bot.pitch += (lookPitch - bot.pitch) * Math.min(1, 4 * dt);
  if (Math.hypot(bot.x - ox, bot.z - oz) < sp * 0.3) {
    if ((b.stuck += dt) > 0.6) { b.stuck = 0; b.path = null; b.goal = null; bot.x += rnd(-0.1, 0.1); bot.z += rnd(-0.1, 0.1); if (S.collides(bot.x, bot.z, S.PLAYER_R)) { bot.x = ox; bot.z = oz; } }
  } else b.stuck = 0;
}
// at a hold spot: watch the corners enemies come from, swap between angles, jiggle, sometimes crouch,
// and occasionally reposition to a different spot so the hold isn't predictable
function holdPosition(room, bot, dt, memYaw) {
  const b = bot.brain, t = now();
  const tx = Math.floor(bot.x / S.TILE), tz = Math.floor(bot.z / S.TILE);
  if (!b.holdT || b.holdT.key !== tx + ',' + tz) {
    b.holdT = { key: tx + ',' + tz, angles: holdAngles(tx, tz, bot.team), idx: 0, until: t + rnd(1.5, 4), repo: t + rnd(8, 18) };
    b.holdT.idx = (Math.random() * b.holdT.angles.length) | 0;
    b.holdCrouch = Math.random() < 0.25;
  }
  const h = b.holdT;
  if (t > h.until) {
    if (h.angles.length > 1) h.idx = (h.idx + 1 + ((Math.random() * (h.angles.length - 1)) | 0)) % h.angles.length;
    h.until = t + rnd(2.5, 6); h.jig = rnd(-0.12, 0.12);
    if (Math.random() < 0.2) b.holdCrouch = !b.holdCrouch;
  }
  const yaw = memYaw ?? h.angles[h.idx] + (h.jig || 0) + Math.sin(t * 1.3 + bot.id) * 0.035;
  turnToward(bot, yaw, dt, 3.5 + bot.skill, 2.5 + 1.5 * bot.skill);
  bot.pitch += (-0.02 - bot.pitch) * Math.min(1, 3 * dt);
  bot.crouch = !!b.holdCrouch && room.phase === 'live';
  // small side-steps, like a player adjusting an off-angle
  if (Math.random() < 0.004) h.step = { dir: Math.random() < 0.5 ? -1 : 1, until: t + rnd(0.2, 0.45) };
  if (h.step && t < h.step.until) {
    const sp = 2.2 * dt, ox = bot.x, oz = bot.z;
    [bot.x, bot.z] = S.moveCollide(bot.x, bot.z, Math.cos(bot.yaw) * sp * h.step.dir, -Math.sin(bot.yaw) * sp * h.step.dir, S.PLAYER_R * 0.9);
    if (Math.floor(bot.x / S.TILE) !== tx || Math.floor(bot.z / S.TILE) !== tz) { bot.x = ox; bot.z = oz; h.step = null; }
    else bot.moving = true;
  }
  // defenders rotate between hold spots on their site
  if (room.game !== 'tdm' && bot.team === 'D' && (!b.role || b.role === 'anchor') && room.phase === 'live' && room.bomb.state !== 'planted' && t > h.repo && !b.mem) {
    h.repo = t + rnd(8, 18);
    if (Math.random() < 0.6) {
      const opts = S.HOLDS[b.site].filter((q) => !b.hold || q[0] !== b.hold[0] || q[1] !== b.hold[1]);
      b.hold = pick(opts); setGoal(bot, ...b.hold);
    }
  }
}
// TDM: hunt. Rushers and flankers head for (roughly) where the nearest enemy is; others sweep lanes and sites,
// pausing briefly at each spot to hold an angle.
function tdmObjective(room, bot) {
  const b = bot.brain, t = now();
  if (b.tGoal && !b.atGoal && t < b.tGoalUntil) { setGoal(bot, ...b.tGoal); return; }
  if (b.tGoal && b.atGoal) { if (!b.tArrive) b.tArrive = t + rnd(b.aggr ? 0.4 : 1, b.aggr ? 1.5 : 4); if (t < b.tArrive) return; }
  b.tArrive = null;
  const enemies = [...room.players.values()].filter((q) => q.alive && q.team !== bot.team);
  let goal;
  if (enemies.length && (b.role === 'rusher' || b.role === 'flanker' || b.role === 'support' || Math.random() < 0.5)) {
    enemies.sort((a, c) => Math.hypot(a.x - bot.x, a.z - bot.z) - Math.hypot(c.x - bot.x, c.z - bot.z));
    const e = enemies[Math.random() < 0.7 ? 0 : (Math.random() * enemies.length) | 0];
    goal = nearTile(e.x, e.z, 4);
  } else {
    goal = openTile(...pick([...Object.values(LANE), ...S.HOLDS.A, ...S.HOLDS.B]));
  }
  b.tGoal = goal; b.tGoalUntil = t + rnd(6, 12);
  setGoal(bot, ...goal);
}
function planObjective(room, bot) {
  if (room.game === 'tdm') { tdmObjective(room, bot); return; }
  const b = bot.brain, bomb = room.bomb;
  if (bot.team === 'T') {
    if (bomb.state === 'carried' && bomb.carrier === bot.id) {
      if (!b.plantTile) b.plantTile = randSiteTile(room.targetSite);
      setGoal(bot, ...b.plantTile);
    } else if (bomb.state === 'dropped') {
      // nearest living T goes for the bomb, others push the site
      const ts = room.team('T').filter((p) => p.alive);
      ts.sort((a, c) => Math.hypot(a.x - bomb.x, a.z - bomb.z) - Math.hypot(c.x - bomb.x, c.z - bomb.z));
      if (ts[0] === bot) setGoal(bot, Math.floor(bomb.x / S.TILE), Math.floor(bomb.z / S.TILE));
      else { if (!b.hold) b.hold = randSiteTile(room.targetSite); setGoal(bot, ...b.hold); }
    } else if (bomb.state === 'planted') {
      // post-plant: anchors / support stay tight on the bomb, flankers and roamers cover the outer angles
      if (!b.guard) b.guard = nearTile(bomb.x, bomb.z, b.role === 'anchor' ? 2.5 : b.role === 'support' ? 3.5 : b.role === 'rusher' ? 5 : 8);
      setGoal(bot, ...b.guard);
    } else {
      if (roleObjective(room, bot)) return;
      if (!b.hold) b.hold = randSiteTile(room.targetSite);
      setGoal(bot, ...b.hold);
    }
  } else {
    if (bomb.state === 'planted') {
      const ds = room.team('D').filter((p) => p.alive);
      ds.sort((a, c) => Math.hypot(a.x - bomb.x, a.z - bomb.z) - Math.hypot(c.x - bomb.x, c.z - bomb.z));
      if (ds[0] === bot || ds.length === 1) setGoal(bot, Math.floor(bomb.x / S.TILE), Math.floor(bomb.z / S.TILE));
      else { if (!b.retake) b.retake = nearTile(bomb.x, bomb.z, b.role === 'flanker' || b.role === 'roamer' ? 7 : 3); setGoal(bot, ...b.retake); }
    } else {
      if (roleObjective(room, bot)) return;
      if (!b.hold) b.hold = pick(S.HOLDS[b.site]);
      setGoal(bot, ...b.hold);
    }
  }
}


// ------------------------------------------------------------------ local "connection"
// Behaves like a WebSocket so the client code stays the same.
export function createLocalGame() {
  let room = null, player = null, paused = false, last = performance.now() / 1000;
  const queue = [];
  const deliver = (msg) => { queue.push(msg); if (queue.length === 1) queueMicrotask(flush); };
  function flush() { const q = queue.splice(0); for (const m of q) conn.onmessage?.({ data: m }); }
  const sock = { readyState: 1, local: true, send: (m) => deliver(typeof m === 'string' ? JSON.parse(m) : m) };
  const conn = {
    readyState: 1, onmessage: null, onopen: null, onclose: null,
    send(raw) {
      const m = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (m.t === 'join' && !player) {
        room = new Room('SOLO', m.difficulty);
        const name = String(m.name || 'Player').replace(/[<>]/g, '').slice(0, 14) || 'Player';
        player = room.addHuman(sock, name, m.team, m.role);
        if (m.mode === '1v5') room.setMode('1v5');
        if (m.ff === false || m.ff === 0) room.ff = false;
        if (m.game === 'tdm') room.setGame('tdm');
        deliver({ t: 'welcome', id: player.id, room: 'SOLO', team: player.team, difficulty: room.diffKey });
        room.sendSnap(true);
        return;
      }
      if (m.t === 'ping') { deliver({ t: 'pong', ts: m.ts }); return; }
      if (m.t === 'difficulty') { room?.setDifficulty(m.v); return; }
      if (m.t === 'mode') { room?.setMode(m.v); return; }
      if (m.t === 'game') { room?.setGame(m.v); return; }
      if (m.t === 'ff') { room?.setFF(m.v); return; }
      if (room && player) room.onMessage(player, m);
    },
    online: false, // hosting: the match never pauses for the host's menu
    close() { stopTicker(); conn.readyState = 3; },
    setPaused(v) { paused = !!v && !conn.online; last = performance.now() / 1000; },
    goOnline() { conn.online = true; paused = false; if (room) { room.online = true; for (const p of room.players.values()) p.cheats = {}; } },
    get paused() { return paused; },
    get room() { return room; },
    step(dt) { simT += dt; room?.update(dt); }, // test hook
  };
  const tickFn = () => {
    const t = performance.now() / 1000;
    let dt = t - last; last = t;
    if (paused || !room) return;
    // a throttled tab can stall; catch up in fixed steps (bounded) instead of one huge jump
    let steps = 0;
    while (dt > 0 && steps < 8) { const d = Math.min(dt, 0.1); simT += d; try { room.update(d); } catch (e) { console.error(e); } dt -= d; steps++; }
  };
  // a worker-driven clock keeps ticking when the tab is in the background (needed when hosting)
  let timer = null, worker = null;
  try {
    if (typeof Worker !== 'undefined' && typeof Blob !== 'undefined') {
      const url = URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${Math.round(TICK * 1000)});`], { type: 'text/javascript' }));
      worker = new Worker(url); worker.onmessage = tickFn;
    }
  } catch { worker = null; }
  if (!worker) timer = setInterval(tickFn, TICK * 1000);
  const stopTicker = () => { if (timer) clearInterval(timer); worker?.terminate(); };
  queueMicrotask(() => conn.onopen?.());
  return conn;
}
