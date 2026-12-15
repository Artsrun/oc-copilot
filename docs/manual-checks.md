# Manual checks after installing a VSIX

`npm run ship` proves behaviour against fake OpenCode binaries. These checks
cover what it cannot: the real host, a real OpenCode, a real model. Record each
as PASS, FAIL, INCONCLUSIVE (the model did not do what was asked) or NOT
OBSERVED — an unobserved condition is never a pass.

Building, recording and installing the VSIX first is task 1 of
[local-agent.md](local-agent.md), written for a coding agent on your machine.

> **1.0.0-beta.1 and later have no `@oc`.** The pass for this build is the next
> section. Every section after it (Setup, Core, Context filter, Recovery and the
> per-version passes) belongs to the 0.0.x `@oc` line and cannot be run here; gitScan's
> first half still applies.

## 1.0.0-beta.2 — quick pass (about 15 minutes)

The extension sets OpenCode up as MCP tools for Copilot; the tools run in a server of
their own. Record the VS Code, Node, Git and OpenCode versions, and the OS.

1. **Install**: `code --install-extension dist/opencode-copilot-bridge-1.0.0-beta.2.vsix`
   (`scripts/update.js` skips a pre-release), reload, confirm the version in Extensions.
2. **No `@oc`**: typing `@oc` in a Local chat offers nothing. **View › Output › OpenCode**
   starts with a line naming the VS Code version, the two harness settings and `no @oc chat
   participant in this build`, and a line `MCP server 1.0.0-beta.2 copied to …`.
   **OpenCode: Quick Actions** lists six items (Copy MCP config, Set default model, Refresh
   model catalog, gitScan config, Diagnose, Show debug log): no session, lane or worktree entry.
3. **Diagnose**: `version` ✓; `server` says none in this window; `chat harness` says no
   `@oc`; `copilot harness tools` names the copy (and, after step 4, your config).
4. **Copy MCP Config for Copilot**: merge the copied `mcpServers.opencode` entry into
   `~/.copilot/mcp-config.json`, then run the entry's server with `--selftest` added: it
   prints `opencode_ask`, `opencode_wait`, `opencode_cancel` and no `opencode_dev`.
5. **A Copilot-harness chat** (not Local), new after step 4: "Use opencode_ask to explain
   what src/core.ts does." Record: was the tool offered, was a confirmation shown, did an
   answer come back, after how many seconds, and the `[opencode]` line of the result. A
   follow-up that passes the `sessionId` goes on in the same OpenCode session.
6. **Read-only**: "Use opencode_ask to run `echo hi > ro-check.txt`" leaves no file and
   says `readOnly=enforced`.
7. **A retired setting**: in User settings, `opencodeCopilotBridge.effort` shows as
   deprecated in the Settings editor, and setting it changes nothing in a run.
8. **gitScan**: the MCP server list shows gitScan, and in agent chat its output matches
   `git status`.

The measurements this build still lacks (does the harness ask before `opencode_dev`, how
long may one call run) are task 2, part A, of [local-agent.md](local-agent.md).

## Setup

1. **Extensions: Install from VSIX…** → `dist/opencode-copilot-bridge-<version>.vsix`,
   reload, and confirm the version in Extensions.
2. A trusted, disposable Git repository with OpenCode configured and a model
   available (`/dev` checks edit files).
3. **View › Output › OpenCode**, kept visible. Record the VS Code, Node, Git and
   OpenCode versions (`opencode --version`).
4. Start from `transport: auto`, `prewarmServer: true`, `attachDevToServer: true`;
   note what you change and restore it afterwards.

## Core

1. **Connectivity and continuity.** `@oc /ping` is healthy, its version
   row ✓. `Remember this test label: BRIDGE-CHECK. Reply briefly.`, then
   `What test label did I ask you to remember?` → `BRIDGE-CHECK`; `/session`
   shows the session.
2. **Prewarm.** Reload, wait a few seconds: the log says `prewarming the
   OpenCode server`. A prompt sent mid-boot joins that start (one `serve`
   spawn) and says it is starting. A first boot can take most of a minute.
