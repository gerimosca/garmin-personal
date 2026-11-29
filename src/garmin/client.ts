import { GarminConnect } from "garmin-connect";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import "dotenv/config";
import { RAW_ENDPOINTS } from "./endpoints.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TOKEN_DIR = join(__dirname, "..", "..", "data", "tokens");

let cached: GarminConnect | undefined;

/**
 * Returns a logged-in GarminConnect client. Session tokens are cached to
 * disk (data/tokens/) so we only hit Garmin's login flow once; subsequent
 * runs restore the session and the library auto-refreshes the OAuth2
 * access token as needed.
 */
export async function getGarminClient(): Promise<GarminConnect> {
  if (cached) return cached;

  const domain = (process.env.GARMIN_DOMAIN as "garmin.com" | "garmin.cn") || "garmin.com";
  const gc = new GarminConnect(
    { username: process.env.GARMIN_EMAIL ?? "", password: process.env.GARMIN_PASSWORD ?? "" },
    domain,
  );

  mkdirSync(TOKEN_DIR, { recursive: true });

  if (existsSync(join(TOKEN_DIR, "oauth2_token.json")) && existsSync(join(TOKEN_DIR, "oauth1_token.json"))) {
    try {
      gc.loadTokenByFile(TOKEN_DIR);
      // Confirm the restored session actually works before trusting it.
      await gc.getUserProfile();
      // Re-export even on a successful restore: the library may have
      // refreshed the short-lived OAuth2 access token in memory, and CI
      // persists this directory via a rolling cache key (see
      // .github/workflows/sync.yml) — only the freshest file on disk at the
      // end of a run gets picked up by the next one.
      gc.exportTokenToFile(TOKEN_DIR);
      cached = gc;
      return gc;
    } catch (err) {
      console.warn("Cached Garmin session is invalid, logging in again:", (err as Error).message);
    }
  }

  if (!process.env.GARMIN_EMAIL || !process.env.GARMIN_PASSWORD) {
    throw new Error(
      "No valid cached session and GARMIN_EMAIL/GARMIN_PASSWORD are not set in .env. " +
        "Copy .env.example to .env and fill in your Garmin Connect credentials.",
    );
  }

  await gc.login();
  gc.exportTokenToFile(TOKEN_DIR);
  cached = gc;
  return gc;
}

/**
 * Calls an undocumented Garmin Connect endpoint (see endpoints.ts) relative
 * to the connectapi host, reusing the authenticated session/axios instance.
 */
export async function rawGet<T>(gc: GarminConnect, path: string): Promise<T> {
  const base = (gc as unknown as { client: { url: { GC_API: string } } }).client.url.GC_API;
  return gc.get<T>(`${base}${path}`);
}

export async function rawPost<T>(gc: GarminConnect, path: string, body: unknown): Promise<T> {
  const base = (gc as unknown as { client: { url: { GC_API: string } } }).client.url.GC_API;
  return gc.post<T>(`${base}${path}`, body);
}

export async function rawDelete<T>(gc: GarminConnect, path: string): Promise<T> {
  const base = (gc as unknown as { client: { url: { GC_API: string } } }).client.url.GC_API;
  const http = (gc as unknown as { client: { delete<U>(url: string): Promise<U> } }).client;
  return http.delete<T>(`${base}${path}`);
}

export { RAW_ENDPOINTS };
