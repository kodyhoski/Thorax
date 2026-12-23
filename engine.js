/* THORAX sound engine.
   Runs in three places from this one file: the AudioWorklet (live), the page (offline bounce) and Node (tests).
   Everything is synthesised. Controls update every 16 output samples; audio, events and sequencing are per sample.
   Engines may run oversampled: inside an engine `fs` is its internal rate, `dt` is one control period. */
(function (root) {
'use strict';
const TAU = Math.PI * 2, CR = 16;
const clamp = (x, a, b) => x < a ? a : x > b ? b : x;
const lerp = (a, b, t) => a + (b - a) * t;
const xp = (a, b, t) => a * Math.pow(b / a, t);

/* ------------------------------------------------------------------ parameters */
const C0 = 343, RHO0 = 1.204;   // air: speed of sound (m/s), density (kg/m3)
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
    ['Length', 0.4, 'Decay']], common: COMMON },
  { id: 'latex', name: 'Latex', params: [
    ['Size', 0.45, 'Fingertip to bedsheet'],
    ['Stretch', 0.5, 'How tight it is pulled'],
    ['Thick', 0.35, 'Balloon skin to wader boot'],
    ['Rub', 0.45, 'Finger dragging across it'],
    ['Grip', 0.5, 'Powdered to squeaky clean'],
    ['Snap', 0.6, 'How far it is pulled before release'],
    ['Smack', 0.4, 'Skin close behind the sheet'],
    ['Air', 0.3, 'Trapped air, like a balloon'],
    ['Pop', 0, 'It bursts']], common: COMMON },
  { id: 'spit', name: 'Spit', params: [
    ['Size', 0.4, 'Kid mouth to monster mouth'],
    ['Push', 0.55, 'How hard the tongue shoves'],
    ['Gaps', 0.45, 'Tight teeth to gappy teeth'],
    ['Wet', 0.75, 'Spit to seal the gaps again'],
    ['Thick', 0.35, 'Watery to stringy'],
    ['Froth', 0.55, 'Tiny bubbles'],
    ['Suck', 0.5, 'Pulling it back in'],
    ['Pumps', 0.4, 'Squishes per hit'],
    ['Lips', 0.45, 'Closed and dark to open and bright']], common: COMMON }
];
const NS = 9, VARY = 9, DRIVE = 10, LEVEL = 11, NP = 12;

/* ------------------------------------------------------------------ building blocks */
class Rng {
  constructor(s) { this.s = (s | 0) || 1; }
  n() { let x = this.s; x ^= x << 13; x ^= x >>> 17; x ^= x << 5; this.s = x; return (x >>> 0) / 4294967296; } // (0,1)
  b() { return this.n() * 2 - 1; }
  g() { return Math.sqrt(-2 * Math.log(this.n())) * Math.cos(TAU * this.n()); }
  e() { return -Math.log(this.n()); }
}
/* topology-preserving state variable filter; bp has unity gain at centre */
class Svf {
  constructor() { this.a = 0; this.c = 0; this.set(0.05, 1); }
  set(f, q) { // f = cycles per sample
    const g = Math.tan(Math.PI * clamp(f, 0.0001, 0.46));
    this.k = 1 / q; this.a1 = 1 / (1 + g * (g + this.k)); this.a2 = g * this.a1; this.a3 = g * this.a2;
  }
  run(x) {
    const v3 = x - this.c, v1 = this.a1 * this.a + this.a2 * v3, v2 = this.c + this.a2 * this.a + this.a3 * v3;
    this.a = 2 * v1 - this.a; this.c = 2 * v2 - this.c;
    return v1 * this.k;
  }
}
/* decaying sine resonator as a rotating vector. An impulse of 1 rings at amplitude 1, and
   retuning it while it rings keeps its energy (the direct-form version jumped) */
