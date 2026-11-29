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
  const created = await gc.addRunningWorkout(opts.name, opts.distanceMeters, opts.description ?? "");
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
