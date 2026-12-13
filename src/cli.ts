import "dotenv/config";
import { syncAll } from "./sync/syncAll.js";
import { getGarminClient, rawGet } from "./garmin/client.js";
import { getCurrentPmc } from "./analytics/trainingLoad.js";
import { getAllTrends } from "./analytics/trends.js";
import { getDb, closeDb } from "./db/db.js";
import { inspectWorkout, pushWorkout, listCalendarWorkouts } from "./workouts/push.js";
import { addDays, toDateStr } from "./util/date.js";
import { checkWorkoutRequest } from "./workouts/request.js";
import { buildSnapshot } from "./export/exportSnapshot.js";
import { enrichActivityDetails } from "./sync/syncActivityDetails.js";
import { syncRunWeather } from "./sync/syncWeather.js";
import { syncGear } from "./sync/syncGear.js";
import { updateWellnessArchive } from "./export/wellnessArchive.js";

const [, , cmd, ...args] = process.argv;

async function main() {
  switch (cmd) {
    case "login": {
      const gc = await getGarminClient();
      const profile = await gc.getUserProfile();
      console.log(`Logged in as ${profile.fullName} (${profile.displayName}). Session cached in data/tokens/.`);
      break;
    }

    case "sync": {
      const days = args[0] ? Number(args[0]) : 14;
      const activityLimit = args[1] ? Number(args[1]) : 500;
      console.log(`Syncing last ${days} day(s) of wellness + up to ${activityLimit} activities from Garmin Connect...`);
      const result = await syncAll(days, activityLimit);
      console.log(`Done. Activities synced: ${result.activities}, wellness days synced: ${result.wellness}.`);
      break;
    }

    case "status": {
      const pmc = getCurrentPmc();
      const trends = getAllTrends();
      console.log("=== Training Load (PMC) ===");
      if (pmc) {
        console.log(
          `Date: ${pmc.date}  CTL(fitness): ${pmc.ctl.toFixed(1)}  ATL(fatigue): ${pmc.atl.toFixed(1)}  TSB(form): ${pmc.tsb.toFixed(1)}`,
        );
      } else {
        console.log("No data yet. Run `npm run sync` first.");
      }
      console.log("\n=== Wellness Trends (last 7d vs prior 21d) ===");
      for (const t of trends) {
        if (t.recentAvg == null) continue;
        const arrow = t.deltaPct == null ? "" : t.deltaPct > 0 ? "▲" : t.deltaPct < 0 ? "▼" : "=";
        console.log(
          `${t.metric.padEnd(18)} recent=${t.recentAvg.toFixed(1)}  baseline=${t.baselineAvg?.toFixed(1) ?? "n/a"}  ${arrow} ${t.deltaPct?.toFixed(1) ?? "n/a"}%`,
        );
      }
      break;
    }

    case "delete-activities": {
      const ids = (args[0] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      if (!ids.length) {
        console.error("Usage: npm run cli -- delete-activities <id1,id2,...>");
        process.exit(1);
      }
      const gc = await getGarminClient();
      const db = getDb();
      let ok = 0;
      const failed: string[] = [];
      for (const idStr of ids) {
        const id = Number(idStr);
        try {
          await gc.deleteActivity({ activityId: id });
          db.prepare(`DELETE FROM activities WHERE id = ?`).run(id);
          console.log(`Deleted ${id} from Garmin Connect + local DB.`);
          ok++;
        } catch (err) {
          console.error(`FAILED to delete ${id}: ${(err as Error).message}`);
          failed.push(idStr);
        }
        // Be gentle with Garmin's rate limiter on a destructive batch call.
        await new Promise((r) => setTimeout(r, 1500));
      }
      console.log(`Done. Deleted ${ok}/${ids.length}.${failed.length ? ` Failed: ${failed.join(", ")}` : ""}`);
      break;
    }

    case "inspect-activity": {
      const activityId = args[0];
      const kind = args[1] ?? "full"; // full | details | splits | hrzones
      if (!activityId) {
        console.error("Usage: npm run cli -- inspect-activity <activityId> [full|details|splits|hrzones]");
        process.exit(1);
      }
      const gc = await getGarminClient();
      const paths: Record<string, string> = {
        full: `/activity-service/activity/${activityId}`,
        details: `/activity-service/activity/${activityId}/details?maxChartSize=2000&maxPolylineSize=4000`,
        splits: `/activity-service/activity/${activityId}/splits`,
        hrzones: `/activity-service/activity/${activityId}/hrTimeInZones`,
      };
      const data = await rawGet(gc, paths[kind]);
      console.log(JSON.stringify(data, null, 2));
      break;
    }

    case "inspect-workout": {
      const workoutId = args[0];
      if (!workoutId) {
        console.error("Usage: npm run cli -- inspect-workout <workoutId>");
        process.exit(1);
      }
      const detail = await inspectWorkout(workoutId);
      console.log(JSON.stringify(detail, null, 2));
      break;
    }

    case "push-workout": {
      // Called by .github/workflows/push-workout.yml (the PWA's "Enviar al
      // reloj" button). Inputs arrive as env vars — never interpolated into a
      // shell — and are validated here before anything touches Garmin.
      const { request, problems } = checkWorkoutRequest({
        name: process.env.WK_NAME ?? args[0],
        sport: process.env.WK_SPORT,
        distanceMeters: process.env.WK_DISTANCE_M ?? args[1],
        date: process.env.WK_DATE ?? args[2],
        description: process.env.WK_DESC ?? args[3],
        steps: process.env.WK_STEPS,
      });
      if (!request) {
        console.error("Invalid workout: " + problems.join("; "));
        process.exit(1);
      }
      const res = await pushWorkout(request);
      if (res.status === "already-scheduled") console.log(`Already scheduled on ${res.scheduledDate}: "${request.name}" — nothing to do.`);
      else console.log(`Scheduled ${request.sport} "${request.name}" (${request.steps ? request.steps.length + " steps" : request.distanceMeters + " m"}) on ${res.scheduledDate} — workout ${res.workoutId}.`);
      break;
    }

    case "export": {
      const snapshot = buildSnapshot();
      console.log(JSON.stringify(snapshot, null, 2));
      break;
    }

    case "enrich": {
      const limit = args[0] ? Number(args[0]) : 5;
      const result = await enrichActivityDetails(limit);
      console.log(`Enriched ${result.enriched} activities (mapa/splits/zonas de FC). ${result.stillMissing} faltan.`);
      break;
    }

    case "weather": {
      const limit = args[0] ? Number(args[0]) : 40;
      const r = await syncRunWeather(limit);
      console.log(`Weather: ${r.fetched} fetched, ${r.stillMissing} still missing.`);
      break;
    }

    case "gear": {
      const r = await syncGear();
      console.log(`Gear: ${r.shoes} pair(s) of shoes${r.changed ? " (updated)" : ", no change"}.`);
      break;
    }

    case "export-pages": {
      const { writeFileSync, mkdirSync, readFileSync, existsSync } = await import("node:fs");
      const { dirname, join } = await import("node:path");
      const { fileURLToPath } = await import("node:url");
      const here = dirname(fileURLToPath(import.meta.url));
      const outPath = join(here, "..", "docs", "data", "snapshot.json");
      mkdirSync(dirname(outPath), { recursive: true });
      // Workouts on the Garmin calendar, last week to 4 weeks ahead. If Garmin
      // doesn't answer, keep the last published list instead of blanking it.
      let prevSnapshot: Record<string, unknown> = {};
      try { prevSnapshot = existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : {}; } catch { prevSnapshot = {}; }
      let scheduledWorkouts: unknown = prevSnapshot.scheduledWorkouts ?? null;
      try {
        scheduledWorkouts = await listCalendarWorkouts(toDateStr(addDays(new Date(), -7)), toDateStr(addDays(new Date(), 28)));
      } catch (err) {
        console.warn("Could not read the Garmin calendar, keeping the previous list:", (err as Error).message);
      }
      // Garmin's own race predictions (Forerunner 265: from VO2 max, recent
      // runs and training history), in seconds per distance in km.
      let racePredictions: unknown = prevSnapshot.racePredictions ?? null;
      try {
        const gc = await getGarminClient();
        const profile = (await gc.getUserProfile()) as unknown as { displayName?: string };
        if (profile.displayName) {
          const r = await rawGet<Record<string, unknown>>(gc, `/metrics-service/metrics/racepredictions/latest/${encodeURIComponent(profile.displayName)}`);
          const sec = (v: unknown) => (typeof v === "number" && v > 0 ? Math.round(v) : null);
          const seconds = { "5": sec(r?.time5K), "10": sec(r?.time10K), "21.1": sec(r?.timeHalfMarathon), "42.2": sec(r?.timeMarathon) };
          if (Object.values(seconds).some((v) => v != null)) racePredictions = { date: typeof r.calendarDate === "string" ? r.calendarDate : null, seconds };
        }
      } catch (err) {
        console.warn("Could not read Garmin race predictions, keeping the previous ones:", (err as Error).message);
      }
      const archive = updateWellnessArchive();
      console.log(`Wellness archive: ${archive.days} days${archive.changed ? " (updated)" : ", no change"}.`);
      const snapshot = { ...buildSnapshot(), scheduledWorkouts, racePredictions };
      writeFileSync(outPath, JSON.stringify(snapshot)); // minified: the page reads it, nobody edits it
      console.log(`Wrote ${outPath}`);
      break;
    }

    case "backfill-location": {
      const db = getDb();
      const rows = db
        .prepare(`SELECT id, raw_json FROM activities WHERE location_name IS NULL`)
        .all() as { id: number; raw_json: string }[];
      const update = db.prepare(
        `UPDATE activities SET start_lat = ?, start_lon = ?, location_name = ? WHERE id = ?`,
      );
      let updated = 0;
      for (const row of rows) {
        const raw = JSON.parse(row.raw_json) as {
          startLatitude?: number;
          startLongitude?: number;
          locationName?: string;
        };
        if (raw.locationName == null && raw.startLatitude == null) continue;
        update.run(raw.startLatitude ?? null, raw.startLongitude ?? null, raw.locationName ?? null, row.id);
        updated++;
      }
      console.log(`Backfilled location on ${updated}/${rows.length} activities missing it.`);
      break;
    }

    default:
      console.log(
        `Usage: tsx src/cli.ts <login|sync [days]|status|export|export-pages|backfill-location|inspect-workout <id>|push-workout <name> <meters> <YYYY-MM-DD> [description]>`,
      );
  }

  closeDb();
}

main().catch((err) => {
  console.error("Error:", err);
  process.exit(1);
});
