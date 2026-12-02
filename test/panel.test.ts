import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DOCS = join(dirname(fileURLToPath(import.meta.url)), "..", "docs");
const read = (p: string) => readFileSync(join(DOCS, p), "utf8");

// docs/lib/calc.js is a classic browser script: run it in a sandbox and use
// the functions it defines, exactly as the page does.
const calc: Record<string, any> = {};
runInNewContext(read("lib/calc.js"), calc);

// ---- The page itself ----

test("every inline script of the dashboard parses", () => {
  const html = read("index.html");
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(scripts.length >= 2);
  scripts.forEach((code, i) => assert.doesNotThrow(() => new Function(`return async () => {${code}\n}`), `script ${i}`));
});

test("the page loads lib/calc.js before using it, and the offline cache keeps it", () => {
  const html = read("index.html");
  assert.ok(html.indexOf('<script src="./lib/calc.js">') < html.indexOf("planCheck("));
  assert.match(read("sw.js"), /\.\/lib\/calc\.js/);
});

// ---- Pure helpers ----

test("heat: free up to 100 °F of temperature + dew point, then slower", () => {
  assert.equal(calc.heatCost({ tempC: 10, dewC: 5 }), 0);
  assert.equal(calc.heatCost(null), 0);
  const warm = calc.heatCost({ tempC: 26.1, dewC: 7.8 }); // 18/05/25
  const hot = calc.heatCost({ tempC: 32, dewC: 22 });
  assert.ok(warm > 0 && hot > warm && hot <= 12);
});

const EASY = { key: "easy", kind: "Suave", km: 5, steps: [{ kind: "run", end: { type: "distance", m: 5000 }, pace: { slow: 7.25, fast: 6.1 } }] };

test("an easy session run much faster than asked is flagged (30/11: 5.07 km at 5:44)", () => {
  const c = calc.planCheck(EASY, { distanceKm: 5.07, paceMinPerKm: 5.74 }, null);
  assert.equal(c.tone, "watch");
  assert.equal(c.short, "Más fuerte de lo pedido");
});

test("an easy session inside the range is done", () => {
  const c = calc.planCheck(EASY, { distanceKm: 5, paceMinPerKm: 6.5 }, null);
  assert.equal(c.tone, "good");
  assert.equal(c.short, "Cumplido");
});

test("too short is 'a medias'", () => {
  assert.equal(calc.planCheck(EASY, { distanceKm: 3, paceMinPerKm: 6.5 }, null).tone, "improve");
});

test("steps read as a short human summary", () => {
  assert.equal(calc.stepsText(EASY.steps), "Guiado: 5 km a 7:15–6:06");
  assert.match(calc.stepsText([{ kind: "repeat", times: 6, steps: [{ kind: "run", end: { type: "time", s: 60 } }, { kind: "recovery", end: { type: "time", s: 120 } }] }]), /6 × \(1' \+ 2' trote\)/);
});

test("changing the distance rescales a distance-only workout", () => {
  const out = calc.rescaleSteps(EASY.steps, 8);
  assert.equal(out[0].end.m, 8000);
  assert.equal(out[0].pace, EASY.steps[0].pace);
});

test("incomplete nights: only what the sync flagged, never a poor night with data", () => {
  assert.equal(calc.isIncompleteNight({ sleep_incomplete: 1 }), true); // today's row
  assert.equal(calc.isIncompleteNight({ incomplete: true }), true); // history / archive rows
  assert.equal(calc.isIncompleteNight({ sleep_duration_s: 19500, sleep_rem_s: 0, sleep_incomplete: 0 }), false); // 30/11→1/12
  assert.equal(calc.isIncompleteNight(null), false);
});

// ---- The published data the page reads ----

test("snapshot.json has what the page needs, with sane values", () => {
  const s = JSON.parse(read("data/snapshot.json"));
  for (const k of ["generatedAt", "totals", "trainingLoad", "activities", "wellness"]) assert.ok(k in s, k);
  assert.ok(!Number.isNaN(Date.parse(s.generatedAt)));
  for (const a of s.activities) {
    assert.ok(a.durationMin == null || a.durationMin >= 2, `accidental start ${a.id}`);
    assert.ok(a.paceMinPerKm == null || (a.paceMinPerKm > 2 && a.paceMinPerKm < 30), `pace ${a.id}`);
    assert.ok(a.tss == null || (a.tss >= 0 && a.tss < 1000), `load ${a.id}`);
  }
  const dates = s.wellness.history.map((h: { date: string }) => h.date);
  assert.deepEqual(dates, [...dates].sort());
});

test("wellness.json keeps one entry per finished day, in order", () => {
  if (!existsSync(join(DOCS, "data/wellness.json"))) return;
  const days = Object.keys(JSON.parse(read("data/wellness.json")).days);
  assert.deepEqual(days, [...days].sort());
  assert.ok(days.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)));
});

test("every cached run detail is valid JSON", () => {
  for (const f of readdirSync(join(DOCS, "data/details"))) assert.doesNotThrow(() => JSON.parse(read(`data/details/${f}`)), f);
});

test("every factor of today's score has its own reason in the headline", () => {
  // Renaming a factor without its headline reason silently fell back to a
  // generic "Tu recuperación no está al 100%" (happened with "HRV").
  const html = read("index.html");
  const labels = new Set([...html.matchAll(/factors\.push\(\{ label: "([^"]+)"/g)].map((m) => m[1]));
  const why = html.match(/const WHY = \{([\s\S]*?)\};/)![1];
  const keys = new Set([...why.matchAll(/"([^"]+)":/g)].map((m) => m[1]));
  assert.ok(labels.size >= 5);
  for (const l of labels) assert.ok(keys.has(l), `no headline reason for "${l}"`);
});
