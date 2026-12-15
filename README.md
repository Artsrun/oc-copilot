# opencode-copilot-bridge

**1.0 beta.** OpenCode as MCP tools for GitHub Copilot: Copilot's agent hands research,
planning or a change to a local OpenCode and gets its answer back. This build has **no
`@oc` chat participant**: VS Code's Copilot harness has none, and VS Code's documentation
says the Local chat that still offers participants "will be removed in February 2027".
`@oc` is the 0.0.x line (last version 0.0.251).

1. **The VS Code extension** — sets the tools up (**OpenCode: Copy MCP Config for
   Copilot**), checks them (**OpenCode: Diagnose**) and offers the read-only gitScan
   tool. The tools themselves run in a server process of their own, outside VS Code.
2. **`scripts/start-parallel-agents.*`** — one worktree + branch per agent
   (OpenCode and Copilot) from the same commit, for a side-by-side comparison.

Requires Git, OpenCode 2 or 1.x installed and authenticated (`opencode` on `PATH`,
or the `executable` setting), Node.js on `PATH` for the MCP server (VS Code's own
runtime stands in without it), and a Copilot client that calls MCP tools. See
[OpenCode 2](#opencode-2) for what differs.

## The extension

```bash
npm install && npm run compile
code --extensionDevelopmentPath .
```

Or install a built VSIX: `code --install-extension dist/opencode-copilot-bridge-<version>.vsix`
(a pre-release version, which the Marketplace refuses and `scripts/update.js` does not
install).

Run **OpenCode: Copy MCP Config for Copilot**, merge what it copies into
`~/.copilot/mcp-config.json`, and start a new Copilot chat: the agent now has
`opencode_ask` (read-only research and planning) and, if you opt in, `opencode_dev`
(edits). Every setup step is in [the section below](#opencode-in-the-copilot-harness-mcp-tools-beta).

It runs on **OpenCode 2** (`@opencode/cli`); OpenCode 1 still works but is deprecated
(see [OpenCode 2](#opencode-2)). The default agent is the read-only **plan** agent — read-only by permission in
every OpenCode process the bridge starts — or a stricter one of your own via
`planAgent` (see [Read-only turns](#read-only-turns-enforced-planagent-and-look)).

### What 1.0 changes

VS Code 1.142 started making the **Copilot** harness the default for new chat
sessions, and that harness has no chat participants: VS Code lists the participant API
as deprecated, kept for **Local** sessions, and says Local "will be removed in
February 2027" (1.146 release notes, November 2026). A chat participant has nowhere to
answer after that, so 1.0 registers none: no `@oc`, no `/dev` or other chat command, no
`Ctrl+Alt+O`, no inline chat, no follow-up chips. OpenCode reaches Copilot through MCP
tools instead.

| In 0.0.x | In 1.0 |
| --- | --- |
| `@oc <task>` (plan) | `opencode_ask` |
| `@oc /dev <task>` | `opencode_dev`, only with `--dev` in the entry's `args` |
| One session per chat thread | A `sessionId` in each result, passed back to continue |
| Stop | `opencode_cancel`, or the client's own cancel |
| `/parallel`, `/worktree`, `/sessions`, `/compact`, `/btw`, `/undo`, `effort:`, chips | Not there yet |
| Settings only `@oc` read | Retired: marked so in the Settings editor, with no effect (see [Settings](#settings)) |

The chat code is still in the package while its tests are moved over, and nothing
registers it. **OpenCode: Diagnose** says so, and names VS Code's two harness settings.

### OpenCode in the Copilot harness: MCP tools (beta)  <!-- claim:mcp-tools -->

The Copilot harness calls MCP (Model Context Protocol) tools, and 1.0's whole
surface is one: the bridge ships OpenCode as an MCP server of its own, so Copilot's
agent hands a task to OpenCode and gets its answer back. It is the engine the 0.0.x
`@oc` ran on, in a process outside VS Code.

**Status: beta.** Measured against real OpenCode 1.19.5, 1.19.6, 2.3.0 and 2.3.2 with an
MCP client of the bridge's own (`scripts/probe-mcp.js`, 19 rows each). **Not yet run inside a
Copilot-harness chat**: whether the harness offers the tools, asks before running
`opencode_dev`, and how long it lets one call run is still to be measured.

**Set it up.** The harness does not get an extension's MCP servers; it reads your own
`~/.copilot/mcp-config.json`. Run **OpenCode: Copy MCP Config for Copilot**, merge
the `mcpServers.opencode` entry it copies into that file, and start a new chat. The
entry starts a copy of the server kept in the extension's global storage, so an
update does not move it. It runs as `node` from PATH (measured on Node 22 and 24); without one
the entry uses VS Code's own runtime.

| Tool | What it does |
| --- | --- |
| `opencode_ask` | Research, review or plan, read-only: the plan agent (or `planAgent`) under the rules `enforceReadOnly` sets (see [Read-only turns](#read-only-turns-enforced-planagent-and-look)). A run whose rules cannot be verified is not sent. |
| `opencode_dev` | Make a change with `devAgent`: edits files and runs commands. **Only with `"--dev"` added to the entry's `args`**; marked destructive, so a client can ask first. |
| `opencode_wait` | The answer of a run that was still going when its call returned. |
| `opencode_cancel` | Stop a run. |

- **Arguments:** `prompt`; `folder` (absolute path; default: where the client started
  the server); `sessionId` (from an earlier result, to continue that conversation);
  `model` (`provider/model`).
- **A long run does not hold the call.** After 100 s a call returns `status=running`
  and a `jobId`, and `opencode_wait` collects the answer. `"--wait-ms", "<n>"` in
  `args` changes that limit.
- **Folders.** Any project folder a call names is accepted, except your home folder
  and a drive's root. To limit the server to some folders, add
  `"--folder", "<path>"` (repeatable) to `args`.
- **Settings.** The server reads the bridge's settings as you set them in **User**
  settings; a workspace's values never reach it. It always starts an OpenCode
  server of its own, and stops it when the client closes it. A setting that shapes that
  server applies when the server next starts one: restart the MCP server after
  changing `executable`, `dataHome`, `otlpEndpoint` or the read-only rules (see
  *Settings*).
- **Cost.** Copilot's model reads the prompt and the answer; OpenCode's model does
  the work. Two models are paid for a delegated task.
- **Not there yet:** `effort`, worktrees and parallel lanes, streaming into the chat.

To check it: **OpenCode: Diagnose** has the row `copilot harness tools` (where the
copy is, and whether your config names it); `node <path>/oc-mcp-server.js --settings
<path>/engine-settings.json --selftest` prints what the server would run with,
without sending a prompt; and `oc-mcp.log` beside it records every request the
client sent, with the protocol version it named.

### How it behaves

- **Nothing hangs.** stdin is closed; nobody waits on an answer nobody can
  give. The bridge answers OpenCode's asks itself: `opencode_dev` approves once,
  `opencode_ask` refuses with a note, and a question gets "ask in your reply".
  A silent run ends on `idleTimeoutMs`; there is no wall clock unless `timeoutMs`
  sets one.
- **Stop stops.** `opencode_cancel`, or the client's own cancel, aborts the run on
  the server, its subagents too. The answer so far and the session are kept.
- **One run per session.** A prompt for a session whose job is still going is
  refused with the job's id to wait for or cancel; nothing queues silently.
- **A prompt that may have reached OpenCode is never sent again.** A run that fails
  after the prompt was written is `failed` and names its `sessionId`, so the client
  can go on in that session; `refused` means nothing was sent.
- **The folder a call names is the folder it works in**: every request to
  OpenCode's server is scoped to it.
- **The model is yours or OpenCode's**: the call's `model`, else the `model`
  setting; with neither, OpenCode keeps a session on the model it last ran.
- **Windows**: a sibling `opencode.exe` is preferred over the `.cmd` shim, else
  the line is hand-quoted; a kill reaps the process tree.

### OpenCode 2  <!-- claim:opencode-2-api -->

OpenCode 2 (`@opencode/cli`, installed as `opencode` too) is a different program,
with a new server API, permission format and `run` flags. The bridge drives it
through its HTTP API. An `opencode` that says 1.x still runs as it always has, but
OpenCode 1 is deprecated and a later release drops it. Tested on
2.0.18 to 2.3.2: every manual check on 2.0.29 and 2.0.32, the probe's rows on 2.0.18,
2.1.4, 2.2.0, 2.2.5, 2.2.6, 2.2.7, 2.3.0 and 2.3.2; nightly on 2.0.29, 2.2.5, 2.2.7, 2.3.0,
2.3.2 and the latest.

- **One server, the bridge's own.** Every run goes through an `opencode serve` the
  bridge starts (the MCP server starts its own and stops it when the client closes
  it). 2.x's `run` takes none of the bridge's flags, and a cold
  run's rules cannot be read back. Its API answers only the password the server
  printed (kept in memory, never logged); another window's or your own 2.x
  server is never adopted.
- **Read-only, verified or not sent.** OpenCode 2's own `plan` writes (a plan
  turn ran `echo > file`, and so did its `explore` and `general` subagents, on
  both versions). The bridge's overrides go in 2.x's format, and a plan turn is
  sent only when the server lists them for `plan`; otherwise nothing is sent.
- **What read-only turns lack on 2.x.** MCP tools from 2.2.0 only, and only the ones
  `readOnlyTools` lists, by name. On 2.0 and 2.1 they have none: the tools live inside
  Code Mode's `execute`, which stays denied.
- **What OpenCode 2 itself lacks**, per its migration guide: language servers do not
  run (no LSP tools or diagnostics), and V1 plugins do not run. Paths outside the
  project are allowed by default, so `opencode_dev` is not limited to the folder; a read-only
  turn is (measured).
- **Not yet:** answering OpenCode's questions.
- **Your own permission rules.** OpenCode 2 applies `opencode.json`'s
  `permission` and `agent.<name>.permission` as 1.x does (`bash` read as its
  `shell`), and `.opencode/agents/<name>.md` frontmatter too (2.0.29 to 2.3.2,
  measured). Earlier versions of the bridge said otherwise: that measurement
  read a list OpenCode was still loading.
- **A later major** (3.x) is tried the same way, with a note that it is outside
  the versions the bridge was tested with; read-only turns stay refused unless
  the server lists the bridge's rules.

**Your sessions.** Both majors use the same data folder (`~/.local/share/opencode`).
The first time OpenCode 2 opens a folder 1.x used, it imports the sessions: a `sessionId`
a 1.x run returned goes on in it. 1.x still opens the
folder and goes on in its own sessions, so going back works. From then on each sees
only what it wrote: 1.x does not list a session 2.x made, and 2.x does not import
one 1.x makes later. The import also clears the folder's `event` table; 1.x carried
on without it. (`scripts/probe-data-folder.js`: 1.19.5 with 2.0.29, 2.2.5 and 2.3.2, a
small folder; a large one's import time is not measured.)

A folder that OpenCode 2 *created* is different: 1.x cannot open it at all (1.19.3:
"Database is not empty and has no session table", measured). Give the 1.x its own
folder with the `dataHome` setting, or by starting VS Code with `XDG_DATA_HOME` set
(PowerShell: `$env:XDG_DATA_HOME = "$HOME\.opencode1\data"; code .`, with every VS Code
window closed first).

#### Staying on OpenCode 1 (deprecated)  <!-- claim:opencode-1-only -->

OpenCode 1 is deprecated here: it runs, and a later release removes the 1.x code (the
CLI transport, the 1.x API).

With `opencodeCopilotBridge.opencode2` set to `false`, a run that meets 2.x says so at
once and runs nothing: the server it started answers health with a web page, `run`
rejects `--attach` or `--variant`, or `--version` says `v2` — checked once before the
first CLI run, and again when the file behind
`executable` changes, as when a 2.x is installed over a 1.x. Its server password stays
out of the log; **Diagnose** marks a 2.x version ✗.

To keep OpenCode 2 installed and run the bridge on 1.x, give the bridge a 1.x of its own:

```bash
npm i --prefix ~/.opencode1 opencode-ai@1
```

Set `opencodeCopilotBridge.executable` to `~/.opencode1/node_modules/.bin/opencode`
(Windows: `~/.opencode1/node_modules/.bin/opencode.cmd`) and run **OpenCode: Diagnose**. It reads the
same config files, and OpenCode's migration guide says a config converted for 2.x is
not for 1.x. `…/.bin/opencode auth list` shows whether the 1.x has your credentials; if
not, log it in as your organization says.

## Read-only turns: enforced, `planAgent` and `look`

OpenCode's built-in `plan` is read-only by instruction, not permission: on
1.19.0 and 2.0.29 it runs `echo hi > file`, and the built-in `explore` it may
hand work to runs any shell command. So with `enforceReadOnly` (on by default)
every OpenCode process the bridge starts — its server or a cold `opencode run` — gets read-only rules for `plan` and each
`readOnlySubagents` agent through `OPENCODE_CONFIG_CONTENT`, which OpenCode
merges over your config files (your own agent settings, such as a model, stay):

- no edits and no writing tools;
- no shell: inspection commands can execute writing helpers too;
- reading (`.env` files aside), searching and the web;
- MCP tools only as `readOnlyTools` lists them (default: the bridge's gitScan;
  1.x names them `<server>_<tool>`, e.g. `jira_get*`; 2.2 and later by name too);
  on 2.0 and 2.1 none, as they run inside Code Mode, which can send any request;
- subagents only from `readOnlySubagents`, which get the same rules — in
  `opencode_dev` runs too: `explore` is a search agent.

**Checked where it runs, refused if reopened.** OpenCode merges your config
files into those rules key by key and keeps your file's keys in place, so a
key the bridge does not set — an MCP tool (`"github_*": "allow"`), a custom
tool, `task: { "general": "allow" }` under `agent.plan.permission` — kept its
allow (1.18.35, 1.19.0 measured). So before each read-only run the bridge
reads the agent's effective rules where the run happens (`GET /agent` on a
server, `opencode agent list` for a cold run, kept until a config file
changes) and allows nothing beyond the reach above. If a config file gives
something back, nothing is sent: the result names the rule (`` `w_*: allow` ``).
Remove the key, use `opencode_dev`, or set
`enforceReadOnly: false`. A reopened subagent on a server is left out of
read-only runs instead (the session's rules can withhold it; a cold run
cannot, so there it refuses too).

`opencode_dev` is unchanged: `build` keeps its own rules. Inspection uses read/search
tools and gitScan. The previous shell allowlist let a Git external helper write
on OpenCode 1.18.35; shell removal is checked by `scripts/probe-readonly.js`.
A verified read-only run says so in its result. Unverified runs say which
agent or server could not be verified. `enforceReadOnly: false`
restores 0.0.214: read-only by instruction. <!-- claim:enforced-read-only -->

**Always the bridge's own server.** The MCP server starts an OpenCode server of its
own, with the rules above, and adopts none: it ignores `serverPort`, so a server you
started yourself, whose agents keep their own rules, is never the one a read-only run
reaches. The bridge does not deny the shell on a session instead: OpenCode copies a
session's deny rules into every subagent it starts later, so an `opencode_dev` run's
subagents in that session could no longer edit. `look` below is read-only on any server.

For a read-only agent of your own — stricter than the rules above (no web, no
subagents) and read-only wherever it runs — use an agent whose permissions
enforce it:

```jsonc
"opencodeCopilotBridge.planAgent": "look"
```

Read-only runs (`opencode_ask`) then run as `look`; `opencode_dev` is
unaffected. The bridge first checks OpenCode loaded the agent for the folder
(`GET /agent`, or `opencode agent list`). If not, the run uses `plan` and
says so: an unknown `--agent` falls back to OpenCode's default, `build`.

Save as `~/.config/opencode/agents/look.md` (Windows:
`%USERPROFILE%\.config\opencode\agents\look.md`), or `.opencode/agents/look.md`
in a repo (then ignore `.opencode/` in git):

```markdown
---
description: Read-only look. Inspects the repo and never changes it. Headless-safe (deny, never ask).
mode: primary
permission:
  "*": deny
  read:
    "*": allow
    "*.env": deny
    "*.env.*": deny
    "*.env.example": allow
  grep: allow
  glob: allow
  list: allow
  lsp: allow
  skill: allow
  todowrite: allow
  todoread: allow
  bash: deny
---

You inspect. You never change anything.
Use read, grep, glob and list; no shell.
No redirects, no subagents, no network.
If a change is needed, write the plan in chat and stop.
```

The shell is disabled rather than classified by command patterns. These are
tool permissions, not an operating-system sandbox or a confidentiality boundary.

Verify: `opencode agent list` shows `look (primary)`; restart the server after
editing it (a running server reads agents once). The debug log shows
`agent=look` or `--agent look`, and a fallback logs `planAgent "look" not usable`.

**Subagents on read-only runs.** OpenCode runs a subagent with its own
permissions, not the run's: the built-in `general` has every tool and edits,
and `explore` runs any shell command. So on a read-only run the session's `task` rules allow only `readOnlySubagents` (default
`["explore"]`) and deny the rest — all of them on a server without the
bridge's rules — and `enforceReadOnly` makes those agents read-only. An `opencode_dev`
run in the same session gets back what its own agent allows: OpenCode keeps a
session's rules and the last match wins, so that run re-applies the dev
agent's `task` rules (`GET /agent`) after the read-only ones. This holds on the
server path; a cold `opencode run` has no session to set rules on, and
there the read-only `plan` itself limits `task`. <!-- claim:read-only-subagents -->

## Isolated work: the parallel scripts

### `scripts/start-parallel-agents.(sh|ps1) "task"`  <!-- claim:worktrees -->

```powershell
.\scripts\start-parallel-agents.ps1 -Task "Implement the feature and add tests"
```

```bash
./scripts/start-parallel-agents.sh "Implement the feature and add tests"
```

Creates `../<repo>-opencode` (`ai/opencode`) and `../<repo>-copilot`
(`ai/copilot`) from the same commit, runs `opencode run --agent build --auto`
in the first and opens the second in a new window for Copilot.

Isolation covers tracked files only: nothing is committed, untracked files
(`.env`, `node_modules`) are not copied, ports and OpenCode's session store are
shared. Review a side with
`git -C ../<repo>-opencode add -N . && git -C ../<repo>-opencode diff main`;
clean up with `git worktree remove --force <path> && git branch -D <branch>`.

**macOS**: VS Code from the Dock does not inherit your shell's `PATH`.
`./scripts/mac-setup.sh doctor` shows what it sees, `set-executable` pins
`opencodeCopilotBridge.executable`, `install` installs the newest `dist/*.vsix`.

**Updating** (any OS): a VSIX installed by hand never updates itself.
`node scripts/update.js` installs the newest delivered VSIX into `code` and
`code-insiders` when it is newer than the installed one — only if its sha256
is the one `docs/released.txt` records for its version. `--from <folder>` takes
VSIXes from a shared folder or a download, `--editor code` limits it to one
editor, `--check` reports without installing. Reload the windows afterwards.
The whole sequence from a checkout (gate, package, record, install, check) is
written for a coding agent in `docs/local-agent.md`.

## Commands

### gitScan MCP

In a trusted local workspace, the default-on `gitScan` setting exposes the
read-only **gitScan** MCP server to Copilot on hosts with the MCP provider API.
It scans the first workspace folder only. Trust, folder and setting changes
refresh the definitions; an untrusted workspace offers none. <!-- claim:git-scan -->

The `gitScan` tool takes no arguments and returns branch, seven-character HEAD,
upstream, ahead/behind and Git's two-character file status. It lists at most
40 changed files plus `…N more`, quotes filenames (including rename source and
destination), and reads no file contents. Git must be on PATH. Git errors are
tool-result text; each status call has a five-second timeout, disables optional
index locks, overrides repository fsmonitor hooks, blanks every configured
filter driver and does not descend into submodules (commit changes only).

**OpenCode uses its own MCP configuration.** Run **OpenCode: gitScan config for
opencode.json** to copy and print a snippet. Merge its `mcp.git-scan` entry into
your existing `opencode.json`; it uses `node` on PATH and a server copy in the
extension's global storage, so extension updates do not invalidate its path.
The generated command pins the current first folder; rerun it to target another
repository. Quit and restart OpenCode, and the client's MCP server, so the OpenCode it
starts loads the configuration.

`pure` applies `--pure` only to CLI runs, where it hides external MCP servers;
the server transport does not apply that flag. Your OpenCode agent's permissions
still decide whether it may call the tool (the sample `look` agent denies MCP).

### Palette entries

| Palette entry | Command id suffix |
| --- | --- |
| **OpenCode: Copy MCP Config for Copilot** — the `mcpServers.opencode` entry for `~/.copilot/mcp-config.json` (see *OpenCode in the Copilot harness*) | `copilotMcpConfig` |
| **OpenCode: Set Default Model** | `setModel` |
| **OpenCode: Refresh Model Catalog** | `refreshModels` |
| **OpenCode: gitScan config for opencode.json** | `gitScanConfig` |
| **OpenCode: Diagnose** — executable, server, models, the Copilot harness settings, where OpenCode's telemetry goes, whether your Copilot config names the MCP server | `diagnose` |
| **OpenCode: Show Debug Log** | `showLog` |
| **OpenCode: Quick Actions** — those, from one list: the status bar item, and a button in the editor title bar (`editorTitleButton`) | `quickActions` |

No keybinding opens a chat: there is no `@oc` to open.

## Settings

All under `opencodeCopilotBridge.`.

| Setting | Default | What it does |
| --- | --- | --- |
| `executable` | `opencode` | OpenCode executable name or path; `~/` is your home folder. |
| `dataHome` | `""` | OpenCode's data folder (`XDG_DATA_HOME`) for every OpenCode process the bridge starts; `~/` is your home folder. Empty: the environment the process inherits. Gives a 1.x its own folder when OpenCode 2 created the default one (see *OpenCode 2*). |
| `otlpEndpoint` | `""` | Where OpenCode 2 sends its OpenTelemetry traces and logs (OTLP over HTTP, JSON), e.g. `http://127.0.0.1:4318`. **OpenCode's logs include each prompt's text.** `off`: nothing, even if the inherited environment sets `OTEL_EXPORTER_OTLP_ENDPOINT` (OpenCode exports whenever that variable is set). Empty: the inherited environment. Diagnose names where it goes. |
| `devAgent` | `build` | Agent `opencode_dev` runs, always passed as `--agent`. |
| `planAgent` | `plan` | Agent for read-only runs (`opencode_ask`), used once OpenCode lists it (see *Read-only turns*). |
| `readOnlySubagents` | `["explore"]` | Literal subagent names a read-only run may start via `task`; trimmed and deduplicated, `*` and `?` rejected. With `enforceReadOnly` only agents with verified shell-free permissions are available. |
| `opencode2` | `true` | Drive OpenCode 2 through its HTTP API (tested on 2.0.18–2.3.2): every run through the bridge's own server, read-only runs only when it lists the bridge's rules (see *OpenCode 2*). A 1.x runs the same either way. Off: an OpenCode 2 is refused. |
| `enforceReadOnly` | `true` | Read-only runs read-only by permission in every OpenCode process the bridge starts: no edits or shell, `readOnlyTools`, read-only subagents (see *Read-only turns*). `opencode_dev` is unchanged. Off: 0.0.214, read-only by instruction. |
| `readOnlyTools` | `["git-scan_gitScan"]` | With `enforceReadOnly`, the MCP tools a read-only run may use, by OpenCode permission name (`<server>_<tool>`, wildcards allowed). A name that would allow a tool that writes, runs commands or starts subagents is left out. On OpenCode 2 from 2.2.0; 2.0 and 2.1 offer none. |
| `serverStartupPollMs` | `350` | Longest gap between health polls while `opencode serve` starts. |
| `serverHostname` | `127.0.0.1` | Host of the `opencode serve` the bridge starts. |
| `timeoutMs` | `0` | Wall-clock cap per run, ms. 0 = none; `idleTimeoutMs` stops hung runs. |
| `idleTimeoutMs` | `300000` | Stop a run after this long with no output, ms. 0 disables it. |
| `model` | — | `provider/id` sent every run (the call's own `model` wins). Empty: OpenCode picks. |
| `modelCatalogTtlMinutes` | `360` | How long the fetched model list stays fresh. 0 = always fetch. |
| `gitScan` | `true` | Expose gitScan MCP to Copilot in a trusted local first folder; OpenCode configuration is separate. |
| `statusBar` | `true` | Status bar item that opens Quick Actions. |
| `editorTitleButton` | `true` | Quick Actions button in the editor title bar. |

The MCP server reads the User-scope values of the settings above, never a workspace's
(see the MCP section), and each User-scope change is written to its settings file at
once. Most apply at the next call. Those that shape the OpenCode server it has already
started (`executable`, `dataHome`, `otlpEndpoint`, `enforceReadOnly`, `readOnlySubagents`,
`readOnlyTools`) apply when the MCP server next starts one: restart the MCP server after
changing one. `modelCatalogTtlMinutes`, `gitScan`, `statusBar` and `editorTitleButton`
belong to the VS Code window alone.

### Retired in 1.0

Only the `@oc` participant read these, or they steered a path that no tool takes now
(`pure`, `transport`, `fallbackModels`, `serverPort`, `debugLog`): the Settings editor
marks each as deprecated, and none has an effect. They stay declared while the chat code
that reads them is still in the package.

| Setting | What it did |
| --- | --- |
| `pure` | `--pure` for cold `opencode run` calls; the server transport ignores it. |
| `attachDevToServer` | `/dev` attached to the warm server instead of booting OpenCode per turn. |
| `prewarmServer` | Started the window's server a few seconds after VS Code started. |
| `toolQuietMs` | How long a running tool might stay silent in a chat turn. |
| `busySessionPolicy` | `abort` or `queue` a message sent to a still-busy session. |
| `transport` | How chat turns reached OpenCode (`auto`, `cli`, `server`); the MCP server always uses the server. |
| `serverPort` | Port of the window's server. The MCP server always starts its own, on a free port. |
| `effort` | Reasoning effort for every turn. |
| `fallbackModels` | The models a timed-out or rate-limited turn handed off to; the MCP server tries one model. |
| `maxHandoffAttempts` | Most models tried in one turn. |
| `includeChatReferences` | Attached files as context and references. |
| `includeEditorSelection` | The editor selection as context. |
| `progressHeartbeatMs` | The live line's elapsed-time ticks. |
| `groupProgress` | Finished thoughts as accordions. |
| `kaomojiBadges` | Marks as inline-code pills. |
| `commandAliases` | Your own `/` aliases. |
| `showThoughtProcess` | Reasoning on the progress line. |
| `turnFooter` | The line under a finished answer. |
| `clarifyVaguePrompts` | Asking before running a bare one-word message. |
| `autoCompact` | Summarizing a long session. |
| `autoCompactEveryTurns` | Turns between summaries. |
| `sessionScope` | One session per chat thread or per folder. |
| `autoParallel` | Lanes offered or run for a list of independent steps. |
| `parallelAllowWrite` | Letting `/parallel` lanes edit. |
| `worktreeDiffMaxMB` | The largest diff `/worktree` read. |
| `debugLog` | Every reasoning and text delta in the log. |
| `notifyOnCompletion` | A notification when a slow run finished out of focus. |
| `notifyAfterMs` | How long a run had to take for that notification. |

## Changelog

Recent releases; the full history is `CHANGELOG.md` in the repository.

### 1.0.0-beta.2

- **MCP-facing messages match the 1.0 surface.** Read-only refusals, identity/data-folder
  errors and the Diagnose server row no longer mention the retired `/ping`, `/dev` or `/new`
  chat commands; they point at what a tool client can do instead (`oc-mcp.log` beside the
  server copy, rerun the call, restart the MCP server). Diagnose also drops the `transport`
  and `fallbackModels` rows, which do not apply to MCP. The suite pins that (`MP`, `BE`).
- **Retired settings are marked and documented.** `pure`, `transport` and `fallbackModels` now
  carry a Settings-editor deprecation note and sit in the README's Retired table; the gate fails
  when a setting's README table disagrees with its manifest deprecation state (`BE`).
- **1.0 beta docs and probes.** README/manual-checks cover VSIX install, the Copy MCP Config
  step, which settings apply when the MCP server starts its OpenCode server, and a 15-minute
  MCP quick pass. The three chat-era probes stand in for the removed participant so they run again.

### 1.0.0-beta.1

- **No `@oc` chat participant.** The manifest contributes no chat participant, keybinding,
  API proposal or participant activation event, and activation registers none: no inline
  chat, no follow-up chips, no warning that `@oc` cannot run. The Copilot harness has no
  participants, and VS Code's documentation gives Local, where they still answer, an end in
  February 2027. OpenCode reaches Copilot as MCP tools (`opencode_ask`, `opencode_dev` with
  `--dev`, `opencode_wait`, `opencode_cancel`), and that section is now beta, not alpha.
  `@oc` stays the 0.0.x line. Checks `IL`, `HR`.
- **A smaller palette.** New Session, New Chat, Ask in Chat, Sessions, Compose Parallel Lanes
  and the worktree commands leave the manifest. **Quick Actions** lists what is left: Copy MCP
  Config for Copilot, Set Default Model, Refresh Model Catalog, gitScan config, Diagnose,
  Show Debug Log. **Diagnose** drops the session rows and says this build has no `@oc`;
  VS Code's two harness settings stay. Checks `QA`, `NS`, `HR`.
- **25 settings are retired**: the Settings editor marks them deprecated and none has an
  effect (see [Settings](#settings)). Activation no longer starts a server in the window:
  nothing there would use it. Check `PV`.
- **The chat code is still in the package** while the suite's groups move to the engine, as
  OpenCode 1's removal is staged; nothing registers it, and the suite stands in for the host.
  `scripts/fixtures/chat-participants.json` keeps the retired manifest declaration.

### 0.0.251

- **`/btw <question>`**: a side question answered from this chat's OpenCode session,
  with nothing added to it (OpenCode 2's `…/generate`: no tools, and it answers while a
  run is going). The answer says it was not added, with its time and cost. Check `BW`.
- **`/undo` and `/redo`**: `/undo` takes your last message out of the session, with its
  file changes, and names the files; again, the one before. `/redo` puts them back one
  message at a time, and a Redo chip follows `/undo`. Your next message makes it final.
  OpenCode 2's staged revert; a running session is told to `/stop` first. Check `UR`.
- **A footer under each finished answer**, as OpenCode's terminal shows it: time ·
  tokens per second (the model's own time, tools left out) · TTFT (time to first token)
  · context and its share of the window · cost. `turnFooter` turns it off. Check `TF`.
- **A rate limit hands off.** With another model in the chain (`fallbackModels`), a
  rate-limited attempt is given up at its second retry and the next model continues;
  waiting it out took 100 s in one logged turn. With none, the live line names the
  model to switch to, and after Stop a **Continue on …** chip, naming that model, leads. Check `RL`.
- **Fewer permission round trips in `/dev`**: a `/dev` session may read OpenCode 2's own
  scratch folder (`…/opencode`, where a long tool output is kept) without an ask per
  file. A rule on that session only: an `always` reply saved a project-wide permission
  on 2.4.3. Read-only turns are unchanged. Check `PE`.
- **The Review chip after `/dev` runs in `/dev`**, and fixes what it finds. Check `LD`.
- OpenCode **2.4.3** passes every probe (`probe-opencode2.js` 30/30, `probe-readonly.js`
  9/9, `probe-mcp.js` 19/19, `probe-data-folder.js` 11/11) and is a pinned nightly cell.
  New `scripts/probe-revert-btw.js` (REFS 0.0.251).

### 0.0.250

- **Fixed: a delivered prompt is not retried when an error mentions a missing
  session**, and a failed continuing turn retains its previous model and context.
  Check `PS`.

### 0.0.249

- **Fixed: a prompt that may have reached OpenCode is never sent again.** A turn whose
  answer was lost in transit (a dropped connection, a server error) is not rerun; it
  says so, and Continue goes to the session that got the prompt; an MCP job says
  `failed` with its `sessionId`, not `refused`. Checks `PS`, `MP`.
- **Diagnose says when the bridge cannot post its own spans** to `otlpEndpoint`
  (`localhost:4318` needs `http://`). Check `OT`.

### 0.0.248

- **Fixed: an `otlpEndpoint` the bridge cannot post to (`localhost:4318`, no scheme)
  no longer fails a finished OpenCode 2 run and sends its prompt twice**; it costs one
  log line. An error span carries no error text. Check `TP`.