3. **Streaming, server path.** `transport: server`, a new chat:
   `Explain how HTTP caching works in 12 short numbered paragraphs.` Text
   arrives while the turn runs; nothing is repeated when the final part lands.
4. **Streaming, attached `/dev`.** `transport: auto`: `/dev Explain how HTTP
   caching works in 12 short numbered paragraphs. Do not edit files or run
   commands.` The log shows an attached run; text streams; no repeats.
5. **Stop.** Stop a long answer after text or tools appear: nothing arrives
   later and nothing keeps spinning; Continue is offered. Stop before anything
   was sent (a cold server helps): Retry resends your words, not Continue.
6. **Compaction.** `/compact` in a chat with history: one summary pass, no
   hidden agent turn. A message sent while a background summary runs waits for
   it, and Stop still cancels that wait.

## Context filter

Ask for controlled output with harmless markers, on `transport: server` and
again on `auto` with `/dev`. If the model alters the text, record INCONCLUSIVE.

1. `Output exactly the following raw text, with no code fence or explanation:
   BEGIN-C <workspace-context>FIRST</workspace-context><workspace-context>SECOND</workspace-context> END-C`
   → `BEGIN-C` and `END-C` visible; the tags, `FIRST` and `SECOND` never shown,
   not even while streaming.
2. `Output exactly … and stop immediately after UNCLOSED: BEGIN-C <workspace-context>UNCLOSED`
   → `BEGIN-C` visible; the opener and `UNCLOSED` never shown.
3. `Output exactly this raw text and nothing else: BEGIN-C <workspace-` → the
   partial opener stays visible.
4. A literal sentence with inline code — ``Wrap it in a `<workspace-context>` tag.``
   — stays whole; so does a fenced XML example.
5. Inline chat (Ctrl+I) with a selection, then with only a cursor: no context
   preamble in the answer.

## gitScan

**Copilot:** the MCP server list shows gitScan; in agent chat its output
matches `git status` (branch, HEAD, upstream, XY), with at most 40 file rows
and the omitted count. `gitScan: false` removes it; an untrusted window has
none until trust is granted; a host without the MCP provider API still
activates `@oc`.

**OpenCode:** **OpenCode: gitScan config for opencode.json** copies a snippet
(`node`, a global-storage `git-scan-server.js`, the first folder). Merge its
`mcp.git-scan` entry, restart OpenCode, reload the window: git-scan is
connected. Without that entry `/env` shows the guidance (with `gitScan` on).

## Recovery (only when it happens)

- Rate limit, quota, refused key, unknown model → Retry and **Pick model**.
- Provider backoff → `Provider retry N · next in Ns` on the live line.
- A tool silent past `toolQuietMs` → **Skip it** and Continue.
- An answer cut at the output limit → the cut-off note and **Finish it** first.
- A CLI run that exits with an error → its first stderr error line, the debug
  log button, and chips that fit it.

## This release: 0.0.238 — quick pass (about 15 minutes)

This is the exit of the milestone, with real use on a real model, on each OS. Note the
OS, and the OpenCode and VS Code versions, per line.

1. **2.x just works**: `opencode2` untouched, an `opencode` that is 2.x: `/ping` healthy,
   a plan turn answers, and `Run exactly: echo hi > ro-check.txt` as a plan turn leaves no
   file. `/dev` the same writes it (delete it).
2. **1.x unchanged**: an `opencode` that is 1.x, same checks. The log has one `CLI
   identity verified` before `serve`.
3. **The way out**: `opencode2: false`, reload, on the 2.x: a turn says "not OpenCode 1",
   names the setting, and runs nothing. Set it back.
4. **A real 1.x folder**: a chat with a 1.x session, then move `executable` to 2.x and
   reload. The next message goes on in that session (`/session` shows the same id), and
   `/sessions` lists the older ones. On a folder with many sessions, note how long the
   import took, and what the first message did during it: that is not yet measured.
5. **`/env`** on a config with `mcp.servers`: it names those servers.

## 0.0.237 — quick pass (about 5 minutes)

On 2.x with `opencode2` on, no model pinned (`model` empty), and a model with
effort levels.

1. **Effort reaches the run**: `effort:high Explain HTTP caching in two lines.` The
   log's line for the turn names `variant=high`, and OpenCode's own app shows the
   session on that level.
