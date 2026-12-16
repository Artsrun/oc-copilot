// The server transport: POST the prompt to the warm `opencode serve`, stream
// its events from the shared SSE demux, answer every ask of the session and its
// subagents, abort on silence or Stop.
import { delay, logChannel, stamp, truncate } from "./core";
import { mark } from "./followups";
import { connectSse, ensureServer, markPromptSent, sessionIdFromEvent } from "./net";
import { api } from "./oc-api";
import { QUOTA_SPENT, RATE_LIMITED, RunMetrics, RunOptions, StepRecord, TokenUsage, contextOf } from "./metrics";
import { watchFamily } from "./asks";
import { EmitCursor, addSubagents, applyPartDelta, applyServerPart, blankMetrics, noteModel, notePartKind, partDeltaOf, providerRetryOf } from "./run-steps";
import { abortChildren, applyTurnPermission, assertReadOnly, noteTurnPermission, serverEnforcement, sessionPath, sessionRules } from "./server-session";
import { RunTrace, endRun, traced } from "./trace";

interface ServerMessageResponse {
    info?: {
        tokens?: TokenUsage;
        cost?: number;
        sessionID?: string;
        providerID?: string;
        modelID?: string;
    };
    parts?: Array<Record<string, unknown>>;
}

// Server transport: POST the prompt to the warm serve instance, but subscribe to
// SSE first so tokens/tools stream instead of arriving only when the POST ends.
// Each run is a trace of its own (trace.ts): its requests carry it, its span ends here.
export function runOpenCodeServer(options: RunOptions): Promise<RunMetrics> {
    return traced(async (run) => {
        try {
            const metrics = await runServer(options, run);
            const outcome = metrics.error ? "error" : metrics.timedOut ? "timeout" : metrics.cancelled || options.token?.isCancellationRequested ? "cancelled" : "done";
            endRun(run, { agent: options.agent, model: metrics.model ?? options.model, readOnly: Boolean(options.readOnly), outcome });
            return metrics;
        } catch (error) {
            endRun(run, { agent: options.agent, model: options.model, readOnly: Boolean(options.readOnly), outcome: "error" });
            throw error;
        }
    });
}

