# dsh-path-tool

![Left: go build blocked by the sandbox with permission denied. Right: with dsh-path-tool installed, Build Succeeded.](./docs/banner.png)

English | [中文](./README.md)

**Terminal PATH Tool** — the name shown in the Plugins page (中文名：终端路径工具). Make shell commands inside DSH (DeepSeek Harness) **find** the tools installed outside the default `PATH`, and let builds under the restricted sandbox **write** to their own cache directories. Both features are configurable from a form in the Plugins page.

## The problem

DSH runs shell commands with `bash -c` — **non-interactive, non-login, and it reads no rc files**. That means:

- On macOS, a DSH launched from Finder/Dock inherits only `/usr/bin:/bin:/usr/sbin:/sbin`, so `/opt/homebrew/bin` is invisible and everything installed via Homebrew (`git`, `go`, `rg`, `mysql`, …) simply "does not exist" as far as the model is concerned;
- Setting `PATH` in `~/.zshenv` does not help, because `bash -c` never loads it;
- DSH itself deliberately **does not** read your shell config: its bootstrap names reject `PATH` from `.env`, and the `ctx.shellEnv` registry only covers the `DSH_*` namespace.

The other half is the sandbox. `workspace-write` allows writes only under "the session workspace + `/tmp`", while Go must write `GOCACHE` (`~/.cache/go-build`) and `GOMODCACHE` (`~/go/pkg/mod`). Those live outside the sandbox, so **every** `go build` triggers a sandbox escalation prompt — one that should only interrupt you when you genuinely want to touch files outside the workspace.

This plugin turns both into a one-time configuration.

## Features

| Feature | Description |
| --- | --- |
| PATH injection | Prepend or append directories to the `PATH` of **every** shell command, covering foreground, `run_in_background`, and timeout-to-background execution |
| Sandbox widening | Under `workspace-write`, additionally allow writing to the directories you list; works with macOS Seatbelt, Linux bwrap, and the Landlock fallback |
| GUI configuration | Add and remove directories row by row, switch prepend/append, restore this platform's defaults with one click; changes apply to the next command |
| Platform defaults | Default directories are generated for the host platform (macOS `/opt/homebrew/*`, Linux `/usr/local/*`), so you never get paths that do not exist on your machine |
| Zero dependencies | No bundling, no build step; `react` comes from DSH, and every other control is hand-drawn |

## How it works

```mermaid
flowchart LR
    subgraph Host["DSH Host"]
        P["Plugins page form<br/>(client.js)"] -->|"PUT /dsh-path-tool/prefs"| R["Prefs route<br/>(index.mjs)"]
        R -->|"prefs.json"| F[("$DSH_HOME/dsh-path-tool/prefs.json")]
        R -->|"in-memory authority"| E["Patched ctx.shell<br/>resolve / execute"]
        R --> S["Patched ctx.sandbox<br/>confine()"]
    end
    E -->|"spec.env.PATH"| B["bash -c"]
    S -->|"rewritten argv profile"| C["bwrap / Seatbelt / landlock-run"]
```

### PATH injection

The plugin patches `resolve` and `execute` on the `ctx.shell` **instance**. `execute(spec)` is the single funnel for every execution request, so rewriting `spec.env.PATH` there covers all execution paths without merging the `PATH` twice. Preferences are kept in memory and re-read on every execution — no restart needed after an edit.

> Re-`provide`-ing a service under the same name does **not** work: cordis throws `service "shell" has been registered`.

### Sandbox widening

The plugin patches `ctx.sandbox.confine()` and appends writable directories to the argv it returns:

| Backend | How the directory is added |
| --- | --- |
| Seatbelt (macOS) | Append `(allow file-write* (subpath "…"))` to the SBPL profile |
| bwrap (preferred on Linux) | Insert `--bind <dir> <dir>` before `--`; a later mount overrides the read-only root |
| Landlock (Linux fallback) | Insert `--rw <dir>` before `--` |

**The sandbox itself is unchanged** — only the writable set grows. `read-only` and `danger-full-access` are unaffected. All three backends require the granted path to exist, so the plugin creates missing directories when preferences are saved.

> **Shell only, not the file tools.** The writable set of the file tools (`dsh-fs-sandbox`) is still computed by the original rules; the model cannot use this to read or write your cache directories. This is intentional.

## Installation

Requirements: DSH `>=0.2.0-rc.1`, with no upper bound (see `engines.dsh` in `package.json`), and Node.js ≥ 22.

### Option 1: install from a local directory (recommended for this repo)

```bash
# Link this directory into the profile
dsh plugin --profile web add link:/absolute/path/to/dsh-path-tool
```

Alternatively, add a `link:` dependency to `~/.dsh/profiles/web/package.json` under `dependencies` and list `"dsh-path-tool"` in `dsh.profile.bundles`.

