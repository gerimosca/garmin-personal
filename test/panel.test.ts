import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSteps, toGarminSteps } from "../src/workouts/structured.js";
import { pmcFromDailyLoad, BIKE_TYPES } from "../src/analytics/trainingLoad.js";
import { checkWorkoutRequest } from "../src/workouts/request.js";
import { dateRange } from "../src/util/date.js";
import * as acorn from "acorn";
// @ts-ignore: plain JS helper
import { freeNames, blockDecls, hoistedVars } from "./lib/scope.mjs";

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

// ---- "Armar otro entrenamiento" ----

const BASE = { habit: 5.8, easy: { slow: 7.3, fast: 6.15 } };

test("paces are read as minutes:seconds per kilometre", () => {
  assert.equal(calc.parsePace("5:30"), 5.5);
  assert.equal(calc.parsePace("5.30"), 5.5);
  assert.equal(calc.parsePace("5,5"), 5.5);
  assert.equal(calc.parsePace("6"), 6);
  for (const bad of ["", "5:75", "1:00", "20:00", "rápido"]) assert.equal(calc.parsePace(bad), null, bad);
  assert.equal(calc.paceText(4 + 59.9 / 60), "5:00");
});

test("every kind of workout, with its starting values, passes the server's own validation", () => {
  assert.equal(calc.WORKOUT_TYPES.length, 7);
  for (const t of calc.WORKOUT_TYPES) {
    const r = calc.buildCustomWorkout({ type: t.key, ...calc.workoutDefaults(t.key, BASE.habit) }, BASE);
    assert.deepEqual([...r.problems], [], t.key);
    assert.ok(r.name && r.name.length <= 40 && r.how, t.key);
    const steps = parseSteps(JSON.stringify(r.steps)); // what push-workout.yml runs before Garmin
    assert.ok(toGarminSteps(steps).length >= 1, t.key);
    const { problems } = checkWorkoutRequest({ name: r.name, sport: r.sport, distanceMeters: Math.round(r.km * 1000), date: "2026-12-05", steps: JSON.stringify(r.steps) }, new Date("2026-12-04T10:00:00Z"));
    assert.deepEqual(problems, [], t.key);
    assert.ok(r.sport === "cycling" ? r.min > 0 : r.km > 0 && r.min > 0, t.key);
  }
});

// ---- Stationary bike ----

test("the bike types are the same in the dashboard and in the sync's training load", () => {
  assert.deepEqual([...calc.BIKE_TYPES], BIKE_TYPES);
  assert.ok(calc.isBike({ type: "indoor_cycling" }));
  assert.ok(!calc.isBike({ type: "running" }) && !calc.isBike({ type: "indoor_cardio" }));
});

test("a 45-minute bike session: 5 easy, 35 moderate, 5 easy, by time, no pace", () => {
  const s = calc.bikeSteps(45);
  assert.deepEqual([...s.map((x: any) => x.kind)], ["warmup", "run", "cooldown"]);
  assert.deepEqual([...s.map((x: any) => x.end.s)], [300, 2100, 300]);
  assert.ok(s.every((x: any) => !x.pace && x.end.type === "time"));
  assert.equal(calc.bikeStepsMinutes(s), 45);
  assert.equal(calc.stepsText(s, "cycling"), "Guiado: 5' suave · 35' moderado · 5' suave");
  assert.equal(calc.bikeSteps(15).length, 1); // too short for warm-up and cool-down
});

test("the bike session is checked by its minutes only", () => {
  assert.equal(calc.bikeCheck(45, { durationMin: 46, avgHr: 128 }).short, "Cumplido");
  assert.match(calc.bikeCheck(45, { durationMin: 46, avgHr: 128 }).text, /128 pulsaciones por minuto/);
  assert.equal(calc.bikeCheck(45, { durationMin: 25 }).tone, "improve");
});

