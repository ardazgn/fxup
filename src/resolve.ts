import { CHANNELS, type Channel } from "./constants.js";
import type { Platform } from "./platform.js";
import type { CfxChangelog, ListedBuild } from "./sources/cfx.js";
import { brokenReasons, type BrokenRange, type JgDb } from "./sources/jg.js";

export interface ResolvedTarget {
  build: number;
  downloadUrl: string;
  /** Where the URL came from, for display. */
  source: string;
}

export interface ResolveRequest {
  platform: Platform;
  channel: Channel;
  build?: number;
  url?: string;
}

/** Extract a build number from legacy runtime.fivem.net URLs: .../38781-<sha>/server.zip */
export function buildFromUrl(url: string): number | undefined {
  const m = url.match(/\/(\d{3,})-[0-9a-f]{7,40}\//i);
  return m?.[1] ? Number(m[1]) : undefined;
}

/**
 * Decide which build to install and where to download it from.
 *
 *  1. `--url` (optionally with `--build`): use it as-is.
 *  2. `--build N`: if N is a current channel build, use the changelog API URL;
 *     otherwise look it up on the official download page (recent builds only).
 *  3. otherwise: the build of the requested channel.
 */
export async function resolveTarget(
  req: ResolveRequest,
  changelog: CfxChangelog,
  loadListing: () => Promise<ListedBuild[]>,
): Promise<ResolvedTarget> {
  if (req.url) {
    const build = req.build ?? buildFromUrl(req.url);
    if (build === undefined) {
      throw new Error("Cannot tell the build number from --url; pass --build <N> as well");
    }
    return { build, downloadUrl: req.url, source: "--url" };
  }

  if (req.build !== undefined) {
    for (const ch of CHANNELS) {
      const info = changelog.channels[ch];
      if (info?.build === req.build && info.downloadUrl) {
        return { build: req.build, downloadUrl: info.downloadUrl, source: `Cfx changelog API (${ch})` };
      }
    }
    const listing = await loadListing();
    const hit = listing.find((l) => l.build === req.build);
    if (hit) return { build: hit.build, downloadUrl: hit.downloadUrl, source: "Cfx download page" };
    const range = listing.length ? ` (it lists ${listing.at(-1)!.build}-${listing[0]!.build})` : "";
    throw new Error(
      `Build ${req.build} is not a current channel build and is not on the Cfx download page${range}. ` +
        `Pass a direct download link with --url.`,
    );
  }

  const info = changelog.channels[req.channel];
  if (!info) throw new Error(`The Cfx changelog API has no "${req.channel}" build for ${req.platform}`);
  if (!info.downloadUrl) throw new Error(`The Cfx changelog API has no download URL for "${req.channel}"`);
  return { build: info.build, downloadUrl: info.downloadUrl, source: `Cfx changelog API (${req.channel})` };
}

export interface SafetyVerdict {
  allowed: boolean;
  /** Community reports from the JG DB that cover this build. */
  jgReports: BrokenRange[];
  /** Set if this build failed a trial boot on this machine before. */
  localFailure: string | undefined;
  /** Human-readable problems (empty when clean). */
  problems: string[];
  /** A suggested alternative when the build is refused. */
  suggestion: number | undefined;
}

/**
 * Refuse builds flagged broken by the JG DB or that already failed a trial
 * boot here, unless `force` is set.
 */
export function checkSafety(
  build: number,
  platform: Platform,
  jg: JgDb | undefined,
  localFailed: Record<string, { reason: string }>,
  force: boolean,
): SafetyVerdict {
  const jgReports = jg ? brokenReasons(jg, build, platform) : [];
  const localFailure = localFailed[String(build)]?.reason;
  const problems = [
    ...jgReports.map(
      (r) => `JG Scripts artifacts DB flags ${r.from === r.to ? r.from : `${r.from}-${r.to}`}: ${r.reason}`,
    ),
    ...(localFailure ? [`Failed a trial boot on this machine before: ${localFailure}`] : []),
  ];
  let suggestion: number | undefined;
  if (problems.length > 0 && jg?.recommended && jg.recommended !== build) {
    if (brokenReasons(jg, jg.recommended, platform).length === 0) suggestion = jg.recommended;
  }
  return { allowed: problems.length === 0 || force, jgReports, localFailure, problems, suggestion };
}
