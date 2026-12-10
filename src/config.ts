import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { CHANNELS, CONFIG_FILE_NAME, type Channel } from "./constants.js";
import { resolvePlatform, type Platform } from "./platform.js";

export interface TrialBootConfig {
  /** Set to false to skip the trial boot (not recommended). */
  enabled: boolean;
  /**
   * Executable to start. Default: `<installDir>/current/FXServer.exe` on Windows,
   * `<installDir>/current/run.sh` on Linux. `{current}` and `{build}` placeholders are expanded.
   */
  command?: string;
  /** Arguments passed to the server. `{current}`, `{build}` and `{serverData}` are expanded. */
  args: string[];
  /** Give up (and roll back) if the success pattern has not appeared within this many seconds. */
  timeoutSeconds: number;
  /** After the success pattern appears, keep watching this long for crashes / error patterns. */
  stableSeconds: number;
  /** Regex (string) that marks a successful boot. */
  successPattern: string;
  /** Regexes (strings) that mark a failed boot as soon as they appear. */
  failurePatterns: string[];
}

export interface FxupConfig {
  /** Directory holding `artifacts/<build>/` and the `current` link. */
  installDir: string;
  /** Server data folder (contains server.cfg / resources). Working directory of the trial boot. */
  serverDataPath: string;
  platform: Platform;
  /** Default channel for `fxup update`. */
  channel: Channel;
  /** How many installed builds to keep (current and previous are never removed). 0 = keep all. */
  keepBuilds: number;
  trialBoot: TrialBootConfig;
  /** Absolute path of the config file this was loaded from, if any. */
  configPath: string | undefined;
}

export const DEFAULT_TRIAL_BOOT: TrialBootConfig = {
  enabled: true,
  args: ["+set", "sv_lan", "1", "+exec", "server.cfg"],
  timeoutSeconds: 180,
  stableSeconds: 60,
  successPattern: "Started resource",
  failurePatterns: ["Segmentation fault", "SIGSEGV", "Unhandled exception", "FATAL ERROR", "Could not bind on"],
};

/** The JSON written by `fxup init`. Paths are relative to the config file. */
export function defaultConfigJson(): Record<string, unknown> {
  return {
    installDir: ".",
    serverDataPath: "./server-data",
    platform: "auto",
    channel: "recommended",
    keepBuilds: 3,
    trialBoot: { ...DEFAULT_TRIAL_BOOT },
  };
}

function fail(path: string | undefined, msg: string): never {
  throw new Error(`Invalid config${path ? ` (${path})` : ""}: ${msg}`);
}

function validateRegex(path: string | undefined, field: string, value: string): void {
  try {
    new RegExp(value);
  } catch (err) {
    fail(path, `${field} is not a valid regular expression: ${(err as Error).message}`);
  }
}

/**
 * Turn raw JSON (possibly partial) into a full config. Relative paths are
 * resolved against `baseDir` (the config file's directory, or the cwd).
 */
export function normalizeConfig(raw: unknown, baseDir: string, configPath?: string): FxupConfig {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw)) fail(configPath, "top level must be a JSON object");
  const r = raw as Record<string, unknown>;

  const str = (key: string, def: string): string => {
    const v = r[key];
    if (v === undefined) return def;
    if (typeof v !== "string" || v.length === 0) fail(configPath, `"${key}" must be a non-empty string`);
    return v;
  };
  const abs = (p: string) => (isAbsolute(p) ? p : resolve(baseDir, p));

  const channel = str("channel", "recommended");
  if (!(CHANNELS as readonly string[]).includes(channel)) {
    fail(configPath, `"channel" must be one of ${CHANNELS.join(", ")}`);
  }
  let platform: Platform;
  try {
    platform = resolvePlatform(str("platform", "auto"));
  } catch (err) {
    fail(configPath, (err as Error).message);
  }

  const keepRaw = r["keepBuilds"] ?? 3;
  if (typeof keepRaw !== "number" || !Number.isInteger(keepRaw) || keepRaw < 0) {
    fail(configPath, `"keepBuilds" must be a non-negative integer`);
  }

  const tbRaw = r["trialBoot"] ?? {};
  if (typeof tbRaw !== "object" || tbRaw === null || Array.isArray(tbRaw)) {
    fail(configPath, `"trialBoot" must be an object`);
  }
  const tb = { ...DEFAULT_TRIAL_BOOT, ...(tbRaw as Partial<TrialBootConfig>) };
  if (typeof tb.enabled !== "boolean") fail(configPath, `"trialBoot.enabled" must be true or false`);
  if (tb.command !== undefined && (typeof tb.command !== "string" || tb.command.length === 0)) {
    fail(configPath, `"trialBoot.command" must be a non-empty string`);
  }
  if (!Array.isArray(tb.args) || !tb.args.every((a) => typeof a === "string")) {
    fail(configPath, `"trialBoot.args" must be an array of strings`);
  }
  for (const key of ["timeoutSeconds", "stableSeconds"] as const) {
    const v = tb[key];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      fail(configPath, `"trialBoot.${key}" must be a non-negative number`);
    }
  }
  if (tb.timeoutSeconds <= 0) fail(configPath, `"trialBoot.timeoutSeconds" must be greater than 0`);
  if (typeof tb.successPattern !== "string" || tb.successPattern.length === 0) {
    fail(configPath, `"trialBoot.successPattern" must be a non-empty string`);
  }
  validateRegex(configPath, "trialBoot.successPattern", tb.successPattern);
  if (!Array.isArray(tb.failurePatterns) || !tb.failurePatterns.every((p) => typeof p === "string")) {
    fail(configPath, `"trialBoot.failurePatterns" must be an array of strings`);
  }
  tb.failurePatterns.forEach((p, i) => validateRegex(configPath, `trialBoot.failurePatterns[${i}]`, p));

  return {
    installDir: abs(str("installDir", ".")),
    serverDataPath: abs(str("serverDataPath", "./server-data")),
    platform,
    channel: channel as Channel,
    keepBuilds: keepRaw,
    trialBoot: tb,
    configPath,
  };
}

/** Find fxup.json: explicit path, else `./fxup.json`. Missing file = defaults relative to cwd. */
export async function loadConfig(explicitPath?: string, cwd = process.cwd()): Promise<FxupConfig> {
  const path = explicitPath ? resolve(cwd, explicitPath) : resolve(cwd, CONFIG_FILE_NAME);
  if (!existsSync(path)) {
    if (explicitPath) throw new Error(`Config file not found: ${path}`);
    return normalizeConfig({}, cwd, undefined);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    throw new Error(`Could not parse ${path}: ${(err as Error).message}`);
  }
  return normalizeConfig(raw, dirname(path), path);
}

export async function writeDefaultConfig(path: string, force = false): Promise<void> {
  if (existsSync(path) && !force) throw new Error(`${path} already exists (use --force to overwrite)`);
  await writeFile(path, JSON.stringify(defaultConfigJson(), null, 2) + "\n", "utf8");
}
