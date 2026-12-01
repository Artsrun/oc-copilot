import * as vscode from "vscode";
import { config, formatBytes, logChannel, own, secs, stamp, truncate, untilStop } from "./core";
import { mark } from "./followups";
import { resolveExecutable, runCapture } from "./proc";
import { ensureServer, forgetDataFolderClash, isNotOpenCode1, knownServerBase, lastServeFailure, majorVersionNote, plainError } from "./net";
import { RevertedFile, api, serverMajor } from "./oc-api";
import { abortServerRun, compactSession, sessionBusy } from "./runs";
import { discoverOpenCodeEnv, openCodeConfigModel, summariseEnv } from "./env";
import { planTimeout } from "./prompt";
import { uniqueModels } from "./context";
import { cachedModelInfo, contextNote, getModelCatalog, modelLabel, pinLevel } from "./models";
import {
    SessionState,
    getActiveSession,
    refreshStatus,
    setActiveSession,
    threadScopeActive,
    threadWorktree
} from "./session";
import { helpMarkdown } from "./chat-boot";
import { handleSessions } from "./chat-sessions";
import { worktreeLabel } from "./worktree";

// The control commands (SLASH_COMMANDS in ./chat-boot). Each answers from local
// state or the server and never touches the model, so they
// are cheap, self-contained, and share no state with the running of a turn.
// Returns a ChatResult when `control` names one of them, otherwise undefined so
// the caller continues on to the real task.
export interface ControlProps {
    control: string;
    /** The message's text, a typed `/command` included (`/btw` reads its question from it). */
    prompt?: string;
    token?: vscode.CancellationToken;
    context: vscode.ChatContext;
    cwd: string;
    folder: vscode.WorkspaceFolder;
    state: SessionState;
    response: vscode.ChatResponseStream;
}

// The worktree this chat's `/worktree` turns work in, if any (./session).
const chatWorktree = (p: ControlProps): ReturnType<typeof threadWorktree> =>
    Array.isArray(p.context?.history) ? threadWorktree(p.context.history, p.cwd) : undefined;

