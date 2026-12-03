import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getDb } from "../db/db.js";
import { MIN_ACTIVITY_S } from "../analytics/trainingLoad.js";
import { toDateStr } from "../util/date.js";
import { readWeatherFile } from "../sync/syncWeather.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DETAILS_DIR = join(__dirname, "..", "..", "docs", "data", "details");

interface ActivityRow {
  id: number;
  start_time: string;
  type: string | null;
  name: string | null;
  duration_s: number | null;
  distance_m: number | null;
  calories: number | null;
  avg_hr: number | null;
  min_hr: number | null;
  max_hr: number | null;
  tss: number | null;
  start_lat: number | null;
  start_lon: number | null;
  location_name: string | null;
  elevation_gain_m: number | null;
  elevation_loss_m: number | null;
  avg_cadence: number | null;
  max_cadence: number | null;
  avg_stride_m: number | null;
  steps: number | null;
  vo2max: number | null;
  aerobic_effect: number | null;
  anaerobic_effect: number | null;
  training_effect_label: string | null;
  device_id: string | null;
}

/**
 * Maps a Garmin deviceId to a human-readable model name. Confirmed against
 * this account's real device registry (GET /device-service/deviceregistration/
 * devices and .../devices/historical) — update this when a new watch shows
 * up with a deviceId not in this list.
 */
const DEVICE_NAMES: Record<string, string> = {
  "3653184902": "Forerunner 265",
  "3896343820": "Forerunner 920XT",
  "3392384983": "Forerunner 45",
};
function deviceName(deviceId: string | null): string | null {
  if (!deviceId) return null;
  return DEVICE_NAMES[deviceId] ?? `Dispositivo ${deviceId}`;
}

/**
 * Clusters activities into the same "place". Prefers Garmin's own
 * reverse-geocoded town/city name (locationName) as the key — it's stable
 * run to run. Raw lat/lon rounding is only a fallback when Garmin didn't
 * attach a location name, since two runs from the same neighborhood can
 * straddle a rounding boundary and false-split into separate clusters.
 * Deliberately does NOT fall back to the activity's own title when both are
 * missing — Garmin's generic titles (e.g. plain "Carrera") are not place
 * identifiers, and clustering by them would falsely group unrelated
 * locations together. Those activities collapse into a single "unknown"
 * bucket instead, kept separate from real place-to-place comparisons.
 */
function locationKey(lat: number | null, lon: number | null, locationName: string | null): string {
  if (locationName) return `name:${locationName.toLowerCase()}`;
  if (lat != null && lon != null) return `geo:${lat.toFixed(2)},${lon.toFixed(2)}`;
  return "unknown";
}

/**
 * A night is incomplete only when the watch stopped measuring (more than 30
 * minutes without heart rate while asleep; decided at sync time, see
 * sleepHasGaps in syncWellness.ts). Those nights are left out of scores and
 * baselines. A poor night with real data (no REM, low variability) counts.
 */
export function isIncompleteNight(r: { sleep_incomplete?: number | null }): boolean {
  return r.sleep_incomplete === 1;
}

/**
 * Builds the JSON snapshot the dashboard reads (docs/data/snapshot.json):
 * totals, the full flat activity list (the page derives drill-downs and
 * same-place comparisons from it) and today's wellness. The nightly history
 * is docs/data/wellness.json, and the training load chart is computed by the
 * page from the activities (pmcSeries in docs/lib/calc.js).
 */
