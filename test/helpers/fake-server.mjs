// A stand-in for FXServer used by the tests. It never touches the network.
// Usage: node fake-server.mjs [mode]
// If no mode is given, it reads mode.txt next to this script (so a test
// archive can carry its own behaviour), defaulting to "success".
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const modeFile = join(here, "mode.txt");
const mode = process.argv[2] ?? (existsSync(modeFile) ? readFileSync(modeFile, "utf8").trim() : "success");

const out = (s) => process.stdout.write(s + "\n");
const keepAlive = () => setInterval(() => {}, 1000);

out("[    c-scripting-core] Creating script environments for sessionmanager");
out("[           resources] Scanned 12 resources.");

switch (mode) {
  case "success":
    out("[           resources] Started resource sessionmanager");
    keepAlive();
    break;
  case "ansi":
    out("\x1b[32m[           resources]\x1b[0m Started resource \x1b[36mmapmanager\x1b[0m");
    keepAlive();
    break;
  case "stderr":
    process.stderr.write("[           resources] Started resource spawnmanager\n");
    keepAlive();
    break;
  case "slow":
    setTimeout(() => out("[           resources] Started resource chat"), 400);
    keepAlive();
    break;
  case "crash-before":
    out("[    citizen-server-impl] Something went wrong");
    process.exit(1);
    break;
  case "crash-after":
    out("[           resources] Started resource sessionmanager");
    setTimeout(() => process.exit(139), 200);
    keepAlive();
    break;
  case "error-pattern":
    out("[           resources] Started resource sessionmanager");
    setTimeout(() => out("Segmentation fault (core dumped)"), 100);
    keepAlive();
    break;
  case "hang":
    keepAlive();
    break;
  default:
    out(`unknown mode ${mode}`);
    process.exit(2);
}