export async function handleControlCommand(p: ControlProps): Promise<vscode.ChatResult | undefined> {
    switch (p.control) {
        case "help":
            p.response.markdown(helpMarkdown());
            return { metadata: { kind: "help" } };
        case "stop": {
            // Closing a chat or reloading does not stop a server run.
            if (!p.state.id) {
                p.response.markdown("Nothing to stop — this chat has no OpenCode session yet.");
                return { metadata: { kind: "stop" } };
            }
            let base: string | undefined;
            let why: unknown;
            try {
                base = await ensureServer(p.cwd, (text) => p.response.progress(text));
            } catch (error) {
                why = error;
            }
            if (!base) {
                p.response.markdown(
                    isNotOpenCode1(why)
                        ? `${mark("fail")} ${(why as Error).message}`
                        : "The OpenCode server is not reachable, so there is no server-side run to stop."
                );
                return { metadata: { kind: "stop" } };
            }
            const busy = await sessionBusy(base, p.state.id, p.cwd);
            if (!busy) {
                p.response.markdown(`${mark("ok")} \`${p.state.id}\` is idle — nothing was running.`);
                return { metadata: { kind: "stop" } };
            }
            const stopped = await abortServerRun(base, p.state.id, p.cwd, "/stop");
            p.response.markdown(
                stopped
                    ? `${mark("stop")} Stopped the run in \`${p.state.id}\`. The session is kept; your next message continues it.`
                    : `${mark("warn")} Asked \`${p.state.id}\` to stop, but it still reports busy. \`/new\` starts a clean session.`
            );
            return { metadata: { kind: "stop" } };
        }
        case "compact": {
            // The same summarize call autocompact makes, on demand: with the
            // model the session runs on, through the server (started if needed).
            // A chat that has only worked in a worktree compacts that session.
            const wt = p.state.id ? undefined : chatWorktree(p);
            const target = p.state.id ?? wt?.sessionId;
            if (!target) {
                p.response.markdown("Nothing to compact — this chat has no OpenCode session yet.");
                return { metadata: { kind: "compact" } };
            }
            p.response.progress(`Compacting \`${target}\`${wt ? ` (worktree \`${wt.branch}\`)` : ""} — OpenCode summarises the conversation…`);
            const work = compactSession(target, wt ? wt.path : p.cwd, wt ? undefined : p.state.lastModel, true);
            const ok = p.token ? await untilStop(work, p.token) : await work;
            if (ok === undefined) {
                logChannel.appendLine(`[${stamp()}] /compact: stopped while waiting; the summary may still finish on the server`);
                return { metadata: { kind: "compact", cancelled: true } };
            }
            if (!ok) {
                p.response.markdown(`${mark("fail")} Could not compact \`${target}\`. The debug log says why.`);
                p.response.button({ command: "opencodeCopilotBridge.showLog", title: "Show debug log" });
                return { metadata: { kind: "compact" } };
            }
            p.response.markdown(
                `${mark("ok")} Compacted \`${target}\`` +
                (!wt && p.state.context ? ` (context was ${Math.round(p.state.context / 1000)}k)` : "") +
                `. The next ${wt ? "`/worktree` " : ""}turn continues from OpenCode's summary.`
            );
            return { metadata: { kind: "compact" } };
        }
        case "btw":
            return sideQuestion(p);
        case "undo":
        case "redo":
            return undoRedo(p, p.control);
        case "new":
            await setActiveSession(p.cwd, { turns: 0 });
            refreshStatus(p.cwd);
            // `/new` resets our session, not the Copilot thread on screen: one
            // line, and a button for a clean chat.
            p.response.markdown(
                (p.state.id ? `${mark("ok")} Started a fresh OpenCode session — \`${p.state.id}\` is closed. ` : mark("ok") + " Started a fresh OpenCode session. ") +
                "Your next message starts from zero context."
            );
            p.response.button({
                command: "opencodeCopilotBridge.newChat",
                title: "Open a new chat"
            });
            // `cwd` makes this a barrier only for the folder it was typed in, and
            // threadSession() stops walking here — so /new is scoped to this chat.
            return { metadata: { kind: "new", cwd: p.cwd } };
        case "model": {
            const settings = config();
            const chain = uniqueModels(
                [settings.get<string>("model", ""), ...(settings.get<string[]>("fallbackModels", []) ?? [])],
                4
            );
            // Unpinned, a session keeps the model it last ran on (REFS "Which model answers").
            const set = chain.length ? undefined : openCodeConfigModel(p.cwd);
            // Names from the last catalog (nothing fetched), where the pin lives, if listed.
            const info = cachedModelInfo();
            const listed = Object.keys(info);
            const pin = settings.get<string>("model", "").trim();
            const level = pinLevel(settings);
            const row = (m: string, i: number): string =>
                `${i + 1}. ${modelLabel(m, info)}` +
                (m === pin && level ? ` · ${level} settings, chat only` : "") +
                (listed.length && !own(info, m) ? " · (not listed)" : "");
            const lines = [
                chain.length
                    ? `Model chain (first wins, rest are timeout fallbacks):\n\n${chain.map(row).join("\n")}`
                    : "No model pinned — OpenCode picks: " +
                    (set ? `a new session starts on ${modelLabel(set.model, info)} (${set.from})` : "a new session starts on OpenCode's default") +
                    ", and a session keeps the model it last ran on."
            ];
            if (p.state.lastModel) {
                lines.push(`This chat's session last ran on ${modelLabel(p.state.lastModel, info)}.`);
            }
            p.response.markdown(lines.join("\n\n"));
            p.response.button({ command: "opencodeCopilotBridge.setModel", title: "Change default model" });
            return { metadata: { kind: "model" } };
        }
        case "ping": {
            // Deliberately does NOT call a model: the point is to separate "the
            // bridge cannot reach OpenCode" from "the model returned nothing", which
            // is exactly the ambiguity that made an empty reply so hard to read.
            const settings = config();
            const exe = settings.get<string>("executable", "opencode");
            const rows: string[] = ["| Check | Result |", "| --- | --- |"];
            let healthy = true;

            let resolvedTarget = "";
            try {
                const r = resolveExecutable(exe);
                resolvedTarget = r.target;
                rows.push(`| executable | ${mark("ok")} \`${r.target}\`${r.viaCmd ? " _(via cmd.exe)_" : ""} |`);
            } catch {
                healthy = false;
                rows.push(`| executable | ${mark("fail")} \`${exe}\` not found on PATH |`);
            }
            if (resolvedTarget) {
                const version = (await runCapture(exe, ["--version"], p.cwd, 6000)).trim();
                // OpenCode 2 answers too, but the bridge cannot drive it.
                const major = majorVersionNote(exe, version);
                const ok = version && !/^error|timed out/i.test(version) && !major;
                healthy = healthy && Boolean(ok);
                rows.push(`| version | ${ok ? mark("ok") : mark("fail")} \`${truncate(version || "no output", 60)}\`${major ? ` — ${major}` : ""} |`);
            }
            // Fetched first, rows kept in order: a failing `opencode models` can
            // be what shows the data folder is OpenCode 2's.
            const catalog = await getModelCatalog(exe, p.cwd);
            const serverBase = knownServerBase();
            try {
                if (!serverBase) {
                    throw new Error("no server of this window yet");
                }
                const health = await api(serverBase).health(2000);
                const reported = typeof health.version === "string" ? ` · OpenCode ${truncate(health.version, 24)}` : "";
                // One server serves many workspaces. The count for THIS directory
                // is live proof that `?directory=` scoping reaches the server.
                let scope = "";
                try {
                    const mine = await api(serverBase).sessionsRaw(p.cwd, 2500);
                    scope = ` · ${Array.isArray(mine) ? mine.length : 0} session(s) scoped to \`${p.folder.name}\``;
                } catch {
                    // The list endpoint is advisory here; health already passed.
                }
                rows.push(`| server | ${mark("ok")} healthy on ${serverBase?.replace(/^http:\/\//, "")}${reported}${scope} |`);
            } catch {
                // "Not running" while every start fails read as healthy (0.0.224 live):
                // the last failure says why, and the data folder clash fails the row.
                const failed = lastServeFailure();
                if (forgetDataFolderClash(exe)) {
                    healthy = false;
                    rows.push(`| server | ${mark("fail")} cannot start: OpenCode 1 cannot open its data folder, which OpenCode 2 created — README, *OpenCode 2*. The next message checks again. |`);
                } else if (failed) {
                    rows.push(`| server | ${mark("warn")} not running — the last start failed: ${failed.replace(/\|/g, "\\|").replace(/`/g, "'")} |`);
                } else {
                    rows.push(`| server | not running _(started on demand)_ |`);
                }
            }
            // `stale`: the refresh failed and the last good list answered.
            rows.push(
                `| models | ${catalog.models.length && catalog.source !== "stale" ? mark("ok") : mark("warn")} ${catalog.models.length} via the **${catalog.source
                }** tier${catalog.source === "stale" ? " _(the refresh failed: debug log)_" : ""} |`
            );
            rows.push(`| workspace | \`${p.folder.name}\` |`);
            const env = discoverOpenCodeEnv(p.cwd);
            const counts = ["plugin", "hooks", "mcp", "command", "skill"]
                .map((k) => `${env.filter((i) => i.kind === k).length} ${k}`)
                .join(" · ");
            rows.push(`| environment | ${counts} — see \`/env\` |`);
            const tp = planTimeout();
            rows.push(
                `| timeout | ${tp.timeoutMs > 0 ? `${Math.round(tp.timeoutMs / 1000)}s wall clock` : "no wall-clock cap"} · ${tp.idleTimeoutMs ? `${Math.round(tp.idleTimeoutMs / 1000)}s idle` : "no idle cap"
                } _(${tp.reason})_ |`
            );

            p.response.markdown(
                `${healthy ? "**Bridge is reachable.**" : "**Bridge cannot reach OpenCode.**"}\n\n${rows.join(
                    "\n"
                )}\n\n_No model was called, so this cost nothing._`
            );
            if (!healthy) {
                p.response.button({ command: "opencodeCopilotBridge.diagnose", title: "Run diagnostics" });
                p.response.button({ command: "opencodeCopilotBridge.showLog", title: "Show debug log" });
            }
            return { metadata: { kind: "ping", healthy } };
        }
        case "env": {
            const items = discoverOpenCodeEnv(p.cwd);
            p.response.markdown(
                `**OpenCode environment for \`${p.folder.name}\`**\n\n${summariseEnv(items)}`
            );
            if (config().get<boolean>("gitScan", true) && !items.some((item) => item.kind === "mcp" && item.name === "git-scan")) {
                p.response.markdown("\n\ngitScan is configured separately for OpenCode. Run **OpenCode: gitScan config for opencode.json**, merge the snippet, then restart OpenCode. CLI runs with `pure` hide external MCP servers; the server transport does not apply `--pure`.");
            }
            p.response.button({ command: "opencodeCopilotBridge.diagnose", title: "Full diagnostics" });
            return { metadata: { kind: "env", items: items.length } };
        }
        case "session": {
            // The chat's worktree has its own session (./chat-worktree): named too.
            const wt = chatWorktree(p);
            const wtLine = wt
                ? `Worktree \`${wt.branch}\` in \`${worktreeLabel(wt.path)}\`${wt.sessionId ? ` · session \`${wt.sessionId}\`` : ""} — \`/worktree\` follow-ups continue it.`
                : "";
            if (!p.state.id && wt) {
                p.response.markdown(`${wtLine}\n\nThis chat has no session in your checkout yet: a message without \`/worktree\` starts one.`);
                return { metadata: { kind: "session", cwd: p.cwd } };
            }
            if (p.state.id) {
                const totals = [
                    `${p.state.turns} turn(s)`,
                    p.state.tokensIn || p.state.tokensOut
                        ? `${p.state.tokensIn ?? 0}↓/${p.state.tokensOut ?? 0}↑ tokens`
                        : "",
                    p.state.cost ? `$${p.state.cost.toFixed(4)}` : "",
                    p.state.toolOutputBytes ? `${formatBytes(p.state.toolOutputBytes)} tool output` : "",
                    p.state.lastModel ? `on \`${p.state.lastModel}\`` : "",
                    contextNote(p.state.context, p.state.lastModel)
                ].filter(Boolean);
                p.response.markdown(
                    `Active session \`${p.state.id}\` · ${totals.join(" · ")}` +
                    (threadScopeActive(p.context) ? " — scoped to this chat." : ".") +
                    (wtLine ? `\n\n${wtLine}` : "")
                );
            } else {
                const elsewhere = threadScopeActive(p.context) ? getActiveSession(p.cwd).id : undefined;
                p.response.markdown(
                    elsewhere
                        ? `No session in **this chat** yet — send a message to start one. ` +
                        `Session \`${elsewhere}\` belongs to another chat and is untouched.`
                        : "No active session yet — send a message to start one."
                );
            }
            return { metadata: { kind: "session", cwd: p.cwd } };
        }
        case "sessions":
            return handleSessions({ cwd: p.cwd, folderName: p.folder.name, state: p.state, response: p.response, token: p.token });
        default:
            return undefined;
    }
}

