# 0.0.253 to 0.0.255: plan

Dated 2026-12-16. Base: 0.0.252, the tar as delivered, landed on `main` by the PR that adds this
file. This plan replaces the harness track and everything after it in the v251 plan. The tracks
before that are done: 0.0.251 shipped the fixes from the log, `/btw` and `/undo`.

Inputs:
- the 0.0.252 tar;
- `main` at `1b106b4`;
- npm, read 2026-12-16;
- the opencode.ai changelog for 2.4.4 to 2.5.1;
- the VS Code 1.146 notes and GitHub's Local harness notice;
- GitHub's Copilot CLI command and programmatic references.

Each claim was rechecked against the code or a real run before it went in (§ Rechecked).

## Where things stand

- **VS Code removes the Local harness in February 2027**, and no day is named. `@oc` answers only in
  a Local session.
- **Task 2A has no result.** That is route T: OpenCode as MCP tools, in a real Copilot-harness
  chat. REFS has no Task 2 entry. The last owner-machine entry (2026-12-07) is Task 1, which
  stopped at a dirty `out/`.
- **OpenCode.** npm `latest` is 2.5.1 (2026-12-09), and every probe passes on it (REFS, 2.5.1).
  This PR makes it a pinned nightly cell. The tripwire "npm `latest` passes 2.4.x" has fired and
  is answered.
- **OpenCode 1 removal.** Measured on 2026-12-16 (REFS, OpenCode 1 removal): 78 of 190 suite
  groups still drive a 1.x fake. About 20 of them go with the CLI, and the rest are to port. A,
  D and E were ported in 0.0.254's PR.
- **The delivery ledger.** `docs/released.txt` ends at 0.0.238, and `scripts/update.js` installs
  only a VSIX that the ledger records. So 0.0.239 to 0.0.252 cannot be installed that way.
- **Suite on 0.0.252 in this workspace: 1451 of 1454.** The three red checks are `GS` controls
  that this workspace's `git` wrapper blocks (REFS). CI on this PR is the record.

## Rechecked

| Item | Proposed | Checked | Now |
| --- | --- | --- | --- |
| H1 | Copilot CLI in headless mode answers most of 2A | GitHub's CLI reference: `-p`, `--additional-mcp-config @file` (adds to `~/.copilot/mcp-config.json` for one session), `--allow-tool='<server>(<tool>)'`, `-s`, `--share`, `COPILOT_HOME`. Headless mode needs the tools allowed up front. Not run: installing the CLI was refused in this workspace. | H1 answers whether the tools are offered and called, with which arguments, and whether a job comes back. Whether the harness asks before `opencode_dev` is a UI question and stays in the manual 2A. |
| R1 | 2.5.1's quota errors get past `RL` | `providerRetryOf` → `RATE_LIMITED` counts retry events only. A `session.error` ends the attempt, `runAttempts` hands off only on `timedOut`, and the Continue on chip needs a counted rate limit. | Holds, and narrower: it covers errors that arrive with no retries, such as 2.5.1's Claude Agent plan limits. |
| UR | 2.5.0's revert boundary could break `/undo` | `probe-revert-btw.js` on 2.5.1: 25/25 | Nothing to change. The nightly keeps the rows. |
| Route H | 2.5.0's `plugin.use` breaks `opencode-ahp` | 2.5.0 gates Git and URL sources. `probe-ahp.js` passes a package folder. | At risk only under a user's `plugin.use` deny rule. One probe row in M6. |
| D1 | A Copy MCP Config button on Diagnose's row | Diagnose opens an untitled markdown editor (`openTextDocument`), which has no buttons | Dropped. The button goes on `@oc`'s notice (`LU`) as a chat `response.button`. |
| C2 | Open | The refusal is in `server-session.ts` ("no verified read-only rules … not sent"). 0.0.252 does not touch it. | Holds. |
| T1 | The MCP tools lack `/btw` and `/undo` | `oc-mcp-server.ts` offers ask, dev, wait and cancel | Holds. `/undo` changes files, so `opencode_undo` and `opencode_redo` come only with `--dev`. |
| P1 | Probe 2.4.4 to 2.5.1 | All five probes on 2.5.1 (REFS) | Done in this PR. |

## 0.0.253: take the risk out of the harness

