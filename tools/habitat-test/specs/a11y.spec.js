// a11y: axe on the habitat region, calm reduced motion, aria-live status.
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { hab, kst, waitReady } from "./helpers.js";

for (const path of ["/", "/live/"]) for (const theme of ["dark", "light"]) {
  test(`axe: no serious/critical in habitat ${path} ${theme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.goto(hab(path, { clock: kst("14:10") }));
    await waitReady(page); await page.waitForTimeout(800);
    const res = await new AxeBuilder({ page }).include("[data-habitat]").analyze();
    const bad = res.violations.filter((v) => ["serious", "critical"].includes(v.impact));
    const all = res.violations.map((v) => `${v.impact}:${v.id}(${v.nodes.length}) ${v.nodes.slice(0, 2).map((n) => n.target.join(" ")).join(" | ")}`);
    test.info().annotations.push({ type: "axe", description: all.join(" ; ") || "clean" });
    expect(bad.map((v) => v.id)).toEqual([]);
  });
}

// Reduced motion is "calm", not frozen: she keeps walking and animating, but the
// camera holds still and there are no particles, squash/stretch or lean.
test("reduced motion: she still moves, the camera holds still, no particles", async ({ page }) => {
  test.setTimeout(90_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => {
    const raf = window.requestAnimationFrame.bind(window);
    window.__rafN = 0;
    window.requestAnimationFrame = (cb) => { window.__rafN++; return raf(cb); };
  });
  await page.goto(hab("/", { clock: kst("09:57:44") })); // a stretch where she walks between spots
  await waitReady(page);
  await page.locator("[data-habitat]").scrollIntoViewIfNeeded();
  await page.waitForTimeout(800);
  // Measure across a real walk: wait for one to begin (her plan decides when).
  await page.waitForFunction(() => /^walk/.test(window.__habitat.anim()), null, { timeout: 40_000, polling: "raf" });
  const r = await page.evaluate(() => new Promise((res) => {
    const H = window.__habitat, n0 = window.__rafN, p0 = H.pos(), m0 = H.motion();
    let moved = 0, camDrift = 0, parts = 0, prev = p0;
    const t0 = performance.now();
    const f = (t) => {
      const p = H.pos(), m = H.motion();
      moved += Math.hypot(p.i - prev.i, p.j - prev.j); prev = p;
      camDrift = Math.max(camDrift, Math.abs(m.cam.x - m0.cam.x), Math.abs(m.cam.y - m0.cam.y));
      parts = Math.max(parts, m.parts);
      if (t - t0 < 6000) requestAnimationFrame(f); else res({ frames: window.__rafN - n0, moved, camDrift, parts, reduced: m.reduced });
    };
    requestAnimationFrame(f);
  }));
  test.info().annotations.push({ type: "calm", description: JSON.stringify(r) });
  expect(r.reduced).toBe(true);
  expect(r.frames).toBeGreaterThan(60);      // a real animation loop, not a 4 s slideshow
  expect(r.moved).toBeGreaterThan(0.3);      // she walked (tiles travelled in 6 s)
  expect(r.camDrift).toBeLessThan(0.01);     // the camera never moved
  expect(r.parts).toBe(0);                   // no particles
  // Still interactive.
  await page.click(".habitat-btn[data-gesture=wave]");
  await expect.poll(() => page.evaluate(() => window.__habitat.state().interrupt?.gesture)).toBe("wave");
  expect(await page.evaluate(() => window.__habitat.motion().parts)).toBe(0);
});

test("aria-live status reflects her activity and updates", async ({ page }) => {
  await page.goto(hab("/live/", { clock: kst("18:20") }));
  await waitReady(page);
  const live = page.locator("[data-hab-live]");
  await expect(live).toHaveAttribute("aria-live", "polite");
  await expect(live).toHaveText(/^Trinity: .+/);
  const before = await live.textContent();
  await page.click(".habitat-btn[data-gesture=push]");
  await expect.poll(() => live.textContent(), { timeout: 3000 }).not.toBe(before);
  test.info().annotations.push({ type: "live", description: `${before} → ${await live.textContent()}` });
  // Canvas is aria-hidden; the stage is a focusable, labelled group.
  await expect(page.locator(".habitat__canvas")).toHaveAttribute("aria-hidden", "true");
  await expect(page.locator("[data-hab-stage]")).toHaveAttribute("tabindex", "0");
  await expect(page.locator("[data-hab-stage]")).toHaveAttribute("aria-label", /Keys/);
});