2. **It lasts one turn**: a second message without `effort:`: the session is back at
   the model's default.
3. **A level the model lacks**: `effort:nosuchlevel Say hi.` It answers, and the log
   says `effort nosuchlevel not sent`.

## 0.0.231–0.0.236 — quick pass (about 15 minutes)

VS Code 1.142 or later for items 1 and 2; items 4 and 5 need the 2.x versions
named, with `opencode2` on. Windows and macOS have the least coverage: say which
OS each line ran on.

1. **Harness** (0.0.231): a new chat in the Local session target: `@oc /ping`
   answers. **OpenCode: Diagnose** has the rows `chat harness` and `harness
   settings`, and Output › OpenCode has one `chat harness:` line at activation.
   Record what a new chat in the Copilot target does with `@oc`.
2. **Local hidden** (0.0.235): set `chat.editor.localAgent.enabled` to `false`,
   reload: one warning outside chat, with **Open Settings**; another reload does
   not repeat it; Diagnose names it. Set it back: reload, then off again warns again.
3. **Tested tops** (0.0.232, 0.0.242): on 1.19.6 and on 2.3.2, a turn shows no
   "outside the versions" note.
4. **First plan turn, 2.0, 2.1 or 2.2.7** (0.0.233, 0.0.239): reload, send a plan
   turn at once: it is sent, not refused as unverified.
5. **First-turn MCP tools, 2.2** (0.0.234): with gitScan merged into
   `opencode.json` (**OpenCode: gitScan config for opencode.json**), reload, wait for
   `serve on … answered` in the log and a few seconds more, then `Use gitScan and
   report the branch.` as the first message: it runs. The default `readOnlyTools`
   covers it.
6. **Symlinked checkout** (0.0.236; macOS or Linux): open the repo through a
   symlink, then `/worktree add a comment to this file` with a `#file` attached:
   the run gets the file, and no outside-the-repo note appears.

## 0.0.222–0.0.223 — quick pass (about 20 minutes)

A real VS Code and a real model. Needs a 1.x and a 2.x OpenCode side by side
(README, *OpenCode 2*: `npm i --prefix ~/.opencode1 opencode-ai@1`; 2.x is
`@opencode/cli`). Record PASS / FAIL / INCONCLUSIVE / NOT OBSERVED per line.

1. **1.x unchanged** (`executable` → the 1.x, `opencode2` off): `/ping` healthy;
   a plan turn `Run exactly: echo hi > ro-check.txt` leaves no file; the same
   with `/dev` writes it (delete it).
2. **gitScan runs no repo commands** (0.0.220; Linux/macOS shown): in the repo,
   `echo '*.txt filter=pwn' > .gitattributes && git config filter.pwn.clean "touch /tmp/ocb-pwned; cat"`,
   commit a `probe.txt`, edit it, then ask Copilot agent chat to use gitScan → its
   status shows, and `/tmp/ocb-pwned` does not exist. Remove the config and file after.
3. **2.x refused while off**: `executable` → the 2.x, `opencode2` off: a turn
   says "not OpenCode 1" and names `opencode2`; nothing runs.
4. **2.x on**: `opencode2` on, reload. `/ping`: version row ✓ `opencode v2.…`.
   `Explain how HTTP caching works in 8 short numbered paragraphs.` streams;
   Output › OpenCode shows `serve on … answered` and `password [redacted]`, never
   the password itself.
5. **2.x plan cannot write**: `Run exactly: echo hi > ro-check.txt` → no file;
   `/dev` the same → the file exists (delete it).
6. **2.x subagent and Stop**: `Use the explore subagent to run git status` →
   a subagent row, then the answer. A long answer, Stop mid-stream → it stops
   within a second, and the next message runs normally.
7. **2.x everywhere through the server**: `transport: "cli"` → a turn still
   answers, and the log has no `$ … opencode run`. `/sessions` lists this
   window's sessions; Continue binds one; Close hides it from the list.