### Option 2: from the Plugins page

Open the DSH Web UI → Plugins → install, and point `dsh-path-tool` at this directory; the installer also accepts local paths.

Restart `dsh web` afterwards (or let HMR reload it); the plugin inserts its own configuration row automatically.

## Configuration

Plugins page → Installed → **Terminal PATH Tool** (`dsh-path-tool`) → Configure, or use that row's Configure entry.

| Option | Description | Default |
| --- | --- | --- |
| Extra PATH directories | Must be absolute paths; relative ones are ignored; duplicates are removed | macOS: `/opt/homebrew/bin`, `/opt/homebrew/sbin`, `/opt/homebrew/opt/mysql-client/bin`<br/>Linux: `/usr/local/bin`, `/usr/local/sbin`, `~/.local/bin` |
| Injection position | "Prepend" puts these directories ahead of the system `PATH`; "Append" only applies when the system `PATH` has no match | Prepend |
| Extra writable directories (workspace-write) | Only effective in `workspace-write`; missing directories are created automatically | `GOCACHE` and `~/go/pkg/mod` |

Preferences are authoritative in `$DSH_HOME/dsh-path-tool/prefs.json` (`DSH_HOME` defaults to `~/.dsh`). You can edit that file directly or use the route:

```bash
# Read current prefs, platform defaults, and sandbox attach status
curl -s http://127.0.0.1:3080/dsh-path-tool/prefs | jq

# Overwrite prefs (PUT and POST are equivalent)
curl -s -X PUT http://127.0.0.1:3080/dsh-path-tool/prefs \
  -H 'content-type: application/json' \
  -d '{"pathEntries":["/opt/homebrew/bin"],"mode":"prepend","sandboxRoots":["/Users/me/.cache/go-build"]}'
```

A `GET` response looks like this:

```json
{
  "ok": true,
  "prefs": { "pathEntries": ["…"], "mode": "prepend", "sandboxRoots": ["…"] },
  "defaults": { "pathEntries": ["…"], "mode": "prepend", "sandboxRoots": ["…"] },
  "status": { "platform": "darwin", "sandboxAttached": true }
}
```

When `status.sandboxAttached` is `false`, the configuration page shows a notice: the host exposes no usable `ctx.sandbox`, so "extra writable directories" has no effect (PATH injection is unaffected).

> **Security note**: `dsh-host-webserver` does no authentication of its own; it relies on binding to a loopback address (default `127.0.0.1`) plus DSH's trusted-host mechanism. If you expose the Web UI to others through a reverse proxy or `--trusted-host`, **anyone who can open that UI can rewrite this plugin's preferences** — including putting arbitrary directories on the `PATH` and granting arbitrary writable paths. Do not expose a DSH running this plugin to untrusted users.

## Verifying

1. **PATH**: ask the model to run `which <your-tool>`; it should resolve into the directory you configured. The host log line `[dsh-path-tool] PATH prepend: …` also reports it.
2. **Sandbox**: point `GOCACHE` at a configured directory under `workspace-write` and run `go build`; no sandbox approval should be prompted. `[dsh-path-tool] workspace-write 额外可写: …` lists the directories actually granted.
3. **Unit tests**:

   ```bash
   npm test
   ```

## Compatibility

- Declares `engines.dsh: ">=0.2.0-rc.1"` — a lower bound only, with no upper limit. The lower bound is the earliest DSH release that provides every interface the plugin uses. DSH validates that range both at install time and at profile startup; an older DSH requires an explicit exemption instead of silently composing a broken tree. With no upper bound, newer DSH releases are not blocked by the version check, so a future breaking interface change needs a new plugin release.
- **Windows is not supported**: the plugin targets the POSIX `PATH` and argv shapes. On Windows the defaults are empty and sandbox widening does not apply.
- The sandbox backend is chosen dynamically by DSH's sandbox package. The plugin only recognizes the three argv shapes above; anything unrecognized is returned untouched (and logged).
- `lib/prefs.mjs` reads `DSH_HOME` at module load time, so changing `DSH_HOME` requires a DSH restart.

## Uninstalling

```bash
dsh plugin --profile web remove dsh-path-tool
```

The plugin modifies no DSH files; once removed, `PATH` and the sandbox return to their native behavior. The preferences file `$DSH_HOME/dsh-path-tool/prefs.json` is kept — delete it manually if you no longer need it.

## Development

```bash
npm test                              # 15 cases: three backends, prefs persistence, restore-on-unpatch
node --check index.mjs
node --check client.js
```

Read [`AGENTS.md`](./AGENTS.md) first — it records the hard constraints (idempotent patching, optional injection, prefs isolation, and more). Test fixtures and `DSH_HOME` both live in a temporary directory, so running the tests never touches your local configuration.

## License

[MIT](./LICENSE) © 2026 Zhang Yexi (zetako)
