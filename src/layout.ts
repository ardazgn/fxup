import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { ARTIFACTS_DIR_NAME, CURRENT_LINK_NAME, STATE_DIR_NAME, STATE_FILE_NAME } from "./constants.js";

/**
 * On-disk layout managed by fxup:
 *
 *   <installDir>/
 *     artifacts/
 *       38435/          extracted build
 *       38788/
 *     current  ->  artifacts/38788   (symlink on Linux, directory junction on Windows)
 *     .fxup/state.json               (previous build, failed builds, history)
 */
export interface FxupState {
  previous?: number;
  /** Builds that failed a trial boot on this machine, with the reason. */
  failed: Record<string, { reason: string; at: string }>;
  history: { build: number; at: string; action: "update" | "rollback" | "switch" }[];
}

const HISTORY_LIMIT = 50;

export class Layout {
  readonly artifactsDir: string;
  readonly currentLink: string;
  readonly stateFile: string;

  constructor(
    readonly installDir: string,
    private readonly nodePlatform: NodeJS.Platform = process.platform,
  ) {
    this.artifactsDir = join(installDir, ARTIFACTS_DIR_NAME);
    this.currentLink = join(installDir, CURRENT_LINK_NAME);
    this.stateFile = join(installDir, STATE_DIR_NAME, STATE_FILE_NAME);
  }

  buildDir(build: number): string {
    return join(this.artifactsDir, String(build));
  }

  /** Installed builds (numeric directories under artifacts/), newest first. */
  async listInstalled(): Promise<number[]> {
    if (!existsSync(this.artifactsDir)) return [];
    const entries = await readdir(this.artifactsDir, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() && /^\d+$/.test(e.name))
      .map((e) => Number(e.name))
      .sort((a, b) => b - a);
  }

  async isInstalled(build: number): Promise<boolean> {
    return (await this.listInstalled()).includes(build);
  }

  /** Build the `current` link points to, or undefined if there is no link. */
  async getCurrent(): Promise<number | undefined> {
    let st;
    try {
      st = await lstat(this.currentLink);
    } catch {
      return undefined;
    }
    if (!st.isSymbolicLink()) {
      throw new Error(`${this.currentLink} exists but is not a symlink/junction managed by fxup. Move it away first.`);
    }
    const target = await readlink(this.currentLink);
    const name = basename(target.replace(/[\\/]+$/, ""));
    return /^\d+$/.test(name) ? Number(name) : undefined;
  }

  /**
   * Point `current` at artifacts/<build>. On Linux a relative symlink is created
   * next to the old one and renamed over it (atomic). Windows cannot rename a
   * junction over an existing one, so the old junction is removed first; removing
   * a junction never touches the directory it points to.
   */
  async switchTo(build: number): Promise<void> {
    const dir = this.buildDir(build);
    if (!existsSync(dir)) throw new Error(`Build ${build} is not installed (${dir} missing)`);
    // Throws if `current` is a real directory we must not touch.
    await this.getCurrent();

    if (this.nodePlatform === "win32") {
      if (await lstat(this.currentLink).catch(() => null)) await unlink(this.currentLink);
      await symlink(dir, this.currentLink, "junction");
    } else {
      const tmp = `${this.currentLink}.fxup-tmp`;
      await rm(tmp, { force: true });
      await symlink(join(ARTIFACTS_DIR_NAME, String(build)), tmp, "dir");
      await rename(tmp, this.currentLink);
    }
  }

  async readState(): Promise<FxupState> {
    try {
      const raw = JSON.parse(await readFile(this.stateFile, "utf8")) as Partial<FxupState>;
      return {
        previous: typeof raw.previous === "number" ? raw.previous : undefined,
        failed: raw.failed && typeof raw.failed === "object" ? raw.failed : {},
        history: Array.isArray(raw.history) ? raw.history : [],
      };
    } catch {
      return { failed: {}, history: [] };
    }
  }

  async writeState(state: FxupState): Promise<void> {
    await mkdir(join(this.installDir, STATE_DIR_NAME), { recursive: true });
    state.history = state.history.slice(-HISTORY_LIMIT);
    const tmp = `${this.stateFile}.tmp`;
    await writeFile(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
    await rename(tmp, this.stateFile);
  }

  /**
   * Switch `current` to `build` and remember the build we switched away from
   * as `previous`, so `fxup rollback` can return to it.
   */
  async activate(build: number, action: FxupState["history"][number]["action"]): Promise<number | undefined> {
    const from = await this.getCurrent();
    await this.switchTo(build);
    const state = await this.readState();
    if (from !== undefined && from !== build) state.previous = from;
    state.history.push({ build, at: new Date().toISOString(), action });
    await this.writeState(state);
    return from;
  }

  async markFailed(build: number, reason: string): Promise<void> {
    const state = await this.readState();
    state.failed[String(build)] = { reason, at: new Date().toISOString() };
    await this.writeState(state);
  }

  async clearFailed(build: number): Promise<void> {
    const state = await this.readState();
    if (state.failed[String(build)]) {
      delete state.failed[String(build)];
      await this.writeState(state);
    }
  }

  async removeBuild(build: number): Promise<void> {
    const current = await this.getCurrent();
    if (current === build) throw new Error(`Refusing to delete build ${build}: it is the current build`);
    await rm(this.buildDir(build), { recursive: true, force: true });
  }

  /**
   * Delete old builds beyond `keep`, never touching current or previous.
   * Returns the removed build numbers.
   */
  async prune(keep: number): Promise<number[]> {
    if (keep <= 0) return [];
    const installed = await this.listInstalled();
    const current = await this.getCurrent();
    const { previous } = await this.readState();
    const protectedBuilds = new Set([current, previous].filter((b): b is number => b !== undefined));
    const kept = new Set<number>(protectedBuilds);
    for (const b of installed) {
      if (kept.size >= Math.max(keep, protectedBuilds.size)) break;
      kept.add(b);
    }
    const removed: number[] = [];
    for (const b of installed) {
      if (!kept.has(b)) {
        await rm(this.buildDir(b), { recursive: true, force: true });
        removed.push(b);
      }
    }
    return removed;
  }
}
