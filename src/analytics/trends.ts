import { getDb } from "../db/db.js";
import { addDays, toDateStr } from "../util/date.js";

export interface TrendSummary {
  metric: string;
  recentAvg: number | null; // last `recentDays`
  baselineAvg: number | null; // the `baselineDays` before that
  deltaPct: number | null; // (recent - baseline) / baseline * 100
  recentDays: number;
  baselineDays: number;
  samples: number;
}

const METRIC_COLUMNS: Record<string, string> = {
  sleep_duration_s: "sleep_duration_s",
  sleep_score: "sleep_score",
  hrv: "hrv_last_night_avg",
  resting_hr: "resting_hr",
  stress: "stress_avg",
  body_battery_high: "body_battery_high",
  spo2: "spo2_avg",
  respiration: "respiration_avg",
};

function avg(nums: number[]): number | null {
  if (nums.length === 0) return null;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

/**
 * Compares the average of a wellness metric over the last `recentDays`
 * against the `baselineDays` immediately before that window, to answer
 * "how am I trending" (e.g. recovering vs. accumulating fatigue).
 */
export function getTrend(metric: keyof typeof METRIC_COLUMNS, recentDays = 7, baselineDays = 21): TrendSummary {
  const column = METRIC_COLUMNS[metric];
  if (!column) throw new Error(`Unknown metric: ${metric}. Valid: ${Object.keys(METRIC_COLUMNS).join(", ")}`);

  const db = getDb();
  const today = new Date();
  const recentStart = toDateStr(addDays(today, -recentDays));
  const baselineStart = toDateStr(addDays(today, -(recentDays + baselineDays)));
  const baselineEnd = toDateStr(addDays(today, -recentDays - 1));
  const todayStr = toDateStr(today);

  const recentRows = db
    .prepare(`SELECT ${column} AS v FROM daily_wellness WHERE date BETWEEN ? AND ? AND ${column} IS NOT NULL`)
    .all(recentStart, todayStr) as { v: number }[];
  const baselineRows = db
    .prepare(`SELECT ${column} AS v FROM daily_wellness WHERE date BETWEEN ? AND ? AND ${column} IS NOT NULL`)
    .all(baselineStart, baselineEnd) as { v: number }[];

  const recentAvg = avg(recentRows.map((r) => r.v));
  const baselineAvg = avg(baselineRows.map((r) => r.v));
  const deltaPct =
    recentAvg != null && baselineAvg != null && baselineAvg !== 0
      ? ((recentAvg - baselineAvg) / baselineAvg) * 100
      : null;

  return {
    metric,
    recentAvg,
    baselineAvg,
    deltaPct,
    recentDays,
    baselineDays,
    samples: recentRows.length,
  };
}

export function getAllTrends(recentDays = 7, baselineDays = 21): TrendSummary[] {
  return Object.keys(METRIC_COLUMNS).map((m) => getTrend(m as keyof typeof METRIC_COLUMNS, recentDays, baselineDays));
}
