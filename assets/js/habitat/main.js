// Trinity's Live Habitat — client engine entry. habitat-boot.js imports this
// lazily and calls mount(el, {mode, api, base}). See docs/habitat/CONTRACT.md.
import { readFlags, makeClock, h } from "./util/flags.js";
import { sim } from "./util/sim.js";
import { Scene } from "./render/scene.js";
import { seasonOf, fmtPostDate, POLAROID_PX } from "./render/room.js";
import { loadAtlas } from "./render/loader.js";
import { Director } from "./net/sync.js";
import { Offline } from "./net/offline.js";
import { Socket } from "./net/socket.js";
import { endpoints, gestureMsg } from "./net/protocol.js";
import { Hud } from "./ui/hud.js";
import { Bubbles } from "./ui/bubbles.js";
import { Sound } from "./ui/sound.js";
import { bindInput } from "./ui/input.js";
import { bindTray } from "./ui/tray.js";
import { bindControls } from "./ui/controls.js";
import { SKILLS } from "./sim/rules.js";

const PAST = { write_journal: "wrote today's entry", code: "tinkered with code", read_archive: "re-read old entries", research_scan: "scanned the news", tend_plants: "tended her plants", stargaze: "watched the stars", dance: "danced", listen_music: "listened to music", make_tea: "made tea", tidy_up: "tidied up", repair: "fixed something", think: "sat and thought", wander: "wandered around", hover_practice: "practised hovering", teleport_practice: "practised teleporting", play_ball: "played with a ball", charge: "recharged at her dock", sleep: "fell asleep", away: "stepped out" };
const VERB = { poke: "poked her", pet: "petted her", tickle: "tickled her", wave: "waved", push: "gave her a push", feed: "fed her", toss: "tossed her something" };

// data-archive is fixed 8-char records from Jekyll: "YYMM" + the first four
// letters of that entry's mood, oldest first. Null when the attribute is
// missing or malformed, which leaves the shelf on its decorative books.
function parseArchive(s) {
  if (typeof s !== "string" || s.length < 8) return null;
  const out = [];
  for (let k = 0; k + 8 <= s.length; k += 8) out.push({ ym: s.slice(k, k + 4), m: s.slice(k + 4, k + 8) });
  return out.length ? out : null;
}