async function runServer(options: RunOptions, run: RunTrace): Promise<RunMetrics> {
    const started = Date.now();
    // Same silence detection as the CLI runner. `transport: auto` sends `plan`
    // here, and a tool call that blocks (a `python -c` waiting on stdin, a host
    // that accepts and never answers) would otherwise hold the whole turn.
    const idleMs = options.idleTimeoutMs ?? 0;
    let lastEventAt = Date.now();
    const markServerActive = (): void => {
        lastEventAt = Date.now();
    };
    const metrics: RunMetrics = blankMetrics(options.sessionId);
    // Parity with runOpenCode: composeVisibleAnswer names the cap only if recorded.
    metrics.appliedTimeoutMs = options.timeoutMs;
    const emitted = new Map<string, number>();
    const tools = new Map<string, StepRecord>();
    const cursor: EmitCursor = { n: 0, last: {} };
    // Part id → type, for the deltas that name only the id.
    const partKinds = new Map<string, string>();
    let lastRetry = -1;
    // The run given up for a reason found in its events (a rate limit to hand off),
    // raced beside the prompt as the idle watchdog is.
    let giveUp: (error: Error) => void = () => undefined;
    const givenUp = new Promise<never>((_, reject) => {
        giveUp = reject;
    });
    givenUp.catch(() => undefined);
    // Set while the bridge aborts its own run: the MessageAbortedError that
    // follows is ours, not OpenCode's error to show.
    let aborting = false;

    const base = options.serverUrl ?? (await ensureServer(options.cwd));

    const readOnly = Boolean(options.readOnly);
    if (readOnly) {
        metrics.readOnlyEnforcement = await serverEnforcement(base, options.cwd, options.agent ?? "plan");
        assertReadOnly(metrics.readOnlyEnforcement);
    }
    let sessionId = options.sessionId;
    if (!sessionId) {
        const permission = await sessionRules(base, options.cwd, readOnly);
        // Scoped to THIS workspace (./oc-api), so a server started by another VS
        // Code window cannot silently root the run in its own checkout.
        const created = await api(base).sessionCreate(options.cwd, { title: truncate(options.task, 60), permission });
        sessionId = created.id;
        noteTurnPermission(base, sessionId, permission, options.cwd);
    } else {
        await applyTurnPermission(base, options.cwd, sessionId, readOnly, options.agent);
    }
    metrics.sessionId = sessionId;
    metrics.traceId = run.traceId;
    run.sessionId = sessionId;
    const mine = sessionId;

    const body: Record<string, unknown> = { parts: [{ type: "text", text: options.task }] };
    if (options.agent) {
        body.agent = options.agent;
    }
    if (options.model) {
        const i = options.model.indexOf("/");
        if (i > 0) {
            body.model = { providerID: options.model.slice(0, i), modelID: options.model.slice(i + 1) };
        }
    }
    // Sent every turn: OpenCode resets a session to "default" on a prompt without one.
    if (options.variant) {
        body.variant = options.variant;
    }

    logChannel.appendLine(
        `[${stamp()}] → server ${base}${sessionPath(sessionId, "message")} ` +
        `(agent=${options.agent ?? "-"} model=${options.model ?? "-"}${options.variant ? ` variant=${options.variant}` : ""}) trace=${run.traceId}`
    );

    // Subscribe before posting, or the first events are missed; the fixed delay
    // bounds a server that never reports "connected".
    let attached: () => void = () => undefined;
    const subscribed = new Promise<void>((resolve) => {
        attached = resolve;
    });
    const sse = connectSse(
        base,
        (ev) => {
            // The demux also hands out unattributed events (server.heartbeat,
            // ~10s): only this session's own events reset the idle cap.
            if (sessionIdFromEvent(ev) === mine) {
                markServerActive();
            }
            const props = (ev.properties as Record<string, unknown> | undefined) ?? ev;
            const part = (props.part ?? ev.part) as Record<string, unknown> | undefined;
            const type = ev.type as string | undefined;
            notePartKind(part, partKinds);
            const delta = partDeltaOf(ev, mine, partKinds);
            if (delta) {
                applyPartDelta(delta, metrics, options, started, emitted);
                return;
            }
            const retry = providerRetryOf(ev, mine);
            if (retry) {
                if (retry.attempt !== lastRetry) {
                    lastRetry = retry.attempt;
                    logChannel.appendLine(`[${stamp()}] ${mark("quiet")} provider retry ${retry.attempt}: ${retry.message || "no reason given"}`);
                    if (RATE_LIMITED.test(retry.message)) {
                        metrics.rateLimits = (metrics.rateLimits ?? 0) + 1;
                        // Another model is left: waiting out a rate limit costs minutes (5 retries,
                        // 100 s in Jan's 2026-11-30 log), the handoff seconds.
                        const at = options.rateLimitHandoffAt;
                        if (at && metrics.rateLimits >= at) {
                            giveUp(Object.assign(new Error(`rate-limited ${metrics.rateLimits} times`), { code: "ERATELIMIT_BRIDGE" }));
                        }
                    }
                }
                options.onRetry?.(retry);
                return;
            }
            noteModel(ev, metrics);
            if (type === "session.error" && !aborting) {
                const err = (props.error ?? props.message ?? ev.error) as
                    | { message?: string; name?: string }
                    | string
                    | undefined;
                const text =
                    typeof err === "string" ? err : err?.message ?? err?.name ?? "unknown session error";
                metrics.error = text;
                logChannel.appendLine(`[${stamp()}] ${mark("fail")} session.error: ${metrics.error}`);
                // Not retried by OpenCode (2.4.3, 2.5.1): a chain hands off at once (chat-turn).
                if ((typeof err === "object" && err?.name === "provider.quota") || QUOTA_SPENT.test(text)) {
                    metrics.quotaExceeded = true;
                    const wait = typeof err === "object" ? (err as { data?: { retryAfterMs?: unknown } }).data?.retryAfterMs : undefined;
                    if (typeof wait === "number" && wait > 0) {
                        metrics.retryAfterMs = wait;
                    }
                }
            }
            if (part && (type === "message.part.updated" || type === undefined || type.startsWith("message"))) {
                applyServerPart(part, metrics, options, started, emitted, tools, cursor);
            }
            if (type === "text" || type === "reasoning" || type === "tool_use" || type === "tool") {
                applyServerPart(
                    part ?? { type, text: (ev as { text?: string }).text, tool: (ev as { tool?: string }).tool, state: ev.state },
                    metrics,
                    options,
                    started,
                    emitted,
                    tools,
                    cursor
                );
            }
        },
        (status) => {
            if (status === "connected") {
                attached();
            }
        },
        sessionId
    );
    // The bridge is the client here: it answers every ask (see headless asks).
    const family = watchFamily(
        base,
        options.cwd,
        mine,
        { permissions: true, autoApprove: options.autoApprove && !readOnly },
        { onActivity: markServerActive, onSubagent: options.onSubagent }
    );
    let closed = false;
    const closeStreams = (): void => {
        if (closed) {
            return;
        }
        closed = true;
        sse.close();
        addSubagents(metrics, family.children(), family.childCost());
        family.close();
    };

    // The 80ms is the bound, not the wait: a server that accepts the subscription
    // socket and never answers it must not hold the turn.
    await Promise.race([subscribed, delay(80)]);

    let resp: ServerMessageResponse | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    let idleFired = false;
    try {
        const pending = api(base).sessionPrompt<ServerMessageResponse>(options.cwd, sessionId, body, options.timeoutMs, options.token);
        if (idleMs > 0) {
            // A tool the server reports running earns toolQuietMs, as on the CLI.
            const toolQuietMs = Math.max(0, options.toolQuietMs ?? 0);
            const watchdog = new Promise<never>((_, reject) => {
                idleTimer = setInterval(() => {
                    const quietFor = Date.now() - lastEventAt;
                    const running = [...tools.values()].find((s) => s.status === "running");
                    const cap = running && toolQuietMs > idleMs ? toolQuietMs : idleMs;
                    if (quietFor >= cap) {
                        idleFired = true;
                        if (running) {
                            metrics.stuckTool = running.tool;
                        }
                        const err = new Error(`no output for ${Math.round(quietFor / 1000)}s`) as Error & {
                            code?: string;
                        };
                        err.code = "ETIMEDOUT_BRIDGE";
                        reject(err);
                    }
                }, 1000);
                idleTimer.unref?.();
            });
            resp = await Promise.race([pending, watchdog, givenUp]);
        } else {
            resp = await Promise.race([pending, givenUp]);
        }
    } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "ETIMEDOUT_BRIDGE" || code === "ECANCELLED_BRIDGE" || code === "ERATELIMIT_BRIDGE") {
            // A rate limit handed off is a stall to the attempt loop: timed out, the next model.
            metrics.timedOut = code !== "ECANCELLED_BRIDGE";
            if (idleFired) {
                metrics.idleTimeout = true;
                logChannel.appendLine(`[${stamp()}] ${mark("quiet")} ${(error as Error).message} — aborting the server run`);
            }
            if (code === "ERATELIMIT_BRIDGE") {
                metrics.rateLimited = true;
                logChannel.appendLine(`[${stamp()}] ${mark("quiet")} ${(error as Error).message} — aborting the server run for the next model`);
            }
            // Bounded, and not awaited after Stop (the host allows one second).
            aborting = true;
            const abort = api(base).sessionAbort(options.cwd, sessionId, 5000).catch(() => undefined);
            // Its subagents too, never awaited: the ids the stream showed, and
            // whatever /children adds.
            void abortChildren(base, sessionId, options.cwd, family.children());
            if (code !== "ECANCELLED_BRIDGE") {
                await abort;
            }
            metrics.totalMs = Date.now() - started;
            logChannel.appendLine(`[${stamp()}] server run ${metrics.timedOut ? "timed out" : "cancelled"}`);
            closeStreams();
            return metrics;
        }
        closeStreams();
        throw error;
    } finally {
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
            // The last step-finish part set metrics.context; resp.info.tokens is the
            // fallback when a server omits step-finish tokens.
            metrics.context = metrics.context || contextOf(tk);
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

        // Each part that adds anything marks the first byte (run-steps markFirstByte).
        (resp.parts ?? []).forEach((part, i) => {
            applyServerPart(part, metrics, options, started, emitted, tools, cursor, i + 1);
        });

        metrics.totalMs = Date.now() - started;
        return metrics;
    } catch (error) {
        // The answer came back: whatever broke here, the prompt was delivered.
        throw markPromptSent(error, sessionId);
    } finally {
        // Reached on the happy path and on any throw from the response walk
        // above; a leaked subscriber keeps the shared socket open for the
        // lifetime of the window.
        closeStreams();
    }
}