test("a bike session counts once it reaches the minimum minutes", () => {
  assert.ok(calc.countsAsSession({ type: "running", durationMin: 10 }));
  assert.ok(calc.countsAsSession({ type: "indoor_cycling", durationMin: 15 }));
  assert.ok(!calc.countsAsSession({ type: "indoor_cycling", durationMin: 9 }));
  assert.ok(!calc.countsAsSession({ type: "walking", durationMin: 60 }));
});

// A 45-minute session: 5' easy, 35' with the heart rate rising, 5' easy.
const bikeStreams = (from: number, to: number) => Array.from({ length: 46 }, (_, i) => ({ t: i * 60, hr: i < 5 || i > 40 ? 110 : from + ((to - from) * (i - 5)) / 35 }));
const BIKE_A = { id: 1, type: "indoor_cycling", date: "2026-12-20 19:00:00", durationMin: 45, avgHr: 130, tss: 40 };
const BEFORE = [130, 131, 129, 132].map((hr, i) => ({ id: 10 + i, type: "indoor_cycling", date: `2026-12-1${i} 19:00:00`, durationMin: 45, avgHr: hr, tss: 40 }));

test("bike report: intensity from the zones, pulse against your other bikes", () => {
  const zones = [{ zone: 1, secs: 300 }, { zone: 2, secs: 1500 }, { zone: 3, secs: 900 }, { zone: 4, secs: 0 }, { zone: 5, secs: 0 }];
  const m = calc.analyzeBike(BIKE_A, { hrZones: zones, streams: bikeStreams(125, 128) }, BEFORE, (a: any) => a.tss, 45);
  assert.equal(m.intensity, "Suave");
  assert.equal(m.headline, "Bici suave de 45 minutos");
  assert.ok(m.findings.some(([k, t]: string[]) => k === "good" && /Plan:/.test(t)));
  assert.ok(m.findings.some(([, t]: string[]) => /en tu nivel habitual en bici \(131\)/.test(t)));
  assert.ok(m.findings.some(([k, t]: string[]) => k === "good" && /estable/.test(t)));
});

test("bike report: a rising pulse is cardiac drift; cadence only when the bike sends it", () => {
  const m = calc.analyzeBike({ ...BIKE_A, avgHr: 140 }, { hrZones: [], streams: bikeStreams(120, 150) }, BEFORE, (a: any) => a.tss, null);
  assert.ok(m.drift > 7);
  assert.ok(m.findings.some(([k, t]: string[]) => k === "improve" && /deriva cardíaca/.test(t)));
  assert.ok(m.findings.some(([k]: string[]) => k === "watch")); // 140 against a usual 131
  assert.equal(m.cadence, null);
  const withCad = calc.analyzeBike(BIKE_A, { streams: bikeStreams(125, 128).map((x) => ({ ...x, bikeCadence: 70 })) }, [], (a: any) => a.tss, null);
  assert.equal(withCad.cadence, 70);
  assert.ok(withCad.findings.some(([k, t]: string[]) => k === "improve" && /80 a 90/.test(t)));
});

test("the builder's bike: minutes and intensity, sent as cycling", () => {
  const r = calc.buildCustomWorkout({ type: "bici", min: "30", effort: "easy" }, BASE);
  assert.equal(r.sport, "cycling");
  assert.equal(r.name, "Bici suave 30 min");
  assert.equal(calc.bikeStepsMinutes(r.steps), 30);
  assert.match(r.steps[1].note, /^Suave/);
  assert.equal(calc.buildCustomWorkout({ type: "bici", min: "5" }, BASE).problems.length, 1);
});

