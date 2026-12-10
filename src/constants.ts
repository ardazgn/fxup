/**
 * Every external URL fxup talks to lives in this file, so a change on the
 * Cfx.re or JG Scripts side only needs a fix in one place.
 */

export const VERSION = "0.1.0";
export const USER_AGENT = `fxup/${VERSION}`;

/** Cfx.re changelog API. Returns channel build numbers and direct download URLs. */
export const CFX_CHANGELOG_URL = {
  windows: "https://changelogs-live.fivem.net/api/changelog/versions/win32/server",
  linux: "https://changelogs-live.fivem.net/api/changelog/versions/linux/server",
} as const;

/**
 * Official server download page. It embeds (in Next.js `__NEXT_DATA__`) the
 * download URLs of the ~35 most recent builds per OS. Used to resolve
 * `--build N` when N is not one of the current channel builds.
 */
export const CFX_DOWNLOAD_PAGE_URL = {
  windows: "https://docs.fivem.net/docs/server-download/?platform=legacy&os=windows",
  linux: "https://docs.fivem.net/docs/server-download/?platform=legacy&os=linux",
} as const;

/** JG Scripts community artifacts DB (https://github.com/jgscripts/fivem-artifacts-db). */
export const JG_ARTIFACTS_JSON_URL = "https://artifacts.jgscripts.com/jsonv2";
export const JG_ARTIFACTS_SITE_URL = "https://artifacts.jgscripts.com";

/** Timeout for small JSON/HTML metadata requests. */
export const METADATA_TIMEOUT_MS = 20_000;

export const CHANNELS = ["recommended", "latest", "optional", "critical"] as const;
export type Channel = (typeof CHANNELS)[number];

export const CONFIG_FILE_NAME = "fxup.json";
export const ARTIFACTS_DIR_NAME = "artifacts";
export const CURRENT_LINK_NAME = "current";
export const STATE_DIR_NAME = ".fxup";
export const STATE_FILE_NAME = "state.json";
