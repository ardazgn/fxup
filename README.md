# fxup

**Update your FiveM/RedM server artifacts safely: fxup downloads the new FXServer build, trial-boots it, and rolls back automatically if it fails.**

```
$ fxup update --channel latest
fxup: Downloading build 38788 from https://cfx-downloads.akamaized.net/prod/.../fx.tar.xz
fxup: Extracting to /opt/fxserver/artifacts/38788
fxup: Switched current -> 38788 (was 38435)
fxup: Trial boot: /opt/fxserver/current/run.sh +set sv_lan 1 +exec server.cfg ...
fxup: Trial boot passed: Server booted and stayed up for 60s
Updated to build 38788 (previous: 38435, "fxup rollback" to go back).
```

## Why

FXServer artifacts are numbered server builds (`server.zip`/`server.7z` on Windows, `fx.tar.xz` on Linux).
Not every build is good: some crash, break scripts, or fail on only one OS. The community keeps a list of
broken builds in the [JG Scripts artifacts DB](https://artifacts.jgscripts.com).

Existing updaters download whatever the channel points at and hope for the best. fxup:

- **skips builds the community flagged as broken** (JG Scripts artifacts DB), unless you pass `--force`;
- **keeps every build in its own folder** (`artifacts/<build>/`) and points a `current` link at the active one;
- **trial-boots** the new build against your server data and watches the log;
- **rolls back automatically** if the server crashes, prints a fatal error, or does not finish booting in time,
  and remembers that build as failed on this machine;
- `fxup rollback` takes you back to the previous build in one command, no re-download.

## Install

Requires Node.js 18.17 or newer and a `tar` that can read `.tar.xz` (Linux) or the built-in
`C:\Windows\System32\tar.exe` (Windows 10/11, reads `.zip`, `.7z` and `.tar.xz`).

From npm (the package is `@ardazgn/fxup`, the command is `fxup`):

```sh
npx @ardazgn/fxup status   # run without installing
npm install -g @ardazgn/fxup   # or install globally, then run `fxup`
```

From source:

```sh
git clone https://github.com/ardazgn/fxup && cd fxup
npm install                # also builds dist/ (prepare script)
node dist/bin.js --help    # or: npm link && fxup --help
```

## Usage

```sh
fxup init                                  # write a default fxup.json in the current folder
fxup status                                # installed build, Cfx channels, broken flags
fxup status --json                         # same, machine-readable
fxup update                                # install the configured channel (default: recommended)
fxup update --channel latest               # recommended | latest | optional | critical
fxup update --build 38781                  # a specific build (current channel builds or ~35 recent builds)
fxup update --build 38781 --url <link>     # any build, from a direct download link
fxup update --dry-run                      # resolve + safety check only, change nothing
fxup update --build 37389 --force          # install even though it is flagged broken
fxup update --verbose                      # show server output during the trial boot
fxup rollback                              # switch current back to the previous build
fxup rollback --to 38435                   # switch to any installed build
fxup list                                  # installed builds, current/previous markers
```

Example `fxup status` (the channel and JG data are real responses from 10 Dec 2026; the install is illustrative):

```
Platform:          windows
Install dir:       C:\fxserver
Current build:     38435
  status:          ok
Previous build:    -
Installed builds:  38435

Cfx channels:
  recommended  38435   txAdmin 8.1.2    ok (installed)
  latest       38788   txAdmin 8.1.3    ok
  optional     38435   txAdmin 8.1.2    ok
  critical     38435   txAdmin 8.1.2    ok
JG Scripts recommends: 38781
```

Exit codes: `0` success, `1` error or the update was rolled back, `2` refused because the build is flagged broken
(handy for cron/CI).

### Before you update

- **Stop your server first.** The trial boot starts a second FXServer with your `server.cfg`; if the live server
  still holds port 30120 the trial boot fails (and fxup rolls back). Typical flow: stop, `fxup update`, start.
- **Point your start script / txAdmin at the `current` link**, e.g. `/opt/fxserver/current/run.sh` or
  `C:\fxserver\current\FXServer.exe`, so it always runs the active build.
- txAdmin ships inside the artifact, so updating the artifact also updates txAdmin.

## Configuration (`fxup.json`)

`fxup` reads `./fxup.json` (or `--config <path>`). Every field is optional; relative paths are resolved against the
config file's folder. See [`fxup.example.json`](fxup.example.json).

```json
{
  "installDir": ".",
  "serverDataPath": "./server-data",
  "platform": "auto",
  "channel": "recommended",
  "keepBuilds": 3,
  "trialBoot": {
    "enabled": true,
    "args": ["+set", "sv_lan", "1", "+exec", "server.cfg"],
    "timeoutSeconds": 180,
    "stableSeconds": 60,
    "successPattern": "Started resource",
    "failurePatterns": ["Segmentation fault", "SIGSEGV", "Unhandled exception", "FATAL ERROR", "Could not bind on"]
  }
}
```

| Field | Default | Meaning |
|---|---|---|
| `installDir` | `.` | Holds `artifacts/<build>/`, the `current` link and `.fxup/state.json`. |
| `serverDataPath` | `./server-data` | Your server data folder (with `server.cfg`). Working directory of the trial boot. |
| `platform` | `auto` | `windows`, `linux` or `auto` (from the OS fxup runs on). |
| `channel` | `recommended` | Default channel for `fxup update`. |
| `keepBuilds` | `3` | Old builds to keep on disk. Current and previous are never deleted. `0` keeps everything. |
| `trialBoot.enabled` | `true` | Turn the trial boot off (not recommended). |
| `trialBoot.command` | `current/FXServer.exe` or `current/run.sh` | Override the executable. Placeholders: `{current}`, `{build}`, `{serverData}`. |
| `trialBoot.args` | `+set sv_lan 1 +exec server.cfg` | Arguments for the server (same placeholders). |
| `trialBoot.timeoutSeconds` | `180` | Fail if `successPattern` has not appeared by then. |
| `trialBoot.stableSeconds` | `60` | After success, keep watching this long for crashes or failure patterns. |
| `trialBoot.successPattern` | `Started resource` | Regex marking a successful boot. |
| `trialBoot.failurePatterns` | see above | Regexes that fail the trial boot the moment they appear. |

The default patterns are heuristics. If your server logs something specific when it is ready (for example a line from
your own resource), use that as `successPattern`.

## How the trial boot and rollback work

On-disk layout:

```
<installDir>/
  artifacts/
    38435/            previous build, untouched
    38788/            new build
  current -> artifacts/38788      symlink (Linux) or directory junction (Windows)
  .fxup/state.json                previous build, failed builds, history
```

`fxup update`:

1. Reads the channel builds and download links from the Cfx changelog API and the broken list from the JG Scripts
   artifacts DB.
2. **Refuses** the build if JG flags it (ranges like `12913-14177` included) or if it already failed a trial boot on
   this machine. `--force` overrides. When it refuses, it suggests JG's recommended build.
3. Downloads to `.fxup/downloads/` (checks the size against `Content-Length`), extracts into
   `artifacts/<build>.extracting/` and renames it to `artifacts/<build>/` only if extraction succeeded.
4. Switches `current` to the new build. On Linux this is an atomic symlink rename; on Windows the old junction is
   removed and a new one created (removing a junction never touches the folder it points to).
5. Starts the server from `current` in `serverDataPath` and reads stdout/stderr:
   - success: `successPattern` appears within `timeoutSeconds` and the server then survives `stableSeconds`
     without exiting or printing a `failurePatterns` match;
   - failure: the server exits early, prints a failure pattern, never prints the success pattern in time,
     or you press Ctrl+C.
   The whole process tree is killed afterwards either way (`taskkill /T` on Windows, process group on Linux).
6. On failure: `current` goes back to the build it pointed at before, the new build folder is deleted, the build is
   recorded as failed (so a later `fxup update` will not pick it again without `--force`), and the last 40 log lines
   are printed.
7. On success: old builds beyond `keepBuilds` are pruned.

`fxup rollback` switches `current` to the build recorded as previous (running it twice toggles back), or to
`--to <build>`. It does not re-download or trial-boot; the previous build is one you already ran.

A lock file (`.fxup/lock`) stops two fxup runs from touching the same install at once.

## Data sources

All URLs live in [`src/constants.ts`](src/constants.ts).

| Source | Used for |
|---|---|
| `https://changelogs-live.fivem.net/api/changelog/versions/{win32,linux}/server` | Channel builds (recommended/optional/latest/critical), download links, txAdmin versions, support dates |
| `https://docs.fivem.net/docs/server-download/?platform=legacy` | Download links of the ~35 most recent builds, for `--build N` |
| `https://artifacts.jgscripts.com/jsonv2` | Broken builds and JG's recommended build |

If the JG DB cannot be reached, fxup warns and continues (the trial boot still protects you). JG's reasons are free
text; fxup treats a report as OS-specific only when it clearly says so ("Failed Linux build", "works OK if using
Windows", "Windows server can hang...", "on Linux artifacts"), otherwise it applies to both platforms.

## Development

```sh
npm install
npm run build        # tsc -> dist/
npm test             # vitest; network is mocked, real API responses are in test/fixtures/
npm run typecheck
```

Tests never download real artifacts. They build tiny `.tar.xz`/`.zip`/`.7z` archives on the fly and use a fake
server script (`test/helpers/fake-server.mjs`) that boots, crashes, hangs or prints errors on demand.

## Known limitations

- No checksum verification: the Cfx APIs do not publish hashes, so fxup only checks the download size.
- `--build N` without `--url` only works for current channel builds and the ~35 builds listed on the Cfx download
  page.
- The trial boot uses your real `server.cfg`, so your server must be stopped first (port conflict) and it will
  connect to the database and Cfx services like a normal start.
- txAdmin-managed servers: fxup does not stop/start the server for you. Stop it in txAdmin, update, start it again.
- An existing non-fxup install is not imported; fxup refuses to replace a real folder named `current`.
- The new "enhanced" Cfx server line shown on the download page is not supported, only the legacy FXServer artifacts.

## Credits

- Broken-build data: [JG Scripts artifacts DB](https://artifacts.jgscripts.com)
  ([source](https://github.com/jgscripts/fivem-artifacts-db)). Thanks to JG Scripts and everyone who reports builds.
- Build and download data: Cfx.re changelog API and server download page.

## Disclaimer

fxup is a community project and is **not affiliated with, endorsed by, or supported by Cfx.re**, Rockstar Games or
Take-Two Interactive. FiveM, RedM and FXServer are trademarks of their respective owners. Use at your own risk and keep
backups of your server data.

## License

[MIT](LICENSE) © Arda Ozgun
