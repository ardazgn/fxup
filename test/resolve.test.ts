import { describe, expect, it, vi } from "vitest";
import { buildFromUrl, checkSafety, resolveTarget } from "../src/resolve.js";
import { parseChangelog, parseDownloadPage } from "../src/sources/cfx.js";
import { parseJgDb } from "../src/sources/jg.js";
import { fixtureJson, fixtureText } from "./helpers/fixtures.js";

const changelog = parseChangelog(fixtureJson("cfx-changelog-win32.json"));
const listing = parseDownloadPage(fixtureText("cfx-server-download-page.html"), "windows");
const jg = parseJgDb(fixtureJson("jg-jsonv2.json"));

describe("resolveTarget", () => {
  it("resolves a channel to its build and changelog download URL", async () => {
    const load = vi.fn(async () => listing);
    const t = await resolveTarget({ platform: "windows", channel: "recommended" }, changelog, load);
    expect(t.build).toBe(38435);
    expect(t.downloadUrl).toMatch(/server\.zip$/);
    expect(t.source).toContain("recommended");
    expect(load).not.toHaveBeenCalled();

    const latest = await resolveTarget({ platform: "windows", channel: "latest" }, changelog, load);
    expect(latest.build).toBe(38788);
  });

  it("uses the changelog URL when --build matches a channel build", async () => {
    const load = vi.fn(async () => listing);
    const t = await resolveTarget({ platform: "windows", channel: "recommended", build: 38788 }, changelog, load);
    expect(t.downloadUrl).toBe(changelog.channels.latest!.downloadUrl);
    expect(load).not.toHaveBeenCalled();
  });

  it("falls back to the download page for other builds", async () => {
    const t = await resolveTarget(
      { platform: "windows", channel: "recommended", build: 37150 },
      changelog,
      async () => listing,
    );
    expect(t.build).toBe(37150);
    expect(t.source).toBe("Cfx download page");
    expect(t.downloadUrl).toMatch(/server\.7z$/);
  });

  it("errors on unknown builds and points to --url", async () => {
    await expect(
      resolveTarget({ platform: "windows", channel: "recommended", build: 1234 }, changelog, async () => listing),
    ).rejects.toThrow(/--url/);
  });

  it("accepts --url and reads the build from legacy URLs", async () => {
    const url =
      "https://runtime.fivem.net/artifacts/fivem/build_server_windows/master/38781-8cbec36a01aedf659430869cddaee6ac1c949d08/server.zip";
    expect(buildFromUrl(url)).toBe(38781);
    const t = await resolveTarget({ platform: "windows", channel: "recommended", url }, changelog, async () => []);
    expect(t).toEqual({ build: 38781, downloadUrl: url, source: "--url" });
    await expect(
      resolveTarget(
        { platform: "windows", channel: "recommended", url: "https://x.test/server.zip" },
        changelog,
        async () => [],
      ),
    ).rejects.toThrow(/--build/);
  });

  it("errors when a channel is missing", async () => {
    const partial = parseChangelog({ latest: "100", latest_download: "https://x.test/fx.tar.xz" });
    await expect(resolveTarget({ platform: "linux", channel: "recommended" }, partial, async () => [])).rejects.toThrow(
      /no "recommended" build/,
    );
  });
});

describe("checkSafety (broken-build skipping)", () => {
  it("allows clean builds", () => {
    const v = checkSafety(38435, "windows", jg, {}, false);
    expect(v).toMatchObject({ allowed: true, problems: [], jgReports: [] });
  });

  it("refuses builds flagged by JG and suggests JG's recommendation", () => {
    const v = checkSafety(31689, "windows", jg, {}, false);
    expect(v.allowed).toBe(false);
    expect(v.problems[0]).toContain("GetVehiclePedIsIn");
    expect(v.suggestion).toBe(38781);
  });

  it("refuses builds inside a flagged range", () => {
    expect(checkSafety(12100, "linux", jg, {}, false).allowed).toBe(false);
  });

  it("respects platform-specific flags", () => {
    expect(checkSafety(32698, "linux", jg, {}, false).allowed).toBe(true);
    expect(checkSafety(32698, "windows", jg, {}, false).allowed).toBe(false);
    expect(checkSafety(12651, "windows", jg, {}, false).allowed).toBe(true);
    expect(checkSafety(12651, "linux", jg, {}, false).allowed).toBe(false);
  });

  it("refuses builds that failed a trial boot here before", () => {
    const v = checkSafety(38435, "linux", jg, { "38435": { reason: "Timed out" } }, false);
    expect(v.allowed).toBe(false);
    expect(v.localFailure).toBe("Timed out");
  });

  it("--force overrides, but keeps the problems for display", () => {
    const v = checkSafety(31689, "windows", jg, {}, true);
    expect(v.allowed).toBe(true);
    expect(v.problems).toHaveLength(1);
  });

  it("allows everything (with no reports) when the JG DB is unavailable", () => {
    expect(checkSafety(31689, "windows", undefined, {}, false)).toMatchObject({ allowed: true, problems: [] });
  });
});
