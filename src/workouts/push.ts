import { getGarminClient, rawGet, rawPost, rawDelete, RAW_ENDPOINTS } from "../garmin/client.js";
import { getDb } from "../db/db.js";

/**
 * Creates a simple distance-based running workout and schedules it on a
 * given date, so it syncs to the watch on its next Garmin Connect sync.
 *
 * Only plain distance-goal running workouts are generated here — the
 * `garmin-connect` library's addRunningWorkout() is a known-good, tested
 * path. Structured interval workouts (warmup/intervals/cooldown with HR or
 * pace targets) use undocumented step/zone/condition type IDs that differ
 * per account config; use `inspectWorkout()` below to read a workout you
 * built by hand in the Garmin Connect app/web and copy its exact step
 * structure before attempting to generate one of those programmatically.
 */
export async function pushRunningWorkout(opts: {
  name: string;
  distanceMeters: number;
  description?: string;
  date: string; // YYYY-MM-DD
}): Promise<{ workoutId: string; scheduledDate: string }> {
  const gc = await getGarminClient();
  // Same shape the library's addRunningWorkout() posts, plus the instructions
  // as the step's note: the watch shows the step (and its note) during the
  // run, while the workout description only lives in Garmin Connect.
  const note = (opts.description ?? "").replace(/\s*\(Plan Bitácora\)\s*$/, "").trim();
  const workout = {
    workoutName: opts.name,
    description: opts.description || opts.name,
    sportType: { sportTypeId: 1, sportTypeKey: "running" },
    workoutSegments: [
      {
        segmentOrder: 1,
        sportType: { sportTypeId: 1, sportTypeKey: "running" },
        workoutSteps: [
          {
            type: "ExecutableStepDTO",
            stepId: null,
            stepOrder: 1,
            childStepId: null,
            description: note ? note.slice(0, 200) : null,
            stepType: { stepTypeId: 3, stepTypeKey: "interval" },
            endCondition: { conditionTypeKey: "distance", conditionTypeId: 3 },
            preferredEndConditionUnit: { unitKey: "kilometer" },
            endConditionValue: Math.round(opts.distanceMeters),
            endConditionCompare: null,
            endConditionZone: null,
            targetType: { workoutTargetTypeId: 1, workoutTargetTypeKey: "no.target" },
            targetValueOne: null,
            targetValueTwo: null,
            zoneNumber: null,
          },
        ],
      },
    ],
  };
  const created = (await gc.addWorkout(workout as never)) as unknown as { workoutId: number | string };
  const workoutId = String(created.workoutId);

  await rawPost(gc, RAW_ENDPOINTS.scheduleWorkout(workoutId), { date: opts.date });

  const db = getDb();
  db.prepare(
    `INSERT INTO pushed_workouts (workout_id, name, scheduled_date, pushed_at, trained)
     VALUES (?, ?, ?, ?, 0)
     ON CONFLICT(workout_id) DO UPDATE SET scheduled_date=excluded.scheduled_date, pushed_at=excluded.pushed_at`,
  ).run(workoutId, opts.name, opts.date, new Date().toISOString());

  return { workoutId, scheduledDate: opts.date };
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
