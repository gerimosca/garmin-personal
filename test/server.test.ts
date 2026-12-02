import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSteps, toGarminSteps } from "../src/workouts/structured.js";
import { hrTss } from "../src/sync/syncActivities.js";
import { isIncompleteNight } from "../src/export/exportSnapshot.js";
import { sleepHasGaps } from "../src/sync/syncWellness.js";

// ---- Workouts sent to the watch (format confirmed against Garmin) ----

test("a pace step becomes a pace.zone target, slower bound first, in m/s", () => {
  const [step] = toGarminSteps(parseSteps(JSON.stringify([{ kind: "run", end: { type: "distance", m: 5000 }, pace: { slow: 7, fast: 6 } }]))) as any[];
  assert.equal(step.targetType.workoutTargetTypeKey, "pace.zone");
  assert.equal(step.targetValueOne, Math.round((1000 / 420) * 1000) / 1000); // 7:00/km
  assert.equal(step.targetValueTwo, Math.round((1000 / 360) * 1000) / 1000); // 6:00/km
  assert.equal(step.endConditionValue, 5000);
});

test("a heart rate step becomes a heart.rate.zone target in beats per minute", () => {
  const [step] = toGarminSteps(parseSteps(JSON.stringify([{ kind: "run", end: { type: "lap" }, hr: { low: 116, high: 149 } }]))) as any[];
  assert.equal(step.targetType.workoutTargetTypeId, 4);
  assert.deepEqual([step.targetValueOne, step.targetValueTwo], [116, 149]);
});

test("repeats nest their steps under one group", () => {
  const steps = toGarminSteps(parseSteps(JSON.stringify([
    { kind: "warmup", end: { type: "time", s: 600 } },
    { kind: "repeat", times: 6, steps: [{ kind: "run", end: { type: "time", s: 60 } }, { kind: "recovery", end: { type: "time", s: 120 } }] },
  ]))) as any[];
  assert.equal(steps[1].type, "RepeatGroupDTO");
  assert.equal(steps[1].numberOfIterations, 6);
  assert.equal(steps[1].workoutSteps.length, 2);
  assert.ok(steps[1].workoutSteps.every((s: any) => s.childStepId === steps[1].childStepId));
});

test("invalid steps are rejected before reaching Garmin", () => {
  const bad = [
    "not json",
    "[]",
    JSON.stringify([{ kind: "sprint", end: { type: "lap" } }]),
    JSON.stringify([{ kind: "run", end: { type: "distance", m: 10 } }]),
    JSON.stringify([{ kind: "run", end: { type: "lap" }, pace: { slow: 5, fast: 6 } }]), // slow faster than fast
    JSON.stringify([{ kind: "run", end: { type: "lap" }, hr: { low: 150, high: 140 } }]),
    JSON.stringify([{ kind: "repeat", times: 99, steps: [{ kind: "run", end: { type: "lap" } }] }]),
  ];
  for (const raw of bad) assert.throws(() => parseSteps(raw), /Invalid steps/, raw);
});

// ---- Load on the standard scale: one hour at the lactate threshold = 100 ----

const ME = { max: 193, rest: 51, lt: 167 };

test("one hour at the lactate threshold is 100", () => {
  assert.equal(Math.round(hrTss(3600, 167, ME)!), 100);
});

test("the 30/11 run (29.1 minutes at 167) is about 48", () => {
  assert.equal(Math.round(hrTss(29.1 * 60, 167, ME)!), 49);
});

test("easier or shorter means less load; no heart rate means no load", () => {
  assert.ok(hrTss(3600, 140, ME)! < hrTss(3600, 167, ME)!);
  assert.ok(hrTss(1800, 167, ME)! < hrTss(3600, 167, ME)!);
  assert.equal(hrTss(3600, null, ME), null);
  assert.equal(hrTss(3600, 50, ME), null);
});

// ---- Nights where the watch stopped measuring ----

const MIN = 60_000;
const night = { sleepStartTimestampGMT: 0, sleepEndTimestampGMT: 374 * MIN }; // 6 h 14 min, like 30/11→1/12
const every2min = (from: number, to: number) => Array.from({ length: Math.floor((to - from) / 2) + 1 }, (_, i) => ({ startGMT: (from + i * 2) * MIN }));

test("a night with heart rate every 2 minutes is complete, however bad it was", () => {
  // 30/11→1/12: no REM, variability ~22, but continuous heart rate: it counts.
  assert.equal(sleepHasGaps(night, every2min(0, 374)), false);
});

test("more than 30 minutes without heart rate while asleep is incomplete", () => {
  assert.equal(sleepHasGaps(night, [...every2min(0, 100), ...every2min(140, 374)]), true); // 40 min hole
  assert.equal(sleepHasGaps(night, every2min(60, 374)), true); // started measuring an hour late
  assert.equal(sleepHasGaps(night, []), true);
  assert.equal(sleepHasGaps(night, [...every2min(0, 100), ...every2min(125, 374)]), false); // 25 min: fine
  assert.equal(sleepHasGaps(null, []), false); // no sleep window: nothing to judge
});

test("the export reads the flag the sync stored", () => {
  assert.equal(isIncompleteNight({ sleep_incomplete: 1 }), true);
  assert.equal(isIncompleteNight({ sleep_incomplete: 0 }), false);
  assert.equal(isIncompleteNight({ sleep_incomplete: null }), false);
});
