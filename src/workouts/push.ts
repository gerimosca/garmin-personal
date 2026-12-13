import { getGarminClient, rawGet, rawPost, rawDelete, RAW_ENDPOINTS } from "../garmin/client.js";
import { getDb } from "../db/db.js";
import { toGarminSteps, type StepSpec } from "./structured.js";
import type { WorkoutRequest, WorkoutSport } from "./request.js";

// Garmin's workout sport types. A "cycling" workout is offered on the watch
// when you start a bike activity (on the Forerunner 265, "Bici indoor").
const SPORT_TYPE = {
  running: { sportTypeId: 1, sportTypeKey: "running" },
  cycling: { sportTypeId: 2, sportTypeKey: "cycling" },
} as const;

/**
 * Builds a workout for Garmin Connect: a run, or a session on the stationary
 * bike. With `steps`, a step-by-step workout (warm-up, blocks, repeats,
 * cool-down — see structured.ts); without, one distance step (runs only).
 * Either way the instructions go in the step note too: the watch shows the
 * step (and its note) during the session, while the workout description only
 * lives in Garmin Connect.
 */
export function buildWorkout(opts: { name: string; sport?: WorkoutSport; distanceMeters: number; description?: string; steps?: StepSpec[] }) {
  const sportType = SPORT_TYPE[opts.sport ?? "running"];
  const note = (opts.description ?? "").replace(/\s*\(Plan Bitácora\)\s*$/, "").trim();
  const workoutSteps = opts.steps?.length
    ? toGarminSteps(opts.steps)
    : toGarminSteps([{ kind: "run", end: { type: "distance", m: opts.distanceMeters }, note: note ? note.slice(0, 200) : undefined }]);
  return {
    workoutName: opts.name,
    description: opts.description || opts.name,
    sportType,
    workoutSegments: [{ segmentOrder: 1, sportType, workoutSteps }],
  };
}

/** What scheduling a workout needs from Garmin (injected, so it can be tested without Garmin). */
export interface WorkoutOps {
  findOnDate(date: string): Promise<{ title: string }[]>;
  create(workout: ReturnType<typeof buildWorkout>): Promise<string>; // the new workoutId
  schedule(workoutId: string, date: string): Promise<void>;
  remove(workoutId: string): Promise<void>;
}

export type PushResult = { status: "already-scheduled"; scheduledDate: string } | { status: "scheduled"; workoutId: string; scheduledDate: string };

/**
 * Puts a workout on the Garmin calendar exactly once:
 * - the same name on the same date already there (the button pressed twice,
 *   or from two devices) → nothing to do;
 * - if the calendar can't be read after a few tries, nothing is sent: sending
 *   blind is how duplicates happen;
 * - if creating works but scheduling fails, the new workout is deleted, so no
 *   orphan is left in Garmin Connect taking space on the watch.
 */
export async function scheduleWorkoutOnce(req: WorkoutRequest, ops: WorkoutOps, retry = { tries: 3, waitMs: 1500 }): Promise<PushResult> {
  let existing: { title: string }[] | undefined;
  let lastError: unknown;
  for (let i = 0; i < retry.tries && !existing; i++) {
    try {
      existing = await ops.findOnDate(req.date);
    } catch (err) {
      lastError = err;
      if (i < retry.tries - 1) await new Promise((r) => setTimeout(r, retry.waitMs * (i + 1)));
    }
  }
  if (!existing) {
    throw new Error(`Could not read the Garmin calendar, so nothing was sent (sending anyway could duplicate it): ${(lastError as Error)?.message}`);
  }
  if (existing.some((w) => w.title.trim() === req.name)) return { status: "already-scheduled", scheduledDate: req.date };

  const workoutId = await ops.create(buildWorkout(req));
  try {
    await ops.schedule(workoutId, req.date);
  } catch (err) {
    try {
      await ops.remove(workoutId);
    } catch (cleanupErr) {
      throw new Error(`Scheduling failed (${(err as Error).message}) and workout ${workoutId} could not be deleted: delete it in Garmin Connect (${(cleanupErr as Error).message})`);
    }
    throw new Error(`Scheduling failed; the new workout was deleted, so nothing is left half-done: ${(err as Error).message}`);
  }
  return { status: "scheduled", workoutId, scheduledDate: req.date };
}

