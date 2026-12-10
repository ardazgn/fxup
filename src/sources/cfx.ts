import { CFX_CHANGELOG_URL, CFX_DOWNLOAD_PAGE_URL, CHANNELS, type Channel } from "../constants.js";
import { fetchJson, fetchText } from "../http.js";
import type { Platform } from "../platform.js";

export interface ChannelInfo {
  build: number;
  downloadUrl: string | undefined;
  txadmin: string | undefined;
}

export interface CfxChangelog {
  channels: Record<Channel, ChannelInfo | undefined>;
  /** build -> ISO date after which Cfx no longer supports it (from `support_policy`). */
  supportPolicy: Record<string, string>;
}

function toBuild(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

function optString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Parse the response of
 * https://changelogs-live.fivem.net/api/changelog/versions/{win32|linux}/server
 *
 * Shape (Dec 2026): { recommended: "38435", recommended_download: "https://...",
 * recommended_txadmin: "8.1.2", latest: ..., optional: ..., critical: ...,
 * support_policy: { "<build>": "<iso date>" }, support_policy_eol: {...} }
 */
export function parseChangelog(json: unknown): CfxChangelog {
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw new Error("Cfx changelog response is not a JSON object");
  }
  const obj = json as Record<string, unknown>;
  const channels = {} as Record<Channel, ChannelInfo | undefined>;
  for (const ch of CHANNELS) {
    const build = toBuild(obj[ch]);
    channels[ch] = build
      ? { build, downloadUrl: optString(obj[`${ch}_download`]), txadmin: optString(obj[`${ch}_txadmin`]) }
      : undefined;
  }
  if (!channels.recommended && !channels.latest) {
    throw new Error("Cfx changelog response has neither a recommended nor a latest build");
  }
  const supportPolicy: Record<string, string> = {};
  const sp = obj["support_policy"];
  if (sp && typeof sp === "object" && !Array.isArray(sp)) {
    for (const [k, v] of Object.entries(sp as Record<string, unknown>)) {
      if (typeof v === "string") supportPolicy[k] = v;
    }
  }
  return { channels, supportPolicy };
}

export async function fetchChangelog(platform: Platform): Promise<CfxChangelog> {
  return parseChangelog(await fetchJson(CFX_CHANGELOG_URL[platform]));
}

export interface ListedBuild {
  build: number;
  downloadUrl: string;
  fileName: string;
}

interface NextDownloadEntry {
  displayName?: unknown;
  downloadURL?: unknown;
  subtitle?: unknown;
}

/**
 * Parse the official server download page (docs.fivem.net/docs/server-download).
 * The page is a Next.js app whose `__NEXT_DATA__` script contains
 * `props.pageProps.legacy.{recommended,latest}.{windows,linux}` arrays of
 * `{ displayName, downloadURL, subtitle: "build 38788" }`.
 */
export function parseDownloadPage(html: string, platform: Platform): ListedBuild[] {
  const match = html.match(/<script id="__NEXT_DATA__" type="application\/json"[^>]*>([\s\S]*?)<\/script>/);
  if (!match?.[1]) throw new Error("Download page does not contain __NEXT_DATA__");
  let data: unknown;
  try {
    data = JSON.parse(match[1]);
  } catch {
    throw new Error("Download page __NEXT_DATA__ is not valid JSON");
  }
  const legacy = (data as { props?: { pageProps?: { legacy?: Record<string, Record<string, unknown>> } } })?.props
    ?.pageProps?.legacy;
  if (!legacy || typeof legacy !== "object") throw new Error("Download page has no legacy artifact list");

  const byBuild = new Map<number, ListedBuild>();
  for (const group of Object.values(legacy)) {
    const list = group?.[platform];
    if (!Array.isArray(list)) continue;
    for (const raw of list as NextDownloadEntry[]) {
      const url = optString(raw.downloadURL);
      const sub = typeof raw.subtitle === "string" ? raw.subtitle.match(/build\s+(\d+)/i) : null;
      if (!url || !sub?.[1]) continue;
      const build = Number(sub[1]);
      if (!byBuild.has(build)) {
        byBuild.set(build, {
          build,
          downloadUrl: url,
          fileName: optString(raw.displayName) ?? url.split("/").pop() ?? "artifact",
        });
      }
    }
  }
  return [...byBuild.values()].sort((a, b) => b.build - a.build);
}

export async function fetchDownloadPage(platform: Platform): Promise<ListedBuild[]> {
  return parseDownloadPage(await fetchText(CFX_DOWNLOAD_PAGE_URL[platform]), platform);
}