test("pasadas: 6 x 400 m at 4:50 with 90 seconds walking, alerts 6 seconds either side", () => {
  const r = calc.buildCustomWorkout({ type: "pasadas", warmMin: "10", times: "6", workBy: "distance", workM: "400", pace: "4:50", recBy: "time", recS: "90", recWalk: true, coolMin: "0" }, BASE);
  assert.equal(r.name, "Pasadas 6x400 m a 4:50");
  assert.deepEqual([...r.steps.map((s: { kind: string }) => s.kind)], ["warmup", "repeat", "cooldown"]); // copied: the sandbox's arrays are from another realm
  const [run, rec] = r.steps[1].steps;
  assert.equal(r.steps[1].times, 6);
  assert.deepEqual({ ...run.end }, { type: "distance", m: 400 });
  assert.deepEqual({ ...run.pace }, { slow: 4.93, fast: 4.73 });
  assert.equal(rec.note, "Caminá");
  assert.match(calc.stepsText(r.steps), /6 × \(400 m a 4:56–4:44 \+ 90" caminando\)/);
  assert.equal(r.steps[2].end.type, "lap");
});

test("a free run ends when you press the lap button and has no estimate", () => {
  const r = calc.buildCustomWorkout({ type: "carrera", end: "lap", paceMode: "none" }, BASE);
  assert.equal(r.steps.length, 1);
  assert.equal(r.steps[0].end.type, "lap");
  assert.equal(r.km, null);
  assert.equal(r.name, "Carrera libre");
});

test("out-of-range choices are reported instead of sent", () => {
  const r = calc.buildCustomWorkout({ type: "pasadas", warmMin: "10", times: "50", workBy: "time", workS: "5", pace: "abc", recBy: "time", recS: "5", coolMin: "0" }, BASE);
  assert.equal(r.problems.length, 4); // repetitions, length, pace, recovery
  assert.equal(calc.buildCustomWorkout({ type: "ritmo", warmMin: 10, blockBy: "time", min: 20, pace: "", coolMin: 0 }, BASE).problems.length, 1);
});

// ---- Time formatting ----

test("seconds that round to 60 carry to the next minute", () => {
  assert.equal(calc.paceText(5.999), "6:00");
  assert.equal(calc.clockText(25.999), "26:00"); // a race prediction used to read "25:60"
  assert.equal(calc.clockText(112.12), "1:52:07");
  assert.equal(calc.hoursMinutesText(7 * 3600 + 59 * 60 + 50), "8h 00m");
  assert.equal(calc.paceText(null), "—");
});

// ---- Training load: the dashboard and the sync (Claude's numbers) agree ----

test("fitness, fatigue and form are the same in the dashboard and in the sync", () => {
  const loads: Record<string, number> = { "2026-10-01": 50, "2026-10-03": 80, "2026-10-04": 30, "2026-10-10": 120, "2026-10-20": 60 };
  const page = calc.pmcSeries(loads, "2026-10-01", "2026-10-25");
  const sync = pmcFromDailyLoad(new Map(Object.entries(loads)), dateRange("2026-10-01", "2026-10-25"));
  assert.equal(page.length, sync.length);
  page.forEach((p: any, i: number) => {
    assert.equal(p.date, sync[i].date);
    for (const k of ["ctl", "atl", "tsb"] as const) assert.ok(Math.abs(p[k] - sync[i][k]) < 1e-9, `${p.date} ${k}`);
  });
  // Form is how you arrive at the day: a run today doesn't change it.
  assert.equal(page[0].tsb, 0);
});

// ---- Today's score ----

const DAY = "2026-12-20";
const nightsBefore = (n: number, hrv: number, rhr = 50) =>
  Array.from({ length: n }, (_, i) => { const d = new Date(DAY + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() - n + i); return { date: d.toISOString().slice(0, 10), hrv, resting_hr: rhr }; });
const NO_LOAD = { day0: 0, day1: 0, day2: 0, day3: 0, week: 0, chronicWeekly: 100, typical: 60 };
const GOOD = { sleep_duration_s: 8 * 3600, sleep_score: 85, hrv: 50, resting_hr: 50, body_battery_high: 90 };

test("a rested day with good numbers scores 100", () => {
  const r = calc.readiness({ todayStr: DAY, today: GOOD, nights: nightsBefore(28, 50), load: NO_LOAD });
  assert.equal(r.score, 100);
});

test("one usual easy run yesterday doesn't cost points; a lot more than usual does", () => {
  const usual = calc.readiness({ todayStr: DAY, today: GOOD, nights: nightsBefore(28, 50), load: { ...NO_LOAD, day1: 60 }, lastRunNote: "x" });
  assert.equal(usual.score, 100);
  const big = calc.readiness({ todayStr: DAY, today: GOOD, nights: nightsBefore(28, 50), load: { ...NO_LOAD, day1: 180 }, lastRunNote: "x" });
  assert.equal(big.factors.find((f: any) => f.label === "Entrenamiento reciente").pts, -24);
});

test("one bad night takes at most 40 points, not 90", () => {
  const awful = { sleep_duration_s: 4 * 3600, sleep_score: 40, hrv: 20, resting_hr: 60, body_battery_high: 20 };
  const r = calc.readiness({ todayStr: DAY, today: awful, nights: nightsBefore(28, 50), load: NO_LOAD });
  assert.equal(r.score, 60);
  assert.ok(r.factors.some((f: any) => f.label === "Tope de una sola noche" && f.pts > 0));
});

test("variability: a week's average against the baseline, so one low night weighs less", () => {
  // 6 normal nights this week + a low one today (35 against 50).
  const r = calc.readiness({ todayStr: DAY, today: { ...GOOD, hrv: 35 }, nights: nightsBefore(28, 50), load: NO_LOAD });
  const f = r.factors.find((x: any) => x.label === "Variabilidad cardíaca");
  assert.ok(f.pts < 0 && f.pts > -10, `one night: ${f.pts}`); // was −30 → capped −25 with the night alone
  // A whole week low is what counts.
  const week = [...nightsBefore(28, 50).slice(0, 22), ...nightsBefore(6, 38)];
  const w = calc.readiness({ todayStr: DAY, today: { ...GOOD, hrv: 38 }, nights: week, load: NO_LOAD });
  assert.equal(w.factors.find((x: any) => x.label === "Variabilidad cardíaca").pts, -25);
  // Until there are 14 nights it is still learning your baseline.
  const early = calc.readiness({ todayStr: DAY, today: GOOD, nights: nightsBefore(5, 50), load: NO_LOAD });
  assert.match(early.factors.find((x: any) => x.label === "Variabilidad cardíaca").note, /6 de 14 noches/);
  assert.equal(early.hrvNights, 6);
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
  for (const k of ["generatedAt", "totals", "activities", "wellness"]) assert.ok(k in s, k);
  assert.ok(!Number.isNaN(Date.parse(s.generatedAt)));
  for (const a of s.activities) {
    assert.ok(a.durationMin == null || a.durationMin >= 2, `accidental start ${a.id}`);
    assert.ok(a.paceMinPerKm == null || (a.paceMinPerKm > 2 && a.paceMinPerKm < 30), `pace ${a.id}`);
    assert.ok(a.tss == null || (a.tss >= 0 && a.tss < 1000), `load ${a.id}`);
  }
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
  const labels = new Set([...read("lib/calc.js").matchAll(/factors\.push\(\{ label: "([^"]+)"/g)].map((m) => m[1]));
  const why = html.match(/const WHY = \{([\s\S]*?)\};/)![1];
  const keys = new Set([...why.matchAll(/"([^"]+)":/g)].map((m) => m[1]));
  assert.ok(labels.size >= 5);
  for (const l of labels) assert.ok(keys.has(l), `no headline reason for "${l}"`);
});

test("every name the panel uses exists where it is used", () => {
  // render() is split into one function per section that receive what they
  // need from ctx. A name used but never received, declared or global (like
  // checkSyncHealth reading render()'s DATA, which crashed the app with
  // "Can't find variable: DATA") breaks only when that line runs; this
  // catches it now. Browser globals the panel uses are listed: a new one
  // must be added here on purpose.
  const html = read("index.html");
  const main = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).sort((a, b) => b.length - a.length)[0];
  const ast = acorn.parse(main, { ecmaVersion: "latest", locations: true });
  const calcAst = acorn.parse(read("lib/calc.js"), { ecmaVersion: "latest" });
  const calcNames = new Set([...blockDecls(calcAst.body), ...calcAst.body.flatMap((n: any) => hoistedVars(n, []))]);
  const BROWSER = new Set(("Array Boolean Date Error FormData Infinity Intl JSON Map Math MutationObserver NodeFilter Number Object Promise RegExp Set String " +
    "console decodeURIComponent document encodeURIComponent fetch getComputedStyle history isFinite isNaN localStorage location navigator setInterval setTimeout window " +
    "L").split(" ")); // L: Leaflet, the map library
  const { reads } = freeNames(ast.body);
  const unknown = [...reads].filter(([n]) => !calcNames.has(n) && !BROWSER.has(n)).map(([n, line]) => `${n} (line ${line} of the main script)`);
  assert.deepEqual(unknown, []);
});

test("render() runs every section, and each one exists", () => {
  const html = read("index.html");
  const list = html.match(/const RENDER_SECTIONS = \[([\s\S]*?)\];/)![1];
  const fns = [...list.matchAll(/,\s*(\w+)\]/g)].map((m) => m[1]);
  assert.ok(fns.length >= 10);
  for (const f of fns) assert.match(html, new RegExp(`\\nfunction ${f}\\(ctx\\) \\{`), f);
  // render() itself stays small: shared data + the loop.
  const render = html.slice(html.indexOf("\nfunction render(DATA"), html.indexOf("\nconst RENDER_SECTIONS"));
  const n = render.split("\n").length;
  assert.ok(n < 60, `render() grew to ${n} lines`);
});

test("the daily sentence reads how you feel from the watch, and says why", () => {
  const base = { day: "2026-12-14", score: 85, sleepH: 7.5, sleepScore: 82, bodyBattery: 80, hrvLow: false, rhrHigh: false, heavyTraining: false, trainedToday: false, sessionsWeek: 0, daysSince: 1, streak: 4 };
  const m = (o: object) => calc.dailyMotivation({ ...base, ...o });
  assert.equal(m({}).kind, "strong");
  assert.equal(m({}).feel, "energia");
  assert.ok(m({}).why.startsWith("Dormiste 7 horas 30 minutos (puntaje de sueño 82) y tu Body Battery llegó a 80: tu recuperación da 85 de 100."));
  assert.equal(m({ score: 70, bodyBattery: 60 }).kind, "steady");
  assert.match(m({ score: 70, bodyBattery: 60 }).why, /4 semanas seguidas/);
  assert.equal(m({ sleepH: 5.2, score: 62 }).kind, "shortSleep");
  assert.equal(m({ sleepH: 5.2, score: 62 }).feel, "cansado");
  assert.equal(m({ score: 40, bodyBattery: 30 }).kind, "rest");
  assert.equal(m({ score: 45, heavyTraining: true }).kind, "absorb");
  assert.match(m({ score: 45, heavyTraining: true }).why, /venís de días con bastante entrenamiento/);
  assert.equal(m({ daysSince: 5 }).kind, "comeback");
  assert.equal(m({ sessionsWeek: 2, score: 70 }).kind, "almost");
  assert.equal(m({ sessionsWeek: 3 }).kind, "weekDone");
  assert.equal(m({ trainedToday: true, score: 30 }).kind, "done");
  assert.match(m({ sleepH: null, sleepScore: null, bodyBattery: null, score: null }).why, /^No hay datos de anoche\./);
  // Same day, same sentence; every situation has more than one.
  assert.equal(m({}).phrase, m({}).phrase);
  for (const list of Object.values(calc.MOTIVATION) as string[][]) assert.ok(list.length >= 2);
});
