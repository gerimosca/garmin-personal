import { mkdirSync, existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getGarminClient, rawGet } from "../garmin/client.js";
import { getDb } from "../db/db.js";
import { BIKE_TYPES, MIN_ACTIVITY_S } from "../analytics/trainingLoad.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DETAILS_DIR = join(__dirname, "..", "..", "docs", "data", "details");

interface MetricDescriptor {
  metricsIndex: number;
  key: string;
}
interface ActivityDetailsResponse {
  metricDescriptors: MetricDescriptor[];
  activityDetailMetrics: { metrics: (number | null)[] }[];
  geoPolylineDTO?: { polyline: { lat: number; lon: number }[] };
}
interface LapDTO {
  lapIndex: number;
  distance: number;
  duration: number;
  elevationGain?: number;
  elevationLoss?: number;
  averageHR?: number;
  maxHR?: number;
  averageRunCadence?: number;
  averagePower?: number;
  groundContactTime?: number;
  verticalOscillation?: number;
  verticalRatio?: number;
  strideLength?: number; // cm
  avgGradeAdjustedSpeed?: number; // m/s
  startLatitude?: number;
  startLongitude?: number;
}
interface HrZoneRow {
  zoneNumber: number;
  secsInZone: number;
  zoneLowBoundary: number;
}

function activityDetailPath(id: number): string {
  return join(DETAILS_DIR, `${id}.json`);
}

/** Thins out an array to at most `max` points, keeping the first and last. */
function downsample<T>(arr: T[], max: number): T[] {
  if (arr.length <= max) return arr;
  const step = arr.length / max;
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(arr[Math.floor(i * step)]);
  out[out.length - 1] = arr[arr.length - 1];
  return out;
}

function extractStreams(details: ActivityDetailsResponse) {
  const idx = new Map(details.metricDescriptors.map((d) => [d.key, d.metricsIndex]));
  const get = (row: (number | null)[], key: string) => {
    const i = idx.get(key);
    return i == null ? null : row[i];
  };

  const rows = details.activityDetailMetrics ?? [];
  const t0 = rows.length ? (get(rows[0].metrics, "directTimestamp") as number) : 0;

  const stream = rows.map((r) => {
    const speed = get(r.metrics, "directSpeed") as number | null; // m/s
    const pace = speed && speed > 0.3 ? 1000 / (speed * 60) : null; // min/km
    return {
      t: Math.round(((get(r.metrics, "directTimestamp") as number) - t0) / 1000), // seconds from start
      hr: get(r.metrics, "directHeartRate"),
      cadence: get(r.metrics, "directDoubleCadence"), // steps/min, both feet (matches Garmin's own "avg cadence")
      // Pedal strokes per minute: only when a cadence sensor (or a bike that sends it) is paired.
      bikeCadence: get(r.metrics, "directBikeCadence"),
      elevation: get(r.metrics, "directCorrectedElevation") ?? get(r.metrics, "directElevation"),
      pace: pace != null ? Math.round(pace * 100) / 100 : null,
      // Newer devices only (Forerunner 265+); absent keys come back null.
      power: get(r.metrics, "directPower"),
      gct: get(r.metrics, "directGroundContactTime"),
      vo: get(r.metrics, "directVerticalOscillation"),
      vr: get(r.metrics, "directVerticalRatio"),
    };
  });

  return downsample(stream, 300);
}

/**
 * Fetches and caches the rich per-activity detail (GPS route, HR/cadence/
 * elevation/pace streams, auto-lap splits, HR time-in-zones) to
 * docs/data/details/<id>.json — ONCE per activity, forever. This file is
 * git-committed and persists across CI runs even though the local SQLite DB
 * doesn't, so re-running never re-fetches an activity that's already cached.
 *
 * Only processes up to `limit` activities per call, newest-missing-first
 * among the most recent ones, so a full backfill spreads across many runs
 * instead of hammering Garmin's API in one burst.
 */
export async function enrichActivityDetails(limit = 5): Promise<{ enriched: number; stillMissing: number }> {
  const db = getDb();
  const candidates = db
    .prepare(
      // Outdoor activities (with GPS) and bike sessions: the stationary bike
      // has no GPS, but its heart rate curve and zones make its report.
      `SELECT id FROM activities
       WHERE start_lat IS NOT NULL
          OR (type IN (${BIKE_TYPES.map((t) => `'${t}'`).join(", ")}) AND COALESCE(duration_s, 0) >= ${MIN_ACTIVITY_S})
       ORDER BY start_time DESC`,
    )
    .all() as { id: number }[];

  mkdirSync(DETAILS_DIR, { recursive: true });

  const missing = candidates.filter((c) => !existsSync(activityDetailPath(c.id)));
  if (missing.length === 0) return { enriched: 0, stillMissing: 0 };

  const gc = await getGarminClient();
  const batch = missing.slice(0, limit);
  let enriched = 0;

  for (const { id } of batch) {
    try {
      const [details, splitsRes, hrZones] = await Promise.all([
        rawGet<ActivityDetailsResponse>(
          gc,
          `/activity-service/activity/${id}/details?maxChartSize=300&maxPolylineSize=400`,
        ),
        rawGet<{ lapDTOs?: LapDTO[] }>(gc, `/activity-service/activity/${id}/splits`).catch(() => ({ lapDTOs: [] })),
        rawGet<HrZoneRow[]>(gc, `/activity-service/activity/${id}/hrTimeInZones`).catch(() => []),
      ]);

      const polyline = (details.geoPolylineDTO?.polyline ?? [])
        .filter((p) => p.lat != null && p.lon != null)
        .map((p) => ({ lat: p.lat, lon: p.lon }));

      const splits = (splitsRes.lapDTOs ?? []).map((l) => ({
        index: l.lapIndex,
        distanceM: l.distance,
        durationS: l.duration,
        paceMinPerKm: l.distance > 0 ? Math.round((l.duration / 60 / (l.distance / 1000)) * 100) / 100 : null,
        avgHr: l.averageHR ?? null,
        maxHr: l.maxHR ?? null,
        avgCadence: l.averageRunCadence != null ? Math.round(l.averageRunCadence) : null, // already full (both-feet) cadence, same convention as the activity summary
        elevationGain: l.elevationGain ?? null,
        elevationLoss: l.elevationLoss ?? null,
        // Per-lap power / running dynamics (Forerunner 265+, dynamics need a strap or pod).
        avgPower: l.averagePower ?? null,
        gctMs: l.groundContactTime ?? null,
        verticalOscCm: l.verticalOscillation ?? null,
        verticalRatio: l.verticalRatio ?? null,
        strideM: l.strideLength != null ? Math.round(l.strideLength) / 100 : null,
        gapPaceMinPerKm: l.avgGradeAdjustedSpeed ? Math.round((1000 / (l.avgGradeAdjustedSpeed * 60)) * 100) / 100 : null,
      }));

      const zones = (Array.isArray(hrZones) ? hrZones : []).map((z) => ({
        zone: z.zoneNumber,
        secs: z.secsInZone,
        lowBpm: z.zoneLowBoundary,
      }));

      const payload = {
        activityId: id,
        fetchedAt: new Date().toISOString(),
        polyline,
        streams: extractStreams(details),
        splits,
        hrZones: zones,
      };

      writeFileSync(activityDetailPath(id), JSON.stringify(payload));
      enriched++;
    } catch (err) {
      console.warn(`Could not enrich activity ${id}: ${(err as Error).message}`);
    }
  }

  return { enriched, stillMissing: missing.length - enriched };
}
