// Bit: a tiny hover-drone that shares the room with her. Cosmetic and local:
// each viewer's Bit roams on its own and the simulation never sees it.
// It wanders, tags along after Trinity, dozes by the pod while she sleeps,
// joins in when she dances, and hops when tapped.
import { P } from "./room.js";
import { buildGrid, blockedAt } from "../sim/grid.js";

const SPEED = 0.9;            // tiles/s cruising
const HOVER = 18;             // design px above the floor
const DOCK = { i: 3.2, j: 8.7 }; // beside the charging pod
const R = Math.random;

export class Pet {
  constructor() {
    this.i = 7.0; this.j = 6.2; this.vi = 0; this.vj = 0; this.z = HOVER;
    this.target = null; this.wait = 1.5; this.look = 1; this.blink = 3;
    this.hop = 0; this.hv = 0; this.spin = 0; this.asleep = 0; this.zT = 2;
    this.gridKey = null; this.grid = null; this.emit = null;
  }

  clear(i, j) { return i > 0.5 && j > 0.5 && i < 9.3 && j < 9.4 && !blockedAt(this.grid, i, j); }
  lineClear(a, b) {
    const n = Math.ceil(Math.hypot(b.i - a.i, b.j - a.j) / 0.1);
    for (let k = 1; k <= n; k++) if (!this.clear(a.i + (b.i - a.i) * k / n, a.j + (b.j - a.j) * k / n)) return false;
    return true;
  }
  pick(her) {
    // Mostly wander; sometimes come and keep her company.
    for (let k = 0; k < 14; k++) {
      let p;
      if (her && R() < 0.4) { const a = R() * Math.PI * 2, d = 0.9 + R() * 0.5; p = { i: her.i + Math.cos(a) * d, j: her.j + Math.sin(a) * d }; }
      else p = { i: 0.8 + R() * 8.4, j: 0.8 + R() * 8.4 };
      if (!this.clear(p.i, p.j)) continue;
      if (her && Math.hypot(p.i - her.i, p.j - her.j) < 0.75) continue;
      if (Math.hypot(p.i - this.i, p.j - this.j) < 1) continue;
      if (this.lineClear(this, p)) return p;
    }
    return null;
  }

  boop() {
    if (this.hop > 0.5) return;
    this.hv = 170; this.asleep = 0; this.wait = Math.max(this.wait, 1.2);
    if (this.emit) this.emit("fx_sparkle_small", ...P(this.i, this.j, this.z + 20));
  }

  // her: { i, j, fam, resting } (Trinity), items: unlocked items.
  update(dt, her, items, calm) {
    const key = items.join(",");
    if (key !== this.gridKey) { this.gridKey = key; this.grid = buildGrid(items); }
    if (!this.clear(this.i, this.j)) { this.i = 7.0; this.j = 6.2; this.target = null; } // a new prop landed on it

    // Hop (tap) physics.
    if (this.hv || this.hop > 0) { this.hv -= 900 * dt; this.hop = Math.max(0, this.hop + this.hv * dt); if (this.hop === 0 && this.hv < 0) this.hv = 0; }
    this.blink -= dt; if (this.blink < -0.13) this.blink = 2 + R() * 4;

    const resting = her && her.resting;
    const dancing = her && her.fam === "dance" && Math.hypot(her.i - this.i, her.j - this.j) < 3;
    if (resting) this.target = DOCK;
    else if (this.target === DOCK) this.target = null;

    if (!this.target) {
      this.wait -= dt;
      if (this.wait <= 0 && !dancing) { this.target = this.pick(her); this.wait = this.target ? 0 : 1; }
    }

    // Steer toward the target, easing in and out; stay out of her way.
    let ai = 0, aj = 0;
    if (this.target) {
      const di = this.target.i - this.i, dj = this.target.j - this.j, d = Math.hypot(di, dj);
      if (d < 0.06) { this.target = this.target === DOCK ? DOCK : null; this.wait = 2 + R() * 5; this.vi *= 0.3; this.vj *= 0.3; }
      else { const sp = Math.min(SPEED, d * 1.4); ai = (di / d) * sp - this.vi; aj = (dj / d) * sp - this.vj; }
    } else { ai = -this.vi; aj = -this.vj; }
    if (her) {
      const di = this.i - her.i, dj = this.j - her.j, d = Math.hypot(di, dj);
      if (d < 0.6 && d > 1e-3) { ai += (di / d) * (0.6 - d) * 6; aj += (dj / d) * (0.6 - d) * 6; }
    }
    const k = Math.min(1, dt * 3);
    this.vi += ai * k; this.vj += aj * k;
    const ni = this.i + this.vi * dt, nj = this.j + this.vj * dt;
    // Blocked: slide along the obstacle's edge (props are boxes), else give up on this target.
    if (this.clear(ni, nj)) { this.i = ni; this.j = nj; }
    else if (this.clear(ni, this.j)) { this.i = ni; this.vj = 0; }
    else if (this.clear(this.i, nj)) { this.j = nj; this.vi = 0; }
    else { this.vi = this.vj = 0; if (this.target !== DOCK) { this.target = null; this.wait = 0.5; } }

    // Asleep at the dock while she sleeps: settles low and dims.
    const docked = resting && Math.hypot(this.i - DOCK.i, this.j - DOCK.j) < 0.15;
    this.asleep += ((docked ? 1 : 0) - this.asleep) * Math.min(1, dt * 1.5);
    if (docked && !calm) { this.zT -= dt; if (this.zT <= 0) { this.zT = 2.6; if (this.emit) this.emit("z", ...P(this.i, this.j, this.z + 18)); } }

    // Look where it's going, or at her when idle.
    const [sx] = P(this.i, this.j), mv = Math.hypot(this.vi, this.vj) > 0.15;
    const lx = mv ? (this.vi - this.vj) : her ? (her.i - her.j) - (this.i - this.j) : 0;
    if (Math.abs(lx) > 0.05) this.look += (Math.sign(lx) - this.look) * Math.min(1, dt * 6);
    this.sx = sx;

    if (dancing && !calm) this.spin += dt * 5; else this.spin *= Math.max(0, 1 - dt * 4);
    this.z = HOVER - 10 * this.asleep;
  }

