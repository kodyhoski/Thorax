/* THORAX sound engine.
   Runs in three places from this one file: the AudioWorklet (live), the page (offline bounce) and Node (tests).
   Everything is synthesised. Control rate is 16 samples; all audio paths are per sample. */
(function (root) {
'use strict';
const TAU = Math.PI * 2, CR = 16;
const clamp = (x, a, b) => x < a ? a : x > b ? b : x;
const lerp = (a, b, t) => a + (b - a) * t;
const xp = (a, b, t) => a * Math.pow(b / a, t);

/* ------------------------------------------------------------------ parameters */
const COMMON = [
  ['Vary', 0.35, 'How different each hit is from the last'],
  ['Drive', 0.2, 'Saturation'],
  ['Level', 0.75, 'Volume']
];
const ENGINES = [
  { id: 'squish', name: 'Squish', params: [
    ['Size', 0.6, 'Gnat to boot-sized'],
    ['Force', 0.6, 'How fast it gets crushed'],
    ['Shell', 0.6, 'Brittle casing that cracks'],
    ['Goo', 0.7, 'Wet bubbles and film'],
    ['Thick', 0.55, 'Watery to syrupy'],
    ['Squelch', 0.7, 'Goo flapping through a gap'],
    ['Suck', 0.5, 'Suction when it lets go'],
    ['Squirt', 0.35, 'Jet of fluid under pressure'],
    ['Guts', 0.45, 'Grinding and oozing afterwards']], common: COMMON },
  { id: 'servo', name: 'Servo', params: [
    ['Size', 0.5, 'Wrist joint to leg'],
    ['Speed', 0.55, 'How fast the parts move'],
    ['Parts', 0.45, 'Moves per transformation'],
    ['Motor', 0.6, 'Electric whine'],
    ['Air', 0.3, 'Hydraulic hiss'],
    ['Teeth', 0.45, 'Ratchet and gear teeth'],
    ['Clank', 0.6, 'Latches locking home'],
    ['Stairs', 0.5, 'Pitch moves in steps'],
    ['Morph', 0.5, 'Hollow metal sweep']], common: COMMON },
  { id: 'rubber', name: 'Rubber', params: [
    ['Pitch', 0.4, 'Tuning of the skin'],
    ['Stretch', 0.55, 'How far tension bends pitch'],
    ['Rub', 0.5, 'Finger dragging on latex'],
    ['Grip', 0.5, 'Slippery to sticky'],
    ['Snap', 0.6, 'Release of the band'],
    ['Bounce', 0.2, 'Repeats that speed up'],
    ['Gloss', 0.35, 'Shiny plastic ping'],
    ['Bass', 0.5, 'Rubbery low end'],
    ['Damp', 0.4, 'Bright to dead']], common: COMMON },
  { id: 'alien', name: 'Alien', params: [
    ['Pitch', 0.4, 'Base frequency'],
    ['Tangle', 0.45, 'Oscillators bending each other'],
    ['Burn', 0.3, 'Self-feedback into noise'],
    ['Spread', 0.5, 'Ratios between oscillators'],
    ['Rate', 0.5, 'How often it changes its mind'],
    ['Shred', 0.4, 'Stutters that shrink'],
    ['Ring', 0.3, 'Tuned metal tube'],
    ['Talk', 0.4, 'Vowel-shaped mouth'],
    ['Length', 0.4, 'Decay']], common: COMMON }
];
const NS = 9, VARY = 9, DRIVE = 10, LEVEL = 11, NP = 12;

/* ------------------------------------------------------------------ building blocks */
class Rng {
  constructor(s) { this.s = (s | 0) || 1; }
  n() { let x = this.s; x ^= x << 13; x ^= x >>> 17; x ^= x << 5; this.s = x; return (x >>> 0) / 4294967296; }
  b() { return this.n() * 2 - 1; }
}
/* topology-preserving state variable filter; bp has unity gain at centre */
class Svf {
  constructor() { this.a = 0; this.c = 0; this.set(0.05, 1); }
  set(f, q) { // f = cycles per sample
    const g = Math.tan(Math.PI * clamp(f, 0.0002, 0.46));
    this.k = 1 / q; this.a1 = 1 / (1 + g * (g + this.k)); this.a2 = g * this.a1; this.a3 = g * this.a2;
  }
  run(x) {
    const v3 = x - this.c, v1 = this.a1 * this.a + this.a2 * v3, v2 = this.c + this.a2 * this.a + this.a3 * v3;
    this.a = 2 * v1 - this.a; this.c = 2 * v2 - this.c; this.lp = v2;
    return v1 * this.k;
  }
  clear() { this.a = this.c = 0; }
}
/* decaying sine resonator; an impulse of 1 rings at amplitude 1 */
class Mode {
  constructor() { this.y1 = this.y2 = 0; this.a1 = this.a2 = this.g = 0; }
  set(f, decSamples) {
    f = clamp(f, 0.0003, 0.45); const w = TAU * f, r = Math.exp(-1 / decSamples);
    this.a1 = 2 * r * Math.cos(w); this.a2 = r * r; this.g = Math.sin(w);
  }
  run(x) { const y = this.g * x + this.a1 * this.y1 - this.a2 * this.y2; this.y2 = this.y1; this.y1 = y; return y; }
  clear() { this.y1 = this.y2 = 0; }
}
/* tanh with first-order antiderivative anti-aliasing */
class Sat {
  constructor() { this.x = 0; this.F = 0; }
  run(x) {
    const ax = Math.abs(x), F = ax + Math.log1p(Math.exp(-2 * ax)) - 0.6931471805599453, d = x - this.x;
    const y = Math.abs(d) < 1e-4 ? Math.tanh(0.5 * (x + this.x)) : (F - this.F) / d;
    this.x = x; this.F = F; return y;
  }
}
const cubic = (b, m, w, d) => { // read d samples behind w, 4-point Lagrange
  const p = w - d, i = Math.floor(p), t = p - i;
  const a = b[(i - 1) & m], c = b[i & m], e = b[(i + 1) & m], g = b[(i + 2) & m];
  const c1 = e - a / 3 - c / 2 - g / 6, c2 = (a + e) / 2 - c, c3 = (g - a) / 6 + (c - e) / 2;
  return ((c3 * t + c2) * t + c1) * t + c;
};

class Engine {
  constructor(def, fs, seed) {
    this.def = def; this.fs = fs; this.dt = CR / fs; this.r = new Rng(seed);
    this.all = def.params.concat(def.common);
    this.p = Float64Array.from(this.all, a => a[1]);   // targets
    this.s = Float64Array.from(this.p);                // smoothed
    this.o = new Float64Array(NP);                     // per-hit offsets
    this.q = new Float64Array(NP);                     // what the model reads
    this.bend = 1; this.vel = 1; this.held = false; this.x = this.y = 0.5; this.agit = 0;
    this.quiet = 1e9; this.sat = [new Sat(), new Sat()]; this.v0 = this.v1 = 0; this.L = this.R = 0;
    this.lv = this.p[LEVEL]; this.peak = 0;
    this.init();
  }
  control() {
    const v = this.s;
    for (let i = 0; i < NP; i++) {
      v[i] += (this.p[i] - v[i]) * 0.04;
      this.q[i] = i < NS ? clamp(v[i] + this.o[i], 0, 1) : v[i];
    }
    this.agit *= Math.exp(-this.dt / 0.07);
    this.model();
  }
  hit(vel, bend) {
    const a = this.p[VARY] * 0.4;
    for (let i = 0; i < NS; i++) this.o[i] = this.r.b() * a * (i === 0 ? 0.5 : 1);
    this.vel = vel; this.bend = Math.pow(2, bend || 0); this.quiet = 0;
    // a new hit must not wait for knob smoothing
    for (let i = 0; i < NS; i++) this.q[i] = clamp(this.s[i] + this.o[i], 0, 1);
    this.start();
  }
  down(x, y) { this.x = x; this.y = y; this.x0 = x; this.moved = false; this.held = true; this.hit(1, 0); }
  move(x, y) {
    const d = Math.hypot(x - this.x, y - this.y); this.x = x; this.y = y;
    if (Math.abs(x - this.x0) > 0.04) this.moved = true;
    this.agit = Math.min(1.6, this.agit + d * 5); this.quiet = 0;
  }
  up() { this.held = false; this.quiet = 0; this.let(); }
  let() {}
  /* adds n samples to l and r. n must be a multiple of CR */
  process(l, r, off, n) {
    if (this.quiet > this.fs * 0.25 && !this.held) { this.lv = this.s[LEVEL] = this.p[LEVEL]; for (let i = 0; i < NP; i++) this.s[i] = this.p[i]; return; }
    for (let k = 0; k < n; k += CR) {
      this.control();
      const d = this.s[DRIVE], g = 1 + d * d * 28, mk = 1 / Math.pow(g, 0.62), wet = Math.min(1, d * 12);
      const lt = this.s[LEVEL] * this.s[LEVEL] * 1.6; let pk = 0;
      for (let i = 0; i < CR; i++) {
        this.tick();
        let a = this.L, b = this.R;
        if (wet > 0) { a += (this.sat[0].run(a * g) * mk - a) * wet; b += (this.sat[1].run(b * g) * mk - b) * wet; }
        this.lv += (lt - this.lv) * 0.002;
        a *= this.lv; b *= this.lv;
        const m = Math.abs(a) + Math.abs(b); if (m > pk) pk = m;
        l[off + k + i] += a; r[off + k + i] += b;
      }
      if (!(pk < 1e4)) { // a blown-up filter resets itself instead of killing the output
        for (let i = 0; i < CR; i++) l[off + k + i] = r[off + k + i] = 0;
        this.init(); this.sat = [new Sat(), new Sat()]; this.lv = 0; pk = 0;
      }
      this.peak = Math.max(this.peak * 0.97, pk);
      this.quiet = pk > 2e-4 || this.busy() ? 0 : this.quiet + CR;
    }
  }
  busy() { return false; }
}

/* ------------------------------------------------------------------ SQUISH
   A shell around a chamber of goo. Pressing raises pressure; the shell cracks in avalanches,
   goo is forced through a gap (squelch, bubbles, film), and letting go sucks it back in. */
class Squish extends Engine {
  init() {
    const N = 28;
    this.pr = 0; this.lpT = 0; this.phase = 0; this.tm = 0; this.pin = 0; this.u = 0; this.exc = 0; this.ooze = 0;
    this.chips = Array.from({ length: N }, () => ({ on: 0, a: new Mode(), b: new Mode(), n: 0, amp: 0, gl: 0, gr: 0 }));
    this.bub = Array.from({ length: N }, () => ({ on: 0, ph: 0, inc: 0, rise: 0, e0: 1, env: 0, dec: 0, at: 0, ad: 0, gl: 0, gr: 0, h: 0 }));
    this.ci = this.bi = 0;
    this.F = [new Svf(), new Svf(), new Svf()]; this.film = [new Svf(), new Svf()]; this.jet = new Svf(); this.th = new Mode(); this.th.set(0.002, 100);
    this.fm = [0.01, 0.03, 0.07]; this.sq = 0; this.sqInc = 0; this.pe = 0; this.pd = 0.99; this.pn = 0; this.stick = 0; this.stT = 0; this.stl = 0;
    this.gate = 0; this.gT = 0; this.lamC = this.lamB = 0; this.thI = 0; this.jf = 0.1; this.wob = 0; this.wobT = 0; this.click = 0;
    this.gu = 0; this.jA = 0; this.fA = 0; this.gA = 0; this.wph = 0; this.integ = 0;
  }
  start() {
    this.phase = 1; this.tm = 0; this.integ = 1; this.exc += 2;
    if (this.pr > 0.35) this.pr *= 0.35;            // rolls: back off, then press again
    this.lpT = this.pr;
    const q = this.q, sz = this.scale();
    this.th.set(xp(58, 150, 1 - q[0]) * this.bend / this.fs, this.fs * lerp(0.018, 0.05, q[0]));
    this.thI = 0.22 * this.vel * (0.3 + 0.7 * q[1]);
    this.crack(0.5 * this.vel); void sz;
  }
  let() { if (this.phase === 2 || this.phase === 1) this.tm = Math.max(this.tm, 0); }
  scale() { return Math.pow(2, (0.5 - this.q[0]) * 3) * this.bend; }
  busy() { return this.phase > 0 || this.ooze > 0.02; }
  crack(e) {
    const q = this.q, r = this.r, c = this.chips[this.ci = (this.ci + 1) % this.chips.length], sz = Math.pow(this.scale(), 0.6), fs = this.fs;
    const f = xp(850, 5200, r.n()) * sz * (1.1 - 0.3 * e);
    c.a.set(f / fs, fs * xp(0.0012, 0.006, r.n())); c.b.set(f * lerp(1.5, 2.7, r.n()) / fs, fs * xp(0.0006, 0.003, r.n()));
    c.a.clear(); c.b.clear();
    c.n = (fs * lerp(0.0002, 0.0016, e * r.n())) | 0 || 1; c.on = (fs * 0.04) | 0;
    c.amp = e * Math.sqrt(q[2]) * 1.25 / Math.sqrt(c.n) * 1.5;
    const p = r.b() * 0.7; c.gl = Math.sqrt(0.5 - p / 2); c.gr = Math.sqrt(0.5 + p / 2);
  }
  bubble(a) {
    const q = this.q, r = this.r, b = this.bub[this.bi = (this.bi + 1) % this.bub.length], fs = this.fs, th = q[4];
    const f = xp(210, xp(3600, 1100, th), Math.pow(r.n(), 1.3)) * Math.pow(this.scale(), 0.8);
    const cyc = lerp(9, 2.6, th) * lerp(0.6, 1.5, r.n());
    b.inc = f / fs; b.ph = 0; b.env = a * lerp(0.35, 1, r.n()); b.dec = Math.exp(-f / (cyc * fs));
    b.rise = lerp(0.03, 0.42, r.n()); b.e0 = b.env; // the neck closes and pitch creeps up. Bounded, so it never turns into a zap
    b.at = 0; b.ad = Math.min(0.5, f * 1.6 / fs); b.on = 1; b.h = lerp(0.1, 0.55, th * r.n());
    const p = r.b() * 0.8; b.gl = Math.sqrt(0.5 - p / 2); b.gr = Math.sqrt(0.5 + p / 2);
  }
  model() {
    const q = this.q, dt = this.dt, r = this.r, fs = this.fs, force = q[1], guts = q[8], thick = q[4], sz = this.scale();
    // the press: a programme for hits, the finger for holds
    let tgt = 0, tau = 0.03;
    this.tm += dt;
    if (this.phase === 1) {
      const ta = xp(0.32, 0.012, force) * (0.6 + 0.4 * this.vel);
      tgt = 1.15; tau = ta;
      if (this.pr > 0.86 || this.tm > ta * 4) { this.phase = 2; this.tm = 0; }
    }
    if (this.phase === 2) {
      const hold = this.held ? 1e9 : lerp(0.015, 0.05, r.n()) + guts * guts * 0.42;
      this.wobT -= dt; if (this.wobT <= 0) { this.wobT = lerp(0.03, 0.14, r.n()); this.wob = r.b(); }
      tgt = this.held ? lerp(1, 0.35, this.y) + 0.35 * (this.x - 0.5) * 0.5 : 0.8;
      tgt += this.wob * (this.held ? 0.08 + Math.min(0.5, this.agit * 0.5) : 0.32 * guts); tau = this.held ? 0.03 : 0.028;
      if (this.tm > hold) { this.phase = 3; this.tm = 0; }
    }
    if (this.phase === 3) { tgt = 0; tau = xp(0.11, 0.022, q[6]); if (this.pr < 0.02) this.phase = 0; }
    const k = 1 - Math.exp(-dt / tau);
    this.lpT += (tgt - this.lpT) * Math.min(1, k * 2.2);
    const dp = (this.lpT - this.pr) * Math.min(1, k * 2.2); this.pr += dp;
    const rate = dp / dt;

    // shell: cracks answer to rising pressure and set each other off
    this.exc *= Math.exp(-dt / 0.009);
    const up = Math.max(0, rate) + this.agit * 5;
    this.lamC = q[2] * q[2] * (Math.min(30, up) * 9 * (0.15 + this.pr) + this.exc * 55 * (0.3 + q[2]));
    if (r.n() < this.lamC * dt) {
      const e = Math.min(1, 0.09 * Math.pow(r.n() + 1e-6, -0.55)) * (0.35 + 0.65 * this.vel);
      this.crack(e); this.exc += e * 2.1 + 0.12; this.click = e;
    }
    // goo: chamber pressure drives flow through the gap, both ways
    this.pin += dp * (dp > 0 ? 2.2 : 2.6 * q[6] + 0.25);
    this.pin *= Math.exp(-dt * lerp(17, 7, thick));
    if (this.held) this.pin += this.agit * dt * 9 * (this.wob > 0 ? 1 : -0.6);
    this.u = Math.tanh(this.pin * 1.4); let u = Math.abs(this.u);
    this.ooze += u * guts * dt * 7; this.ooze *= Math.exp(-dt / lerp(0.06, 0.75, guts)); this.ooze = Math.min(1.2, this.ooze);
    this.gT -= dt; if (this.gT <= 0) { this.gT = xp(0.012, 0.13, r.n()); this.gate = r.n() < 0.5 ? r.n() : 0; }
    const oz = this.ooze * this.gate * 0.55; const w = Math.min(1, u + oz); this.gu += (w - this.gu) * 0.3;

    this.lamB = q[3] * (u * 210 + oz * 120) * lerp(1.2, 0.55, thick);
    if (r.n() < this.lamB * dt) this.bubble((0.1 + 0.42 * q[3]) * (0.35 + 0.65 * w));

    // squelch: the gap flaps. Rate follows flow, and never settles
    this.sqInc = (xp(16, 9, thick) + 150 * Math.pow(w, 1.4) * lerp(1.3, 0.55, thick)) * Math.pow(sz, 0.45) / fs;
    const open = this.u > 0 ? this.pr : 0.55 - 0.45 * this.pr; // sucking opens the mouth the other way
    const j = 0.12 * this.stick, a = Math.pow(sz, 0.7);
    this.fm[0] += (xp(230, 820, open + j) * a / fs - this.fm[0]) * 0.12;
    this.fm[1] += (xp(620, 2300, clamp(open * 0.8 + this.gate * 0.35, 0, 1)) * a / fs - this.fm[1]) * 0.12;
    this.fm[2] += (xp(2100, 4600, clamp(open + j, 0, 1.2)) * Math.sqrt(a) / fs - this.fm[2]) * 0.12;
    this.F[0].set(this.fm[0], 5.5); this.F[1].set(this.fm[1], 7); this.F[2].set(this.fm[2], 5);

    // film: sticky strands letting go
    this.stT -= dt; if (this.stT <= 0) { this.stT = xp(0.0015, 0.018, r.n()) * lerp(0.7, 1.7, thick); this.stick = Math.pow(r.n(), 3); }
    this.film[0].set(xp(900, 3000, 0.5 * open + 0.5 * this.stick) * Math.sqrt(a) / fs, 3.2);
    this.film[1].set(xp(2200, 5600, this.stick) * Math.pow(a, 0.3) / fs, 2.6);
    this.fA = q[3] * w * 0.5; this.gA = q[5] * Math.pow(this.gu, 0.7);
    // jet
    const jp = Math.max(0, this.u - 0.35) * 1.5; this.jA += (q[7] * jp * jp * 0.55 - this.jA) * 0.2;
    this.jet.set(xp(1300, 6200, clamp(this.pin * 0.8, 0, 1)) * Math.pow(a, 0.4) / fs, 2.2);
  }
  tick() {
    const r = this.r; let l = 0, rr = 0;
    for (const c of this.chips) if (c.on > 0) {
      const x = c.n > 0 ? r.b() * c.amp : 0; c.n--; c.on--;
      const y = c.a.run(x) + 0.6 * c.b.run(x) + x * 0.35; l += y * c.gl; rr += y * c.gr;
    }
    for (const b of this.bub) if (b.on) {
      b.ph += b.inc * (1 + b.rise * (1 - b.env / b.e0)); if (b.ph > 1) b.ph -= 1; b.at += (1 - b.at) * b.ad; b.env *= b.dec;
      const s = Math.sin(TAU * b.ph + b.h * 2 * Math.sin(TAU * 0.5 * b.ph + b.env * 9)), y = s * b.env * b.at; l += y * b.gl; rr += y * b.gr;
      if (b.env < 1e-4) b.on = 0;
    }
    // squelch pulse
    this.sq += this.sqInc;
    if (this.sq >= 1) {
      this.sq = this.sq - 1 + r.n() * 0.55; const e = Math.pow(r.n(), 0.8);
      this.pe = r.n() < 0.14 ? 0.05 : 0.25 + 0.75 * e; this.pd = Math.exp(-1 / (this.fs * lerp(0.0005, 0.0032, r.n() * (0.4 + 0.6 * this.q[4]))));
    }
    this.pe *= this.pd; const nz = r.b();
    const ex = this.pe * (0.45 + 0.75 * nz) * this.gA;
    const m = 2.4 * this.F[0].run(ex) + 2.6 * this.F[1].run(ex) + 1.4 * this.F[2].run(ex);
    this.stl += (this.stick - this.stl) * 0.012;
    const fl = this.stl * this.fA, a = this.film[0].run(r.b()) * fl * 2.0, b = this.film[1].run(r.b()) * fl * 1.5, jj = this.jet.run(nz) * this.jA * 1.6;
    const t = this.th.run(this.thI) ; this.thI *= 0.0;
    const c = m * 1.9 + t * 0.9 + jj;
    this.L = (c + a + b * 0.4 + l) * this.vel; this.R = (c + a * 0.5 + b + rr) * this.vel;
  }
}

/* ------------------------------------------------------------------ SERVO
   A joint with position and velocity. Motor, gear teeth, hydraulics and latches all read the same motion. */
const CG = [0.2, 0.26, 0.3, 0.32, 0.32, 0.3, 0.3, 0.26, 0.24, 0.2];
const BAR = [1, 1.52, 2.26, 2.76, 3.71, 4.9, 5.4, 6.83, 8.2, 9.9];
class Servo extends Engine {
  init() {
    this.pos = 0; this.v = 0; this.left = 0; this.seg = null; this.gap = 0; this.dir = 1; this.prog = 0; this.sd = 0.2; this.sl = 1; this.acc = 1;
    this.ph = this.ph2 = 0; this.inc = 0; this.modes = BAR.map(() => new Mode()); this.imp = 0; this.impD = 0.9; this.nx = 0; this.nD = 0.99;
    this.tk = [new Mode(), new Mode()]; this.tkI = 0; this.tooth = 0; this.body = [new Svf(), new Svf(), new Svf()];
    this.air = new Svf(); this.airA = 0; this.puff = 0; this.mA = 0; this.buf = new Float32Array(2048); this.w = 0; this.dl = 200; this.dT = 200; this.fbL = 0;
    this.f0 = 200; this.lat = 0; this.man = false; this.base = 1; this.steps = 6; this.gr = 7.1; this.dc = 0; this.dcx = 0; this.kick = new Mode(); this.kick.set(0.0015, 900); this.kI = 0;
  }
  scale() { return Math.pow(2, (0.5 - this.q[0]) * 3) * this.bend; }
  busy() { return this.left > 0 || this.seg || this.held || this.lat > 0; }
  start() {
    this.left = 1 + Math.round(this.q[2] * this.q[2] * 13); this.seg = null; this.gap = 0; this.man = false; this.acc = lerp(0.8, 1.12, this.r.n());
    this.sf = 1; this.dir = this.r.n() < 0.65 ? 1 : -1; this.latch(0.45); this.puff = 1;
  }
  let() { if (this.man) { this.latch(1); this.left = 0; this.seg = null; this.man = false; } }
  latch(a) {
    const r = this.r, q = this.q, sz = this.scale(), f = xp(260, 620, r.n()) * sz, d = lerp(0.006, 0.085, q[6] * q[6]) * lerp(0.6, 1.3, r.n());
    this.modes.forEach((m, i) => m.set(f * BAR[i] * (1 + r.b() * 0.05) / this.fs, this.fs * d / (1 + i * 0.33)));
    this.imp = a * 0.15; this.impD = Math.exp(-1 / (this.fs * xp(0.00015, 0.0009, r.n())));
    this.nx = a * 0.6; this.nD = Math.exp(-1 / (this.fs * lerp(0.002, 0.009, r.n())));
    this.kick.set(xp(52, 95, r.n()) * Math.pow(sz, 0.5) / this.fs, this.fs * 0.028); this.kI = a * 0.3;
    if (a > 0.6 && r.n() < 0.6) this.lat = lerp(0.025, 0.07, r.n());
  }
  model() {
    const q = this.q, dt = this.dt, r = this.r, fs = this.fs, sz = this.scale(); let vt = 0;
    if (this.lat > 0) { this.lat -= dt; if (this.lat <= 0) this.latch(0.55); }
    if (this.held && this.moved && !this.man) { this.man = true; this.seg = null; this.left = 0; this.pos = this.x; this.steps = 3 + Math.round(q[7] * 11); }
    if (this.man) {
      vt = clamp((this.x - this.pos) * 9, -1.4, 1.4); this.prog = this.x; this.dir = 1;
    } else if (this.seg) {
      const g = this.seg; g.t += dt / g.d;
      const e = Math.min(1, g.t / 0.14, (1 - g.t) / 0.1); vt = this.dir * g.s * Math.max(0, e); this.prog = this.dir > 0 ? g.t : 1 - g.t;
      if (g.t >= 1) { this.seg = null; this.gap = lerp(0.004, 0.05, r.n()) * xp(1.6, 0.4, q[1]); this.latch(this.left ? 0.35 + 0.4 * r.n() : 1); if (r.n() < 0.4) this.puff = 1; }
    } else if (this.left > 0) {
      this.gap -= dt;
      if (this.gap <= 0) {
        this.left--; this.sf *= this.acc;
        this.seg = { t: 0, d: xp(0.75, 0.045, q[1]) * lerp(0.45, 1.5, r.n()) * this.sf, s: lerp(0.4, 1.1, r.n()) };
        if (r.n() < 0.7) this.dir = -this.dir;
        this.base = Math.pow(2, Math.round(r.b() * 7) / 12 * (0.3 + this.s[VARY])); this.steps = 3 + Math.floor(r.n() * (3 + q[7] * 9)); this.gr = [5.03, 7.1, 9.07, 11.13][(r.n() * 4) | 0];
      }
    }
    this.v += (vt - this.v) * (1 - Math.exp(-dt / 0.012)); const av = Math.abs(this.v);
    this.pos += this.v * dt * (this.man ? 1 : 1.6);
    // pitch: position glide, chopped into stairs
    const st = q[7], pg = clamp(this.prog, 0, 1), stair = Math.floor(pg * this.steps + 0.0001) / this.steps;
    const glide = lerp(pg, stair, Math.min(1, st * 2.2));
    const f = 118 * sz * this.base * Math.pow(2, glide * lerp(0.9, 2.3, st)) * (0.45 + 0.75 * Math.min(1.2, av));
    this.f0 += (f - this.f0) * (st > 0.3 ? 0.5 : 0.15); this.inc = this.f0 / fs;
    this.mA += (q[3] * Math.min(1, av * 1.8) * 1.05 - this.mA) * 0.12;
    this.body[0].set(620 * sz / fs, 2.5); this.body[1].set(xp(900, 3400, glide) * Math.sqrt(sz) / fs, 4); this.body[2].set(5200 / fs, 1.5);
    // teeth
    this.tooth += av * dt * xp(14, 190, q[5]) * (this.man ? 1 : 1) ;
    if (this.tooth >= 1) {
      this.tooth %= 1; this.tkI = (0.5 + 0.5 * r.n()) * Math.min(1, q[5] * 2.4) * 0.5; const f1 = xp(1300, 2300, glide) * Math.sqrt(sz);
      this.tk[0].set(f1 * (1 + r.b() * 0.03) / fs, fs * 0.0035); this.tk[1].set(f1 * 2.37 / fs, fs * 0.002);
    }
    // air
    this.puff *= Math.exp(-dt / lerp(0.03, 0.14, q[4])); this.airA += (q[4] * (av * 0.55 + this.puff * 1.0) - this.airA) * 0.15;
    this.air.set(xp(1100, 6000, clamp(av * 0.5 + this.puff * 0.5, 0, 1)) * Math.pow(sz, 0.4) / fs, 1.3);
    // hollow metal tube whose length is the joint position
    this.dT = clamp(fs * xp(0.0052, 0.00045, clamp(glide * 0.7 + av * 0.25, 0, 1)) / Math.sqrt(sz), 8, 2000); this.fbL = 0.86 * Math.min(1, q[8] * 1.5);
    this.pan = clamp((this.man ? this.x : pg) - 0.5, -0.5, 0.5) * 0.7;
  }
  blep(t, d) { if (t < d) { t /= d; return t + t - t * t - 1; } if (t > 1 - d) { t = (t - 1) / d; return t * t + t + t + 1; } return 0; }
  tick() {
    const r = this.r, i = Math.min(0.4, this.inc * (1 + r.b() * 0.012)), i2 = Math.min(0.4, i * this.gr);
    this.ph += i; if (this.ph >= 1) this.ph -= 1; this.ph2 += i2; if (this.ph2 >= 1) this.ph2 -= 1;
    const saw = 2 * this.ph - 1 - this.blep(this.ph, i), saw2 = 2 * this.ph2 - 1 - this.blep(this.ph2, i2);
    const mx = (saw * 0.7 + saw2 * 0.38 * (0.55 + 0.45 * saw)) * this.mA;
    let y = mx * 0.4 + 0.75 * this.body[0].run(mx) + 1.0 * this.body[1].run(mx) + 0.35 * this.body[2].run(mx);
    const tk = this.tk[0].run(this.tkI) + 0.6 * this.tk[1].run(this.tkI); this.tkI = 0; y += tk;
    y += this.air.run(r.b()) * this.airA * 1.5;
    // clank
    let c = 0; const e = this.imp * (0.6 + 0.8 * r.b()); this.imp *= this.impD; if (this.imp < 1e-7) this.imp = 0;
    for (let k = 0; k < 10; k++) c += this.modes[k].run(e) * CG[k];
    const n = r.b() * this.nx; this.nx *= this.nD; c = (c + n * 0.55 + this.kick.run(this.kI) * 0.9) * this.q[6] * 1.5; this.kI = 0;
    y += c * 0.55;
    // tube
    this.dl += (this.dT - this.dl) * 0.004; const d = cubic(this.buf, 2047, this.w, this.dl);
    const fb = y + Math.tanh(d * 1.2) * this.fbL / 1.2; this.buf[this.w] = fb; this.w = (this.w + 1) & 2047;
    const m = Math.min(1, this.q[8] * 1.6), z = y * (1 - 0.45 * m) + d * m * 0.7 + c * 0.45;
    this.dc = z - this.dcx + 0.9975 * this.dc; this.dcx = z;
    const o = this.dc * this.vel; this.L = o * (1 - this.pan) * 0.85; this.R = o * (1 + this.pan) * 0.85;
  }
}

/* ------------------------------------------------------------------ RUBBER
   A band whose tension sets its pitch. Rubbing is a friction loop on a waveguide, so it squeaks
   by sticking and slipping; letting go snaps it, and the tension wobbles back to rest. */
class Rubber extends Engine {
  init() {
    this.a = new Float32Array(8192); this.b = new Float32Array(8192); this.w = 0; this.lp = 0; this.st = 0; this.sv = 0; this.phase = 0; this.tm = 0;
    this.d = 200; this.dT = 200; this.vb = 0; this.vbT = 0; this.con = 0; this.conT = 0; this.pl = 0; this.pD = 0.9; this.plp = 0; this.left = 0; this.nxt = 0; this.iv = 0.2; this.ba = 1;
    this.bp = 0; this.be = 0; this.bs = 0; this.bi = 0; this.gp = this.gm = 0; this.ge = 0; this.gf = 0; this.gI = 0; this.bod = [new Svf(), new Svf(), new Svf()];
    this.chT = 0; this.ch = 1; this.sn = 0; this.dc = this.dcx = 0; this.g = 0.99; this.c = 0.5; this.slope = 3; this.bD = 0.999; this.gD = 0.999; this.ratio = 1.41;
  }
  scale() { return this.bend; }
  busy() { return this.phase > 0 || this.left > 0; }
  start() {
    this.phase = 1; this.tm = 0; this.ba = 1; this.left = Math.round(this.q[5] * this.q[5] * 18); this.iv = lerp(0.12, 0.34, this.r.n()); this.ts = lerp(0.012, 0.17, this.q[2]) * lerp(0.6, 1.4, this.r.n());
    this.ratio = [1.41, 2.76, 3.53, 1.87, 5.19][(this.r.n() * 5) | 0];
  }
  snap(a) {
    const q = this.q, fs = this.fs, r = this.r; this.pl = a * q[4] * 2.6; this.pD = Math.exp(-1 / (fs * lerp(0.0025, 0.0005, q[4]))); this.sv = -a * 9 * this.st; this.sn = a * q[4];
    this.be = a; this.bs = 1; this.bp = 0; this.bD = Math.exp(-1 / (fs * lerp(0.07, 0.24, q[7]))); this.ge = a * q[6]; this.gI = 1; this.gD = Math.exp(-1 / (fs * xp(0.03, 0.2, r.n()))); this.gp = this.gm = 0;
  }
  model() {
    const q = this.q, dt = this.dt, r = this.r, fs = this.fs; this.tm += dt;
    this.chT -= dt; if (this.chT <= 0) { this.chT = xp(0.006, 0.07, r.n()); this.ch = r.n() < 0.22 ? 0.15 : lerp(0.5, 1.3, r.n()); }
    if (this.phase === 1) {
      const tgt = this.held ? 0.25 + 0.95 * this.x : 0.9; this.st += (tgt - this.st) * (1 - Math.exp(-dt / (this.held ? 0.03 : this.ts * 0.5)));
      const spd = this.held ? 0.05 + this.agit * 0.9 : 0.7; this.conT = Math.min(1, q[2] * 1.7) * (this.held ? Math.min(1, 0.15 + this.agit * 2) : 1); this.vbT = (0.05 + 0.3 * spd) * this.ch * (0.4 + q[2]);
      if (!this.held && this.tm > this.ts) { this.phase = 2; this.tm = 0; this.snap(1); this.nxt = this.iv; }
    } else {
      // spring back
      const w = lerp(34, 78, 1 - q[7] * 0.5), z = 0.16 + 0.3 * q[8]; this.sv += (-w * w * this.st - 2 * z * w * this.sv) * dt; this.st = clamp(this.st + this.sv * dt, -0.6, 1.4);
      this.conT = 0; this.vbT *= 0.98;
      if (this.phase === 2 && this.left > 0) {
        this.nxt -= dt;
        if (this.nxt <= 0) { this.left--; this.iv *= 0.8; this.nxt = Math.max(0.011, this.iv); this.ba *= 0.9; this.st = 0.55 * this.ba + 0.2 * r.n(); this.snap(this.ba); }
      } else if (this.phase === 2 && this.tm > 0.1) this.phase = 0;
    }
    this.con += (this.conT - this.con) * 0.1; this.vb += (this.vbT - this.vb) * 0.08;
    const f = clamp(xp(70, 900, q[0]) * this.bend * Math.pow(2, this.st * q[1] * 2.6), 25, 5000); this.f = f;
    this.c = lerp(0.85, 0.12, q[8]); const lag = (1 - this.c) / this.c; this.dT = Math.max(6, fs / f - Math.min(lag, 0.3 * fs / f) - 1);
    this.g = Math.exp(-1 / (f * lerp(0.32, 0.02, q[8]))) ; this.slope = lerp(5.2, 1.6, q[3]);
    const s = Math.pow(2, this.st * 0.7); this.bod[0].set(xp(300, 900, q[0]) * s / fs, 3); this.bod[1].set(xp(1000, 2300, q[0]) * s / fs, 5); this.bod[2].set(3700 * s / fs, 3);
    this.bi = xp(38, 72, q[0]) * Math.sqrt(this.bend) * Math.pow(2, this.st * q[1] * 1.6) / fs; this.gf = Math.min(0.2, f * 3.1 / fs);
  }
  tick() {
    const r = this.r; this.d += (this.dT - this.d) * 0.02; const d1 = Math.max(2, this.d * 0.17), d2 = Math.max(3, this.d - d1);
    const br = cubic(this.a, 8191, this.w, d1), nk = cubic(this.b, 8191, this.w, d2);
    this.lp += (br - this.lp) * this.c; const rb = -this.lp * this.g, rn = -nk;
    let nv = 0;
    if (this.con > 0.001) { const dv = this.vb * (1 + 0.12 * r.b()) - (rb + rn); let t = Math.abs(dv * this.slope) + 0.75; t = t * t; t = Math.min(1, 1 / (t * t)); nv = dv * t * this.con; }
    this.pl *= this.pD; if (this.pl < 1e-7) this.pl = 0; this.plp += (r.b() - this.plp) * 0.4; const p = this.pl * (0.35 + 0.9 * this.plp) * 0.5;
    this.b[this.w] = rb + nv + p; this.a[this.w] = rn + nv - p * 0.6; this.w = (this.w + 1) & 8191;
    const x = br, y0 = x * 0.55 + this.bod[0].run(x) * 0.8 + this.bod[1].run(x) * 0.9 + this.bod[2].run(x) * 0.7;
    this.sn *= 0.9972; const sn = r.b() * this.sn * this.sn * 0.5;
    // bass follows the same tension, so the low end boings with the band
    this.bp += this.bi * (1 + 5 * this.bs); if (this.bp > 1) this.bp -= 1; this.bs *= 0.9985; this.be *= this.bD;
    const bs = Math.sin(TAU * this.bp + 0.5 * Math.sin(TAU * this.bp)) * this.be * this.q[7] * 0.78;
    this.gm += this.gf * this.ratio; if (this.gm > 1) this.gm -= 1; this.gp += this.gf; if (this.gp > 1) this.gp -= 1; this.ge *= this.gD; this.gI *= 0.9994;
    const mod = Math.sin(TAU * this.gm) * (0.4 + 3.2 * this.gI), gl = Math.sin(TAU * this.gp + mod) * this.ge * 0.36, gr = Math.sin(TAU * this.gp - mod) * this.ge * 0.36;
    const z = y0 + sn; this.dc = z - this.dcx + 0.996 * this.dc; this.dcx = z;
    this.L = (this.dc * 0.95 + bs + gl) * this.vel; this.R = (this.dc * 0.95 + bs + gr) * this.vel;
  }
}

/* ------------------------------------------------------------------ ALIEN
   Three oscillators in a loop, steered by a chaotic map, chopped by shrinking stutters. */
const VOW = [[730, 1090, 2440], [270, 2290, 3010], [300, 870, 2240], [530, 1840, 2480], [570, 840, 2410], [440, 1020, 2240]];
class Alien extends Engine {
  init() {
    this.pa = this.pb = this.pc = 0; this.oa = this.ob = this.oc = 0; this.env = 0; this.eT = 0; this.ch = 0.37; this.sT = 0; this.ra = 1; this.rb = 1.5; this.rc = 0.5; this.f = 0.004; this.jump = 1; this.amp = 1;
    this.rb2 = new Float32Array(16384); this.w = 0; this.sh = 0; this.shL = 1000; this.shP = 0; this.shS = 0; this.shK = 0.9; this.shA = 1; this.tube = new Float32Array(4096); this.tw = 0; this.tD = 300; this.tT = 300; this.tl = 0;
    this.V = [new Svf(), new Svf(), new Svf()]; this.vt = VOW[0]; this.vf = VOW[0].slice(); this.dc = [0, 0, 0, 0]; this.dec = 0.999; this.T = 0; this.B = 0; this.ta = 0; this.fT = 0.004; this.vm = 0; this.tone = 0; this.rm = 0; this.md = 0;
  }
  busy() { return this.held; }
  start() { this.eT = 1; this.sT = 0; this.sh = 0; this.first = true; this.w0 = this.w; this.ch = 0.05 + 0.9 * this.r.n(); this.pa = this.pb = this.pc = 0; }
  model() {
    const q = this.q, dt = this.dt, r = this.r, fs = this.fs; this.sT -= dt;
    if (this.sT <= 0) {
      this.sT = xp(0.4, 0.012, q[4]) * [0.5, 1, 1, 1.5, 2][(r.n() * 5) | 0]; this.ch = 3.93 * this.ch * (1 - this.ch); if (!(this.ch > 0.001 && this.ch < 0.999)) this.ch = 0.41;
      const c = this.ch, s = q[3], set = [0.5, 1, 1.5, 2, 3, 3.5, 5, 7, 9, 11.5];
      this.rb = lerp(set[(c * 10) | 0], c * 11, s * 0.7); this.rc = lerp(1, set[((c * 37) % 10) | 0] * 0.5, Math.min(1, s * 1.4));
      this.jump = Math.pow(2, (Math.floor(c * 5) - 2) * 0.5 * s * (c > 0.3 ? 1 : 2)); this.amp = c < 0.13 && q[4] > 0.25 && !this.first ? 0.05 : 0.6 + 0.4 * c; this.vt = VOW[(c * 97 % 6) | 0]; this.md = c; this.first = false;
      this.shL = this.sh > 0 ? this.shL : fs * xp(0.055, 0.006, r.n());
      if (this.sh <= 0 && this.w - this.w0 > this.shL * 1.1 && r.n() < q[5] * 0.75) { this.shS = this.w - (this.shL | 0); this.shP = 0; this.sh = fs * this.sT * lerp(0.6, 2, r.n()); this.shK = lerp(0.97, 0.72, r.n()); }
    }
    let pit = q[0], tg = q[1]; if (this.held && this.moved) { pit = this.x; tg = 1 - this.y; }
    this.fT = xp(32, 1300, pit) * this.bend * this.jump / fs; this.T = tg * tg * 7; this.B = q[2] * q[2] * 3.4;
    if (this.held) this.eT = Math.max(this.eT, 0.85); this.dec = Math.exp(-1 / (fs * xp(0.03, 2.2, q[8])));
    for (let i = 0; i < 3; i++) { this.vf[i] += (this.vt[i] - this.vf[i]) * 0.03; this.V[i].set(this.vf[i] * Math.sqrt(this.bend) / fs, 9); }
    this.tT = clamp(1 / (this.fT * lerp(1.5, 4.02, this.md)), 12, 4000); this.vm = Math.min(1, q[7] * 1.5); this.rm = Math.min(0.94, q[6] * 1.25);
  }
  tick() {
    this.f += (this.fT - this.f) * 0.01; const f = this.f, T = this.T; if (!this.held) this.eT *= this.dec; this.env += (this.eT * this.amp - this.env) * 0.02;
    this.pa += f; if (this.pa >= 1) this.pa -= 1; this.pb += Math.min(0.24, f * this.rb); if (this.pb >= 1) this.pb -= 1; this.pc += Math.min(0.24, f * this.rc); if (this.pc >= 1) this.pc -= 1;
    const e = 0.3 + 0.7 * this.env, a = Math.sin(TAU * this.pa + (T * this.oc + this.B * this.oa) * e), b = Math.sin(TAU * this.pb + T * 0.8 * a * e), c = Math.sin(TAU * this.pc + T * 0.6 * this.ob * e + this.B * 0.5 * this.oc);
    this.oa = 0.5 * (this.oa + a); this.ob = 0.5 * (this.ob + b); this.oc = 0.5 * (this.oc + c);
    let l = (a * 0.6 + b * 0.4) * this.env, r = (a * 0.6 + c * 0.4) * this.env; const m = (l + r) * 0.5;
    if (this.vm > 0) { const v = (this.V[0].run(m) * 1.5 + this.V[1].run(m) * 1.6 + this.V[2].run(m) * 1.2) * 1.4; l += (v - l) * this.vm * 0.85; r += (v - r) * this.vm * 0.85; }
    // tube
    this.tD += (this.tT - this.tD) * 0.003; const t = cubic(this.tube, 4095, this.tw, this.tD); this.tl += (t - this.tl) * 0.6; const inp = (l + r) * 0.5; this.tube[this.tw] = inp * 0.55 - Math.tanh(this.tl) * this.rm; this.tw = (this.tw + 1) & 4095;
    const rg = Math.min(1, this.rm * 1.4); l += (t * 1.1 - l * 0.3) * rg; r += (t * 1.1 - r * 0.3) * rg;
    // stutter
    const mm = (l + r) * 0.5; this.rb2[this.w & 16383] = mm; this.w++;
    const on = this.sh > 0 ? 1 : 0; this.shA += (on - this.shA) * 0.02;
    if (on) {
      this.sh--; const L = this.shL, ed = Math.min(1, this.shP / 24, (L - this.shP) / 24); const s = this.rb2[(this.shS + (this.shP | 0)) & 16383] * Math.max(0, ed) * 1.15;
      if (++this.shP >= L) { this.shP = 0; this.shL = Math.max(this.fs * 0.0016, L * this.shK); }
      l += (s - l) * this.shA; r += (s - r) * this.shA;
    } else if (this.shA > 0.001) { l *= 1 - this.shA; r *= 1 - this.shA; }
    const d = this.dc; d[0] = l - d[1] + 0.997 * d[0]; d[1] = l; d[2] = r - d[3] + 0.997 * d[2]; d[3] = r;
    this.L = d[0] * 0.85 * this.vel; this.R = d[2] * 0.85 * this.vel;
  }
}

/* ------------------------------------------------------------------ the box: engines, sequencer, limiter */
const KINDS = [Squish, Servo, Rubber, Alien];
const makeEngine = (i, fs, seed) => new KINDS[i](ENGINES[i], fs, seed);
class Box {
  constructor(fs) {
    this.fs = fs; this.e = ENGINES.map((d, i) => makeEngine(i, fs, 9173 * (i + 1) ^ (Math.random() * 1e9)));
    this.play = false; this.bpm = 172; this.swing = 0; this.r = new Rng(Math.random() * 1e9);
    this.tr = ENGINES.map(() => ({ len: 16, mute: false, steps: Array.from({ length: 16 }, () => ({ v: 0, roll: 1, curve: 0, bend: 0, ch: 1 })), i: -1, q: [] }));
    this.t = 0; this.next = 0; this.n = 0; this.dL = new Float32Array(128); this.dR = new Float32Array(128); this.di = 0; this.gn = 1; this.hold = 0; this.pk = 0;
  }
  start() { this.play = true; this.t = 0; this.next = 0; this.n = 0; for (const t of this.tr) { t.q.length = 0; t.i = -1; } }
  stop() { this.play = false; for (const t of this.tr) { t.q.length = 0; t.i = -1; } }
  stepLen() { return this.fs * 60 / this.bpm / 4; }
  seq() {
    if (this.t >= this.next) {
      const L = this.stepLen(), sw = (this.n & 1 ? 1 - this.swing : 1 + this.swing), dur = L * sw;
      for (const t of this.tr) {
        t.i = this.n % t.len; const s = t.steps[t.i]; if (!s.v || t.mute || this.r.n() > s.ch) continue;
        const N = s.roll, c = Math.pow(2, -s.curve * 1.3);
        for (let k = 0; k < N; k++) t.q.push({ t: this.next + dur * Math.pow(k / N, c), v: s.v * (N > 1 ? 0.8 + 0.2 * (k + 1) / N : 1), b: N > 1 ? s.bend * k / (N - 1) : s.bend });
      }
      this.next += dur; this.n++;
    }
    for (let j = 0; j < 4; j++) { const q = this.tr[j].q; while (q.length && q[0].t <= this.t) { const h = q.shift(); this.e[j].hit(h.v, h.b); } }
    this.t += CR;
  }
  process(l, r, n) {
    l.fill(0); r.fill(0);
    for (let o = 0; o < n; o += CR) { if (this.play) this.seq(); for (const e of this.e) e.process(l, r, o, CR); }
    // look-ahead peak limiter, 64 samples; only acts above -0.5 dBFS
    for (let i = 0; i < n; i++) {
      const a = Math.max(Math.abs(l[i]), Math.abs(r[i])), want = a > 0.94 ? 0.94 / a : 1;
      if (want < this.hold) { this.hold = want; this.hn = 96; } else if (this.hn > 0) this.hn--; else this.hold += (1 - this.hold) * 0.0006;
      this.gn += (this.hold - this.gn) * (this.hold < this.gn ? 0.07 : 0.02);
      const k = this.di, j = (k + 64) & 127; this.dL[j] = l[i]; this.dR[j] = r[i];
      l[i] = clamp(this.dL[k] * this.gn, -0.97, 0.97); r[i] = clamp(this.dR[k] * this.gn, -0.97, 0.97); this.di = (k + 1) & 127;
    }
  }
}
/* one hit on its own, for bouncing: trimmed, faded, normalised to -1 dBFS */
function renderHit(i, params, fs, seed, bend) {
  const e = makeEngine(i, fs, seed); e.p.set(params); e.s.set(params); e.lv = params[LEVEL] * params[LEVEL] * 1.6;
  const max = fs * 8, l = new Float32Array(max), r = new Float32Array(max); e.hit(1, bend || 0);
  let n = 0; while (n < max - 480 && e.quiet < fs * 0.06) { e.process(l, r, n, 480); n += 480; }
  let pk = 1e-6, end = 0; for (let k = 0; k < n; k++) { const a = Math.max(Math.abs(l[k]), Math.abs(r[k])); if (a > pk) pk = a; } for (let k = n - 1; k > 0; k--) if (Math.max(Math.abs(l[k]), Math.abs(r[k])) > pk * 0.0008) { end = k; break; }
  end = Math.min(n, end + 256); const g = 0.891 / pk; for (let k = 0; k < end; k++) { const f = Math.min(1, (end - k) / 256) * g; l[k] *= f; r[k] *= f; }
  return [l.slice(0, end), r.slice(0, end)];
}

/* message handling shared by the worklet and the fallback node */
class Host {
  constructor(fs, post) { this.fs = fs; this.post = post; this.box = new Box(fs); this.rec = false; this.c = 0; this.rl = null; this.rn = 0; }
  msg(m) {
    const b = this.box, e = b.e[m.e];
    switch (m.t) {
      case 'params': e.p.set(m.v); break;
      case 'p': e.p[m.i] = m.v; break;
      case 'down': e.down(m.x, m.y); break;
      case 'move': e.move(m.x, m.y); break;
      case 'up': e.up(); break;
      case 'play': m.v ? b.start() : b.stop(); break;
      case 'bpm': b.bpm = m.v; break;
      case 'swing': b.swing = m.v; break;
      case 'track': { const t = b.tr[m.e]; t.len = m.v.len; t.mute = m.v.mute; t.steps = m.v.steps; break; }
      case 'rec': if (this.rec && !m.v) { this.flush(); this.post({ t: 'recend' }); } this.rec = m.v; this.rl = null; break;
    }
  }
  flush() { if (this.rl && this.rn) { const l = this.rl.slice(0, this.rn), r = this.rr.slice(0, this.rn); this.post({ t: 'rec', l, r }, [l.buffer, r.buffer]); } this.rl = null; }
  process(l, r) {
    this.box.process(l, r, l.length);
    if (this.rec) {
      if (!this.rl) { this.rl = new Float32Array(8192); this.rr = new Float32Array(8192); this.rn = 0; }
      this.rl.set(l, this.rn); this.rr.set(r, this.rn); this.rn += l.length; if (this.rn >= 8192) this.flush();
    }
    this.c += l.length;
    if (this.c > this.fs / 45) {
      this.c = 0; const e = this.box.e;
      this.post({ t: 'vis', p: e.map(x => x.peak), s: [e[0].pr, e[0].u, e[0].click], v: [e[1].pos, e[1].v, e[1].prog], r: [e[2].st, e[2].con], a: [e[3].md, e[3].env], i: this.box.tr.map(t => t.i) });
      e[0].click = 0;
    }
  }
}

const API = { ENGINES, Box, Host, makeEngine, renderHit, NP, NS, VARY, DRIVE, LEVEL };
if (typeof module !== 'undefined' && module.exports) module.exports = API; else root.THORAX = API;

if (typeof AudioWorkletProcessor !== 'undefined') {
  registerProcessor('thorax', class extends AudioWorkletProcessor {
    constructor() { super(); this.h = new Host(sampleRate, (m, tr) => this.port.postMessage(m, tr || [])); this.port.onmessage = e => this.h.msg(e.data); this.z = null; }
    process(_, out) { const l = out[0][0]; this.h.process(l, out[0][1] || (this.z = this.z || new Float32Array(l.length))); return true; }
  });
}
})(typeof globalThis !== 'undefined' ? globalThis : this);
