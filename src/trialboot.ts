import { spawn, spawnSync, type ChildProcess } from "node:child_process";

export interface TrialBootOptions {
  command: string;
  args: string[];
  cwd: string;
  /** Fail if `successPattern` has not matched within this time. */
  timeoutMs: number;
  /** After success, keep watching this long; a crash or failure pattern in that window is a failure. */
  stableMs: number;
  successPattern: RegExp;
  failurePatterns: RegExp[];
  /** Called for every output line (already stripped of ANSI colors). */
  onLine?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
}

export interface TrialBootResult {
  ok: boolean;
  reason: string;
  durationMs: number;
  /** Last lines of server output, for diagnostics. */
  tail: string[];
}

const TAIL_LINES = 40;
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI, "");
}

/**
 * Kill the whole process tree. FXServer (and run.sh) start child processes,
 * so killing only the direct child could leave a server holding the port.
 */
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

/**
 * Start the server, watch its output and decide whether this build boots.
 *
 * Success = `successPattern` appears before `timeoutMs`, and then the server
 * survives `stableMs` more without exiting or printing a failure pattern.
 * Failure = spawn error, early exit, a failure pattern, or timeout.
 * The server is always killed before this resolves.
 */
export function trialBoot(opts: TrialBootOptions): Promise<TrialBootResult> {
  const started = Date.now();
  const tail: string[] = [];

  return new Promise((resolvePromise) => {
    let settled = false;
    let succeededAt: number | undefined;
    let timer: NodeJS.Timeout | undefined;
    let child: ChildProcess;

    // Ctrl+C / SIGTERM during a trial boot: stop the server and report a failure,
    // so the caller still rolls back instead of leaving an untested build active.
    const onSignal = (sig: NodeJS.Signals) => finish(false, `Interrupted (${sig})`);
    const finish = (ok: boolean, reason: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      killTree(child);
      resolvePromise({ ok, reason, durationMs: Date.now() - started, tail: tail.slice() });
    };

    try {
      child = spawn(opts.command, opts.args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        // Own process group on POSIX so killTree can signal the whole group.
        detached: process.platform !== "win32",
      });
    } catch (err) {
      resolvePromise({
        ok: false,
        reason: `Could not start server: ${(err as Error).message}`,
        durationMs: Date.now() - started,
        tail,
      });
      return;
    }

    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    const onLine = (raw: string) => {
      if (settled) return;
      const line = stripAnsi(raw).replace(/\r$/, "");
      if (line.length === 0) return;
      tail.push(line);
      if (tail.length > TAIL_LINES) tail.shift();
      opts.onLine?.(line);

      const bad = opts.failurePatterns.find((p) => p.test(line));
      if (bad) return finish(false, `Failure pattern /${bad.source}/ matched: ${line.trim()}`);

      if (succeededAt === undefined && opts.successPattern.test(line)) {
        succeededAt = Date.now();
        if (timer) clearTimeout(timer);
        if (opts.stableMs <= 0) return finish(true, `Success pattern matched: ${line.trim()}`);
        timer = setTimeout(
          () => finish(true, `Server booted and stayed up for ${Math.round(opts.stableMs / 1000)}s`),
          opts.stableMs,
        );
      }
    };

    const lineReader = () => {
      let buf = "";
      return (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const parts = buf.split("\n");
        buf = parts.pop() ?? "";
        for (const p of parts) onLine(p);
        if (buf.length > 64_000) {
          onLine(buf);
          buf = "";
        }
      };
    };
    child.stdout?.on("data", lineReader());
    child.stderr?.on("data", lineReader());

    child.on("error", (err) => finish(false, `Could not start server: ${err.message}`));
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const how = signal ? `signal ${signal}` : `code ${code}`;
      if (succeededAt === undefined) finish(false, `Server exited (${how}) before booting`);
      else finish(false, `Server exited (${how}) during the ${Math.round(opts.stableMs / 1000)}s stability window`);
    };
    // Prefer "close" (all output has been read); fall back shortly after "exit"
    // in case a grandchild keeps the pipes open.
    child.on("close", onExit);
    child.on("exit", (code, signal) => {
      setTimeout(() => onExit(code, signal), 2000).unref();
    });

    timer = setTimeout(
      () =>
        finish(
          false,
          `Timed out after ${Math.round(opts.timeoutMs / 1000)}s waiting for /${opts.successPattern.source}/`,
        ),
      opts.timeoutMs,
    );
  });
}