  // Center of the body in design px (for hit tests).
  center(t) { const [x, y] = P(this.i, this.j, this.z + this.hop + 11); return { x, y }; }

  drawShadow(c) {
    const [x, y] = P(this.i, this.j, 0), k = 1 - Math.min(0.5, (this.z + this.hop) / 120);
    c.save(); c.globalAlpha = 0.38 * k;
    const g = c.createRadialGradient(x, y, 1, x, y, 15); g.addColorStop(0, "rgba(6,2,16,1)"); g.addColorStop(1, "rgba(6,2,16,0)");
    c.fillStyle = g; c.beginPath(); c.ellipse(x, y, 15 * k, 6 * k, 0, 0, Math.PI * 2); c.fill(); c.restore();
  }

  draw(c, t, calm, night) {
    const bob = calm ? 0 : Math.sin(t * 2.3) * 2.5 * (1 - this.asleep);
    const [x, y] = P(this.i, this.j, this.z + this.hop + bob);
    const tilt = calm ? 0 : Math.max(-0.25, Math.min(0.25, (this.vi - this.vj) * 0.18));
    const sq = Math.cos(this.spin) >= 0 ? 1 : -1, w = Math.max(0.15, Math.abs(Math.cos(this.spin)));
    c.save(); c.translate(x, y - 11); c.rotate(tilt); c.scale(w, 1);
    // Antenna with a glowing tip.
    c.strokeStyle = "#8f7ad6"; c.lineWidth = 1.6; c.beginPath(); c.moveTo(0, -10); c.quadraticCurveTo(2 * this.look, -17, 3 * this.look, -20); c.stroke();
    const glow = 0.55 + 0.45 * (calm ? 1 : Math.sin(t * 3.1)) * (1 - this.asleep * 0.7);
    c.save(); c.globalCompositeOperation = "lighter";
    const g = c.createRadialGradient(3 * this.look, -20, 0, 3 * this.look, -20, night ? 9 : 6);
    g.addColorStop(0, `rgba(255,143,200,${0.8 * glow})`); g.addColorStop(1, "rgba(255,143,200,0)");
    c.fillStyle = g; c.beginPath(); c.arc(3 * this.look, -20, night ? 9 : 6, 0, 7); c.fill(); c.restore();
    c.fillStyle = "#ff8fc8"; c.beginPath(); c.arc(3 * this.look, -20, 2.2, 0, 7); c.fill();
    // Side fins.
    c.fillStyle = "#7a64c4";
    for (const s of [-1, 1]) { c.beginPath(); c.ellipse(s * 13, 1, 3, 6, s * 0.35, 0, 7); c.fill(); }
    // Body.
    const bg = c.createLinearGradient(0, -11, 0, 11); bg.addColorStop(0, "#ece4ff"); bg.addColorStop(1, "#9a86dc");
    c.fillStyle = bg; c.beginPath(); c.ellipse(0, 0, 12, 11, 0, 0, 7); c.fill();
    c.strokeStyle = "rgba(60,36,110,.35)"; c.lineWidth = 1; c.stroke();
    // Visor + eyes (closed arcs while asleep, blink now and then).
    c.fillStyle = "#1c1236"; c.beginPath(); c.ellipse(1.5 * this.look * sq, -1, 8.5, 5, 0, 0, 7); c.fill();
    const ex = 2.6 * this.look * sq;
    c.fillStyle = "#8fe9f0"; c.strokeStyle = "#8fe9f0"; c.lineWidth = 1.4;
    for (const s of [-1, 1]) {
      const cx = ex + s * 3.4;
      if (this.asleep > 0.5) { c.beginPath(); c.arc(cx, -1.5, 1.8, 0.2, Math.PI - 0.2); c.stroke(); }
      else if (this.blink < 0) { c.fillRect(cx - 1.6, -1.4, 3.2, 1); }
      else { c.beginPath(); c.ellipse(cx, -1, 1.5, 2.1, 0, 0, 7); c.fill(); }
    }
    c.fillStyle = "rgba(255,255,255,.55)"; c.beginPath(); c.ellipse(-5, -7, 3, 1.6, -0.5, 0, 7); c.fill();
    c.restore();
  }
}
