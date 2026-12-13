import { parseSteps, type StepSpec } from "./structured.js";

/**
 * Checks a request to put a workout on the watch (a run, or a session on the
 * stationary bike), wherever it comes from (the app's button through
 * push-workout.yml, or Claude through the MCP server): everything is
 * validated here before anything reaches Garmin.
 */
export type WorkoutSport = "running" | "cycling";
export interface WorkoutRequest {
  name: string;
  sport: WorkoutSport;
  distanceMeters: number;
  date: string; // YYYY-MM-DD
  description: string;
  steps?: StepSpec[];
}

export function checkWorkoutRequest(
  input: { name?: unknown; sport?: unknown; distanceMeters?: unknown; date?: unknown; description?: unknown; steps?: unknown },
  now = new Date(),
): { request?: WorkoutRequest; problems: string[] } {
  const problems: string[] = [];
  const name = String(input.name ?? "").trim();
  const date = String(input.date ?? "").trim();
  const description = String(input.description ?? "").trim();
  const distanceMeters = Math.round(Number(input.distanceMeters));
  if (!name || name.length > 60) problems.push("name must be 1–60 chars");
  // Empty means running: copies of the app from before the bike don't send it.
  const sportIn = String(input.sport ?? "").trim() || "running";
  if (sportIn !== "running" && sportIn !== "cycling") problems.push("sport must be running or cycling");
  const sport: WorkoutSport = sportIn === "cycling" ? "cycling" : "running";

  // Optional step-by-step structure (JSON text), validated field by field.
  let steps: StepSpec[] | undefined;
  const rawSteps = typeof input.steps === "string" ? input.steps.trim() : input.steps != null ? JSON.stringify(input.steps) : "";
  if (rawSteps) {
    try {
      steps = parseSteps(rawSteps);
    } catch (err) {
      problems.push((err as Error).message);
    }
  }
  // The stationary bike has no distance or pace sensor: its workouts are
  // step by step, by time or until LAP, with no pace target.
  if (sport === "cycling") {
    const flat = (steps ?? []).flatMap((x) => (x.kind === "repeat" ? x.steps : [x]));
    if (!rawSteps) problems.push("a cycling workout needs steps");
    else if (flat.some((x) => x.pace || x.end.type === "distance")) problems.push("cycling steps go by time or lap, without pace");
  }
  // With steps the distance is only an estimate (0 for a workout that ends
  // when you press LAP): the steps decide what the watch does.
  if (rawSteps) {
    if (!Number.isFinite(distanceMeters) || distanceMeters < 0 || distanceMeters > 100000) problems.push("distance must be 0–100000 m");
  } else if (sport === "running" && (!Number.isFinite(distanceMeters) || distanceMeters < 500 || distanceMeters > 50000)) problems.push("distance must be 500–50000 m");

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + "T12:00:00Z"))) problems.push("date must be YYYY-MM-DD");
  else {
    const days = (Date.parse(date + "T12:00:00Z") - now.getTime()) / 86400000;
    if (days < -2 || days > 21) problems.push("date must be within the next 3 weeks");
  }
  if (description.length > 1000) problems.push("description too long");

  return problems.length ? { problems } : { request: { name, sport, distanceMeters, date, description, steps }, problems };
}
