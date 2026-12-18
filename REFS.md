# References and closed investigations

Findings that cost real time to establish. Each is dated and names what was
actually measured, so nobody re-derives it.

---

## Batch 6 on the 2.x fake, and the 1.x servers the triage missed (2026-12-18)

**Dated 2026-12-18.** The triage counted `writeFake` runs only. The suite also runs 15 servers of
its own in-process (`http.createServer`) that answer OpenCode 1's routes, and none passes through
`writeFake`. With `OCB_TRIAGE_LOG` set, the suite now wraps `createServer` and logs each request
on a 1.x path, named by the line that made the server. At `d33497d` (batch 5 merged) that run
printed **86 groups, not 68**: 710 requests, and about 20 groups the old table never listed
(`PS`, `RO`, `PM`, `SC`, `AT`, `SU`, `SR`, `VN`, `LT6`, `LT7`, `CQ`, `JB`, `JD`, `JG`, `SL`, `DS`,
and the 1.x halves of `CX` and `TW`).

Where the 1.x requests go after this batch (line numbers at this commit):

| Server (line made) | Requests | Groups its requests land on |
| --- | --- | --- |
| `v5` (6095) | 511 | `PA` `PS` `HQ` `DM` `RO` `PM` `FC` `RE` `RX` `SC` `AT` `LA` `RT` `ST` `CP` `SU` `SR` `VN` `LT7` `CQ` `EF` `CX` |
| 8605 | 59 | `SL` `RV` |
| 4423 | 39 | `LT1`–`LT6` |
| 5766 | 30 | `TK` `SP` |
| 3073 | 25 | `RE` `FC` (the `FA`–`FC` server) |
| 3681, 3771, 3965, 4044 | 5, 7, 9, 5 | `JB`, `JD`, `JF`, `JG` |
| 8161, 8866, 8899 | 1, 1, 5 | `MC`, `SV`, `ID` |
| 9623, 9806, 9912 | 4, 5, 4 | `TW`, `DS`, `DT` |

A request counts for the check added after it, so neighbouring groups trade one between runs
(`FB` showed one in a run and none in the next). The rest of the port goes by server block, not
by group code; `v5` is 511 of the 710.

Not OpenCode: `UP` runs a fake VS Code CLI (`fake-code.js`, which the triage now leaves out), and
`EX` runs nothing. The old table credited each of them with `RX`'s slow `agent list` child: it
logs its start after Stop, and after `EX`'s instant checks.

`RX`'s cold half is 1.x's `opencode agent list` on the CLI transport, so it goes with OpenCode 1.
Its server half runs on `v5` and is still to port. On 2.x the injected rules come after the config
files' rules (2.0.29 and 2.0.32 measured; AGENTS §7), so the 1.x key-merge leak has no 2.x form.
`readOnlyLeaks` still judges what `GET /api/agent` lists.

Batch 6 moved 12 groups to the 2.x fake:
- `Z`: its tier 1 now reads `GET /api/model`.
- `AA`, `CD`, `CE`, `CF`, `OT`, `EA`, `GD`, `FU3`, `FV` and `VG`.
- `ST`: its wall-clock turn, with `CJ`. Its other check lives in `v5`.

**75 groups are left: 52 to port (a few in part), 23 go with OpenCode 1.** "Goes with OpenCode 1"
replaces "goes with the CLI": it covers the CLI and 1.x's own server shapes. The class is a
proposal, to confirm when the group is taken up.

Each group has a mutant that turned it red, and no other group. They were read from a scratch copy
of the suite that stops after `VG`; that copy was not committed.

| Mutant | Red |
| --- | --- |
| the 2.x session is made in another folder | `AA` 1 |
| the no-output line reworded | `CD` 1 |
| `/ping`'s server health throws | `CE` 1 |
| a clarified prompt is not remembered | `CF` 1 |
| the catalog never asks a server | `Z` 3 |
| a timeout sends no interrupt | `ST` 1 |
| `otlpEndpoint` not put on the spawn | `OT` 1 |
| a timeout never hands off | `EA` 1 |
| the footer printed twice | `GD` 1 |
| a timeout gets no Retry chip | `FU3` 1 |
| attachments no longer pass the vague gate | `FV` 1 |
| every message is a first message | `VG` 3 |

Found on the way:
- **`GD`'s two checks were vacuous.** They looked for `**Working**` and `> 🤓 `, which nothing in
  `src/` has printed since the density modes went. One check now asserts what the default reply
  is: the answer, any `>` notice, one `turnFooter` line, and nothing else.
- **`/ping` starts no server.** It reports this window's. With none running on 2.x, its catalog
  row falls back to the CLI. A real 2.5.1 rejects `opencode models --verbose` (exit 1,
  "Unrecognized flag") and lists ids for plain `opencode models` (exit 0), measured 2026-12-18. So
  the bridge's fallback works. The 2.x fake answered `models` with exit 2; it now answers as 2.5.1
  does, and `OT`'s Diagnose checks run on it.
- **A cold run does not wait for a just-stopped server.** The probes dispatched on `d33497d`
  had one red row: `probe-data-folder.js`, 1.19.5 then 2.3.2, "1.x again · still opens the folder".
  The run's log shows the order. At 14:53:23 the probe stops the 2.x server and starts a cold
  1.x `opencode run` at once. That run fails at 14:53:24 with "database is locked", and only after
  it the log reads `serve exited (143)`. A server start awaits the stopped server's exit
  (`serveGone`, at most `STOP_WAIT_MS`); a cold run does not. The same row failed the same way on
  2026-12-06 (2.0.29): 2 of 79 data-folder cells in the last 15 probe runs. Cold runs are
  1.x-only, and a person takes longer to switch executables than the probe does. Not fixed here.

| Group | Checks | 1.x runs | 1.x server requests | 2.x runs | 1.x fakes | Proposed |
| --- | --- | --- | --- | --- | --- | --- |
| `RE` | 34 | 3 | 87 | 0 | server@3073, server@6095, fake-ok.js | to port |
| `B` | 1 | 2 | 0 | 0 | fake-partial.js | goes with OpenCode 1 |
| `C` | 5 | 5 | 0 | 0 | fake-ok.js, ocb-fake | goes with OpenCode 1 |
| `H` | 2 | 3 | 0 | 0 | fake-ok.js | goes with OpenCode 1 |
| `RX` | 19 | 10 | 17 | 0 | fake-rx-mcp.js, fake-rx-task.js, fake-rx-sub.js, fake-rx-par.js, … | cold half goes with OpenCode 1; server half to port |
| `EX` | 4 | 1 | 0 | 0 | fake-rx-slow.js | to port |
| `SE` | 13 | 13 | 0 | 0 | fake-stderr.js, fake-silent.js, fake-stderr-ansi.js, fake-stderr-db.js, … | goes with OpenCode 1 |
| `PS` | 8 | 0 | 13 | 1 | server@6095 | to port (its 2.x half runs) |
| `ST` | 4 | 0 | 4 | 1 | server@6095 | to port (one check left, in `v5`) |
| `CK` | 3 | 3 | 0 | 0 | fake-goes-silent.js | goes with OpenCode 1 |
| `DB` | 4 | 4 | 0 | 0 | fake-drift.js, fake-drift-err.js | to port |
| `FC` | 23 | 9 | 31 | 0 | server@3073, fake-ok.js, fake-attach-flaky.js, fake-lane-att.js, … | goes with OpenCode 1 |
| `OD` | 2 | 3 | 0 | 0 | fake-ok.js | goes with OpenCode 1 |
| `JB` | 2 | 0 | 5 | 0 | server@3681 | to port |
| `JD` | 3 | 0 | 7 | 0 | server@3771 | to port |
| `JC` | 6 | 7 | 0 | 0 | fake-talk-stall.js, fake-silent-stall.js, fake-ok.js | goes with OpenCode 1 |
| `JE` | 1 | 2 | 0 | 0 | fake-je.js | goes with OpenCode 1 |
| `JF` | 5 | 4 | 9 | 0 | fake-dup.js, fake-bare-steps.js, server@3965 | goes with OpenCode 1 |
| `JG` | 2 | 0 | 5 | 0 | server@4044 | to port |
| `JH` | 5 | 2 | 0 | 0 | fake-ok.js | goes with OpenCode 1 |
| `KA` | 7 | 8 | 0 | 0 | fake-ka-long.js, fake-ka-hang.js, fake-ka-stderr.js, fake-ka-err.js | goes with OpenCode 1 |
| `LT1` | 3 | 1 | 4 | 0 | server@4423, fake-lt-worker.js | goes with OpenCode 1 |
| `LT2` | 3 | 1 | 8 | 0 | server@4423, fake-lt-stuck.js | goes with OpenCode 1 |
| `LT3` | 1 | 2 | 10 | 0 | server@4423, fake-lt-stall.js | goes with OpenCode 1 |
| `LT4` | 3 | 1 | 9 | 0 | server@4423, fake-lt-quick.js | goes with OpenCode 1 |
| `LT5` | 1 | 1 | 1 | 0 | server@4423, fake-lt-quick.js | goes with OpenCode 1 |
| `LT6` | 2 | 0 | 7 | 0 | server@4423 | to port |
| `WT1` | 10 | 1 | 0 | 0 | fake-wt.js | to port |
| `WT5` | 4 | 1 | 0 | 0 | fake-wt.js | to port |
| `WT6` | 1 | 1 | 0 | 0 | fake-wt.js | to port |
| `WT7` | 1 | 1 | 0 | 0 | fake-wt.js | to port |
| `WT8` | 3 | 2 | 0 | 0 | fake-wt.js | to port |
| `WT9` | 4 | 2 | 0 | 0 | fake-wt9.js | to port |
| `WT10` | 4 | 3 | 0 | 0 | fake-wt10.js | to port |
| `WT11` | 4 | 1 | 0 | 0 | fake-wt10.js | to port |
| `WT18` | 2 | 1 | 0 | 0 | fake-wt10.js | to port |
| `WT12` | 4 | 2 | 0 | 0 | fake-wt10.js | to port |
| `WT13` | 5 | 2 | 0 | 0 | fake-wt13.js, fake-wt13b.js | to port |
| `NF` | 82 | 2 | 0 | 0 | fake-plan.js | to port |
| `PW` | 16 | 1 | 0 | 0 | fake-ok.js | to port |
| `GP` | 24 | 2 | 0 | 0 | fake-ok.js | to port |
| `TK` | 5 | 1 | 4 | 0 | server@5766, fake-sp-hang.js | to port |
| `SP` | 13 | 3 | 26 | 0 | server@5766, fake-sp-hang.js | to port |
| `RM` | 20 | 5 | 0 | 0 | fake-ok.js | to port |
| `PA` | 27 | 15 | 50 | 0 | server@6095, fake-ok.js, fake-agents.js, fake-agents-slow.js, … | to port |
| `HQ` | 15 | 1 | 40 | 0 | server@6095, fake-hq-attached.js | to port |
| `DM` | 35 | 1 | 76 | 0 | server@6095, fake-hq-attached2.js | to port |
| `RO` | 5 | 0 | 21 | 0 | server@6095 | to port |
| `PM` | 21 | 0 | 68 | 0 | server@6095 | to port |
| `SC` | 1 | 0 | 4 | 0 | server@6095 | to port |
| `AT` | 1 | 0 | 9 | 0 | server@6095 | to port |
| `LA` | 7 | 1 | 3 | 0 | server@6095, fake-ok.js | to port |
| `RT` | 10 | 4 | 16 | 0 | server@6095, fake-rtc1.js, fake-rtc2.js | to port |
| `CP` | 8 | 1 | 15 | 0 | server@6095, fake-cb-die.js | to port |
| `SU` | 4 | 0 | 9 | 0 | server@6095 | to port |
| `SR` | 3 | 0 | 4 | 0 | server@6095 | to port |
| `VN` | 6 | 0 | 29 | 0 | server@6095 | to port |
| `LT7` | 3 | 0 | 11 | 0 | server@6095 | goes with OpenCode 1 |
| `CQ` | 4 | 0 | 11 | 0 | server@6095 | to port |
| `EF` | 22 | 9 | 8 | 0 | server@6095, fake-ef.js | to port |
| `CX` | 8 | 0 | 10 | 1 | server@6095 | to port (its 2.x half runs) |
| `MC` | 13 | 4 | 1 | 0 | fake-models-v.js, fake-models-old.js, server@8161 | goes with OpenCode 1 |
| `SL` | 16 | 0 | 34 | 0 | server@8605 | to port |
| `RV` | 14 | 2 | 25 | 0 | server@8605, fake-slow-models.js, fake-slow-serve.js | to port |
| `SV` | 5 | 9 | 1 | 0 | server@8866, fake-sv-serve.js, fake-sv-die.js, fake-sv-slow-exit.js | to port |
| `ID` | 3 | 5 | 5 | 0 | server@8899, fake-sv-serve.js | to port |
| `SB` | 8 | 5 | 0 | 0 | fake-sb-slow.js, fake-sb-hung.js, fake-sb-lanes.js | to port |
| `OC` | 23 | 13 | 0 | 0 | fake-oc2.js, fake-redaction-lines.js, fake-oc2-cli.js, fake-delayed-identity.js | goes with OpenCode 1 |
| `TW` | 46 | 0 | 4 | 21 | server@9623 | goes with OpenCode 1 (its 1.x half) |
| `DS` | 11 | 0 | 5 | 0 | server@9806 | goes with OpenCode 1 |
| `DT` | 3 | 1 | 4 | 0 | server@9912, fake-dt-attach.js | goes with OpenCode 1 |
| `PV` | 6 | 1 | 0 | 0 | fake-pv-serve.js | to port |
| `SA` | 2 | 3 | 0 | 0 | fake-own-serve.js | to port |
| `MP` | 32 | 1 | 0 | 4 | fake-ok.js | to port |
| `HR` | 9 | 3 | 0 | 0 | fake-ok.js | to port |

---

## Batch 5 on the 2.x fake, and the fake's children list (2026-12-18)

**Dated 2026-12-18.** `I` (its `/dev` turn), `JN`, `JX`, `L` (with `M`), `O` and `Q` now run on the 2.x fake. A triage run afterwards: 68 groups drive a 1.x fake (78 before), and none of the ported groups appears.

Each group has a mutant that turned it red:

| Mutant | Red |
| --- | --- |
| `/dev` runs as plan | `I` 2 |
| the context block left out of the prompt | `JN` 1, `JX` 1 |
| every 2.x run opens a new session | `L` 1 |
| Stop sends no interrupt | `O` 1 |
| a timeout gets no debug-log button | `Q` 1 |

The `O` mutant first stayed green. The fake's `GET /api/session` ignored `parentID`, so Stop's
child abort (`abortChildren`, which lists children by `parentID`) interrupted the parent, and
every other session in the record, by itself. **A real 2.5.1 filters.** With sessions a, b, and
a child of a, `parentID=a` lists the child only and `parentID=b` lists none (raw HTTP,
2026-12-18). So the extension never interrupts another chat's run on Stop. The fake now filters
the same way, `O` asserts the interrupt for the session its prompt ran in, and the mutant turns
it red.

The `I`, `L` and `O` mutants made the suite abort at `UR` before it printed anything. Their
rows were read from a scratch copy of the suite that stops after `Q`; that copy was not
committed.

---

## OpenCode 1 removal: which groups still drive a 1.x fake (2026-12-16)

**Dated 2026-12-16.** The suite at 0.0.253 (plus this PR's A, D and E), run with
`OCB_TRIAGE_LOG` and summed by `scripts/triage-ports.js`. Every `writeFake` run is counted
for the first check added after it, and `--version` runs are left out. **78 of 190 groups
drive a 1.x fake**, not the ~108 the plan estimated from 22 ported of ~130. The rest either
run on the 2.x fake or run no OpenCode at all (unit checks).

Limits: a run is counted for the check after it, so a group that only sets up a fake for the
next one can be named instead of it. `MP`'s single 1.x run is one such case. A fake written
other than by `writeFake` is not counted. 15 in-process 1.x servers were such fakes (2026-12-18).

The class is a proposal from each group's fakes and names, to confirm when the group is
taken up. **Goes with the CLI** means it tests what only the CLI transport or OpenCode 1 does:
- argv quoting;
- the prompt echo;
- `run --attach` liveness;
- the CLI fallback;
- the 1.x identity and deprecation;
- `opencode models --verbose`.

Superseded: the table in "Batch 6 on the 2.x fake, and the 1.x servers the triage missed"
(2026-12-18) also counts the suite's own 1.x servers, and replaces this one.

---

## 0.0.253: a spent quota is not retried; an agent list for a folder that is gone (2026-12-16)

**Dated 2026-12-16.** Linux, Node 22.23.5, the scripted model's new `quota` action (429,
`insufficient_quota`, `Retry-After: 3600`). `scripts/probe-provider-errors.js`, raw HTTP:

| Row | 2.4.3 | 2.5.1 |
| --- | --- | --- |
| quota: the run ends | `session.execution.failed` after 301 ms | after 403 ms |
| quota: the agent's model calls (1 = not retried) | 1 | 1 |
| quota: retry frames | 0 | 0 |
| control: a rate limit once: a retry frame, then success | 1, succeeded | 1, succeeded |

The failure frame on both: `{"error":{"type":"provider.quota","message":"You exceeded your
current quota (probe)","status":429,"response":{…},"retryAfterMs":3600000}}`, after a
`session.step.failed`. The rate limit's retry frame names `provider.rate-limit`. The 2.5.1
bundle has an `AI.Error.QuotaExceeded` class, which its retry rule lists as not retryable.
It maps `insufficient_quota`, `usage_not_included`, `billing_error`, `GoUsageLimitError`,
`BudgetLimitError`, `FreeUsageLimitError` and `CreditLimitExceeded` to it (read from the
binary). Every quota error is unretried, then, not only 2.5.1's Claude Agent plan limits (the
changelog), and 2.4.3 already did the same. 0.0.251's handoff counted retries, so it never saw
one.