// ---------------------------------------------------------------------------
// /btw, /undo, /redo (0.0.251): OpenCode 2's own routes, measured on 2.3.0 and 2.4.3
// (scripts/probe-revert-btw.js). Neither is a turn: no metadata binds the chat to
// anything new, so the next message continues the session as before.

/** The server for a chat's session, or why there is none: said in chat, returned as undefined. */
async function serverFor(p: ControlProps, what: string): Promise<string | undefined> {
    let base: string | undefined;
    let why: unknown;
    try {
        base = await ensureServer(p.cwd, (text) => p.response.progress(text));
    } catch (error) {
        why = error;
    }
    if (!base) {
        p.response.markdown(isNotOpenCode1(why) ? `${mark("fail")} ${(why as Error).message}` : `${mark("fail")} The OpenCode server is not reachable, so \`${what}\` cannot run.`);
        return undefined;
    }
    if (serverMajor(base) < 2) {
        p.response.markdown(`${mark("fail")} \`${what}\` needs OpenCode 2: this chat's server is OpenCode ${serverMajor(base)}.`);
        return undefined;
    }
    return base;
}

const failed = (p: ControlProps, what: string, error: unknown): void => {
    const status = (error as { status?: unknown } | undefined)?.status;
    const text = error instanceof Error ? error.message : String(error);
    logChannel.appendLine(`[${stamp()}] ${what} failed: ${plainError(text)}`);
    // 409: OpenCode's SessionBusyError (2.4.3), whichever route said it.
    p.response.markdown(
        status === 409 || /SessionBusy|is busy/i.test(text)
            ? `${mark("warn")} \`${p.state.id}\` is still running. \`/stop\` it, or wait for it to finish, then \`${what}\` again.`
            : `${mark("fail")} \`${what}\` failed: ${truncate(plainError(text), 200)}`
    );
};

