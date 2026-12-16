"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.runOpenCodeServer = runOpenCodeServer;
const core_1 = require("./core");
const followups_1 = require("./followups");
const net_1 = require("./net");
const oc_api_1 = require("./oc-api");
const metrics_1 = require("./metrics");
const asks_1 = require("./asks");
const run_steps_1 = require("./run-steps");
const server_session_1 = require("./server-session");
const trace_1 = require("./trace");
function runOpenCodeServer(options) {
    return (0, trace_1.traced)(async (run) => {
        try {
            const metrics = await runServer(options, run);
            const outcome = metrics.error ? "error" : metrics.timedOut ? "timeout" : metrics.cancelled || options.token?.isCancellationRequested ? "cancelled" : "done";
            (0, trace_1.endRun)(run, { agent: options.agent, model: metrics.model ?? options.model, readOnly: Boolean(options.readOnly), outcome });
            return metrics;
        }
        catch (error) {
            (0, trace_1.endRun)(run, { agent: options.agent, model: options.model, readOnly: Boolean(options.readOnly), outcome: "error" });
            throw error;
        }
    });
}
async function runServer(options, run) {
    const started = Date.now();
    const idleMs = options.idleTimeoutMs ?? 0;
    let lastEventAt = Date.now();
    const markServerActive = () => {
        lastEventAt = Date.now();
    };
    const metrics = (0, run_steps_1.blankMetrics)(options.sessionId);
    metrics.appliedTimeoutMs = options.timeoutMs;
    const emitted = new Map();
    const tools = new Map();
    const cursor = { n: 0, last: {} };
    const partKinds = new Map();
    let lastRetry = -1;
    let giveUp = () => undefined;
    const givenUp = new Promise((_, reject) => {
        giveUp = reject;
    });
    givenUp.catch(() => undefined);
    let aborting = false;
    const base = options.serverUrl ?? (await (0, net_1.ensureServer)(options.cwd));
    const readOnly = Boolean(options.readOnly);
    if (readOnly) {
        metrics.readOnlyEnforcement = await (0, server_session_1.serverEnforcement)(base, options.cwd, options.agent ?? "plan");
        (0, server_session_1.assertReadOnly)(metrics.readOnlyEnforcement);
    }
    let sessionId = options.sessionId;
    if (!sessionId) {
        const permission = await (0, server_session_1.sessionRules)(base, options.cwd, readOnly);
        const created = await (0, oc_api_1.api)(base).sessionCreate(options.cwd, { title: (0, core_1.truncate)(options.task, 60), permission });
        sessionId = created.id;
        (0, server_session_1.noteTurnPermission)(base, sessionId, permission, options.cwd);
    }
    else {
        await (0, server_session_1.applyTurnPermission)(base, options.cwd, sessionId, readOnly, options.agent);
    }
    metrics.sessionId = sessionId;
    metrics.traceId = run.traceId;
    run.sessionId = sessionId;
    const mine = sessionId;
    const body = { parts: [{ type: "text", text: options.task }] };
    if (options.agent) {
        body.agent = options.agent;
    }
    if (options.model) {
        const i = options.model.indexOf("/");
        if (i > 0) {
            body.model = { providerID: options.model.slice(0, i), modelID: options.model.slice(i + 1) };
        }
    }
    if (options.variant) {
        body.variant = options.variant;
    }
    core_1.logChannel.appendLine(`[${(0, core_1.stamp)()}] → server ${base}${(0, server_session_1.sessionPath)(sessionId, "message")} ` +
        `(agent=${options.agent ?? "-"} model=${options.model ?? "-"}${options.variant ? ` variant=${options.variant}` : ""}) trace=${run.traceId}`);
    let attached = () => undefined;
    const subscribed = new Promise((resolve) => {
        attached = resolve;
    });
    const sse = (0, net_1.connectSse)(base, (ev) => {
        if ((0, net_1.sessionIdFromEvent)(ev) === mine) {
            markServerActive();
        }
        const props = ev.properties ?? ev;
        const part = (props.part ?? ev.part);
        const type = ev.type;
        (0, run_steps_1.notePartKind)(part, partKinds);
        const delta = (0, run_steps_1.partDeltaOf)(ev, mine, partKinds);
        if (delta) {
            (0, run_steps_1.applyPartDelta)(delta, metrics, options, started, emitted);
            return;
        }
        const retry = (0, run_steps_1.providerRetryOf)(ev, mine);
        if (retry) {
            if (retry.attempt !== lastRetry) {
                lastRetry = retry.attempt;
                core_1.logChannel.appendLine(`[${(0, core_1.stamp)()}] ${(0, followups_1.mark)("quiet")} provider retry ${retry.attempt}: ${retry.message || "no reason given"}`);
                if (metrics_1.RATE_LIMITED.test(retry.message)) {
                    metrics.rateLimits = (metrics.rateLimits ?? 0) + 1;
                    const at = options.rateLimitHandoffAt;
                    if (at && metrics.rateLimits >= at) {
                        giveUp(Object.assign(new Error(`rate-limited ${metrics.rateLimits} times`), { code: "ERATELIMIT_BRIDGE" }));
                    }
                }
            }
            options.onRetry?.(retry);
            return;
        }
        (0, run_steps_1.noteModel)(ev, metrics);
        if (type === "session.error" && !aborting) {
            const err = (props.error ?? props.message ?? ev.error);
            const text = typeof err === "string" ? err : err?.message ?? err?.name ?? "unknown session error";
            metrics.error = text;
            core_1.logChannel.appendLine(`[${(0, core_1.stamp)()}] ${(0, followups_1.mark)("fail")} session.error: ${metrics.error}`);
            if ((typeof err === "object" && err?.name === "provider.quota") || metrics_1.QUOTA_SPENT.test(text)) {
                metrics.quotaExceeded = true;
                const wait = typeof err === "object" ? err.data?.retryAfterMs : undefined;
                if (typeof wait === "number" && wait > 0) {
                    metrics.retryAfterMs = wait;
                }
            }
        }
        if (part && (type === "message.part.updated" || type === undefined || type.startsWith("message"))) {
            (0, run_steps_1.applyServerPart)(part, metrics, options, started, emitted, tools, cursor);
        }
        if (type === "text" || type === "reasoning" || type === "tool_use" || type === "tool") {
            (0, run_steps_1.applyServerPart)(part ?? { type, text: ev.text, tool: ev.tool, state: ev.state }, metrics, options, started, emitted, tools, cursor);
        }
    }, (status) => {
        if (status === "connected") {
            attached();
        }
    }, sessionId);
    const family = (0, asks_1.watchFamily)(base, options.cwd, mine, { permissions: true, autoApprove: options.autoApprove && !readOnly }, { onActivity: markServerActive, onSubagent: options.onSubagent });
    let closed = false;
    const closeStreams = () => {
        if (closed) {
            return;
        }
        closed = true;
        sse.close();
        (0, run_steps_1.addSubagents)(metrics, family.children(), family.childCost());
        family.close();
    };
    await Promise.race([subscribed, (0, core_1.delay)(80)]);
    let resp;
    let idleTimer;
    let idleFired = false;
    try {
        const pending = (0, oc_api_1.api)(base).sessionPrompt(options.cwd, sessionId, body, options.timeoutMs, options.token);
        if (idleMs > 0) {
            const toolQuietMs = Math.max(0, options.toolQuietMs ?? 0);
            const watchdog = new Promise((_, reject) => {
                idleTimer = setInterval(() => {
                    const quietFor = Date.now() - lastEventAt;
                    const running = [...tools.values()].find((s) => s.status === "running");
                    const cap = running && toolQuietMs > idleMs ? toolQuietMs : idleMs;
                    if (quietFor >= cap) {
                        idleFired = true;
                        if (running) {
                            metrics.stuckTool = running.tool;
                        }
                        const err = new Error(`no output for ${Math.round(quietFor / 1000)}s`);
                        err.code = "ETIMEDOUT_BRIDGE";
                        reject(err);
                    }
                }, 1000);
                idleTimer.unref?.();
            });
            resp = await Promise.race([pending, watchdog, givenUp]);
        }
        else {
            resp = await Promise.race([pending, givenUp]);
        }
    }
    catch (error) {
        const code = error.code;
        if (code === "ETIMEDOUT_BRIDGE" || code === "ECANCELLED_BRIDGE" || code === "ERATELIMIT_BRIDGE") {
            metrics.timedOut = code !== "ECANCELLED_BRIDGE";
            if (idleFired) {
                metrics.idleTimeout = true;
                core_1.logChannel.appendLine(`[${(0, core_1.stamp)()}] ${(0, followups_1.mark)("quiet")} ${error.message} — aborting the server run`);
            }
            if (code === "ERATELIMIT_BRIDGE") {
                metrics.rateLimited = true;
                core_1.logChannel.appendLine(`[${(0, core_1.stamp)()}] ${(0, followups_1.mark)("quiet")} ${error.message} — aborting the server run for the next model`);
            }
            aborting = true;
            const abort = (0, oc_api_1.api)(base).sessionAbort(options.cwd, sessionId, 5000).catch(() => undefined);
            void (0, server_session_1.abortChildren)(base, sessionId, options.cwd, family.children());
            if (code !== "ECANCELLED_BRIDGE") {
                await abort;
            }
            metrics.totalMs = Date.now() - started;
            core_1.logChannel.appendLine(`[${(0, core_1.stamp)()}] server run ${metrics.timedOut ? "timed out" : "cancelled"}`);
            closeStreams();
            return metrics;
        }
        closeStreams();
        throw error;
    }
    finally {
        if (idleTimer) {
            clearInterval(idleTimer);
        }
    }
    try {
        if (resp.info?.providerID && resp.info.modelID) {
            metrics.model = `${resp.info.providerID}/${resp.info.modelID}`;
        }
        const tk = resp.info?.tokens;
        if (tk) {
            metrics.context = metrics.context || (0, metrics_1.contextOf)(tk);
            metrics.tokens.input += tk.input ?? 0;
            metrics.tokens.output += tk.output ?? 0;
            metrics.tokens.reasoning += tk.reasoning ?? 0;
            metrics.tokens.total += tk.total ?? 0;
            metrics.tokens.cache.read += tk.cache?.read ?? 0;
            metrics.tokens.cache.write += tk.cache?.write ?? 0;
        }
        if (resp.info?.cost !== undefined) {
            metrics.cost += resp.info.cost ?? 0;
        }
        (resp.parts ?? []).forEach((part, i) => {
            (0, run_steps_1.applyServerPart)(part, metrics, options, started, emitted, tools, cursor, i + 1);
        });
        metrics.totalMs = Date.now() - started;
        return metrics;
    }
    catch (error) {
        throw (0, net_1.markPromptSent)(error, sessionId);
    }
    finally {
        closeStreams();
    }
}
//# sourceMappingURL=run-server.js.map