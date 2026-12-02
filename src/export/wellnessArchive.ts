import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getDb } from "../db/db.js";
import { toDateStr } from "../util/date.js";
import { isIncompleteNight } from "./exportSnapshot.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const WELLNESS_PATH = join(__dirname, "..", "..", "docs", "data", "wellness.json");

/** Every wellness signal of one finished day. */
export interface WellnessDay {
  steps: number | null;
  resting_hr: number | null;
  sleep_score: number | null;
  sleep_duration_s: number | null;
  sleep_deep_s: number | null;
  sleep_light_s: number | null;
  sleep_rem_s: number | null;
  sleep_awake_s: number | null;
  hrv: number | null;
  hrv_status: string | null;
  stress_avg: number | null;
  body_battery_high: number | null;
  body_battery_low: number | null;
  spo2_avg: number | null;
  respiration_avg: number | null;
  /** The watch stopped measuring for a long stretch of the night (see isIncompleteNight). */
  incomplete?: boolean;
}

/** Overnight values: final once you wake up and the watch syncs. */
const NIGHT = new Set(["sleep_score", "sleep_duration_s", "sleep_deep_s", "sleep_light_s", "sleep_rem_s", "sleep_awake_s", "hrv", "hrv_status"]);

const FIELDS = [
  "steps", "resting_hr", "sleep_score", "sleep_duration_s", "sleep_deep_s", "sleep_light_s", "sleep_rem_s",
  "sleep_awake_s", "hrv", "hrv_status", "stress_avg", "body_battery_high", "body_battery_low", "spo2_avg", "respiration_avg",
] as const;

/**
 * The CI database is rebuilt on every run and only holds the last few days,
 * so stress, Body Battery, steps, breathing and oxygen used to vanish after
 * ~5 days. This keeps every finished day in docs/data/wellness.json, which is
 * committed (like weather.json) and never trimmed.
 *
 * Garmin files last night's sleep under the day you woke up, so today's
 * row already carries a finished night: its sleep and variability are
 * written as soon as Garmin has them (keeping them for tomorrow made the
 * trends one night behind). Today's daytime numbers (steps, stress, Body
 * Battery...) move all day, so they're written once the day is over. A
 * value Garmin didn't return this time never erases one already stored.
 */
export function updateWellnessArchive(): { days: number; changed: boolean } {
  const store: Record<string, WellnessDay> = existsSync(WELLNESS_PATH)
    ? (JSON.parse(readFileSync(WELLNESS_PATH, "utf8")) as { days?: Record<string, WellnessDay> }).days ?? {}
    : {};
  const today = toDateStr(new Date());
  const rows = getDb()
    .prepare(
      `SELECT date, steps, resting_hr, sleep_score, sleep_duration_s, sleep_deep_s, sleep_light_s, sleep_rem_s,
              sleep_awake_s, hrv_last_night_avg AS hrv, hrv_status, stress_avg, body_battery_high, body_battery_low,
              spo2_avg, respiration_avg, sleep_incomplete
       FROM daily_wellness WHERE date <= ?`,
    )
    .all(today) as unknown as ({ date: string; sleep_incomplete: number | null } & WellnessDay)[];

  for (const r of rows) {
    const isToday = r.date === today;
    if (isToday && r.sleep_score == null) continue; // tonight not measured yet
    const cur: WellnessDay = { ...(store[r.date] ?? Object.fromEntries(FIELDS.map((f) => [f, null]))) } as WellnessDay;
    for (const f of FIELDS) {
      if (isToday && !NIGHT.has(f)) continue;
      const v = r[f];
      if (v != null) (cur as unknown as Record<string, unknown>)[f] = typeof v === "number" ? Math.round(v * 10) / 10 : v;
    }
    // A sleep duration without a score is Garmin's default bedtime window on
    // a night without the watch, not real sleep (see syncWellness).
    if (cur.sleep_score == null) cur.sleep_duration_s = null;
    if (r.sleep_score != null) {
      if (isIncompleteNight(r)) cur.incomplete = true;
      else delete cur.incomplete;
    }
    if (FIELDS.some((f) => cur[f] != null)) store[r.date] = cur;
  }

  const sorted = Object.fromEntries(Object.keys(store).sort().map((k) => [k, store[k]]));
  const next = JSON.stringify({ days: sorted }) + "\n";
  const prev = existsSync(WELLNESS_PATH) ? readFileSync(WELLNESS_PATH, "utf8") : "";
  const changed = next !== prev;
  if (changed) {
    mkdirSync(dirname(WELLNESS_PATH), { recursive: true });
    writeFileSync(WELLNESS_PATH, next);
  }
  return { days: Object.keys(sorted).length, changed };
}
