export type Platform = "windows" | "linux";

export function detectPlatform(nodePlatform: NodeJS.Platform = process.platform): Platform {
  return nodePlatform === "win32" ? "windows" : "linux";
}

export function resolvePlatform(value: string | undefined): Platform {
  if (value === undefined || value === "auto") return detectPlatform();
  if (value === "windows" || value === "linux") return value;
  throw new Error(`Invalid platform "${value}" (expected "auto", "windows" or "linux")`);
}

/** Path (relative to the artifact root) of the server launcher for a platform. */
export function serverExecutable(platform: Platform): string {
  return platform === "windows" ? "FXServer.exe" : "run.sh";
}
