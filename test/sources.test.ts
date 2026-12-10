import { afterEach, describe, expect, it, vi } from "vitest";
import { CFX_CHANGELOG_URL, CFX_DOWNLOAD_PAGE_URL, JG_ARTIFACTS_JSON_URL } from "../src/constants.js";
import { fetchChangelog, fetchDownloadPage, parseChangelog, parseDownloadPage } from "../src/sources/cfx.js";
import { brokenReasons, fetchJgDb, parseJgDb, platformsFromReason } from "../src/sources/jg.js";
import { fixtureJson, fixtureText } from "./helpers/fixtures.js";
import { mockFetch } from "./helpers/mock-fetch.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Cfx changelog API parser (real responses, Dec 2026)", () => {
  it("parses the win32 response", () => {
    const c = parseChangelog(fixtureJson("cfx-changelog-win32.json"));
    expect(c.channels.recommended).toEqual({
      build: 38435,
      txadmin: "8.1.2",
      downloadUrl: "https://cfx-downloads.akamaized.net/prod/01a23105-88ad-70d8-a919-589b2ad13380/server.zip",
    });
    expect(c.channels.latest?.build).toBe(38788);
    expect(c.channels.latest?.txadmin).toBe("8.1.3");
    expect(c.channels.optional?.build).toBe(38435);
    expect(c.channels.critical?.build).toBe(38435);
    expect(c.supportPolicy["35245"]).toBe("2026-12-18T09:55:00Z");
  });

  it("parses the linux response (fx.tar.xz URLs)", () => {
    const c = parseChangelog(fixtureJson("cfx-changelog-linux.json"));
    expect(c.channels.recommended?.build).toBe(38435);
    expect(c.channels.recommended?.downloadUrl).toMatch(/fx\.tar\.xz$/);
    expect(c.channels.latest?.downloadUrl).toMatch(/fx\.tar\.xz$/);
  });

  it("accepts numeric builds and missing optional fields", () => {
    const c = parseChangelog({ recommended: 1234, latest: "1240" });
    expect(c.channels.recommended).toEqual({ build: 1234, downloadUrl: undefined, txadmin: undefined });
    expect(c.channels.latest?.build).toBe(1240);
    expect(c.channels.optional).toBeUndefined();
  });

  it("rejects garbage", () => {
    expect(() => parseChangelog(null)).toThrow(/not a JSON object/);
    expect(() => parseChangelog([])).toThrow(/not a JSON object/);
    expect(() => parseChangelog({ foo: 1 })).toThrow(/neither a recommended nor a latest/);
    expect(() => parseChangelog({ recommended: "abc" })).toThrow();
  });

  it("fetchChangelog hits the platform URL from constants", async () => {
    const { calls } = mockFetch({ [CFX_CHANGELOG_URL.linux]: fixtureText("cfx-changelog-linux.json") });
    const c = await fetchChangelog("linux");
    expect(c.channels.latest?.build).toBe(38788);
    expect(calls).toEqual([CFX_CHANGELOG_URL.linux]);
  });

  it("fetchChangelog surfaces HTTP errors", async () => {
    mockFetch({ [CFX_CHANGELOG_URL.windows]: { status: 503 } });
    await expect(fetchChangelog("windows")).rejects.toThrow(/HTTP 503/);
  });
});

describe("Cfx download page parser", () => {
  it("lists recent windows builds with download URLs, newest first", () => {
    const list = parseDownloadPage(fixtureText("cfx-server-download-page.html"), "windows");
    expect(list.length).toBeGreaterThan(30);
    expect(list[0]!.build).toBe(38788);
    expect(list.every((l, i) => i === 0 || list[i - 1]!.build > l.build)).toBe(true);
    const b38435 = list.find((l) => l.build === 38435);
    expect(b38435?.downloadUrl).toMatch(/^https:\/\/cfx-downloads\.akamaized\.net\/.+\/server\.7z$/);
    expect(list.find((l) => l.build === 36897)?.fileName).toBe("server.7z");
  });

  it("lists linux builds separately", () => {
    const list = parseDownloadPage(fixtureText("cfx-server-download-page.html"), "linux");
    expect(list[0]!.build).toBe(38788);
    expect(list.every((l) => l.downloadUrl.endsWith("fx.tar.xz"))).toBe(true);
  });

  it("rejects pages without __NEXT_DATA__", () => {
    expect(() => parseDownloadPage("<html></html>", "linux")).toThrow(/__NEXT_DATA__/);
  });

  it("fetchDownloadPage uses the URL from constants", async () => {
    mockFetch({ [CFX_DOWNLOAD_PAGE_URL.windows]: fixtureText("cfx-server-download-page.html") });
    const list = await fetchDownloadPage("windows");
    expect(list[0]!.build).toBe(38788);
  });
});