// "Generate transient text from the current session context without mutating session
// history": no tools (a write asked for stayed absent), and it answers while the session
// runs. Its cost counts toward the session in OpenCode; the bridge's books are turns only.
async function sideQuestion(p: ControlProps): Promise<vscode.ChatResult> {
    const question = (p.prompt ?? "").replace(/^\/btw\b\s*/i, "").trim();
    if (!question) {
        p.response.markdown("Ask after `/btw`: the answer comes from what this chat's session already holds, and nothing is added to it.");
        return { metadata: { kind: "btw" } };
    }
    if (!p.state.id) {
        p.response.markdown("This chat has no OpenCode session yet, so there is nothing for `/btw` to answer from. Ask it as a normal message.");
        return { metadata: { kind: "btw" } };
    }
    const base = await serverFor(p, "/btw");
    if (!base) {
        return { metadata: { kind: "btw" } };
    }
    p.response.progress(`Side question to \`${p.state.id}\` — answered from its context, not added to it…`);
    const started = Date.now();
    try {
        const work = api(base).sessionGenerate(p.cwd, p.state.id, question, SIDE_TIMEOUT_MS);
        const answer = p.token ? await untilStop(work, p.token) : await work;
        if (answer === undefined) {
            logChannel.appendLine(`[${stamp()}] /btw: stopped while waiting`);
            return { metadata: { kind: "btw", cancelled: true } };
        }
        const ms = Date.now() - started;
        const t = answer.tokens;
        logChannel.appendLine(`[${stamp()}] btw: ${p.state.id} answered in ${ms} ms · tokens in/out: ${t?.input ?? "?"}/${t?.output ?? "?"} · cost: $${answer.cost.toFixed(4)}`);
        p.response.markdown(answer.text.trim() || "_OpenCode returned no text._");
        p.response.markdown(
            `\n\n> ${mark("step")} Side answer: not added to the session · ${secs(ms)}` +
            (t?.output ? ` · ${t.output} tokens out` : "") +
            (answer.cost > 0 ? ` · \\$${answer.cost.toFixed(answer.cost < 0.1 ? 4 : 2)}` : "")
        );
    } catch (error) {
        failed(p, "/btw", error);
    }
    return { metadata: { kind: "btw" } };
}
const SIDE_TIMEOUT_MS = 180000;

