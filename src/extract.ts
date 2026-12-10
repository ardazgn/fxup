import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";

export type ArchiveKind = "tar.xz" | "zip" | "7z";

export function archiveKind(fileNameOrUrl: string): ArchiveKind {
  const name = fileNameOrUrl.split(/[?#]/)[0]!.toLowerCase();
  if (name.endsWith(".tar.xz") || name.endsWith(".txz")) return "tar.xz";
  if (name.endsWith(".zip")) return "zip";
  if (name.endsWith(".7z")) return "7z";
  throw new Error(`Unsupported archive type: ${fileNameOrUrl} (expected .tar.xz, .zip or .7z)`);
}

/**
 * Pick the tar binary. On Windows we use the bundled bsdtar
 * (%SystemRoot%\System32\tar.exe, libarchive) because it reads .zip, .7z and
 * .tar.xz, and because a GNU tar earlier on PATH (Git Bash, MSYS2) mangles
 * `C:\` paths and cannot read zip/7z.
 */
export function tarBinary(nodePlatform: NodeJS.Platform = process.platform): string {
  if (nodePlatform === "win32") {
    const sys = join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "tar.exe");
    if (existsSync(sys)) return sys;
  }
  return "tar";
}

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    child.on("error", (err) => reject(new Error(`Could not run ${cmd}: ${err.message}`)));
    child.on("close", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${cmd} exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`));
    });
  });
}

async function extractWith(kind: ArchiveKind, archive: string, dest: string): Promise<void> {
  const tar = tarBinary();
  if (kind === "tar.xz") return run(tar, ["-xJf", archive, "-C", dest]);
  if (kind === "zip") {
    // bsdtar (Windows, macOS, most distros' libarchive-tools) reads zip; GNU tar does not.
    try {
      return await run(tar, ["-xf", archive, "-C", dest]);
    } catch (err) {
      if (process.platform === "win32") throw err;
      return run("unzip", ["-q", "-o", archive, "-d", dest]);
    }
  }
  // 7z: try tar first (bsdtar can read 7z), then a 7-Zip binary on PATH.
  try {
    return await run(tar, ["-xf", archive, "-C", dest]);
  } catch (tarErr) {
    for (const bin of ["7z", "7za", "7zz"]) {
      try {
        return await run(bin, ["x", "-y", `-o${dest}`, archive]);
      } catch {
        /* try next */
      }
    }
    throw new Error(
      `Could not extract ${archive}: tar failed (${(tarErr as Error).message}) and no 7-Zip binary (7z/7za/7zz) was found on PATH`,
    );
  }
}

/**
 * Extract an archive into `destDir`. The archive is unpacked into a temporary
 * sibling directory and renamed into place only after extraction succeeded,
 * so a half-extracted build never appears under artifacts/.
 */
export async function extractArchive(archive: string, destDir: string, kind = archiveKind(archive)): Promise<void> {
  if (existsSync(destDir)) throw new Error(`Destination already exists: ${destDir}`);
  const tmp = `${destDir}.extracting`;
  await rm(tmp, { recursive: true, force: true });
  await mkdir(tmp, { recursive: true });
  try {
    await extractWith(kind, archive, tmp);
    const entries = await readdir(tmp);
    if (entries.length === 0) throw new Error(`Archive ${archive} was empty`);
    await rename(tmp, destDir);
  } catch (err) {
    await rm(tmp, { recursive: true, force: true });
    throw err;
  }
}
