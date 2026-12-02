/**
 * Step-by-step running workouts: warm-up, run blocks with a pace range,
 * recoveries, repeats and cool-down. The watch walks you through each step,
 * shows its note, and alerts when you're outside the pace range.
 *
 * Garmin's workout format (confirmed against workouts stored in this account):
 *   stepType     warmup=1  cooldown=2  interval=3  recovery=4  repeat=6
 *   endCondition lap.button=1  time=2 (seconds)  distance=3 (meters)  iterations=7
 *   targetType   no.target=1  heart.rate.zone=4 (targetValueOne/Two in bpm,
 *                zoneNumber null = custom range; confirmed 02/12/26)
 *                pace.zone=6 (targetValueOne/Two in m/s)
 * The step `description` is the note the watch shows on that step.
 */

export type StepEnd = { type: "time"; s: number } | { type: "distance"; m: number } | { type: "lap" };
export interface SimpleStep {
  kind: "warmup" | "run" | "recovery" | "cooldown";
  end: StepEnd;
  /** Pace range in min/km: `slow` is the slower bound (bigger number). */
  pace?: { slow: number; fast: number };
  /** Heart rate range in beats per minute. Wins over `pace` if both are set. */
  hr?: { low: number; high: number };
  note?: string;
}
export interface RepeatStep {
  kind: "repeat";
  times: number;
  steps: SimpleStep[];
}
export type StepSpec = SimpleStep | RepeatStep;

const KINDS = ["warmup", "run", "recovery", "cooldown"] as const;
const MAX_STEPS = 30;

function fail(msg: string): never {
  throw new Error("Invalid steps: " + msg);
}
const isNum = (v: unknown, lo: number, hi: number) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;

function checkSimple(x: unknown, where: string): SimpleStep {
  if (!x || typeof x !== "object") fail(`${where} is not an object`);
  const o = x as Record<string, unknown>;
  if (!KINDS.includes(o.kind as (typeof KINDS)[number])) fail(`${where}.kind`);
  const e = o.end as Record<string, unknown> | undefined;
  let end: StepEnd;
  if (e?.type === "time" && isNum(e.s, 10, 14400)) end = { type: "time", s: Math.round(e.s as number) };
  else if (e?.type === "distance" && isNum(e.m, 100, 50000)) end = { type: "distance", m: Math.round(e.m as number) };
  else if (e?.type === "lap") end = { type: "lap" };
  else fail(`${where}.end`);
  const step: SimpleStep = { kind: o.kind as SimpleStep["kind"], end };
  if (o.pace != null) {
    const p = o.pace as Record<string, unknown>;
    if (!isNum(p.slow, 2.5, 15) || !isNum(p.fast, 2.5, 15) || (p.slow as number) < (p.fast as number)) fail(`${where}.pace`);
    step.pace = { slow: p.slow as number, fast: p.fast as number };
  }
  if (o.hr != null) {
    const h = o.hr as Record<string, unknown>;
    if (!isNum(h.low, 60, 220) || !isNum(h.high, 60, 220) || (h.low as number) >= (h.high as number)) fail(`${where}.hr`);
    step.hr = { low: Math.round(h.low as number), high: Math.round(h.high as number) };
  }
  if (o.note != null) {
    if (typeof o.note !== "string" || o.note.length > 200) fail(`${where}.note`);
    if (o.note.trim()) step.note = o.note.trim();
  }
  return step;
}

/** Parses and validates untrusted input (it arrives from a workflow input). */
export function parseSteps(raw: string): StepSpec[] {
  let x: unknown;
  try {
    x = JSON.parse(raw);
  } catch {
    fail("not JSON");
  }
  if (!Array.isArray(x) || x.length === 0) fail("must be a non-empty array");
  let count = 0;
  const out = (x as unknown[]).map((s, i): StepSpec => {
    const o = s as Record<string, unknown>;
    if (o && o.kind === "repeat") {
      if (!isNum(o.times, 1, 30) || !Number.isInteger(o.times)) fail(`step ${i}.times`);
      if (!Array.isArray(o.steps) || o.steps.length === 0 || o.steps.length > 5) fail(`step ${i}.steps`);
      const steps = (o.steps as unknown[]).map((c, j) => checkSimple(c, `step ${i}.${j}`));
      count += 1 + steps.length;
      return { kind: "repeat", times: o.times as number, steps };
    }
    count++;
    return checkSimple(s, `step ${i}`);
  });
  if (count > MAX_STEPS) fail(`too many steps (${count} > ${MAX_STEPS})`);
  return out;
}

const STEP_TYPE = {
  warmup: { stepTypeId: 1, stepTypeKey: "warmup" },
  cooldown: { stepTypeId: 2, stepTypeKey: "cooldown" },
  run: { stepTypeId: 3, stepTypeKey: "interval" },
  recovery: { stepTypeId: 4, stepTypeKey: "recovery" },
} as const;

/** min/km → m/s */
const speed = (minPerKm: number) => Math.round((1000 / (minPerKm * 60)) * 1000) / 1000;

/** Converts validated steps into Garmin's workoutSteps array. */
export function toGarminSteps(steps: StepSpec[]): unknown[] {
  let order = 0;
  let group = 0;
  const simple = (s: SimpleStep, childStepId: number | null) => ({
    type: "ExecutableStepDTO",
    stepId: null,
    stepOrder: ++order,
    childStepId,
    description: s.note ?? null,
    stepType: STEP_TYPE[s.kind],
    endCondition:
      s.end.type === "time"
        ? { conditionTypeId: 2, conditionTypeKey: "time" }
        : s.end.type === "distance"
          ? { conditionTypeId: 3, conditionTypeKey: "distance" }
          : { conditionTypeId: 1, conditionTypeKey: "lap.button" },
    preferredEndConditionUnit: s.end.type === "distance" ? { unitKey: "kilometer" } : null,
    endConditionValue: s.end.type === "time" ? s.end.s : s.end.type === "distance" ? s.end.m : null,
    endConditionCompare: null,
    endConditionZone: null,
    targetType: s.hr
      ? { workoutTargetTypeId: 4, workoutTargetTypeKey: "heart.rate.zone" }
      : s.pace
        ? { workoutTargetTypeId: 6, workoutTargetTypeKey: "pace.zone" }
        : { workoutTargetTypeId: 1, workoutTargetTypeKey: "no.target" },
    // Heart rate: low then high. Pace: slower bound first (lower speed), faster second.
    targetValueOne: s.hr ? s.hr.low : s.pace ? speed(s.pace.slow) : null,
    targetValueTwo: s.hr ? s.hr.high : s.pace ? speed(s.pace.fast) : null,
    zoneNumber: null,
  });
  return steps.map((s) => {
    if (s.kind !== "repeat") return simple(s, null);
    const id = ++group;
    const head = {
      type: "RepeatGroupDTO",
      stepId: null,
      stepOrder: ++order,
      childStepId: id,
      stepType: { stepTypeId: 6, stepTypeKey: "repeat" },
      numberOfIterations: s.times,
      smartRepeat: false,
      endCondition: { conditionTypeId: 7, conditionTypeKey: "iterations" },
      endConditionValue: s.times,
      workoutSteps: [] as unknown[],
    };
    head.workoutSteps = s.steps.map((c) => simple(c, id));
    return head;
  });
}
