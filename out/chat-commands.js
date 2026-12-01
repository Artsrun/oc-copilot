"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.handleControlCommand = handleControlCommand;
const core_1 = require("./core");
const followups_1 = require("./followups");
const proc_1 = require("./proc");
const net_1 = require("./net");
const oc_api_1 = require("./oc-api");
const runs_1 = require("./runs");
const env_1 = require("./env");
const prompt_1 = require("./prompt");
const context_1 = require("./context");
const models_1 = require("./models");
const session_1 = require("./session");
const chat_boot_1 = require("./chat-boot");
const chat_sessions_1 = require("./chat-sessions");
const worktree_1 = require("./worktree");
const chatWorktree = (p) => Array.isArray(p.context?.history) ? (0, session_1.threadWorktree)(p.context.history, p.cwd) : undefined;
async function handleControlCommand(p) {
    switch (p.control) {
        case "help":
            p.response.markdown((0, chat_boot_1.helpMarkdown)());
            return { metadata: { kind: "help" } };
        case "stop": {
            if (!p.state.id) {
                p.response.markdown("Nothing to stop — this chat has no OpenCode session yet.");
                return { metadata: { kind: "stop" } };
            }
            let base;
            let why;
            try {
                base = await (0, net_1.ensureServer)(p.cwd, (text) => p.response.progress(text));
            }
            catch (error) {
                why = error;
            }
            if (!base) {
                p.response.markdown((0, net_1.isNotOpenCode1)(why)
                    ? `${(0, followups_1.mark)("fail")} ${why.message}`
                    : "The OpenCode server is not reachable, so there is no server-side run to stop.");
                return { metadata: { kind: "stop" } };
            }
            const busy = await (0, runs_1.sessionBusy)(base, p.state.id, p.cwd);
            if (!busy) {
                p.response.markdown(`${(0, followups_1.mark)("ok")} \`${p.state.id}\` is idle — nothing was running.`);
                return { metadata: { kind: "stop" } };
            }
            const stopped = await (0, runs_1.abortServerRun)(base, p.state.id, p.cwd, "/stop");
            p.response.markdown(stopped
                ? `${(0, followups_1.mark)("stop")} Stopped the run in \`${p.state.id}\`. The session is kept; your next message continues it.`
                : `${(0, followups_1.mark)("warn")} Asked \`${p.state.id}\` to stop, but it still reports busy. \`/new\` starts a clean session.`);
            return { metadata: { kind: "stop" } };
        }
        case "compact": {
            const wt = p.state.id ? undefined : chatWorktree(p);
            const target = p.state.id ?? wt?.sessionId;
            if (!target) {
                p.response.markdown("Nothing to compact — this chat has no OpenCode session yet.");
                return { metadata: { kind: "compact" } };
            }
            p.response.progress(`Compacting \`${target}\`${wt ? ` (worktree \`${wt.branch}\`)` : ""} — OpenCode summarises the conversation…`);
            const work = (0, runs_1.compactSession)(target, wt ? wt.path : p.cwd, wt ? undefined : p.state.lastModel, true);
            const ok = p.token ? await (0, core_1.untilStop)(work, p.token) : await work;
            if (ok === undefined) {
                core_1.logChannel.appendLine(`[${(0, core_1.stamp)()}] /compact: stopped while waiting; the summary may still finish on the server`);
                return { metadata: { kind: "compact", cancelled: true } };
            }
            if (!ok) {
                p.response.markdown(`${(0, followups_1.mark)("fail")} Could not compact \`${target}\`. The debug log says why.`);
                p.response.button({ command: "opencodeCopilotBridge.showLog", title: "Show debug log" });
                return { metadata: { kind: "compact" } };
            }
            p.response.markdown(`${(0, followups_1.mark)("ok")} Compacted \`${target}\`` +
                (!wt && p.state.context ? ` (context was ${Math.round(p.state.context / 1000)}k)` : "") +
                `. The next ${wt ? "`/worktree` " : ""}turn continues from OpenCode's summary.`);
            return { metadata: { kind: "compact" } };
        }
        case "btw":
            return sideQuestion(p);
        case "undo":
        case "redo":
            return undoRedo(p, p.control);
        case "new":
            await (0, session_1.setActiveSession)(p.cwd, { turns: 0 });
            (0, session_1.refreshStatus)(p.cwd);
            p.response.markdown((p.state.id ? `${(0, followups_1.mark)("ok")} Started a fresh OpenCode session — \`${p.state.id}\` is closed. ` : (0, followups_1.mark)("ok") + " Started a fresh OpenCode session. ") +
                "Your next message starts from zero context.");
            p.response.button({
                command: "opencodeCopilotBridge.newChat",
                title: "Open a new chat"
            });
            return { metadata: { kind: "new", cwd: p.cwd } };
        case "model": {
            const settings = (0, core_1.config)();
            const chain = (0, context_1.uniqueModels)([settings.get("model", ""), ...(settings.get("fallbackModels", []) ?? [])], 4);
            const set = chain.length ? undefined : (0, env_1.openCodeConfigModel)(p.cwd);
            const info = (0, models_1.cachedModelInfo)();
            const listed = Object.keys(info);
            const pin = settings.get("model", "").trim();
            const level = (0, models_1.pinLevel)(settings);
            const row = (m, i) => `${i + 1}. ${(0, models_1.modelLabel)(m, info)}` +
                (m === pin && level ? ` · ${level} settings, chat only` : "") +
                (listed.length && !(0, core_1.own)(info, m) ? " · (not listed)" : "");
            const lines = [
                chain.length
                    ? `Model chain (first wins, rest are timeout fallbacks):\n\n${chain.map(row).join("\n")}`
                    : "No model pinned — OpenCode picks: " +
                        (set ? `a new session starts on ${(0, models_1.modelLabel)(set.model, info)} (${set.from})` : "a new session starts on OpenCode's default") +
                        ", and a session keeps the model it last ran on."
            ];
            if (p.state.lastModel) {
                lines.push(`This chat's session last ran on ${(0, models_1.modelLabel)(p.state.lastModel, info)}.`);
            }
            p.response.markdown(lines.join("\n\n"));
            p.response.button({ command: "opencodeCopilotBridge.setModel", title: "Change default model" });
            return { metadata: { kind: "model" } };
        }
        case "ping": {
            const settings = (0, core_1.config)();
            const exe = settings.get("executable", "opencode");
            const rows = ["| Check | Result |", "| --- | --- |"];
            let healthy = true;
            let resolvedTarget = "";
            try {
                const r = (0, proc_1.resolveExecutable)(exe);
                resolvedTarget = r.target;
                rows.push(`| executable | ${(0, followups_1.mark)("ok")} \`${r.target}\`${r.viaCmd ? " _(via cmd.exe)_" : ""} |`);
            }
            catch {
                healthy = false;
                rows.push(`| executable | ${(0, followups_1.mark)("fail")} \`${exe}\` not found on PATH |`);
            }
            if (resolvedTarget) {
                const version = (await (0, proc_1.runCapture)(exe, ["--version"], p.cwd, 6000)).trim();
                const major = (0, net_1.majorVersionNote)(exe, version);
                const ok = version && !/^error|timed out/i.test(version) && !major;
                healthy = healthy && Boolean(ok);
                rows.push(`| version | ${ok ? (0, followups_1.mark)("ok") : (0, followups_1.mark)("fail")} \`${(0, core_1.truncate)(version || "no output", 60)}\`${major ? ` — ${major}` : ""} |`);
            }
            const catalog = await (0, models_1.getModelCatalog)(exe, p.cwd);
            const serverBase = (0, net_1.knownServerBase)();
            try {
                if (!serverBase) {
                    throw new Error("no server of this window yet");
                }
                const health = await (0, oc_api_1.api)(serverBase).health(2000);
                const reported = typeof health.version === "string" ? ` · OpenCode ${(0, core_1.truncate)(health.version, 24)}` : "";
                let scope = "";
                try {
                    const mine = await (0, oc_api_1.api)(serverBase).sessionsRaw(p.cwd, 2500);
                    scope = ` · ${Array.isArray(mine) ? mine.length : 0} session(s) scoped to \`${p.folder.name}\``;
                }
                catch {
                }
                rows.push(`| server | ${(0, followups_1.mark)("ok")} healthy on ${serverBase?.replace(/^http:\/\//, "")}${reported}${scope} |`);
            }
            catch {
                const failed = (0, net_1.lastServeFailure)();
                if ((0, net_1.forgetDataFolderClash)(exe)) {
                    healthy = false;
                    rows.push(`| server | ${(0, followups_1.mark)("fail")} cannot start: OpenCode 1 cannot open its data folder, which OpenCode 2 created — README, *OpenCode 2*. The next message checks again. |`);
                }
                else if (failed) {
                    rows.push(`| server | ${(0, followups_1.mark)("warn")} not running — the last start failed: ${failed.replace(/\|/g, "\\|").replace(/`/g, "'")} |`);
                }
                else {
                    rows.push(`| server | not running _(started on demand)_ |`);
                }
            }
            rows.push(`| models | ${catalog.models.length && catalog.source !== "stale" ? (0, followups_1.mark)("ok") : (0, followups_1.mark)("warn")} ${catalog.models.length} via the **${catalog.source}** tier${catalog.source === "stale" ? " _(the refresh failed: debug log)_" : ""} |`);
            rows.push(`| workspace | \`${p.folder.name}\` |`);
            const env = (0, env_1.discoverOpenCodeEnv)(p.cwd);
            const counts = ["plugin", "hooks", "mcp", "command", "skill"]
                .map((k) => `${env.filter((i) => i.kind === k).length} ${k}`)
                .join(" · ");
            rows.push(`| environment | ${counts} — see \`/env\` |`);
            const tp = (0, prompt_1.planTimeout)();
            rows.push(`| timeout | ${tp.timeoutMs > 0 ? `${Math.round(tp.timeoutMs / 1000)}s wall clock` : "no wall-clock cap"} · ${tp.idleTimeoutMs ? `${Math.round(tp.idleTimeoutMs / 1000)}s idle` : "no idle cap"} _(${tp.reason})_ |`);
            p.response.markdown(`${healthy ? "**Bridge is reachable.**" : "**Bridge cannot reach OpenCode.**"}\n\n${rows.join("\n")}\n\n_No model was called, so this cost nothing._`);
            if (!healthy) {
                p.response.button({ command: "opencodeCopilotBridge.diagnose", title: "Run diagnostics" });
                p.response.button({ command: "opencodeCopilotBridge.showLog", title: "Show debug log" });
            }
            return { metadata: { kind: "ping", healthy } };
        }
        case "env": {
            const items = (0, env_1.discoverOpenCodeEnv)(p.cwd);
            p.response.markdown(`**OpenCode environment for \`${p.folder.name}\`**\n\n${(0, env_1.summariseEnv)(items)}`);
            if ((0, core_1.config)().get("gitScan", true) && !items.some((item) => item.kind === "mcp" && item.name === "git-scan")) {
                p.response.markdown("\n\ngitScan is configured separately for OpenCode. Run **OpenCode: gitScan config for opencode.json**, merge the snippet, then restart OpenCode. CLI runs with `pure` hide external MCP servers; the server transport does not apply `--pure`.");
            }
            p.response.button({ command: "opencodeCopilotBridge.diagnose", title: "Full diagnostics" });
            return { metadata: { kind: "env", items: items.length } };
        }
        case "session": {
            const wt = chatWorktree(p);
            const wtLine = wt
                ? `Worktree \`${wt.branch}\` in \`${(0, worktree_1.worktreeLabel)(wt.path)}\`${wt.sessionId ? ` · session \`${wt.sessionId}\`` : ""} — \`/worktree\` follow-ups continue it.`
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
                    p.state.toolOutputBytes ? `${(0, core_1.formatBytes)(p.state.toolOutputBytes)} tool output` : "",
                    p.state.lastModel ? `on \`${p.state.lastModel}\`` : "",
                    (0, models_1.contextNote)(p.state.context, p.state.lastModel)
                ].filter(Boolean);
                p.response.markdown(`Active session \`${p.state.id}\` · ${totals.join(" · ")}` +
                    ((0, session_1.threadScopeActive)(p.context) ? " — scoped to this chat." : ".") +
                    (wtLine ? `\n\n${wtLine}` : ""));
            }
            else {
                const elsewhere = (0, session_1.threadScopeActive)(p.context) ? (0, session_1.getActiveSession)(p.cwd).id : undefined;
                p.response.markdown(elsewhere
                    ? `No session in **this chat** yet — send a message to start one. ` +
                        `Session \`${elsewhere}\` belongs to another chat and is untouched.`
                    : "No active session yet — send a message to start one.");
            }
            return { metadata: { kind: "session", cwd: p.cwd } };
        }
        case "sessions":
            return (0, chat_sessions_1.handleSessions)({ cwd: p.cwd, folderName: p.folder.name, state: p.state, response: p.response, token: p.token });
        default:
            return undefined;
    }
}
async function serverFor(p, what) {
    let base;
    let why;
    try {
        base = await (0, net_1.ensureServer)(p.cwd, (text) => p.response.progress(text));
    }
    catch (error) {
        why = error;
    }
    if (!base) {
        p.response.markdown((0, net_1.isNotOpenCode1)(why) ? `${(0, followups_1.mark)("fail")} ${why.message}` : `${(0, followups_1.mark)("fail")} The OpenCode server is not reachable, so \`${what}\` cannot run.`);
        return undefined;
    }
    if ((0, oc_api_1.serverMajor)(base) < 2) {
        p.response.markdown(`${(0, followups_1.mark)("fail")} \`${what}\` needs OpenCode 2: this chat's server is OpenCode ${(0, oc_api_1.serverMajor)(base)}.`);
        return undefined;
    }
    return base;
}
const failed = (p, what, error) => {
    const status = error?.status;
    const text = error instanceof Error ? error.message : String(error);
    core_1.logChannel.appendLine(`[${(0, core_1.stamp)()}] ${what} failed: ${(0, net_1.plainError)(text)}`);
    p.response.markdown(status === 409 || /SessionBusy|is busy/i.test(text)
        ? `${(0, followups_1.mark)("warn")} \`${p.state.id}\` is still running. \`/stop\` it, or wait for it to finish, then \`${what}\` again.`
        : `${(0, followups_1.mark)("fail")} \`${what}\` failed: ${(0, core_1.truncate)((0, net_1.plainError)(text), 200)}`);
};
async function sideQuestion(p) {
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
        const work = (0, oc_api_1.api)(base).sessionGenerate(p.cwd, p.state.id, question, SIDE_TIMEOUT_MS);
        const answer = p.token ? await (0, core_1.untilStop)(work, p.token) : await work;
        if (answer === undefined) {
            core_1.logChannel.appendLine(`[${(0, core_1.stamp)()}] /btw: stopped while waiting`);
            return { metadata: { kind: "btw", cancelled: true } };
        }
        const ms = Date.now() - started;
        const t = answer.tokens;
        core_1.logChannel.appendLine(`[${(0, core_1.stamp)()}] btw: ${p.state.id} answered in ${ms} ms · tokens in/out: ${t?.input ?? "?"}/${t?.output ?? "?"} · cost: $${answer.cost.toFixed(4)}`);
        p.response.markdown(answer.text.trim() || "_OpenCode returned no text._");
        p.response.markdown(`\n\n> ${(0, followups_1.mark)("step")} Side answer: not added to the session · ${(0, core_1.secs)(ms)}` +
            (t?.output ? ` · ${t.output} tokens out` : "") +
            (answer.cost > 0 ? ` · \\$${answer.cost.toFixed(answer.cost < 0.1 ? 4 : 2)}` : ""));
    }
    catch (error) {
        failed(p, "/btw", error);
    }
    return { metadata: { kind: "btw" } };
}
const SIDE_TIMEOUT_MS = 180000;
async function undoRedo(p, what) {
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
        if (await (0, runs_1.sessionBusy)(base, id, p.cwd)) {
            failed(p, slash, Object.assign(new Error("SessionBusy"), { status: 409 }));
            return { metadata: { kind: what } };
        }
        const { revert, users } = await (0, oc_api_1.api)(base).sessionRevertState(p.cwd, id, 5000);
        const at = revert ? users.findIndex((u) => u.id === revert) : -1;
        if (what === "undo") {
            const target = revert ? (at >= 0 ? users[at + 1] : undefined) : users[0];
            if (!target) {
                p.response.markdown(revert ? `Nothing more to undo in \`${id}\`: its first message is undone already. \`/redo\` puts it back.` : `Nothing to undo — \`${id}\` has no message yet.`);
                return { metadata: { kind: revert ? "undo" : "idle" } };
            }
            const files = await (0, oc_api_1.api)(base).sessionRevert(p.cwd, id, target.id, 15000);
            core_1.logChannel.appendLine(`[${(0, core_1.stamp)()}] undo: ${id} back to before ${target.id}, files: ${files.map((f) => f.file).join(", ") || "none"}`);
            p.response.markdown(`${(0, followups_1.mark)("ok")} Undid "${(0, core_1.truncate)(target.text.replace(/\s+/g, " ").trim(), 60)}" in \`${id}\`` +
                (revert ? " (and what was undone after it)" : "") +
                `. ${filesLine(files)}\n\n` +
                "Your next message continues from before it and makes this final; `/redo` puts it back. Copilot's chat above still shows it.");
            return { metadata: { kind: "undo" } };
        }
        if (!revert || at < 0) {
            p.response.markdown(`Nothing to redo in \`${id}\`: nothing is undone${revert ? "" : ", or a message after `/undo` made it final"}.`);
            return { metadata: { kind: "redo" } };
        }
        const next = at > 0 ? users[at - 1] : undefined;
        if (next) {
            const files = await (0, oc_api_1.api)(base).sessionRevert(p.cwd, id, next.id, 15000);
            core_1.logChannel.appendLine(`[${(0, core_1.stamp)()}] redo: ${id} forward to before ${next.id}, still undone: ${files.map((f) => f.file).join(", ") || "none"}`);
            p.response.markdown(`${(0, followups_1.mark)("ok")} Put back "${(0, core_1.truncate)(users[at].text.replace(/\s+/g, " ").trim(), 60)}" in \`${id}\`. Still undone after it: "${(0, core_1.truncate)(next.text.replace(/\s+/g, " ").trim(), 60)}" — \`/redo\` again for that.`);
            return { metadata: { kind: "undo" } };
        }
        await (0, oc_api_1.api)(base).sessionUnrevert(p.cwd, id, 15000);
        core_1.logChannel.appendLine(`[${(0, core_1.stamp)()}] redo: ${id} revert cleared`);
        p.response.markdown(`${(0, followups_1.mark)("ok")} Put back "${(0, core_1.truncate)(users[at].text.replace(/\s+/g, " ").trim(), 60)}" in \`${id}\`, files included. Nothing is undone now.`);
        return { metadata: { kind: "redo" } };
    }
    catch (error) {
        failed(p, slash, error);
        return { metadata: { kind: what } };
    }
}
const filesLine = (files) => files.length
    ? `Files changed back: ${files.slice(0, 8).map((f) => `\`${f.file}\`${f.status ? ` (${f.status})` : ""}`).join(", ")}${files.length > 8 ? ` and ${files.length - 8} more` : ""}.`
    : "No file changes.";
//# sourceMappingURL=chat-commands.js.map