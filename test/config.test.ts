import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_TRIAL_BOOT, loadConfig, normalizeConfig, writeDefaultConfig } from "../src/config.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fxup-config-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("config", () => {
  it("uses defaults when no file exists", async () => {
    const cfg = await loadConfig(undefined, dir);
    expect(cfg.configPath).toBeUndefined();
    expect(cfg.installDir).toBe(resolve(dir));
    expect(cfg.serverDataPath).toBe(resolve(dir, "server-data"));
    expect(cfg.channel).toBe("recommended");
    expect(cfg.platform).toBe(process.platform === "win32" ? "windows" : "linux");
    expect(cfg.trialBoot).toEqual(DEFAULT_TRIAL_BOOT);
  });

  it("resolves paths relative to the config file and merges trialBoot", async () => {
    const path = join(dir, "fxup.json");
    await writeFile(
      path,
      JSON.stringify({
        installDir: "srv",
        serverDataPath: join(dir, "elsewhere", "data"),
        platform: "linux",
        channel: "latest",
        trialBoot: { timeoutSeconds: 30, args: ["+exec", "test.cfg"] },
      }),
    );
    const cfg = await loadConfig(undefined, dir);
    expect(cfg.configPath).toBe(path);
    expect(cfg.installDir).toBe(join(dir, "srv"));
    expect(cfg.serverDataPath).toBe(join(dir, "elsewhere", "data"));
    expect(cfg.platform).toBe("linux");
    expect(cfg.channel).toBe("latest");
    expect(cfg.trialBoot.timeoutSeconds).toBe(30);
    expect(cfg.trialBoot.args).toEqual(["+exec", "test.cfg"]);
    expect(cfg.trialBoot.successPattern).toBe(DEFAULT_TRIAL_BOOT.successPattern);
  });

  it("errors on a missing explicit config and on invalid JSON", async () => {
    await expect(loadConfig("nope.json", dir)).rejects.toThrow(/not found/);
    await writeFile(join(dir, "fxup.json"), "{ not json");
    await expect(loadConfig(undefined, dir)).rejects.toThrow(/Could not parse/);
  });

  it.each([
    [{ channel: "beta" }, /channel/],
    [{ platform: "macos" }, /Invalid platform/],
    [{ keepBuilds: -1 }, /keepBuilds/],
    [{ trialBoot: { args: "nope" } }, /trialBoot.args/],
    [{ trialBoot: { timeoutSeconds: 0 } }, /timeoutSeconds/],
    [{ trialBoot: { successPattern: "(" } }, /successPattern is not a valid regular expression/],
    [{ trialBoot: { failurePatterns: ["ok", "["] } }, /failurePatterns\[1\]/],
    [[], /JSON object/],
  ])("rejects %j", (raw, msg) => {
    expect(() => normalizeConfig(raw, dir, "fxup.json")).toThrow(msg);
  });

  it("init writes a loadable default config and refuses to overwrite", async () => {
    const path = join(dir, "fxup.json");
    await writeDefaultConfig(path);
    const raw = JSON.parse(await readFile(path, "utf8"));
    expect(raw.platform).toBe("auto");
    expect((await loadConfig(path, dir)).keepBuilds).toBe(3);
    await expect(writeDefaultConfig(path)).rejects.toThrow(/already exists/);
    await writeDefaultConfig(path, true);
  });
});
