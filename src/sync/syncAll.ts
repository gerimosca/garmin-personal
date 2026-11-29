import { syncActivities } from "./syncActivities.js";
import { syncWellness } from "./syncWellness.js";
import { recomputeTrainingLoad } from "../analytics/trainingLoad.js";
import { addDays, toDateStr } from "../util/date.js";

/**
 * Full personal sync: activities + wellness for the last `days` days, then
 * recompute the training-load (CTL/ATL/TSB) series from scratch.
 *
 * `activityLimit` defaults high (500) rather than to a small recent window
 * on purpose: this is a single list-endpoint call regardless of size (not
 * one call per activity), and CI runs with an ephemeral, un-persisted local
 * DB (see .github/workflows/sync.yml) — so every run needs enough activities
 * to reconstruct the athlete's full history, not just what's new.
 */
export async function syncAll(days = 14, activityLimit = 500): Promise<{ activities: number; wellness: number }> {
  const end = toDateStr(new Date());
  const start = toDateStr(addDays(new Date(), -days));

  const [activities, wellness] = [await syncActivities(activityLimit), await syncWellness(start, end)];
  recomputeTrainingLoad();

  return { activities: activities.synced, wellness: wellness.synced };
}
