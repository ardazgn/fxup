import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { archiveKind, extractArchive, tarBinary } from "../src/extract.js";

let dir: string;
let src: string;

beforeEach(async () => {
  // Non-ASCII on purpose: real install paths look like C:\Users\x\Masaüstü\...
  dir = await mkdtemp(join(tmpdir(), "fxup-extract-Masaüstü-"));
  src = join(dir, "src");
  await mkdir(join(src, "alpine"), { recursive: true });
  await writeFile(join(src, "run.sh"), "#!/bin/sh\n");
  await writeFile(join(src, "alpine", "nested.txt"), "nested");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Try to create an archive with the system tar; returns false if this tar can't write the format. */
function create(args: string[]): boolean {
  try {
    execFileSync(tarBinary(), args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("archiveKind", () => {
  it("detects formats from names and URLs", () => {
    expect(archiveKind("https://x/prod/abc/fx.tar.xz")).toBe("tar.xz");
    expect(archiveKind("https://x/prod/abc/server.zip?token=1")).toBe("zip");
    expect(archiveKind("server.7z")).toBe("7z");
    expect(() => archiveKind("server.rar")).toThrow(/Unsupported/);
  });
});

describe("extractArchive (system tar)", () => {
  it("extracts .tar.xz", async () => {
    const archive = join(dir, "fx.tar.xz");
    expect(create(["-cJf", archive, "-C", src, "."])).toBe(true);
    const dest = join(dir, "out", "38435");
    await extractArchive(archive, dest);
    expect(await readFile(join(dest, "alpine", "nested.txt"), "utf8")).toBe("nested");
    expect(existsSync(`${dest}.extracting`)).toBe(false);
  });

  it.runIf(process.platform === "win32")("extracts .zip with Windows bsdtar", async () => {
    const archive = join(dir, "server.zip");
    expect(create(["-a", "-cf", archive, "-C", src, "."])).toBe(true);
    const dest = join(dir, "out", "38436");
    await extractArchive(archive, dest);
    expect(existsSync(join(dest, "run.sh"))).toBe(true);
  });

  it.runIf(process.platform === "win32")("extracts .7z with Windows bsdtar", async () => {
    const archive = join(dir, "server.7z");
    expect(create(["--format", "7zip", "-cf", archive, "-C", src, "."])).toBe(true);
    const dest = join(dir, "out", "38437");
    await extractArchive(archive, dest);
    expect(await readFile(join(dest, "alpine", "nested.txt"), "utf8")).toBe("nested");
  });

  it("cleans up and throws on a corrupt archive", async () => {
    const archive = join(dir, "broken.tar.xz");
    await writeFile(archive, "this is not an archive");
    const dest = join(dir, "out", "1");
    await expect(extractArchive(archive, dest)).rejects.toThrow();
    expect(existsSync(dest)).toBe(false);
    expect(existsSync(`${dest}.extracting`)).toBe(false);
  });

  it("refuses to overwrite an existing build directory", async () => {
    const dest = join(dir, "exists");
    await mkdir(dest);
    await expect(extractArchive(join(dir, "x.tar.xz"), dest)).rejects.toThrow(/already exists/);
  });
});
