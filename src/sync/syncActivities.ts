import { getGarminClient, rawGet } from "../garmin/client.js";
import { getDb } from "../db/db.js";

// Fallbacks only: each sync reads the max / resting heart rate Garmin uses
// for your zones (with auto-detection on the watch, Garmin raises the max
// by itself), so the load here matches what the watch shows.
const HR_MAX_FALLBACK = Number(process.env.HR_MAX ?? 190);
const HR_REST_FALLBACK = Number(process.env.HR_REST ?? 55);
let HR_MAX = HR_MAX_FALLBACK;
let HR_REST = HR_REST_FALLBACK;
// Lactate threshold heart rate (Garmin measures it on the Forerunner 265).
// Without it, ~89% of max is the usual stand-in.
let HR_LT: number | null = null;

interface GarminHrZones { sport?: string; maxHeartRateUsed?: number | null; restingHeartRateUsed?: number | null; lactateThresholdHeartRateUsed?: number | null }

/** Max / resting heart rate from the Garmin zones (running ones if set, else the default ones). */
async function loadGarminHr(gc: Awaited<ReturnType<typeof getGarminClient>>): Promise<void> {
  try {
    const zones = await rawGet<GarminHrZones[]>(gc, "/biometric-service/heartRateZones");
    const z = zones?.find((x) => x.sport === "RUNNING") ?? zones?.find((x) => x.sport === "DEFAULT") ?? zones?.[0];
    if (z?.maxHeartRateUsed && z.maxHeartRateUsed > 120 && z.maxHeartRateUsed < 230) HR_MAX = z.maxHeartRateUsed;
    if (z?.restingHeartRateUsed && z.restingHeartRateUsed > 30 && z.restingHeartRateUsed < 100) HR_REST = z.restingHeartRateUsed;
    const lt = z?.lactateThresholdHeartRateUsed;
    if (lt && lt > HR_REST + 20 && lt < HR_MAX) HR_LT = lt;
    console.log(`Heart rate from Garmin zones: max ${HR_MAX}, resting ${HR_REST}, lactate threshold ${HR_LT ?? "unknown"}.`);
  } catch (err) {
    console.warn(`Could not read Garmin heart rate zones, using max ${HR_MAX}, resting ${HR_REST}:`, (err as Error).message);
  }
}

/**
 * Heart-rate load on the standard training-stress scale (hrTSS): one hour at
 * your lactate threshold = 100. Built on Banister's TRIMP
 *   TRIMP/min = HRr * 0.64 * e^(1.92 * HRr),  HRr = (HR - rest) / (max - rest)
 * divided by the TRIMP of one hour at threshold. Raw TRIMP ran ~1.5× that
 * scale (an hour at threshold ≈ 150), so the form thresholds the dashboard
 * uses (−10, −30), which are meant for this scale, read you as more loaded
 * than you were. A rough personal-use approximation, not medical-grade.
 */
export interface HrRefs { max: number; rest: number; lt: number | null }
export function hrTss(durationS: number, avgHr: number | null, ref: HrRefs): number | null {
  if (!avgHr || avgHr <= ref.rest) return null;
  const perMin = (hr: number) => {
    const hrr = Math.min(1, Math.max(0, (hr - ref.rest) / (ref.max - ref.rest)));
    return hrr * 0.64 * Math.exp(1.92 * hrr);
  };
  const lt = ref.lt ?? Math.round(ref.max * 0.89);
  return ((durationS / 60) * perMin(avgHr) * 100) / (60 * perMin(lt));
}
function estimateHrTss(durationS: number, avgHr: number | null): number | null {
  return hrTss(durationS, avgHr, { max: HR_MAX, rest: HR_REST, lt: HR_LT });
}

/**
 * Runs without heart rate (the old Forerunner 920XT ones) would otherwise
 * count as zero load and drag fitness (CTL) toward nothing. Same formula the
 * dashboard uses, so both agree: minutes × your median load-per-minute ×
 * (your median pace / this pace)², clamped to 0.6–1.6. Marked
 * tss_source='pace_estimate' so the export can still tell them apart.
 */
function estimateLoadFromPace(): void {
  const db = getDb();
  const median = (xs: number[]) => {
    const s = xs.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    return s.length ? s[Math.floor(s.length / 2)] : null;
  };
  const withHr = db
    .prepare(
      `SELECT tss, duration_s, distance_m FROM activities
       WHERE type = 'running' AND tss IS NOT NULL AND tss_source != 'pace_estimate'
         AND duration_s >= 120 AND distance_m > 0`,
    )
    .all() as { tss: number; duration_s: number; distance_m: number }[];
  if (withHr.length < 5) return;
  const paceOf = (r: { duration_s: number; distance_m: number }) => r.duration_s / 60 / (r.distance_m / 1000);
  const loadPerMin = median(withHr.map((r) => r.tss / (r.duration_s / 60)));
  const refPace = median(withHr.map(paceOf));
  if (loadPerMin == null || refPace == null) return;

  const missing = db
    .prepare(
      `SELECT id, duration_s, distance_m FROM activities
       WHERE type = 'running' AND tss IS NULL AND duration_s >= 120 AND distance_m > 0`,
    )
    .all() as { id: number; duration_s: number; distance_m: number }[];
  const update = db.prepare(`UPDATE activities SET tss = ?, tss_source = 'pace_estimate' WHERE id = ?`);
  for (const r of missing) {
    const factor = Math.min(1.6, Math.max(0.6, (refPace / paceOf(r)) ** 2));
    update.run((r.duration_s / 60) * loadPerMin * factor, r.id);
  }
}

