import { getGarminClient } from "../garmin/client.js";
import { getDb } from "../db/db.js";

const HR_MAX = Number(process.env.HR_MAX ?? 190);
const HR_REST = Number(process.env.HR_REST ?? 55);

/**
 * Estimates a TRIMP-based "TSS equivalent" when Garmin hasn't computed its
 * own activityTrainingLoad for this activity (e.g. strength/manual entries,
 * or devices that don't run Firstbeat). Banister TRIMP:
 *   TRIMP = duration_min * HRr * 0.64 * e^(1.92 * HRr)   (male coefficient)
 * where HRr = (avgHR - HRrest) / (HRmax - HRrest).
 * This is a rough personal-use approximation, not a medical-grade metric.
 */
function estimateTrimp(durationS: number, avgHr: number | null): number | null {
  if (!avgHr || avgHr <= HR_REST) return null;
  const hrr = Math.min(1, Math.max(0, (avgHr - HR_REST) / (HR_MAX - HR_REST)));
  const durationMin = durationS / 60;
  return durationMin * hrr * 0.64 * Math.exp(1.92 * hrr);
}

/** Syncs the most recent `limit` activities from Garmin into the local DB (upsert). */
export async function syncActivities(limit = 50): Promise<{ synced: number }> {
  const gc = await getGarminClient();
  const db = getDb();
  const activities = await gc.getActivities(0, limit);

  const upsert = db.prepare(`
    INSERT INTO activities (
      id, start_time, type, name, duration_s, distance_m, calories,
      avg_hr, max_hr, avg_power, training_load, tss, tss_source,
      start_lat, start_lon, location_name, raw_json, synced_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      start_time=excluded.start_time, type=excluded.type, name=excluded.name,
      duration_s=excluded.duration_s, distance_m=excluded.distance_m,
      calories=excluded.calories, avg_hr=excluded.avg_hr, max_hr=excluded.max_hr,
      avg_power=excluded.avg_power, training_load=excluded.training_load,
      tss=excluded.tss, tss_source=excluded.tss_source,
      start_lat=excluded.start_lat, start_lon=excluded.start_lon, location_name=excluded.location_name,
      raw_json=excluded.raw_json, synced_at=excluded.synced_at
  `);

  let synced = 0;
  for (const a of activities) {
    const nativeLoad =
      typeof a.activityTrainingLoad === "number" ? a.activityTrainingLoad : null;
    const trimp = estimateTrimp(a.duration, a.averageHR ?? null);
    const tss = nativeLoad ?? trimp;
    const tssSource = nativeLoad != null ? "garmin_load" : trimp != null ? "trimp_estimate" : null;

    upsert.run(
      a.activityId,
      a.startTimeLocal,
      a.activityType?.typeKey ?? null,
      a.activityName ?? null,
      a.duration ?? null,
      a.distance ?? null,
      a.calories ?? null,
      a.averageHR ?? null,
      a.maxHR ?? null,
      typeof a.avgPower === "number" ? a.avgPower : null,
      nativeLoad,
      tss,
      tssSource,
      typeof a.startLatitude === "number" ? a.startLatitude : null,
      typeof a.startLongitude === "number" ? a.startLongitude : null,
      typeof a.locationName === "string" ? a.locationName : null,
      JSON.stringify(a),
      new Date().toISOString(),
    );
    synced++;
  }

  db.prepare(
    `INSERT INTO sync_state (source, last_synced_date, updated_at) VALUES ('activities', ?, ?)
     ON CONFLICT(source) DO UPDATE SET last_synced_date=excluded.last_synced_date, updated_at=excluded.updated_at`,
  ).run(new Date().toISOString().slice(0, 10), new Date().toISOString());

  return { synced };
}
