import { getGarminClient, rawGet, RAW_ENDPOINTS } from "../garmin/client.js";
import { getDb } from "../db/db.js";
import { dateRange, toDateStr } from "../util/date.js";

interface MergedDay {
  steps: number | null;
  restingHr: number | null;
  sleepScore: number | null;
  sleepDurationS: number | null;
  sleepDeepS: number | null;
  sleepLightS: number | null;
  sleepRemS: number | null;
  sleepAwakeS: number | null;
  hrvAvg: number | null;
  hrvStatus: string | null;
  stressAvg: number | null;
  bodyBatteryHigh: number | null;
  bodyBatteryLow: number | null;
  spo2Avg: number | null;
  respirationAvg: number | null;
  weightKg: number | null;
  raw: Record<string, unknown>;
}

/** Best-effort pull of every wellness signal Garmin exposes for one day. */
async function fetchDay(gc: Awaited<ReturnType<typeof getGarminClient>>, date: string): Promise<MergedDay> {
  const d = new Date(`${date}T00:00:00`);
  const raw: Record<string, unknown> = {};

  const result: MergedDay = {
    steps: null,
    restingHr: null,
    sleepScore: null,
    sleepDurationS: null,
    sleepDeepS: null,
    sleepLightS: null,
    sleepRemS: null,
    sleepAwakeS: null,
    hrvAvg: null,
    hrvStatus: null,
    stressAvg: null,
    bodyBatteryHigh: null,
    bodyBatteryLow: null,
    spo2Avg: null,
    respirationAvg: null,
    weightKg: null,
    raw,
  };

  // Steps
  try {
    result.steps = await gc.getSteps(d);
  } catch (err) {
    raw.stepsError = (err as Error).message;
  }

  // Sleep (also carries overnight HRV, HRV status, resting HR, body battery change)
  try {
    const sleep = await gc.getSleepData(d);
    raw.sleep = sleep;
    const dto = sleep.dailySleepDTO;
    // On nights without a watch, Garmin still files a "sleep" built from the
    // usual bedtime window: ~11 h, 100% deep, no light/REM, no score, and not
    // flagged as from the device. Only nights the watch actually measured count.
    const measured =
      dto != null &&
      ((dto as { sleepFromDevice?: boolean }).sleepFromDevice === true ||
        dto.sleepScores?.overall?.value != null ||
        (dto.lightSleepSeconds ?? 0) + (dto.remSleepSeconds ?? 0) > 0);
    if (measured) {
      result.sleepDurationS = dto?.sleepTimeSeconds ?? null;
      result.sleepDeepS = dto?.deepSleepSeconds ?? null;
      result.sleepLightS = dto?.lightSleepSeconds ?? null;
      result.sleepRemS = dto?.remSleepSeconds ?? null;
      result.sleepAwakeS = dto?.awakeSleepSeconds ?? null;
      result.sleepScore = dto?.sleepScores?.overall?.value ?? null;
    } else if (dto?.sleepTimeSeconds) {
      raw.sleepIgnored = "not measured by the watch (default bedtime window)";
    }
    result.hrvAvg = sleep.avgOvernightHrv ?? null;
    result.hrvStatus = sleep.hrvStatus ?? null;
    if (sleep.restingHeartRate) result.restingHr = sleep.restingHeartRate;
  } catch (err) {
    raw.sleepError = (err as Error).message;
  }

  // Daily heart rate (resting HR fallback if sleep didn't have it)
  try {
    const hr = await gc.getHeartRate(d);
    raw.heartRate = hr;
    if (result.restingHr == null) result.restingHr = hr.restingHeartRate ?? null;
  } catch (err) {
    raw.heartRateError = (err as Error).message;
  }

  // Stress (undocumented endpoint)
  try {
    const stress = await rawGet<Record<string, unknown>>(gc, RAW_ENDPOINTS.stressDay(date));
    raw.stress = stress;
    result.stressAvg = asNumber(stress.avgStressLevel);
  } catch (err) {
    raw.stressError = (err as Error).message;
  }

  // Body battery (undocumented endpoint, range of 1 day)
  try {
    const bb = await rawGet<unknown>(gc, RAW_ENDPOINTS.bodyBatteryRange(date, date));
    raw.bodyBattery = bb;
    const [high, low] = extractBodyBatteryHighLow(bb);
    result.bodyBatteryHigh = high;
    result.bodyBatteryLow = low;
  } catch (err) {
    raw.bodyBatteryError = (err as Error).message;
  }

  // SpO2 (undocumented endpoint)
  try {
    const spo2 = await rawGet<Record<string, unknown>>(gc, RAW_ENDPOINTS.spo2Day(date));
    raw.spo2 = spo2;
    result.spo2Avg = asNumber(spo2.averageSpO2) ?? asNumber(spo2.avgSpO2Value);
  } catch (err) {
    raw.spo2Error = (err as Error).message;
  }

  // Respiration (undocumented endpoint, range of 1 day)
  try {
    const resp = await rawGet<unknown>(gc, RAW_ENDPOINTS.respirationRange(date, date));
    raw.respiration = resp;
    result.respirationAvg = extractRespirationAvg(resp);
  } catch (err) {
    raw.respirationError = (err as Error).message;
  }

  return result;
}

