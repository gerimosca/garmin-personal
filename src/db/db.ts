import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, "..", "..", "data");
const DB_PATH = join(DATA_DIR, "garmin.db");

let instance: DatabaseSync | undefined;

/** Returns a singleton SQLite connection, creating/migrating the schema on first use. */
export function getDb(): DatabaseSync {
  if (instance) return instance;

  mkdirSync(DATA_DIR, { recursive: true });
  instance = new DatabaseSync(DB_PATH);
  instance.exec("PRAGMA journal_mode = WAL;");
  instance.exec("PRAGMA foreign_keys = ON;");

  const schemaPath = join(__dirname, "schema.sql");
  const schema = readFileSync(schemaPath, "utf-8");
  instance.exec(schema);

  migrate(instance);

  return instance;
}

/** Adds columns introduced after a DB was first created (SQLite has no "ADD COLUMN IF NOT EXISTS"). */
function migrate(db: DatabaseSync): void {
  const cols = (db.prepare(`PRAGMA table_info(activities)`).all() as { name: string }[]).map((c) => c.name);
  const wanted: [string, string][] = [
    ["start_lat", "REAL"],
    ["start_lon", "REAL"],
    ["location_name", "TEXT"],
    ["min_hr", "REAL"],
    ["elevation_gain_m", "REAL"],
    ["elevation_loss_m", "REAL"],
    ["avg_cadence", "REAL"],
    ["max_cadence", "REAL"],
    ["avg_stride_m", "REAL"],
    ["steps", "INTEGER"],
    ["vo2max", "REAL"],
    ["aerobic_effect", "REAL"],
    ["anaerobic_effect", "REAL"],
    ["training_effect_label", "TEXT"],
    ["device_id", "TEXT"],
  ];
  for (const [name, type] of wanted) {
    if (!cols.includes(name)) {
      db.exec(`ALTER TABLE activities ADD COLUMN ${name} ${type}`);
    }
  }
  const wcols = (db.prepare(`PRAGMA table_info(daily_wellness)`).all() as { name: string }[]).map((c) => c.name);
  if (!wcols.includes("sleep_incomplete")) db.exec(`ALTER TABLE daily_wellness ADD COLUMN sleep_incomplete INTEGER`);
}

export function closeDb(): void {
  instance?.close();
  instance = undefined;
}
