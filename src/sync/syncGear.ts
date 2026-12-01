import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getGarminClient, rawGet } from "../garmin/client.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const GEAR_PATH = join(__dirname, "..", "..", "docs", "data", "gear.json");

/** Default replacement distance when the pair has no limit set in Garmin. */
const DEFAULT_MAX_KM = 700;

/** One pair of shoes as the dashboard needs it. */
export interface Shoe {
  uuid: string;
  name: string;
  status: "active" | "retired";
  km: number; // Garmin's total: only activities assigned to this pair
  runs: number;
  maxKm: number;
  maxFromGarmin: boolean; // false = DEFAULT_MAX_KM, the user never set one
  since: string | null; // YYYY-MM-DD
  until: string | null;
}

interface GarminGear {
  uuid?: string;
  displayName?: string | null;
  customMakeModel?: string | null;
  gearMakeName?: string | null;
  gearModelName?: string | null;
  gearTypeName?: string | null;
  gearStatusName?: string | null;
  maximumMeters?: number | null;
  dateBegin?: string | null;
  dateEnd?: string | null;
}

interface GarminGearStats {
  totalDistance?: number | null; // meters
  totalActivities?: number | null;
}

const day = (s: string | null | undefined) => (s ? s.slice(0, 10) : null);

/**
 * Reads the shoes registered in Garmin Connect (Equipo → Calzado) with
 * Garmin's own km per pair, and writes docs/data/gear.json. The file only
 * changes when something real changes (no timestamp inside), so the hourly
 * sync doesn't commit it for nothing.
 */
export async function syncGear(): Promise<{ shoes: number; changed: boolean }> {
  const gc = await getGarminClient();
  const profile = (await gc.getUserProfile()) as unknown as { profileId?: number; id?: number };
  const pk = profile.profileId ?? profile.id;
  const all = await rawGet<GarminGear[]>(gc, `/gear-service/gear/filterGear?userProfilePk=${pk}`);

  const shoes: Shoe[] = [];
  for (const g of all || []) {
    if (!g.uuid || (g.gearTypeName && !/shoe/i.test(g.gearTypeName))) continue;
    let stats: GarminGearStats = {};
    try {
      stats = await rawGet<GarminGearStats>(gc, `/gear-service/gear/stats/${g.uuid}`);
    } catch {
      /* a pair with no runs yet can 404: keep it at 0 km */
    }
    const make = [g.gearMakeName, g.gearModelName].filter((x) => x && !/^unknown|^other/i.test(x)).join(" ");
    const maxM = g.maximumMeters && g.maximumMeters > 0 ? g.maximumMeters : null;
    shoes.push({
      uuid: g.uuid,
      name: g.displayName || g.customMakeModel || make || "Zapatillas",
      status: /retired/i.test(g.gearStatusName || "") ? "retired" : "active",
      km: Math.round(((stats.totalDistance || 0) / 1000) * 10) / 10,
      runs: stats.totalActivities || 0,
      maxKm: maxM ? Math.round(maxM / 1000) : DEFAULT_MAX_KM,
      maxFromGarmin: maxM != null,
      since: day(g.dateBegin),
      until: day(g.dateEnd),
    });
  }
  shoes.sort((a, b) => (a.status === b.status ? b.km - a.km : a.status === "active" ? -1 : 1));

  const next = JSON.stringify({ shoes }, null, 2) + "\n";
  const prev = existsSync(GEAR_PATH) ? readFileSync(GEAR_PATH, "utf8") : "";
  const changed = next !== prev;
  if (changed) writeFileSync(GEAR_PATH, next);
  return { shoes: shoes.length, changed };
}