function asNumber(v: unknown): number | null {
  return typeof v === "number" ? v : null;
}

/**
 * Confirmed shape (from a real account): [{ calendarDate, values: { lowBodyBattery, highBodyBattery } }].
 * Older/alternate accounts may expose a raw [timestamp, value] samples array instead
 * (bodyBatteryValuesArray), so that's kept as a fallback.
 */
function extractBodyBatteryHighLow(payload: unknown): [number | null, number | null] {
  if (!Array.isArray(payload) || payload.length === 0) return [null, null];
  const day = payload[0] as Record<string, unknown>;
  const values = day.values as Record<string, unknown> | undefined;
  const high = asNumber(values?.highBodyBattery ?? day.charged ?? day.bodyBatteryHigh ?? day.maxBodyBattery);
  const low = asNumber(values?.lowBodyBattery ?? day.drained ?? day.bodyBatteryLow ?? day.minBodyBattery);
  if (high != null || low != null) return [high, low];

  // Fallback: derive from a [timestamp, value] samples array if present.
  const samples = day.bodyBatteryValuesArray as unknown;
  if (Array.isArray(samples) && samples.length > 0) {
    const nums = samples
      .map((v) => (Array.isArray(v) ? v[1] : null))
      .filter((v): v is number => typeof v === "number");
    if (nums.length > 0) return [Math.max(...nums), Math.min(...nums)];
  }
  return [null, null];
}

/** Confirmed shape (from a real account): [{ calendarDate, avgWakingRespiration, avgSleepRespiration }]. */
function extractRespirationAvg(payload: unknown): number | null {
  if (!Array.isArray(payload) || payload.length === 0) return null;
  const day = payload[0] as Record<string, unknown>;
  return asNumber(
    day.avgWakingRespiration ?? day.avgSleepRespiration ?? day.avgWakingRespirationValue ?? day.averageRespirationValue,
  );
}

/** Syncs daily wellness metrics for every date in [start, end] (inclusive, YYYY-MM-DD). */
export async function syncWellness(start: string, end: string): Promise<{ synced: number }> {
  const gc = await getGarminClient();
  const db = getDb();
  const dates = dateRange(start, end);

  const upsert = db.prepare(`
    INSERT INTO daily_wellness (
      date, steps, resting_hr, sleep_score, sleep_duration_s, sleep_deep_s,
      sleep_light_s, sleep_rem_s, sleep_awake_s, hrv_last_night_avg, hrv_status,
      stress_avg, body_battery_high, body_battery_low, spo2_avg, respiration_avg,
      weight_kg, raw_json, synced_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(date) DO UPDATE SET
      steps=excluded.steps, resting_hr=excluded.resting_hr, sleep_score=excluded.sleep_score,
      sleep_duration_s=excluded.sleep_duration_s, sleep_deep_s=excluded.sleep_deep_s,
      sleep_light_s=excluded.sleep_light_s, sleep_rem_s=excluded.sleep_rem_s,
      sleep_awake_s=excluded.sleep_awake_s, hrv_last_night_avg=excluded.hrv_last_night_avg,
      hrv_status=excluded.hrv_status, stress_avg=excluded.stress_avg,
      body_battery_high=excluded.body_battery_high, body_battery_low=excluded.body_battery_low,
      spo2_avg=excluded.spo2_avg, respiration_avg=excluded.respiration_avg,
      weight_kg=excluded.weight_kg, raw_json=excluded.raw_json, synced_at=excluded.synced_at
  `);

  let synced = 0;
  for (const date of dates) {
    const day = await fetchDay(gc, date);
    upsert.run(
      date,
      day.steps,
      day.restingHr,
      day.sleepScore,
      day.sleepDurationS,
      day.sleepDeepS,
      day.sleepLightS,
      day.sleepRemS,
      day.sleepAwakeS,
      day.hrvAvg,
      day.hrvStatus,
      day.stressAvg,
      day.bodyBatteryHigh,
      day.bodyBatteryLow,
      day.spo2Avg,
      day.respirationAvg,
      day.weightKg,
      JSON.stringify(day.raw),
      new Date().toISOString(),
    );
    synced++;
  }

  db.prepare(
    `INSERT INTO sync_state (source, last_synced_date, updated_at) VALUES ('wellness', ?, ?)
     ON CONFLICT(source) DO UPDATE SET last_synced_date=excluded.last_synced_date, updated_at=excluded.updated_at`,
  ).run(toDateStr(new Date()), new Date().toISOString());

  return { synced };
}