function num(v: unknown): number | null {
  return typeof v === "number" && !Number.isNaN(v) ? v : null;
}

/** Syncs the most recent `limit` activities from Garmin into the local DB (upsert). */
export async function syncActivities(limit = 50): Promise<{ synced: number }> {
  const gc = await getGarminClient();
  await loadGarminHr(gc);
  const db = getDb();
  const activities = await gc.getActivities(0, limit);

  const upsert = db.prepare(`
    INSERT INTO activities (
      id, start_time, type, name, duration_s, distance_m, calories,
      avg_hr, max_hr, avg_power, training_load, tss, tss_source,
      start_lat, start_lon, location_name,
      min_hr, elevation_gain_m, elevation_loss_m, avg_cadence, max_cadence,
      avg_stride_m, steps, vo2max, aerobic_effect, anaerobic_effect, training_effect_label,
      device_id, raw_json, synced_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      start_time=excluded.start_time, type=excluded.type, name=excluded.name,
      duration_s=excluded.duration_s, distance_m=excluded.distance_m,
      calories=excluded.calories, avg_hr=excluded.avg_hr, max_hr=excluded.max_hr,
      avg_power=excluded.avg_power, training_load=excluded.training_load,
      tss=excluded.tss, tss_source=excluded.tss_source,
      start_lat=excluded.start_lat, start_lon=excluded.start_lon, location_name=excluded.location_name,
      min_hr=excluded.min_hr, elevation_gain_m=excluded.elevation_gain_m, elevation_loss_m=excluded.elevation_loss_m,
      avg_cadence=excluded.avg_cadence, max_cadence=excluded.max_cadence, avg_stride_m=excluded.avg_stride_m,
      steps=excluded.steps, vo2max=excluded.vo2max, aerobic_effect=excluded.aerobic_effect,
      anaerobic_effect=excluded.anaerobic_effect, training_effect_label=excluded.training_effect_label,
      device_id=excluded.device_id, raw_json=excluded.raw_json, synced_at=excluded.synced_at
  `);

  let synced = 0;
  for (const a of activities as unknown as Record<string, unknown>[]) {
    const duration = num(a.duration) ?? 0;
    const averageHR = num(a.averageHR);
    const nativeLoad = num(a.activityTrainingLoad);
    const trimp = estimateHrTss(duration, averageHR);
    // TRIMP first: every watch with HR gets the SAME scale. Garmin's native
    // load (Forerunner 265) is EPOC-based and runs ~2× TRIMP for the same
    // effort (30/11/26: 163 native vs 76 TRIMP), so mixing them made the
    // first 265 run look like double a typical run and read as "fatigued".
    // The native value is still stored in training_load.
    const tss = trimp ?? nativeLoad;
    const tssSource = trimp != null ? "hr_tss" : nativeLoad != null ? "garmin_load" : null;

    upsert.run(
      num(a.activityId) as number,
      a.startTimeLocal as string,
      (a.activityType as { typeKey?: string } | undefined)?.typeKey ?? null,
      typeof a.activityName === "string" ? a.activityName : null,
      duration || null,
      num(a.distance),
      num(a.calories),
      averageHR,
      num(a.maxHR),
      num(a.avgPower),
      nativeLoad,
      tss,
      tssSource,
      num(a.startLatitude),
      num(a.startLongitude),
      typeof a.locationName === "string" ? a.locationName : null,
      num(a.minHR),
      num(a.elevationGain),
      num(a.elevationLoss),
      num(a.averageRunningCadenceInStepsPerMinute),
      num(a.maxRunningCadenceInStepsPerMinute),
      num(a.avgStrideLength),
      num(a.steps),
      num(a.vO2MaxValue),
      num(a.aerobicTrainingEffect),
      num(a.anaerobicTrainingEffect),
      typeof a.trainingEffectLabel === "string" ? a.trainingEffectLabel : null,
      a.deviceId != null ? String(a.deviceId) : null,
      JSON.stringify(a),
      new Date().toISOString(),
    );
    synced++;
  }

  estimateLoadFromPace();

  db.prepare(
    `INSERT INTO sync_state (source, last_synced_date, updated_at) VALUES ('activities', ?, ?)
     ON CONFLICT(source) DO UPDATE SET last_synced_date=excluded.last_synced_date, updated_at=excluded.updated_at`,
  ).run(new Date().toISOString().slice(0, 10), new Date().toISOString());

  return { synced };
}
