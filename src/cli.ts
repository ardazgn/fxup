import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { CHANNELS, CONFIG_FILE_NAME, VERSION, type Channel } from "./constants.js";
import { loadConfig, writeDefaultConfig, type FxupConfig } from "./config.js";
import { Layout } from "./layout.js";
import { collectStatus, formatStatus } from "./status.js";
import { FxupError, runRollback, runUpdate, type Logger } from "./updater.js";

const HELP = `fxup ${VERSION} - safe FiveM/RedM FXServer artifact updater

Usage:
  fxup status   [--json]                   Installed build, Cfx channels, broken-build flags
  fxup update   [--channel <c>] [--build <n>] [--url <u>] [--dry-run] [--force]
                                            Download, trial-boot, roll back on failure
  fxup rollback [--to <n>]                  Switch current back to the previous build
  fxup list     [--json]                    Installed builds
  fxup init     [--force]                   Write a default ${CONFIG_FILE_NAME} here

Options:
  -c, --config <path>   Config file (default: ./${CONFIG_FILE_NAME}; defaults are used if missing)
      --channel <c>     ${CHANNELS.join(" | ")} (default from config: recommended)
      --build <n>       Install a specific build number
      --url <u>         Direct download URL (with --build if the URL has no build number)
      --dry-run         Resolve and check the build, change nothing
      --force           Install even if the build is flagged broken or failed here before
      --verbose         Print server output during the trial boot
      --json            Machine-readable output (status, list)
  -h, --help            Show this help
  -v, --version         Show version

Exit codes: 0 ok, 1 error or rolled back, 2 refused (flagged-broken build)
Not affiliated with Cfx.re. Broken-build data: JG Scripts artifacts DB.`;

function makeLogger(verbose: boolean, json: boolean): Logger {
  const out = json ? console.error : console.log;
  let lastPct = -1;
  let lastPrint = 0;
  return {
    info: (m) => out(`fxup: ${m}`),
    warn: (m) => console.error(`fxup: warning: ${m}`),
    error: (m) => console.error(`fxup: error: ${m}`),
    server: verbose ? (l) => out(`  | ${l}`) : undefined,
    progress: (received, total) => {
      const now = Date.now();
      const mb = (n: number) => (n / 1048576).toFixed(1);
      if (total) {
        const pct = Math.floor((received / total) * 100);
        if (pct === lastPct || (now - lastPrint < 500 && pct !== 100)) return;
        lastPct = pct;
        lastPrint = now;
        const msg = `  downloading ${mb(received)} / ${mb(total)} MB (${pct}%)`;
        if (process.stderr.isTTY) process.stderr.write(`\r${msg}${pct === 100 ? "\n" : ""}`);
        else if (pct % 10 === 0) console.error(msg);
      } else if (now - lastPrint > 1000) {
        lastPrint = now;
        if (process.stderr.isTTY) process.stderr.write(`\r  downloading ${mb(received)} MB`);
      }
    },
  };
}

/** JSON with explicit nulls instead of dropped undefined fields. */
function toJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (v === undefined ? null : v), 2);
}

function parseBuild(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new FxupError(`${flag} must be a build number, got "${value}"`);
  return Number(value);
}