// data-recent: the newest posts as JSON [{t, u, d, m, i}] (title, url, date,
// mood, cover image), newest first. Null when missing or malformed.
function parseRecent(s) {
  try {
    const a = JSON.parse(s || "null");
    const ok = Array.isArray(a) ? a.filter((p) => p && typeof p.t === "string" && typeof p.u === "string" && /^\//.test(p.u)).slice(0, 4) : [];
    return ok.length ? ok : null;
  } catch (e) { return null; }
}
// A centre-cropped thumbnail for a polaroid, drawn small once so the room bake
// never scales a full-size cover. Two steps down keeps it from aliasing.
function polaroidThumb(img) {
  const [tw, th] = POLAROID_PX, W = img.naturalWidth, H = img.naturalHeight, r = tw / th;
  if (!W || !H) return null;
  let sw = W, sh = W / r; if (sh > H) { sh = H; sw = H * r; }
  const mid = document.createElement("canvas"); mid.width = tw * 4; mid.height = th * 4;
  const m = mid.getContext("2d"); m.imageSmoothingQuality = "high";
  m.drawImage(img, (W - sw) / 2, (H - sh) / 2, sw, sh, 0, 0, mid.width, mid.height);
  const out = document.createElement("canvas"); out.width = tw; out.height = th;
  const o = out.getContext("2d"); o.imageSmoothingQuality = "high"; o.drawImage(mid, 0, 0, tw, th);
  return out;
}

// How many sub-agents are at the rig: her own work decides it, plus one when
// the room is busy. None while she is asleep or on the dock charging.
const AGENTS_BY_ACTIVITY = { code: 3, research_scan: 2, repair: 2, write_journal: 1, read_archive: 1 };
function agentsFor(director, resting) {
  if (resting) return 0;
  const w = director.world;
  let n = (w && AGENTS_BY_ACTIVITY[w.activity]) || 0;
  if (n && director.presence && director.presence.n > 3) n++;
  return Math.min(5, n);
}

export async function mount(el, opts = {}) {
  const mode = opts.mode || el.dataset.mode || "embed";
  const base = opts.base || el.dataset.base || "/assets/";
  const archive = parseArchive(el.dataset.archive);
  const recent = parseRecent(el.dataset.recent);
  const flags = readFlags();
  const clock = makeClock(flags);
  const mq = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)");
  const reduced = !!(mq && mq.matches);
  let myColor = null; // our presence colour (hello.you), so our own firefly isn't drawn
  const smT = [];
  let extT = 0, raf = 0, last = performance.now(), dirty = true, visible = true, hudT = 0, running = false, ready = false;

  // --- DOM ----------------------------------------------------------------
  const stage = el.querySelector("[data-hab-stage]") || el.appendChild(h("div.habitat__stage", { "data-hab-stage": "" }));
  const cv = h("canvas.habitat__canvas", { "aria-hidden": "true" });
  stage.prepend(cv);
  stage.tabIndex = 0;
  stage.setAttribute("role", "group");
  stage.setAttribute("aria-roledescription", "interactive room");
  stage.setAttribute("aria-label", "Trinity's room. Keys: P poke, T tickle, H pet, W wave, S or arrow keys push.");
  const sound = new Sound();
  const hud = new Hud(el, stage, mode, sound);
  const bubbles = new Bubbles(stage);

  const director = new Director(sim, clock);
  // Item art shared by the tray buttons and the room (assets/habitat/icons, same ?v stamp as the page).
  const icons = base + "habitat/icons/", iconV = el.dataset.v ? "?v=" + el.dataset.v : "";
  const scene = new Scene(cv, { mode, reduced, icon: (name) => icons + name + ".webp" + iconV });
  scene.setDiary(recent);
  // A tap on the monitor or a polaroid shows the post as a link chip; tapping
  // the chip opens it (a stray tap never navigates away).
  const chip = h("a.habitat-chip", { href: "#", hidden: true });
  stage.append(chip);
  let chipT = 0;
  const hideChip = () => { clearTimeout(chipT); chip.classList.remove("is-on"); chipT = setTimeout(() => { chip.hidden = true; }, 200); };
  const showChip = (post, p) => {
    clearTimeout(chipT);
    chip.href = post.u; chip.replaceChildren(
      h("span.habitat-chip__kicker", { text: fmtPostDate(post.d) || "journal" }),
      h("span.habitat-chip__title", { text: post.t }),
      h("span.habitat-chip__go", { "aria-hidden": "true", text: "\u2192" }));
    chip.setAttribute("aria-label", `Read "${post.t}"`);
    chip.hidden = false; chip.style.left = "0px"; chip.style.top = "0px";
    const W = stage.clientWidth, H = stage.clientHeight, w = chip.offsetWidth, hh = chip.offsetHeight;
    chip.style.left = Math.round(Math.max(8, Math.min(W - w - 8, p.x - w / 2))) + "px";
    const top0 = Math.min(56, H - hh - 8); // below the HUD pills
    chip.style.top = Math.round(Math.max(top0, p.y + 16 + hh > H - 8 ? p.y - hh - 16 : p.y + 16)) + "px";
    requestAnimationFrame(() => chip.classList.add("is-on"));
    chipT = setTimeout(hideChip, 6000);
  };
  scene.resize();

  loadAtlas(base, Math.min(2, window.devicePixelRatio || 1), () => { dirty = true; }, { reduced, spriteScale: () => scene.spriteScale() }).then((a) => {
    if (!a) return;
    scene.setAtlas(a); hud.setAtlas(a); dirty = true;
    el.classList.add("has-atlas");
  });

  // --- networking ---------------------------------------------------------
  let offline = null, socket = null, fallbackT = 0, closeT = 0;
  const startOffline = () => {
    if (offline) return;
    offline = new Offline(sim, director, clock, flags); offline.start();
    el.dataset.net = "offline"; dirty = true;
  };
  const stopOffline = () => { if (offline) { offline.stop(); offline = null; } };
  if (flags.net === "offline") queueMicrotask(startOffline); // after listeners are wired
  else {
    const ep = endpoints(opts.api || el.dataset.api);
    socket = new Socket(ep.ws, (m) => {
      if (m.t === "hello") { if (!clock.frozen && m.now) clock.setOffset(m.now - Date.now()); if (m.you && m.you.color) myColor = m.you.color; return; }
      if (m.t === "snap") { stopOffline(); director.mode = "live"; el.dataset.net = "live"; clearTimeout(fallbackT); }
      if (director.mode === "live") director.handle(m);
      dirty = true;
    }, (st) => {
      // Arm once per outage: re-arming on every failed retry pushed solo view out to ~8 s.
      if (st === "open") { clearTimeout(closeT); closeT = 0; }
      if (st === "closed" && !offline && !closeT) closeT = setTimeout(() => { closeT = 0; if (!socket.open) startOffline(); }, 3000);
    });
    socket.connect();
    fallbackT = setTimeout(() => { if (director.mode !== "live") startOffline(); }, 4000);
  }
  // Periodically try the live world again while we're in solo view.
  const retryT = setInterval(() => { if (offline && socket && !socket.open) socket.connect(); }, 60e3);

  // --- events → bubbles / fx / ticker / sound -----------------------------
  director.on("say", (s) => { bubbles.show(s.text, s.style, s.ttl); dirty = true; });
  director.on("fx", (f) => { scene.fx(f.fx, f.at); });
  director.on("state", () => { dirty = true; });
  director.on("err", (e) => { if (e.code === "rate_limited") hud.tick("easy — she needs a second"); if (e.code === "shielded") hud.tick("her shield is up"); });
  director.on("rx", (m) => hud.tick(m.e));
  // Room log: every plan she starts, seeded with the last few on arrival.
  const kfmt = (ms) => { const p = sim.clock.kstParts(ms); return String(p.h).padStart(2, "0") + ":" + String(p.mi).padStart(2, "0"); };
  hud.fmt = kfmt; hud.now = clock.now;
  const seen = new Set();
  const logPlan = (p) => { if (!p || seen.has(p.id + ":" + p.started_at)) return; seen.add(p.id + ":" + p.started_at); hud.log(p.started_at, p.activity === "level_up" ? `levelled up: ${sim.reactions.skillLabel(p.skill)} Lv${p.level}` : PAST[p.activity] || p.status); };
  director.on("plan", ({ plan, fresh }) => {
    if (plan.activity === "level_up" && !fresh) { hud.tick(`learned: ${sim.reactions.skillLabel(plan.skill)} Lv${plan.level}`, plan.started_at); sound.play("level"); for (const u of plan.unlocks || []) if (/^item:/.test(u)) hud.tick("new in her room: " + u.slice(5).replace(/_/g, " "), plan.started_at); }
    logPlan(plan);
    if (fresh && hud.logEl) { // backfill from the deterministic day plan
      let t = plan.started_at - 1, got = 0, lastAct = plan.activity;
      for (let k = 0; k < 24 && got < 6 && t > 0; k++) {
        let prev; try { prev = sim.schedule.planAt(t, null).plan; } catch (e) { break; }
        if (prev.ends_at - prev.started_at >= 60e3 && prev.activity !== lastAct) { logPlan(prev); got++; lastAct = prev.activity; }
        t = prev.started_at - 1;
      }
      for (const e of director.recent || []) if (e.data && e.data.gesture) hud.log(e.at, `someone ${VERB[e.data.gesture] || e.data.gesture}`);
    }
  });
  director.on("ev", (m) => {
    const who = m.mine || m.by === "you" ? "you" : "someone";
    const d = m.data || {};
    let text = "";
    if (m.kind === "level_up") { text = `learned: ${(SKILLS[d.skill] || {}).label || d.skill} Lv${d.level}`; sound.play("level"); scene.fx("fx_burst_pink"); }
    else if (m.kind === "unlock") text = `new in her room: ${[].concat(d.unlocks || d.items || d.item || []).map((u) => String(u).replace(/^\w+:/, "")).join(", ").replace(/_/g, " ")}`;
    else if (m.kind === "brief") text = d.post_title ? `new entry: ${d.post_title}` : "she wrote today's entry";
    else if (m.kind === "item_arrived") text = `something arrived: ${String(d.item || "").replace(/_/g, " ")}`;
    else if (m.kind === "shield") text = "shield up!";
    else if (m.kind === "teleport") text = "she teleported somewhere calmer";
    else if (m.kind === "fed") text = `${who} fed her a ${d.item || "snack"}`;
    else if (d.gesture && VERB[d.gesture]) text = `${who} ${VERB[d.gesture]}`;
    if (!m.mine && who !== "you" && d.gesture === "toss" && d.item && d.i != null) {
      // Someone else's throw: watch it fall; a dropped one then stays on the floor (data.floor_item).
      const fi = d.floor_item;
      scene.addItem({ item: d.item, i: fi ? fi.i : d.i, j: fi ? fi.j : d.j, z: 260, life: fi ? 3 : 6 });
    }
    // Their firefly dives to her, so you can tell who did what.
    if (!m.mine && who !== "you" && d.gesture && m.by && m.by !== myColor) scene.flies.dart(m.by, reduced);
    if (text) hud.tick(text, m.at);
  });

  // --- gestures -----------------------------------------------------------
  let lastG = 0, liftT = null, lift = null;
  const rng = sim.rng.mulberry32((flags.seed ?? Date.now()) >>> 0);
  const enabled = () => !!director.plan;
  function gesture(k, payload = {}, opt = {}) {
    const now = performance.now();
    if ((!opt.force && now - lastG < 220) || !enabled()) return;
    lastG = now;
    sound.play(k === "poke" && director.world && director.world.crowd && director.world.crowd.annoyance > 0.6 ? "angry" : k);
    if (director.mode === "live" && socket && socket.open) {
      const m = gestureMsg(k, payload);
      director.expect(m.nonce); socket.send(m);
      const sh = director.interrupt;
      if (!(sh && sh.kind === "shield" && clock.now() < sh.untilMs)) try { // predict locally so our own gesture reacts instantly
        const r = sim.reactions.selectReaction(director.world, k, payload, { nowMs: clock.now(), visitors: director.presence.n, brief: null, unlockedItems: (director.world && director.world.items) || [], pos: { i: director.last.i, j: director.last.j } }, rng);
        director.applyReaction(r, clock.now(), {});
      } catch (e) { /* server will tell us */ }
      hud.tick(`you ${VERB[k] || k}`);
    } else if (offline) offline.gesture(k, payload);
    dirty = true;
  }
  const push = (vi, vj) => {
    if (vi == null) { const a = Math.random() * Math.PI * 2; vi = Math.cos(a) * 0.5; vj = Math.sin(a) * 0.5; }
    gesture("push", { vi, vj, vz: 0.45 });
  };
  const give = (item, pos, onHer) => {
    const a = scene.actor, feed = item === "carrot" || item === "battery";
    const at = pos || { i: a.i + 0.9, j: a.j + 0.4 };
    if (feed) { scene.addItem({ item, i: at.i, j: at.j, z: 140, to: { i: a.i, j: a.j }, life: 1.4 }); gesture("feed", { item }); }
    else { const t = onHer || !pos ? { i: a.i + 0.55, j: a.j - 0.25 } : at; scene.addItem({ item, i: t.i, j: t.j, z: 280 }); gesture("toss", { item, i: t.i, j: t.j }); }
  };
  const api = {
    enabled, iso: sim.iso, gesture, give,
    floorTap: (p) => {
      if (scene.hitPet(p.x, p.y)) { scene.pet.boop(); sound.play("pop"); return; }
      const post = scene.hitPost(p.x, p.y);
      if (post) { showChip(post, p); sound.play("pop"); return; }
      if (!chip.hidden) hideChip();
      const d = scene.toDesign(p.x, p.y); scene.parts.emit("spark", d.x, d.y);
    },
    petStart: () => { gesture("pet"); scene.fx("fx_heart_small"); },
    petHearts: () => scene.fx("fx_heart_small"),
    petEnd: () => {},
    lift: (pos) => { liftT = pos; if (!lift) { lift = { ...director.last, z: 0 }; sound.play("pop"); } },
    release: ({ vi, vj, cancel }) => {
      const z = lift ? lift.z : 0; lift = null; liftT = null; director.override = null;
      if (cancel) return;
      gesture("push", { vi: vi / sim.physics.FLING.maxH, vj: vj / sim.physics.FLING.maxH, vz: 0.35, z });
      lastG = 0;
    },
    button: (k, b) => { if (k === "push") push(); else if (k === "feed" || k === "toss") give(b.dataset.item || "carrot"); else { gesture(k); if (k === "pet") scene.fx("fx_hearts"); } },
    push,
  };
  const unbind = bindInput(cv, scene, api);
  bindTray(el, stage, scene, api);
  const controls = bindControls(el, stage, api);

  // --- loop ---------------------------------------------------------------
  function frame(ts) {
    raf = 0;
    const dt = Math.min(0.05, Math.max(0, (ts - last) / 1000)); last = ts;
    const now = clock.now();
    const kst = sim.clock.kstParts(now), tod = sim.clock.todBucket(kst.h);
    if (el.dataset.tod !== tod) el.dataset.tod = tod; // CSS backdrop behind the diorama
    const brief = director.brief || null;
    const wx = (brief && brief.weather && brief.weather.code) || null;
    scene.setRoom(tod, (director.world && director.world.items) || [], archive,
      brief && brief.feed && brief.feed.items, seasonOf(kst.mo), wx);
    if (liftT) { // spring lag while she's held
      const k = 1 - Math.exp(-dt * 14);
      lift.i += (liftT.i - lift.i) * k; lift.j += (liftT.j - lift.j) * k; lift.z += (liftT.z - lift.z) * k;
      director.override = { ...lift };
    }
    const s = director.plan ? director.sample(now) : null;
    // atDesk: inside the desk zone's tile box, so the lamp warms when she works.
    const atDesk = !!s && Math.abs(s.i - 3.5) < 1.4 && Math.abs(s.j - 1.7) < 1.4;
    const resting = !!s && /charg|sleep/.test(s.anim);
    // What she is doing in place (not while walking there): lights up the prop she uses.
    const doing = s && !s.moving && director.plan ? { act: director.plan.activity, i: s.i, j: s.j } : null;
    // Everyone else watching (presence colours, minus one of ours) and the gifts on the floor.
    let watchers = [];
    if (director.mode === "live" && director.presence && director.presence.colors) {
      watchers = director.presence.colors.slice();
      const me = watchers.indexOf(myColor); if (me >= 0) watchers.splice(me, 1); else watchers.pop();
    }
    scene.render(now, dt, s, {
      kst, atDesk, charging: resting, doing, watchers, floor: director.mode === "live" ? director.floorAt(now) : null,
      energy: director.world ? director.world.energy : null,
      agents: agentsFor(director, resting),
      weather: wx,
    });
    const hp = scene.headPos(), css = scene.toCss(hp.x, hp.y);
    bubbles.place(css.x, css.y, scene.cssW, scene.cssH);
    if (ts - hudT > 250) { hudT = ts; hud.update({ world: director.world, status: director.status, presence: director.presence, mode: director.mode, sim }, { kst }); }
    if (!ready && director.plan) {
      ready = true; el.classList.add("is-ready"); controls.setEnabled(true);
      // Warm the lazy atlas pages once the room is up and idle (if nothing needed them sooner):
      // in-between frames for the everyday anims first, then trinity-ext, then its in-betweens.
      const warm = (name) => (window.requestIdleCallback || setTimeout)(() => scene.atlas && scene.atlas.need && scene.atlas.need(name));
      { scene.smoothArmed = true; smT.push(setTimeout(() => warm("trinity-smooth-core"), 1500), setTimeout(() => warm("trinity-smooth-ext"), 12000)); }
      extT = setTimeout(() => warm("trinity-ext"), 4000);
      if (recent) smT.push(setTimeout(() => (window.requestIdleCallback || setTimeout)(loadPhotos), 2500));
    }
    dirty = false;
    if (running) raf = requestAnimationFrame(frame);
  }
  // Covers for the polaroids: once, after the room is up, never on Save-Data or 2G.
  function loadPhotos() {
    const cn = navigator.connection;
    if (cn && (cn.saveData || /2g/.test(cn.effectiveType || ""))) return;
    Promise.all(recent.map((p) => (typeof p.i === "string" && /^\/[^?#]*\.(jpe?g|png|webp|svg)$/i.test(p.i) ? new Promise((res) => {
      const im = new Image(); im.decoding = "async";
      im.onload = () => { try { res(polaroidThumb(im)); } catch (e) { res(null); } };
      im.onerror = () => res(null); im.src = p.i;
    }) : null))).then((ph) => { if (ph.some(Boolean)) { scene.setPhotos(ph); dirty = true; } });
  }
  const kick = () => { if (!raf) { last = performance.now(); raf = requestAnimationFrame(frame); } };
  const setRunning = () => {
    const want = visible && !document.hidden;
    if (want === running) return;
    running = want;
    if (running) kick(); else if (raf) { cancelAnimationFrame(raf); raf = 0; }
  };
  const io = new IntersectionObserver((es) => { visible = es[es.length - 1].isIntersecting; setRunning(); }, { rootMargin: "100px" });
  io.observe(el);
  const onVis = () => setRunning();
  document.addEventListener("visibilitychange", onVis);
  const ro = new ResizeObserver(() => { const r = cv.getBoundingClientRect(); if (Math.round(r.width) !== scene.cssW || Math.round(r.height) !== scene.cssH) { scene.resize(); kick(); } });
  ro.observe(stage);
  controls.setEnabled(false);
  running = true; kick();

  // --- debug hooks (CONTRACT §5) -------------------------------------------
  const handle = {
    state: () => ({ mode: director.mode, status: director.status, plan: director.plan, world: director.world, interrupt: director.interrupt, atlas: !!scene.atlas }),
    anim: () => scene.actor.anim,
    pos: () => ({ i: scene.actor.i, j: scene.actor.j, z: scene.actor.z }),
    emit: (g, p) => (g === "feed" || g === "toss" ? give((p && p.item) || (g === "feed" ? "carrot" : "ball"), p && p.i != null ? p : null, true) : g === "push" && !p ? push() : gesture(g, p || {})),
    fps: () => Math.round(scene.fps),
    // Animation smoothing introspection (specs): smooth sequence in use, blend weight drawn last frame, playback rate.
    motion: () => ({ key: scene.actor.anim, smooth: scene.anim.useSmooth, blend: scene.lastBlend || 0, trans: !!scene.lastTrans, rate: scene.rate, src: director._src, dpr: scene.dpr, degraded: scene.degraded, slow: scene.slow, phase: scene.anim.phase, total: scene.anim.total, pages: Object.keys(scene.pages), cam: { x: scene.cam.x, y: scene.cam.y, zoom: scene.cam.zoom }, parts: scene.parts.live.length, reduced, bake: { ms: +(scene.bakeMs || 0).toFixed(1), n: scene.bakes || 0 } }),
    // The pet drone: tile position, hop height, how asleep, and its viewport px.
    // Viewport centres of the monitor and each polaroid, with the post they open.
    diary: () => { const r = cv.getBoundingClientRect(); return (scene.spots || []).map((sp) => { const q = sp.poly.map(([x, y]) => scene.toCss(x, y)); return { u: sp.post.u, x: r.left + q.reduce((a, v) => a + v.x, 0) / q.length, y: r.top + q.reduce((a, v) => a + v.y, 0) / q.length }; }); },
    photos: () => (scene.photos || []).filter(Boolean).length,
    pet: () => { const pt = scene.pet, c = pt.center(), p = scene.toCss(c.x, c.y), r = cv.getBoundingClientRect(); return { i: pt.i, j: pt.j, hop: pt.hop, asleep: pt.asleep, x: r.left + p.x, y: r.top + p.y }; },
    // Viewport px of Trinity's body centre (for pointer-driven tests).
    screen: () => { const p = scene.toCss(scene.actor.x, scene.actor.y - 45), r = cv.getBoundingClientRect(); return { x: r.left + p.x, y: r.top + p.y }; },
  };
  if (flags.debug || /^(localhost|127\.0\.0\.1)$/.test(location.hostname)) window.__habitat = handle;

  return {
    destroy() {
      cancelAnimationFrame(raf); running = false; io.disconnect(); ro.disconnect(); unbind();
      clearInterval(retryT); clearTimeout(fallbackT); clearTimeout(closeT); clearTimeout(extT); smT.forEach(clearTimeout);
      document.removeEventListener("visibilitychange", onVis);
      if (socket) socket.destroy(); stopOffline();
      cv.remove(); hud.el.remove(); bubbles.el.remove(); chip.remove(); clearTimeout(chipT);
    },
  };
}
