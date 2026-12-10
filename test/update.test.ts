/**
 * End-to-end update flow with the network mocked: real fixtures for the
 * metadata APIs, small tar.xz archives built on the fly (containing the fake
 * server script) for the "artifacts". Extraction uses the real system tar.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { normalizeConfig, type FxupConfig } from "../src/config.js";
import { CFX_CHANGELOG_URL, CFX_DOWNLOAD_PAGE_URL, JG_ARTIFACTS_JSON_URL } from "../src/constants.js";
import { tarBinary } from "../src/extract.js";
import { Layout } from "../src/layout.js";
import { parseChangelog, parseDownloadPage } from "../src/sources/cfx.js";
import { FxupError, runUpdate, type Logger } from "../src/updater.js";
import { FAKE_SERVER, fixtureJson, fixtureText } from "./helpers/fixtures.js";
import { mockFetch, type Route } from "./helpers/mock-fetch.js";

const changelogJson = fixtureJson("cfx-changelog-linux.json");
const changelog = parseChangelog(changelogJson);
const RECOMMENDED_URL = changelog.channels.recommended!.downloadUrl!; // 38435
const LATEST_URL = changelog.channels.latest!.downloadUrl!; // 38788
const downloadPage = fixtureText("cfx-server-download-page.html");
const FLAGGED_BUILD = 37389; // inside JG range 37346-37437
const FLAGGED_URL = parseDownloadPage(downloadPage, "linux").find((b) => b.build === FLAGGED_BUILD)!.downloadUrl;

let workDir: string;
let archives: Record<string, Buffer>;

async function makeArchive(mode: string): Promise<Buffer> {
  const stage = await mkdtemp(join(workDir, "stage-"));
  await copyFile(FAKE_SERVER, join(stage, "fake-server.mjs"));
  await writeFile(join(stage, "mode.txt"), mode);
  await writeFile(join(stage, "run.sh"), "#!/bin/sh\necho not used in tests\n");
  const out = join(workDir, `${mode}-${Date.now()}.tar.xz`);
  execFileSync(tarBinary(), ["-cJf", out, "-C", stage, "."]);
  return readFile(out);
}

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), "fxup-archives-"));
  archives = {
    success: await makeArchive("success"),
    crash: await makeArchive("crash-before"),
    hang: await makeArchive("hang"),
  };
  return async () => rm(workDir, { recursive: true, force: true });
});

let root: string;
let cfg: FxupConfig;
let layout: Layout;
const logs: string[] = [];
const log: Logger = {
  info: (m) => logs.push(`info: ${m}`),
  warn: (m) => logs.push(`warn: ${m}`),
  error: (m) => logs.push(`error: ${m}`),
};

function routes(downloads: Record<string, Route>, extra: Record<string, Route> = {}) {
  return mockFetch({
    [CFX_CHANGELOG_URL.linux]: JSON.stringify(changelogJson),
    [JG_ARTIFACTS_JSON_URL]: fixtureText("jg-jsonv2.json"),
    [CFX_DOWNLOAD_PAGE_URL.linux]: downloadPage,
    ...downloads,
    ...extra,
  });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "fxup-update-"));
  await mkdir(join(root, "server-data"));
  cfg = normalizeConfig(
    {
      installDir: "fx",
      serverDataPath: "server-data",
      platform: "linux",
      keepBuilds: 3,
      trialBoot: {
        command: process.execPath,
        args: ["{current}/fake-server.mjs"],
        timeoutSeconds: 3,
        stableSeconds: 0.3,
      },
    },
    root,
  );
  layout = new Layout(cfg.installDir);
  logs.length = 0;
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe("fxup update (mocked network, real extraction, fake server)", () => {
  it("installs, upgrades and records the previous build", async () => {
    routes({ [RECOMMENDED_URL]: archives.success!, [LATEST_URL]: archives.success! });

    const first = await runUpdate(cfg, {}, log);
    expect(first).toMatchObject({ kind: "updated", build: 38435, from: undefined });
    expect(await layout.getCurrent()).toBe(38435);
    expect(existsSync(join(layout.currentLink, "fake-server.mjs"))).toBe(true);

    const second = await runUpdate(cfg, { channel: "latest" }, log);
    expect(second).toMatchObject({ kind: "updated", build: 38788, from: 38435 });
    expect(await layout.getCurrent()).toBe(38788);
    expect((await layout.readState()).previous).toBe(38435);
    expect(await layout.listInstalled()).toEqual([38788, 38435]);
    // Downloads are cleaned up after extraction.
    expect(await readdir(join(cfg.installDir, ".fxup", "downloads"))).toEqual([]);
  });

  it("is a no-op when already on the target build", async () => {
    const { calls } = routes({ [RECOMMENDED_URL]: archives.success! });
    await runUpdate(cfg, {}, log);
    const downloadsBefore = calls.filter((c) => c === RECOMMENDED_URL).length;
    expect(await runUpdate(cfg, {}, log)).toEqual({ kind: "up-to-date", build: 38435 });
    expect(calls.filter((c) => c === RECOMMENDED_URL).length).toBe(downloadsBefore);
  });

  it("rolls back automatically when the new build crashes on boot", async () => {
    routes({ [RECOMMENDED_URL]: archives.success!, [LATEST_URL]: archives.crash! });
    await runUpdate(cfg, {}, log);

    const r = await runUpdate(cfg, { channel: "latest" }, log);
    expect(r.kind).toBe("rolled-back");
    if (r.kind !== "rolled-back") return;
    expect(r.restored).toBe(38435);
    expect(r.trial.reason).toMatch(/before booting/);
    expect(await layout.getCurrent()).toBe(38435);
    // The failed build is removed and remembered.
    expect(await layout.listInstalled()).toEqual([38435]);
    const state = await layout.readState();
    expect(state.failed["38788"]?.reason).toMatch(/before booting/);
    expect(state.previous).toBeUndefined();
    expect(state.history.at(-1)).toMatchObject({ build: 38435, action: "rollback" });

    // A second attempt is refused because it failed here before...
    await expect(runUpdate(cfg, { channel: "latest" }, log)).rejects.toMatchObject({
      exitCode: 2,
      message: expect.stringMatching(/Failed a trial boot on this machine/),
    });
  });

  it("rolls back when the new build hangs past the timeout", async () => {
    cfg.trialBoot.timeoutSeconds = 0.8;
    routes({ [RECOMMENDED_URL]: archives.success!, [LATEST_URL]: archives.hang! });
    await runUpdate(cfg, {}, log);
    const r = await runUpdate(cfg, { channel: "latest" }, log);
    expect(r).toMatchObject({ kind: "rolled-back", restored: 38435 });
    expect(await layout.getCurrent()).toBe(38435);
  });

  it("--force retries a build that failed before, and clears the mark on success", async () => {
    let latestArchive = archives.crash!;
    routes({
      [RECOMMENDED_URL]: archives.success!,
      [LATEST_URL]: () =>
        new Response(new Uint8Array(latestArchive), { headers: { "content-length": String(latestArchive.length) } }),
    });
    await runUpdate(cfg, {}, log);
    expect((await runUpdate(cfg, { channel: "latest" }, log)).kind).toBe("rolled-back");
    latestArchive = archives.success!;
    expect(await runUpdate(cfg, { channel: "latest", force: true }, log)).toMatchObject({ kind: "updated" });
    expect((await layout.readState()).failed).toEqual({});
  });

  it("removes the current link when the very first install fails", async () => {
    routes({ [RECOMMENDED_URL]: archives.crash! });
    const r = await runUpdate(cfg, {}, log);
    expect(r).toMatchObject({ kind: "rolled-back", restored: undefined });
    expect(await layout.getCurrent()).toBeUndefined();
    expect(await layout.listInstalled()).toEqual([]);
  });

  it("refuses a JG-flagged build without downloading it", async () => {
    const { calls } = routes({ [FLAGGED_URL]: archives.success! });
    const err = await runUpdate(cfg, { build: FLAGGED_BUILD }, log).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FxupError);
    expect((err as FxupError).exitCode).toBe(2);
    expect((err as FxupError).message).toMatch(/escrow-protected/);
    expect((err as FxupError).message).toMatch(/fxup update --build 38781/);
    expect(calls).not.toContain(FLAGGED_URL);
    expect(existsSync(layout.artifactsDir)).toBe(false);
  });

  it("installs a JG-flagged build with --force", async () => {
    routes({ [FLAGGED_URL]: archives.success! });
    const r = await runUpdate(cfg, { build: FLAGGED_BUILD, force: true }, log);
    expect(r).toMatchObject({ kind: "updated", build: FLAGGED_BUILD });
    expect(logs.some((l) => l.startsWith("warn: --force: ignoring"))).toBe(true);
  });

  it("dry run resolves and checks but changes nothing", async () => {
    const { calls } = routes({});
    const r = await runUpdate(cfg, { channel: "latest", dryRun: true }, log);
    expect(r).toMatchObject({ kind: "dry-run", target: { build: 38788 }, current: undefined, installed: false });
    expect(calls).not.toContain(LATEST_URL);
    expect(existsSync(cfg.installDir)).toBe(false);
  });

  it("keeps working (with a warning) when the JG DB is down", async () => {
    routes({ [RECOMMENDED_URL]: archives.success! }, { [JG_ARTIFACTS_JSON_URL]: { status: 500 } });
    expect(await runUpdate(cfg, {}, log)).toMatchObject({ kind: "updated" });
    expect(logs.some((l) => l.includes("broken-build check skipped"))).toBe(true);
  });

  it("fails before downloading when serverDataPath is missing", async () => {
    await rm(cfg.serverDataPath, { recursive: true });
    const { calls } = routes({ [RECOMMENDED_URL]: archives.success! });
    await expect(runUpdate(cfg, {}, log)).rejects.toThrow(/serverDataPath does not exist/);
    expect(calls).not.toContain(RECOMMENDED_URL);
  });

  it("does not leave a build behind when the download is truncated", async () => {
    const full = archives.success!;
    routes({
      [RECOMMENDED_URL]: () =>
        new Response(new Uint8Array(full.subarray(0, 100)), { headers: { "content-length": String(full.length) } }),
    });
    await expect(runUpdate(cfg, {}, log)).rejects.toThrow(/incomplete/);
    expect(await layout.listInstalled()).toEqual([]);
    expect(await layout.getCurrent()).toBeUndefined();
  });
});

describe("CLI", () => {
  async function runCli(args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
    const code = await main(args);
    vi.restoreAllMocks();
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  async function writeCfg() {
    const path = join(root, "fxup.json");
    await writeFile(
      path,
      JSON.stringify({
        installDir: "fx",
        serverDataPath: "server-data",
        platform: "linux",
        trialBoot: {
          command: process.execPath,
          args: ["{current}/fake-server.mjs"],
          timeoutSeconds: 3,
          stableSeconds: 0.2,
        },
      }),
    );
    return path;
  }

  it("status prints channels and flags", async () => {
    routes({});
    const r = await runCli(["status", "-c", await writeCfg()]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/recommended\s+38435/);
    expect(r.out).toMatch(/latest\s+38788/);
    expect(r.out).toContain("JG Scripts recommends: 38781");
    expect(r.out).toContain("Current build:     none");
  });

  it("status --json reports the installed build and whether it is flagged", async () => {
    routes({ [FLAGGED_URL]: archives.success! });
    const cfgPath = await writeCfg();
    expect((await runCli(["update", "-c", cfgPath, "--build", String(FLAGGED_BUILD), "--force"])).code).toBe(0);
    const r = await runCli(["status", "--json", "-c", cfgPath]);
    const report = JSON.parse(r.out);
    expect(report.current).toBe(FLAGGED_BUILD);
    expect(report.currentFlag.broken[0].range).toBe("37346-37437");
    expect(report.channels.recommended.flag.broken).toEqual([]);
  });

  it("update --dry-run exits 0 for a clean build and 2 for a flagged one", async () => {
    routes({});
    const cfgPath = await writeCfg();
    const ok = await runCli(["update", "--dry-run", "-c", cfgPath]);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("target build:   38435");
    const bad = await runCli(["update", "--dry-run", "--build", String(FLAGGED_BUILD), "-c", cfgPath]);
    expect(bad.code).toBe(2);
    expect(bad.out).toContain("would be REFUSED");
  });

  it("update + list + rollback", async () => {
    routes({ [RECOMMENDED_URL]: archives.success!, [LATEST_URL]: archives.success! });
    const cfgPath = await writeCfg();
    expect((await runCli(["update", "-c", cfgPath])).code).toBe(0);
    expect((await runCli(["update", "--channel", "latest", "-c", cfgPath])).code).toBe(0);
    const list = await runCli(["list", "-c", cfgPath]);
    expect(list.out).toMatch(/38788\s+\[current\]/);
    expect(list.out).toMatch(/38435\s+\[previous\]/);
    const rb = await runCli(["rollback", "-c", cfgPath]);
    expect(rb.code).toBe(0);
    expect(rb.out).toContain("Rolled back to build 38435");
  });

  it("reports a failed trial boot with exit code 1", async () => {
    routes({ [RECOMMENDED_URL]: archives.crash! });
    const r = await runCli(["update", "-c", await writeCfg()]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/failed its trial boot and was rolled back/);
  });

  it("validates arguments", async () => {
    expect((await runCli(["update", "--channel", "nightly"])).code).toBe(1);
    expect((await runCli(["update", "--build", "abc"])).code).toBe(1);
    expect((await runCli(["frobnicate"])).code).toBe(1);
    expect((await runCli(["--bogus"])).code).toBe(1);
    expect((await runCli(["--help"])).code).toBe(0);
  });
});