export async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        config: { type: "string", short: "c" },
        channel: { type: "string" },
        build: { type: "string" },
        url: { type: "string" },
        to: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        force: { type: "boolean", default: false },
        verbose: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
      },
    });
  } catch (err) {
    console.error(`fxup: ${(err as Error).message}\nRun "fxup --help" for usage.`);
    return 1;
  }
  const { values: o, positionals } = parsed;
  if (o.version) {
    console.log(VERSION);
    return 0;
  }
  const command = positionals[0];
  if (o.help || !command) {
    console.log(HELP);
    return o.help ? 0 : 1;
  }

  const log = makeLogger(o.verbose, o.json);
  try {
    if (command === "init") {
      const path = resolve(o.config ?? CONFIG_FILE_NAME);
      await writeDefaultConfig(path, o.force);
      console.log(`Wrote ${path}. Edit serverDataPath and trialBoot to match your server.`);
      return 0;
    }

    const cfg: FxupConfig = await loadConfig(o.config);
    if (!cfg.configPath && command !== "status" && command !== "list") {
      log.warn(
        `No ${CONFIG_FILE_NAME} found; using defaults (installDir = ${cfg.installDir}). Run "fxup init" to create one.`,
      );
    }

    switch (command) {
      case "status": {
        const report = await collectStatus(cfg, log);
        console.log(o.json ? toJson(report) : formatStatus(report));
        return report.errors.length && !report.channels.recommended ? 1 : 0;
      }

      case "list": {
        const layout = new Layout(cfg.installDir);
        const [installed, current, state] = await Promise.all([
          layout.listInstalled(),
          layout.getCurrent(),
          layout.readState(),
        ]);
        if (o.json) {
          console.log(toJson({ installDir: cfg.installDir, current, previous: state.previous, installed }));
        } else if (installed.length === 0) {
          console.log(`No builds installed in ${layout.artifactsDir}`);
        } else {
          for (const b of installed) {
            const tags = [b === current ? "current" : "", b === state.previous ? "previous" : ""].filter(Boolean);
            const failed = state.failed[String(b)] ? `  (failed trial boot: ${state.failed[String(b)]!.reason})` : "";
            console.log(`${String(b).padEnd(8)}${tags.length ? `[${tags.join(", ")}]` : ""}${failed}`);
          }
        }
        return 0;
      }

      case "update": {
        if (o.channel !== undefined && !(CHANNELS as readonly string[]).includes(o.channel)) {
          throw new FxupError(`--channel must be one of ${CHANNELS.join(", ")}`);
        }
        const outcome = await runUpdate(
          cfg,
          {
            channel: o.channel as Channel | undefined,
            build: parseBuild(o.build, "--build"),
            url: o.url,
            dryRun: o["dry-run"],
            force: o.force,
          },
          log,
        );
        switch (outcome.kind) {
          case "up-to-date":
            console.log(`Already on build ${outcome.build}. Nothing to do.`);
            return 0;
          case "dry-run": {
            const { target, safety, current, installed } = outcome;
            console.log(`Dry run (${cfg.platform}), nothing was changed.`);
            console.log(`  target build:   ${target.build}  [${target.source}]`);
            console.log(`  download:       ${target.downloadUrl}`);
            console.log(`  current build:  ${current ?? "none"}`);
            console.log(`  already on disk: ${installed ? "yes" : "no"}`);
            console.log(`  install to:     ${new Layout(cfg.installDir).buildDir(target.build)}`);
            if (safety.problems.length === 0) console.log("  safety:         not flagged by JG Scripts artifacts DB");
            else for (const p of safety.problems) console.log(`  safety:         ${p}`);
            if (current === target.build)
              console.log("  result:         already on this build, update would do nothing");
            else if (!safety.allowed) {
              console.log(`  result:         update would be REFUSED (use --force to override)`);
              if (safety.suggestion) console.log(`  suggestion:     fxup update --build ${safety.suggestion}`);
            } else {
              console.log(
                `  result:         would download, switch current, ${cfg.trialBoot.enabled ? "trial-boot and roll back on failure" : "NOT trial-boot (disabled)"}`,
              );
            }
            return !safety.allowed && current !== target.build ? 2 : 0;
          }
          case "updated":
            console.log(
              `Updated to build ${outcome.build}${outcome.from !== undefined ? ` (previous: ${outcome.from}, "fxup rollback" to go back)` : ""}.`,
            );
            if (outcome.pruned.length) console.log(`Removed old builds: ${outcome.pruned.join(", ")}`);
            return 0;
          case "rolled-back":
            console.error(`\nLast server output:\n${outcome.trial.tail.map((l) => `  | ${l}`).join("\n")}\n`);
            console.error(
              `Build ${outcome.build} failed its trial boot and was rolled back${outcome.restored !== undefined ? ` to ${outcome.restored}` : ""}. It is marked as failed; use --force to try it again.`,
            );
            return 1;
        }
        return 1;
      }

      case "rollback": {
        const r = await runRollback(cfg, { to: parseBuild(o.to, "--to") }, log);
        console.log(`Rolled back to build ${r.to}.`);
        return 0;
      }

      default:
        console.error(`fxup: unknown command "${command}"\nRun "fxup --help" for usage.`);
        return 1;
    }
  } catch (err) {
    if (err instanceof FxupError) {
      console.error(`fxup: ${err.message}`);
      return err.exitCode;
    }
    console.error(`fxup: ${(err as Error).message}`);
    if (process.env["FXUP_DEBUG"]) console.error(err);
    return 1;
  }
}
