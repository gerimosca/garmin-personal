import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getGarminClient, rawGet } from "../garmin/client.js";
import { getDb } from "../db/db.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const WEATHER_PATH = join(__dirname, "..", "..", "docs", "data", "weather.json");

/** Weather at the start of a run, metric. `null` = Garmin has none (indoor, no GPS, old). */
export interface RunWeather {
  tempC: number | null;
  feelsC: number | null;
  dewC: number | null;
  humidity: number | null; // %
  windKmh: number | null;
  desc: string | null;
  station: string | null;
}

interface GarminWeather {
  temp?: number | null; // °F
  apparentTemp?: number | null; // °F
  dewPoint?: number | null; // °F
  relativeHumidity?: number | null;
  windSpeed?: number | null; // mph
  weatherStationDTO?: { name?: string | null } | null;
  weatherTypeDTO?: { desc?: string | null } | null;
}

const fToC = (f: number | null | undefined) => (f == null ? null : Math.round(((f - 32) * 5) / 9 * 10) / 10);

/** Garmin's English sky descriptions → Spanish. Unknown ones pass through. */
const DESC_ES: Record<string, string> = {
  "Fair": "Despejado", "Clear": "Despejado", "Mostly Clear": "Mayormente despejado", "Sunny": "Soleado", "Mostly Sunny": "Mayormente soleado",
  "Partly Cloudy": "Parcialmente nublado", "Mostly Cloudy": "Mayormente nublado", "Cloudy": "Nublado", "Overcast": "Cubierto",
  "Fog": "Niebla", "Haze": "Neblina", "Mist": "Neblina", "Light Rain": "Lluvia débil", "Rain": "Lluvia", "Heavy Rain": "Lluvia fuerte",
  "Showers": "Chubascos", "Light Showers": "Chubascos débiles", "Drizzle": "Llovizna", "Thunderstorm": "Tormenta", "Snow": "Nieve", "Windy": "Ventoso",
};

export function readWeatherFile(): Record<string, RunWeather | null> {
  try {
    return existsSync(WEATHER_PATH) ? (JSON.parse(readFileSync(WEATHER_PATH, "utf8")) as Record<string, RunWeather | null>) : {};
  } catch {
    return {};
  }
}

/**
 * Fetches the weather Garmin recorded for each outdoor activity (its own
 * weather-service: nearest station at the start time — no third party gets
 * your location). Kept in docs/data/weather.json, which is committed, so each
 * activity is fetched once ever; `limit` per run spreads the backfill.
 */
export async function syncRunWeather(limit = 40): Promise<{ fetched: number; stillMissing: number }> {
  const db = getDb();
  const ids = (db.prepare(`SELECT id FROM activities WHERE start_lat IS NOT NULL ORDER BY start_time DESC`).all() as { id: number }[]).map((r) => String(r.id));
  const store = readWeatherFile();
  const missing = ids.filter((id) => !(id in store));
  if (!missing.length) return { fetched: 0, stillMissing: 0 };

  const gc = await getGarminClient();
  let fetched = 0;
  for (const id of missing.slice(0, limit)) {
    try {
      const w = await rawGet<GarminWeather | null>(gc, `/weather-service/weather/${id}`);
      const desc = w?.weatherTypeDTO?.desc ?? null;
      store[id] = w && w.temp != null
        ? {
            tempC: fToC(w.temp),
            feelsC: fToC(w.apparentTemp),
            dewC: fToC(w.dewPoint),
            humidity: w.relativeHumidity ?? null,
            windKmh: w.windSpeed == null ? null : Math.round(w.windSpeed * 1.609),
            desc: desc ? DESC_ES[desc] ?? desc : null,
            station: w.weatherStationDTO?.name ?? null,
          }
        : null;
      fetched++;
    } catch (e) {
      // Leave it missing (retried next run) unless Garmin says there's nothing.
      if (/404/.test(String((e as Error).message))) { store[id] = null; fetched++; }
    }
  }
  mkdirSync(dirname(WEATHER_PATH), { recursive: true });
  // Stable order keeps the committed diff small.
  const sorted = Object.fromEntries(Object.keys(store).sort().map((k) => [k, store[k]]));
  writeFileSync(WEATHER_PATH, JSON.stringify(sorted) + "\n");
  return { fetched, stillMissing: missing.length - fetched };
}
