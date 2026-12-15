import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { parseEnv } from "node:util";
import { MAX_PERIOD_MS } from "./replay.ts";

export type Config = {
  port: number;
  replayFile: string;
  periodMs: number | undefined;
  repo: string | undefined;
  pi: string | undefined;
  iface: string | undefined;
  country: string | undefined;
};

type Vars = Record<string, string | undefined>;

function int(name: string, value: string | undefined, max: number): number | undefined {
  if (value === undefined || value === "") return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`${name} must be an integer from 1 to ${max}`);
  return n;
}

/** ui.env values, overridden by the environment. Relative paths are from the repo root. */
export function loadConfig(file: Vars, env: Vars, root: string): Config {
  const get = (k: string) => env[k] ?? file[k];
  const nonEmpty = (k: string) => get(k) || undefined;
  const replay = get("WSA_REPLAY") || "fixtures/jsonl/pi-capture.jsonl";
  const repo = nonEmpty("WSA_REPO");
  return {
    port: int("WSA_UI_PORT", get("WSA_UI_PORT"), 65535) ?? 8787,
    replayFile: isAbsolute(replay) ? replay : join(root, replay),
    periodMs: int("WSA_REPLAY_PERIOD_MS", get("WSA_REPLAY_PERIOD_MS"), MAX_PERIOD_MS),
    repo: repo === undefined || isAbsolute(repo) ? repo : join(root, repo),
    pi: nonEmpty("WSA_PI"),
    iface: nonEmpty("WSA_IFACE"),
    country: nonEmpty("WSA_COUNTRY"),
  };
}

/** The config from root's ui.env, if there is one, and the environment. */
export function readConfig(root: string, env: Vars = process.env): Config {
  const file = join(root, "ui.env");
  return loadConfig(existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {}, env, root);
}

/** Ends the process with one line, for a mistake the user can fix. */
export function fail(message: string): never {
  console.error(`wsa-ui: ${message}`);
  process.exit(1);
}

/** readConfig, or fail. */
export function configOrExit(root: string): Config {
  try {
    return readConfig(root);
  } catch (e) {
    return fail((e as Error).message);
  }
}

/** Origins the bridge's own page has, as a browser writes them (no :80). */
export function allowedOrigins(port: number): string[] {
  return ["127.0.0.1", "localhost"].map((h) => new URL(`http://${h}:${port}`).origin);
}
