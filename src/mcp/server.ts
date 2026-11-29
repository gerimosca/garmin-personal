import "dotenv/config";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { getDb } from "../db/db.js";
import { syncAll } from "../sync/syncAll.js";
import { getCurrentPmc, getPmcRange } from "../analytics/trainingLoad.js";
import { getAllTrends, getTrend } from "../analytics/trends.js";
import {
  pushRunningWorkout,
  listWorkouts,
  listScheduledWorkouts,
  unscheduleWorkout,
  deleteWorkoutTemplate,
  inspectWorkout,
} from "../workouts/push.js";

const server = new McpServer({ name: "garmin-personal", version: "0.1.0" });

function textResult(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

// ---------------------------------------------------------------------------
// Read tools
// ---------------------------------------------------------------------------

server.registerTool(
  "get_activities",
  {
    title: "Get recent activities",
    description:
      "Lists synced Garmin activities (runs, rides, etc.) ordered by most recent first, with duration, distance, HR and resolved TSS.",
    inputSchema: {
      limit: z.number().int().min(1).max(200).default(20).describe("Max activities to return"),
      type: z.string().optional().describe("Filter by activity type key, e.g. 'running', 'cycling'"),
    },
  },
  async ({ limit, type }) => {
    const db = getDb();
    const rows = type
      ? db
          .prepare(`SELECT * FROM activities WHERE type = ? ORDER BY start_time DESC LIMIT ?`)
          .all(type, limit)
      : db.prepare(`SELECT * FROM activities ORDER BY start_time DESC LIMIT ?`).all(limit);
    return textResult(rows);
  },
);

server.registerTool(
  "get_daily_wellness",
  {
    title: "Get daily wellness",
    description:
      "Returns synced wellness metrics (sleep, HRV, resting HR, stress, body battery, SpO2, respiration, steps) for a date range.",
    inputSchema: {
      start: z.string().describe("Start date, YYYY-MM-DD"),
      end: z.string().describe("End date, YYYY-MM-DD"),
    },
  },
  async ({ start, end }) => {
    const db = getDb();
    const rows = db
      .prepare(`SELECT * FROM daily_wellness WHERE date BETWEEN ? AND ? ORDER BY date ASC`)
      .all(start, end);
    return textResult(rows);
  },
);

server.registerTool(
  "get_training_load",
  {
    title: "Get training load (CTL/ATL/TSB)",
    description:
      "Returns the current fitness (CTL), fatigue (ATL) and form (TSB) from the Performance Management Chart, computed from synced activities' TSS.",
    inputSchema: {},
  },
  async () => textResult(getCurrentPmc()),
);

server.registerTool(
  "get_training_load_history",
  {
    title: "Get training load history",
    description: "Returns the day-by-day CTL/ATL/TSB series for a date range.",
    inputSchema: {
      start: z.string().describe("Start date, YYYY-MM-DD"),
      end: z.string().describe("End date, YYYY-MM-DD"),
    },
  },
  async ({ start, end }) => textResult(getPmcRange(start, end)),
);

server.registerTool(
  "get_wellness_trends",
  {
    title: "Get wellness trends",
    description:
      "Compares recent average (last N days) vs. a prior baseline window for sleep, HRV, resting HR, stress, body battery, SpO2 and respiration, to show if recovery is trending up or down. Omit `metric` to get all of them at once.",
    inputSchema: {
      metric: z
        .enum(["sleep_duration_s", "sleep_score", "hrv", "resting_hr", "stress", "body_battery_high", "spo2", "respiration"])
        .optional(),
      recentDays: z.number().int().min(1).max(60).default(7),
      baselineDays: z.number().int().min(1).max(120).default(21),
    },
  },
  async ({ metric, recentDays, baselineDays }) =>
    textResult(metric ? getTrend(metric, recentDays, baselineDays) : getAllTrends(recentDays, baselineDays)),
);

// ---------------------------------------------------------------------------
// Sync tools
// ---------------------------------------------------------------------------

server.registerTool(
  "sync_now",
  {
    title: "Sync now",
    description:
      "Pulls the latest activities and wellness data from Garmin Connect for the last N days and recomputes training load. Call this before answering if the data might be stale.",
    inputSchema: {
      days: z.number().int().min(1).max(90).default(14).describe("How many days back to sync"),
    },
  },
  async ({ days }) => textResult(await syncAll(days)),
);

// ---------------------------------------------------------------------------
// Workout push tools
// ---------------------------------------------------------------------------

server.registerTool(
  "push_running_workout",
  {
    title: "Push a running workout to the watch",
    description:
      "Creates a simple distance-goal running workout in Garmin Connect and schedules it on a date, so it syncs to the watch. For structured interval workouts, first call inspect_workout on a workout built by hand to learn the step format.",
    inputSchema: {
      name: z.string(),
      distanceMeters: z.number().positive(),
      description: z.string().optional(),
      date: z.string().describe("YYYY-MM-DD, the date to schedule it on"),
    },
  },
  async (args) => textResult(await pushRunningWorkout(args)),
);

server.registerTool(
  "list_workouts",
  {
    title: "List workout templates",
    description: "Lists workout templates stored in your Garmin Connect account.",
    inputSchema: { limit: z.number().int().min(1).max(200).default(50) },
  },
  async ({ limit }) => textResult(await listWorkouts(limit)),
);

server.registerTool(
  "list_scheduled_workouts",
  {
    title: "List scheduled workouts",
    description: "Lists workouts scheduled on the Garmin calendar between two dates.",
    inputSchema: { start: z.string(), end: z.string() },
  },
  async ({ start, end }) => textResult(await listScheduledWorkouts(start, end)),
);

server.registerTool(
  "unschedule_workout",
  {
    title: "Unschedule a workout",
    description: "Removes a scheduled calendar entry (by scheduledWorkoutId) without deleting the workout template.",
    inputSchema: { scheduledWorkoutId: z.union([z.string(), z.number()]) },
  },
  async ({ scheduledWorkoutId }) => textResult(await unscheduleWorkout(scheduledWorkoutId)),
);

server.registerTool(
  "delete_workout",
  {
    title: "Delete a workout template",
    description: "Permanently deletes a workout template (and any schedules pointing at it).",
    inputSchema: { workoutId: z.string() },
  },
  async ({ workoutId }) => {
    await deleteWorkoutTemplate(workoutId);
    return textResult({ deleted: workoutId });
  },
);

server.registerTool(
  "inspect_workout",
  {
    title: "Inspect a workout's raw structure",
    description:
      "Returns the full raw JSON of a workout, including its step/target/condition type IDs. Use this on a structured workout you built by hand in the Garmin Connect app to learn the exact format before generating similar workouts programmatically.",
    inputSchema: { workoutId: z.string() },
  },
  async ({ workoutId }) => textResult(await inspectWorkout(workoutId)),
);

const transport = new StdioServerTransport();
await server.connect(transport);