- **H1. `scripts/probe-copilot-cli.js`.** It runs on the owner's machine and needs a Copilot
  sign-in. It works in a temp `COPILOT_HOME`, passes the bridge's entry with
  `--additional-mcp-config @<tmp>/mcp.json`, and keeps the transcript with
  `--share <tmp>/transcript.md`. Each row is one `-p` prompt:
  - With `--allow-tool='opencode(opencode_ask)'` only: the tools are listed, and
    `opencode_ask` is called with `folder`.
  - A long ask: a `jobId` comes back, and the model calls `opencode_wait`.
  - A write asked through `opencode_ask`: absent.
  - Without `--dev`: `opencode_dev` is not offered.
  - With `--dev` and its allow rule: `CREATED`.

  The output goes in REFS and settles 0.0.254's branch. `docs/local-agent.md` Part A keeps only
  the UI questions.
- **R1. A quota error hands off at once.** With a model left, a quota or rate-limit
  `session.error` hands off like the second retry does. With none left, the live line and a chip
  after the turn name `modelAfterRateLimit` and the reset time when the error gives one.
  - Check `RL`.
  - Mutants: no handoff on a quota error; a quota error waits for two retries; reset time dropped.
- **C2. Diagnose the plan turn refused on a resumed session.** The session was
  `ses_ded44e274ffe…` in the 2026-11-30 log. Use `/ocb-diagnose` and write a red check first.
  - Check `RS`.
- **T1. MCP tools that match chat.**
  - `opencode_btw`: read-only, `sessionGenerate`, nothing added to the session.
  - `opencode_undo` and `opencode_redo`: only with `--dev`; refused while the session runs.
  - Each result's `_meta` carries the footer's figures.
  - Check `MX`. Mutants: undo offered without `--dev`; btw adds a message; no `_meta` figures.

## 0.0.254: the Copilot-harness front end (H1 decides)

**Route T works:**
- **`@oc` is frozen (the 2026-11-20 decision).** In a non-Local session it answers with one line
  and two buttons: Copy MCP Config for Copilot, and a new Copilot chat. It sends nothing to
  OpenCode. Check `LU`.
- **Task 3, the agent plugin, lands in the repo:**
  - `plugin.json`;
  - skills `oc-ask`, `oc-dev`, `oc-btw` and `oc-undo`;
  - agents `opencode-plan` and `opencode-build`, which call the route T tools;
  - a command, **OpenCode: Install Copilot Plugin**, that installs it through
    `vscode://chat-plugin/install`.
- **Measure skills served by the MCP server.** VS Code 1.146 has skills over MCP in preview, which
  would need no plugin install. Ship whichever of P2 and P3 works.
- Route T drops its "alpha" label in the README.

**Route T fails:** route H moves up. Re-probe `opencode-ahp` 1.0.5 on AHP 1.1.x, with a
`plugin.use` deny row. The bridge installs the plugin through `OPENCODE_CONFIG_CONTENT`.

## 0.0.255: the move to the harness, and the OpenCode 1 tail

- **M1. A one-time notice on the first non-Local chat.** It offers to copy the MCP config and
  install the plugin, and says which settings the tools read from `engine-settings.json`. The
  bridge still never writes `~/.copilot/*`.
- **M2. Port faster.** Replaced by measurement (`OCB_TRIAGE_LOG`, `scripts/triage-ports.js`):
  REFS lists the 78 groups that still drive a 1.x fake, each with a proposed class (to port,
  or goes with the CLI).
  - Port about 15 groups per release, in the table's order.
  - The groups that go with the CLI are deleted with it.
  - Target: remove OpenCode 1 in 0.0.257–258, before Local goes.
- **M3. A Diagnose row on network access.** It warns when the OpenCode server answers off
  loopback, or when pairing is on (2.4.6 policy `experimental.server.pair`).

## Debug

Output → **OpenCode: Show Log**:

| Item | Line to look for |
| --- | --- |
| H1 | `probe-copilot-cli: tools [opencode_ask, …] · ask called with folder · jobId → wait: ok · dev without --dev: not offered` |
| R1 | `handoff → <model> (quota)` with no `provider retry` line before it; with no model left, `quota on <model>, resets <time>: offering <model>` |
| C2 | No `… no verified read-only rules … not sent` on a resumed session's first plan turn |
| T1 | In the MCP server log, `btw: <session> answered …` and `undo: … files: …`; the result's `_meta` matches the `metrics …` line |
| LU | A non-Local chat: `@oc` shows the notice and its buttons, and the 2.x request record has no prompt |
| All | `npm run ship` green, and every new check red first under its mutants |

## Decisions (Jan)

1. Can the local agent run H1, and what is left of 2A, this week? 0.0.254's branch depends on it.
2. Upgrade the owner's machine to OpenCode 2.5.1, now that every probe is green on it?
3. For the OpenCode 1 tail: port all of it, or port the transport-neutral groups and delete the 1.x-only ones?
4. The ledger: record the deliveries since 0.0.238 (`npm run ship -- --record` on the owner's machine), or retire `update.js`?