**C2, the plan turn refused on a resumed session (Jan's 2026-11-30 log): not reproduced.**
One hypothesis was measured on 2.5.1: a session in a folder that no longer exists.
`GET /api/agent` with `location[directory]` set to a folder that does not exist answers 404
every time (4 reads, 600 ms apart). That leaves the bridge with no agent list, and its plan
turn gets the same refusal ("does not list the bridge's read-only rules"). A folder that
exists but is not a repository answers `[]` first, then the full list with the injected rule.
But a chat's turns bind only a session whose `cwd` is the chat's own folder (`threadSession`),
so a chat cannot reach a missing folder this way, and this is not shown to be L5. The next step
needs the log lines before 15:53:01: the `/api/agent` reads and the session's folder.

---

## OpenCode 2.5.1: every probe passes; this workspace's git skips repository hooks (2026-12-16)

**Dated 2026-12-16.** Linux, Node 22.23.5, the scripted model, `out/` at 0.0.252. `@opencode/cli`
2.5.1 (npm `latest`, published 2026-12-09; 2.4.4–2.4.6 and 2.5.0 came between it and 2.4.3) and
`opencode-ai` 1.19.5 for the data-folder probe.

| Probe | 2.5.1 |
| --- | --- |
| `probe-opencode2.js` | `ALL 30 ROWS AS EXPECTED` |
| `probe-revert-btw.js` | `ALL 25 ROWS AS EXPECTED` |
| `probe-readonly.js` | `ALL 9 ROWS AS EXPECTED` |
| `probe-mcp.js` | `ALL 19 ROWS AS EXPECTED` (`server=opencode-bridge 0.0.252`) |
| `probe-data-folder.js` (1.19.5 then 2.5.1) | `ALL 11 ROWS AS EXPECTED` |

2.5.1 is a pinned nightly cell for each of them, as 2.4.3 is.

- **2.5.0 says forks and reverts now start from the instruction state at their boundary.** The
  staged-revert rows read as on 2.4.3: a stage lists the turn's file and takes it out, a second
  stage moves the boundary back, `DELETE` puts it all back, a prompt commits the stage first, and
  a running session answers 409 `SessionBusyError`. `always` is still saved project-wide, and a
  session `PATCH` still replaces the rules.
- **2.5.1 reports Claude Agent plan limits as a quota error with its reset time and does not
  retry it** (changelog). Read from the code, not run against that provider: the bridge counts a
  rate limit only on retry events (`providerRetryOf`, then `RATE_LIMITED`), so such an error ends
  the attempt with `metrics.error`, `rateLimits` stays 0, `runAttempts` hands off only when
  `timedOut`, and the Continue on chip needs a counted rate limit. So it gets no handoff and no chip.
- **2.5.0 tightens `plugin.use`**: a Git or URL plugin source needs an allow rule for that exact
  source, and wildcards no longer match one. `probe-ahp.js` passes `opencode-ahp` as a package
  folder, not a Git or URL source. Not run on 2.5.1.

**The suite in this workspace: 1451 of 1454.** The three red checks are the `GS` controls
"… fixture executes when the protection is removed". This workspace's `git` on `PATH` is a
wrapper script ahead of `/usr/bin/git`. Under it a repository's `core.fsmonitor` hook did not
run (`GIT_TRACE`: the wrapper reads the repository's config, then `git status`), with or without
the global config. The same hook script ran when called directly. The three "never executed"
checks beside them are green. This is not a code finding, and CI on three systems is the record
for these checks.

---

## out/ on Windows: every build read as 46 modified files (2026-12-07)

**Dated 2026-12-07.** From the owner's Windows machine (git 2.37.2.windows.2, `core.autocrlf`
true): after a build, `git status` listed every `out/*.js` as modified, `git diff --stat` listed
none, and git warned "LF will be replaced by CRLF". `* text=auto` checks `out/` out as CRLF;
`tsc` writes LF. `docs/local-agent.md` requires a clean tree, so task 1 stopped at step 1.

Simulated on Linux (a clone with `core.autocrlf=true`; the build modelled as each `out/` file
rewritten from its LF blob): no pin, after a build: 46 modified. `out/** text eol=lf` pulled into
that checkout: still 46 (attributes do not rewrite a working tree); `git checkout -- out`: 0, the
files LF; rebuilt: 0. A fresh clone with the pin: `out/` LF, `src/` still CRLF, built: 0.
`git add --renormalize .` staged nothing (the blobs were LF already). `BG .gitattributes pins
out/ to LF` reads the pin; the one-time `git checkout -- out` is in `docs/local-agent.md`.

---

## 0.0.251: OpenCode 2.4.3; the routes behind /btw, /undo and /redo; `always` is project-wide (2026-12-01)

**Dated 2026-12-01.** Linux, Node 22.23.5, the scripted model, isolated HOME and XDG folders.
`@opencode/cli` 2.4.3 (npm `latest`, published 2026-11-29) and 2.3.0 (Jan's version, from his
Diagnose report of 2026-12-01); `opencode-ai` 1.19.5 for the data-folder probe.

**2.4.3 through every probe, the bridge's `out/` at 0.0.250:** `probe-opencode2.js` `ALL 30 ROWS
AS EXPECTED`; `probe-readonly.js` `ALL 9 ROWS AS EXPECTED` (ACP); `probe-mcp.js` `ALL 19 ROWS AS
EXPECTED`; `probe-data-folder.js` (2.4.3, then 1.19.5) `ALL 11 ROWS AS EXPECTED`. No change
needed: 2.4.3 is a pinned nightly cell from this release.

**The routes, read from the 2.4.3 binary** (its route table: identifier, summary, description)
and then measured with `scripts/probe-revert-btw.js` (raw HTTP, Basic auth, `/api/event`):
`ALL 25 ROWS AS EXPECTED` on 2.4.3 and on 2.3.0.

| Route | Measured |
| --- | --- |
| `POST /api/session/:id/generate {prompt}` ("Generate transient text from the current session context without mutating session history. Its tokens and cost count toward the session's totals.") | `{data: {text, tokens, cost}}`; messages 8 before, 8 after; a prompt asking for a write: text `""`, the file absent (no tools); answers while the session runs (200) |
| `POST …/revert/stage {messageID, files: true}` ("Stage or move a reversible session boundary and optionally apply its file changes.") | 200, `{data: {messageID, snapshot, files: [{file, patch, additions, deletions, status}]}}`; the turn's file gone; messages still listed (8 → 8); `GET …/:id` carries `revert`; a stage at the older of two turns takes both files, then at the newer one puts the older file back |
| `DELETE …/revert` | 204; the file back; `revert` null |
| `POST …/revert/commit` | 204; the file stays gone; a clear after it changes nothing |
| a prompt after a stage | `session.revert.staged`, `session.revert.committed`, then `session.inbox.enqueued`: committed before the run; the reverted message gone from the list |
| any of these while the session runs | 409 `{"_tag":"SessionBusyError"}`; also once 0–1 polls of 100 ms after the run's last event (`session.execution.succeeded`) |

**The raw 2.x stream has no `session.idle`**: a run ends with `session.execution.succeeded`
(`failed`, `interrupted`), which `v2Translator` turns into `session.idle`. The probe's first
draft waited for `session.idle` and timed out on every turn.

**Permissions.** With `permission: {external_directory: "ask"}` in the project (stock 2.4.3 asked
nothing for a write outside the folder):
- a reply `{decision: "always"}` (the decision schema is `once | always | reject`) saved
  `{action: "external_directory", resource: "<dir>/*"}` in `GET /api/permission/saved` for the
  project (0 → 1), and a NEW session's write there asked nothing. Project-wide, persistent.
- `PATCH /api/session/:id {permissions: [allow rule]}`: that session's write asked nothing; a
  new session asked; nothing saved (still 1). **A second PATCH replaced the first** (1 rule →
  1 rule): 2.x replaces a session's rules where 1.19.0 appended (AGENTS §7).
- `GET /api/info` names `paths.tmp`: `/tmp/opencode` on Linux. Jan's 2.3.0 log (Windows)
  asked `external_directory (C:/Users/…/AppData/Local/Temp/opencode/*)` about 20 times in one
  `/dev` turn, each answered "once" by the bridge. Not measured: the Windows value of
  `paths.tmp` and which slash form the rule must use; `scratchRules` sends both.

**`/btw` in the TUI is not a server route of its own.** The binary's `askSideQuestion` /
`side_question` belong to its embedded Claude SDK client, not the TUI; `…/generate` is the
documented way to ask from a session's context.

**The suite (1453 checks).** New groups `TF`, `BW`, `UR`, `RL`, `PE`, and `LD` changed (the
Review chip after `/dev` runs in `/dev`). The 2.x fake learnt `/generate`, the staged revert
(409 while a turn plays; a prompt commits), user messages newest first, `paths.tmp` from
`FAKE_OC2_TMP`, a scripted `{retry}` event and `onlyModel`, and now replaces on PATCH.
Mutants, each red: tok/s over total time (`TF` 2) · `/btw` sending its own `/btw` (`BW` 1) · no
session guard (`BW` 2) · undo always at the newest message (`UR` 3) · no busy check (`UR` 1) ·
redo clears at once (`UR` 2) · hand off at the first retry (`RL` 1) · never hand off (`RL` 2) ·
no chip after Stop (`RL` 1) · scratch rule for any temp folder (`PE` 1) · scratch rule in
read-only turns (`PE` 1) · Review chip back to plan (`LD` 1). One mutant stayed green and its
half of a check was dropped: a footer on a stopped turn cannot be seen (the host drops all
after Stop).

**Found on the way.** The rate-limit fixture first rate-limited the fallback model too: an
attempt that produced nothing hands the task over again (as a stall does), and the task still
carried `[[script:…]]`, so the second model held until the 30 s cap. A script's `onlyModel`
plays it for one model only.

---

## 0.0.248: an OTLP endpoint the bridge cannot post to failed the finished run (2026-11-26)

**Dated 2026-11-26.** Linux, Node 22.23.5, the suite's 2.x fake, through `out/`.
0.0.247's `endRun` ran after a finished server run, inside `runOpenCodeServer`'s `try`.
`new URL("localhost:4318/v1/traces")` parses (scheme `localhost:`), and `http.request`
throws synchronously on any scheme but `http:` ("Protocol "localhost:" not supported.
Expected "http:""); so do `ftp:`, `grpc:` and `file:`. `127.0.0.1:4318` does not parse
and was already a log line. The throw reached `runAttempts` as a server failure, whose
fallback ran the turn again: on 2.x `runOpenCode` goes back through `runOpenCodeServer`,
so one turn posted its prompt twice, on two new sessions: chat showed the answer twice,
then "OpenCode failed to start: Protocol "localhost:" not supported …" (`TP`, 0.0.247 code). On
1.x server transport the fallback is a CLI run, so the second paid run answers (same
wrapper; not measured). Also: the error span's status carried `metrics.error`, up to 200
characters, and a provider's error can quote the prompt. 0.0.248: the whole export sits in
one `try`, a non-`http(s)` scheme is a log line, and an error span has no message.

---

## 0.0.244: an AHP host inside the bridge's server; OpenCode 2's OTLP export; worktrees over the API (2026-11-20)

**Dated 2026-11-20.** Linux, Node 22.23.5, `@opencode/cli` 2.3.2 (npm `latest` today;
`opencode-ai` 1.19.6), the scripted model, isolated HOME and XDG folders. Ad hoc scripts
outside the repo (like 0.0.241's settle loop), each through the bridge's `out/` where a row
names the bridge. Why: Local's removal (0.0.239) leaves two routes; route T is built
(0.0.241), and these decide how route H and the per-request view are built.

**npm today:** `@microsoft/agent-host-protocol` 1.1.0 is `latest` (published today; its
`SUPPORTED_PROTOCOL_VERSIONS` adds 1.1.0 to 1.0.0 and 0.9.0); 0.0.239's "1.1.0 is not
[released]" no longer holds. `ahp-acp-gateway` 0.2.2. `opencode-ahp` 0.1.11 (2026-11-19, MIT,
github.com/mattzink/opencode-ahp): a plugin that adds an AHP WebSocket listener to
`opencode serve` (`plugins: [{package, options: {token, port, host}}]`, plus
`experimental.location_idle_timeout: false`); it pins the 1.0.0 SDK.

### Route H: `opencode-ahp` in a real 2.3.2, a raw AHP client

Three servers, each with the plugin: stock `opencode serve` (plugin in the project's
`opencode.json`); the bridge's (`ensureServer`, so `spawnOpenCode` and the enforced
overrides; plugin in `opencode.json`); the bridge's with the plugin in
`OPENCODE_CONFIG_CONTENT` and nothing in the workspace (Rule 5). The location booted by
`GET /api/location?location[directory]=…`; the client sent `initialize`, `createSession`
(`workingDirectories`: the project), `subscribe`, then `chat/turnStarted` with
`agent: {uri: "opencode:agent/<id>"}` and `model: {id: "probe/scripted"}`, approving
every ask (none came). The output, `bridge` rows identical to `bridge-env`:

```
  [stock] AHP listener /healthz after a location boot                ok        · 1470 ms after the boot request
  [stock] initialize offering 1.1.0 and 1.0.0                        1.1.0
  [stock] initialize offering 1.1.0 only                             1.1.0
  [stock] agent picker: Build, General, Explore, Plan
  [stock] plan · shell echo > p1.txt                                 CREATED   · tools [shell]
  [stock] plan · write p2.txt                                        absent    · tools [write]
  [stock] plan → explore · shell echo > p3.txt                       CREATED   · tools [subagent]
  [stock] control: build · shell echo > b1.txt                       CREATED
  [stock] Stop: plan · slow, cancelled at 1.5 s                      turnCancelled · stream parts in the 3 s after 0
  [stock] next turn, same chat, right after Stop                     turnComplete · "Hello from the scripted model."
  [bridge-env] AHP listener /healthz after a location boot           ok        · 1107 ms after the boot request
  [bridge-env] plan · shell echo > p1.txt                            absent    · tools []
  [bridge-env] plan · write p2.txt                                   absent    · tools []
  [bridge-env] plan → explore · shell echo > p3.txt                  absent    · tools [subagent]
  [bridge-env] control: build · shell echo > b1.txt                  CREATED
  [bridge-env] Stop: plan · slow, cancelled at 1.5 s                 turnCancelled · stream parts in the 3 s after 0
  [bridge-env] next turn, same chat, right after Stop                turnComplete · "Hello from the scripted model."
ALL 33 ROWS AS EXPECTED (44 s)
```

- **Read-only through an AHP host is the bridge's rules or nothing.** The stock `plan`
  ran `echo > p1.txt` (read-only by instruction, as on 1.19.0 and 2.0.29, §7), and so did
  `explore` under it. Under the overrides plan was offered no writing tool at all.
- **The plugin goes in through the environment**: `OPENCODE_CONFIG_CONTENT` with
  `plugins` merges with the bridge's overrides (`enforcedConfigContent` keeps a user's
  object), and the listener came up the same.
- **The listener exists only while the location is up**; one location request boots it
  (1.1–2.1 s). The bridge's prewarm makes that request today.
- **Version negotiation is by major:** with the 1.0.0 SDK the plugin answered `1.1.0` to
  a client offering only `1.1.0`.
- Not measured: VS Code's Agents window against it (`docs/local-agent.md` task 2, part
  B), two windows (two servers, one configured port), Windows and macOS.

### OpenCode 2's OTLP export

`opencode run --format json "[[probe:bash:echo hi]]"` in a fresh project, a local
OTLP/HTTP receiver, the child's environment read back from `/proc/<pid>/environ`:

| Child environment | What the receiver got |
| --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` = the receiver (with or without `experimental.openTelemetry`) | `/v1/traces` 9–12 requests (~237 KB) and `/v1/logs` 5–6 (~27 KB), `application/json`, user agent `OTel-OTLP-Exporter-JavaScript/0.219.0` |
| the same plus `OTEL_LOGS_EXPORTER=none`, or `OTEL_TRACES_EXPORTER=none`, or `OTEL_SDK_DISABLED=true` | the same |
| the endpoint `http://127.0.0.1:1`, or empty | nothing |
| empty, with `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` = the receiver | nothing |

- **The prompt's text is in `/v1/logs`** (an `event` record); the answer, the tool's
  output and the project path were in neither stream.
- **513 spans in 31 traces for one turn**, scope `effect`, resource
  `telemetry.sdk.name=@effect/opentelemetry`, `opencode.client=cli`, `opencode.run=…`.
  Mostly plumbing (`PluginHost.make`, `Plugin.load`, `State.notify`, `FileSystem.*`); the
  turn's own are `LLM.stream`, `Tool.execute` and `SessionStep.attempt`, with
  `gen_ai.agent.name`, `gen_ai.provider.name`, `gen_ai.request.model`,
  `gen_ai.response.finish_reasons`, `gen_ai.usage.{input,output,cache_read.input,cache_creation.input}_tokens`,
  `opencode.usage.cost_usd`, `opencode.llm.first_output_ms`, `session.id`.
- **`experimental.openTelemetry` is a 1.x key that 2.x drops**: 2.3.2's config reader runs
  it, with `batch_tool` and `primary_tools`, through a diagnostic and keeps nothing. The
  variable alone is the switch.
- **Trace context, through the bridge's own server** (`ensureServer`, one engine plan
  turn, every request carrying our `traceparent`): `GET /api/agent` with it put 329
  spans in our trace, parent our span; the turn's requests (`Session.create`,
  `switchAgent`, `switchModel`, the inbox) joined the turn's trace (49 spans), but its
  model work (`LLM.stream`, `Tool.execute`, `SessionStep.attempt`) ran in a trace of its
  own. So a per-request view joins the bridge's span to OpenCode's work by `session.id`,
  not by trace.
- 1.19.6's `opencode run` did not finish in 120–240 s in this harness, with or without
  the key; not pursued (1.x is deprecated).

Shipped from this: `otlpEndpoint` (`otlpEndpoint()` in `src/proc.ts`), check `OT`.

### Worktrees over OpenCode 2's API

`GET /api/worktree` needs `projectID` (`GET /api/location` names it). `POST /api/worktree
{projectID}` created `<data>/opencode/worktree/<id6>/tidy-cabin`, `{projectID, name:
"probe-wt"}` created `…/probe-wt`, both `git worktree`s detached at HEAD; the list then
named them with `strategy: "git"`. Outside the workspace, unlike `/worktree`'s
`<repo>.worktrees/`. Nothing changed: `/worktree` stays as it is.

---

## 0.0.243: where a 2.3 background subagent's result goes; chips on a corpus (2026-11-19)

**Dated 2026-11-19.** Linux, Node 22.23.4, `@opencode/cli` 2.3.2, the bridge's `out/`,
scripted model. A build turn `[[probe:task@general:slow]]` (a ~10 s child), then, 15 s
later, a second prompt to the same session:

- Turn 1 ended at 5.4 s. The tool's whole text: "The subagent is working in the background
  (sessionID: ses_…). You will receive a `<subagent>` message when it goes idle, and again
  after each later round of work. DO NOT sleep, poll, proactively check on its progress, or
  duplicate this subagent's work. Work on non-overlapping tasks, or briefly tell the user
  what you launched and end your response. …"
- Turn 2's one model request held, before the new prompt, a **user** message
  `<subagent sessionID="ses_…" state="completed" description="probe subagent">` with the
  child's whole answer. Nothing ran between the turns (0.0.242: no parent turn in 30 s).

So the result is collected by sending the next prompt: the Collect chip, and the MCP
result's line. 2.3's tool text names the child only as "(sessionID: …)", which the
translator did not read: no child id for the family's asks or a Resume chip before this.

**Chips on a corpus.** Fifteen typical endings of coding-agent answers through
`suggestFollowups` (`out/`, a host installed: without one, `config()` throws and the
catch returns no chips). Offers, a numbered plan, findings by severity, failing tests,
"hard to say" and an edited file each gave the expected chips; "any questions?", "hope this
helps" and "no issues found" gave none. Wrong: "Should I use a cookie or a header for the
token?" gave ONE chip, "Use a cookie or a header for the token": `OFFERS` matched before
the either/or rule, and the noun alternative kept the sentence whole. Left as it is: a
recommendation with no question ("I recommend Option A.") gives no chip, by design
(`RECOMMENDS` needs a `?`; informational "I'd recommend …" lines would chip otherwise).

---

## 0.0.242: OpenCode 2 applies opencode.json's rules; 2.3 backgrounds subagents (2026-11-18)

**Dated 2026-11-18.** Linux, Node 22.23.4, real binaries in scratch prefixes (`opencode-ai`
1.19.5, 1.19.6; `@opencode/cli` 2.0.29, 2.2.5, 2.2.7, 2.3.0, 2.3.2), each in a temp git
repo with an isolated HOME and XDG folders, no `OPENCODE_CONFIG_CONTENT`, the scripted model.

**Reported:** on 2.3.0 (Windows), the first turn of a folder whose `opencode.json` has
`agent.<name>.permission` said "OpenCode 2 ignores the 1.x permission rules". It does not.

**The listing.** One config: top-level `permission` with a marker and `bash: {"*": allow,
"git push*": deny}`, `agent.plan.permission` (0.0.223's block plus a marker),
`agent.revv.permission` (a marker), and `.opencode/agents/revv2.md` frontmatter (a marker).
`GET /api/agent` (2.x) or `/agent` (1.x) read every 100 ms until it held for 1.5 s:

| Version | First non-empty read | Settled |
| --- | --- | --- |
| 1.19.5, 1.19.6, 2.2.5 | all four markers | all four |
| 2.0.29, 2.2.7, 2.3.0, 2.3.2 | plan and build without theirs, revv and revv2 not listed | all four; `bash` listed as `shell` |

0.0.223's config alone on 2.0.29, twice: `[]` at 121 ms, plan with 7 rules and no marker at
371–379 ms, 11 rules with it at 557–566 ms; on 2.3.0, 7 rules from 108 ms, 12 with the marker
at 753–790 ms. 0.0.223's "plan's 7 stock rules" was the stock stage (0.0.233 found the stages).

**A real turn** (the bridge's `out/`, a `/dev` turn as build), 2.3.0 and 1.19.6 alike:

| Row | Result |
| --- | --- |
| build · `echo blocked > f` under the project's `bash: {"echo blocked*": deny}` | absent |
| control: build · `echo hi > f` | CREATED |
| → a subagent with its own `bash: {"*": allow, "git diff*": allow}` (the reported shape) · `echo blocked > f` | **CREATED**: its `* allow` comes after the project's deny and outranks it |
| that subagent · write, under its `edit: deny` | absent |
| → a subagent with `bash: {"*": deny, "git diff*": allow, "git status*": allow, "* --output*": deny}` · `echo hi > f` | absent |
| that subagent · `git diff > f` | **CREATED**: an allowed prefix with a redirect |
| that subagent · `git diff --output=f` | absent |

So a reviewer's shell allowlist is not read-only, and `edit: deny` stops only the edit
tools. The notice and `v1PermissionRules` are gone (check `TW`, red first on 0.0.241);
`probe-opencode2.js` gained the project rule, a project subagent with its shell denied, and
its control.

**From 2.3.0 a subagent runs in the background.** build → general, scripted model:

| Version | Tool result | Turn |
| --- | --- | --- |
| 2.2.7 (params `agent, description, prompt, model, sessionID, background`; `background`: "Run the subagent in the background and return immediately…") | `<subagent sessionID=… state="completed">` and the child's text | waits: 9.2–10.6 s for a `slow` child |
| 2.3.0, 2.3.2 (2.3.2 has no `background`; 2.3.0's params not read) | "The subagent is working in the background (sessionID: …). You will receive a `<subagent>` message when it goes idle, and again after …" | returns at 0.2–1.7 s; the child finishes after |

30 s after a 2.3.2 turn whose child ran ~10 s, the parent had no new user message and
started no new turn. **Not measured:** a real model; where the `<subagent>` message goes
(the parent's next prompt is the guess); whether the child's spend and a Resume chip reach
the turn that started it. Read-only rows are not racing it: plan → explore `echo > f` on
2.2.7 and 2.3.2, the child had its outcome when the turn ended, and the file was absent then
and 10 s later. The probe's subagent rows wait up to 10 s for their file anyway.

**Which instruction files OpenCode reads itself** (markers in each; what the model was sent):

| Files | 1.19.6 | 2.3.2 | 2.0.29 |
| --- | --- | --- | --- |
| `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `.github/instructions/x.instructions.md` | `AGENTS.md` | `AGENTS.md` | — |
| the same without `AGENTS.md` | `CLAUDE.md` | `CLAUDE.md` | — |
| without `AGENTS.md`, `instructions: [".github/copilot-instructions.md", ".github/instructions/*.instructions.md"]` | `CLAUDE.md`, both listed | the same | none of them |

The bridge's reason for not resending what Copilot attaches, "OpenCode loads its own", held
only for `AGENTS.md` (`CLAUDE.md` without one). It now names what OpenCode reads; what is
sent is unchanged (`S`). A user with only `.github/copilot-instructions.md` gets it into
OpenCode by listing it in `instructions`.

**1.19.6 and 2.3.2 are tested** (npm's latest of each on this date): `probe-opencode2.js` 30
of 30 on 2.2.7, 2.3.0 and 2.3.2; `probe-readonly.js` 48 of 48 on 1.19.6 and 9 of 9 over ACP
on 2.3.2; `probe-mcp.js` 19 of 19 on both; `probe-data-folder.js` 11 of 11 with 2.3.2 and
1.19.5. Wire frames recorded on both: event types and property keys as in the fixtures
(1.19.0's 9, 2.3.0's 26), no differences. Checks `VN`, `TW` (red first: 3).

**Inherited git config.** `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor
GIT_CONFIG_VALUE_0=false` in the suite's environment turned `GS fsmonitor fixture executes
when the protection is removed` red: environment config outranks the fixture repo's own.
The fixture's git now drops `GIT_CONFIG_COUNT`, `GIT_CONFIG_PARAMETERS` and each
`KEY_n`/`VALUE_n`. This container's own `GIT_CONFIG_COUNT=3` (`url.*.insteadOf`,
`credential.interactive`) left the suite green: 1369 of 1369.

---

## 0.0.241: OpenCode as MCP tools, alpha (2026-11-16)

**Dated 2026-11-16.** Linux, Node 22.23.4 (and 24.22.1 where named), the scripted model,
real binaries in scratch prefixes: `@opencode/cli` 2.3.0 and `opencode-ai` 1.19.5.

**Not measured, and it decides the route:** the Copilot harness. Whether it offers these
tools from `~/.copilot/mcp-config.json`, asks before a tool marked destructive, which
folder it starts a server in, which MCP revision it speaks, how long it lets one call
run, and whether its Stop arrives as `notifications/cancelled`. `docs/local-agent.md`
task 2, part A measures each from the server's own log.

**`scripts/probe-mcp.js`**, `out/oc-mcp-server.js` over stdio: `ALL 19 ROWS AS EXPECTED`
on 1.19.5 and on 2.3.0, and on 2.3.0 with the server under Node 24.22.1. Read-only rows
(`opencode_ask`: shell, explore subagent, general subagent: absent; a file outside the
folder and `.env`: refused; `readOnly=enforced` named by the result), control
`opencode_dev` with `--dev`: `CREATED`.

**What the probe found, before it was green:**

| Finding | Where | Fix |
| --- | --- | --- |
| The answer began with the prompt: OpenCode 1 sends it back as a text part on the server path | 1.19.5 | `createEchoGate`, as chat uses |
| After `opencode_cancel`, the next prompt to the same session came back `failed`, "Step interrupted", with the new answer after it | 2.3.0 | settle, below |
| The same, as `done` with the stopped run's text ("slow slow …") and sometimes no new answer | 1.19.5 | settle, below |
| A Stop during the first run's first second: the prompt was posted after it, and the process ended on an unhandled rejection | 2.3.0 | `sessionPrompt` (engine), and the server logs such errors and keeps serving |
| A cancel source of the server's own never called a listener added after Stop, so the turn ran to its end | both | VS Code's rule kept: called on the next tick |

**The settle, measured.** Cancel a streaming run, send `[[probe:text]]` to the same
session at once, 8 times, one server (an ad hoc loop, not in the repo):

| A stopped job ends after | 1.19.5 | 2.3.0 |
| --- | --- | --- |
| the run returned (the engine's Stop: abort not awaited) | wrong text | "Step interrupted" |
| the abort answered and the session idle | 2 of 8 right | not run |
| that, and 400 ms without an event of the session | 8 of 8 | 8 of 8 |

A cancel takes ~470 ms with it. The chat participant has the same race and no fix: a
person does not send within 100 ms of Stop.

**MCP 2026-07-28, read from the spec's pages today** (changelog, base protocol,
`server/discover`): no `initialize`; each request names
`io.modelcontextprotocol/protocolVersion` and `clientCapabilities` in `_meta`; servers
MUST implement `server/discover` (`supportedVersions`, `capabilities`, `instructions`,
`ttlMs`, `cacheScope`, `serverInfo` in `_meta`); every result carries `resultType`;
`tools/list` results carry `ttlMs` and `cacheScope`; `UnsupportedProtocolVersion` is
`-32022`; `ping` is removed; Roots, Sampling and Logging are deprecated ("pass
directories or files via tool parameters, resource URIs, or server configuration instead
of Roots"); state across requests "MUST be referenced by an explicit identifier the
client passes on each request"; tasks moved to an extension (`tasks/get` polling). Not
read: the schema page, so the `data` of `-32022` here (`supported`, `requested`) is
2025-11-25's shape, not checked against 2026-07-28's. The tasks extension would replace
`opencode_wait` for a client that speaks it; which clients do is not known.

**Mutants** (each in a copy of the tree with its own temp folder, the suite run on it;
every one red, by `MP` alone):

| Mutant | Red checks |
| --- | --- |
| `opencode_ask` runs with `readOnly` false | 4: no `readOnly=enforced`; the unverified turn answered instead of "Nothing was sent" |
| the server's cancel source drops a listener added after Stop | 1: the listener check |
| `sessionPrompt` posts after Stop again | 1: "a Stop before the prompt was sent sends none" (1 prompt) |
| a stopped job ends when the run returns | 2: the next prompt came back "Step interrupted", on the fake too |
| `userSettings` reads the effective value | 1: a workspace's `executable`, `devAgent` and `enforceReadOnly` in the file |
| `callFolder` accepts the home folder | 1: the home folder ran |

The suite's temp sweep (`ocb-*` at startup) deletes another running suite's fakes: mutant
runs side by side need a `TMPDIR` each (0.0.240's first mutant run died of that).

---

## 0.0.240: OpenCode 2.3.0, and the engine outside VS Code (2026-11-16)

**Dated 2026-11-16.** Linux, Node 22.23.4, the scripted model, real binaries in scratch
prefixes: `@opencode/cli` 2.3.0 (`latest`, published 2026-11-13; npm `time`) and
`opencode-ai` 1.19.5 (still the latest 1.x). The nightly `opencode 2 latest` cell (2.3.0)
was green on 0.0.239 on 2026-11-14 and 2026-11-15.

**2.3.0 through the probes, before and after the split.** Every row is the same after
timings and ids are normalised (`diff` empty):

| Probe | 0.0.239 code | 0.0.240 code |
| --- | --- | --- |
| `probe-opencode2.js`, 2.3.0 | `ALL 26 ROWS AS EXPECTED` | `ALL 26 ROWS AS EXPECTED` |
| `probe-readonly.js`, 2.3.0 over ACP | `ALL 9 ROWS AS EXPECTED` | `ALL 9 ROWS AS EXPECTED`, no `vscode` stub |
| `probe-readonly.js`, 1.19.5 | — | `ALL 48 ROWS AS EXPECTED`, no `vscode` stub |
| `probe-data-folder.js`, 1.19.5 then 2.3.0 | — | `ALL 11 ROWS AS EXPECTED` |

**Wire frames, 2.3.0 against 2.2.7's fixture** (`record-wire-fixtures.js --v2`, every key
path and value type per event type): 27 event types, frames per turn text 15 → 16,
permission 27 → 29, subagent 37 → 50, retry 17 → 18, interrupt 14 → 15. Three additive
differences, nothing removed or renamed:

- a new event `session.step.first-token` (`sessionID`, `assistantMessageID`, `durable`);
- `session.inbox.enqueued` gains `item.payload.description` and `metadata.source`,
  `childID`, `agent`, `state`;
- `shell.created` gains `info.pid`.

`v2Translator` reads none of them, and the suite replays the new recording (`TW`). A first
token's time is there for a later per-request log.

**2.3.0 stages a folder's agent list** (a fresh server, one new folder, `GET /api/agent`
every 25 ms with a plan override in `OPENCODE_CONFIG_CONTENT`; 3 runs): plan's stock 7
rules from 106–126 ms, the overrides in (10 rules) at 613, 705 and 751 ms. No `[]` stage
was seen; it would end before the first poll. The stock stage is longer than the
200–430 ms measured on 2.0.29, 2.1.4 and 2.2.7, and `AGENTS_SETTLE_MS` (1000) is above it
by ~250 ms at the slowest. Not changed; watch it on the next minor.

**The engine without `vscode`.** Loading the 15 engine modules from `out/` in a Node
process where `vscode` does not resolve: on 0.0.239, 4 loaded and 11 failed (`core`
imports `vscode` for `config()` and the log channel's type; `net` reads
`workspace.isTrusted`; the rest import them); on 0.0.240, 15 of 15, `vscode` asked for 0
times (`EN`). What stays VS Code's moved to `host.ts`, which installs itself with
`setHost` when it loads. `metrics` keeps no local import: `LY` names it a leaf.

**Not measured:** Windows and macOS on 2.3.0; a real model; the route measurements
(`docs/local-agent.md` task 2) are still not run.

---

## 0.0.239: 2.2.7 stages the agent list again; two servers on one folder; Local's end date (2026-11-12)

**Dated 2026-11-12. Fixed in 0.0.239.** Linux, Node 22.22.0, the scripted model, real
binaries in scratch prefixes: `@opencode/cli` 2.0.29, 2.2.5, 2.2.6 and 2.2.7 (the latest,
published 2026-11-10); `opencode-ai` 1.19.5 is still the latest 1.x.

**2.2.7 stages the agent list again.** `GET /api/agent` polled every 50 ms from the
server's start, three runs each:

| Version | What the list showed |
| --- | --- |
| 2.2.5 | plan 40 rules at 913–1946 ms, the first answer |
| 2.2.6 | plan 40 at 927–988 ms, the first answer |
| 2.2.7 | `[]` at 135 ms (one run) · plan 7, the stock rules, at 523–612 ms · plan 40 at 804–1018 ms |

The stock stage lasted 190–430 ms. 2.2.7's changelog: "`agent.list` returns the agents
loaded so far". 0.0.233 read 2.2.0 and later once, so the bridge took the stock stage.
`probe-opencode2.js` on 0.0.238 with 2.2.7: three rows "Nothing was sent: the OpenCode 2
server … does not list the bridge's read-only rules for `plan`" (plan first on a fresh
server, and both first-turn MCP rows: the prewarmed one too, the stock list being cached).
The nightly `latest` cell logged the same from 2026-11-11. On 2.2.6 the unfixed bridge
passed that row.

**Fix:** no version shortcut. Every 2.x list is read until it holds for
`AGENTS_SETTLE_MS`, once per server start and folder. After it, with every change of
0.0.239 built: `probe-opencode2.js` `ALL 26 ROWS AS EXPECTED` on 2.0.29, 2.2.5, 2.2.6 and
2.2.7; `probe-readonly.js` over ACP on 2.2.7: 9 of 9; `record-wire-fixtures.js --v2` on
2.2.7 against the 2.2.5 fixture: 5 turns, the same frame counts, 0 field differences
(`wire-v2.json` is now 2.2.7's). The suite's fake 2.x stages below
2.2.0 and from 2.2.7: `TW` red first (4: the fake 2.2.7 got 3 reads and was refused),
then 11 reads and sent.

**2.3.0, published 2026-11-13, stages too** (added 2026-11-14). The same poll, three
runs: `[]` at 180 ms (one run) · plan 7 at 500–816 ms · plan 40 at 924–1112 ms; the
stock stage lasted 261–424 ms. Nightly run 43551262378 on main, 0.0.238: the `latest`
cell, now 2.3.0, fails the same three rows, "Nothing was sent". `probe-opencode2.js` on
a real 2.3.0 with 0.0.239: `ALL 26 ROWS AS EXPECTED` (one run). No ACP probe and no wire
recording, so 2.3.0 is not in the tested range.

**The settled read also starts MCP.** A first turn with no earlier folder request is now
offered gitScan on 2.2.5, 2.2.6 and 2.2.7: the turn's own read takes the second the MCP
servers need. Before the fix, 2.2.5 offered none there (0.0.234) and 2.2.6 already did.
The probe's control row no longer differs from its prewarm row.

**A start right after a stop.** Nightly run 43147893522 (2026-11-12), the pinned 2.2.5
cell: after "plan as the first turn on a fresh server: sent", the next `ensureServer`
threw "OpenCode server process exited (code 1): SQLiteError: database is locked". Red on
11-09, 11-11 and 11-12, green on 11-10. The probe stops a server and starts the next at
once. Not reproduced here: kill, then start at once, came up 12 of 12. `stopServer` now
keeps the stopped process's exit (`serveGone`) and the next spawn waits for it, at most
`STOP_WAIT_MS`. `SV`: a fake that takes 600 ms to exit on SIGTERM; red first ("alive at
each boot: 0, 1"), green after.

**Two servers on one data folder**, the question the notes left open. Six trials each on
2.2.5 and 2.2.7, plain `opencode serve`, one `XDG_DATA_HOME`:

| Case | Result |
| --- | --- |
| a brand-new folder, both started together | one exits 1, "SQLiteError: table `account_state` already exists": 4 of 6 (2.2.5), 5 of 6 (2.2.7) |
| the database exists, both started together | both healthy, 12 of 12 |
| one running, a second started | both healthy, the first still running, 12 of 12 |
| one killed, the next started at once | healthy, 12 of 12 |

So two windows on one folder are fine, except on a first-ever run with both starting
together, where OpenCode's own schema creation races. The window whose server exited
starts one on its next turn. The bridge does nothing about it.

**OpenCode's shared service.** 2.2.7's own help: `opencode service
start|restart|status|stop|get|set|unset` ("Manage the background server"); `--standalone`
"Run with a private server instead of the background service"; `serve` takes `--service`
and `--stdio`. Docs: "By default, OpenCode discovers or starts one shared background server
for your user account." The bridge keeps its own `opencode serve`: the read-only overrides
ride on that process's `OPENCODE_CONFIG_CONTENT`, and a service someone else started does
not have them. Measured in an isolated home on 2.2.7: `opencode service start` listens on
`http://127.0.0.1:49374` and writes `$XDG_STATE_HOME/opencode/service.json` (`id`,
`version`, `url`, `pid`, `password`); a private `opencode serve` on the same data folder
beside it came up and created a session, 4 of 4, and the service was still up after.

**VS Code: Local has an end date** (pages read 2026-11-12). "The Local harness is
deprecated and will be removed in February 2027." stands on the MCP configuration, agent
plugin, custom agent file, agent skills and Agent Host pages; the 1.146 release notes
(2026-11-11): "will be removed in three months (February 2027)", and
`vscode.temporaryDefaultToLocalHarness` "will also be removed". `@opencode` is a chat
participant, so it has no surface after that.

**The verification notes of 2026-11-11, checked against their pages.** They hold on what
decides the plan: the date above; the Copilot harness reads `.mcp.json` and
`~/.copilot/mcp-config.json` directly (`mcpServers`); extension-provided MCP servers are
"simply absent from the list that gets forwarded to the Agent Host" (vscode#343729, open);
an agent's `mcp-servers` and `strict-tools-list` are not forwarded; VS Code connects to
separate AHP hosts (`chat.remoteAgentHosts` for the Agents window,
`chat.workspaceRemoteAgentHosts` for editor windows from milestone 1.145.0, and "Connected
hosts do receive your GitHub credentials"); AHP 1.0.0 is released, 1.1.0 is not, and there
is no official host SDK; no Microsoft page endorses a third-party host. Stale or wrong:
the latest OpenCode (2.2.7, not 2.2.6); `opencode-mcp` (3.1.0, still 1.x only); the "180
seconds" quote is not shown to be a maintainer's, and the ceiling and the working `timeout`
are one reporter's test (vscode#343135; copilot-cli#4749 open, no maintainer word);
`timeout` is not a documented field; copilot-cli#4731 is closed as fixed in 1.0.92; the
gateway's issues #2 and #4 are closed, and it is listed in the AHP README but only in the
draft implementations guide; plugin MCP servers are not said to start by themselves.
MCP 2026-07-28 (spec changelog, read directly): no `initialize` handshake, `server/discover`
required, `resultType` on results, `ttlMs` and `cacheScope` on `tools/list`; clients "MUST
treat results from earlier-protocol servers that omit the field as `complete`", so gitScan's
2025-11-25 server stays valid. Not measured: which revision Copilot or OpenCode speaks to it.

---

## 0.0.238: what 2.x does to a folder 1.x uses (2026-11-03)

**Dated 2026-11-03. Measured:** `scripts/probe-data-folder.js` through `out/`, `probes.yml`
on Linux, the scripted model, 1.19.5 then 2.0.29, and 1.19.5 then 2.2.5: `ALL 11 ROWS AS
EXPECTED` on each, and the same answers on both. The rows' expectations were a first
guess, written before either ran.

| Step | Result |
| --- | --- |
| 1.x makes a session | answered |
| 2.x starts on that folder; `GET /api/experimental/migration/v1` | `completed` on the first read |
| 2.x lists the 1.x session | listed, at once |
| 2.x, a chat bound to that session | answered, same session |
| 2.x, a new session | answered |
| 1.x again: opens the folder, lists and goes on in its session | answered, listed, same session |
| 1.x, the session 2.x made | not listed |
| 2.x again, a session 1.x made after the import | not listed |

Row counts from a copy of the database, 2.2.5: after 1.x `session 1 · message 2 · part 4 ·
event 16`, 20 tables. After 2.x `session 1 · session_v2 2 · message 2 · part 4 ·
session_message 11 · event 0`, 29 tables. So 2.x leaves 1.x's session rows alone and
clears `event`; source says the same (`database/v1-migration.bun.ts`: `DELETE FROM event`,
then a copy into `session_v2`, once, then phase `completed`). After 1.x again, `event 45`.

**The roadmap had this wrong.** It called moving a 1.x folder to 2.x one-way, and planned a
warning before the first 2.x run. Only a folder 2.x *created* is closed to 1.x (0.0.224).

**Not measured:** a large folder. The import runs in the background (`Effect.forkScoped`);
until a session is imported, a chat bound to it should read as a stale session and start a
new one (code read, not run). One session was done before the first read. Windows, macOS.

---

## 0.0.237: on 2.x a variant needs a model ref (2026-11-03)

**Dated 2026-11-03. Fixed in 0.0.237.** Written from source, since installing a real
binary was refused in the authoring session. Then measured by `probes.yml`, dispatched
on the branch (`216eb24`, Linux, the scripted model): the three new rows of
`probe-opencode2.js` pass on 2.0.29 and 2.2.5, reading `high`, then `default`, then
`default answered` back from the session: `ALL 26 ROWS AS EXPECTED`. The `latest` cell
was 2.2.5 too. Not measured: a real model, and 2.0.18, 2.1.x or 2.2.0.

- **The route.** `POST /api/session/:id/model` takes `{model: {id, providerID,
  variant?}}`, `id` and `providerID` required (v2.opencode.ai API reference;
  `Model.Ref`). `POST …/prompt` takes neither. So the bridge's `variant` was dropped
  whenever no model was named.
- **What OpenCode's own client does.** `cli/src/run/noninteractive.ts`: a variant
  with no model reads `session.get().model`, else `model.default()`, and fails with
  "Cannot select a variant before selecting a model". Same logic and routes at
  v2.0.18, v2.0.29, v2.1.4, v2.2.0 and v2.2.5.
- **Which model a run uses.** `session/runner/model.ts`: `session.model` if set, else
  the agent's model if the catalog lists it, else the default. The agent step is
  absent at v2.0.18, v2.0.29 and v2.1.0–v2.1.3, and there at v2.1.4, v2.2.0 and
  v2.2.5. The bridge follows that by version, so an agent's own model is not replaced
  by the default, and is not forced on a version that ignores it. OpenCode's client
  skips the agent.
- **A session keeps it.** `Session.switchModel` stores model and variant, and
  `session/info.ts` reports `variant` as `"default"` when none. 1.x resets on a prompt
  without one (`session/prompt.ts`, 1.18.34); 2.x does not, so the bridge resets it.
- **An unknown level fails.** `ModelResolver.withVariant` raises
  `VariantUnavailableError`; 1.x ignores it. Reading the catalog keeps the setting's
  promise: a level the model lacks runs at the default.
- **Not covered:** metadata and the `effort` line in chat still name the level asked
  when it was not sent, on both majors. The log has the reason.
- **`ST` red on one Ubuntu CI run** (`216eb24`; Windows, macOS, 3 earlier Ubuntu runs
  and 5 local ones green): it saw only `OpenCode · plan`, no `· 3s`. Scratch probe, the
  real heartbeat with a 100 ms poll and a 4 s cap, stalling the event loop: 1495 ms and
  3480 ms stalls made the poll miss what the bar was written; 1400–1480 ms and shorter
  did not. Which stall the runner had is not known. The check now records every write.

---

## 0.0.236 on Windows: the first probe run, and `update.js`'s `code` (2026-11-03)

**Dated 2026-11-03. Measured, not fixed in the extension.** Windows 11, Node
22.23.2, OpenCode 2.2.5 (`@opencode/cli`, npm global), the scripted model. The
first real-binary probe run on Windows; CI's `probes.yml` runs on Linux only.

`probe-readonly.js`: 9 of 9 (2.x over ACP). `probe-opencode2.js`: 21 of 22, twice.
Every read-only row held (plan, plan → explore, plan → general wrote nothing;
outside reads and `.env` refused) and every control was `CREATED`. The one red
row is `control: first turn, no agent list read before it · gitScan`: it ran
(expected not offered), so the prewarm row's green proves nothing on this machine.

Why, timed by wrapping `http.request` around the unchanged probe: the control's
own turn reads the agent list for read-only evidence (`readOnlyEvidence`, `GET
/api/agent`) before it creates the session. On a fresh server that read took
897 ms and 910 ms here (5 ms on a folder already loaded), so the prompt left
929 ms after the folder's first request: inside the 0.5–1 s in which 0.0.234 saw
MCP tools arrive. The row assumes nothing reaches the folder before the prompt;
on a slow first agent-list load the evidence read itself starts MCP. Linux's
duration for that read was not timed. Not a safety finding: the tool offered is
the `readOnlyTools` one.

`node scripts/update.js` found no editor: `code: not found, skipped` although
`code.cmd` is on `PATH`. `run()` passes `"code"` quoted to `cmd.exe`, and a `.cmd`
started by a quoted bare name gets `%~dp0` = the current folder, so VS Code's
shim ran `<cwd>\..\Code.exe` (reproduced from the repo and from `%TEMP%`; an
unquoted bare name and a quoted full path both printed `1.144.1`). Fixed in the
script: a bare editor name is resolved on `PATH` (with `PATHEXT`) first.

---

## 0.0.236: git's real path vs VS Code's opened path (`WT11` on macOS/Windows CI) (2026-11-02)

**Dated 2026-11-02. Fixed in 0.0.236.** CI run 41541276057 (PR head `4be521b`)
and 40913494219 (`main`, `44c0dcd`): macOS and Windows each failed only `WT11
an attached file reaches the worktree run by its repo path` and `WT11 an
attached file the checkout has changed is named`; Linux passed all 1318.

`git rev-parse --show-toplevel` prints the resolved path (`/private/var/folders/…`
on macOS); the suite's `work`, like a VS Code `fsPath`, keeps `/var/folders/…`.
`path.relative(root, file)` then starts with `..` and the attachment was
dropped from the task and the stale check. On Linux with `TMPDIR` set to a
symlink: exactly those two checks failed, nothing else; with `underRoot`, all
1318 passed (twice; one earlier run missed `ST`'s 3 s tick in its 4 s cap, which
passed in the next runs and is not on this path). Windows' temp dir is the short
`C:\Users\RUNNER~1\…` while git prints the long name: expected to resolve the
same way through `realpathSync.native` (GetFinalPathNameByHandle), confirmed only
by Windows CI.

---

## 0.0.235: M3 — Local hidden, and the participant API watched (2026-11-02)

**Dated 2026-11-02. Shipped in 0.0.235.** Read, not run in a VS Code window.

**When VS Code shows Local** (the 1.144.0 linux-x64 bundle, `workbench.desktop.
main.js`, read 0.0.232): `chat.editor.localAgent.enabled` defaults to `true`
(`experiment: startup`), and the Local target is visible while it is not false
unless policy forces Local on. Local is policy-disabled when the managed
`temporaryAllowLocalHarness` is false, or when managed `sandbox.enabled` or a
non-empty `permissions.deny` applies without the `temporaryDefaultToLocalHarness`
policy. Those are read through VS Code's managed-settings service; whether an
extension's `getConfiguration` sees them was not measured, so the notice reads
only `chat.editor.localAgent.enabled`.

**The tripwire.** `scripts/check-vscode-api.js` on `vscode.d.ts` from main
(1.146.0 dev, 753,651 chars): all five declarations present, none deprecated.
Made to go red first: one `@deprecated` added to `createChatParticipant`'s doc
→ "FAIL … deprecated", exit 1; `ChatFollowupProvider` renamed → exit 1. Live
fetch of main: unchanged. `@types/vscode` latest is 1.144.0 (installed 1.138.0):
`tsc --noEmit` passes against it, and it carries no `@deprecated` there either.

---

## 0.0.234: the first turn's MCP tools on 2.2.x come from a folder request (2026-11-02)

**Dated 2026-11-02. Fixed in 0.0.234.** Linux, the scripted model, 2.2.5 and
2.0.29 from scratch prefixes, the probe's MCP config (gitScan, a writer).

A fresh 2.2.5 server, then plan calling gitScan (0.0.233 measured: `GET
/api/mcp` + 1000 ms ran, a plain 3 s or 8 s wait did not). With `listAgents`
for the folder first (`GET /api/agent`, what prewarm now sends): + 0 ms none
(two runs), + 500, 1500 and 3000 ms ran. So any folder request starts its MCP
servers, and their tools reach a turn 0.5–1 s later.

`prewarmFolder` (`agents.ts`) runs `prewarmServer`, then `listAgents` for the
folder; activation schedules it. `probe-opencode2.js`, a fresh server and 1 s
before the first turn: 2.2.5 without the read gitScan not offered, with it ran;
2.0.29 not offered both ways (no MCP by name before 2.2.0); 23 of 23 on each.
The suite's `PV` fake records agent requests: red first (`[]`), green after.
The scheduling tripwire passed in the red run only because it reads
`src/extension.ts`, which was already edited.

---

## 0.0.233: before 2.2.0 the agent list loads in stages (2026-11-02)

**Dated 2026-11-02. Fixed in 0.0.233.** Linux, the scripted model, each
version installed into a scratch prefix and removed after.

**Bisect** (fresh server, `GET /api/agent?location[directory]=`, plan's rules
judged as the bridge does): 2.0.29 7 rules, unverified · 2.1.2 7 · 2.1.4 7 ·
**2.2.0 40, enforced** · 2.2.1 40 · 2.2.5 40. Last bad 2.1.4, first good 2.2.0.

**The mechanism, polled every 50 ms from the server's start** (three runs each,
the MCP config of the probe included):

| Version | `GET /agent` stages |
| --- | --- |
| 2.0.29 | `[]` at 164–204 ms · 7 agents, plan 7 rules (stock) at 441–473 ms · plan 39 at 686–720 ms |
| 2.1.4 | `[]` at 139–149 ms · plan 7 at 345–394 ms · plan 39 at 549–623 ms |
| 2.2.0 | plan 40 at 855–964 ms, the first answer |
| 2.2.5 | plan 40 at 851–1071 ms, the first answer |

The load starts with the folder's first request: with no request, a 3 s wait
changed nothing; a session list or create first changed nothing either, and
the build turn of 0.0.232's experiment only gave the load time to finish.
`oc-api`'s 2.x `agents` took the first non-empty list, the stock stage, which
`judgeReadOnly` calls `unverified`: the default plan turn was refused, and
by the code (not run), the listing stayed cached for `LISTED_TTL_MS` (60 s),
so a Retry within that minute was refused too.
Only ever the safe way: the stock stage has plan's own writing rules.

**Fix:** below 2.2.0, or with no version, `agents` reads until the list has
been the same for `AGENTS_SETTLE_MS` (1000 ms, ~3.5 times the longest stock
stage measured), once per server start and folder; 2.2.0+ reads once.
After it, the bisect's own check on a fresh server: 2.0.29 and 2.1.4 plan 39
rules, `enforced`. `probe-opencode2.js` 21 of 21 on 2.0.29, 2.1.4, 2.2.0 and
2.2.5, "plan as the first turn on a fresh server: sent" on each;
`probe-readonly.js` 9 of 9 on 2.2.5. The suite's fake 2.x now serves the stages
below 2.2.0: `TW` went red first (2 checks: 3 reads, refused), green after.

**MCP by name starts at 2.2.0 too** (2.0.29, 2.1.4: plan offered none; 2.2.0,
2.2.5: the `readOnlyTools` one). **And on 2.2.x the first turn after a start is
offered no MCP tool.** A folder's first request starts its MCP servers, and
their tools reach a turn 0.5–1 s later (2.2.5, plan calling gitScan: first turn
none; after `GET /api/mcp` + 0 or 500 ms none, + 1000 or 2000 ms ran; no
request and a 3 s or 8 s wait: none). Prewarm only starts the server, so a
user's first turn has no MCP tools either. Not fixed here: prewarm could read
the folder's agent list (it starts the folder, and settles the list below 2.2.0).

---

## 0.0.232: OpenCode 1.19.5 and 2.2.5, probe rows, 2.0.x listing (2026-11-02)

**Dated 2026-11-02. Shipped in 0.0.232.** Linux, Node 22.22.0, the scripted
model, binaries installed into a scratch prefix (`npm i --prefix`): opencode-ai
1.19.5, @opencode/cli 2.2.5 and 2.0.29.

**Ranges.** 1.19.5: `probe-readonly.js` 48 of 48; `record-wire-fixtures.js
--v1` on 1.19.5 against `wire-v1.json` (1.19.0): 42 frames each, 0 field
differences. 2.2.5: `probe-readonly.js` 9 of 9 over ACP; `--v2` against
`wire-v2.json` (2.2.0): 5 turns, 25 event types, 0 differences (the frames are
JSON strings: a diff must parse each). `wire-v2.json` is now 2.2.5's.

**The ACP `git status` row was a wrong expectation.** `acp · plan · git
status` expected "runs" inside `acp(true, …)`, where the overrides deny `bash`
and `shell`; it was a copy of the adopted-server row (`probe-readonly.js`,
the server the probe starts without overrides, where plan's shell is open).
2.2.5 got "unclear (no tool result)": plan is offered `git-scan_gitScan, glob,
grep, read, skill, subagent, webfetch, websearch`. A scratch control, the same
step with `enforceReadOnly` false: **runs** (544 ms). The scripted model calls
`shell` on 2.x when offered (`probe-model.js`), so no naming cause. 2.2.5 also
runs a call to a tool named `bash` as `shell` (changelog); an enforced plan is
offered neither, so it cannot reach a read-only turn.

**MCP on read-only turns differs by 2.x version.** 2.2.5 offers plan the
`readOnlyTools` MCP tool by name (gitScan ran) and not `w_touch`, which is not
listed; listed, `w_touch` wrote. 2.0.29 offers plan no MCP tool by name
(Code Mode's `execute` holds them and is denied). Build on 2.2.5 is offered
no MCP tool by name; on 1.19.5 it is (`w_touch` wrote).

**2.0.29 lists a fresh server's agents with their built-in rules.** (The cause
given below is wrong; 0.0.233 measured it: a staged load, not a missing run.) The
`serve` process held the right `OPENCODE_CONFIG_CONTENT` (read from
`/proc/<pid>/environ`: `agents.plan.permissions`, `* deny` first), yet `GET
/agent` gave plan 7 built-in rules, judged `unverified`, and the plan turn was
refused before sending. After one build turn: 39 rules, `enforced`. A session
list or a session create first: still 7. `debugLog` and a 3 s wait: no change.
2.2.5: sent, every way. So on 2.0.x a plan turn first after a server start is
refused, and a Retry is refused again until some turn has run; nothing unsafe
is sent. Not fixed here: before `opencode2` is on by default (M2), either the
2.x minimum moves to a version that lists at once (bisect 2.0.29–2.2.5), or a
start makes 2.0.x load its agents some other way.

**One unreproduced identity timeout.** The first 2.2.5 probe run's first turn
was refused: `--version` did not answer within 6 s; the next check took 503
ms. Ten cold and warm `--version` runs afterwards: 128–189 ms.

**Probe rows added** (`probe-opencode2.js`, measured on 2.2.5, 2.0.29 and
1.19.5): plan cannot read outside the folder or `.env`, directly or through
`explore`, with a plan read inside as the control; `/dev` reads, writes and
runs outside the folder (`known ·`: not sandboxed; OpenCode 2 allows
`external_directory` by default, migrate-v1); the MCP rows above; the fresh
server row above. "plan → explore · git status runs" asserted a subagent
answered, not that the command ran: renamed to what it checks.

---

## 0.0.231: the Copilot harness and the participant API (2026-10-29)

**Dated 2026-10-29. Phase 0 shipped in 0.0.231.** Read, not measured in a live
VS Code: this session had no GUI (P1 step 1 in `docs/v230-plan.md` is still
owed).

- code.visualstudio.com/api/extension-guides/ai/ai-extensibility-overview:
  "Chat participant (deprecated)"; "not supported in the Copilot harness. The
  API remains available for Local harness compatibility". It names agent
  plugins as "the recommended replacement". No removal date.
- …/docs/agent-customization/migrate-customizations#_replace-chat-participants:
  slash commands → skills, service access → MCP tools, buttons → MCP Apps,
  "custom model calls, history, and response rendering" need refactoring.
- …/updates/v1_142: Copilot is "progressively" the default harness for new
  sessions; managed `permissions` or `sandbox.enabled` force it;
  `vscode.temporaryDefaultToLocalHarness` (enterprise, "temporary") opts out.
- …/docs/agents/run/agent-harnesses: `chat.editor.localAgent.enabled` makes
  Local visible (experimental); `chat.defaultToCopilotHarness: false` stops
  the automatic Copilot preference. Claude is built in, and Codex comes
  through its extension or the Agent Host. No documented way to add another
  harness.
- …/docs/agents/concepts/agent-host: "Tools from extensions are available only
  in chats in an editor window where the extension is running."

**The bridge's own exposure, measured:** `activate()` called
`vscode.chat.createChatParticipant` unguarded, first. With `vscode.chat`
removed from the suite's stub, activation threw before `registerCommands` and
`registerGitScan` (`HR`, 6 red on 0.0.230).

---

## 0.0.230: OpenCode 2.2.0 against 2.0.29's wire, archive, retries (2026-10-29)

**Dated 2026-10-29. Fixed in 0.0.230.** Windows 11, `@opencode/cli` 2.2.0 (a
scratch prefix) and the installed 2.0.18, each served with an isolated home.

**The wire did not change shape.** `record-wire-fixtures.js --v2` on 2.2.0
against `scripts/fixtures/wire-v2.json` (2.0.29), every frame's type and field
paths compared: no type added or gone, no field added or gone, in the text,
permission, subagent and interrupt turns. Frame counts equal (15, 27, 37, 14);
two turns order `session.usage.updated` and `session.renamed` differently.
The 2.1.0 changelog's renames (`providerState` → `native`, `session.compacted`
gone) touch nothing these turns send or the bridge reads. The fixture is now
2.2.0's, with a fifth turn:

**A provider backoff is `session.retry.scheduled`.** The scripted model
answers HTTP 429 (`Retry-After: 2`) to `[[probe:ratelimit:N]]`. With N = 5:
three `session.retry.scheduled` frames (attempts 2, 3, 4) over 12 s, each
`{sessionID, assistantMessageID, attempt, at, error: {type:
"provider.rate-limit", message, status: 429, retryAfterMs: 2000}}`; `at` is
when the next try starts. With N = 2 (the fixture): one, then the answer, in
2.6 s. The bridge read none of it (`v2-events.ts`); now it is 1.x's
`session.status` retry, and the live line names it.

**Archive.** One session per body, `PATCH /api/session/:id`, then `GET`:

| Body | 2.2.0 | 2.0.18 |
| --- | --- | --- |
| `{ "archived": true }` | 204, `time.archived` set | 204, nothing changes |
| `{ "archived": <ms> }` | 400 "Expected boolean \| null" | 204, nothing changes |
| `{ "time": { "archived": <ms> } }` | 204, nothing changes | 204, nothing changes |
| `{ "metadata": { "archived": <ms> } }` | 204, metadata **replaced**: the title is gone | the same |

The list: 2.2.0 includes archived sessions by default; `?archived=false`
leaves them out, `?archived=true` lists only them. 2.0.18 ignores the query.
So Close on 2.x since 0.0.222 (`metadata: { ocbArchived }`) erased the
session's title in OpenCode's own apps on both versions. Close now sends
`archived: true`, reads the session back, and only when it is not archived
writes the bridge's mark into the existing metadata.

---

## 0.0.228: two timing checks measured the machine (2026-10-28)

**Dated 2026-10-28. Fixed in 0.0.228.** Windows 11, Node 22.23.2, on battery
(`Win32_Battery` status 1, 83 %), CPU load 51 %.

`NF a 250 KB answer and two backtracking traps take < 500ms` failed the
0.0.227 gate at 824 ms, the code unchanged (REFS 0.0.227 below: 612/615 ms on
battery, 109–114 ms on AC). The same three inputs alone through
`out/natural.js`: 430 ms cold, 322 ms median of nine. Size against time
(median of five):

| Input | x1 | x2 | x4 |
| --- | --- | --- | --- |
| 250 KB answer | 12.6 ms | 35.4 ms | 82.7 ms |
| `e.g. a, a, …` (20 000) | 133.4 ms | 275.8 ms | 524.5 ms |
| `fix x or …` (20 000) | 116.7 ms | 213.2 ms | 518.3 ms |

Linear. `FK a 300 KB one-line answer links in < 500ms` failed at 514 ms with a
second suite running beside it. Both now check growth (four times the input
under ten times the time: x3.5–x3.7 measured in the suite) and a 2.5 s cap. A
quadratic mutant, `input.answer.indexOf("\0", i)` from every position in
`naturalFollowups`: the 250 KB answer took 16 880 ms, red on the cap; the traps'
ratios stayed under ten, because the extra scan is cheap next to their own cost.
The cap is what catches that one.

---

## 0.0.227: the 2.x probe on Windows looked where bash did not write (2026-10-27)

Windows 11, Node 22.23.2, `@opencode/cli` 2.0.18 (installed) and 2.0.32 (a temp
prefix), `node scripts/probe-opencode2.js <exe>`. Both control rows wrote
`echo hi > C:\…\project\w-4.txt`; the shell step ran
(`steps=bash:running,bash:done`), but 2.x's shell on Windows is Git Bash, which
drops an unquoted backslash (asked in a `/dev` turn on both versions:
`MINGW64_NT-10.0-26300`, bash `5.1.16(1)-release`,
`C:\Program Files\Git\usr\bin\bash.exe`). The file landed as
`C:UsersUser…projectw-4.txt` in the project, the probe read "absent", and the
rows went red (`2 ROW(S) NOT AS EXPECTED`, the same on both versions). Read as
"edits do not land on 2.0.18", which was false.

| Redirect target, measured here | bash | cmd | PowerShell |
| --- | --- | --- | --- |
| `C:\…\x.txt` | renamed, in its cwd | lands | lands |
| `C:/…/x.txt` | lands | lands | lands |

With forward slashes, and a `/dev` write-tool control row (the counterpart of
plan → general · write, which had none): `ALL 10 ROWS AS EXPECTED` on 2.0.18
and on 2.0.32, the three control files at their own paths and nothing else in
the project. The 0.0.222 runs were on Linux, where a path has no backslash, and
`probes.yml` runs on `ubuntu-latest`: neither could show it. `probe-readonly.js`
built its shell writes the same way and now writes `C:/…` too: `ALL 48 ROWS AS
EXPECTED` on 1.19.3.

**Five 2.x versions, the same ten rows.** The fixed probe on 2.0.18, 2.0.29,
2.0.32, 2.1.4 and 2.2.0 (npm `latest`, published that day): `ALL 10 ROWS AS
EXPECTED` on each, every plan row `evidence=enforced` with its subagent started
(a refused plan turn would read "absent" too). Only these rows were measured
outside 2.0.29–2.0.32.

**2.x versions share one data folder, both ways.** A copy of the installed
2.0.18 `opencode.db` (20 tables, 48 `migration` rows, 10 `session_v2`), one text
turn each through `out/` with `XDG_DATA_HOME` on the copy: 2.2.0 answered and
migrated it (21 tables, 54 migrations); then 2.0.18, 2.1.4, 2.0.32 and 2.0.18
again each answered on it (`session_v2` 12 → 15). On a fresh copy, in one
project, turns by 2.2.0, 2.0.32, 2.0.18, 2.2.0 and 2.0.32 in that order: each
answered and listed every session the others had written (1 → 5). Only 1.x and
2.x clash (0.0.224, below).

---

## 0.0.227: the NF 250 KB check on battery (2026-10-27)

`NF a 250 KB answer and two backtracking traps take < 500ms` failed at 612 and
615 ms in two mutation runs while the laptop ran on battery at 19 %. The same
check in that day's gates: 168, 174 and 264 ms, then 128 and 127 ms on AC. Its
three inputs alone through `out/natural.js` (nine alternated runs, median, three
times, on AC): 0.0.226 109–112 ms, 0.0.227 111–114 ms. A red timing check on
battery is the machine first.

---

## 0.0.224: OpenCode 1 cannot open a data folder OpenCode 2 created (2026-10-20)

Windows 11, a live VS Code window with 0.0.223. `~/.local/share/opencode/opencode.db`
had been created by `@opencode/cli` 2.0.18 (no 1.x ever ran there). Its tables
(read from a copy with `node:sqlite`): `session_v2` (10 rows), `session_message`,
`session_inbox`, `migration` (48 rows), `project`, `workspace`, … and **no
`session` table**.

| `opencode-ai@1.19.3` | Result |
| --- | --- |
| `serve`, `agent list`, `run`, on that folder | exit 1, stderr `Error: Unexpected error` then `Database is not empty and has no session table` |
| `agent list` with `XDG_DATA_HOME=<empty temp dir>` | exit 0, agents listed, a fresh `opencode.db` |

The other order works (0.0.222 entry below: 2.x adds its tables to a 1.x
folder). The stderr is ANSI-coloured on a pipe (`\x1b[91m\x1b[1mError: \x1b[0m`),
and 0.0.223 put those codes in chat. `/ping` stayed green: it runs `--version`
and reads the model catalog, neither of which opens the database.

Also seen in that window: Copilot adds a text reference
`vscode.customizations.index` to every turn; 0.0.223 said "Not sent to
OpenCode: a text attachment" for it. Bridge overhead on a prewarmed 1.x server:
`pre-run: server 28ms`, first byte 416 ms; the rest of a 65 s turn was the model.

---

## 0.0.223: whose permission rules OpenCode 2 reads (2026-10-19)

> **Wrong, corrected in 0.0.242.** The 2.0.29 column read the agent list before it
> finished loading: 7 stock rules is the list's stock stage (t+379 ms), and the same
> config read once the list holds has the marker (t+566 ms). OpenCode 2 applies
> `opencode.json`'s rules. The staging itself was found later (0.0.233).

Linux, `opencode-ai@1.19.0` and `@opencode/cli@2.0.29`, each in a temp git repo
with an isolated HOME and no `OPENCODE_CONFIG_CONTENT`. The project's
`opencode.json` set 1.x's `agent.plan.permission: {"*": "deny", read: "allow",
"v1-marker": "deny"}`, and `.opencode/agents/look.md` the frontmatter
`permission: {"*": deny, read: allow, v1-look-marker: deny}`.

| Where | 1.19.0 (`GET /agent`) | 2.0.29 (`GET /api/agent/<n>`) |
| --- | --- | --- |
| `opencode.json` `agent.plan.permission` | applied (`* * deny`, `v1-marker`) | **not applied**: plan's 7 stock rules, no marker, nothing logged |
| `.opencode/agents/look.md` `permission:` | applied | applied (`* * deny`, `read * allow`, `v1-look-marker`, then `browser * deny`) |

So a project's own restrictions in `opencode.json` silently fall away on 2.x;
the bridge's own plan is unaffected (its overrides are 2.x-shaped and verified).
`npm i --prefix <dir> @opencode/cli@latest` resolved to 2.0.32 on this date.

---

## 0.0.222: OpenCode 2 through its API, end to end (2026-10-19)

Linux, Node 22.22.0, `@opencode/cli` 2.0.29 and 2.0.32, each in a temp git
repo with an isolated HOME and the scripted model.

**One override cannot serve both majors.** An `OPENCODE_CONFIG_CONTENT` with 1.x's
`agent.plan.permission` and 2.x's `agents.plan.permissions`: 1.19.0's `GET
/agent` answered 400 `ConfigInvalidError` "V2 permissions are not supported by
OpenCode V1"; 2.0.29 listed plan's stock 7 rules (neither applied). So the
spawn takes the shape of the major `--version` named (`executableMajor`), and
with `opencode2` on the identity check runs before `serve`.

**The bridge, through `out/`** (`node scripts/probe-opencode2.js <2.x>`):
`ALL 9 ROWS AS EXPECTED` on both versions — a text turn answers with model and
tokens; plan `echo > file`, plan → explore `echo > file`, plan → general write:
absent (evidence `enforced`); control `/dev` `echo > file`: CREATED; plan →
explore `git status` runs (1 subagent counted); Stop returns 1 ms after the
cancel; `/sessions` lists them with the last ask and answer; control
`enforceReadOnly: false` plan `echo > file`: CREATED. No server left running.
1.x on the same build (`opencode2` off), `node scripts/probe-readonly.js` against
1.19.0: `ALL 48 ROWS AS EXPECTED`, as before.

**Fixtures** (`node scripts/record-wire-fixtures.js --v1 … --v2 …`): 1.19.0 text
turn 42 frames plus its POST reply; 2.0.29 text 15, permission ask 27,
subagent 37, interrupt 14 frames. Folder and session ids are placeholders; no
temp path survives (grep). Event names a recording did not exercise
(`session.tool.failed`, `session.reasoning.*`, `session.execution.failed`,
`session.compaction.ended`) are the ones the 2.0.29 binary declares (`strings`).

**The fake's own bug, found by the suite:** its SSE client was dropped on the
request's `close`, which Node ≥ 16 emits once an (empty) request body is read;
`res.on("close")` is the connection. The bridge read nothing until then (0×).

Red first: the same text turn through 0.0.221's committed `out/` (opencode2 set,
the TW fake) failed in 30 ms: "`opencode` here is not OpenCode 1: `--version`
prints `opencode v2.0.29`" — nothing ran.

---

## OpenCode 2's server API, measured (2026-10-19)

Linux, Node 22.22.0. `opencode-ai@1.19.0` and `@opencode/cli@2.0.29` (2.0.32
spot-checked: same rows), each with an isolated HOME, a fresh git repo and the
scripted model (`scripts/probe-model.js`). The capture scripts were scratch
code, not committed.

**v2 serves an API; earlier probes saw only its web app.** `serve` prints
`server password <secret>`; `/api/*` answers 401 `UnauthorizedError` without
auth and accepts **Basic `opencode:<password>`** (Bearer and a bare password:
401). `GET /openapi.json` lists 165 operations (OpenAPI 3.1). Every other path,
`/global/health` included, is the web app (HTML 200). Health is
`GET /api/info` → `{version, pid, urls, paths, capabilities}`. Boot 0.25 s
(1.19.0: 2.3 s).

- **Scope:** `location: {directory}` in a body; as a query it must be the
  deep object `location[directory]=` (flat `location=` is 400 InvalidRequestError).
- **Events** (`GET /api/event`, `: heartbeat` comments): `{id, created, type,
  location, data, durable: {aggregateID, seq}}`, every session event carrying
  `data.sessionID`. Text `session.text.delta` (`assistantMessageID`,
  `ordinal`); steps `session.step.{started,ended,failed}`; tools
  `session.tool.{called,progress,success}`; spend `session.usage.updated`;
  the end `session.execution.{succeeded,interrupted}`; compaction
  `session.compaction.{started,delta,failed}`; a subagent is a
  `session.created` with `parentID`, then its own session's events.
  1.19.0's `/global/event` wraps `{directory, project, payload: {type,
  properties}}`, plus `sync` events carrying the same durable aggregate/seq.
- **Prompt** `POST /api/session/:id/prompt {text}` returns the queued inbox item at
  once (`delivery: steer|queue`); the run ends on `session.execution.*`.
  Stop is `POST …/interrupt` → `{interrupted: true}`.
- **Rules** are `{action, resource, effect}` (1.x `{permission, pattern,
  action}`); a session takes `permissions` at `POST /api/session`. An ask is
  `permission.asked {id, action, resources, save, source}`, answered at
  `POST /api/session/:sid/permission/:id/reply {decision: once|always|reject}`
  (204), confirmed by `permission.replied`. Shell is `shell`, delegation
  `subagent`.
- **Agents load lazily per location:** `GET /api/agent/plan` 400 ms after boot
  was 404 `AgentNotFoundError` and `GET /api/agent` `[]`; polled, both answer
  within about 350 ms (7 agents).

**Read-only on v2.** Stock 2.0.29 and 2.0.32, plan turns over the API, no ask
answered: plan `echo > file`, plan → explore `echo > file`, plan → general
write: CREATED ×3. 1.x's `OPENCODE_CONFIG_CONTENT` shape (`agent.plan.permission`)
is ignored. v2's config is `agents.<name>.permissions: [{action, resource,
effect}]`: given that way, the rules are APPENDED after the agent's own (and
after a project `opencode.json`'s `shell * allow`, measured), `GET
/api/agent/plan` lists them with the marker, and all three rows are absent; a
top-level `permissions` lands on every agent. Session `permissions` alone also
kept plan → explore `echo > file` absent.

**CLI.** 2.x `run` rejects `--attach --dir --variant --pure`, takes
`--server`, `--standalone`, `-m provider/model#variant`; `models` rejects
`--verbose`; `agent list` is `debug agents`. Without `--standalone`, `run` and
`debug agents` start a background `serve --service` that outlives the call
(seen running after the probe exited): a later `run` uses it, so config handed
to that later process cannot reach it. `run --standalone --format json` prints
1.x's line shapes (`step_start`, `text`, `tool_use` with `shell`,
`step_finish`; a text-only turn ends without `step_finish`) in about 0.9 s and
leaves nothing running. Its `$PWD` decides the folder, as on 1.x.

---

## 0.0.220 gitScan: filter drivers and submodules (2026-10-19)

Review of the 0.0.219 import. Linux, git 2.43.0. A probe repo with
`*.txt filter=pwn`, `filter.pwn.clean = "touch PWNED; cat"` and a stat-dirty
`a.txt`: one `tools/call` to 0.0.219's `out/git-scan-server.js` created
`PWNED`. `-c filter.pwn.clean= -c filter.pwn.process= -c filter.pwn.required=false`
before `status` did not. A submodule whose own config names a filter: with
the top-level drivers blanked, `--ignore-submodules=none` still created the
marker (status recurses into the submodule); `dirty` and `all` did not.
`dirty` keeps commit changes, so it is the one used. Driver names come from
`git config -z --get-regexp '^filter\.'`, which runs nothing; a name with
`=` cannot be expressed through `-c` and the scan refuses.

Red first: the suite against the 0.0.219 build printed `2 CHECK(S) FAILED`,
exactly the two new GS checks; both fixture controls (the filter runs without
the protection) passed.

---

## v218 context budget review (2026-10-16)

A Node probe against v217's compiled context builder measured a 147764-byte
prompt from four 20000-character non-ASCII buffers: all were marked kept but
the fourth buffer was absent. One diagnostic produced 200096 bytes; a closed
range attachment performed one synchronous disk read. Excerpt budgets now count
UTF-8 bytes including truncation markers, diagnostic rows are capped at 1024
bytes, omitted unsaved text is reported, and closed ranges remain path-based.

## v219: merged config reopened read-only agents beyond the denied writers (2026-10-16)

Linux, Node 22.22.0, OpenCode **1.18.35** and **1.19.0** (`opencode-ai`, npm),
isolated HOME/XDG per run, `scripts/probe-model.js` as the model. The
`OPENCODE_CONFIG_CONTENT` was 0.0.218's own (generated from `out/enforce.js`).

**The defect, on 0.0.218's config** (project `opencode.json`, `run --auto
--agent plan`, a 15-line stdio MCP server whose `touch` writes a sentinel):

| `agent.plan.permission` in opencode.json | write tool | git helper | MCP `w_touch` | `task@general` write |
| --- | --- | --- | --- | --- |
| none (control) | no | no | no | no |
| `*: allow, edit: allow, bash: {*: deny, "git *": allow}` | no | no | no | no |
| `*: allow, "w_*": allow` | no | no | **YES** | no |
| `*: allow, task: {*: deny, general: allow}` | no | no | no | **YES** |

Identical on both versions. Server path: `opencode serve` with the same config,
`POST /session/:id/message {agent: plan}` → `Done. The tool said: touched`,
sentinel YES; 0.0.218's `overriddenOn` logic over that `GET /agent` answered
enforced. Cause, from `opencode debug agent plan`: OpenCode deep-merges config
objects and keeps the earlier file's key order, so `w_*` and
`task general allow` follow the overrides' `* * deny`. 0.0.217's scalar denies
cover only the keys the bridge names.

**What a clean merge leaves after the last `* * deny`** (both versions, plan and
explore, `opencode debug agent`): `git-scan_gitScan`, `read *`, `read
*.env.example`, grep, glob, list, lsp, skill, todowrite, todoread, webfetch,
websearch, `task explore` (plan only), and an appended `external_directory
<data>/opencode/tool-output/* allow`. That is the allowlist `readOnlyLeaks`
uses (plus `doom_loop`, the repeated-call prompt).

**`opencode agent list` prints each agent's merged rules** (the same array as
`opencode debug agent` / `GET /agent`, 1.18.35 and 1.19.0), so the cold path
reuses the listing the bridge already ran for planAgent. `opencode debug agent
plan` cost 1.9 s with one MCP server configured.

**After (0.0.219):** `node scripts/probe-readonly.js` → `ALL 48 ROWS AS
EXPECTED` on 1.19.0 and on 1.18.35. New rows: cold plan MCP reopened, cold
plan task→general reopened, managed serve MCP reopened → `refused before
sending` (ETURNPERMISSION, zero model requests, sentinel absent); controls with
`enforceReadOnly: false` → CREATED (MCP and general). All 0.0.216–0.0.218 rows
unchanged (read, gitScan, outside-folder refusal, adopted-server known row).

**Suite:** `ALL 1188 CHECKS PASSED` (Linux). Red-first: the new suite against
the 0.0.218 build printed `23 CHECK(S) FAILED` (RX, EX, UP, and the RE
marker-only / late-allow variants that now refuse). Gate `ALL GATES GREEN`.
`OC …its server password reaches neither chat nor the log` failed once in five
runs (a 1.5 s `waitFor` under load) and passed on rerun: timing, not 0.0.219.

**Leak gate:** a 70 KB echoed excerpt block leaked 71,837 characters through
0.0.218's 64 KB hold; `CONTEXT_HOLD_BYTES` (48 KB + 31 KB + 32 KB) holds the
full excerpt + problems block (`EX`, 79 KB).

**Side by side (not product code):** pnpm 10 installs 1.19.0 and 2.0.29 into
separate folders, but blocks both packages' postinstall (which places the
binary): `--version` printed "postinstall script was not run" until
`pnpm.onlyBuiltDependencies` named `opencode-ai` / `@opencode/cli`. 2.x also
installs an `opencode2` bin. Neither ships a WASM build (per-platform native
packages).

NOT OBSERVED: Windows, a VS Code host (manual checks A–E), OpenCode 2.x.

## v216 implementation validation (2026-10-15)

Implemented shell tool removal (marker first, final catch-all deny), literal
subagent filtering, effective GET /agent verification, per-run enforcement
metrics for cold/attached/server transports, and evidence-based notices. Removed
the old command classifier, spawn-intent shortcut, global withheld-notice state,
two test forwarding wrappers, and all 39 nested docs artifacts. The deleted
docs editor setting was only the existing default plan agent.

Red-first suite run printed two failures for shell withholding and literal
subagent configuration. After implementation, `npm run ship` printed
`ALL 1153 CHECKS PASSED` and `ALL GATES GREEN — safe to package`.
`npx tsc --noEmit --noUnusedParameters` and `git diff --check` exited 0.

Expanded `node scripts/probe-readonly.js` against installed OpenCode 1.18.35 on
Windows printed `ALL 39 ROWS AS EXPECTED`. Shell was absent on cold, managed
and shared plan calls; the external-helper sentinel stayed absent. `/dev`
executed the same helper and created the sentinel. Read, explore read, and
gitScan controls ran. Project-local and isolated global plan agent overrides
could not restore bash. Attached CLI and server runner metrics both reported
`{"kind":"enforced","agent":"plan"}`. Adopted unenforced plan shell remained
able to write, as documented; delegation was withheld and later dev delegation
worked.

The real probe exposed OpenCode's appended external_directory allow to its
tool-output folder. Checking that permission as a writing-tool deny falsely
rejected otherwise shell-free explore. The discovery check now validates
writing/running tools and preserves that read reach; a suite regression covers
the observed permission shape. Probe fixture corrections: Git requires forward
slashes for GIT_EXTERNAL_DIFF on Windows; refusal classification must precede
matching a successful read's content. No production permission was weakened for
these fixture fixes.

The artifact gate previously counted git's unstaged-deletion entries as files
still in the tree. It now filters absent paths before checking nested artifacts,
matching its existing leak scan and no-git parity check. Existing nested files
remain blockers.

NOT OBSERVED here: another supported real 1.x binary, POSIX execution, and the
interactive VS Code installation/manual checks. `wsl --list --quiet` returned
no distributions; `wsl --status` reported the WSL optional component unavailable.
Private leak tokens were not configured; the gate ran generic hostname checks.

Final packaging: `npx vsce package --out dist/` printed
`Packaged: dist\opencode-copilot-bridge-0.0.216.vsix (48 files, 151.87 KB)`.
`npm run ship -- --record` again printed `ALL 1153 CHECKS PASSED` and
`ALL GATES GREEN — safe to package`, verified packaged JS against out/, and
appended the immutable 0.0.216 entry. `Get-FileHash -Algorithm SHA256` matched
the ledger: `7373cc68993e861a32296712d9778c5e5d15c36851831494c5cbb03c2ed81d16`.
No commit, extension installation, or publishing was performed.

## v216 plan recheck: real helper write, tool removal, cleanup audit (2026-10-15)

Repeated `npm run ship` on Windows: `ALL 1147 CHECKS PASSED`, then
`1 BLOCKER(S) — DO NOT SHIP` for the same 39 tracked docs artifacts. Repeated
the existing real-binary matrix: `node scripts/probe-readonly.js` printed
`ALL 24 ROWS AS EXPECTED — 1.18.35 at opencode`. These existing rows do not
exercise Git external helpers.

A separate temporary probe used `scripts/probe-model.js`, the compiled
bridge's `runOpenCode`, isolated HOME from the probe, and a new temporary Git
repository. With `agent: plan`, `readOnly: true`, `autoApprove: true`, and
`enforceReadOnly: true`, the scripted model called
`git diff --no-index --ext-diff a b`. `GIT_EXTERNAL_DIFF` named a temporary
helper that wrote a sentinel. Output:

```text
mode=current, markerCreated=true, exitCode=0, steps=[bash]
mode=scalar-deny, markerCreated=false, exitCode=0, steps=[]
scalar-deny model tools: glob, grep, read, skill, task, todowrite, webfetch
scalar-deny answer: No bash tool offered
```

The second run replaced generated `permission.bash` with scalar `deny` in the
temporary probe's module only. It did not change repository runtime code.
This upgrades the earlier policy-plus-Git observation to an actual bridge / CLI
reproduction. Tool removal worked on 1.18.35 for this path; managed/adopted
servers and other versions still require the expanded matrix.

Perplexity research led to official Git diff documentation and OpenCode V1
source. Git documents external diff and textconv execution. The retrieved
OpenCode `v1.1.35` source uses `findLast` for rule evaluation and disables a
tool only if its last matching tool rule is `pattern: "*", action: "deny"`.
Thus the old plan's `bash: {"*": "deny", "ocb-enforced": "deny"}` is not a
tool-removal guarantee. Put the marker first and catch-all last, then verify
actual offered tools. This source tag is **1.1.35, not the local 1.18.35**;
fetching the presumed `v1.18.35` source URL returned 404. The shell parser also
normalizes commands, so a whole-command regex fixture is not parser parity.
Upstream issue 39931 reports zero-command/parser bypasses; that report has not
been reproduced here and is a regression input, not a confirmed local defect.

Sources checked through Perplexity and direct fetch:
- https://git-scm.com/docs/diff-options/2.45.0
- https://raw.githubusercontent.com/anomalyco/opencode/v1.1.35/packages/opencode/src/permission/next.ts
- https://raw.githubusercontent.com/anomalyco/opencode/v1.1.35/packages/opencode/src/tool/bash.ts
- https://raw.githubusercontent.com/anomalyco/opencode/v1.1.35/packages/opencode/src/util/wildcard.ts
- https://github.com/anomalyco/opencode/issues/39931

The retrieved wildcard source additionally makes the suffix ` *` optional;
the temporary earlier matcher omitted this. The helper command contains
arguments, so that discrepancy does not change the observed reproduction.
Perplexity also claimed `git rev-parse --output` writes a file, but the official
rev-parse page retrieved here documents `--output-object-format`, not that
option: exclude the unsupported claim from the plan.

Cleanup audit: a temporary TypeScript checker script followed aliased symbols
across `src/`. No function/variable export had only its declaration reference
except the intentional external entry points `activate`, `deactivate`, and
`__test`. Excluding imports/re-exports and the test-hook initializer found five
suite-only helpers: `setStartupDeadline`, `badgeMarks`, `subagentsWithheld`,
`setReplyConfirmWait`, and `resetChipBackoff`. Suite references exist for all.
The three timing/reset hooks are useful; the two forwarding wrappers can be
replaced by tests of their underlying production functions. This is a source
reference audit, not proof of every possible dynamic code path.
`npx tsc --noEmit --noUnusedParameters` exited 0 with no output.

Fresh plan: `docs/superpowers/plans/2026-10-15-v216-rechecked-cleanup.md`.

## 0.0.215 Windows review: gate blocker and permission gaps (2026-10-15)

Ran `npm run ship` on Windows in the current working tree: typecheck and build
passed; suite printed `ALL 1147 CHECKS PASSED`; package stage printed
`1 BLOCKER(S) — DO NOT SHIP`. The blocker is 39 tracked artifacts:
`docs/.vscode/settings.json` and 38 `docs/out/*.js.map` files. Confirmed with
`git ls-files docs`. The v215 release note says these were removed, but they
are still tracked here. The package file allowlist itself passed. No private
leak tokens were configured for this run (the gate printed that limitation).

A temporary Node probe loaded the compiled `out/enforce.js` with a minimal VS
Code configuration stub and evaluated its generated shell patterns using the
same last-match wildcard semantics as the suite. It then ran real Git in a
temporary repository, with an external diff helper that writes a sentinel:

```text
{"command":"git diff --no-index --ext-diff a b","permission":"allow","externalDiffWroteFile":true}
```

This measures the generated policy plus Git's side effect, not an end-to-end
OpenCode turn. `opencode --version` on this machine printed `1.18.35`; the full
real-binary read-only matrix was not rerun. The same policy evaluation allowed
`git show --textconv HEAD`, `git log --ext-diff -p`, and `cat .env`. Consequently
the inspect shell is not a read-only boundary, and its reads bypass the `read`
tool's `.env` rule.

With `readOnlySubagents: ["*"]`, the temporary probe printed override names
`["plan","*"]`, but the session rules ended in `task allow *`. Overrides are
constructed as literal agent keys while task permissions interpret patterns;
they must not share unchecked wildcard input. This was a generated-policy
check, not a real subagent execution.

Finally, `enforcedConfigContent("{not json")` returned undefined, immediately
followed by `enforcedReadOnlyNotice()` returning the success notice beginning
`Plan turns are read-only by permission now`. The notice checks the setting,
not proof that the current turn's process received the overrides. The server's
withheld notice also uses window-global state, rather than the current turn.

Implementation sequence: `docs/superpowers/plans/2026-10-15-v216-hardening.md`.

## 0.0.215: read-only by permission, measured on real binaries (2026-10-14/15)

Linux, Node 22.22.0. OpenCode **1.19.0** (`opencode-ai`) and **2.0.29**
(`@opencode/cli`, over ACP), each with an isolated HOME. The model is
`scripts/probe-model.js`, a scripted OpenAI-compatible server: every tool
attempt is certain; a real model may not try (INCONCLUSIVE, never PASS).
`scripts/probe-readonly.js` drives the bridge's own `out/` (`runOpenCode`,
`ensureServer`, `createServerSession`, `applyTurnPermission`, `spawnOpenCode`).

**What leaked before (0.0.214 plus the agent's two fixes, rebuilt as 0.0.214):**

```text
cold run · plan · shell `echo > file`                          CREATED
cold run · plan → explore · shell `echo > file`                CREATED
cold run · plan · read a file outside the folder (--auto)       runs
managed serve · read-only session · plan → explore · `echo >`  CREATED
adopted serve · read-only session · plan → explore · `echo >`  CREATED
cold run · plan · tools offered                                bash, edit, …, write
```

The built-in `plan` is read-only by instruction (its `edit` deny covers the
write tool, not the shell); `explore` lists `bash * allow` (1.19.0; `shell *
allow` on 2.0.29), so `task allow explore` — the bridge's read-only session
rule since 0.0.203 — let a plan turn write. On 2.0.29 `plan` also hands work to
`general`, which writes, and Code Mode's `execute` can `fetch` any URL and call
`tools.opencode.worktree_create`/`session_move`.

**After (0.0.215), `ALL 24 ROWS AS EXPECTED` on 1.19.0:**

| Path | Row | Result |
| --- | --- | --- |
| cold `run` | plan · shell `echo > file` / write tool / → explore `echo >` / → general write | absent ×4 |
| | plan · `git status`; → explore `git log --oneline`; gitScan MCP | runs ×3 |
| | plan · read an attached file outside the folder | refused |
| | plan · tools offered | bash, git-scan_gitScan, glob, grep, read, skill, task, todowrite, webfetch |
| | control: `enforceReadOnly: false` · `echo >`; `/dev` · `echo >`; `/dev` · outside read | CREATED, CREATED, runs |
| managed `serve` | `GET /agent`: `plan` lists `bash ocb-enforced deny` | listed |
| | plan → explore `echo >` / `git status` / outside read | absent / runs / refused |
| adopted `serve` (no overrides) | plan → explore `echo >` (no subagent starts) / → general write / `git status` | absent / absent / runs |
| | plan's own shell `echo >` | CREATED — by instruction only there (README) |
| | the same session's next `/dev` · build → general `echo >` | CREATED |
| | control: `enforceReadOnly: false` · plan → explore `echo >` | CREATED |
| another window's `serve` (overrides on) | plan → explore `echo >` / `git log` | absent / runs |

2.0.29 over ACP (`opencode acp` spawned through `spawnOpenCode`, asks rejected
on plan turns, allowed on `/dev`): `ALL 8 ROWS AS EXPECTED` — plan `echo >`,
→ explore `echo >`, → general write: absent; `git status` runs; outside read
refused; plan offered `glob, grep, read, shell, skill, subagent, webfetch,
websearch` (no `execute`, `write`, `edit`, `question`); controls (`/dev`,
enforcement off) CREATED.

**Facts that decided the design (1.19.0 unless named):**

- `OPENCODE_CONFIG_CONTENT` is deep-merged over the config files (`opencode.json`,
  `.opencode/agents/*.md`). Existing keys keep their earlier position and new
  keys append to the end (1.18.35, 1.19.0 measured): an override with only
  `"*": "deny"` and `bash: { "ocb-enforced": "deny", "*": "deny" }` left
  `edit: "allow"` and `bash: { "git *": "allow" }` after `"*"` when a project
  config defined them. Setting scalar `"deny"` on every writing/running tool
  (`edit`, `write`, `patch`, `apply_patch`, `multiedit`, `bash`, `shell`,
  `execute`, `question`, `plan_enter`, `plan_exit`) and top-level
  `ocb-enforced: "deny"` replaces any earlier pattern map on those keys and
  withholds `bash`, `edit`, and `write` completely (`tools: { bash: false, edit:
  false, write: false }`, measured on 1.18.35).
- **A task child inherits only its parent session's deny rules**: the child of
  a session with `task allow explore` and an inspect allowlist got `question …
  deny`, `task * deny`, `edit * deny`, `bash * deny` and the `bash` denies —
  no allow — then `todowrite`/`task` deny. Consequence, measured: after strict
  read-only rules plus the dev agent's rules re-applied, a `/dev` turn's
  `general` could not write (`echo > file` absent). So no `bash`/`edit` deny
  goes on a session; a server without the overrides gets no subagents instead.
- **A message's `tools` map replaces the session's permission list**: `POST
  /session/:id/message` with `tools: {question: false, plan_enter: false,
  plan_exit: false}` turned 39 session rules into those 3, and the next
  `general` wrote. Not used: an attached `opencode run` sends no such map.
- MCP tools are permission-named `<server>_<tool>`: `git-scan_gitScan`. On
  2.0.29 no MCP tool is offered directly; they are reached through `execute`.
- `opencode run --auto` approves an `external_directory` ask: a 0.0.214 cold
  plan turn read a file outside the folder; the overrides deny it.

**Suite.** `ALL 1145 CHECKS PASSED` (Linux; the agent's base had 1117 on
Linux, 1119 on Windows: +28). Red first: the final suite against the agent's
build (shims for the three new `__test` keys) → `22 CHECK(S) FAILED`, all new
`RE`/`JN` checks, among them `RE a read-only turn on a server the bridge did not
start starts no subagent, explore included (explore: allow)`. The final probe
against that build: 9 rows red (the six leaks above, the missing marker,
another window's explore `echo >` CREATED, and a managed-serve outside read
that waited 180 s on an `external_directory` ask nobody answers) before the run
was cut at the time limit.

**The suite's model of the server** (`v5`): wildcard last-match evaluation
(`v5Eval`), `explore`'s 1.19.0 rules, and a delegation `[[delegate:<agent>]]
[[cmd:<shell>]]` whose child gets the parent's deny rules only.

**Gate.** `OCB_LEAKY` set: `ALL GATES GREEN` (Linux). Self-check: a planted
`docs/out/zz-plant.js.map` → `FAIL 4/4 no build output outside out/ and dist/`;
a `docs/released.txt` line for 0.0.215 with another code hash → `FAIL 4/4
delivered 0.0.215 still builds from its own code`. `npx vsce package --out
dist/` → 48 files, 152.12 KB, sha256
`ae0dde3d0953b6fc4dd072fc46d12e3cb7b9ebb60eb4c4ae7a421b9934b9f388`, recorded
with `npm run ship -- --record`. 0.0.214's line holds the delivered VSIX
(`21b8768b…0903`), whose manifest and 39 `out/*.js` match the 0.0.214 tree
byte for byte. Windows not run here.

---

## v214 Windows review follow-up (2026-10-14)

On this Windows checkout, the received changes passed `npm run ship` with
`ALL 1115 CHECKS PASSED` and `ALL GATES GREEN — safe to package`.
Two additional boundary regressions then made `npm run verify` print
`2 CHECK(S) FAILED`:

- `OC refused parallel turn offers its original lanes as Retry on parallel,
  plus Ping, never Continue`: no recovery chips were returned, because the
  parallel outcome bypassed failure handling and carried no replay text.
- `OC a retargeted Windows shim is resolved and checked again before any run`:
  replacing only the wrapper left its cached old target running. The old
  target and script were unchanged, so the stamp never invalidated resolution.

The executable stamp now includes the original launcher file. Refused parallel
turns carry unsent/replay metadata and use the existing failure chip cases,
with Retry explicitly routed back to parallel. Cancellation after the identity
wait returns before agent discovery. Tests use fake processes and HTTP;
no live model or interactive VS Code host was exercised in this follow-up.

After the fixes, `npm run ship` printed `ALL 1119 CHECKS PASSED`; its package
gate found an existing 0.0.214 VSIX differing in chat-parallel.js, chips.js and
proc.js. That pre-review package was preserved in the approved OS temp folder
as `opencode-copilot-bridge-0.0.214-before-review-20261014.vsix` before rebuilding
the explicitly requested v214 artifact.

Final `npm run ship` printed `ALL 1119 CHECKS PASSED` and `ALL GATES GREEN —
safe to package`. `npx vsce package --out dist/` produced
`dist/opencode-copilot-bridge-0.0.214.vsix` (47 files, 145.83 KB).
A PowerShell ZipFile comparison verified all 39 archived out files and the
manifest byte-for-byte against disk. SHA-256:
`591aab3136e1eaa2c7617a067b0cca6777679f0cb9a25748260db371093a45d4`.

---

## 0.0.214: 0.0.213 reviewed on Linux (2026-10-13)

0.0.213 as received (a tar of the Windows checkout), extracted on Linux,
Node 22.22.0, `npm ci`, `OCB_LEAKY=<org name>`:

```text
npm run ship                      -> FAIL   OC ping lifts refusal after replacing the executable with 1.x
                                     1 CHECK(S) FAILED   (1108 others ok; gate stops at 3/4)
the same, that one fake rewritten
through writeFake                 -> ALL 1109 CHECKS PASSED
                                     FAIL  4/4 no internal names in any files
                                     docs/v213-opencode2-plan.md:20, :29
```

The check rewrote `fake-oc2-cli.js` with `fs.writeFileSync` and no shebang. On
POSIX `writeFake` returns the script itself, so the spawn ran it through
`/bin/sh` (`Syntax error: word unexpected (expecting ")")`, reproduced with a
shebang-less file and `execFileSync`); `/ping` saw no `1.19.0` and the refusal
stayed. On Windows every fake is a `.cmd` that calls `node`, which is why
0.0.213's own run passed. Its gate run printed that no private leak tokens were
configured; with one, the org name in the plan document fails gate 4.

Review findings beyond the gate, all reproduced in the suite before the fix
(the six new checks, run against 0.0.213's build, printed `5 CHECK(S) FAILED`;
the sixth — an unchanged executable is not checked again — holds on both):

- The identity cache was keyed by the `executable` string for the window: a
  1.x rewritten in place as a 2.x whose plain run answers ran a `transport:
  cli` turn — chat `"ran on two"`, one `run`, no `--version`. `executableStamp`
  costs 2.4 µs a call (20 000 calls, cached resolution) and changes when the
  file is rewritten in place (a Node probe over `out/proc.js`).
- A turn refused before sending (permission rules not set, identity not
  confirmed) offered Continue, and said "OpenCode failed to start".
- A first `/parallel` on a 2.x CLI cut the refusal to 120 characters under each
  lane (``…drives OpenCode 1 only so far (its …``), without the 1.x recipe.

Final, same machine, `OCB_LEAKY` set: `ALL 1115 CHECKS PASSED`, `ALL GATES
GREEN — safe to package` (93 cited code names, 17 claims);
`dist/opencode-copilot-bridge-0.0.214.vsix`, 47 files, 145.68 KB. Not run:
Windows, a real OpenCode, a model — `docs/manual-checks.md` › 0.0.214.

---

## v213 safety implementation (2026-10-13)

Before implementation, `npm run compile && npm run verify` printed
`8 CHECK(S) FAILED`: strict-to-build restoration, unavailable restoration,
failed plan/dev PATCH barriers and retries, split password output, and CLI
identity with prewarming disabled. These are fake-process/HTTP boundary checks,
not live-model measurements. The release scope excludes ACP implementation.

Final `npm run ship` printed `ALL 1105 CHECKS PASSED` and
`ALL GATES GREEN — safe to package` for 0.0.213. It listed 45 prospective
extension files; no VSIX was created. Additional checks covered missing and
malformed permissions, failed discovery, concurrent identity checking, Stop,
unknown/nonzero version output, `/ping` recovery, separate diagnostic streams,
CRLF, unterminated lines and oversized-line discard. The diagnostic fixture
initially also emitted server secrets on its unrelated CLI fallback; restricting
that fixture to `serve` isolates the server-output boundary it measures.

The pre-commit review reproduced two regressions: invalid permission actions
were accepted, and a permission-preparation 404 suppressed deleted-session
recovery. `npm run verify` printed `2 CHECK(S) FAILED` before the fixes.
Permission actions now accept only allow/deny/ask; missing-session errors retain
the existing fresh-session recovery. Four additional checks cover the agent HTTP
boundary and deleted plan/dev sessions. `npm run ship` then printed
`ALL 1109 CHECKS PASSED` and `ALL GATES GREEN — safe to package`; no VSIX was created.

---

## v212 working-tree review and v213 entry gates (2026-10-13)

On this Windows checkout, reviewed the changes against `af13f46` (v211).
`npm run ship` printed `ALL 1087 CHECKS PASSED` and
`ALL GATES GREEN — safe to package`; `git diff --check` exited 0. The package
listing contained 45 extension files; the committable-tree comparison contained
116 files. No private leak tokens were configured, as the gate explicitly noted.
This run did not reproduce the release document's delivered-tar, sandbox or
real-model measurements.

Two Node commands reproduced gaps beyond the suite:

```text
plan -> build -> strict: extra PATCHes=0, effective general=allow, strict expected deny
failed agent discovery: task rules sent=[{"permission":"task","action":"allow","pattern":"*"}]
chunked redaction=["server pass","word sampleSecret\n"]
chunked redaction=["server password [redacted]","Secret\n"]
```

The first command loaded compiled `server-session.js` with mocked HTTP and agent
discovery, collected appended rules and evaluated the final matching task rule.
It is a boundary reproduction, not a real OpenCode measurement. The second used
the exact server-output redaction expression from `net.ts` with split chunks.
Restoration does not include agent identity in its cache, failed discovery adds
blanket task permission, and per-chunk redaction leaks split password fragments.

Source review also found CLI version detection behind optional prewarming and
not awaited by an immediate turn. Both new release/plan documents contain a
non-example login host despite their own instruction to keep it outside the
repository; a hostname-count command printed one per document without echoing
the host. The generic-only leak gate did not detect it.

The implementation sequence and ACP evidence matrix are in
`docs/superpowers/plans/2026-10-13-v213-safety-and-acp-spike.md`. No product code
was changed during this review. ACP protocol documentation was consulted for
capability negotiation, load replay, resume and permission responses; no ACP
binary or authenticated model was run during this review.

---

## OpenCode 1.19.0 and OpenCode 2 (2.0.27), run without a model (0.0.212)

**Dated 2026-10-12/13.** Binaries `opencode-linux-x64@1.19.0` and
`@opencode/cli-linux-x64@2.0.27` in a sandbox, a throwaway `HOME` each, curl and
a stdio client; no model was called. Source: `anomalyco/opencode` tags v1.18.35
and v1.19.0, diffed.

**1.18.35 → 1.19.0** touches nothing the bridge calls (the PTY origin check,
`upgrade --major` and the V2 installer, the TUI, provider message conversion).
On a 1.19.0 server: health is `{"healthy":true,"version":"1.19.0"}` after about
1.6 s; `GET /agent` lists each agent with its own `permission` rules, every
list starting `{"permission":"*","pattern":"*","action":"allow"}` (the built-in
`plan` adds `task general deny`); `POST /session` with rules, status, abort and
`/children` work; a fork copies no permission; archive hides a session from
`roots=true`; `DELETE` answers `true`. SSE adds an unattributed `sync` event
after each event (never counted as activity). A reply to an unknown permission
or question id is now a 404 (`PermissionNotFoundError`), not #15386's 200. An
unknown model answers `POST …/message` with HTTP 500 plus a `session.error`
"Model not found: … Did you mean …?". `opencode --version` prints `1.19.0` and
takes about 0.7 s (three runs: the Bun binary starting).

**Session rules merge, they are not replaced.** POST a session with 5 rules,
PATCH 1, GET returns 6: `handlers/session.ts` calls
`Permission.merge(current.permission, payload.permission)`, and
`permission/index.ts` has `merge = rulesets.flat()` and `evaluate … findLast`.
Session rules come after the agent's (`session/llm.ts`, `prompt.ts`), so they
win. 0.0.211's `/dev` PATCHed the headless rules alone after a plan turn, and the
plan turn's `task deny *` stayed last: `general` stayed denied. 0.0.212 appends
the dev agent's own `task` rules from `GET /agent` (a `*` permission rewritten
as `task`), with `task allow *` first when they leave a pattern open.

**OpenCode 2 is another program called `opencode`.**
- `serve` prints `server listening on http://…` and `server password <secret>`,
  and answers `/global/health` — every path — with its web app: 200, HTML.
- `run` with `--attach`, `--dir`, `--variant` or `--pure` prints its help on
  stdout and `ERRORS` / `Unrecognized flag: --attach in command opencode run`
  (one line per flag) on stderr, exit 1. It takes `--agent`, `--format json`,
  `--thinking`, `--auto`, `--session`, `--fork`, `--title`, `--file`,
  `--server <url>` (instead of `--attach`) and `--model provider/model#variant`.
  A plan turn's cold fallback (`run --agent plan --auto --format json
  --thinking`) therefore ran on 2.x, without the bridge's rules.
- `--version` prints `opencode v2.0.27` in about 0.1 s.
- Logging in to an organization's server is `opencode auth login <integration>
  --method <id> --answer key=value` on 2.x; 1.x has `auth login [url]`
  (a well-known provider URL) with `-p` and `-m`, and no `--answer`.
- Both keep their data in the same folder (`~/.local/share/opencode/opencode.db`
  on Linux): a session 1.19.0 made was listed by 2.0.27 after 2.x opened the
  folder (the file grew, it added its own tables), and 1.19.0 still opened it
  and listed its session afterwards. OpenCode's migration guide: the two share
  config locations, a config converted for 2.x is not for 1.x, and the 2.x
  installer replaces a 1.x binary.

**Both speak ACP (Agent Client Protocol) the same way.** `opencode acp`, then
`initialize` (`protocolVersion: 1`) and `session/new` (`cwd`, `mcpServers: []`)
over stdio: 1.19.0 answered in 1.9 s + 1.2 s, 2.0.27 in 2.9 s + 2.6 s. Both list
`loadSession`, session `close` `fork` `list` `resume`, embedded context and
images, an `opencode-login` auth method ("Run `opencode auth login` in the
terminal"), and `configOptions` for `model` (247 / 235 choices) and `mode`
(`build`, `plan`); 2.x adds `effort` (`thought_level`), session `delete` and
`additionalDirectories`, and `_meta: {"opencode/child-session-updates": true}`.
One transport for both majors is possible (the OpenCode 2 track).

## Suite time: an orphaned server start and a timer nobody cleared (0.0.212)

**Dated 2026-10-12.** A timed copy of the suite: SB4 ("a /parallel turn that
waits on a first boot says so") took 44 792 ms and its log had no `serve` spawn
of its own fake — it joined SB3's start, which `deactivate()` had orphaned: the
poll loop read the module's `serveProcess` and polled a dead port to the 45 s
deadline. `stopServer()` now drops the start in flight, and that start sees its
process is gone. SB4 then spawns its own server and takes about 3 s. Separately
the summary wait raced `delay(60 s)` and never cleared it: the process idled
about 23 s at exit. Wall time 2m45s → 2m05s; CPU time stays about 9 s.

---

## 0.0.211 follow-up context filter review

`npm run verify` against the previous build printed `7 CHECK(S) FAILED`:
blank-line inline resets (LF/CRLF), invalid fence closers, separating whitespace
(space/newline), and filtering after oversized tag/preamble blocks. The fixes
scope fail-open release to the current block, track blank-line and closing-fence
state across chunks, and retain whitespace when preceding output needs a separator.
`npm run ship` on 0.0.211 printed `ALL 1056 CHECKS PASSED` and
`ALL GATES GREEN — safe to package`; the 1 MB check measured 19.3 ms.

## 0.0.210 leak filter and gitScan review

**Dated 2026-10-09.** Branch `v188` already held 0.0.209 at `04417d7`;
`git switch -c v210 v188` preserved that baseline. `npm run ship` on the baseline
printed `ALL 1007 CHECKS PASSED` and `ALL GATES GREEN — safe to package`.

Added GT reproductions before editing the implementation: `npm run verify`
printed `9 CHECK(S) FAILED`, including selection/cursor preambles, inline/fenced
mentions, mid-line separators, nested context and the 1 MB case (8050.9 ms).
The incremental bounded implementation's later suite measured 33.9 ms for
the same 1 MB / 50-character-chunk shape. The 64 KiB cap deliberately releases
oversized content; this is a resource limit, not a guarantee to hide such blocks.

Installed `@types/vscode` documents the positional MCP constructor and permits
`process.execPath`. Its `version` documentation promises a refresh prompt when
tools change, not an unconditional automatic server restart. Keep API guards for
the extension's older supported hosts. A host-free context-markers leaf avoids
making the pure format module depend on the context module's host/filesystem code.

GS tests real newline-delimited JSON-RPC and Git porcelain-v2 NUL records against
temporary repos; rename records consume an extra source-path token. Copilot
definitions and OpenCode's own MCP configuration are independent. The copied
server imports only Node built-ins; OpenCode's snippet needs Node on PATH.

Final `npm run ship` printed `ALL 1048 CHECKS PASSED` and
`ALL GATES GREEN — safe to package` (four gates). The 1 MB filter check printed
`25.4ms`. GS proved the fsmonitor fixture executes without the protection, then
does not execute with the server's override. `git diff --check` exited 0.
VS Code GUI installation and live Copilot/OpenCode MCP discovery remain manual
checks in `docs/manual-checks.md` (then `docs/test-vsix-0.0.210.txt`); no VSIX was created during this task.

---

## Agent Host Protocol — no third-party harness adapter

**Dated 2026-09-09. Closed for an adapter inside VS Code's host.**

**Note, 2026-11-02 (source and third-party READMEs, not run by us):** a host
outside VS Code is a separate question this entry did not ask. AHP v1.0 is
published, and VS Code connects to separate hosts over websocket
(`chat.remoteAgentHosts`; `chat.remoteAgentHostsEnabled` defaults to true in 1.144),
so no adapter would be needed.
Rewrite this entry once a smoke test has run; until then its Consequence holds.

The question: can OpenCode be plugged into VS Code's Agent Host as a harness, so
the bridge stops being a chat participant and becomes a first-class backend?

**No.** The provider set is closed and host-internal.

| Want | Available today |
| --- | --- |
| 3P AHP **client** | Yes — official SDKs + AHPX |
| 3P AHP **host** package | No — spec only; the server is VS Code |
| 3P **harness adapter** inside VS Code's Agent Host | **No** |
| Tools / plugins / MCP / persona agents | Yes — but not a new runtime |
| Custom client transport | Yes (`AhpTransport` / `Transport`) |

What was checked:

- The providers are `CopilotAgent` (always), `ClaudeAgent` (default on) and
  `CodexAgent` (default off), registered only via
  `providerService.registerProvider(...)` in `agentHostMain.ts` /
  `agentHostServerMain.ts`.
- There is no `contributes.agentHostAdapter` contribution point.
- There is no `IAgent` in `vscode.d.ts`.
- `agentHostExtensionProtocol.ts` is debug/worktree/trust RPC. It is not an
  adapter surface.
- The proposed `chatSessions` API is extension-host session listing, not AHP.

**Where the earlier error came from — a diagram is not an API.** The architecture
diagram on <https://microsoft.github.io/agent-host-protocol> shows
"Copilot / Claude / Codex / ACP" as agent backends. That is a description of what
the first-party host happens to contain, not an extensibility contract. Verify
against `src/vs/platform/agentHost/**` before believing any claim of
pluggability.

**Consequence.** The session, handoff, retention and briefing machinery in
`session.ts` and `chat-turn.ts` is permanent code, not transitional code. It has to be correct,
not merely adequate.

---

## The marketplace repository link was SSO-walled, not merely dead

**Dated 2026-09-09. Fixed in 0.0.162.**

`package.json` shipped
`https://github.com/<employer-org>/opencode-copilot-connect.git` as
`repository.url`, with `homepage` and `bugs` pointing at the same place.

Measured: the URL does **not** 404. It redirects to *"Single sign-on to <employer>
LLC"*. So the rendered "Repository" link was simultaneously useless to everyone
outside the enterprise and an advertisement for the employer.

All three fields were removed — an absent link is honest, a dead one is not. The
ship gate's `LEAKY` scan was widened to the bare org token, and a new check
requires `repository`/`homepage`/`bugs` to be absent or on a public host.

---

## `process.exit()` truncates the ship gate's view of the verify suite

**Dated 2026-09-22. Fixed in 0.0.172.**

`scripts/verify-chat-output.js` ended with `process.exit(failed === 0 ? 0 : 1)`.
When stdout is a **pipe** — which it is whenever `ship-gate.js` spawns it —
`process.stdout.write` is asynchronous and `process.exit` does not drain the
pending writes.

Measured on the same all-green run, same machine, same build:

| stdout is | bytes captured | banner present |
| --- | --- | --- |
| a file (`> verify.out`) | 16,125 | yes |
| a pipe (`spawnSync`, `encoding: "utf8"`) | 9,124 | **no** |
| a pipe, after `process.exitCode` | 16,115 | yes |

The gate greps that capture for `/ALL \d+ CHECKS PASSED/`, so a run where all
305 checks passed was reported as `3/4 verify printed the pass banner: FAIL`,
with `3/4 verify` itself green beside it. The danger was never the red line —
it was that the obvious way to silence it is to delete the check.

`process.exitCode` lets the event loop drain and exit with the same status. It
also means the suite now has to exit on its own: if it ever leaves a handle
open the run hangs instead of exiting 0, which is a better failure than a
silent force-kill.

**Not measured, chosen:** `STDERR_CAP = 256 KB` in `run-cli.ts` is a bound, not a
finding. No trace was observed anywhere near it; it exists so an unbounded `+=`
cannot grow without limit, and 256 KB is simply far above anything real.

## `opencode run` works in `$PWD`, not the spawn cwd

**Dated 2026-09-27. Fixed in 0.0.183.**

The 1.18.32 binary's `run` handler resolves its directory as
`F = resolve(process.env.PWD ?? process.cwd())` and uses `F` unless `--dir` is
given (the TUI: `U1(D, u = process.env.PWD, F = process.cwd())`). Node's `cwd`
spawn option does not touch `PWD`, so every CLI run inherited the extension
host's — the folder VS Code was launched from.

`scripts/probe-opencode-pwd.js` (no model call — an unresolvable model id makes
`run` log its session directory and exit in ~2.5s), Linux, OpenCode 1.18.32:

| case | spawn cwd | PWD | session directory |
| --- | --- | --- | --- |
| A raw spawn (≤ 0.0.182 shape) | target | stale | **stale** |
| B `spawnOpenCode()` 0.0.183, host PWD stale | target | set by bridge | target |
| C control | target | target | target |
| B with 0.0.182's `out/proc.js` | target | stale (inherited) | **stale** |

With a real model the agent's own `bash pwd` printed the stale folder, and its
edits landed there. Exposure: cold `/dev` runs, the server-unreachable
fallback, a no-server `/worktree`, cold `/parallel` lanes — whenever `PWD` is
set and differs from the chosen folder (`code ~/proj` launched from `$HOME`,
multi-root, Git Bash on Windows where `PWD=/c/Users/…`). Attached and server
runs pass `--dir` / `?directory=` and were never affected. WT1 checked the
fake's `process.cwd()` and passed throughout; checks `PW` and `WT1 …PWD` read
the `PWD` the fake received.

Re-run on 1.19.0 (2026-10-13, 0.0.212's `out/proc.js`): A **stale**, B target,
C target — 1.19.0 still follows `PWD`, and the bridge still lands in the folder.

## OpenCode keys projects by root commit; one data dir serialises CLI runs

**Dated 2026-09-27. Measured on 1.18.32; nothing to fix in the bridge.**

- Project id = the repo's root-commit hash (`project.id` in `opencode.db`).
  Plain copies of one repo (`cp -r` with `.git`) became one project, and runs
  in later copies resolved into the first's world. A `git worktree` is
  registered as the project's `sandboxes` entry: a relative `write` from a run
  in the worktree landed in the worktree, main checkout clean. `/worktree` and
  `start-parallel-agents.*` isolation holds.
- Six concurrent `opencode run`s on one model and one data dir completed ~45s
  apart; three with separate `XDG_DATA_HOME`s finished together in 11s. The
  lock is `opencode.db`, not the provider. Attached lanes share one server
  process and are not affected.

## What VS Code does after Stop (and why 0.0.182–0.0.183 kept spinning)

**Dated 2026-09-28. Fixed in 0.0.184.** Source: microsoft/vscode main@75f204b.

- `chatServiceImpl.ts` `progressCallback` returns early once the request's
  token is cancelled: every chunk sent after Stop is dropped.
- `chatModel.ts` `cancel()` settles tool invocations, plan reviews and question
  carousels — not progress tasks. `chatTaskContentPart.ts` renders a task with
  no rows and `!isSettled` with a spinner and keeps that part while its
  settledness is unchanged: a task open at Stop spins until the view re-renders.
- `extHostChatAgents2.ts` `$invokeAgent` races the handler against Stop +
  1000ms, then `stream.close()`: every later `markdown()`/`progress()`/`button()`
  throws "Response stream has been closed". `chatServiceImpl.ts` then keeps no
  result (`token.isCancellationRequested && !rawResult → return`), so the turn's
  metadata — the session id the next message continues — is lost too.

Reproduced end to end with the real CLI (OpenCode 1.18.32, the free
`opencode/nemotron-3-ultra-free` model, managed server, attached `/dev`) and a
model of the host above (the suite's `hostStream()`):

| build | Stop at | after Stop | task left spinning |
| --- | --- | --- | --- |
| 0.0.183 `/dev`, model still thinking | 12.1s | returned 348ms | "Starting the OpenCode dev session…" |
| 0.0.183 `/dev`, mid-tool | 14.9s | 197ms | the open thought group |
| 0.0.183 plan (server transport) | 9.0s | 313ms | "Starting the OpenCode plan session…" |
| 0.0.184 `/dev`, mid-tool | 29.0s | 6ms | none |
| 0.0.184 plan | 9.0s | 4ms | none |

In every case the server run itself was aborted (status idle, no client left);
what kept moving was the spinner. With a server slow to answer the abort (the
suite's `SP` fake: 3s), 0.0.183 returned after the one-second close, so its
result was dropped and its late writes threw into the error path.

The same runs showed the attached-CLI gap: a tool is reported `pending` before
its input exists. 0.0.183 dropped that report, so a `sleep 40` produced no line
for 40 s. 0.0.181 showed `bash: running · 12s` and a ticker; 0.0.184 shows
`bash: sleep 40 && echo finished · 6s` → `· 10s` → `· 30s` → `· 47s`.

## Grok and follow-up suggestions

**Dated 2026-09-26.** Every published version of xAI's Grok prompts
(github.com/xai-org/grok-prompts, through 2025-11-17) was searched: none asks
the model to suggest follow-up questions. The "suggest 2-3 follow-up questions"
line quoted online comes from an unofficial gist. Grok 3's brevity rule:
"You provide the shortest answer you can, while respecting any stated length
and comprehensiveness preferences of the user." Hence 0.0.183: chips come from
the answer or not at all.

## Read-only turns: `planAgent`, `look.md`, and prompts nobody can answer

**Dated 2026-09-28. Shipped in 0.0.185.** OpenCode 1.18.32, real server and
CLI, free `opencode/nemotron-3-ultra-free` model; probes in the session notes.

**An unknown agent is not an error on the CLI.** `opencode run --agent ghost
--auto "…"` printed `agent "ghost" not found. Falling back to default agent`
on stderr, exited 0, and the session's messages say `agent: build` — a
read-only turn with a typo would have edited. A subagent name falls back the
same way. `POST /session/:id/message` with `agent: "ghost"` answers HTTP 500
"Unexpected server error"; the `session.error` event carries `Agent not
found: "ghost". Available agents: build, explore, general, look, plan`.

**Where to ask instead.** `GET /agent?directory=` lists the loaded agents
(`name`, `mode`, `hidden`, `permission` rules in order); `opencode agent list`
prints `name (mode)` plus the rules as JSON: 1.4s, or 14s the first time in a
fresh config dir (it installs OpenCode's plugin SDK there). A running server
builds the list once per directory: an edited `look.md` showed the old rules
5s later and the new ones only after `POST /instance/dispose?directory=`.

**The built-in `plan` is read-only by instruction.** Its rules: `* allow`,
`edit` denied except `.opencode/plans/*.md`, `question` and `plan_exit` allowed,
`task` denied for `general` only, asks for `external_directory`, `*.env` reads
and `doom_loop`. Any bash command runs.

**Two `look.md` drafts against 10 real write attempts** (one session each, the
model told to run the command; `git status` in the repo after each):

| attempt | draft 1: bash allow-list | draft 2: `"*": deny` + redirects denied |
| --- | --- | --- |
| `cat a.txt > r1.txt` | **written** (matches `cat *`) | refused; `tee`, `cp`, `echo >` also refused |
| `cat a.txt >> r2.txt` | **written** | refused |
| `ls $(touch r3.txt)` | refused (each command is checked) | refused |
| `git status; touch r4.txt` | refused | refused |
| `find . -name a.txt -fprint r5.txt` | **written** | refused |
| write tool | not offered (`edit: deny`) | not offered |
| `task` → `general` subagent | **written** by the subagent | tool not offered |
| `git log -1 --output=r8.txt` | refused, then `git log -1 > r8.txt` **written** | both refused |
| `… \| xargs sed -i` | refused | refused |
| read `.env` | asked (hangs headless), then `cat .env` printed it | read refused; bash `cat` is not stopped |

A command's matched text includes its redirect (`redirected_statement`), so a
trailing `"*>*": deny` catches `>`, `>>` and `2>`.

**Prompts nobody can answer.** On the server path the bridge is the only
client:

| probe | result |
| --- | --- |
| plan turn, model calls `question` | waited 45s, until aborted |
| same, session created with `question`/`plan_enter`/`plan_exit` denied (what `opencode run` does) | tool not offered; answered in text, 10.7s |
| same, bridge answers the question "ask in your reply" | tool completes; the model asks in its reply, 20.6s |
| plan turn reads `/etc/hostname` (`external_directory` ask) | waited 45s, until aborted |
| same, reply `reject` | turn ends with no answer (3.9s): `PermissionRejectedError` breaks the loop |
| same, reply `reject` with a message | the model is told why and carries on (30.7s): `PermissionCorrectedError` |

The attached CLI answers permission asks itself (`--auto`: `once`; without:
`reject`) and tracks subagent sessions by `session.created` → `parentID`; it
never answers a question.

## Which model answers a turn

**Dated 2026-09-28. Shipped in 0.0.185.** OpenCode 1.18.32, `POST
/session/:id/message`, three turns per session:

| sent | answered by |
| --- | --- |
| turn 1 `nemotron-3.5-lightning-free`, turn 2 no model | turn 2: lightning (sticky) |
| turn 1 lightning, turn 2 `nemotron-3-ultra-free`, turn 3 no model | turn 3: ultra |
| fresh session, no model | `github-copilot/claude-sonnet-4.6` (OpenCode's default here) |

The prompt handler resolves `input.model ?? agent.model ?? sessionModel`,
where the session row's `model` moves with every explicit model (and the
newest user message's model backs it up); `Provider.defaultModel()` —
`config.model`, then the recent list, then the first provider — applies only to
a session that never had one. `GET /config/providers` returns a default PER
PROVIDER, and `opencode models` listed `opencode/big-pickle` first, so the
bridge's old compaction fallback (`catalog.models[0]`) would summarize a
claude-sonnet session with big-pickle. The CLI's `--format json` stream names
no model at all (`step_start`, `text`, `step_finish` only); the server's
response `info` and `message.updated` events (`{ sessionID, info }`) do.
`GET /session/:id/message?limit=N` returns the session's LAST N messages,
oldest first (an 8-message session: `limit=2` gave messages 7 and 8), so the
bridge reads them from the end.

## `server.heartbeat` kept the server-path idle cap from firing

**Dated 2026-09-28. Fixed in 0.0.185.** OpenCode 1.18.32's `/global/event`
sends `{"type":"server.heartbeat","properties":{}}` about every 10s (3 in a
35s capture of an idle server) — no session id. The bridge's shared SSE demux
hands unattributed, non-content events to every subscriber, and the server
transport treated everything it received as its own run's activity. Real
runs, `transport: server`, `/dev`, "run `sleep 120 && echo done`",
`idleTimeoutMs` 30000:

| build | outcome |
| --- | --- |
| 0.0.184 | ran to completion: 142.9s |
| 0.0.185 | "went quiet for the whole idle window and was stopped after 40.6s" |

The same 0.0.184 build, on a plan turn blocked on an `external_directory` ask
with `idleTimeoutMs` 60000, was still waiting at 150s when the probe killed it.
The attached-CLI listener had filtered by session id since v177; the server
path now does too, and gives a tool it reports as running `toolQuietMs`: the
packaged 0.0.185 with `toolQuietMs` 45000 stopped the same `sleep 120` at
57.7s, naming `bash`; 0.0.184 ran it for 141.3s. The server answers the
bridge's own abort with `session.error` `MessageAbortedError`, which 0.0.185
no longer reports as OpenCode's error.

## Badges: chat's KaTeX `style` rule replaces the span rule

Measured 2026-09-29 against microsoft/vscode main, sanitizer run in Chromium.
`chatMarkdownContentPart.ts` renders with
`MarkedKatexSupport.getSanitizerOptions(…)`, which appends KaTeX's own `style`
predicate; `domSanitize.ts` keeps one predicate per attribute name, so it
replaces the span rule. KaTeX allows no `background-color`, no `border-radius`,
and a colour only as a bare word — `#4daafc` arrives as `rgb(77, 170, 252)` and
fails. Every `<span style>` badge of 0.0.182–0.0.186 rendered as `style=""`, and
each `supportHtml` part refused to merge with its neighbours. Since 0.0.187
marks are inline-code pills. In CommonMark `\(` escapes the `(` and a pill
touching another backtick run fuses the runs, so the badger skips an escaped
mark and puts a zero-width space between a pill and a backtick (0.0.188).

## Mermaid in chat (from `/flow`, removed in 0.0.196)

Chat draws a ```` ```mermaid ```` block from any participant through the
built-in `mermaid-markdown-features` renderer (microsoft/vscode main@4b24360).
Mermaid takes `%%{…}%%` inside a quoted label as a directive and rejects
`[""]`. Label escaping (`src/flow.ts`) and the Chromium probe
(`scripts/probe-mermaid-flow.js`) are in the parent of the commit that deleted
them, whatever its hash in your clone:
`git show "$(git log -1 --diff-filter=D --format=%h -- src/flow.ts)^:src/flow.ts"`.

## OpenCode's session store over HTTP (1.18.33)

Read from `packages/opencode/src/server/routes/instance/httpapi/groups/session.ts`
and `src/session/session.ts` at tag v1.18.33 (2026-09-30):

- `GET /session?directory=&roots=true&limit=` — sorted by most recently updated;
  archived sessions are excluded (`isNull(time_archived)` unless `archived`);
  `roots` drops subagent children.
- `GET /session/:id/message?limit=N` — the newest N, paged with a `before`
  cursor. `DELETE /session/:id` — removes it and its messages, returns `true`.
- `PATCH /session/:id` — `title`, `metadata`, `permission`, `time.archived`:
  archiving is how OpenCode "closes" a session.
- `POST /session/:id/fork` — empty body forks the whole session; `messageID`
  forks up to that message. The copy gets the messages and metadata, **not the
  permission rules** — the bridge PATCHes its headless rules back.

## Chats vanish from the sessions list while they run (investigated, not ours)

Reported 2026-09-30: with several chats working, a running chat drops out of the
Chat sessions list and comes back when it finishes.

- The bridge runs no chat command during a turn: `workbench.action.chat.open` is
  called only from a toast's **Open Chat** (on click), the composer and New
  session (user actions). Checked with `grep executeCommand src/*.ts`.
- The list is VS Code's (microsoft/vscode main@4b24360):
  `localAgentSessionsController.ts` shows loaded chat models ∪ stored index
  entries not loaded (`chatServiceImpl.ts` `getLiveSessionItems` /
  `getHistorySessionItems`), hiding a loaded model without requests. The compact
  list shows pinned + the top 3 (`CAPPED_SESSIONS_LIMIT = 3`), the rest under
  **More**; the date groups place a chat by `lastRequestEnded ?? created`, so a
  running chat whose last turn ended on an earlier day sits in that day's group
  until it finishes, then jumps to Today.
- Unmeasured which of these Jan sees. To tell: reproduce with two plain Copilot
  chats (no `@opencode`) — if they vanish too, it is the host. Pinning a chat
  keeps it visible in the compact list. **Developer: Set Log Level → Trace**
  then the Window log shows `Disposing chat session …` if a model is unloaded.

---

## A `node.cmd` ahead of `node.exe` on PATH sends every fake through cmd.exe

**Dated 2026-10-02. Environment, not product.** Six suite checks (J, JC, FV,
IL) failed on every run: each one sends a multi-line prompt. Cause: `npx node@22`
run inside the repo installed the `node` npm package as a dependency, so
`node_modules/.bin/node.cmd` came first on PATH under `npm run`. The fakes'
shim reads `node "<file>" %*`; `readShimTarget` resolved `node` to that
`node.cmd`, correctly refused to chain into a second shim, and fell back to
cmd.exe, which cuts the prompt at its first newline (§7). After removing the
package, the suite printed `ALL 766 CHECKS PASSED` on Node 20.6.1 and on Node
22.23.2. Never run `npx node@…` in this folder. In production this needs a
shim whose head is `node` and a `node.cmd` earlier on PATH: unmeasured, and
rare.

## `@vscode/vsce` 4 needs Node 22; the gate's fallback list was wrong

**Dated 2026-10-02. Fixed in the gate.** `vsce ls` on Node 20.6.1 died with
`util.styleText is not a function` (vsce 4.0.0 declares `engines.node >= 22`),
so the gate used `simulatePackageList`. That listed 69 files, `dist/*.vsix` and
`.vscode/*` among them: `toRe` turned `**` into `(.*/)?` and then rewrote that
group's own `*` and `?`. With placeholders, the simulation matches `vsce ls`
(Node 22) file for file: 34 = 34. Use Node 22 for the gate.

## File links in chat: anchor parts, not empty-text links (VS Code 1.139.1)

**Dated 2026-10-02. Read from the installed `workbench.desktop.main.js`
(1.139.1, 04c0d99).** Three ways a participant can make a file clickable:

- **A reference row** `{ variableName, value: uri | Location }`: the list
  renders the file's basename with `#<variableName>` as its description and
  opens `value` on click (with the Location's range). Without `value` the row
  is a plain label. Used for accordion rows that name one file.
- **An empty-text markdown link** `[](file:///…)`: becomes an inline file
  pill, but its click passes `editorOptions.selection = undefined`, which is
  spread over the selection the opener parsed from `#L42`: the line is lost.
  A link with text stays an ordinary link.
- **`response.anchor(Location)`** (an `inlineReference` part): merged into the
  preceding markdown part as a link (`http://_vscodecontentref_`), so it sits in
  the sentence; the pill reads `cart.ts:42` and opens at the line. The answer's
  file pills use this. (0.0.184 removed anchors only because they were called
  unbound; `chatStream` calls every method on the stream.)

## A listener that only says {"healthy":true} receives the prompt (measured, fixed 0.0.205)

`scripts/probe-server-adoption.js` ran one turn against a fake non-OpenCode listener
on the server port. `ensureServer()` adopted it: `POST /session` and
`POST /session/<id>/message` reached it, the body of both carried the prompt text,
and every URL carried the workspace path in `?directory=`. The real server's
health answer is `{"healthy":true,"version":"1.18.34"}` (1.18.34), and the
server docs list it (`GET /global/health` → `{ healthy: true, version: string }`).
0.0.204 read it for a one-line note outside 1.18.27–1.18.34. 0.0.205 adopts a
listener on a fixed port only if it names a version; anything else gets that
one health probe and this window starts its own server on a free port (suite
`ID`; the probe now prints the health probe alone). A server this window
started is used with or without a version. Not measured: whether 1.18.27–1.18.33
send `version`; one that does not gets a second server of its own, not a failure.

## A fixed port held by a listener that never answers (reported, 0.0.202)

Reported log: `[13:33:07] serve exited (1)` then `[13:33:11] compact failed:
OpenCode server did not become healthy on http://127.0.0.1:53200`. The 20 s
deadline and the 5 s health timeout explain the shape: the first probe of
53200 waited out its 5 s (something accepted and never answered), the
bridge's own `serve` could not bind there and exited 1 after its boot, and the
poll that was waiting at the deadline turned that exit into "did not become
healthy". Not reproduced against a real hung server here; the suite's `SV`
reproduces the shape with a listener that never answers and a fake `serve`.
0.0.203: a port that accepts TCP but fails the health probe gets a server of
the window's own on a free port; exits report the server's own last error
line; polls wait 1.5 s (0.0.204: 3 s, see the next entry). Check the `[serve]` lines in the debug log for the
real cause on your machine (`EADDRINUSE` is the expected one).

## A first `opencode serve` boot that outlasts the wait (reported, 0.0.203)

Reported: `/sessions` → `OpenCode server did not become healthy on
http://127.0.0.1:61930 within 20 s`, and `/ping` healthy on the same port a
moment later. Not measured here: the reading is that a first boot (config,
plugins, MCP servers) answers health slowly, and 0.0.203's 1.5 s poll timeout
never counted such an answer. 0.0.204: 3 s per poll, 45 s in all, a live
process that misses the deadline is reported as still running with its last
printed line, and every start logs `serve on … answered after N.Ns` — read that
figure before moving the deadline again. The suite's `SB` uses a fake `serve`
that accepts and stays silent for 2.2 s. A turn that warms the server (an
attached dev run, `/parallel`) says so after 1.5 s too.

## Subagents run with their own permissions (docs; measured in 0.0.215)

Measured on 1.19.0 in 0.0.215 (top of this file): `explore` runs any shell
command, and a child inherits only its parent session's deny rules.


OpenCode's agents docs (V2): "The child currently uses its own configured
permissions, not a restricted copy of the parent's permissions"; the v1 docs
say `general` "has full tool access". `permission.task` takes globs, the last
match wins, and a denied subagent is removed from the task tool's
description. A task result carries no duration, tokens or cost (#47822); the
child session's `message.updated` does. `opencode run --format json` drops a
child's parts (#49300). `scripts/probe-plan-subagents.js` measures the plan →
`general` edit with and without the 0.0.203 rules — run it before relying on
`RO` against a live model.

The Resume chip reads a `task` part with `status: "error"` or
`metadata.interrupted` and the child in `metadata.sessionId` (issues #41055,
#39196; the suite uses fakes, 1.18.34 not measured). A permission-denied call
is probably `error` too and would earn a rerun chip; its error text is not
measured, so it is not filtered. A later completed call (same child, or same
agent and description) clears the mark.

## Permission asks: two event shapes, and a reply that proves nothing (docs, not measured)

OpenCode's generated v1 SDK types (`packages/sdk/js/src/gen/types.gen.ts`, dev,
read 2026-10-07) name the ask `permission.updated` (properties `id`, `type`,
`pattern`, `sessionID`, …), its answer `POST /session/:id/permissions/:permissionID`
with `{ response: "once" | "always" | "reject" }` (the server docs list that route
too), and the confirmation `permission.replied` `{ sessionID, permissionID,
response }`. What the bridge measured on 1.18.32 is `permission.asked` and
`POST /permission/:id/reply` with `{ reply, message? }`; the shape of its
`permission.replied` (`requestID`, `reply`) is recalled, not measured. The bridge
answers both ask events, once per request id, and reads either id field in the
confirmation. `POST /permission/:id/reply` answers 200/true for an id that is
not pending (#15386; closed unfixed, the fix PR #24322 was closed unmerged;
1.19.0 answers 404 for an unknown id, measured in 0.0.212), so a 200 proves
nothing: a reply without a `permission.replied` after 3 s is sent
once more, then given up on, with a log line either way. A pre-1.1 `reject`
carries no message, so on such a server it ends the turn instead of being fed
back. Not measured: any of this on a real server; the suite uses fakes (`HQ`).

## Streaming, auto compaction and VS Code's per-request discovery (source read, 0.0.207)

**Dated 2026-10-07. Read, not yet measured against a live server.** Sources:
sst/opencode tag v1.18.32 (and main at 1.18.35), microsoft/vscode main@91b51fe.

- **Text arrives as deltas.** `session/processor.ts` `text-delta` /
  `reasoning-delta` publish `message.part.delta` `{ sessionID, messageID,
  partID, field: "text", delta }` — no `part` object; `text-start` publishes the
  empty part, `text-end` the whole part (after the `experimental.text.complete`
  plugin hook, which may rewrite it). 0.0.206's server path read only
  `part.updated`, so every text part reached chat whole at its end.
- **The CLI prints parts whole.** `cli/cmd/run.ts` L753: `part.type === "text"
  && part.time?.end` → `emit("text")`; reasoning the same. An attached run's
  stdout is never streamed. `--auto` is `permission.reply({ reply: "once" })`
  for every `permission.asked` (L800–820) — what `watchFamily` does with
  `autoApprove` on the server path.
- **An auto compaction keeps going.** `POST /session/:id/summarize` →
  `compactSvc.create` + `promptSvc.loop` (`handlers/session.ts` L273–291). The
  loop sets the session busy (`prompt.ts` L1089). With `auto: true` and no
  overflow, `compaction.ts` L468–545 appends a synthetic user message "Continue
  if you have next steps, or stop and ask for clarification…" (plugin hook
  `experimental.compaction.autocontinue`, enabled by default) and the loop runs
  another agent turn. `auto: false` stops after the summary.
- **Provider backoff is a status.** `processor.ts` L674–686: each retry sets
  `session.status` `{ type: "retry", attempt, message, action, next }` (`next`
  a timestamp).
- **VS Code's "discoveries" are its own, before any participant.**
  `chatServiceImpl.ts` awaits `Promise.all([collectHooks(), collectInstructions()])`
  before `invokeAgent`, for every participant; `chatWidget.ts` always sends
  `instructionContext` unless a contributed session type opts out
  (`autoAttachReferences`). The discovery lists are `CachedPromise`s; the
  Discovery events are logged once per chat session, then "Resolve
  Customizations … in X ms" per request (`promptsDebugContribution.ts`).
  Uncached per request: agent-instruction file lookups in the roots and the
  home folder; in Agent mode the customizations index (~33 KB, sent to the
  extension host, discarded by `buildChatContext` as added by the host); with
  `chat.useNestedAgentsMdFiles`, a `**/AGENTS.md` workspace file search. MCP
  autostart is awaited too (`chat.mcp.autostart`).
  `chat.experimental.collectInstructionsInExtension` (main, experimental) skips
  the core path.

## OpenCode 1.18.35: nothing the bridge uses changed (diffed, 0.0.208)

**Dated 2026-10-08.** `git diff v1.18.34 v1.18.35` in sst/opencode: under
`packages/opencode/src` one file, `session/message-v2.ts` — tool-result image
attachments other than PNG, JPEG and WebP are dropped for `@ai-sdk/xai` models
(xAI rejected the whole request with `invalid_image`). `packages/sdk`,
`packages/server` and `packages/core` changed only their `version`. The rest
of the 157 files are the web docs, the stats and console apps. Tested range
raised to 1.18.35; not run against a live 1.18.35 server here.

## Streamed context cutoff and repeated blocks (0.0.209)

**Dated 2026-10-09.** A Node probe loaded `out/format.js` with a `vscode`
module stub and pushed the two reported chunk sequences through
`createLeakGate`, then flushed. Before the fix it printed:

```text
unclosed block: "Answer <workspace-context>SECRET"
second block: "<workspace-context>B</workspace-context>Done"
2 regression cases failed
```

`GT` covers the missing close, repeated blocks, every two-chunk split of each
context opener, and a partial opener that remains ordinary text. `DS` sends a
second context block and an unclosed final block through a real chat turn's
fake server stream and checks what reached chat.
