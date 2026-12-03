import { parseSteps, type StepSpec } from "./structured.js";

/**
 * Checks a request to put a running workout on the watch, wherever it comes
 * from (the app's button through push-workout.yml, or Claude through the MCP
 * server): everything is validated here before anything reaches Garmin.
 */
export interface WorkoutRequest {
  name: string;
  distanceMeters: number;
  date: string; // YYYY-MM-DD
  description: string;
  steps?: StepSpec[];
}

export function checkWorkoutRequest(
  input: { name?: unknown; distanceMeters?: unknown; date?: unknown; description?: unknown; steps?: unknown },
  now = new Date(),
): { request?: WorkoutRequest; problems: string[] } {
  const problems: string[] = [];
  const name = String(input.name ?? "").trim();
  const date = String(input.date ?? "").trim();
  const description = String(input.description ?? "").trim();
  const distanceMeters = Math.round(Number(input.distanceMeters));
  if (!name || name.length > 60) problems.push("name must be 1–60 chars");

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
  // With steps the distance is only an estimate (0 for a workout that ends
  // when you press LAP): the steps decide what the watch does.
  if (rawSteps) {
    if (!Number.isFinite(distanceMeters) || distanceMeters < 0 || distanceMeters > 100000) problems.push("distance must be 0–100000 m");
  } else if (!Number.isFinite(distanceMeters) || distanceMeters < 500 || distanceMeters > 50000) problems.push("distance must be 500–50000 m");

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + "T12:00:00Z"))) problems.push("date must be YYYY-MM-DD");
  else {
    const days = (Date.parse(date + "T12:00:00Z") - now.getTime()) / 86400000;
    if (days < -2 || days > 21) problems.push("date must be within the next 3 weeks");
  }
  if (description.length > 1000) problems.push("description too long");

  return problems.length ? { problems } : { request: { name, distanceMeters, date, description, steps }, problems };
}
