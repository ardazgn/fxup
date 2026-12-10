import { existsSync } from "node:fs";
import { mkdir, open, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Channel } from "./constants.js";
import { STATE_DIR_NAME } from "./constants.js";
import type { FxupConfig } from "./config.js";
import { archiveKind, extractArchive } from "./extract.js";
import { downloadFile } from "./http.js";
import { Layout } from "./layout.js";
import { serverExecutable } from "./platform.js";
import { checkSafety, resolveTarget, type ResolvedTarget, type SafetyVerdict } from "./resolve.js";
import { fetchChangelog, fetchDownloadPage, type CfxChangelog } from "./sources/cfx.js";
import { fetchJgDb, type JgDb } from "./sources/jg.js";
import { trialBoot, type TrialBootResult } from "./trialboot.js";

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
  /** Free-form server output during the trial boot (may be ignored). */
  server?(line: string): void;
  progress?(received: number, total: number | undefined): void;
}

/** An error whose message is meant for the user, with a process exit code. */
export class FxupError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
    this.name = "FxupError";
  }
}

export interface UpdateOptions {
  channel?: Channel;
  build?: number;
  url?: string;
  dryRun?: boolean;
  force?: boolean;
}

export type UpdateOutcome =
  | { kind: "up-to-date"; build: number }
  | { kind: "dry-run"; target: ResolvedTarget; safety: SafetyVerdict; current: number | undefined; installed: boolean }
  | { kind: "updated"; build: number; from: number | undefined; trial?: TrialBootResult; pruned: number[] }
  | { kind: "rolled-back"; build: number; restored: number | undefined; trial: TrialBootResult };

export async function loadJgSafely(log: Logger): Promise<JgDb | undefined> {
  try {
    return await fetchJgDb();
  } catch (err) {
    log.warn(`Could not load the JG Scripts artifacts DB, broken-build check skipped: ${(err as Error).message}`);
    return undefined;
  }
}

function expand(s: string, vars: Record<string, string>): string {
  return s.replace(/\{(current|build|serverData)\}/g, (_, k: string) => vars[k] ?? "");
}

async function withLock<T>(layout: Layout, fn: () => Promise<T>): Promise<T> {
  const lockPath = join(layout.installDir, STATE_DIR_NAME, "lock");
  await mkdir(join(layout.installDir, STATE_DIR_NAME), { recursive: true });
  let handle;
  try {
    handle = await open(lockPath, "wx");
  } catch {
    throw new FxupError(
      `Another fxup run seems to be in progress (${lockPath} exists). If no other fxup is running, delete that file.`,
    );
  }
  try {
    await handle.writeFile(String(process.pid));
    await handle.close();
    return await fn();
  } finally {
    await unlink(lockPath).catch(() => undefined);
  }
}

/** Run the configured trial boot against the build `current` points to. */
export async function runTrialBoot(
  cfg: FxupConfig,
  layout: Layout,
  build: number,
  log: Logger,
): Promise<TrialBootResult> {
  const tb = cfg.trialBoot;
  const vars = { current: layout.currentLink, build: String(build), serverData: cfg.serverDataPath };
  const command = tb.command ? expand(tb.command, vars) : join(layout.currentLink, serverExecutable(cfg.platform));
  const args = tb.args.map((a) => expand(a, vars));
  log.info(
    `Trial boot: ${command} ${args.join(" ")} (cwd ${cfg.serverDataPath}, wait up to ${tb.timeoutSeconds}s for /${tb.successPattern}/, then ${tb.stableSeconds}s stability window)`,
  );
  return trialBoot({
    command,
    args,
    cwd: cfg.serverDataPath,
    timeoutMs: tb.timeoutSeconds * 1000,
    stableMs: tb.stableSeconds * 1000,
    successPattern: new RegExp(tb.successPattern),
    failurePatterns: tb.failurePatterns.map((p) => new RegExp(p)),
    onLine: (l) => log.server?.(l),
  });
}

