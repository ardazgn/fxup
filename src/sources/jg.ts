import { JG_ARTIFACTS_JSON_URL } from "../constants.js";
import { fetchJson } from "../http.js";
import type { Platform } from "../platform.js";

export interface BrokenRange {
  from: number;
  to: number;
  reason: string;
  /** Platforms the report applies to. Both, unless the reason clearly says otherwise. */
  platforms: Platform[];
}

export interface JgDb {
  recommended: number | undefined;
  broken: BrokenRange[];
}

/**
 * JG's reasons are free text. A few entries say a build only failed on one OS,
 * e.g. "Failed Linux build (works OK if using Windows!)". Only those explicit
 * phrasings narrow the platform: "works OK if using <OS>", a reason that starts with
 * "[Failed] <OS> build" / "<OS> server", or "... on <OS> artifacts".
 * Everything else is treated as broken everywhere (the safe default).
 */
export function platformsFromReason(reason: string): Platform[] {
  const okOn = reason.match(/works OK (?:if )?(?:using|on) (Windows|Linux)/i)?.[1]?.toLowerCase();
  if (okOn === "windows") return ["linux"];
  if (okOn === "linux") return ["windows"];
  const only =
    reason.match(/^(?:Failed )?(Windows|Linux) (?:build|server)\b/i) ??
    reason.match(/\bon (Windows|Linux) artifacts\b/i);
  const os = only?.[1]?.toLowerCase();
  if (os === "windows") return ["windows"];
  if (os === "linux") return ["linux"];
  return ["windows", "linux"];
}

function parseRange(value: unknown): { from: number; to: number } | undefined {
  const s = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  const m = s.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
  if (!m?.[1]) return undefined;
  const from = Number(m[1]);
  const to = m[2] ? Number(m[2]) : from;
  return from <= to ? { from, to } : { from: to, to: from };
}

/**
 * Parse https://artifacts.jgscripts.com/jsonv2
 *
 * Shape (Dec 2026): { recommendedArtifact: "38781", windowsDownloadLink, linuxDownloadLink,
 * brokenArtifacts: [{ artifact: "10072" | "10268-10309", reason: "..." }] }
 */
export function parseJgDb(json: unknown): JgDb {
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw new Error("JG artifacts DB response is not a JSON object");
  }
  const obj = json as Record<string, unknown>;
  const rec = obj["recommendedArtifact"];
  const recommended =
    typeof rec === "string" && /^\d+$/.test(rec) ? Number(rec) : typeof rec === "number" ? rec : undefined;

  const list = obj["brokenArtifacts"];
  if (!Array.isArray(list)) throw new Error("JG artifacts DB response has no brokenArtifacts array");
  const broken: BrokenRange[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const range = parseRange(e["artifact"]);
    if (!range) continue;
    const reason = typeof e["reason"] === "string" ? e["reason"] : "No reason given";
    broken.push({ ...range, reason, platforms: platformsFromReason(reason) });
  }
  return { recommended, broken };
}

/** All JG reports that cover `build` on `platform` (empty array = not flagged). */
export function brokenReasons(db: JgDb, build: number, platform: Platform): BrokenRange[] {
  return db.broken.filter((r) => build >= r.from && build <= r.to && r.platforms.includes(platform));
}

export async function fetchJgDb(): Promise<JgDb> {
  return parseJgDb(await fetchJson(JG_ARTIFACTS_JSON_URL));
}
