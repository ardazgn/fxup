import { CHANNELS, type Channel } from "./constants.js";
import type { FxupConfig } from "./config.js";
import { Layout } from "./layout.js";
import { fetchChangelog, type CfxChangelog } from "./sources/cfx.js";
import { brokenReasons, type JgDb } from "./sources/jg.js";
import { loadJgSafely, type Logger } from "./updater.js";

export interface BuildFlag {
  build: number;
  /** undefined = JG DB unavailable */
  broken: { range: string; reason: string }[] | undefined;
  failedHere: string | undefined;
  /** ISO date Cfx stops supporting the build, if listed (undefined for far-future dates). */
  supportedUntil: string | undefined;
}

export interface StatusReport {
  platform: string;
  installDir: string;
  current: number | undefined;
  previous: number | undefined;
  installed: number[];
  channels: Partial<Record<Channel, { build: number; txadmin?: string; flag: BuildFlag }>>;
  jgRecommended: number | undefined;
  currentFlag: BuildFlag | undefined;
  errors: string[];
}

function supportDate(changelog: CfxChangelog | undefined, build: number): string | undefined {
  const d = changelog?.supportPolicy[String(build)];
  if (!d || d.startsWith("9999")) return undefined;
  return d;
}

export function flagBuild(
  build: number,
  cfg: Pick<FxupConfig, "platform">,
  jg: JgDb | undefined,
  failed: Record<string, { reason: string }>,
  changelog: CfxChangelog | undefined,
): BuildFlag {
  return {
    build,
    broken: jg
      ? brokenReasons(jg, build, cfg.platform).map((r) => ({
          range: r.from === r.to ? String(r.from) : `${r.from}-${r.to}`,
          reason: r.reason,
        }))
      : undefined,
    failedHere: failed[String(build)]?.reason,
    supportedUntil: supportDate(changelog, build),
  };
}

export async function collectStatus(cfg: FxupConfig, log: Logger): Promise<StatusReport> {
  const layout = new Layout(cfg.installDir);
  const errors: string[] = [];
  const [current, state, installed] = await Promise.all([
    layout.getCurrent().catch((err: Error) => {
      errors.push(err.message);
      return undefined;
    }),
    layout.readState(),
    layout.listInstalled(),
  ]);

  let changelog: CfxChangelog | undefined;
  try {
    changelog = await fetchChangelog(cfg.platform);
  } catch (err) {
    errors.push(`Cfx changelog API unavailable: ${(err as Error).message}`);
  }
  const jg = await loadJgSafely(log);

  const channels: StatusReport["channels"] = {};
  for (const ch of CHANNELS) {
    const info = changelog?.channels[ch];
    if (info) {
      channels[ch] = {
        build: info.build,
        txadmin: info.txadmin,
        flag: flagBuild(info.build, cfg, jg, state.failed, changelog),
      };
    }
  }

  return {
    platform: cfg.platform,
    installDir: cfg.installDir,
    current,
    previous: state.previous,
    installed,
    channels,
    jgRecommended: jg?.recommended,
    currentFlag: current !== undefined ? flagBuild(current, cfg, jg, state.failed, changelog) : undefined,
    errors,
  };
}

function describeFlag(f: BuildFlag): string {
  const parts: string[] = [];
  if (f.broken === undefined) parts.push("JG DB unavailable");
  else if (f.broken.length > 0) parts.push(`FLAGGED BROKEN: ${f.broken.map((b) => b.reason).join("; ")}`);
  if (f.failedHere) parts.push(`failed trial boot here: ${f.failedHere}`);
  if (f.supportedUntil) {
    const past = Date.parse(f.supportedUntil) < Date.now();
    parts.push(`${past ? "Cfx support ended" : "Cfx support until"} ${f.supportedUntil.slice(0, 10)}`);
  }
  return parts.length ? parts.join(" | ") : "ok";
}

export function formatStatus(r: StatusReport): string {
  const lines: string[] = [];
  lines.push(`Platform:          ${r.platform}`);
  lines.push(`Install dir:       ${r.installDir}`);
  lines.push(`Current build:     ${r.current ?? "none (no current link yet)"}`);
  if (r.currentFlag) lines.push(`  status:          ${describeFlag(r.currentFlag)}`);
  lines.push(`Previous build:    ${r.previous ?? "-"}`);
  lines.push(`Installed builds:  ${r.installed.length ? r.installed.join(", ") : "none"}`);
  lines.push("");
  lines.push("Cfx channels:");
  for (const ch of CHANNELS) {
    const c = r.channels[ch];
    if (!c) continue;
    const tx = c.txadmin ? `txAdmin ${c.txadmin}` : "";
    const mark = r.current === c.build ? " (installed)" : "";
    lines.push(`  ${ch.padEnd(12)} ${String(c.build).padEnd(7)} ${tx.padEnd(16)} ${describeFlag(c.flag)}${mark}`);
  }
  lines.push(`JG Scripts recommends: ${r.jgRecommended ?? "unknown"}`);
  if (r.errors.length) {
    lines.push("");
    for (const e of r.errors) lines.push(`! ${e}`);
  }
  return lines.join("\n");
}