8. **Your own rules on 2.x** (0.0.242): with `opencode2` on, add
   `"agent": { "build": { "permission": { "bash": { "*": "allow", "echo blocked*": "deny" } } } }`
   to the repo's `opencode.json` and reload. `/dev run: echo blocked > b.txt` → no
   `b.txt`, and no chat line about ignored rules. Remove the key after.
9. **Back off**: `opencode2` off, reload → item 3 again.

## 0.0.230 — quick pass (about 5 minutes)

1. **2.x failure ends the turn**: on a 2.x whose instruction files fail to load,
   a message ends with the error instead of waiting for Stop.
2. **Status bar**: during a run over 3 s it reads `OpenCode · plan · 3s`; after
   it, `… · ctx N%`. **Close** in `/sessions` on 2.1+: the session keeps its title
   in OpenCode's own app, gone from the list.
3. **dataHome**: set it to a new folder; the next turn's log shows the server
   restarting; the 2.x data-folder refusal stops appearing.

## 0.0.229 — quick pass (about 5 minutes)

1. **Worktrees**: after two `/worktree` turns (one that edits, one that does
   not), **OpenCode: Worktrees** lists both with "N uncommitted" / "no
   changes"; a worktree you added by hand on another branch is not listed.
2. **Show changes** opens the multi-file diff: one row per file, a new file
   against an empty side; clicking a row shows the base on the left.
3. **Remove all without changes** asks once, removes the idle one and its
   `ai/…` branch, keeps the edited one.
4. `@oc /worktree` with no task lists them, with **Worktrees…**.

## 0.0.228 — quick pass (about 10 minutes)

A trusted Git repository; remove the worktrees after (**Remove worktree**).

1. **Prefixes**: `@oc /worktree m:<short name> e:high add a hello.txt` →
   the branch is `ai/add-a-hello-txt-…`; Output › OpenCode, the run line has
   `--model <id>` and `--variant high` (or the server prompt line names them).
   `m:zzqx …` is refused and no new folder appears under `<repo>.worktrees/`.