describe("JG Scripts artifacts DB parser (real jsonv2 response)", () => {
  const db = parseJgDb(fixtureJson("jg-jsonv2.json"));

  it("reads the recommended artifact and broken list", () => {
    expect(db.recommended).toBe(38781);
    expect(db.broken.length).toBeGreaterThan(40);
    expect(db.broken.find((b) => b.from === 8509)).toMatchObject({
      to: 8509,
      reason: "State bags not replicated to clients",
    });
  });

  it("expands ranges like 10268-10309", () => {
    const r = db.broken.find((b) => b.from === 10268)!;
    expect(r.to).toBe(10309);
    expect(brokenReasons(db, 10300, "windows")).toHaveLength(1);
    expect(brokenReasons(db, 10267, "windows")).toHaveLength(0);
    expect(brokenReasons(db, 10310, "linux")).toHaveLength(0);
  });

  it("returns every overlapping report", () => {
    // 12913-12932 (Node 22 crash) and 12913-14177 (Linux CPU usage) overlap.
    expect(brokenReasons(db, 12920, "linux").length).toBeGreaterThanOrEqual(2);
  });

  it("does not flag the current recommended builds", () => {
    expect(brokenReasons(db, 38435, "windows")).toEqual([]);
    expect(brokenReasons(db, 38435, "linux")).toEqual([]);
    expect(brokenReasons(db, 38781, "linux")).toEqual([]);
  });

  it("honours platform-specific reports", () => {
    // "Failed Linux build, ignore"
    expect(brokenReasons(db, 12651, "linux")).toHaveLength(1);
    expect(brokenReasons(db, 12651, "windows")).toHaveLength(0);
    // 13079 is also inside 12913-14177 ("...on Linux artifacts"), Linux only too.
    expect(brokenReasons(db, 13079, "linux")).toHaveLength(2);
    expect(brokenReasons(db, 13079, "windows")).toHaveLength(0);
    // "Failed Windows build (works OK if using Linux!)"
    expect(brokenReasons(db, 32698, "windows")).toHaveLength(1);
    expect(brokenReasons(db, 32698, "linux")).toHaveLength(0);
    // "Linux build download unavailable (Windows download is available)"
    expect(brokenReasons(db, 36727, "linux")).toHaveLength(1);
    expect(brokenReasons(db, 36727, "windows")).toHaveLength(0);
    // "Linux server crashes when starting escrow-protected resources..."
    expect(brokenReasons(db, 37400, "linux")).toHaveLength(1);
    expect(brokenReasons(db, 37400, "windows")).toHaveLength(0);
    // "Windows server can hang under weaponDamageEvent flooding"
    expect(brokenReasons(db, 35636, "linux")).toHaveLength(0);
    // "High FXServer CPU usage on Linux artifacts": Linux only
    expect(brokenReasons(db, 14000, "windows")).toHaveLength(0);
    // Other reports apply everywhere, even when they mention an OS mid-sentence.
    expect(brokenReasons(db, 27722, "linux")).toHaveLength(1);
  });

  it("platformsFromReason defaults to both platforms", () => {
    expect(platformsFromReason("Crashing when players join")).toEqual(["windows", "linux"]);
    expect(platformsFromReason("Failed Linux build (works OK if using Windows!)")).toEqual(["linux"]);
    expect(platformsFromReason("Failed Windows build (works OK if using Linux!)")).toEqual(["windows"]);
    expect(platformsFromReason("Failed Linux build, ignore")).toEqual(["linux"]);
    expect(platformsFromReason("Failed build, ignore")).toEqual(["windows", "linux"]);
    expect(platformsFromReason("Yarn fails to exit cleanly on Windows")).toEqual(["windows", "linux"]);
  });

  it("skips malformed entries and rejects malformed documents", () => {
    const d = parseJgDb({ recommendedArtifact: "1", brokenArtifacts: [{ artifact: "x" }, null, { artifact: "5" }] });
    expect(d.broken).toEqual([{ from: 5, to: 5, reason: "No reason given", platforms: ["windows", "linux"] }]);
    expect(() => parseJgDb({ recommendedArtifact: "1" })).toThrow(/brokenArtifacts/);
    expect(() => parseJgDb("nope")).toThrow();
  });

  it("fetchJgDb uses the jsonv2 URL from constants", async () => {
    const { calls } = mockFetch({ [JG_ARTIFACTS_JSON_URL]: fixtureText("jg-jsonv2.json") });
    expect((await fetchJgDb()).recommended).toBe(38781);
    expect(calls).toEqual([JG_ARTIFACTS_JSON_URL]);
  });
});
