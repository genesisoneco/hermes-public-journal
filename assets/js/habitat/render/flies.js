// Fireflies: one small light per other person watching, in their presence
// colour, drifting up under the ceiling. When someone pokes, pets or waves,
// their firefly darts down to her and back, so you can see who's who.
// Purely client-side, from the presence list the server already sends.
import { P } from "./room.js";

const MAX = 12;
const R = Math.random;
const DART_IN = 0.9, DART_HOLD = 0.35, DART_OUT = 1.3; // seconds

export class Flies {
  constructor() { this.list = []; this.emit = null; }

  // colours = everyone else watching (may repeat). Fireflies fade in and out
  // one by one to match.
  sync(colours) {
    const want = colours.slice(0, MAX), have = this.list.filter((f) => !f.out);
    const left = want.slice();
    for (const f of have) { const k = left.indexOf(f.col); if (k >= 0) left.splice(k, 1); else f.out = true; }
    for (const col of left) this.list.push(this.make(col, false));
  }
  make(col, visiting) {
    return {
      col, a: 0, out: false, visiting,
      bi: 1.5 + R() * 7, bj: 1.5 + R() * 7, bz: 130 + R() * 60, // home in the air
      ph: R() * 6.28, sp: 0.5 + R() * 0.5, dart: null,
    };
  }

  // A gesture by colour `col`: that firefly dives to her; an unknown colour
  // (someone with no socket, e.g. an agent via the HTTP API) visits from the door.
  dart(col, calm) {
    if (calm) return;
    let f = this.list.find((x) => x.col === col && !x.out && !x.dart);
    if (!f) { f = this.make(col, true); f.bi = 9.4; f.bj = 7; f.bz = 60; this.list.push(f); }
    f.dart = { t: 0, from: null };
  }

  pos(f, t, calm) {
    const k = calm ? 0 : 1, w = t * f.sp + f.ph;
    return { i: f.bi + Math.sin(w * 0.7) * 0.9 * k, j: f.bj + Math.cos(w * 0.53) * 0.9 * k, z: f.bz + Math.sin(w * 1.3) * 18 * k };
  }

  update(dt, t, her, calm) {
    for (let n = this.list.length - 1; n >= 0; n--) {
      const f = this.list[n];
      const target = f.out ? 0 : 1;
      f.a += (target - f.a) * Math.min(1, dt * 1.5);
      if (f.out && f.a < 0.02) { this.list.splice(n, 1); continue; }
      const home = this.pos(f, t, calm);
      let p = home;
      if (f.dart && her) {
        const d = f.dart; d.t += dt;
        if (!d.from) d.from = home;
        const to = { i: her.i + 0.25, j: her.j - 0.2, z: 118 };
        if (d.t < DART_IN) p = arc(d.from, to, ease(d.t / DART_IN), 60);
        else if (d.t < DART_IN + DART_HOLD) {
          p = to;
          if (!d.hit) { d.hit = true; if (this.emit) this.emit(...P(to.i, to.j, to.z)); }
        } else if (d.t < DART_IN + DART_HOLD + DART_OUT) p = arc(to, home, ease((d.t - DART_IN - DART_HOLD) / DART_OUT), 40);
        else { f.dart = null; if (f.visiting) f.out = true; }
      }
      f.p = p;
    }
  }

  draw(c, t, calm) {
    if (!this.list.length) return;
    c.save(); c.globalCompositeOperation = "lighter";
    for (const f of this.list) {
      if (!f.p) continue;
      const [x, y] = P(f.p.i, f.p.j, f.p.z), [fx, fy] = P(f.p.i, f.p.j, 0);
      const pulse = calm ? 0.9 : 0.7 + 0.3 * Math.sin(t * 2.6 + f.ph * 3);
      const a = f.a * pulse, r = f.dart ? 34 : 26;
      // A faint pool of its light on the floor below, so it reads as in the room.
      const lift = Math.max(0, Math.min(1, 1 - f.p.z / 260));
      const fg = c.createRadialGradient(fx, fy, 0, fx, fy, 30);
      fg.addColorStop(0, hexA(f.col, (0.10 + 0.14 * lift) * a)); fg.addColorStop(1, hexA(f.col, 0));
      c.fillStyle = fg; c.beginPath(); c.ellipse(fx, fy, 30, 12, 0, 0, 7); c.fill();
      // Halo, coloured body, hot white core.
      const g = c.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, hexA(f.col, 0.9 * a)); g.addColorStop(0.22, hexA(f.col, 0.45 * a)); g.addColorStop(0.55, hexA(f.col, 0.12 * a)); g.addColorStop(1, hexA(f.col, 0));
      c.fillStyle = g; c.beginPath(); c.arc(x, y, r, 0, 7); c.fill();
      c.fillStyle = hexA(f.col, a); c.beginPath(); c.arc(x, y, 4, 0, 7); c.fill();
      c.fillStyle = `rgba(255,255,255,${0.95 * a})`; c.beginPath(); c.arc(x, y, 2.2, 0, 7); c.fill();
    }
    c.restore();
  }
}

const ease = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));
function arc(a, b, u, lift) {
  return { i: a.i + (b.i - a.i) * u, j: a.j + (b.j - a.j) * u, z: a.z + (b.z - a.z) * u + Math.sin(Math.PI * u) * lift };
}
function hexA(hex, a) {
  const n = parseInt(String(hex).slice(1, 7), 16);
  if (!(n >= 0)) return `rgba(255,240,200,${a})`;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