export function buildSnapshot() {
  const db = getDb();

  // Headline stats are running-only: this account also has Camino de
  // Santiago walking days and a handful of indoor cycling/cardio sessions
  // (type != 'running'), which would otherwise inflate "carreras
  // registradas" and skew the first/last-activity dates. The full
  // multi-type list still ships below for the dashboard's calendar view.
  const totals = db
    .prepare(
      `SELECT COUNT(*) as n, SUM(distance_m) as dist, MIN(start_time) as first, MAX(start_time) as last
       FROM activities WHERE type = 'running' AND COALESCE(duration_s, 0) >= ${MIN_ACTIVITY_S}`,
    )
    .get() as { n: number; dist: number | null; first: string | null; last: string | null };

  const today = toDateStr(new Date());
  const daysSinceLast = totals.last
    ? Math.round((Date.parse(today) - Date.parse(totals.last.slice(0, 10))) / 86400000)
    : null;

  const rows = db
    .prepare(
      `SELECT id, start_time, type, name, duration_s, distance_m, calories, avg_hr, min_hr, max_hr, tss,
              start_lat, start_lon, location_name, elevation_gain_m, elevation_loss_m,
              avg_cadence, max_cadence, avg_stride_m, steps, vo2max, aerobic_effect,
              anaerobic_effect, training_effect_label, device_id, avg_power, raw_json, tss_source
       FROM activities WHERE COALESCE(duration_s, 0) >= ${MIN_ACTIVITY_S} ORDER BY start_time DESC`,
    )
    .all() as unknown as (ActivityRow & { avg_power: number | null; raw_json: string; tss_source: string | null })[];

  // Running power and running dynamics only exist on newer devices
  // (Forerunner 265: wrist power natively; ground contact time / vertical
  // oscillation / vertical ratio / GCT balance only with a chest strap or
  // Running Dynamics Pod). They're read straight from Garmin's activity
  // summary in raw_json — with a few candidate key names, since Garmin's
  // undocumented API has used slightly different spellings over time. A
  // missing key stays null and the efficiency module simply skips it.
  const pick = (raw: Record<string, unknown>, ...keys: string[]): number | null => {
    for (const k of keys) {
      const v = raw[k];
      if (typeof v === "number" && Number.isFinite(v) && v !== 0) return v;
    }
    return null;
  };
  const extra = (a: { raw_json: string; avg_power: number | null }) => {
    let raw: Record<string, unknown> = {};
    try {
      raw = JSON.parse(a.raw_json);
    } catch {
      /* keep empty */
    }
    const gapSpeed = pick(raw, "avgGradeAdjustedSpeed", "averageGradeAdjustedSpeed"); // m/s
    return {
      avgPower: a.avg_power ?? pick(raw, "avgPower", "averagePower"),
      normPower: pick(raw, "normPower", "normalizedPower"),
      gctMs: pick(raw, "avgGroundContactTime", "groundContactTime"),
      gctBalanceLeft: pick(raw, "avgGroundContactBalanceLeft", "avgGroundContactBalance", "groundContactBalanceLeft"),
      verticalOscCm: pick(raw, "avgVerticalOscillation", "verticalOscillation"),
      verticalRatio: pick(raw, "avgVerticalRatio", "verticalRatio"),
      gapPaceMinPerKm: gapSpeed ? 1000 / (gapSpeed * 60) : null,
      avgRespiration: pick(raw, "avgRespirationRate", "averageRespirationRate"),
      staminaEnd: pick(raw, "endPotentialStamina", "endingPotentialStamina"),
      lactateThresholdHr: pick(raw, "lactateThresholdBpm"),
    };
  };

  const round = (v: number | null, decimals = 1) =>
    v == null ? null : Math.round(v * 10 ** decimals) / 10 ** decimals;

  const weather = readWeatherFile();
  const activities = rows.map((a) => {
    const distanceKm = a.distance_m ? a.distance_m / 1000 : null;
    const durationMin = a.duration_s ? a.duration_s / 60 : null;
    const paceMinPerKm = distanceKm && durationMin && distanceKm > 0 ? durationMin / distanceKm : null;
    const [datePart] = a.start_time.split(" ");
    const [year, month, day] = datePart.split("-");
    return {
      id: a.id,
      date: a.start_time,
      year,
      month,
      day,
      type: a.type,
      name: a.name,
      distanceKm: round(distanceKm, 2),
      durationMin: round(durationMin, 1),
      paceMinPerKm: round(paceMinPerKm, 2),
      calories: a.calories,
      avgHr: a.avg_hr,
      minHr: a.min_hr,
      maxHr: a.max_hr,
      device: deviceName(a.device_id),
      // Pace estimates ship as null: the dashboard makes its own (same
      // formula) and labels it "estimada por ritmo".
      tss: a.tss_source === "pace_estimate" ? null : round(a.tss),
      lat: a.start_lat,
      lon: a.start_lon,
      locationName: a.location_name,
      locationKey: locationKey(a.start_lat, a.start_lon, a.location_name),
      elevationGainM: round(a.elevation_gain_m),
      elevationLossM: round(a.elevation_loss_m),
      avgCadence: round(a.avg_cadence),
      maxCadence: round(a.max_cadence),
      avgStrideM: round(a.avg_stride_m, 2),
      steps: a.steps,
      vo2max: a.vo2max,
      aerobicEffect: round(a.aerobic_effect, 2),
      anaerobicEffect: round(a.anaerobic_effect, 2),
      trainingEffectLabel: a.training_effect_label,
      ...(() => {
        const x = extra(a);
        return {
          avgPower: round(x.avgPower),
          normPower: round(x.normPower),
          gctMs: round(x.gctMs),
          gctBalanceLeft: round(x.gctBalanceLeft, 1),
          verticalOscCm: round(x.verticalOscCm, 1),
          verticalRatio: round(x.verticalRatio, 1),
          gapPaceMinPerKm: round(x.gapPaceMinPerKm, 2),
          avgRespiration: round(x.avgRespiration, 1),
          staminaEnd: round(x.staminaEnd),
        };
      })(),
      hasDetail: existsSync(join(DETAILS_DIR, `${a.id}.json`)),
      weather: weather[String(a.id)] ?? null,
    };
  });

  // Wellness: "today" as a snapshot. Garmin files last night's sleep (and
  // overnight HRV) under the date you woke up, so today's row carries it.
  // The watch was only worn overnight from late Nov 2026 on, so there is no
  // real trend yet — just today's numbers.
  const wellnessToday = db
    .prepare(
      `SELECT date, steps, resting_hr, stress_avg, body_battery_high, body_battery_low, respiration_avg,
              sleep_score, sleep_duration_s, sleep_deep_s, sleep_light_s, sleep_rem_s, sleep_awake_s, sleep_incomplete,
              hrv_last_night_avg, hrv_status
       FROM daily_wellness WHERE date = ?`,
    )
    .get(today) as Record<string, unknown> | undefined;


  return {
    generatedAt: new Date().toISOString(),
    totals: {
      activityCount: totals.n,
      totalDistanceKm: totals.dist ? Math.round((totals.dist / 1000) * 10) / 10 : 0,
      firstActivityDate: totals.first?.slice(0, 10) ?? null,
      lastActivityDate: totals.last?.slice(0, 10) ?? null,
      daysSinceLastActivity: daysSinceLast,
    },
    activities,
    wellness: { today: wellnessToday ?? null },
  };
}
