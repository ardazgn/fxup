import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { DEFAULT_TRIAL_BOOT } from "../src/config.js";
import { stripAnsi, trialBoot, type TrialBootOptions } from "../src/trialboot.js";
import { FAKE_SERVER } from "./helpers/fixtures.js";

function boot(mode: string, overrides: Partial<TrialBootOptions> = {}) {
  return trialBoot({
    command: process.execPath,
    args: [FAKE_SERVER, mode],
    cwd: tmpdir(),
    timeoutMs: 4000,
    stableMs: 600,
    successPattern: new RegExp(DEFAULT_TRIAL_BOOT.successPattern),
    failurePatterns: DEFAULT_TRIAL_BOOT.failurePatterns.map((p) => new RegExp(p)),
    ...overrides,
  });
}

describe("trialBoot with a fake server", () => {
  it("succeeds when the success pattern appears and the server stays up", async () => {
    const lines: string[] = [];
    const r = await boot("success", { onLine: (l) => lines.push(l) });
    expect(r.ok).toBe(true);
    expect(r.reason).toMatch(/stayed up/);
    expect(r.durationMs).toBeGreaterThanOrEqual(550);
    expect(lines).toContain("[           resources] Started resource sessionmanager");
  });

  it("succeeds immediately when stableMs is 0", async () => {
    const r = await boot("success", { stableMs: 0 });
    expect(r.ok).toBe(true);
    expect(r.reason).toMatch(/Success pattern matched/);
  });

  it("matches through ANSI colour codes", async () => {
    expect(stripAnsi("\x1b[32mA\x1b[0m B")).toBe("A B");
    expect((await boot("ansi")).ok).toBe(true);
  });

  it("watches stderr too", async () => {
    expect((await boot("stderr")).ok).toBe(true);
  });

  it("waits for a late success line", async () => {
    expect((await boot("slow")).ok).toBe(true);
  });

  it("fails when the server exits before booting", async () => {
    const r = await boot("crash-before");
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/exited \(code 1\) before booting/);
    expect(r.tail.join("\n")).toContain("Something went wrong");
  });

  it("fails when the server crashes during the stability window", async () => {
    const r = await boot("crash-after");
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/during the .* stability window/);
  });

  it("fails on a failure pattern even after success", async () => {
    const r = await boot("error-pattern");
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/Segmentation fault/);
  });

  it("fails on timeout when the server hangs, and kills it", async () => {
    const started = Date.now();
    const r = await boot("hang", { timeoutMs: 800 });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/Timed out after 1s/);
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it("fails cleanly when the executable does not exist", async () => {
    const r = await boot("success", { command: "definitely-not-a-real-fxserver-binary" });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/Could not start server/);
  });
});