class Mode {
  constructor() { this.x = this.y = 0; this.c = this.s = 0; }
  set(f, decSamples) { f = clamp(f, 0.00002, 0.47); const w = TAU * f, r = Math.exp(-1 / Math.max(decSamples, 1e-3)); this.c = r * Math.cos(w); this.s = r * Math.sin(w); }
  run(u) { const x = this.x + u, y = this.y; this.x = this.c * x - this.s * y; this.y = this.s * x + this.c * y; return this.y; }
  clear() { this.x = this.y = 0; }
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
/* Friction. phi(w) = sqrt(2a) w exp(1/2 - a w^2): peak 1 at w = 1/sqrt(2a), falling after it, which is what
   makes things stick and slip. Solves w - q + K phi(w) = 0 by safeguarded Newton; the root nearest the last one
   is kept, which gives the stick/slip hysteresis. The root always lies between 0 and q. */
const friction = (q, K, a, w0) => {
  if (K < 1e-9) return q;
  const s = Math.sqrt(2 * a) * 1.6487212707001282; let lo = Math.min(0, q), hi = Math.max(0, q), w = clamp(w0, lo, hi);
  for (let i = 0; i < 40; i++) {
    const e = s * Math.exp(-a * w * w), f = w - q + K * w * e; if (f > 0) hi = w; else lo = w;
    const d = 1 + K * e * (1 - 2 * a * w * w); let n = d > 1e-6 ? w - f / d : 0.5 * (lo + hi);
    if (!(n > lo && n < hi)) n = 0.5 * (lo + hi);
    if (Math.abs(n - w) < 1e-9) return n; w = n;
  }
  return w;
};
/* Kaiser-windowed half-band decimator, stereo */
class Half {
  constructor(pairs, beta) {
    const I0 = x => { let s = 1, t = 1; for (let k = 1; k < 40; k++) { t *= (x / (2 * k)) ** 2; s += t; } return s; }, M = 2 * pairs;
    this.h = new Float64Array(pairs); let sum = 0;
    for (let i = 0; i < pairs; i++) { const n = 2 * i + 1; this.h[i] = Math.sin(Math.PI * n / 2) / (Math.PI * n) * I0(beta * Math.sqrt(1 - (n / M) ** 2)) / I0(beta); sum += this.h[i]; }
    for (let i = 0; i < pairs; i++) this.h[i] *= 0.25 / sum; // exact unity at DC
    this.M = M; this.l = new Float64Array(128); this.r = new Float64Array(128); this.w = 0; this.L = this.R = 0;
  }
  push(a, b) { this.l[this.w] = a; this.r[this.w] = b; this.w = (this.w + 1) & 127; }
  read() {
    const c = this.w - this.M, h = this.h, l = this.l, r = this.r; let a = 0.5 * l[c & 127], b = 0.5 * r[c & 127];
    for (let i = 0, n = 1; i < h.length; i++, n += 2) { const p = (c + n) & 127, m = (c - n) & 127; a += h[i] * (l[p] + l[m]); b += h[i] * (r[p] + r[m]); }
    this.L = a; this.R = b;
  }
}
/* Rubber elasticity (Gent): stress multiplier once chains near full extension */
const gent = (I, J) => 1 / (1 - Math.min(0.93, I / J));

class Engine {
  constructor(def, fs, seed, os) {
    this.def = def; this.out = fs; this.os = os || 1; this.fs = fs * this.os; this.dt = CR / fs; this.r = new Rng(seed);
    this.h2 = this.os > 1 ? new Half(14, 7.5) : null; this.h4 = this.os > 2 ? new Half(4, 6.5) : null;
    this.all = def.params.concat(def.common);
    this.p = Float64Array.from(this.all, a => a[1]);   // targets
    this.s = Float64Array.from(this.p);                // smoothed
    this.o = new Float64Array(NP);                     // per-hit offsets
    this.q = Float64Array.from(this.p);                // what the model reads
    this.bend = 1; this.vel = 1; this.held = false; this.x = this.y = 0.5; this.agit = 0; this.cc = 0;
    this.quiet = 1e9; this.sat = [new Sat(), new Sat()]; this.L = this.R = 0; this.lv = 0; this.lt = 0; this.peak = 0; this.first1 = true;
    this.ks = this.kc(0.008); this.kl = 1 - Math.exp(-1 / (fs * 0.01)); this.hp = Math.exp(-TAU * 18 / this.fs);
    this.init();
  }
  k(t) { return 1 - Math.exp(-1 / (this.fs * t)); }     // one-pole coefficient per internal sample, t seconds
  kc(t) { return 1 - Math.exp(-this.dt / t); }           // same, per control period
  snapKnobs() { for (let i = 0; i < NP; i++) this.s[i] = this.p[i]; this.lv = this.lt = this.p[LEVEL] * this.p[LEVEL] * 1.6; }
  control() {
    const v = this.s;
    for (let i = 0; i < NP; i++) { v[i] += (this.p[i] - v[i]) * this.ks; this.q[i] = i < NS ? clamp(v[i] + this.o[i], 0, 1) : v[i]; }
    this.agit *= Math.exp(-this.dt / 0.07);
    this.lt = v[LEVEL] * v[LEVEL] * 1.6;
    const d = v[DRIVE]; this.dg = 1 + d * d * 28; this.dm = Math.pow(this.dg, -0.62); this.dw = Math.min(1, d * 12);
    this.model();
  }
  hit(vel, bend) {
    if (this.quiet > this.out * 0.25) this.snapKnobs();
    const a = this.p[VARY] * 0.4;
    for (let i = 0; i < NS; i++) this.o[i] = this.r.b() * a * (i === 0 ? 0.5 : Math.min(1, this.p[i] * 8)); // a slider at zero stays off
    this.vel = vel; this.bend = Math.pow(2, bend || 0); this.quiet = 0; this.cc = 0;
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
  sub() { // one internal sample including drive
    this.tick();
    if (this.dw > 0) { const g = this.dg, m = this.dm, w = this.dw; this.L += (this.sat[0].run(this.L * g) * m - this.L) * w; this.R += (this.sat[1].run(this.R * g) * m - this.R) * w; }
  }
  /* adds n output samples to l and r from off; any n */
  process(l, r, off, n) {
    if (this.quiet > this.out * 0.25 && !this.held) return;
    let pk = 0;
    for (let i = off, z = off + n; i < z; i++) {
      if (this.cc <= 0) { this.control(); this.cc = CR; } this.cc--;
      let a, b;
      if (this.os === 1) { this.sub(); a = this.L; b = this.R; }
      else {
        for (let k = 0; k < 2; k++) {
          if (this.h4) { this.sub(); this.h4.push(this.L, this.R); this.sub(); this.h4.push(this.L, this.R); this.h4.read(); this.h2.push(this.h4.L, this.h4.R); }
          else { this.sub(); this.h2.push(this.L, this.R); }
        }
        this.h2.read(); a = this.h2.L; b = this.h2.R;
      }
      this.lv += (this.lt - this.lv) * this.kl; a *= this.lv; b *= this.lv;
      const m = Math.abs(a) + Math.abs(b);
      if (!(m < 1e4)) { // a blown-up filter resets itself instead of killing the output
        this.init(); this.sat = [new Sat(), new Sat()]; if (this.h2) this.h2 = new Half(14, 7.5); if (this.h4) this.h4 = new Half(4, 6.5); this.lv = 0; this.resets = (this.resets | 0) + 1; continue;
      }
      if (m > pk) pk = m; l[i] += a; r[i] += b;
    }
    this.peak = Math.max(this.peak * Math.pow(0.97, n / CR), pk);
    this.quiet = pk > 2e-4 || this.busy() ? 0 : this.quiet + n;
  }
  busy() { return false; }
}

/* ------------------------------------------------------------------ SQUISH
   A shell around a chamber of goo. Pressing raises pressure; the shell cracks in avalanches,
   goo is forced through a gap (squelch, bubbles, film), and letting go sucks it back in. */
const AMIN = 0.05, AMEAN = Math.log(1 / AMIN) / (1 / AMIN - 1);
class Squish extends Engine {
  init() {
    const N = 32;
    this.pr = 0; this.lpT = 0; this.phase = 0; this.tm = 0; this.P = 0; this.u = 0; this.e1 = this.e2 = 0; this.ooze = 0; this.hold = 0;
    this.chips = Array.from({ length: N }, () => ({ on: 0, m: [new Mode(), new Mode(), new Mode()], i: 0, gl: 0, gr: 0 }));
    this.bub = Array.from({ length: N }, () => ({ on: 0, ph: 0, inc: 0, up: 0, env: 0, dec: 0, gl: 0, gr: 0, k: 0 }));
    this.ci = this.bi = 0; this.hC = this.hB = this.hF = 0; this.xC = this.r.e(); this.xB = this.r.e(); this.xF = this.r.e(); this.lamC = this.lamB = this.lamF = 0;
    this.F = [new Svf(), new Svf(), new Svf()]; this.film = [new Svf(), new Svf()]; this.jet = new Svf(); this.th = new Mode(); this.th.set(0.002, 100); this.thI = 0;
    this.fm = [900 / this.fs, 2300 / this.fs, 4600 / this.fs]; this.pk = 0; this.yd = 1; this.sp = 0; this.ar = 0; this.qf = 0; this.inflow = 0; this.kOpen = this.k(0.0002); this.kd = 0;
    this.stick = 0; this.stT = 0; this.stl = 0; this.gate = 0; this.gT = 0; this.wob = 0; this.wobT = 0; this.click = 0; this.gu = 0; this.jA = this.fA = this.gA = 0;
    this.kst = this.k(0.0017); this.a = 0.017; this.mu = 0.05; this.dcL = this.dcR = this.xl = this.xr = 0;
  }
  geo() { this.a = xp(0.004, 0.045, this.q[0]) / this.bend; this.mu = xp(0.001, 3, this.q[4]); } // body radius (m), goo viscosity (Pa s)
  start() {
    this.geo(); this.phase = 1; this.tm = 0;
    if (this.pr > 0.35) this.pr *= 0.35;            // rolls: back off, then press again
    this.lpT = this.pr;
    this.th.set(1.75 / this.a / this.fs, this.fs * lerp(0.018, 0.05, this.q[0]));
    this.thI = 0.22 * this.vel * (0.3 + 0.7 * this.q[1]);
    this.crack(0.45);
  }
  busy() { return this.phase > 0 || this.ooze > 0.02; }
  /* fragments: free-plate modes 1 : 1.68 : 2.32, pitch set by fragment size, structural loss factor 0.06 */
  crack(A) {
    const r = this.r, fs = this.fs, c = this.chips[this.ci = (this.ci + 1) % this.chips.length], f = 15.5 / this.a * Math.pow(A, -0.5) * Math.exp(0.22 * r.g());
    const w = this.q[2] * 0.85 * A * this.vel, eta = 0.06, R = [1, 1.68, 2.32];
    for (let i = 0; i < 3; i++) { const fi = Math.min(f * R[i], this.out * 0.46); c.m[i].clear(); c.m[i].set(fi / fs, fs / (Math.PI * eta * fi)); c['g' + i] = (i ? 0.75 : 1) * r.b() * 0.6 + 0.4; }
    c.i = w * (r.n() < 0.5 ? -1 : 1); c.on = (fs * 7 / (Math.PI * eta * Math.min(f, 18000))) | 0;
    const p = r.b() * 0.7; c.gl = Math.sqrt(0.5 - p / 2); c.gr = Math.sqrt(0.5 + p / 2);
    // aftershocks: each crack has a mean number of offspring below 1, so avalanches always die out
    const n = (0.3 + 0.55 * this.q[2]) * (0.35 + 0.65 * Math.min(1, this.pr)) * A / AMEAN; this.e1 += 0.6 * n; this.e2 += 0.4 * n; this.click = Math.max(this.click, A);
  }
  /* a gas bubble: Minnaert pitch 3.26/r, damped by radiation, heat and the goo's viscosity */
  bubble(w) {
    const r = this.r, fs = this.fs, lo = Math.pow(0.05 * this.a, -0.5), hi = Math.pow(0.45 * this.a, -0.5), rad = Math.pow(lo + (hi - lo) * r.n(), -2);
    const f0 = 3.26 / rad, d = 0.13 / rad + 0.0072 * Math.pow(rad, -1.5) + 2 * this.mu / (1040 * rad * rad), w0 = TAU * f0;
    if (d > 0.85 * w0 || f0 > this.out * 0.45) return; // too thick to ring
    const b = this.bub[this.bi = (this.bi + 1) % this.bub.length], f = Math.sqrt(w0 * w0 - d * d) / TAU;
    b.ph = 0; b.inc = f / fs; b.up = b.inc * r.n() * 0.12 * d / fs; b.dec = Math.exp(-d / fs);
    b.env = (0.13 + 0.42 * this.q[3]) * (0.35 + 0.65 * w) * Math.pow(rad / (0.45 * this.a), 0.8) * lerp(0.4, 1, r.n()); b.k = 0.5 * r.n(); b.on = 1;
    const p = r.b() * 0.8; b.gl = Math.sqrt(0.5 - p / 2); b.gr = Math.sqrt(0.5 + p / 2);
  }
  model() {
    const q = this.q, dt = this.dt, r = this.r, fs = this.fs, force = q[1], guts = q[8], thick = q[4]; this.geo(); const a = this.a, sc = 0.017 / a;
    let tgt = 0, tau = 0.03; this.tm += dt;
    if (this.phase === 1) {
      const ta = xp(0.32, 0.012, force) * (0.6 + 0.4 * this.vel); tgt = 1.15; tau = ta;
      if (this.pr > 0.86 || this.tm > ta * 4) { this.phase = 2; this.tm = 0; this.hold = lerp(0.015, 0.05, r.n()) + guts * guts * 0.42; }
    }
    if (this.phase === 2) {
      this.wobT -= dt; if (this.wobT <= 0) { this.wobT = lerp(0.03, 0.14, r.n()); this.wob = r.b(); }
      tgt = this.held ? lerp(1, 0.35, this.y) + 0.18 * (this.x - 0.5) : 0.8;
      tgt += this.wob * (this.held ? 0.08 + Math.min(0.5, this.agit * 0.5) : 0.32 * guts); tau = 0.029;
      if (!this.held && this.tm > this.hold) { this.phase = 3; this.tm = 0; }
    }
    if (this.phase === 3) { tgt = 0; tau = xp(0.11, 0.022, q[6]); if (this.pr < 0.02) this.phase = 0; }
    const k = 1 - Math.exp(-2.2 * dt / tau); this.lpT += (tgt - this.lpT) * k; const dp = (this.lpT - this.pr) * k; this.pr += dp; const rate = dp / dt;

    // shell: cracks answer to rising pressure; aftershocks decay on two time scales (Omori-like)
    const up = Math.min(30, Math.max(0, rate) + this.agit * 5);
    this.e1 *= Math.exp(-dt / 0.004); this.e2 *= Math.exp(-dt / 0.04);
    this.lamC = Math.min(4000, q[2] * q[2] * up * 14 * (0.15 + this.pr) + (q[2] > 0.01 ? this.e1 / 0.004 + this.e2 / 0.04 : 0));

    // chamber: volume change makes pressure; flow through the gap obeys P = Rv Q + Q|Q| (viscous plus Bernoulli)
    this.P += dp * (dp > 0 ? 2.2 : 2.6 * q[6] + 0.25); if (this.held) this.P += this.agit * dt * 9 * (this.wob > 0 ? 1 : -0.6);
    const Rv = 0.12 + this.mu, aP = Math.abs(this.P), Q = 2 * this.P / (Rv + Math.sqrt(Rv * Rv + 4 * aP));
    this.P -= Math.sign(this.P) * Math.min(aP, 15 * Math.abs(Q) * dt); this.u = clamp(Q * (1 + 0.9 * thick), -1, 1); const u = Math.abs(this.u);
    this.ooze = Math.min(1.2, (this.ooze + u * guts * dt * 7) * Math.exp(-dt / lerp(0.06, 0.75, guts)));
    this.gT -= dt; if (this.gT <= 0) { this.gT = xp(0.012, 0.13, r.n()); this.gate = r.n() < 0.5 ? r.n() : 0; }
    const oz = this.ooze * this.gate * 0.55, w = Math.min(1, u + oz); this.gu += (w - this.gu) * this.kc(0.001); this.w = w;
    this.lamB = q[3] * (u * 330 + oz * 200);

    // squelch: goo fills a pocket behind a sticky gap until it bursts open (see tick)
    this.inflow = (xp(16, 9, thick) + 150 * Math.pow(w, 1.4) * lerp(1.3, 0.55, thick)) * Math.pow(sc, 0.45) / fs;
    this.kd = 1 / (fs * lerp(0.0014, 0.0075, thick) * Math.pow(1 / sc, 0.4));
    // the mouth it bursts through: Helmholtz cavity that shrinks as it is crushed, plus two pipe modes
    const open = clamp(this.u > 0 ? this.pr : 0.55 - 0.45 * this.pr, 0, 1), V = 2.09 * a * a * a * (1 - 0.72 * clamp(this.pr, 0, 1)), A = Math.PI * 0.0625 * a * a * (0.1 + 0.9 * open), Le = 0.35 * a + 1.7 * Math.sqrt(A / Math.PI) * 0.6;
    const f1 = C0 / TAU * Math.sqrt(A / (V * Le)), pl = 2.6 * a * (1 - 0.45 * open * (0.6 + 0.4 * this.gate)), kf = this.kc(0.0026);
    const T = [f1, C0 / (4 * pl), C0 / (2 * pl)]; for (let i = 0; i < 3; i++) { this.fm[i] += (T[i] / fs - this.fm[i]) * kf; this.F[i].set(this.fm[i], i === 1 ? 7 : 5.5); }
    // film: strands of goo pinching off one by one
    this.stT -= dt; if (this.stT <= 0) { this.stT = xp(0.0015, 0.018, r.n()) * lerp(0.7, 1.7, thick); this.stick = Math.pow(r.n(), 3); }
    this.lamF = q[3] * w * 5200 * (0.06 + this.stick) * lerp(1.3, 0.6, thick);
    this.film[0].set(xp(900, 3000, 0.5 * open + 0.5 * this.stick) * Math.sqrt(sc) / fs, 3.2); this.film[1].set(xp(2200, 5600, this.stick) * Math.pow(sc, 0.3) / fs, 2.6);
    this.gA = q[5] * Math.pow(this.gu, 0.7);
    // jet: turbulence peaks at St U / D, and U goes as the square root of pressure
    const jp = Math.max(0, this.P - 0.25); this.jA += (q[7] * Math.min(1, jp) * 0.55 - this.jA) * this.kc(0.0015); this.jet.set(5600 * Math.sqrt(clamp(this.P, 0.04, 1.6)) * Math.pow(sc, 0.4) / fs, 2.2);
  }
  tick() {
    const r = this.r, fs = this.fs; let l = 0, rr = 0;
    // sample-accurate random events: an inhomogeneous Poisson process by integrating its rate
    this.hC += this.lamC / fs; if (this.hC >= this.xC) { this.hC = 0; this.xC = r.e(); this.crack(1 / (1 / AMIN - r.n() * (1 / AMIN - 1))); } // sizes follow P(A) ~ A^-2, as crackling noise does
    this.hB += this.lamB / fs; if (this.hB >= this.xB) { this.hB = 0; this.xB = r.e(); this.bubble(this.w); }
    let fi = 0; this.hF += this.lamF / fs; if (this.hF >= this.xF) { this.hF = 0; this.xF = r.e(); fi = r.b() * Math.exp(0.7 * r.g() - 0.5); }
    for (const c of this.chips) if (c.on > 0) { c.on--; const x = c.i; c.i = 0; const y = c.g0 * c.m[0].run(x) + c.g1 * c.m[1].run(x) + c.g2 * c.m[2].run(x) + x * 0.4; l += y * c.gl; rr += y * c.gr; }
    for (const b of this.bub) if (b.on) {
      b.ph += b.inc; if (b.ph > 1) b.ph -= 1; b.inc += b.up; b.env *= b.dec; const s = Math.sin(TAU * b.ph), y = b.env * (s + b.k * b.env * (s * s - 0.5)); // second harmonic from the bubble's own asymmetry
      l += y * b.gl; rr += y * b.gr; if (b.env < 1e-5) b.on = 0;
    }
    // pocket: fills, yields, then empties through an orifice. sqrt(p) falls linearly, so it shuts in finite time
    if (this.sp <= 0) { this.pk += this.inflow; if (this.pk >= this.yd) { this.sp = Math.sqrt(this.pk); this.pk = 0; this.yd = r.n() < 0.12 ? 0.12 : Math.exp(0.5 * r.g() - 0.125); } }
    else { this.pk += this.inflow * 0.5; this.sp -= this.kd; if (this.sp < 0) this.sp = 0; }
    this.ar += ((this.sp > 0 ? 1 : 0) - this.ar) * this.kOpen; const q = this.ar * this.sp, dq = q - this.qf; this.qf = q; const nz = r.b();
    const ex = (dq * 4.5 + nz * q * q * 0.5 * Math.min(1, this.kd * 400)) * this.gA;
    const m = 2.4 * this.F[0].run(ex) + 2.6 * this.F[1].run(ex) + 1.4 * this.F[2].run(ex);
    this.stl += (this.stick - this.stl) * this.kst; fi *= 2.6;
    const a = this.film[0].run(fi), b = this.film[1].run(fi), j = this.jet.run(nz) * this.jA * 1.6, t = this.th.run(this.thI); this.thI = 0;
    const c = m * GSQ + t * 0.9 + j; l = (c + a + b * 0.4 + l * GCH) * this.vel; rr = (c + a * 0.5 + b + rr * GCH) * this.vel;
    this.dcL = l - this.xl + this.hp * this.dcL; this.xl = l; this.dcR = rr - this.xr + this.hp * this.dcR; this.xr = rr; this.L = this.dcL; this.R = this.dcR;
  }
}
const GSQ = 1.9, GCH = 1;

/* ------------------------------------------------------------------ SERVO
   A joint with position and velocity. Motor, gear teeth, hydraulics and latches all read the same motion. */
const PLATE = [[1, 1], [2, 1], [1, 2], [3, 1], [2, 2], [3, 2], [1, 3], [4, 1], [2, 3], [4, 2], [3, 3], [5, 1]];
class Servo extends Engine {
  init() {
    this.pos = 0; this.v = 0; this.left = 0; this.seg = null; this.gap = 0; this.dir = 1; this.prog = 0; this.acc = 1; this.sf = 1;
    this.ph = this.ph2 = 0; this.inc = 0; this.modes = PLATE.map(() => new Mode()); this.mg = PLATE.map(() => 0); this.cp = 1; this.cT = 0; this.cA = 0; this.nx = 0; this.nD = 0.99;
    this.tk = [new Mode(), new Mode()]; this.tkF = 1500; this.tN = 4; this.tc = 0; this.body = [new Svf(), new Svf(), new Svf()];
    this.air = new Svf(); this.airA = 0; this.puff = 0; this.mA = 0; this.buf = new Float32Array(8192); this.w = 0; this.dl = this.dT = 400; this.fbL = 0; this.ts = new Sat();
    this.f0 = 1; this.bT = 0; this.bA = 0; this.bI = 0; this.man = false; this.base = 1; this.steps = 6; this.gr = 7.1; this.dc = this.dcx = 0; this.kick = new Mode(); this.kick.set(0.0015, 900); this.kI = 0;
    this.kdl = this.k(0.0052); this.pl = this.prr = 0.7071; this.jit = 0; this.kj = this.k(0.0004);
  }
  scale() { return Math.pow(2, (0.5 - this.q[0]) * 3) * this.bend; }
  busy() { return this.left > 0 || !!this.seg || this.held || this.bT > 0; }
  start() { this.left = 1 + Math.round(this.q[2] * this.q[2] * 13); this.seg = null; this.gap = 0; this.man = false; this.acc = lerp(0.8, 1.12, this.r.n()); this.sf = 1; this.dir = this.r.n() < 0.65 ? 1 : -1; this.latch(0.45, false); this.puff = 1; }
  let() { if (this.man) { this.latch(1, true); this.left = 0; this.seg = null; this.man = false; } }
  /* a bolted steel plate struck off-centre: modes at m^2 + (n r)^2, each weighted by where it was struck, loss rising with frequency */
  latch(a, bounce, same) {
    const r = this.r, q = this.q, sz = this.scale(), fs = this.fs;
    if (!same) {
      const asp = lerp(1.15, 1.9, r.n()), f1 = xp(230, 520, r.n()) * sz, x = lerp(0.12, 0.45, r.n()), y = lerp(0.12, 0.45, r.n()), eta = xp(0.075, 0.007, q[6]), d0 = 1 + asp * asp;
      PLATE.forEach(([m, n], i) => { const f = f1 * (m * m + n * n * asp * asp) / d0; this.modes[i].set(Math.min(f, this.out * 0.46) / fs, fs / (Math.PI * eta * f)); this.mg[i] = f > this.out * 0.45 ? 0 : Math.sin(m * Math.PI * x) * Math.sin(n * Math.PI * y); });
      this.kick.set(xp(52, 95, r.n()) * Math.sqrt(sz) / fs, fs * 0.028); this.cW = xp(0.00018, 0.0008, r.n());
    }
    const T = this.cW * Math.pow(Math.max(a, 0.05), -0.2); // Hertz contact: softer hits stay in contact longer
    this.cp = 0; this.cT = 1 / (fs * T); this.cA = a * 0.62 / Math.sqrt(T * 48000); this.nx = a * 0.6; this.nD = Math.exp(-1 / (fs * lerp(0.002, 0.009, r.n()))); this.kI = a * 0.3;
    if (bounce) { this.bI = lerp(0.025, 0.075, r.n()); this.bA = a; this.bE = lerp(0.3, 0.6, r.n()); this.bT = this.bI; }
  }
  model() {
    const q = this.q, dt = this.dt, r = this.r, fs = this.fs, sz = this.scale(); let vt = 0;
    // a latch rebounds: flight time and impact speed both shrink by the same restitution factor
    if (this.bT > 0) { this.bT -= dt; if (this.bT <= 0) { this.bA *= this.bE; this.bI *= this.bE; if (this.bA > 0.04) { this.latch(this.bA, false, true); this.bT = this.bI; } else this.bT = 0; } }
    if (this.held && this.moved && !this.man) { this.man = true; this.seg = null; this.left = 0; this.pos = this.x; this.steps = 3 + Math.round(q[7] * 11); }
    if (this.man) { vt = clamp((this.x - this.pos) * 9, -1.4, 1.4); this.prog = this.x; this.dir = 1; }
    else if (this.seg) {
      const g = this.seg; g.t += dt / g.d; const e = clamp(Math.min(g.t / 0.16, (1 - g.t) / 0.12), 0, 1); vt = this.dir * g.s * e * e * (3 - 2 * e); this.prog = this.dir > 0 ? g.t : 1 - g.t; // S-curve ramps
      if (g.t >= 1) { this.seg = null; this.gap = lerp(0.004, 0.05, r.n()) * xp(1.6, 0.4, q[1]); this.latch(this.left ? 0.35 + 0.4 * r.n() : 1, !this.left || r.n() < 0.3); if (r.n() < 0.4) this.puff = 1; }
    } else if (this.left > 0) {
      this.gap -= dt;
      if (this.gap <= 0) {
        this.left--; this.sf *= this.acc; this.seg = { t: 0, d: xp(0.75, 0.045, q[1]) * lerp(0.45, 1.5, r.n()) * this.sf, s: lerp(0.4, 1.1, r.n()) }; if (r.n() < 0.7) this.dir = -this.dir;
        this.base = Math.pow(2, Math.round(r.b() * 7) / 12 * (0.3 + this.s[VARY])); this.steps = 3 + Math.floor(r.n() * (3 + q[7] * 9)); this.gr = [61 / 12, 71 / 10, 82 / 9, 89 / 8][(r.n() * 4) | 0]; // hunting-tooth gear pairs
      }
    }
    this.v += (vt - this.v) * this.kc(lerp(0.006, 0.024, q[0])); const av = Math.abs(this.v); this.pos += this.v * dt * (this.man ? 1 : 1.6); // motor inertia grows with size
    const st = q[7], pg = clamp(this.prog, 0, 1), stair = Math.floor(pg * this.steps + 1e-4) / this.steps, glide = lerp(pg, stair, Math.min(1, st * 2.2));
    // pitch is shaft speed times the gear in use, so it winds up from nothing and winds back down
    const f = 165 * sz * this.base * Math.pow(2, glide * lerp(0.9, 2.3, st)) * Math.pow(Math.min(1.3, av), 0.75); this.f0 += (f - this.f0) * this.kc(st > 0.3 ? 0.0006 : 0.002); this.inc = this.f0 / fs;
    this.mA += (q[3] * Math.min(1, av * 1.8) * 1.05 - this.mA) * this.kc(0.0026);
    this.body[0].set(620 * sz / fs, 2.5); this.body[1].set(xp(900, 3400, glide) * Math.sqrt(sz) / fs, 4); this.body[2].set(5200 / fs, 1.5);
    this.tN = Math.max(1, Math.round(165 * sz / xp(16, 200, q[5]))); this.tkA = Math.min(1, q[5] * 2.4) * 0.5; this.tkF = xp(1300, 2300, glide) * Math.sqrt(sz);
    this.puff *= Math.exp(-dt / lerp(0.03, 0.14, q[4])); this.airA += (q[4] * (av * 0.55 + this.puff) - this.airA) * this.kc(0.002); this.air.set(xp(1100, 6000, clamp(av * 0.5 + this.puff * 0.5, 0, 1)) * Math.pow(sz, 0.4) / fs, 1.3);
    this.dT = clamp(fs * xp(0.0052, 0.00045, clamp(glide * 0.7 + av * 0.25, 0, 1)) / Math.sqrt(sz), 8, 8000); this.fbL = 0.86 * Math.min(1, q[8] * 1.5);
    const pan = clamp((this.man ? this.x : pg) - 0.5, -0.5, 0.5) * 0.7; this.pl = Math.cos((pan + 1) * Math.PI / 4); this.prr = Math.sin((pan + 1) * Math.PI / 4);
  }
  blep(t, d) { if (t < d) { t /= d; return t + t - t * t - 1; } if (t > 1 - d) { t = (t - 1) / d; return t * t + t + t + 1; } return 0; }
  tick() {
    const r = this.r, fs = this.fs; this.jit += (r.b() - this.jit) * this.kj; const i = Math.min(0.4, this.inc * (1 + this.jit * 0.05)), i2 = Math.min(0.2, i * this.gr);
    this.ph += i; let tk = 0;
    if (this.ph >= 1) { this.ph -= 1; if (++this.tc >= this.tN) { this.tc = 0; tk = (0.5 + 0.5 * r.n()) * this.tkA; const f = this.tkF * (1 + r.b() * 0.03); this.tk[0].set(f / fs, fs * 0.0035); this.tk[1].set(f * 2.37 / fs, fs * 0.002); } } // the ratchet is geared to the motor: one click per tN turns
    this.ph2 += i2; if (this.ph2 >= 1) this.ph2 -= 1;
    let mx = 0; if (i > 1e-7) { const saw = 2 * this.ph - 1 - this.blep(this.ph, i), saw2 = 2 * this.ph2 - 1 - this.blep(this.ph2, i2); mx = (saw * 0.7 + saw2 * 0.38 * (0.6 + 0.4 * Math.sin(TAU * this.ph))) * this.mA; } // gear whine, amplitude-modulated once per turn by an off-centre shaft
    let y = mx * 0.4 + 0.75 * this.body[0].run(mx) + this.body[1].run(mx) + 0.35 * this.body[2].run(mx);
    y += this.tk[0].run(tk) + 0.6 * this.tk[1].run(tk) + this.air.run(r.b()) * this.airA * 1.5;
    let e = 0; if (this.cp < 1) { const s = Math.sin(Math.PI * this.cp); e = this.cA * s * Math.sqrt(s) * 48000 / fs; this.cp += this.cT; } // Hertz force pulse, sin^1.5
    let c = 0; for (let k = 0; k < 12; k++) c += this.modes[k].run(e * this.mg[k]);
    const n = r.b() * this.nx; this.nx *= this.nD; c = (c * GPL + n * 0.55 + this.kick.run(this.kI) * 0.9) * this.q[6] * 1.5; this.kI = 0; y += c * 0.55;
    this.dl += (this.dT - this.dl) * this.kdl; const d = cubic(this.buf, 8191, this.w, this.dl); this.buf[this.w] = y + this.ts.run(d * 1.2) * this.fbL / 1.2; this.w = (this.w + 1) & 8191;
    const m = Math.min(1, this.q[8] * 1.6), z = y * (1 - 0.45 * m) + d * m * 0.7 + c * 0.45; this.dc = z - this.dcx + this.hp * this.dc; this.dcx = z;
    const o = this.dc * this.vel * 1.2; this.L = o * this.pl; this.R = o * this.prr;
  }
}
const GPL = 0.42;

/* ------------------------------------------------------------------ RUBBER
   A band whose stretch sets its pitch. For real rubber f ~ sqrt((1 - L^-3) / (1 - J)): it climbs fast from slack,
   barely moves in the middle, then shoots up as the chains run out. Rubbing is a friction loop on a waveguide. */
const RJ = 32, LAM0 = 1.06, bandF = L => Math.sqrt((1 - 1 / (L * L * L)) * gent(L * L + 2 / L - 3, RJ)), BF0 = bandF(LAM0);
class Rubber extends Engine {
  init() {
    this.a = new Float64Array(16384); this.b = new Float64Array(16384); this.w = 0; this.lp = 0; this.st = 0; this.sv = 0; this.phase = 0; this.tm = 0; this.ts = 0.05; this.rubW = 0;
    this.d = this.dT = 200; this.vb = 0; this.vbT = 0; this.con = 0; this.conT = 0; this.pl = 0; this.pD = 0.9; this.plp = 0; this.left = 0; this.nxt = 0; this.iv = 0.2; this.ba = 1;
    this.bp = 0; this.be = 0; this.bs = 0; this.bi = 0; this.gp = this.gm = 0; this.ge = 0; this.gf = 0; this.gI = 0; this.bod = [new Svf(), new Svf(), new Svf()];
    this.chT = 0; this.ch = 1; this.sn = 0; this.dc = this.dcx = 0; this.g = 0.99; this.c = 0.5; this.bD = 0.999; this.gD = 0.999; this.ratio = 1.41; this.e = 0.8; this.f = 200;
    this.kd = this.k(0.001); this.snD = Math.exp(-1 / (this.fs * 0.0074)); this.bsD = Math.exp(-1 / (this.fs * 0.0139)); this.gID = Math.exp(-1 / (this.fs * 0.035)); this.kpl = this.k(0.00004);
  }
  busy() { return this.phase > 0 || this.left > 0; }
  start() {
    const r = this.r; this.phase = 1; this.tm = 0; this.ba = 1; this.left = Math.round(this.q[5] * this.q[5] * 18); this.iv = lerp(0.14, 0.36, r.n()); this.e = lerp(0.74, 0.88, r.n()); this.ts = lerp(0.012, 0.17, this.q[2]) * lerp(0.6, 1.4, r.n());
    this.ratio = [1.41, 2.76, 3.53, 1.87, 5.19][(r.n() * 5) | 0];
  }
  snap(a) {
    const q = this.q, fs = this.fs, r = this.r; this.pl = a * q[4] * 5; this.pD = Math.exp(-1 / (fs * lerp(0.0025, 0.0005, q[4]) * Math.pow(a, -0.2))); this.sv = -a * 9 * this.st; this.sn = a * q[4];
    this.be = a; this.bs = 1; this.bp = 0; this.bD = Math.exp(-1 / (fs * lerp(0.07, 0.24, q[7]))); this.ge = a * q[6]; this.gI = 1; this.gD = Math.exp(-1 / (fs * xp(0.03, 0.2, r.n()))); this.gp = this.gm = 0;
  }
  model() {
    const q = this.q, dt = this.dt, r = this.r, fs = this.fs; this.tm += dt;
    this.chT -= dt; if (this.chT <= 0) { this.chT = xp(0.006, 0.07, r.n()); this.ch = r.n() < 0.22 ? 0.15 : lerp(0.5, 1.3, r.n()); }
    if (this.phase === 1) {
      const tgt = this.held ? 0.25 + 0.95 * this.x : 0.9; this.st += (tgt - this.st) * this.kc(this.held ? 0.03 : this.ts * 0.5);
      const spd = this.held ? 0.05 + this.agit * 0.9 : 0.7; this.conT = Math.min(1, q[2] * 1.7) * (this.held ? Math.min(1, 0.15 + this.agit * 2) : 1); this.vbT = (0.05 + 0.3 * spd) * this.ch * (0.4 + q[2]);
      if (!this.held && this.tm > this.ts) { this.phase = 2; this.tm = 0; this.snap(1); this.nxt = this.iv; }
    } else {
      const w = lerp(34, 78, 1 - q[7] * 0.5), z = 0.16 + 0.3 * q[8]; this.sv += (-w * w * this.st - 2 * z * w * this.sv) * dt; this.st = clamp(this.st + this.sv * dt, -0.6, 1.4); this.conT = 0; this.vbT *= 0.98;
      if (this.phase === 2 && this.left > 0) {
        this.nxt -= dt; // a dropped ball: flight time and impact speed shrink by the same factor
        if (this.nxt <= 0) { this.left--; this.iv *= this.e; this.nxt += Math.max(0.009, this.iv); this.ba *= this.e; const a = Math.pow(this.ba, 0.55); this.st = 0.55 * a + 0.2 * r.n(); this.snap(a); }
      } else if (this.phase === 2 && this.tm > 0.1) this.phase = 0;
    }
    this.con += (this.conT - this.con) * this.kc(0.0032); this.vb += (this.vbT - this.vb) * this.kc(0.004);
    const L = Math.max(1.015, LAM0 + this.st * q[1] * 4.1), rel = bandF(L) / BF0, f = clamp(xp(70, 900, q[0]) * this.bend * rel, 25, 6000); this.f = f;
    this.c = 1 - Math.pow(1 - lerp(0.85, 0.12, q[8]), 48000 / fs); const w = TAU * f / fs, p = 1 - this.c; this.dT = Math.max(6, fs / f - Math.atan2(p * Math.sin(w), 1 - p * Math.cos(w)) / w); // loop filter's exact phase delay at this pitch
    this.g = Math.exp(-1 / (f * lerp(0.32, 0.02, q[8]))); this.fa = xp(18, 220, q[3]); this.K = lerp(0.12, 0.55, q[3]);
    const s = Math.pow(rel, 0.35); this.bod[0].set(xp(300, 900, q[0]) * s / fs, 3); this.bod[1].set(xp(1000, 2300, q[0]) * s / fs, 5); this.bod[2].set(3700 * s / fs, 3);
    this.bi = xp(38, 72, q[0]) * Math.sqrt(this.bend) * Math.pow(rel, 0.62) / fs; this.gf = Math.min(0.1, f * 3.1 / fs);
  }
  tick() {
    const r = this.r; this.d += (this.dT - this.d) * this.kd; const d1 = Math.max(2, this.d * 0.17), d2 = Math.max(3, this.d - d1);
    const br = cubic(this.a, 16383, this.w, d1), nk = cubic(this.b, 16383, this.w, d2); this.lp += (br - this.lp) * this.c; const rb = -this.lp * this.g, rn = -nk; let nv = 0;
    if (this.con > 0.001) { const vb = this.vb * (1 + 0.12 * r.b()), q = rb + rn - vb; this.rubW = friction(q, this.K * this.con, this.fa, this.rubW); nv = (this.rubW - q) * 0.5; }
    this.pl *= this.pD; if (this.pl < 1e-7) this.pl = 0; this.plp += (r.b() - this.plp) * this.kpl; const p = this.pl * (0.35 + 0.9 * this.plp) * 0.5 * 48000 / this.fs; // drive scaled to the internal rate
    this.b[this.w] = rb + nv + p; this.a[this.w] = rn + nv - p * 0.6; this.w = (this.w + 1) & 16383;
    const x = br, y0 = x * 0.55 + this.bod[0].run(x) * 0.8 + this.bod[1].run(x) * 0.9 + this.bod[2].run(x) * 0.7; this.sn *= this.snD; const sn = r.b() * this.sn * this.sn * 0.5;
    this.bp += this.bi * (1 + 5 * this.bs); if (this.bp > 1) this.bp -= 1; this.bs *= this.bsD; this.be *= this.bD; const bs = Math.sin(TAU * this.bp + 0.5 * Math.sin(TAU * this.bp)) * this.be * this.q[7] * 0.78;
    this.gm += this.gf * this.ratio; if (this.gm > 1) this.gm -= 1; this.gp += this.gf; if (this.gp > 1) this.gp -= 1; this.ge *= this.gD; this.gI *= this.gID;
    const mod = Math.sin(TAU * this.gm) * (0.4 + 3.2 * this.gI), gl = Math.sin(TAU * this.gp + mod) * this.ge * 0.36, gr = Math.sin(TAU * this.gp - mod) * this.ge * 0.36;
    const z = y0 + sn; this.dc = z - this.dcx + this.hp * this.dc; this.dcx = z; this.L = (this.dc * 0.95 + bs + gl) * this.vel; this.R = (this.dc * 0.95 + bs + gr) * this.vel;
  }
}

/* ------------------------------------------------------------------ ALIEN
   Three oscillators in a loop, steered by a chaotic map, chopped by shrinking stutters. */
const VOW = [[730, 1090, 2440, 3400], [270, 2290, 3010, 3500], [300, 870, 2240, 3300], [530, 1840, 2480, 3400], [570, 840, 2410, 3300], [440, 1020, 2240, 3300]], VBW = [80, 100, 150, 220], VG = [1.5, 1.6, 1.2, 0.7];
class Alien extends Engine {
  init() {
    this.pa = this.pb = this.pc = 0; this.oa = this.ob = this.oc = 0; this.env = 0; this.eT = 0; this.ch = 0.37; this.sT = 0; this.rb = 1.5; this.rc = 0.5; this.f = 0.001; this.jump = 1; this.amp = 1;
    this.rb2 = new Float32Array(65536); this.w = 0; this.w0 = 0; this.sh = 0; this.shL = 1000; this.shP = 0; this.shS = 0; this.shK = 0.9; this.shA = 1; this.tube = new Float64Array(16384); this.tw = 0; this.tD = this.tT = 300; this.tl = 0; this.ts = new Sat();
    this.V = [0, 1, 2, 3].map(() => new Svf()); this.vt = VOW[0]; this.vf = VOW[0].slice(); this.dc = [0, 0, 0, 0]; this.dec = 0.999; this.T = 0; this.B = 0; this.fT = 0.001; this.vm = 0; this.rm = 0; this.md = 0; this.first = false;
    this.kf = this.k(0.0021); this.ke = this.k(0.001); this.ktd = this.k(0.007); this.ktl = this.k(0.000023); this.kfb = this.k(0.00003); this.ed = 1 / (this.fs * 0.0006);
  }
  busy() { return this.held; }
  start() { this.eT = 1; this.sT = 0; this.sh = 0; this.first = true; this.w0 = this.w; this.ch = 0.05 + 0.9 * this.r.n(); }
  model() {
    const q = this.q, dt = this.dt, r = this.r, fs = this.fs; this.sT -= dt;
    if (this.sT <= 0) {
      this.sT = xp(0.4, 0.012, q[4]) * [0.5, 1, 1, 1.5, 2][(r.n() * 5) | 0]; this.ch = 3.93 * this.ch * (1 - this.ch); if (!(this.ch > 0.001 && this.ch < 0.999)) this.ch = 0.41;
      const c = this.ch, s = q[3], set = [0.5, 1, 1.5, 2, 3, 3.5, 5, 7, 9, 11.5]; this.rb = lerp(set[(c * 10) | 0], c * 11, s * 0.7); this.rc = lerp(1, set[((c * 37) % 10) | 0] * 0.5, Math.min(1, s * 1.4));
      this.jump = Math.pow(2, (Math.floor(c * 5) - 2) * 0.5 * s * (c > 0.3 ? 1 : 2)); this.amp = c < 0.13 && q[4] > 0.25 && !this.first ? 0.05 : 0.6 + 0.4 * c; this.vt = VOW[(c * 97 % 6) | 0]; this.md = c; this.first = false;
      if (this.sh <= 0) { const L = fs * xp(0.055, 0.006, r.n()); if (this.w - this.w0 > L * 1.1 && r.n() < q[5] * 0.75) { this.shL = L; this.shS = this.w - Math.floor(L); this.shP = 0; this.sh = fs * this.sT * lerp(0.6, 2, r.n()); this.shK = lerp(0.97, 0.72, r.n()); } }
    }
    let pit = q[0], tg = q[1]; if (this.held && this.moved) { pit = this.x; tg = 1 - this.y; }
    this.fT = xp(32, 1300, pit) * this.bend * this.jump / fs; this.T = tg * tg * 7; this.B = q[2] * q[2] * 3.4; if (this.held) this.eT = Math.max(this.eT, 0.85); this.dec = Math.exp(-1 / (fs * xp(0.03, 2.2, q[8])));
    const kv = this.kc(0.011), b = Math.sqrt(this.bend); for (let i = 0; i < 4; i++) { this.vf[i] += (this.vt[i] - this.vf[i]) * kv; this.V[i].set(this.vf[i] * b / fs, this.vf[i] / VBW[i]); } // measured vowel formants with real bandwidths
    this.tT = clamp(1 / (this.fT * lerp(1.5, 4.02, this.md)), 12, 16000); this.vm = Math.min(1, q[7] * 1.5); this.rm = Math.min(0.94, q[6] * 1.25);
  }
  tick() {
    this.f += (this.fT - this.f) * this.kf; const f = this.f, T = this.T; if (!this.held) this.eT *= this.dec; this.env += (this.eT * this.amp - this.env) * this.ke;
    this.pa += f; if (this.pa >= 1) this.pa -= 1; this.pb += Math.min(0.12, f * this.rb); if (this.pb >= 1) this.pb -= 1; this.pc += Math.min(0.12, f * this.rc); if (this.pc >= 1) this.pc -= 1;
    const e = 0.3 + 0.7 * this.env, a = Math.sin(TAU * this.pa + (T * this.oc + this.B * this.oa) * e), b = Math.sin(TAU * this.pb + T * 0.8 * a * e), c = Math.sin(TAU * this.pc + T * 0.6 * this.ob * e + this.B * 0.5 * this.oc), k = this.kfb;
    this.oa += (a - this.oa) * k; this.ob += (b - this.ob) * k; this.oc += (c - this.oc) * k;
    let l = (a * 0.6 + b * 0.4) * this.env, r = (a * 0.6 + c * 0.4) * this.env; const m = (l + r) * 0.5;
    if (this.vm > 0) { let v = 0; for (let i = 0; i < 4; i++) v += this.V[i].run(m) * VG[i] * (i & 1 ? -1 : 1); v *= 1.4; l += (v - l) * this.vm * 0.85; r += (v - r) * this.vm * 0.85; } // alternating signs stop neighbours cancelling
    this.tD += (this.tT - this.tD) * this.ktd; const t = cubic(this.tube, 16383, this.tw, this.tD); this.tl += (t - this.tl) * this.ktl; const inp = (l + r) * 0.5; this.tube[this.tw] = inp * 0.55 - this.ts.run(this.tl) * this.rm; this.tw = (this.tw + 1) & 16383;
    const rg = Math.min(1, this.rm * 1.4); l += (t * 1.1 - l * 0.3) * rg; r += (t * 1.1 - r * 0.3) * rg;
    const mm = (l + r) * 0.5; this.rb2[this.w & 65535] = mm; this.w++; const on = this.sh > 0 ? 1 : 0; this.shA += (on - this.shA) * this.ke * 2;
    if (on) {
      this.sh--; const L = this.shL, ed = clamp(Math.min(this.shP, L - this.shP) * this.ed, 0, 1), s = this.rb2[(this.shS + (this.shP | 0)) & 65535] * ed * ed * (3 - 2 * ed) * 1.15; if (++this.shP >= L) { this.shP = 0; this.shL = Math.max(this.fs * 0.0016, L * this.shK); }
      l += (s - l) * this.shA; r += (s - r) * this.shA;
    } else if (this.shA > 0.001) { l *= 1 - this.shA; r *= 1 - this.shA; }
    const d = this.dc; d[0] = l - d[1] + this.hp * d[0]; d[1] = l; d[2] = r - d[3] + this.hp * d[2]; d[3] = r; this.L = d[0] * 0.85 * this.vel; this.R = d[2] * 0.85 * this.vel;
  }
}

/* ------------------------------------------------------------------ LATEX
   A real sheet: circular membrane of natural rubber in SI units. Its 21 lowest modes sit at the zeros of the Bessel
   functions; stretch, thickness, trapped air and the air it has to push set their pitch and decay. Rubbing is friction
   solved every sample, the snap is a pull that is let go, the smack is the sheet hitting skin, and the pop is an N-wave. */
const besselJ = (m, x) => { let t = 1; for (let i = 1; i <= m; i++) t *= x / 2 / i; let s = t; const y = -x * x / 4; for (let k = 1; k < 90; k++) { t *= y / (k * (k + m)); s += t; if (Math.abs(t) < 1e-17) break; } return s; };
const LM = (() => {
  const out = []; for (const [m, N] of [[0, 7], [1, 6], [2, 5], [3, 3]]) {
    let x = m + 0.5, p = besselJ(m, x), n = 0;
    while (n < N) { const y = x + 0.05, v = besselJ(m, y); if (p * v < 0) { let a = x, b = y, fa = p; for (let i = 0; i < 48; i++) { const c = (a + b) / 2, fc = besselJ(m, c); if (fa * fc <= 0) b = c; else { a = c; fa = fc; } } const j = (a + b) / 2; out.push({ m, j, J1: besselJ(m + 1, j), e: m ? Math.SQRT2 : 1 }); n++; } x = y; p = v; }
  } return out;
})();
const NLM = LM.length, LG = 0.42e6, LRHO = 930, LJM = 60; // shear modulus (Pa), density, chain limit
class Latex extends Engine {
  init() {
    const z = () => new Float64Array(NLM); this.x1 = z(); this.x2 = z(); this.A = z(); this.B = z(); this.D = z(); this.ph = z(); this.wl = z(); this.wr = z(); this.pre = z(); this.S = z();
    this.a = 0.04; this.st = 0.4; this.sv = 0; this.phase = 0; this.tm = 0; this.ts = 0.05; this.F = 0; this.FT = 0; this.kF = this.k(0.02); this.Tn = 100; this.vb = this.vbT = 0; this.Fn = this.FnT = 0; this.w = 0; this.Zv = 0; this.Zx = 0; this.gap = 1; this.pos = 0;
    this.chT = 0; this.ch = 1; this.rough = 0; this.krg = this.k(0.0004); this.torn = 0; this.nw = 1; this.nwI = 0; this.nwA = 0; this.nlp = 0; this.knw = this.k(0.000012); this.fl = 0; this.flD = 0.999; this.flF = new Svf(); this.flP = 0; this.skin = new Mode(); this.skin.set(0.001, 300); this.skL = 0; this.ksk = this.k(0.00035);
    this.dcL = this.dcR = this.xl = this.xr = 0; this.lam = 1.5; this.en = 0; this.th = 0; this.kv = this.k(0.0012); this.gl = 0; this.f01 = 0; this.lastA = 0; this.Fc = 0; this.mass = 1;
  }
  busy() { return this.phase === 1; }
  spot(rho) { // where the finger is: mode shapes at that radius
    for (let i = 0; i < NLM; i++) { const M = LM[i]; this.ph[i] = M.e * besselJ(M.m, M.j * rho) / Math.abs(M.J1); }
  }
  start() {
    const r = this.r, q = this.q; if (this.torn) { this.x1.fill(0); this.x2.fill(0); } const na = xp(0.012, 0.14, q[0]) / this.bend, sc = na / this.a; if (Math.abs(sc - 1) > 1e-6) { for (let i = 0; i < NLM; i++) { const v = this.x1[i] - this.x2[i]; this.x1[i] *= sc; this.x2[i] = this.x1[i] - v; } this.en *= sc * sc; this.a = na; } // a different-sized sheet keeps its shape
    this.torn = 0; this.phase = 1; this.tm = 0; this.ts = (0.012 + 0.2 * q[3] + 0.4 * q[3] * q[3] * q[3]) * lerp(0.6, 1.4, r.n()); this.st = Math.min(this.st, 0.55); this.sv = 0;
    this.spot(this.held ? clamp(Math.hypot(this.x - 0.5, this.y - 0.5) * 1.3, 0.05, 0.85) : lerp(0.12, 0.72, r.n())); this.th = r.n() * TAU;
  }
  release() {
    const q = this.q, r = this.r, fs = this.fs; this.phase = 2; this.tm = 0; this.FT = 0; this.kF = this.k(0.00006); this.FnT = 0; this.sv = 0;
    if (q[8] > 0.02) { // rupture: a sphere of pressurised air let go at once radiates an N-wave lasting 2R/c
      this.torn = 1; this.nw = 0; this.nwI = C0 / (2 * 1.2 * this.a * fs); this.nwA = 0.9 * Math.sqrt(q[8]); this.fl = 0.8 * q[8]; this.flD = Math.exp(-1 / (fs * xp(0.012, 0.09, r.n()) * Math.sqrt(this.a / 0.04)));
    }
  }
  model() {
    const q = this.q, r = this.r, dt = this.dt, fs = this.fs, k = 1 / fs; this.tm += dt;
    const a = xp(0.012, 0.14, q[0]) / this.bend, h0 = xp(0.08e-3, 1.2e-3, q[2]); this.a = a;
    this.chT -= dt; if (this.chT <= 0) { this.chT = xp(0.008, 0.08, r.n()); this.ch = r.n() < 0.18 ? 0.1 : lerp(0.45, 1.35, r.n()); }
    if (this.phase === 1) {
      const tgt = this.held ? 0.2 + 1.05 * this.x : 1; this.st += (tgt - this.st) * this.kc(this.held ? 0.03 : this.ts * 0.45);
      this.FT = q[5] * (this.held ? 0.6 + 0.6 * this.y : 1); this.kF = this.k(this.held ? 0.03 : this.ts * 0.3);
      const sp = this.held ? this.agit * 0.8 : 0.55; this.vbT = 4.5 * sp * this.ch * (0.3 + 0.7 * q[3]); this.FnT = q[3] > 0.01 ? Math.min(1, q[3] * 1.8) * (this.held ? Math.min(1, this.agit * 3) : 1) : 0;
      if (!this.held && this.tm > this.ts) this.release();
    } else {
      const w = 55, z = 0.35, rest = this.torn ? 0 : 0.4; this.sv += (-w * w * (this.st - rest) - 2 * z * w * this.sv) * dt; this.st = clamp(this.st + this.sv * dt, 0, 1.3);
      if (this.phase === 2 && this.tm > 0.05) this.phase = 0;
    }
    // equibiaxial rubber: tension per width T = G h0 (1 - L^-6), thinning as it stretches, stiffening near the chain limit
    let bend2 = 0; for (let i = 0; i < NLM; i++) { const g = LM[i].j * this.x1[i]; bend2 += g * g; } this.en += (bend2 - this.en) * this.kc(0.004); bend2 = this.en;
    const L = 1.03 + q[1] * 2.7 * this.st, L2 = L * L, G = LG * gent(2 * L2 + 1 / (L2 * L2) - 3, LJM), h = h0 / L2;
    const T0 = G * h0 * (1 - 1 / (L2 * L2 * L2)); this.Tn = T0 + Math.min(1.5 * LG * h0, 2 * LG * h * bend2 / (a * a)); // plus the extra tension its own big swings add
    if (this.torn) this.Tn *= 0.2; this.lam = L;
    const area = Math.PI * a * a, V = xp(80, 1.2, q[7]) * a * a * a, open = this.torn ? 0 : Math.min(1, q[7] * 6), tand = 0.11 / L2 + 0.012 + (this.torn ? 0.35 : 0); let zx = 0;
    const c2 = T0 / (LRHO * h + 0.35 * RHO0 * a), mic = 0.04 / a * Math.min(4, Math.pow(900 / Math.max(c2, 20), 0.75)); // the mic sits further back from bigger, tighter sheets
    for (let i = 0; i < NLM; i++) {
      const M = LM[i], sig = LRHO * h + 2 * RHO0 * a / M.j, mass = sig * area, S = M.m ? 0 : 2 * area / M.j; let w2 = this.Tn * M.j * M.j / (a * a * sig); // air moves with the sheet and slows it
      if (S) w2 += open * RHO0 * C0 * C0 * S * S / (V * mass); const w = Math.min(Math.sqrt(w2), Math.PI * 0.9 * fs * 0.5);
      const al = 0.5 * w * tand + 4 + (S ? RHO0 * w * w * S * S / (8 * Math.PI * C0 * mass) : 0), R = Math.exp(-al * k), wd = Math.sqrt(Math.max(1, w * w - al * al));
      this.A[i] = 2 * R * Math.cos(wd * k); this.B[i] = R * R; this.D[i] = k * k / mass * this.ph[i]; zx += this.D[i] * this.ph[i]; if (!i) this.f01 = w / TAU;
      const ka = w * a / C0, dir = Math.abs(2 * M.e * M.j * besselJ(M.m, Math.min(ka, M.j * 0.8)) / (M.j * M.j - Math.min(ka * ka, 0.64 * M.j * M.j))) * area * (M.J1 < 0 ? -1 : 1), g = w > Math.PI * 0.92 * this.out ? 0 : RHO0 / (TAU * 0.25) * dir * fs * fs * mic; // sound at 25 cm from the sheet's acceleration
      this.wl[i] = g * Math.cos(M.m * (this.th - 0.7)); this.wr[i] = g * Math.cos(M.m * (this.th - 2.4));
    }
    this.Zx = zx; this.gap = q[6] > 0.02 ? a * lerp(0.2, 0.008, q[6]) : 1e9; this.Kc = 0.35; this.Fpull = 0.55 * T0 * a; // from the resting tension: using the live one would feed back on itself
    this.fa = xp(3, 40, q[4]); this.Fm = xp(0.08, 1.6, q[4]) * T0 * a * 0.2;
    this.skin.set(3.2 / Math.sqrt(a / 0.04) * 45 / fs, fs * 0.012); this.flF.set(xp(500, 2600, 1 - q[0]) / fs, 0.8); this.flR = 38 * Math.sqrt(0.04 / a) / fs;
  }
  tick() {
    const r = this.r, N = NLM, x1 = this.x1, x2 = this.x2, ph = this.ph; let p1 = 0, p0 = 0;
    this.F += (this.FT - this.F) * this.kF; this.vb += (this.vbT - this.vb) * this.kv; this.Fn += (this.FnT - this.Fn) * this.kv; this.rough += (r.b() - this.rough) * this.krg;
    // free motion of the sheet one sample ahead, and where that puts the point under the finger
    const nx = this.pre; for (let i = 0; i < N; i++) { const y = this.A[i] * x1[i] - this.B[i] * x2[i]; nx[i] = y; p1 += ph[i] * y; p0 += ph[i] * x2[i]; }
    let F = this.F * this.Fpull; const z = this.Zx, h = 0.5 * this.fs;
    if (this.Fn > 1e-4) { const Fn = this.Fn * this.Fm * (1 + 2.2 * this.rough), Z = z * h, q = (p1 - p0 + z * F) * h - this.vb; this.w = friction(q, Z * Fn, this.fa, this.w); F += (this.w - q) / Z; }
    // skin behind the sheet: a spring that pushes back only while touching, centred in time so it cannot add energy
    let pos = p1 + z * F; const pen = Math.max(0, -this.gap - pos) + Math.max(0, -this.gap - p0); let Fc = 0; if (pen > 0) { Fc = 0.5 * this.Kc * pen / (z * (1 + 0.5 * this.Kc)); F += Fc; pos += z * Fc; }
    let l = 0, rr = 0; for (let i = 0; i < N; i++) { const y = nx[i] + this.D[i] * F, c = y - 2 * x1[i] + x2[i]; l += this.wl[i] * c; rr += this.wr[i] * c; x2[i] = x1[i]; x1[i] = y; }
    this.pos = pos; l *= GLX; rr *= GLX;
    const fc = Fc / (this.Tn * this.a); this.skL += (fc - this.skL) * this.ksk; const sk = this.skin.run(this.skL * 0.02) * 0.9 + this.skL * r.b() * 0.22; // the thud and slap of the skin itself
    let c = sk;
    if (this.nw < 1.2) { this.nlp += ((this.nw < 1 ? 1 - 2 * this.nw : 0) - this.nlp) * this.knw; this.nw += this.nwI; c += this.nlp * this.nwA; }
    if (this.fl > 1e-5) { this.fl *= this.flD; this.flP += this.flR * (0.6 + 0.8 * r.n()); if (this.flP > 1) this.flP -= 1; const f = 1 - this.flP; c += this.flF.run(r.b()) * this.fl * f * f * 1.1; } // torn edges flapping
    l = (l + c) * this.vel; rr = (rr + c) * this.vel; this.dcL = l - this.xl + this.hp * this.dcL; this.xl = l; this.dcR = rr - this.xr + this.hp * this.dcR; this.xr = rr; this.L = this.dcL; this.R = this.dcR;
  }
}
const GLX = 0.085;

/* ------------------------------------------------------------------ SPIT
   A tongue pumping spit and air through the teeth, in SI units. Pressure builds behind seven gaps, each sealed by a film
   that holds until P > 2 s / w (surface tension over gap width). Then air bursts through, the pressure collapses in a fraction
   of a millisecond, spit seals the gap, and it starts again: a thousand or more wet bursts a second, taking turns between gaps.
   Resonances, burst density and the stray film pops around each gush were fitted to a recording of the real thing. */
const SGAM = 0.058, NG = 7;
class Spit extends Engine {
  init() {
    this.P = 0; this.Qin = 0; this.QT = 0; this.tp = 0; this.tv = 0; this.phase = 0; this.tm = 0; this.left = 0; this.dir = 1; this.dur = 0.1; this.str = 1; this.gapT = 0; this.lx = 0.5; this.C = 7e-12;
    this.g = Array.from({ length: NG }, (_, i) => ({ v: 1, w: 2e-4, A: 0, on: 0, ar: 0, q: 0, y: 1, wait: 0, pl: Math.cos((i + 0.5) / NG * Math.PI / 2), pr: Math.sin((i + 0.5) / NG * Math.PI / 2) }));
    this.bub = Array.from({ length: 40 }, () => ({ on: 0, ph: 0, inc: 0, up: 0, env: 0, dec: 0, gl: 0, gr: 0, k: 0 })); this.bi = 0;
    this.F = Array.from({ length: 6 }, () => new Svf()); this.G2 = [new Svf(), new Svf()]; this.fm = [900 / this.fs, 3000 / this.fs, 5500 / this.fs]; this.hB = 0; this.xB = this.r.e(); this.lamB = 0; this.fx = 0; this.kAr = this.k(0.00012); this.wm = 0.5; this.hT = 0; this.xT = 2; this.wb = 0; this.H = [0, 0, 0, 0]; this.kHp = 0.1; this.flT = 0; this.fA = 1; this.fO = 0; this.fS = 1; this.kfs = this.k(0.0005); this.kwb = this.k(0.0009); this.bT = 0; this.bOn = 0; this.bD = 0.01; this.bO = 0; this.bA = 0; this.bR = 0.4; this.bg = 0; this.kbu = this.k(0.0006); this.kbd = this.k(0.0016); this.ap = 0.2; this.apT = 0.2; this.dep = 1; this.g0 = 1; this.sm = 0; this.w1 = this.w2 = this.t1 = this.t2 = 0; this.wT = 0; this.LP = [0, 0, 0, 0]; this.kLp = 0.5; this.kQ = this.k(0.002);
    this.pool = 1; this.fl = 0; this.nl = this.nr = 0; this.kn = this.k(0.000018); this.dcL = this.dcR = this.xl = this.xr = 0; this.tk = new Mode(); this.tk.set(0.002, 100); this.tkI = 0; this.a = 1; this.mu = 0.01; this.act = 0; this.wait = 0; this.npop = 0; this.popT = 0; this.cl = 0; this.clT = 0; this.clR = 6e-4; this.clA = 0; this.clP = 0.5; this.trem = 1; this.nA = 1;
  }
  busy() { return this.phase > 0 || this.held || this.npop > 0 || this.cl > 0; }
  /* a film stretched across the teeth lets go: one bubble, or a run of near-identical ones a fraction of a millisecond apart */
  pop(a) { const r = this.r; this.cl = r.n() < 0.45 ? 1 : 2 + Math.floor(r.n() * r.n() * 14); this.clT = 1; this.clR = xp(0.5e-3, 1.7e-3, r.n()) * Math.sqrt(this.a); this.clA = a * lerp(0.35, 1, r.n()); this.clP = r.n(); }
  strays() { const q = this.q; this.npop = Math.round(q[3] * lerp(1, 5, q[4]) * this.r.n() * 0.8); this.popT = lerp(0.03, 0.25, this.r.n()); }
  start() {
    const r = this.r; for (const g of this.g) { g.v = Math.exp(0.2 * r.g()); g.y = Math.exp(0.32 * r.g()); }
    this.phase = 1; this.left = Math.round(this.q[7] * this.q[7] * 9); this.dir = 1; this.lx = this.x; this.man = false; this.wait = 0; this.npop = 0; this.stroke(1); if (r.n() < 0.15 * this.q[3]) this.pop(0.2);
  }
  let() { if (this.man) { this.phase = 1; this.left = 0; this.dir = -1; this.stroke(0.7); } }
  stroke(a) { this.dep = lerp(0.8, 1.08, this.r.n()); this.top = lerp(0.42, 0.68, this.r.n()); this.dur = xp(0.75, 0.09, this.q[1]) * lerp(0.7, 1.35, this.r.n()) * (this.dir < 0 ? 0.8 : 1); this.str = a * (this.dir < 0 ? this.q[6] * 1.3 : 1) * lerp(0.75, 1.15, this.r.n()); this.tm = 0; this.wait = 0; this.tkI = 0.03 * a * this.vel; }
  bubble(rad, a, pan) {
    if (a < 2e-4) return; const fs = this.fs, f0 = 3.26 / rad, d = 0.13 / rad + 0.0072 * Math.pow(rad, -1.5) + 2 * this.mu / (1005 * rad * rad), w0 = TAU * f0; if (d > 0.85 * w0 || f0 > this.out * 0.45) return;
    const r = this.r, b = this.bub[this.bi = (this.bi + 1) % this.bub.length], f = Math.sqrt(w0 * w0 - d * d) / TAU; b.ph = 0; b.inc = f / fs; b.up = 0.3 * r.n(); b.e0 = a; b.rg = 0.35; b.dec = Math.exp(-d / fs); b.env = a; b.k = 0.5 * r.n(); b.on = 1; b.at = 0; b.ad = 1 - Math.exp(-1 / (fs * (0.0002 + 0.0006 * r.n()) * (1 + this.q[4]))); // swells rather than pings
    const p = (clamp(pan + r.b() * 0.12, 0, 1)) * Math.PI / 2; b.gl = Math.cos(p); b.gr = Math.sin(p);
  }
  model() {
    const q = this.q, dt = this.dt, r = this.r, fs = this.fs; this.tm += dt; const a = xp(0.6, 2.6, q[0]) / this.bend; if (a !== this.a) { const z = (a / this.a) ** 2; for (const g of this.g) g.q *= z; this.Qin *= Math.pow(z, 1.5); this.a = a; } // mouth scale; flow in progress scales with it
    this.mu = xp(0.0012, 0.35, q[4]); const wt = q[3]; let v = 0; // tongue speed, in strokes per second
    if (this.held && this.moved) this.man = true;
    if (this.held && this.man) { v = clamp((this.x - this.lx) * 14, -9, 9) ; this.lx += (this.x - this.lx) * this.kc(0.05); this.phase = 1; if (v < 0) v *= 0.4 + q[6]; }
    else if (this.phase === 1) {
      const u = (this.tm - this.wait) / this.dur; // a quick shove that tails off, with a tremble, as muscle is never smooth
      if (u < 0) v = 0; else if (u < 1) { const e = Math.min(1, u / 0.3), d = Math.min(1, (1 - u) / 0.45); v = this.dir * this.str * e * e * (3 - 2 * e) * d / this.dur * 1.3; } else if (this.dir > 0 && q[6] > 0.02) { this.dir = -1; this.stroke(0.8); } else if (this.left > 0) { this.left--; this.dir = 1; this.stroke(lerp(0.55, 1, r.n())); this.wait = lerp(0.02, 0.24, r.n()) * xp(1.6, 0.25, q[1]); if (r.n() < 0.15 * q[3]) this.pop(0.2); } else if (!this.held) { this.phase = 0; this.strays(); }
    }
    // the squish itself: the tongue rolls in from the back, so the wet pocket starts long and fat, squeezes down to a slit, then sags open.
    // Fitted to the references: blobs of about 25 ms ringing near 7 kHz, 14 ms apart on average but very uneven. Sucking runs it the other way
    if (this.held && this.man) this.apT = this.lx; else if (this.phase === 1) { const u = clamp((this.tm - this.wait) / this.dur, 0, 1), c = z => z * z * (3 - 2 * z); this.apT = this.dir > 0 ? (u < this.top ? c(u / this.top) : 1 - 0.55 * c((u - this.top) / (1 - this.top))) : 0.75 * (1 - c(u)); } else this.apT = 0.35;
    this.ap += (clamp(this.apT * this.dep, 0, 1) - this.ap) * this.kc(0.007);
    // slug flow: a blob of air squeezes through, then a slug of spit has to pass before the next one. The pause between is what makes them read as bubbles
    this.bT -= dt; const pace = lerp(1.5, 0.75, this.act) * lerp(0.75, 1.5, q[4]) * Math.pow(a / 1.08, 0.5);
    if (this.bT <= 0) {
      this.bOn = this.bOn ? 0 : 1;
      if (this.bOn) { this.bD = this.bT = clamp(0.0195 * Math.exp(0.72 * r.g()), 0.004, 0.085) * pace; this.bO = r.n() < 0.1 ? 0.75 : clamp(0.33 * r.g(), -0.7, 0.7); this.bA = lerp(0.55, 1.1, r.n()); this.bR = 0.28 * r.g(); }
      else { this.bT = clamp(0.0125 * Math.exp(0.85 * r.g()), 0.004, 0.1) * pace; if (this.act > 0.05) this.bubble(3.26 / Math.max(200, this.fm[1] * fs) * lerp(1.1, 2, r.n()), 0.16 * wt * this.sm * lerp(0.5, 1, r.n()), r.n()); } // each blob shuts with a small wet plop
    }
    this.flT -= dt; if (this.flT <= 0) { this.flT = xp(0.0008, 0.0045, r.n()); this.fO = 0.27 * r.g(); this.fA = 0.15 + 1.35 * r.n() * r.n() + 0.25 * r.n(); } // gurgle inside a blob: its film keeps catching and tearing
    const bp = this.bOn ? 1 - this.bT / this.bD : 1; this.bG = this.bOn ? this.bA * this.fA * 1.5 : 0.05 * q[5];
    this.gapT -= dt; if (this.gapT <= 0) { this.gapT = xp(0.006, 0.05, r.n()); this.trem = r.n() < 0.16 ? 0.12 : lerp(0.5, 1.45, r.n()); } v *= this.trem || 1;
    this.tv += (v - this.tv) * this.kc(0.004); this.tp = clamp(this.tp + this.tv * dt, 0, 1.2); if (!this.held && this.phase === 0) this.tp *= Math.exp(-dt / 0.08);
    const vs = 1.0e-6 * a * a * a, Va = 0.24e-6 * a * a * a * (1 - 0.6 * Math.min(1, this.tp)); this.QT = this.tv * vs; this.C = Va / (RHO0 * C0 * C0); this.act = Math.min(1, Math.abs(this.tv) / 7); this.sm += (Math.pow(this.act, 0.55) - this.sm) * this.kc(0.008); // a slow squeeze tears films gently: lone bursts at the edges of a push stay soft
    const w0 = xp(0.07e-3, 0.55e-3, q[2]) * Math.sqrt(a); this.nA = 1 / (a * a * Math.sqrt(w0 / 2.2e-4)); for (const g of this.g) { g.w = w0 * g.v; g.A = g.w * 2.6e-3 * a; g.Pc = 2 * SGAM / g.w; g.R = 12 * this.mu * 2e-3 * a / (2.6e-3 * a * g.w * g.w * g.w); }
    // spit supply: the film re-forms in a time that grows with viscosity and shrinks with wetness; dry teeth just hiss
    this.seal = q[3] < 0.02 ? 1e9 : fs * (0.00015 + 0.0012 * Math.pow(1 - q[3], 2) + 0.0035 * Math.sqrt(this.mu) * (1.2 - q[3]));
    // resonances: pocket between tongue and teeth (quarter wave, shortens as the tongue comes forward) and the lip opening
    const k = this.kc(0.0006);
    // the pocket is walled with moving spit, so its pitch slides about every few milliseconds. That wobble is the slime
    this.wT -= dt; if (this.wT <= 0) { this.wT = xp(0.003, 0.018, r.n()) * lerp(0.7, 1.8, q[4]); this.t1 = r.g(); this.t2 = r.g(); }
    const kw = this.kc(lerp(0.002, 0.005, q[4])); this.w1 += (this.t1 - this.w1) * kw; this.w2 += (this.t2 - this.w2) * kw;
    const as = Math.pow(a / 1.08, 0.85), f1 = xp(4600, 8800, this.ap) / as * Math.pow(2, this.bO + this.fO + this.bR * (bp - 0.4) + 0.1 * clamp(this.w1, -2, 2)), T = [f1 * xp(0.42, 0.72, q[8]), f1, f1 * 1.6]; this.g0 = xp(2.2, 0.35, q[8]); this.kHp = 1 - Math.exp(-TAU * xp(500, 2600, q[8]) / as / fs); const Q = [3, lerp(3, 5.2, q[3]), 4];
    this.kLp = 1 - Math.exp(-TAU * xp(6000, 26000, q[8]) / fs); this.kAr = this.k(lerp(0.00007, 0.0002, q[4])); // stringy spit tears open more slowly, so its bursts are rounder
    for (let i = 0; i < 3; i++) { this.fm[i] += (Math.min(T[i], 15000) / fs - this.fm[i]) * k; this.F[i].set(this.fm[i], Q[i]); this.F[i + 3].set(this.fm[i] * 1.03, Q[i]); }
    this.wm = q[3] * 0.85; this.G2[0].set(this.fm[1], 1.5); this.G2[1].set(this.fm[1] * 1.03, 1.5); // a second pass through the wet pocket strips the dry breath either side of it
    this.br = lerp(0.35, 1.25, q[8]) * (1 - 0.5 * this.wm); this.fl += (this.act - this.fl) * this.kc(this.act > this.fl ? 0.006 : 0.05); this.lamB = q[5] * q[3] * this.fl * 2200; // froth keeps fizzing for a moment
    if (this.npop > 0) { this.popT -= dt; if (this.popT <= 0) { this.npop--; this.popT = 0.02 + 0.16 * r.e(); this.pop(0.16); } }
    this.tk.set(210 / a / fs, fs * 0.012);
  }
  tick() {
    const r = this.r, fs = this.fs, wet = this.q[3], G = this.g; this.Qin += (this.QT - this.Qin) * this.kQ; let l = 0, rr = 0, K = 0, Gs = 0; const aP = Math.abs(this.P);
    this.bg += (this.bG - this.bg) * (this.bG > this.bg ? this.kbu : this.kbd);
    this.nl += (r.b() - this.nl) * this.kn;
    for (let i = 0; i < NG; i++) {
      const g = G[i];
      if (!g.on) { if (g.wait > 0) g.wait--; if (aP > g.Pc * g.y && g.wait <= 0) { g.on = 1; this.burst(g, i, aP); } }
      else if (aP < g.Pc * 0.18 && wet > 0.02) { g.on = 0; g.wait = this.seal * r.e(); g.y = Math.exp(0.32 * r.g()); } // a fresh plug of random length: next time another gap may give first
      g.ar += (g.on - g.ar) * this.kAr; K += g.A * g.ar; Gs += (1 - g.ar) / g.R;
    }
    // pocket pressure, solved implicitly: C fs (P - P0) = Qin - K sqrt(P) - G P is a quadratic in sqrt(P), so it is exact and cannot bounce
    const cf = this.C * fs, S = this.P + this.Qin / cf, lk = 1 + 0.5 * Gs / cf, k = 0.62 * K * Math.sqrt(2 / RHO0) / cf + 1e-9, x0 = 2 * Math.abs(S) / (k + Math.sqrt(k * k + 4 * lk * Math.abs(S))), sg = S < 0 ? -1 : 1;
    this.P = sg * Math.min(4000, x0 * x0); const U = Math.sqrt(2 * Math.abs(this.P) / RHO0), nz = this.nl * (0.4 + 0.6 * r.n()), nA = this.nA * (0.02 + 1.15 * this.sm) * this.bg; // above 4 kPa lips and cheeks give way
    for (let i = 0; i < NG; i++) {
      const g = G[i], Q = sg * 0.62 * g.A * g.ar * U, dq = (Q - g.q) * fs, re = Math.abs(Q) * U * 1.1e3, y = (dq * 0.09 + nz * re / (1 + re * 0.35) * (1 - 0.65 * this.wm)) * nA; g.q = Q; // each jet's change in flow, plus its turbulence
      l += y * g.pl; rr += y * g.pr;
    }
    // spit running between the blobs: slow, soft, half-drowned bubbles, only while the tongue is moving
    this.hT += 95 * wet * wet * this.fl / fs; if (this.hT >= this.xT) { this.hT = 0; this.xT = r.e(); this.bubble(3.26 / (xp(1300, 4200, r.n()) / this.a), 0.075 * wet * lerp(0.4, 1, r.n()) * (0.2 + 0.8 * this.sm), r.n()); }
    this.hB += this.lamB / fs * this.bg; if (this.hB >= this.xB) { this.hB = 0; this.xB = r.e(); this.bubble(3.26 / Math.max(900, this.fm[1] * fs * xp(0.6, 1.4, r.n())), 0.13 * this.q[5] * lerp(0.4, 1, r.n()) * this.fl, r.n()); }
    if (this.cl > 0 && --this.clT <= 0) { this.cl--; this.clT = Math.max(1, (0.0001 + 0.0006 * r.e()) * fs); this.bubble(this.clR * lerp(0.88, 1.14, r.n()), this.clA, this.clP); this.clA *= lerp(0.7, 1.05, r.n()); }
    this.wb += (r.b() - this.wb) * this.kwb; const wb = this.wb * 9; let bl = 0, bb = 0; for (const b of this.bub) if (b.on) { b.ph += b.inc * (1 + b.up * (1 - b.env / b.e0) + b.rg * 0.55 * wb); if (b.ph > 1) b.ph -= 1; /* pitch rise is capped, and the wall trembles, so it never whistles */ b.env *= b.dec; b.at += (1 - b.at) * b.ad; const z = Math.sin(TAU * b.ph), y = b.at * b.env * (z + b.k * b.env * (z * z - 0.5)); bl += y * b.gl; bb += y * b.gr; if (b.env < 0.02 * b.e0) b.on = 0; }
    const F = this.F, B = this.br, kn = GSJ / (1 + 0.5 * (Math.abs(l) + Math.abs(rr)) / GKN), x = l * kn, y = rr * kn, // wet flesh gives, so one stubborn gap cannot spike above the rest
      xb = x + bl * 0.3, yb = y + bb * 0.3, t = this.tk.run(this.tkI); this.tkI = 0;
    const p1 = F[1].run(xb), p2 = F[4].run(yb), wm = this.wm, dg = this.g0 * (1 - 0.75 * wm); l = dg * F[0].run(xb) + 3.6 * (p1 + (1.75 * this.G2[0].run(p1) - p1) * wm) + 1.7 * B * F[2].run(xb) + 0.14 * B * x + bl * 0.62; rr = dg * F[3].run(yb) + 3.6 * (p2 + (1.75 * this.G2[1].run(p2) - p2) * wm) + 1.7 * B * F[5].run(yb) + 0.14 * B * y + bb * 0.62;
    const Z = this.LP, kl = this.kLp; Z[0] += (l - Z[0]) * kl; Z[1] += (Z[0] - Z[1]) * kl; Z[2] += (rr - Z[2]) * kl; Z[3] += (Z[2] - Z[3]) * kl; const H = this.H, kh = this.kHp; H[0] += (Z[1] - H[0]) * kh; let u = Z[1] - H[0]; H[1] += (u - H[1]) * kh; l = u - H[1] + t; H[2] += (Z[3] - H[2]) * kh; u = Z[3] - H[2]; H[3] += (u - H[3]) * kh; rr = u - H[3] + t; // cheeks and lips soak up the top
    l *= this.vel; rr *= this.vel; this.dcL = l - this.xl + this.hp * this.dcL; this.xl = l; this.dcR = rr - this.xr + this.hp * this.dcR; this.xr = rr; this.L = this.dcL; this.R = this.dcR;
  }
  burst(g, i, P) { 
    // air breaking through a plug tears it into bubbles about as big as the gap is tall
    const r = this.r, wet = this.q[3], a = this.a, e = Math.min(1, Math.sqrt(P / 1200)); this.fx = e;
    if (r.n() < 0.2 + 0.5 * wet) this.bubble(3.26 / Math.max(900, this.fm[1] * this.fs * xp(0.55, 1.45, r.n())), (0.02 + 1.15 * this.sm) * this.bg * wet * e * Math.min(0.3, 0.12 * Math.exp(0.35 * r.g())), (i + 0.5) / NG);
  }
}
const GSJ = 22, GKN = 0.22;

/* ------------------------------------------------------------------ the box: engines, sequencer, limiter */
const KINDS = [Squish, Servo, Rubber, Alien, Latex, Spit], OS = [1, 2, 2, 4, 2, 2];
const makeEngine = (i, fs, seed) => new KINDS[i](ENGINES[i], fs, seed, OS[i]);
/* look-ahead limiter: the gain is the running minimum over the window, then averaged over the same window,
   so it always arrives in time and never overshoots. Leaves everything under the ceiling untouched. */
class Limiter {
  constructor(fs) { this.N = 64; this.rel = 1 - Math.exp(-1 / (fs * 0.09)); this.g = new Float64Array(64).fill(1); this.sum = 64; this.l = new Float64Array(128); this.r = new Float64Array(128); this.i = 0; this.dq = new Float64Array(128); this.di = new Float64Array(128); this.h = this.t = 0; this.n = 0; this.e = 1; }
  run(l, r, n) {
    const C = 0.94, N = this.N;
    for (let i = 0; i < n; i++) {
      const p = Math.max(Math.abs(l[i]), Math.abs(r[i])), w = p > C ? C / p : 1;
      while (this.t > this.h && this.dq[(this.t - 1) & 127] >= w) this.t--; this.dq[this.t & 127] = w; this.di[this.t & 127] = this.n; this.t++; while (this.di[this.h & 127] <= this.n - N) this.h++;
      const m = this.dq[this.h & 127]; this.e = m < this.e ? m : this.e + (m - this.e) * this.rel;
      const j = this.n % N; this.sum += this.e - this.g[j]; this.g[j] = this.e; const k = this.n & 127, o = (this.n - N + 1) & 127; this.l[k] = l[i]; this.r[k] = r[i]; const g = this.sum / N;
      l[i] = this.l[o] * g; r[i] = this.r[o] * g; this.n++;
      if (j === N - 1) { let s = 0; for (let q = 0; q < N; q++) s += this.g[q]; this.sum = s; }
    }
  }
}
class Box {
  constructor(fs) {
    this.fs = fs; this.e = ENGINES.map((d, i) => makeEngine(i, fs, 9173 * (i + 1) ^ (Math.random() * 1e9)));
    this.play = false; this.bpm = 172; this.swing = 0; this.r = new Rng(Math.random() * 1e9);
    this.tr = ENGINES.map(() => ({ len: 16, mute: false, steps: Array.from({ length: 16 }, () => ({ v: 0, roll: 1, curve: 0, bend: 0, ch: 1 })), i: -1, q: [] }));
    this.t = 0; this.next = 0; this.n = 0; this.lim = new Limiter(fs);
  }
  start() { this.play = true; this.t = 0; this.next = 0; this.n = 0; for (const t of this.tr) { t.q.length = 0; t.i = -1; } }
  stop() { this.play = false; for (const t of this.tr) { t.q.length = 0; t.i = -1; } }
  stepLen() { return this.fs * 60 / this.bpm / 4; }
  seq(end) {
    while (this.next < end) {
      if (this.onStep) this.onStep(this.n, Math.max(0, Math.round(this.next - this.t)));
      const L = this.stepLen(), sw = (this.n & 1 ? 1 - this.swing : 1 + this.swing), dur = L * sw;
      for (const t of this.tr) {
        t.i = this.n % t.len; const s = t.steps[t.i]; if (!s.v || t.mute || this.r.n() > s.ch) continue;
        const N = s.roll, c = Math.pow(2, -s.curve * 1.3);
        for (let k = 0; k < N; k++) t.q.push({ t: this.next + dur * Math.pow(k / N, c), v: s.v * (N > 1 ? 0.8 + 0.2 * (k + 1) / N : 1), b: N > 1 ? s.bend * k / (N - 1) : s.bend });
      }
      this.next += dur; this.n++;
    }
  }
  process(l, r, n) {
    l.fill(0); r.fill(0); if (this.play) this.seq(this.t + n);
    for (let j = 0; j < this.e.length; j++) { // every hit lands on its own sample
      const e = this.e[j], q = this.tr[j].q; let o = 0;
      while (this.play && q.length && q[0].t < this.t + n) { const h = q.shift(), p = clamp(Math.round(h.t - this.t), o, n - 1); if (p > o) { e.process(l, r, o, p - o); o = p; } e.hit(h.v, h.b); }
      if (o < n) e.process(l, r, o, n - o);
    }
    if (this.play) this.t += n; this.lim.run(l, r, n);
  }
}
/* one hit on its own, for bouncing: trimmed, faded, normalised to -1 dBFS */
function renderHit(i, params, fs, seed, bend) {
  const e = makeEngine(i, fs, seed); e.p.set(params);
  const max = fs * 8, l = new Float32Array(max), r = new Float32Array(max); e.hit(1, bend || 0);
  let n = 0; while (n < max - 480 && e.quiet < fs * 0.06) { e.process(l, r, n, 480); n += 480; }
  let pk = 1e-6, end = 0; for (let k = 0; k < n; k++) { const a = Math.max(Math.abs(l[k]), Math.abs(r[k])); if (a > pk) pk = a; } for (let k = n - 1; k > 0; k--) if (Math.max(Math.abs(l[k]), Math.abs(r[k])) > pk * 0.0008) { end = k; break; }
  end = Math.min(n, end + 256); const g = 0.891 / pk; for (let k = 0; k < end; k++) { const f = Math.min(1, (end - k) / 256) * g; l[k] *= f; r[k] *= f; }
  return [l.slice(0, end), r.slice(0, end)];
}

/* message handling shared by the worklet and the fallback node, plus recording, metronome and count-in.
   Beats come from the pattern while it plays and from a free-running clock otherwise. The click is mixed in after the
   recorder's tap, so it is heard but never recorded. LAT is the limiter's look-ahead: the recorder and the click both
   wait for it, which puts the downbeat on the first sample of the file. */
const LAT = 63;
class Host {
  constructor(fs, post) {
    this.fs = fs; this.post = post; this.box = new Box(fs); this.rec = false; this.c = 0; this.rl = null; this.rn = 0;
    this.met = false; this.wait = false; this.target = 0; this.left = 0; this.run = false; this.nb = 0; this.beat = 0; this.pend = false; this.skip = -1; this.ck = []; this.ce = 0; this.cp = 0; this.cf = 0; this.cd = Math.exp(-1 / (fs * 0.012));
    this.box.onStep = (n, off) => { if (n % 4) return; const hit = this.wait && n >= this.target; if (hit) this.go(off); this.tick(off, n % 16 === 0, this.wait ? (this.target - n) / 4 : 0); };
  }
  beatLen() { return this.fs * 60 / this.box.bpm; }
  tick(off, accent, left) { if (this.met || left > 0) this.ck.push({ t: off + LAT, a: accent }); if (left > 0) this.post({ t: 'count', left }); }
  go(off) { this.wait = false; this.rec = true; this.rl = null; this.skip = off + LAT; this.post({ t: 'recstart' }); }
  free(next, beat) { this.run = true; this.nb = next; this.beat = beat; }
  record(on, bars) {
    const b = this.box;
    if (!on) { const was = this.rec; this.wait = false; if (was) this.flush(); this.rec = false; this.run = false; this.skip = -1; this.rl = null; if (this.pend) { this.pend = false; b.start(); } if (was) this.post({ t: 'recend' }); return; }
    if (!bars) { if (!b.play) this.free(0, 0); this.go(0); return; }
    this.wait = true;
    if (b.play) { this.target = Math.ceil((b.n - 1 + bars * 16) / 16) * 16; this.post({ t: 'count', left: Math.ceil((this.target - b.n + 1) / 4) }); } // on the first bar line at least that many bars away
    else { this.left = bars * 4; this.free(0, 0); }
  }
  play(on) {
    const b = this.box;
    if (on) { if (this.wait || (this.run && this.met)) this.pend = true; else { this.run = false; b.start(); } return; } // while a count or the click is running, the pattern comes in on the next bar line
    this.pend = false; if (!b.play) return;
    if (this.wait || this.rec) { const k = (4 - b.n % 4) % 4; this.left = Math.max(0, Math.round((this.target - b.n - k) / 4)); this.free(Math.max(0, b.next - b.t + k * b.stepLen()), ((b.n + k) / 4) % 4); }
    b.stop();
  }
  msg(m) {
    const b = this.box, e = b.e[m.e];
    switch (m.t) {
      case 'params': e.p.set(m.v); break;
      case 'p': e.p[m.i] = m.v; break;
      case 'down': e.down(m.x, m.y); break;
      case 'move': e.move(m.x, m.y); break;
      case 'up': e.up(); break;
      case 'play': this.play(m.v); break;
      case 'bpm': b.bpm = m.v; break;
      case 'swing': b.swing = m.v; break;
      case 'track': { const t = b.tr[m.e]; t.len = m.v.len; t.mute = m.v.mute; t.steps = m.v.steps; break; }
      case 'met': this.met = m.v; break;
      case 'rec': this.record(m.v, m.bars | 0); break;
    }
  }
  flush() { if (this.rl && this.rn) { const l = this.rl.slice(0, this.rn), r = this.rr.slice(0, this.rn); this.post({ t: 'rec', l, r }, [l.buffer, r.buffer]); } this.rl = null; }
  clock(n) { // free-running beats, used whenever the pattern is not playing
    while (this.run && this.nb < n) {
      const off = Math.round(this.nb);
      if (this.wait && this.left <= 0) { this.go(off); this.beat = 0; }
      if (this.pend && !this.wait && this.beat === 0) { this.pend = false; this.run = false; this.box.start(); this.box.t = -off; return; } // the pattern takes over the beat from here
      this.tick(off, this.beat === 0, this.wait ? this.left : 0); if (this.wait) this.left--; this.beat = (this.beat + 1) % 4; this.nb += this.beatLen();
    }
    if (this.run) this.nb -= n;
  }
  process(l, r) {
    const n = l.length; if (!this.box.play) this.clock(n);
    this.box.process(l, r, n);
    if (this.rec) {
      let o = 0; if (this.skip > 0) { o = Math.min(n, this.skip); this.skip -= o; }
      while (o < n) {
        if (!this.rl) { this.rl = new Float32Array(8192); this.rr = new Float32Array(8192); this.rn = 0; }
        const k = Math.min(n - o, 8192 - this.rn); this.rl.set(l.subarray(o, o + k), this.rn); this.rr.set(r.subarray(o, o + k), this.rn); this.rn += k; o += k; if (this.rn >= 8192) this.flush();
      }
    }
    if (this.ck.length || this.ce > 1e-4) for (let i = 0; i < n; i++) {
      if (this.ck.length && this.ck[0].t <= i) { const c = this.ck.shift(); this.ce = c.a ? 0.5 : 0.32; this.cp = 0; this.cf = (c.a ? 1760 : 1175) / this.fs; }
      if (this.ce > 1e-4) { const y = Math.sin(TAU * this.cp) * this.ce; this.cp += this.cf; this.ce *= this.cd; l[i] = clamp(l[i] + y, -1, 1); if (r !== l) r[i] = clamp(r[i] + y, -1, 1); }
    }
    for (const c of this.ck) c.t -= n;
    this.c += n;
    if (this.c > this.fs / 45) {
      this.c = 0; const e = this.box.e;
      this.post({ t: 'vis', p: e.map(x => x.peak), s: [e[0].pr, e[0].u, e[0].click], v: [e[1].pos, e[1].v, e[1].prog], r: [e[2].st, e[2].con], a: [e[3].md, e[3].env], l: [e[4].st, e[4].pos / e[4].a, e[4].torn], m: [e[5].tp, e[5].tv, e[5].fl, ...e[5].g.map(g => g.on)], i: this.box.tr.map(t => t.i) });
      e[0].click = 0;
    }
  }
}

const API = { ENGINES, Box, Host, LAT, makeEngine, renderHit, _: { Mode, Limiter, friction, LM, Half, bandF }, NP, NS, VARY, DRIVE, LEVEL };
if (typeof module !== 'undefined' && module.exports) module.exports = API; else root.THORAX = API;

if (typeof AudioWorkletProcessor !== 'undefined') {
  registerProcessor('thorax', class extends AudioWorkletProcessor {
    constructor() { super(); this.h = new Host(sampleRate, (m, tr) => this.port.postMessage(m, tr || [])); this.port.onmessage = e => this.h.msg(e.data); this.z = null; }
    process(_, out) { const l = out[0][0]; this.h.process(l, out[0][1] || (this.z = this.z || new Float32Array(l.length))); return true; }
  });
}
})(typeof globalThis !== 'undefined' ? globalThis : this);