export async function runUpdate(cfg: FxupConfig, opts: UpdateOptions, log: Logger): Promise<UpdateOutcome> {
  const layout = new Layout(cfg.installDir);
  const channel = opts.channel ?? cfg.channel;

  let changelog: CfxChangelog;
  try {
    changelog = await fetchChangelog(cfg.platform);
  } catch (err) {
    throw new FxupError(`Could not load the Cfx changelog API: ${(err as Error).message}`);
  }
  const jg = await loadJgSafely(log);

  let target: ResolvedTarget;
  try {
    target = await resolveTarget({ platform: cfg.platform, channel, build: opts.build, url: opts.url }, changelog, () =>
      fetchDownloadPage(cfg.platform),
    );
  } catch (err) {
    throw new FxupError((err as Error).message);
  }
  archiveKind(target.downloadUrl); // fail early on unknown formats

  const current = await layout.getCurrent();
  const state = await layout.readState();
  const safety = checkSafety(target.build, cfg.platform, jg, state.failed, opts.force ?? false);
  const installed = await layout.isInstalled(target.build);

  if (opts.dryRun) return { kind: "dry-run", target, safety, current, installed };

  if (current === target.build) {
    for (const p of safety.problems) log.warn(`Your current build: ${p}`);
    return { kind: "up-to-date", build: current };
  }
  if (!safety.allowed) {
    const hint = safety.suggestion
      ? ` JG Scripts currently recommends ${safety.suggestion} (fxup update --build ${safety.suggestion}).`
      : "";
    throw new FxupError(
      `Refusing to install build ${target.build}:\n  - ${safety.problems.join("\n  - ")}\nUse --force to install it anyway.${hint}`,
      2,
    );
  }
  if (safety.problems.length > 0) {
    for (const p of safety.problems) log.warn(`--force: ignoring: ${p}`);
  }
  if (cfg.trialBoot.enabled && !existsSync(cfg.serverDataPath)) {
    throw new FxupError(
      `serverDataPath does not exist: ${cfg.serverDataPath}. Set it in fxup.json (or disable trialBoot).`,
    );
  }

  return withLock(layout, async () => {
    // 1. Download + extract (skipped if the build is already on disk).
    if (!installed) {
      const fileName = target.downloadUrl.split(/[?#]/)[0]!.split("/").pop() || "artifact";
      const archive = join(layout.installDir, STATE_DIR_NAME, "downloads", `${target.build}-${fileName}`);
      log.info(`Downloading build ${target.build} from ${target.downloadUrl}`);
      try {
        await downloadFile(target.downloadUrl, archive, { onProgress: log.progress });
        log.info(`Extracting to ${layout.buildDir(target.build)}`);
        await extractArchive(archive, layout.buildDir(target.build), archiveKind(target.downloadUrl));
      } finally {
        await rm(archive, { force: true });
      }
      if (!cfg.trialBoot.command) {
        const exe = join(layout.buildDir(target.build), serverExecutable(cfg.platform));
        if (!existsSync(exe)) {
          await rm(layout.buildDir(target.build), { recursive: true, force: true });
          throw new FxupError(
            `Extracted build has no ${serverExecutable(cfg.platform)}; wrong platform or archive layout?`,
          );
        }
      }
    } else {
      log.info(`Build ${target.build} is already installed, reusing ${layout.buildDir(target.build)}`);
    }

    // 2. Switch `current`, remembering the state to restore on failure.
    const before = await layout.readState();
    const from = await layout.activate(target.build, "update");
    log.info(`Switched current -> ${target.build}${from !== undefined ? ` (was ${from})` : ""}`);

    // 3. Trial boot.
    if (!cfg.trialBoot.enabled) {
      log.warn("Trial boot is disabled in fxup.json; the new build was NOT tested.");
      const pruned = await layout.prune(cfg.keepBuilds);
      return { kind: "updated", build: target.build, from, pruned } as const;
    }
    let trial: TrialBootResult;
    try {
      trial = await runTrialBoot(cfg, layout, target.build, log);
    } catch (err) {
      trial = { ok: false, reason: `Trial boot error: ${(err as Error).message}`, durationMs: 0, tail: [] };
    }
    if (trial.ok) {
      log.info(`Trial boot passed: ${trial.reason}`);
      await layout.clearFailed(target.build);
      const pruned = await layout.prune(cfg.keepBuilds);
      return { kind: "updated", build: target.build, from, trial, pruned } as const;
    }

    // 4. Roll back.
    log.error(`Trial boot failed: ${trial.reason}`);
    if (from !== undefined) {
      await layout.switchTo(from);
      log.info(`Rolled back current -> ${from}`);
    } else {
      await unlink(layout.currentLink).catch(() => undefined);
      log.info("No previous build to roll back to; removed the current link.");
    }
    before.failed[String(target.build)] = { reason: trial.reason, at: new Date().toISOString() };
    if (from !== undefined) before.history.push({ build: from, at: new Date().toISOString(), action: "rollback" });
    await layout.writeState(before);
    // Windows may hold file locks for a moment after the server is killed.
    if (!installed) {
      await rm(layout.buildDir(target.build), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(
        (err: Error) => log.warn(`Could not delete failed build directory: ${err.message}`),
      );
    }
    return { kind: "rolled-back", build: target.build, restored: from, trial } as const;
  });
}

export async function runRollback(
  cfg: FxupConfig,
  opts: { to?: number },
  log: Logger,
): Promise<{ from: number | undefined; to: number }> {
  const layout = new Layout(cfg.installDir);
  return withLock(layout, async () => {
    const current = await layout.getCurrent();
    const state = await layout.readState();
    let to = opts.to ?? state.previous;
    if (to === undefined) {
      // Fall back to the newest installed build older than current.
      const installed = await layout.listInstalled();
      to = installed.find((b) => current === undefined || b < current);
    }
    if (to === undefined) throw new FxupError("Nothing to roll back to: no previous build is recorded or installed.");
    if (to === current) throw new FxupError(`Build ${to} is already current.`);
    if (!(await layout.isInstalled(to))) throw new FxupError(`Build ${to} is not installed (see fxup list).`);
    await layout.activate(to, "rollback");
    log.info(`Switched current -> ${to}${current !== undefined ? ` (was ${current})` : ""}`);
    return { from: current, to };
  });
}