/** Creates the workout and schedules it on a date (once), so it syncs to the watch on its next Garmin Connect sync. */
export async function pushWorkout(req: WorkoutRequest): Promise<PushResult> {
  const gc = await getGarminClient();
  const result = await scheduleWorkoutOnce(req, {
    findOnDate: (date) => listCalendarWorkouts(date, date),
    create: async (workout) => String(((await gc.addWorkout(workout as never)) as unknown as { workoutId: number | string }).workoutId),
    schedule: async (workoutId, date) => { await rawPost(gc, RAW_ENDPOINTS.scheduleWorkout(workoutId), { date }); },
    remove: async (workoutId) => { await gc.deleteWorkout({ workoutId }); },
  });
  if (result.status === "scheduled") {
    getDb()
      .prepare(
        `INSERT INTO pushed_workouts (workout_id, name, scheduled_date, pushed_at, trained)
         VALUES (?, ?, ?, ?, 0)
         ON CONFLICT(workout_id) DO UPDATE SET scheduled_date=excluded.scheduled_date, pushed_at=excluded.pushed_at`,
      )
      .run(result.workoutId, req.name, req.date, new Date().toISOString());
  }
  return result;
}

export interface CalendarWorkout {
  date: string; // YYYY-MM-DD
  title: string;
  workoutId: number | null;
  scheduleId: number | null;
  sport: string | null;
  distanceM: number | null;
  durationS: number | null;
}

/**
 * Workouts on the Garmin Connect calendar between two dates (inclusive) —
 * what the watch will offer that day, whether pushed from this app, built by
 * hand in Garmin Connect, or part of a Garmin Coach plan. Uses the calendar
 * service (month is 0-based there), the same view Garmin Connect shows.
 */
export async function listCalendarWorkouts(start: string, end: string): Promise<CalendarWorkout[]> {
  const gc = await getGarminClient();
  const out: CalendarWorkout[] = [];
  // Each month view also carries the edge days of the neighbouring months,
  // so the same scheduled entry can come back twice: keep one per schedule id.
  const seen = new Set<string>();
  const d = new Date(start.slice(0, 7) + "-01T12:00:00Z");
  const last = new Date(end.slice(0, 7) + "-01T12:00:00Z");
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  while (d <= last) {
    const res = await rawGet<{ calendarItems?: Record<string, unknown>[] }>(
      gc,
      `/calendar-service/year/${d.getUTCFullYear()}/month/${d.getUTCMonth()}`,
    );
    for (const it of res.calendarItems ?? []) {
      const date = typeof it.date === "string" ? it.date : "";
      if (it.itemType !== "workout" || date < start || date > end) continue;
      const key = String(it.id ?? `${date}|${String(it.title)}`);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        date,
        title: typeof it.title === "string" && it.title ? it.title : "Entrenamiento",
        workoutId: num(it.workoutId),
        scheduleId: num(it.id),
        sport: typeof it.sportTypeKey === "string" ? it.sportTypeKey : null,
        distanceM: num(it.distance),
        durationS: num(it.duration),
      });
    }
    d.setUTCMonth(d.getUTCMonth() + 1);
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

export async function listWorkouts(limit = 50) {
  const gc = await getGarminClient();
  return gc.getWorkouts(0, limit);
}

export async function listScheduledWorkouts(start: string, end: string) {
  const gc = await getGarminClient();
  return rawGet<unknown>(gc, RAW_ENDPOINTS.scheduledWorkoutsByPeriod(start, end));
}

/** Removes the calendar schedule entry without deleting the workout template itself. */
export async function unscheduleWorkout(scheduledWorkoutId: string | number) {
  const gc = await getGarminClient();
  return rawDelete(gc, RAW_ENDPOINTS.unscheduleWorkout(scheduledWorkoutId));
}

/** Deletes the workout template entirely (also removes any schedules pointing at it). */
export async function deleteWorkoutTemplate(workoutId: string) {
  const gc = await getGarminClient();
  await gc.deleteWorkout({ workoutId });
  const db = getDb();
  db.prepare(`DELETE FROM pushed_workouts WHERE workout_id = ?`).run(workoutId);
}

/** Dumps the full structure of an existing workout, to reverse-engineer step/target IDs. */
export async function inspectWorkout(workoutId: string) {
  const gc = await getGarminClient();
  return gc.getWorkoutDetail({ workoutId });
}