// The TUI's /undo and /redo over OpenCode 2's staged revert: a stage at a user message
// takes that turn and every later one out, files included, and lists the files; a stage
// at an older message moves the boundary back, at a newer one forward; clearing it puts
// everything back; the next prompt makes it final (committed before the run, 2.4.3). A
// running session answers 409. Copilot's chat still shows the undone turns: said once.
async function undoRedo(p: ControlProps, what: "undo" | "redo"): Promise<vscode.ChatResult> {
    const slash = `/${what}`;
    if (!p.state.id) {
        p.response.markdown(`Nothing to ${what} — this chat has no OpenCode session yet.`);
        return { metadata: { kind: what } };
    }
    const base = await serverFor(p, slash);
    if (!base) {
        return { metadata: { kind: what } };
    }
    const id = p.state.id;
    try {
        if (await sessionBusy(base, id, p.cwd)) {
            failed(p, slash, Object.assign(new Error("SessionBusy"), { status: 409 }));
            return { metadata: { kind: what } };
        }
        const { revert, users } = await api(base).sessionRevertState(p.cwd, id, 5000);
        const at = revert ? users.findIndex((u) => u.id === revert) : -1;
        if (what === "undo") {
            // Newest first: no revert → the newest message; one staged → the one before it.
            const target = revert ? (at >= 0 ? users[at + 1] : undefined) : users[0];
            if (!target) {
                p.response.markdown(revert ? `Nothing more to undo in \`${id}\`: its first message is undone already. \`/redo\` puts it back.` : `Nothing to undo — \`${id}\` has no message yet.`);
                return { metadata: { kind: revert ? "undo" : "idle" } };
            }
            const files = await api(base).sessionRevert(p.cwd, id, target.id, 15000);
            logChannel.appendLine(`[${stamp()}] undo: ${id} back to before ${target.id}, files: ${files.map((f) => f.file).join(", ") || "none"}`);
            p.response.markdown(
                `${mark("ok")} Undid "${truncate(target.text.replace(/\s+/g, " ").trim(), 60)}" in \`${id}\`` +
                (revert ? " (and what was undone after it)" : "") +
                `. ${filesLine(files)}\n\n` +
                "Your next message continues from before it and makes this final; `/redo` puts it back. Copilot's chat above still shows it."
            );
            return { metadata: { kind: "undo" } };
        }
        if (!revert || at < 0) {
            p.response.markdown(`Nothing to redo in \`${id}\`: nothing is undone${revert ? "" : ", or a message after `/undo` made it final"}.`);
            return { metadata: { kind: "redo" } };
        }
        // One step forward: the boundary to the next newer message, or none at all.
        const next = at > 0 ? users[at - 1] : undefined;
        if (next) {
            const files = await api(base).sessionRevert(p.cwd, id, next.id, 15000);
            logChannel.appendLine(`[${stamp()}] redo: ${id} forward to before ${next.id}, still undone: ${files.map((f) => f.file).join(", ") || "none"}`);
            p.response.markdown(`${mark("ok")} Put back "${truncate(users[at].text.replace(/\s+/g, " ").trim(), 60)}" in \`${id}\`. Still undone after it: "${truncate(next.text.replace(/\s+/g, " ").trim(), 60)}" — \`/redo\` again for that.`);
            return { metadata: { kind: "undo" } };
        }
        await api(base).sessionUnrevert(p.cwd, id, 15000);
        logChannel.appendLine(`[${stamp()}] redo: ${id} revert cleared`);
        p.response.markdown(`${mark("ok")} Put back "${truncate(users[at].text.replace(/\s+/g, " ").trim(), 60)}" in \`${id}\`, files included. Nothing is undone now.`);
        return { metadata: { kind: "redo" } };
    } catch (error) {
        failed(p, slash, error);
        return { metadata: { kind: what } };
    }
}

const filesLine = (files: readonly RevertedFile[]): string =>
    files.length
        ? `Files changed back: ${files.slice(0, 8).map((f) => `\`${f.file}\`${f.status ? ` (${f.status})` : ""}`).join(", ")}${files.length > 8 ? ` and ${files.length - 8} more` : ""}.`
        : "No file changes.";