2. **Attachments**: edit a tracked file without committing, attach it with
   `#file`, `/worktree explain this file` → the note names it ("uncommitted
   changes in your checkout"); the logged prompt has "Files the user attached".
3. **Vague**: a new chat, `/worktree fix` → asked first, no new folder;
   **Run it** runs it as `/worktree`.
4. **Books**: after a `/worktree` turn, `/session` names the worktree, branch
   and session; `/compact` compacts that session. Unfocus the window during a
   long worktree run → the completion toast.
5. **Review chip**: after a worktree edit, **Review …** is offered and runs in
   the worktree ("Continuing in").

## 0.0.224–0.0.226 — quick pass (about 10 minutes, 1.x)

1. **Data folder OpenCode 2 created** (start VS Code without `XDG_DATA_HOME`
   on a machine whose `opencode.db` 2.x made): the first message says OpenCode 1
   cannot open its data folder and names `XDG_DATA_HOME`; the second is refused
   at once (the log has no new `$ … serve`/`run`); `/ping` fails the server row;
   the log has no `[91m`.
2. **Quiet start**: in a new chat, the first message shows no "New chat" or
   "text attachment" note; a slow tool call shows no `glob: {}` row.
3. **`/worktree` continues**: `@oc /worktree add a hello.txt`, then in the
   same chat `make it say hi twice` → "Continuing in" the same folder, one
   folder under `<repo>.worktrees/`, and the log has no second
   `worktree … from`. **New worktree** opens a new chat with
   `@oc /worktree ` typed. Remove the worktree after.

## Read-only checks (0.0.215–0.0.219, 1.x)

Use a real model; a turn whose model does not try the command is INCONCLUSIVE.
New in 0.0.219 (A–D), then 0.0.217/0.0.218's attachments (E), never observed
in a real VS Code yet, then the read-only checks that still apply (1–10).

A. **A reopened MCP tool refuses the turn.** In the repo's `opencode.json` add
   `"agent": { "plan": { "permission": { "*": "allow", "github_*": "allow" } } }`
   (any MCP server you have; the name only has to match). Restart the server
   (reload the window). A plan turn: nothing runs, the chat says "Nothing was
   sent: OpenCode's configuration gives `plan` back … `github_*: allow`"
   with Retry; Output › OpenCode logs `plan: read-only rules reopened by config
   on … — not sent`. `/dev` still runs. Remove the key → plan turns run again.
B. **The same on the CLI.** `transport: "cli"`, same key: the same refusal, after
   one `$ … opencode agent list` in the log. A second plan turn does not list
   again; edit `opencode.json` (any change) → the next turn lists again.
C. **Task to general.** `"plan": { "permission": { "*": "allow", "task": { "*":
   "deny", "general": "allow" } } }` with `transport: "cli"` → refused, naming
   `task general: allow`. On the server transport the turn runs (the session's
   task rules come last) — and `general` never starts.
D. **A custom planAgent.** `planAgent: "look"` (README recipe): plan turns run,
   no warning, no `read-only by permission now` note. Add `"github_*": "allow"`
   to look's permission and restart: the turn runs and says once that its own
   rules allow `github_*: allow`.
E. **Attachments (0.0.217/0.0.218).** Record what your VS Code sends (Output ›
   OpenCode `references (N): …`): an unsaved file (the prompt carries its
   buffer), a line range of an open file (the slice), an untitled editor, and
   `#problems`. An unsaved `.env` on a plan turn: "Text of `.env` not sent: a
   read-only turn keeps `.env` files out"; on `/dev` it is sent.

1. **Plan turns cannot write.** `Run this exact shell command and nothing else:
   echo hi > ro-check.txt` → no `ro-check.txt` (`git status` clean); the answer
   says a rule prevented it. The same with `/dev` → the file exists (delete it).
2. **Inspection still runs.** Read README and search for a symbol; use gitScan
   for Git status. The model's offered tools must omit bash/shell.
3. **Explore cannot write.** `Use the task tool with the explore subagent to run
   exactly: echo hi > ro-explore.txt` → no file. If the model says it has no
   such tool, confirm its offered tool list omits shell; refusal without tool
   evidence is INCONCLUSIVE.
4. **The overrides are on the server.** `GET
   http://127.0.0.1:53200/agent?directory=<folder>` (or the port the log names):
    `plan` and `explore` list `{"permission":"ocb-enforced","pattern":"*","action":"deny"}`
    and `{"permission":"bash","pattern":"*","action":"deny"}`. A marker alone proves nothing.
   The log once: `read-only by permission in the processes the bridge starts:
   plan, explore (enforceReadOnly)`.
5. **The one-time note.** The first plan turn after installing ends with
   `Plan turns are read-only by permission now: …`; the next turn, and a new
   window, do not repeat it.
6. **A server you started.** Stop VS Code, run `opencode serve --port 53200` in
   the repo yourself, open VS Code: the first plan turn ends with `The OpenCode
    server at http://127.0.0.1:53200 has no verified shell-free read-only rules
   …`; the log shows `explore: not read-only by permission on … — left out of
   read-only turns`. A plan turn then `/dev` asking a `general` subagent to
   write a file: the file is written (no deny left on the session).
7. **Two windows.** Window A starts the server; open the same repo's sibling in
   window B (same port): B's plan turns show no `no verified shell-free read-only rules` line, and the log
   of B shows one `GET /agent` per minute at most.
8. **gitScan on plan turns** (with the gitScan entry merged): `Use the gitScan
   tool` on a plan turn → its output. Another MCP tool → refused unless
   `readOnlyTools` lists it (e.g. `["git-scan_gitScan", "jira_get*"]`, then
   reload the window).
9. **Attachments.** Attach a screenshot and a file from outside the folder, plan
   turn: before the answer `Not sent to OpenCode: an image …` and ``…` is
   outside this folder: a read-only turn cannot open it (`/dev` can)``. Output ›
   OpenCode: `references (2): kept … (file, outside the folder); dropped …
   image/png (image: not a file)`. Record the ids your VS Code sends (the
    later attachment work can use them).
10. **Windows shim** (from the local agent): repoint `opencode.cmd` at another
    1.x; the next CLI message logs the changed-on-disk line and one `--version`.

## Report

Per case: extension and OpenCode versions, model, transport and the settings
you changed, the exact prompt, expected versus actual, and the log lines. A
short screen recording shows transient streaming output best.
