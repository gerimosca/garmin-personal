import { getDb } from "../db/db.js";
import { dateRange, toDateStr } from "../util/date.js";

const CTL_DAYS = 42; // ~fitness, "chronic" exponential time constant
const ATL_DAYS = 7; // ~fatigue, "acute" exponential time constant

// Accidental starts (a 6-second "Carrera" from 2022) skew counts, averages
// and load; anything under 2 minutes is left out everywhere.
export const MIN_ACTIVITY_S = 120;

// Garmin's activity types for a bike: the stationary bike is
// "indoor_cycling". The dashboard uses the same list (BIKE_TYPES in
// docs/lib/calc.js; test/panel.test.ts checks they match).
export const BIKE_TYPES = ["indoor_cycling", "cycling", "road_biking", "virtual_ride", "mountain_biking", "gravel_cycling"];

/** Runs and bike sessions, 2 minutes or more: what counts as training. */
export const TRAINING_SQL = `(type = 'running' OR type IN (${BIKE_TYPES.map((t) => `'${t}'`).join(", ")})) AND COALESCE(duration_s, 0) >= ${MIN_ACTIVITY_S}`;

export interface PmcPoint {
  date: string;
  dailyTss: number;
  ctl: number;
  atl: number;
  tsb: number;
}

/**
 * The standard TrainingPeaks exponentially-weighted moving averages:
 *   CTL_t = CTL_{t-1} + (TSS_t - CTL_{t-1}) / 42
 *   ATL_t = ATL_{t-1} + (TSS_t - ATL_{t-1}) / 7
 *   TSB_t = CTL_{t-1} - ATL_{t-1}   (yesterday's fitness minus yesterday's fatigue:
 *                                    how you arrive at the day)
 * CTL/ATL seeded at 0. The dashboard runs the same formulas (pmcSeries in
 * docs/lib/calc.js); test/panel.test.ts checks both give the same numbers.
 */
export function pmcFromDailyLoad(tssByDate: Map<string, number>, dates: string[]): PmcPoint[] {
  const points: PmcPoint[] = [];
  let ctl = 0;
  let atl = 0;
  for (const date of dates) {
    const tsb = ctl - atl;
    const dailyTss = tssByDate.get(date) ?? 0;
    ctl = ctl + (dailyTss - ctl) / CTL_DAYS;
    atl = atl + (dailyTss - atl) / ATL_DAYS;
    points.push({ date, dailyTss, ctl, atl, tsb });
  }
  return points;
}

/**
 * Recomputes the full Performance Management Chart from the resolved load of
 * runs and bike sessions (heart-rate load, or the pace estimate for runs
 * without heart rate), from the first one through today. 2 minutes or more:
 * the same activities the dashboard counts, so Claude and the dashboard agree.
 */
export function recomputeTrainingLoad(): PmcPoint[] {
  const db = getDb();
  const RUNS = TRAINING_SQL;

  const earliest = db
    .prepare(`SELECT MIN(substr(start_time, 1, 10)) AS d FROM activities WHERE ${RUNS}`)
    .get() as { d: string | null };
  if (!earliest.d) return [];

  const dates = dateRange(earliest.d, toDateStr(new Date()));
  const dailyTssRows = db
    .prepare(
      `SELECT substr(start_time, 1, 10) AS date, SUM(COALESCE(tss, 0)) AS tss
       FROM activities WHERE ${RUNS} GROUP BY date`,
    )
    .all() as { date: string; tss: number }[];
  const points = pmcFromDailyLoad(new Map(dailyTssRows.map((r) => [r.date, r.tss])), dates);

  // Rows from an older, wider definition (or before the first run) must not linger.
  db.exec("DELETE FROM training_load");

  const upsert = db.prepare(`
    INSERT INTO training_load (date, daily_tss, ctl, atl, tsb, computed_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(date) DO UPDATE SET
      daily_tss=excluded.daily_tss, ctl=excluded.ctl, atl=excluded.atl,
      tsb=excluded.tsb, computed_at=excluded.computed_at
  `);
  const now = new Date().toISOString();
  db.exec("BEGIN");
  try {
    for (const p of points) upsert.run(p.date, p.dailyTss, p.ctl, p.atl, p.tsb, now);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  return points;
}

export function getCurrentPmc(): PmcPoint | null {
  const db = getDb();
  const row = db
    .prepare(`SELECT date, daily_tss as dailyTss, ctl, atl, tsb FROM training_load ORDER BY date DESC LIMIT 1`)
    .get() as unknown as PmcPoint | undefined;
  return row ?? null;
}

export function getPmcRange(start: string, end: string): PmcPoint[] {
  const db = getDb();
  return db
    .prepare(
      `SELECT date, daily_tss as dailyTss, ctl, atl, tsb FROM training_load
       WHERE date BETWEEN ? AND ? ORDER BY date ASC`,
    )
    .all(start, end) as unknown as PmcPoint[];
}
