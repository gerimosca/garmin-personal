-- Raw activities synced from Garmin Connect
CREATE TABLE IF NOT EXISTS activities (
  id INTEGER PRIMARY KEY,              -- Garmin activityId
  start_time TEXT NOT NULL,            -- ISO8601 local start
  type TEXT,                           -- e.g. running, cycling
  name TEXT,
  duration_s REAL,
  distance_m REAL,
  calories REAL,
  avg_hr REAL,
  max_hr REAL,
  avg_power REAL,
  training_load REAL,                  -- Garmin's own activityTrainingLoad if present
  tss REAL,                            -- resolved TSS used for PMC (native load or TRIMP estimate)
  tss_source TEXT,                     -- 'hr_tss' | 'garmin_load' | 'pace_estimate'
  start_lat REAL,                      -- for clustering activities run at the same place
  start_lon REAL,
  location_name TEXT,                  -- Garmin's own reverse-geocoded place name
  min_hr REAL,
  elevation_gain_m REAL,
  elevation_loss_m REAL,
  avg_cadence REAL,                    -- steps/min
  max_cadence REAL,
  avg_stride_m REAL,
  steps INTEGER,
  vo2max REAL,
  aerobic_effect REAL,                 -- Garmin's 0-5 Training Effect score; often absent (older uploads, some device types)
  anaerobic_effect REAL,
  training_effect_label TEXT,
  device_id TEXT,                      -- Garmin deviceId; resolved to a model name in exportSnapshot.ts
  raw_json TEXT NOT NULL,              -- full activity summary as returned by Garmin
  synced_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activities_start ON activities(start_time);

-- One row per calendar day with wellness metrics merged from several
-- Garmin endpoints (sleep, HRV, stress, body battery, SpO2, steps, RHR...)
CREATE TABLE IF NOT EXISTS daily_wellness (
  date TEXT PRIMARY KEY,               -- YYYY-MM-DD
  steps INTEGER,
  resting_hr REAL,
  sleep_score INTEGER,
  sleep_duration_s REAL,
  sleep_deep_s REAL,
  sleep_light_s REAL,
  sleep_rem_s REAL,
  sleep_awake_s REAL,
  hrv_last_night_avg REAL,
  hrv_status TEXT,                     -- BALANCED | UNBALANCED | LOW | ...
  stress_avg REAL,
  body_battery_high REAL,
  body_battery_low REAL,
  spo2_avg REAL,
  respiration_avg REAL,
  weight_kg REAL,
  sleep_incomplete INTEGER,            -- 1 = >30 min without heart rate inside the sleep window
  raw_json TEXT,                       -- merged raw payloads, for debugging
  synced_at TEXT NOT NULL
);

-- Daily Performance Management Chart: CTL (fitness) / ATL (fatigue) / TSB (form)
CREATE TABLE IF NOT EXISTS training_load (
  date TEXT PRIMARY KEY,
  daily_tss REAL NOT NULL DEFAULT 0,
  ctl REAL NOT NULL,
  atl REAL NOT NULL,
  tsb REAL NOT NULL,
  computed_at TEXT NOT NULL
);

-- Tracks last successfully synced date per data source, for incremental syncs
CREATE TABLE IF NOT EXISTS sync_state (
  source TEXT PRIMARY KEY,             -- 'activities' | 'wellness'
  last_synced_date TEXT,
  updated_at TEXT NOT NULL
);

-- Workouts we pushed to the watch, so we know what we're allowed to clean up later
CREATE TABLE IF NOT EXISTS pushed_workouts (
  workout_id TEXT PRIMARY KEY,
  name TEXT,
  scheduled_date TEXT,
  pushed_at TEXT NOT NULL,
  trained INTEGER NOT NULL DEFAULT 0
);
