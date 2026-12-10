import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Layout } from "../src/layout.js";
import { runRollback, type Logger } from "../src/updater.js";
import { normalizeConfig } from "../src/config.js";

const silent: Logger = { info: () => {}, warn: () => {}, error: () => {} };
let dir: string;
let layout: Layout;

async function fakeBuild(build: number) {
  const d = layout.buildDir(build);
  await mkdir(d, { recursive: true });
  await writeFile(join(d, "marker.txt"), String(build));
}

async function readCurrentMarker(): Promise<string> {
  return readFile(join(layout.currentLink, "marker.txt"), "utf8");
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fxup-layout-"));
  layout = new Layout(dir);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("Layout", () => {
  it("starts empty", async () => {
    expect(await layout.listInstalled()).toEqual([]);
    expect(await layout.getCurrent()).toBeUndefined();
    expect(await layout.readState()).toEqual({ failed: {}, history: [] });
  });

  it("lists numeric build directories newest first and ignores other entries", async () => {
    await fakeBuild(100);
    await fakeBuild(300);
    await fakeBuild(200);
    await mkdir(join(layout.artifactsDir, "300.extracting"));
    await writeFile(join(layout.artifactsDir, "400"), "a file, not a dir");
    expect(await layout.listInstalled()).toEqual([300, 200, 100]);
  });

  it(`switches current with a ${process.platform === "win32" ? "junction" : "symlink"}`, async () => {
    await fakeBuild(100);
    await fakeBuild(200);
    await layout.switchTo(100);
    expect((await lstat(layout.currentLink)).isSymbolicLink()).toBe(true);
    expect(await layout.getCurrent()).toBe(100);
    expect(await readCurrentMarker()).toBe("100");

    await layout.switchTo(200);
    expect(await layout.getCurrent()).toBe(200);
    expect(await readCurrentMarker()).toBe("200");
    // Replacing the link must not touch the old build's files.
    expect(await readFile(join(layout.buildDir(100), "marker.txt"), "utf8")).toBe("100");
  });

  it("refuses to switch to a build that is not installed", async () => {
    await expect(layout.switchTo(999)).rejects.toThrow(/not installed/);
  });

  it("refuses to replace a real `current` directory", async () => {
    await fakeBuild(100);
    await mkdir(layout.currentLink);
    await writeFile(join(layout.currentLink, "precious.txt"), "x");
    await expect(layout.switchTo(100)).rejects.toThrow(/not a symlink\/junction/);
    expect(existsSync(join(layout.currentLink, "precious.txt"))).toBe(true);
  });

  it("activate records the previous build and history", async () => {
    await fakeBuild(100);
    await fakeBuild(200);
    expect(await layout.activate(100, "update")).toBeUndefined();
    expect(await layout.activate(200, "update")).toBe(100);
    const s = await layout.readState();
    expect(s.previous).toBe(100);
    expect(s.history.map((h) => h.build)).toEqual([100, 200]);
  });

  it("marks and clears failed builds", async () => {
    await layout.markFailed(300, "crashed");
    expect((await layout.readState()).failed["300"]?.reason).toBe("crashed");
    await layout.clearFailed(300);
    expect((await layout.readState()).failed).toEqual({});
  });

  it("prune keeps the newest N plus current and previous", async () => {
    for (const b of [100, 200, 300, 400, 500]) await fakeBuild(b);
    await layout.activate(100, "update");
    await layout.activate(200, "update"); // previous = 100, current = 200
    const removed = await layout.prune(3);
    // current (200) and previous (100) are protected, plus the newest (500).
    expect(removed.sort()).toEqual([300, 400]);
    expect(await layout.listInstalled()).toEqual([500, 200, 100]);
    expect(await layout.prune(0)).toEqual([]);
  });

  it("will not delete the current build", async () => {
    await fakeBuild(100);
    await layout.switchTo(100);
    await expect(layout.removeBuild(100)).rejects.toThrow(/current/);
  });
});

describe("rollback", () => {
  const cfg = () => normalizeConfig({ installDir: dir }, dir);

  it("switches back to the previous build, and toggles on a second rollback", async () => {
    await fakeBuild(100);
    await fakeBuild(200);
    await layout.activate(100, "update");
    await layout.activate(200, "update");

    expect(await runRollback(cfg(), {}, silent)).toEqual({ from: 200, to: 100 });
    expect(await layout.getCurrent()).toBe(100);
    expect(await readCurrentMarker()).toBe("100");
    expect((await layout.readState()).previous).toBe(200);

    expect(await runRollback(cfg(), {}, silent)).toEqual({ from: 100, to: 200 });
    expect(await layout.getCurrent()).toBe(200);
  });

  it("supports --to and validates it", async () => {
    await fakeBuild(100);
    await fakeBuild(200);
    await fakeBuild(300);
    await layout.activate(300, "update");
    expect((await runRollback(cfg(), { to: 100 }, silent)).to).toBe(100);
    await expect(runRollback(cfg(), { to: 999 }, silent)).rejects.toThrow(/not installed/);
    await expect(runRollback(cfg(), { to: 100 }, silent)).rejects.toThrow(/already current/);
  });

  it("falls back to the newest older installed build when no previous is recorded", async () => {
    await fakeBuild(100);
    await fakeBuild(150);
    await fakeBuild(200);
    await layout.switchTo(200);
    expect((await runRollback(cfg(), {}, silent)).to).toBe(150);
  });

  it("errors when there is nothing to roll back to", async () => {
    await fakeBuild(100);
    await layout.switchTo(100);
    await expect(runRollback(cfg(), {}, silent)).rejects.toThrow(/Nothing to roll back to/);
  });

  it("refuses to run while another fxup holds the lock", async () => {
    await fakeBuild(100);
    await fakeBuild(200);
    await layout.activate(100, "update");
    await layout.activate(200, "update");
    await writeFile(join(dir, ".fxup", "lock"), "12345");
    await expect(runRollback(cfg(), {}, silent)).rejects.toThrow(/in progress/);
    expect(await layout.getCurrent()).toBe(200);
  });
});
