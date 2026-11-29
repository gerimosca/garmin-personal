import { getDb } from "../db/db.js";
import { dateRange, toDateStr } from "../util/date.js";

const CTL_DAYS = 42; // ~fitness, "chronic" exponential time constant
const ATL_DAYS = 7; // ~fatigue, "acute" exponential time constant

export interface PmcPoint {
  date: string;
  dailyTss: number;
  ctl: number;
  atl: number;
  tsb: number;
}

/**
 * Recomputes the full Performance Management Chart (CTL/ATL/TSB) from every
 * activity's resolved TSS, using the standard TrainingPeaks exponentially-
 * weighted moving average formulas:
 *   CTL_t = CTL_{t-1} + (TSS_t - CTL_{t-1}) / 42
 *   ATL_t = ATL_{t-1} + (TSS_t - ATL_{t-1}) / 7
 *   TSB_t = CTL_{t-1} - ATL_{t-1}   (yesterday's fitness minus yesterday's fatigue)
 * Starts from the date of the earliest synced activity through today, with
 * CTL/ATL seeded at 0.
 */
export function recomputeTrainingLoad(): PmcPoint[] {
  const db = getDb();

  const earliest = db
    .prepare(`SELECT MIN(substr(start_time, 1, 10)) AS d FROM activities`)
    .get() as { d: string | null };
  if (!earliest.d) return [];

  const start = earliest.d;
  const end = toDateStr(new Date());
  const dates = dateRange(start, end);

  const dailyTssRows = db
    .prepare(
      `SELECT substr(start_time, 1, 10) AS date, SUM(COALESCE(tss, 0)) AS tss
       FROM activities GROUP BY date`,
    )
    .all() as { date: string; tss: number }[];
  const tssByDate = new Map(dailyTssRows.map((r) => [r.date, r.tss]));

  const points: PmcPoint[] = [];
  let ctl = 0;
  let atl = 0;

  for (const date of dates) {
    const tsb = ctl - atl; // form going into today, based on yesterday's fitness/fatigue
    const dailyTss = tssByDate.get(date) ?? 0;
    ctl = ctl + (dailyTss - ctl) / CTL_DAYS;
    atl = atl + (dailyTss - atl) / ATL_DAYS;
    points.push({ date, dailyTss, ctl, atl, tsb });
  }

  const upsert = db.prepare(`
    INSERT INTO training_load (date, daily_tss, ctl, atl, tsb, computed_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(date) DO UPDATE SET
      daily_tss=excluded.daily_tss, ctl=excluded.ctl, atl=excluded.atl,
      tsb=excluded.tsb, computed_at=excluded.computed_at
  `);
  const now = new Date().toISOString();
  for (const p of points) {
    upsert.run(p.date, p.dailyTss, p.ctl, p.atl, p.tsb, now);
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
