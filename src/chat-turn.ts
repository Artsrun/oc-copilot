// A chat turn after the gates (./chat): the live line, the attempts and the
// ladder that recovers a failed one (stale session, dead server, dead attach,
// model stall), then the answer, the session's books, autocompact and the
// chips. The router decides what to run and hands it over as a Turn.
import * as vscode from "vscode";
import { logChannel, own, secs, Settings, stamp, truncate, untilStop } from "./core";
import { setStatus } from "./host";
import { mark, prompt as promptText } from "./followups";
import { ChatKind, RATE_LIMITED, RunMetrics, RunOptions, StepRecord, finalizeStepStatuses, toolOutputBytes } from "./metrics";
import { composeVisibleAnswer, createEchoGate, createLeakGate, isPromptEcho, metricsLogLine, scrubLeakedContext, turnFooter } from "./format";
import { createFileLinker, emitAnswerParts, emitReferences, stepUris } from "./context";
import { dataFolderRefusal, isDataFolderClash, isIdentityUnknown, isNotOpenCode1, openCode1Deprecation, openCode1Refusal, plainError, promptSentTo, versionNotice, warmServer } from "./net";
import { isTurnPermissionError } from "./server-session";
import { planAgentNotice, planAgentSetting, resolvePlanAgent } from "./agents";
import { enforcedReadOnlyNotice } from "./enforce";
import { SessionState, notifyIfSlow, refreshStatus, rememberHandoffReturn, setActiveSession } from "./session";
import {
    abortServerRun,
    compactSession,
    compactionInFlight,
    contextOverflowing,
    createServerSession,
    isAttachFailure,
    isMissingSessionError,
    isMissingSessionRun,
    restartAfterMissingSession,
    runOpenCode,
    runOpenCodeServer,
    safeSessionId,
    sessionBusy
} from "./runs";
import { cachedModelInfo, higherEffort, modelAfterRateLimit } from "./models";
import { Heartbeat, rememberFollowups, startHeartbeat, suggestFollowups, thoughtLine } from "./chat-boot";

/** What the route and the gates decided: the turn reads nothing from the request again. */
export interface Turn {
    response: vscode.ChatResponseStream;
    token: vscode.CancellationToken;
    /** The settings as the turn began. */
    settings: Settings;
    state: SessionState;
    cwd: string;
    kind: ChatKind;
    agentLabel: "dev" | "plan";
    isBuild: boolean;
    devAgent: string;
    task: string;
    /** The task with the attachments and merged lanes folded in. */
    taskForModel: string;
    /** What a replay of this turn sends back (a failed launch carries it). */
    replay: string;
    executable: string;
    pure: boolean;
    useServer: boolean;
    attachDev: boolean;
    timeoutMs: number;
    idleTimeoutMs: number;
    /** The model this turn names, if any. */
    model: string | undefined;
    settingPin: string | undefined;
    /** What a handoff's way back is keyed by. */
    agentKey: string;
    /** The model, then each fallback: one attempt per entry. */
    chain: Array<string | undefined>;
    variantFor: (attempt: number) => string | undefined;
    continuing: boolean;
}

/** What opening the turn left running. */
interface Live {
    beat: Heartbeat;
    linker: ReturnType<typeof createFileLinker>;
    /** What happens before the model sees the task, logged as `pre-run:`. */
    preRun: string[];
    timed: <T>(label: string, work: () => Promise<T>) => Promise<T>;
    attachUrl: string | undefined;
    /** The heartbeat's opening line: what the live line goes back to after a provider retry. */
    opening: string;
}

/** What the run starts from. */
interface Ready {
    sessionId: string | undefined;
    guardBase: string | undefined;
    agent: string;
}

/** Stop came before the run started: the turn is over. */
interface Stopped {
    result: vscode.ChatResult;
}

/** What the attempts leave for finishing the turn. */
interface Outcome {
    metrics: RunMetrics | undefined;
    answer: string;
    streamed: boolean;
    sessionId: string | undefined;
    sessionRestarted: boolean;
    lastAttempt: number;
    /** The first attempt's model: the way back after an unpinned handoff. */
    firstModel: string | undefined;
}

// How long a turn waits for this window's summary of its session before the
// busy policy applies: one model pass over the context, 10–40 s typically.
const SUMMARY_WAIT_MS = 60000;
// The turn-count autocompact needs this much context: summarising a small
// session costs a model pass and loses detail for nothing.
const COMPACT_MIN_TOKENS = 20000;

export async function runTurn(t: Turn): Promise<vscode.ChatResult> {
    const live = await openTurn(t);
    try {
        const ready = await prepareRun(t, live);
        if ("result" in ready) {
            return ready.result;
        }
        return await finishTurn(t, live, await runAttempts(t, live, ready));
    } catch (error) {
        return await failTurn(t, live, error);
    }
}

// The line the user sees while the server starts and the heartbeat after it.
async function openTurn(t: Turn): Promise<Live> {
    const { response, token, cwd, agentLabel, continuing, model, timeoutMs, useServer, attachDev } = t;
    // A plain progress line on purpose: the host hides it once the next part follows.
    if (!useServer && attachDev) {
        response.progress("Connecting to the OpenCode server…");
    }
    const preRun: string[] = [];
    const timed = async <T>(label: string, work: () => Promise<T>): Promise<T> => {
        const began = Date.now();
        try {
            return await work();
        } finally {
            preRun.push(`${label} ${Date.now() - began}ms`);
        }
    };
    const attachUrl = !useServer && attachDev ? await untilStop(timed("server", () => warmServer(cwd, (text) => response.progress(text))), token) : undefined;

    const opening =
        `${continuing ? "Continuing" : "Starting"} the OpenCode ${agentLabel} session` +
        (useServer ? " via server" : attachUrl ? " via server (attached)" : " via cli") +
        (model ? ` (${model})` : "");
    const beat = startHeartbeat(response, opening, timeoutMs, cwd, agentLabel);
    // `src/cart.ts:42` in the answer becomes a pill that opens the file.
    const linker = createFileLinker(cwd);
    return { beat, linker, preRun, timed, attachUrl, opening };
}

// Before the first attempt: the session, the server, the agent, and a busy
// session. Stop coming first ends the turn there.
async function prepareRun(t: Turn, live: Live): Promise<Ready | Stopped> {
    const { response, token, settings, state, cwd, kind, agentLabel, isBuild, devAgent, task, useServer, executable } = t;
    const { beat, preRun, timed, attachUrl } = live;
    const busyPolicy = settings.get<string>("busySessionPolicy", "abort");
    let sessionId: string | undefined = state.id;
    // Not OpenCode 1: nothing runs through it. A CLI or attached turn always
    // would; a server turn only when no OpenCode 1 server answered (below).
    const refused = openCode1Refusal(executable);
    if (refused && !useServer) {
        throw refused;
    }
    // A 1.x whose data folder is OpenCode 2's fails every spawn alike: refused at once.
    const clashed = dataFolderRefusal(executable);
    if (clashed) {
        throw clashed;
    }

    // An attached run needs its session id first, for the SSE liveness feed.
    if (attachUrl && !sessionId && !token.isCancellationRequested) {
        try {
            sessionId = await timed("session", () => createServerSession(attachUrl, cwd, task, !isBuild));
        } catch (error) {
            logChannel.appendLine(`[${stamp()}] could not pre-create a session, the run creates one: ${error}`);
        }
    }

    // Never queue silently behind a run nobody watches (busySessionPolicy).
    const guardBase = attachUrl ?? (useServer ? await untilStop(timed("server", () => warmServer(cwd, (text) => response.progress(text))), token) : undefined);
    // The start may just have found it out (a web page for a health answer).
    const refusedNow = guardBase ? undefined : openCode1Refusal(executable) ?? dataFolderRefusal(executable);
    if (refusedNow) {
        throw refusedNow;
    }
    const versionNote = guardBase ? versionNotice(guardBase) : undefined;
    if (versionNote) {
        response.markdown(`> ${mark("warn")} ${versionNote}\n\n`);
    }
    // planAgent only once OpenCode lists it: the CLI runs an unknown name
    // as BUILD (REFS "Read-only turns"). Raced against Stop.
    const planChoice = isBuild || planAgentSetting() === "plan"
        ? undefined
        : await timed("agent", () => untilStop(resolvePlanAgent(cwd, guardBase), token));
    const agent = isBuild ? devAgent : planChoice?.agent ?? "plan";
    const agentNote = planAgentNotice(planChoice, cwd);
    if (agentNote) {
        response.markdown(`> ${mark("warn")} ${agentNote}\n\n`);
    }
    // This window's own summary of the session (autocompact, /compact) keeps it
    // busy for one model pass: wait for it rather than abort it as an unwatched
    // run — an aborted summary leaves the context as big as it was.
    const summary = sessionId ? compactionInFlight(sessionId) : undefined;
    let summaryStillRunning = false;
    if (summary && !token.isCancellationRequested) {
        beat.phase("Finishing this session's summary first");
        const began = Date.now();
        // Cleared when the race ends: a pending 60 s timer outlives the turn otherwise.
        let cap: NodeJS.Timeout | undefined;
        const capped = new Promise<false>((resolve) => (cap = setTimeout(() => resolve(false), SUMMARY_WAIT_MS)));
        const finished = await timed("summary", () =>
            untilStop(Promise.race([summary.then(() => true), capped]), token)
        );
        clearTimeout(cap);
        summaryStillRunning = finished === false;
        logChannel.appendLine(`[${stamp()}] waited ${secs(Date.now() - began)} for the session summary${summaryStillRunning ? " — still running" : ""}`);
    }
    if (guardBase && sessionId && busyPolicy !== "queue" && !token.isCancellationRequested) {
        if (await timed("busy-check", () => sessionBusy(guardBase, sessionId as string, cwd))) {
            beat.phase("Stopping an unfinished earlier run in this session");
            const stopped = await abortServerRun(guardBase, sessionId, cwd, summaryStillRunning ? "summary still running" : "busy before send");
            response.markdown(
                stopped && summaryStillRunning
                    ? "> " + mark("stop") + ` This session's summary was still running after ${Math.round(SUMMARY_WAIT_MS / 1000)} s, so I stopped it; the session keeps its full context.\n\n`
                    : stopped
                        ? "> " + mark("stop") + " This session was still busy with an earlier run nobody was watching, so I stopped it first — otherwise this message would have waited behind it. If turns stay slow, `/new` starts a clean session.\n\n"
                        : "> " + mark("warn") + " This session is still busy with an earlier run and it did not stop. This message may wait behind it — `/new` starts a clean session.\n\n"
            );
        }
    }

    if (preRun.length) {
        logChannel.appendLine(`[${stamp()}] pre-run: ${preRun.join(" · ")}`);
    }
    // Stop pressed while the server was starting: nothing ran, nothing to abort.
    if (token.isCancellationRequested) {
        await beat.stop(true);
        logChannel.appendLine(`[${stamp()}] stopped by the user before the run started`);
        refreshStatus(cwd);
        // Nothing was sent: the follow-up is the user's own words again, not Continue.
        return { result: { metadata: { kind, agent: agentLabel, sessionId, cwd, turns: state.turns, cancelled: true, notSent: true, prompt: t.replay } } };
    }
    return { sessionId, guardBase, agent };
}

// A rate limit hands off to the chain's next model at this many retries (0.0.251).
const RATE_LIMIT_HANDOFF_AT = 2;
/** `gateway/openrouter/openai/gpt-6.2-sol` → `gpt-6.2-sol`: a model as a line names it. */
const shortModel = (id: string): string => id.split("/").pop() || id;

// The attempts: one per model in the chain, a handoff only on a model stall,
// and the ladder under each one (stale session, dead server, dead attach).
async function runAttempts(t: Turn, live: Live, ready: Ready): Promise<Outcome> {
    const { response, token, settings, cwd, isBuild, task, taskForModel, executable, pure, useServer, timeoutMs, idleTimeoutMs, chain, variantFor, state } = t;
    const { beat, linker, attachUrl, opening } = live;
    const { guardBase } = ready;
    let { sessionId, agent } = ready;
    const toolQuietMs = Math.max(0, settings.get<number>("toolQuietMs", 600000));
    // Only ask OpenCode for thinking blocks when something will consume them.
    const wantThinking = settings.get<boolean>("showThoughtProcess", true);

    const streamStep = (step: StepRecord): void => beat.step(step);
    // The line shows where the reasoning has got to, not how it started.
    let thinking = "";
    const streamReasoning = (text: string): void => {
        thinking = (thinking + text).slice(-4000);
        beat.thought(thoughtLine(thinking));
    };

    let metrics: RunMetrics | undefined;
    let answer = "";
    let streamed = false;
    // Answer text goes through two gates first — leaked context, then the
    // prompt said back — because a streamed part arrives in deltas and both
    // tests need the whole text. One sink per attempt (and per rerun).
    const show = (text: string): void => {
        if (!text) {
            return;
        }
        answer += text;
        streamed = true;
        beat.activity();
        emitAnswerParts(response, linker.push(text));
    };
    const openSink = (attemptTask: string): { push: (raw: string, part?: string) => void; flush: () => void } => {
        const leak = createLeakGate();
        const echo = createEchoGate([task, attemptTask]);
        let lastPart: string | undefined;
        return {
            push: (raw, part) => {
                lastPart = part;
                show(echo.push(leak.push(raw), part));
            },
            flush: () => {
                show(echo.push(leak.flush(), lastPart));
                show(echo.flush());
            }
        };
    };
    // A provider retry names the wait; the next news puts the opening line back, quietly.
    let retrying = false;
    const settleRetry = (): void => {
        if (retrying) {
            retrying = false;
            beat.phase(opening, true);
        }
    };
    let serverTransport = useServer;
    // Recover from a missing session once per turn, or it could loop.
    let sessionRestarted = false;
    // Which attempt answered, and the first attempt's model (the way back).
    let lastAttempt = 0;
    let firstModel: string | undefined;

    for (let attempt = 0; attempt < chain.length; attempt++) {
        const attemptModel = chain[attempt];
        const handingOff = attempt > 0;
        if (handingOff) {
            emitAnswerParts(response, linker.flush());
            const label = attemptModel ?? "OpenCode default";
            const why = metrics?.quotaExceeded ? "quota" : metrics?.rateLimited ? "rate limit" : undefined;
            beat.phase(`${why === "quota" ? "Quota spent" : why ? "Rate-limited" : "Timed out"} — handing off to ${label}`);
            logChannel.appendLine(
                `[${stamp()}] handoff → ${label}` + (why ? ` (${why})` : "") + (sessionId ? ` (session ${sessionId})` : "")
            );
        }

        answer = "";
        streamed = false;
        // A handoff continues the same session: resend the task only if the
        // last attempt produced nothing at all (no text, steps or activity).
        const attemptTask = handingOff
            ? metrics?.hadOutput || metrics?.steps.length || metrics?.serverActivity
                ? promptText("CONTINUE")
                : `${promptText("CONTINUE")}\n\n${taskForModel}`
            : taskForModel;
        let sink = openSink(attemptTask);
        // `shown`: the run that just ended streamed its text already (a stale-session
        // restart) — what the gates still hold goes out before the books reset.
        const rerun = (shown = false): void => {
            if (shown) {
                sink.flush();
            }
            answer = "";
            streamed = false;
            sink = openSink(attemptTask);
        };

        const runOpts: RunOptions = {
            executable,
            task: attemptTask,
            cwd,
            agent,
            model: attemptModel,
            pure,
            // `--auto` for /dev and the built-in plan only; the server path
            // answers a read-only turn's asks itself (readOnly).
            autoApprove: isBuild || agent === "plan",
            readOnly: !isBuild,
            json: true,
            thinking: wantThinking,
            variant: variantFor(attempt),
            timeoutMs,
            idleTimeoutMs,
            sessionId,
            attachUrl: serverTransport ? undefined : attachUrl,
            // First attempt only: a later handoff re-checks, and restarts a dead server.
            serverUrl: serverTransport && attempt === 0 ? guardBase : undefined,
            toolQuietMs,
            token,
            onStep: (step) => {
                settleRetry();
                streamStep(step);
            },
            onReasoning: (text) => {
                settleRetry();
                streamReasoning(text);
            },
            onSubagent: (sub) => beat.subagent(sub),
            onText: (rawText, part) => {
                settleRetry();
                sink.push(rawText, part);
            },
            onRetry: (r) => {
                retrying = true;
                // No model left to hand off to: the way out is said on the line itself.
                const way = !runOpts.rateLimitHandoffAt && RATE_LIMITED.test(r.message) ? modelAfterRateLimit(attemptModel ?? state.lastModel) : undefined;
                beat.phase(
                    `${mark("quiet")} Provider retry ${r.attempt || ""}`.trimEnd() +
                    (r.message ? ` · ${r.message}` : "") +
                    (r.nextMs ? ` · next in ${Math.ceil(r.nextMs / 1000)}s` : "") +
                    (way ? ` · Stop, then Continue on ${shortModel(way)}` : "")
                );
            },
            // Another model is left: a rate limit hands off at its second retry.
            rateLimitHandoffAt: attempt < chain.length - 1 ? RATE_LIMIT_HANDOFF_AT : undefined
        };
        try {
            metrics = await (serverTransport ? runOpenCodeServer : runOpenCode)(runOpts);
        } catch (error) {
            // A stale session id is fatal on both transports.
            if (isTurnPermissionError(error)) {
                throw error;
            } else if (!promptSentTo(error) && isMissingSessionError(error) && runOpts.sessionId && !token.isCancellationRequested) {
                metrics = await restartAfterMissingSession(
                    runOpts,
                    serverTransport,
                    beat,
                    response,
                    cwd
                );
                sessionRestarted = true;
                rerun(true);
            } else if (!serverTransport || token.isCancellationRequested || isNotOpenCode1(error) || isDataFolderClash(error) || promptSentTo(error)) {
                // Not OpenCode 1: no CLI fallback without the bridge's rules. A
                // data folder 2.x created: the CLI opens the same one. A prompt that
                // may have reached OpenCode is not sent again: a second paid run, a
                // /dev task done twice (failTurn binds the chat to its session).
                throw error;
            } else {
                // The managed server failed: the CLI takes this and later attempts.
                logChannel.appendLine(`[${stamp()}] server failed, falling back to CLI: ${plainError(String(error))}`);
                beat.phase("Server transport unavailable — retrying via cli");
                serverTransport = false;
                rerun();
                // Only the failed server confirmed planAgent: the CLI runs plan.
                if (!isBuild && agent !== "plan" && guardBase) {
                    logChannel.appendLine(`[${stamp()}] planAgent "${agent}" was confirmed by the server only — the CLI runs this turn as plan`);
                    response.markdown(`> ${mark("warn")} OpenCode's server failed, so the CLI ran this turn as the built-in \`plan\`: \`${agent}\` is not confirmed there.\n\n`);
                    agent = "plan";
                    runOpts.agent = agent;
                    runOpts.autoApprove = true;
                }
                metrics = await runOpenCode(runOpts);
            }
        }
        // A dead attach target: run the same attempt cold.
        if (runOpts.attachUrl && isAttachFailure(metrics) && !token.isCancellationRequested) {
            logChannel.appendLine(`[${stamp()}] attach to ${runOpts.attachUrl} failed — running cold`);
            beat.phase("Server unreachable — starting OpenCode directly");
            runOpts.attachUrl = undefined;
            rerun();
            metrics = await runOpenCode(runOpts);
        }
        // The CLI reports a dead session by its exit, not by throwing.
        if (!sessionRestarted && isMissingSessionRun(metrics) && runOpts.sessionId && !token.isCancellationRequested) {
            metrics = await restartAfterMissingSession(runOpts, serverTransport, beat, response, cwd);
            sessionRestarted = true;
            rerun(true);
        }
        sink.flush();
        sessionId = metrics.sessionId ?? sessionId;
        lastAttempt = attempt;
        if (attempt === 0) {
            firstModel = attemptModel ?? metrics.model;
        }

        // Stopping the client does not stop the run: abort it on the server.
        // After Stop, do not await it — the host allows the handler one second.
        if (runOpts.attachUrl && sessionId && token.isCancellationRequested) {
            void abortServerRun(runOpts.attachUrl, sessionId, cwd, "cancelled");
        } else if (runOpts.attachUrl && sessionId && metrics.timedOut) {
            await abortServerRun(runOpts.attachUrl, sessionId, cwd, metrics.stuckTool ? `${metrics.stuckTool} stuck` : "timed out");
        }

        // A spent quota fails the run at once, unretried (2.4.3, 2.5.1): another model in the
        // chain continues the same session, as after a stall, and nothing was running to wait for.
        if (metrics.quotaExceeded && !token.isCancellationRequested && attempt < chain.length - 1) {
            continue;
        }
        if (!metrics.timedOut || token.isCancellationRequested || attempt === chain.length - 1) {
            break;
        }
        // Hand off only on a model stall: another model won't make a tool faster.
        const toolRunning = metrics.stuckTool ?? metrics.steps.find((s) => s.status === "running")?.tool;
        if (toolRunning) {
            logChannel.appendLine(
                `[${stamp()}] no handoff: stopped while ${toolRunning} was running — another model would not be faster`
            );
            metrics.stuckTool = toolRunning;
            break;
        }
    }
    return { metrics, answer, streamed, sessionId, sessionRestarted, lastAttempt, firstModel };
}

// After the attempts: what chat shows, the session's books, autocompact, the
// chips, and the metadata a later turn (and the chips) read.
async function finishTurn(t: Turn, live: Live, outcome: Outcome): Promise<vscode.ChatResult> {
    const { response, token, settings, state, cwd, kind, agentLabel, task, settingPin, agentKey, chain, variantFor, continuing, executable } = t;
    const { beat, linker } = live;
    const { metrics, answer, streamed, sessionId, sessionRestarted, lastAttempt, firstModel } = outcome;
    // The CLI found out mid-turn that `opencode` is not OpenCode 1 (run-cli exitProblem).
    const refusal = Boolean(metrics?.error) && openCode1Refusal(executable)?.message === metrics?.error;
    const compactEvery = settings.get<number>("autoCompactEveryTurns", 8);
    // `autoCompactEveryTurns: 0` is "OpenCode's own only" (as documented): the
    // bridge summarizes nothing then, not even at the size triggers.
    const bridgeCompacts = settings.get<boolean>("autoCompact", true) && compactEvery > 0;

    emitAnswerParts(response, linker.flush());
    await beat.stop(token.isCancellationRequested);
    if (metrics) {
        metrics.cancelled = token.isCancellationRequested;
        notifyIfSlow(metrics, agentLabel, cwd);
        logChannel.appendLine(metricsLogLine(metrics));
    }

    // Chat gets the answer; thoughts and the full log go to the output channel.
    if (metrics) {
        finalizeStepStatuses(metrics);
        metrics.toolOutputBytes = toolOutputBytes(metrics);
    }
    const finalAnswer = scrubLeakedContext(
        metrics ? composeVisibleAnswer(task, answer, metrics) : answer.trim()
    );
    if (!streamed || isPromptEcho(answer, task) || !answer.trim()) {
        if (finalAnswer) {
            const whole = createFileLinker(cwd);
            emitAnswerParts(response, [...whole.push(finalAnswer), ...whole.flush()]);
        } else if (!refusal) {
            response.markdown("_OpenCode returned no output._");
        }
    }

    if (metrics?.cancelled) {
        // Not a chat line: the host drops anything sent after Stop.
        logChannel.appendLine(`[${stamp()}] ${mark("stop")} stopped by the user after ${secs(metrics.totalMs)}; the session is kept`);
    }
    if (metrics?.error) {
        // A spent quota says when it resets, when the provider said (`retryAfterMs`).
        const resets = metrics.quotaExceeded && metrics.retryAfterMs ? ` · resets in ${waitFor(metrics.retryAfterMs)}` : "";
        response.markdown(refusal ? `\n\n> ${mark("fail")} ${metrics.error}` : `\n\n> ${mark("fail")} OpenCode reported an error: \`${metrics.error}\`${resets}`);
    }
    // The last step stopped at the model's output limit: the answer is cut.
    const cutOff = Boolean(metrics && !metrics.error && !metrics.timedOut && !metrics.cancelled && metrics.finishReason === "length");
    if (cutOff) {
        response.markdown(`\n\n> ${mark("warn")} The answer stopped at the model's output limit, so it is cut off here.`);
    }
    if (metrics?.timedOut && metrics.stuckTool && !metrics.cancelled) {
        response.markdown(
            `\n\n> ${mark("quiet")} Stopped while \`${metrics.stuckTool}\` was still running on the server; the run was aborted there too. ` +
            "Raise `toolQuietMs` if that tool is legitimately slow."
        );
    }

    // Evidence follows the final attempt, including agent/transport fallback.
    const enforcedNote = !t.isBuild && metrics && !metrics.error && !metrics.cancelled ? enforcedReadOnlyNotice(metrics.readOnlyEnforcement) : undefined;
    if (enforcedNote) {
        response.markdown(`\n\n> ${mark("step")} ${enforcedNote}`);
    }
    const legacyNote = metrics && !metrics.cancelled ? openCode1Deprecation(t.executable) : undefined;
    if (legacyNote) {
        response.markdown(`\n\n> ${mark("warn")} ${legacyNote}`);
    }

    // The TUI's per-message line: time, speed, time to first token, context, cost.
    if (metrics && !metrics.error && !metrics.cancelled && !metrics.timedOut && settings.get<boolean>("turnFooter", true)) {
        const footerModel = metrics.model ?? chain[lastAttempt] ?? state.lastModel;
        response.markdown(`\n\n*${turnFooter(metrics, footerModel ? own(cachedModelInfo(), footerModel)?.context : undefined)}*`);
    }

    // Files the agent read or wrote: the "Used N references" list.
    if (metrics) {
        emitReferences(response, stepUris(cwd, metrics.steps));
    }

    // After a stale-session restart the old counters belong to no session.
    const baseline = sessionRestarted
        ? { turns: 0, tokensIn: 0, tokensOut: 0, cost: 0, toolOutputBytes: 0 }
        : {
            turns: state.turns,
            tokensIn: state.tokensIn ?? 0,
            tokensOut: state.tokensOut ?? 0,
            cost: state.cost ?? 0,
            toolOutputBytes: state.toolOutputBytes ?? 0
        };
    const sessionBytes = baseline.toolOutputBytes + (metrics?.toolOutputBytes ?? 0);
    if (metrics?.timedOut && continuing) {
        response.markdown(
            "\n\n> Prior tool output stays in this session and is resent every turn. Use /new if the last command returned a large diff."
        );
    }
    // Retry and friends are chips; the body keeps only the artifact.
    if (metrics?.timedOut || metrics?.error) {
        response.button({ command: "opencodeCopilotBridge.showLog", title: "Show debug log" });
    }

    // The model that answered: reported by the run, else the one named.
    const answeredBy = metrics?.model ?? chain[lastAttempt];
    if (lastAttempt > 0 && !settingPin && firstModel && sessionId) {
        rememberHandoffReturn(sessionId, firstModel, agentKey);
        logChannel.appendLine(`[${stamp()}] handed off to ${answeredBy ?? "a fallback"}; the next ${agentLabel} turn goes back to ${firstModel}`);
    }

    let turns = baseline.turns;
    if (sessionId) {
        turns += 1;
        await setActiveSession(cwd, {
            id: sessionId,
            turns,
            toolOutputBytes: sessionBytes,
            tokensIn: baseline.tokensIn + (metrics?.tokens.input ?? 0),
            tokensOut: baseline.tokensOut + (metrics?.tokens.output ?? 0),
            cost: baseline.cost + (metrics?.cost ?? 0),
            lastModel: answeredBy,
            context: metrics?.context
        });
    }

    // Autocompact in the background: awaiting it held a finished answer for 30s.
    // Sized by the last step's context, as OpenCode sizes it: the turn's summed
    // `input` counted the context once per step and left out cache reads.
    const contextTokens = metrics?.context ?? 0;
    const sizedBy = answeredBy ?? state.lastModel;
    const contextLimit = sizedBy ? own(cachedModelInfo(), sizedBy)?.context : undefined;
    if (
        bridgeCompacts &&
        sessionId &&
        turns > 0 &&
        // The turn count alone fires only with context to spare (or unmeasured).
        ((turns % compactEvery === 0 && (contextTokens === 0 || contextTokens >= COMPACT_MIN_TOKENS)) ||
            contextOverflowing(contextTokens, contextLimit))
    ) {
        logChannel.appendLine(
            `[${stamp()}] compacting ${sessionId}: turn ${turns}, context ${contextTokens}` + (contextLimit ? ` of ${contextLimit}` : "")
        );
        void compactSession(sessionId, cwd, answeredBy);
    }
    // The bridge not compacting: offer it once the context is where it would have fired.
    const compactOffer =
        !bridgeCompacts && sessionId && contextOverflowing(contextTokens, contextLimit)
            ? contextLimit
                ? `${Math.round((100 * contextTokens) / contextLimit)}%`
                : `${Math.round(contextTokens / 1000)}k`
            : undefined;
    // Rate-limited and no answer (stopped while it waited, failed, or still waiting at
    // the cap): the next message goes to another model — a chip, never a resend of
    // the task, which the session already holds.
    const limitedModel = chain[lastAttempt] ?? metrics?.model ?? state.lastModel;
    const switchModel = (metrics?.rateLimits || metrics?.quotaExceeded) && (metrics.cancelled || metrics.error || metrics.timedOut) ? modelAfterRateLimit(limitedModel) : undefined;
    if (switchModel) {
        logChannel.appendLine(
            metrics?.quotaExceeded
                ? `[${stamp()}] quota spent on ${limitedModel ?? "the default model"}${metrics.retryAfterMs ? ` (resets in ${waitFor(metrics.retryAfterMs)})` : ""}: offering ${switchModel}`
                : `[${stamp()}] rate-limited on ${limitedModel ?? "the default model"} (${metrics?.rateLimits} retries): offering ${switchModel}`
        );
    }
    const failedTask = metrics?.failedTasks?.[0];
    const backgroundTask = metrics?.backgroundTasks?.[0];
    const sentVariant = variantFor(lastAttempt);
    if (sessionId && metrics && !metrics.error && !metrics.timedOut && !metrics.cancelled) {
        rememberFollowups(
            sessionId,
            turns,
            suggestFollowups({
                agent: agentLabel,
                answer: finalAnswer || answer,
                steps: metrics.steps,
                nextEffort: higherEffort(sizedBy, sentVariant)
            })
        );
    }
    refreshStatus(cwd, contextTokens ? (contextLimit ? `ctx ${Math.round((100 * contextTokens) / contextLimit)}%` : `ctx ${Math.round(contextTokens / 1000)}k`) : undefined);
    return {
        metadata: {
            kind,
            agent: agentLabel,
            sessionId,
            ...(metrics?.traceId ? { traceId: metrics.traceId } : {}),
            cwd,
            turns,
            // Running totals travel with the turn: a reopened chat resumes them.
            tokensIn: baseline.tokensIn + (metrics?.tokens.input ?? 0),
            tokensOut: baseline.tokensOut + (metrics?.tokens.output ?? 0),
            cost: baseline.cost + (metrics?.cost ?? 0),
            toolOutputBytes: sessionBytes,
            model: answeredBy,
            ...(sentVariant ? { effort: sentVariant } : {}),
            ...(contextTokens ? { context: contextTokens } : {}),
            ...(compactOffer ? { compact: compactOffer } : {}),
            ...(failedTask
                ? { failedTask: { agent: failedTask.agent, description: truncate(failedTask.description, 80), ...(failedTask.sessionId ? { taskId: safeSessionId(failedTask.sessionId) } : {}) } }
                : {}),
            ...(backgroundTask && !failedTask
                ? { backgroundTask: { agent: backgroundTask.agent, description: truncate(backgroundTask.description, 80), ...(backgroundTask.sessionId ? { taskId: safeSessionId(backgroundTask.sessionId) } : {}) } }
                : {}),
            ...(cutOff ? { truncated: true } : {}),
            ...(switchModel ? { switchModel } : {}),
            ...(metrics?.timedOut && metrics.stuckTool && !metrics.cancelled ? { stuckTool: truncate(metrics.stuckTool, 40) } : {}),
            timedOut: Boolean(metrics?.timedOut),
            cancelled: Boolean(metrics?.cancelled),
            error: metrics?.error
            // Keep this small: history replays it on every later turn, forever.
        }
    };
}

// Refused before anything reached OpenCode: not OpenCode 1, an identity its
// `--version` could not confirm, or this turn's permission rules not set.
const notSent = (error: unknown): boolean => isNotOpenCode1(error) || isIdentityUnknown(error) || isTurnPermissionError(error) || isDataFolderClash(error);

// A throw out of the turn: Stop is not a failure; a launch that failed says why.
async function failTurn(t: Turn, live: Live, error: unknown): Promise<vscode.ChatResult> {
    const { response, token, state, cwd, kind, agentLabel, executable, replay } = t;
    const { beat, linker } = live;
    emitAnswerParts(response, linker.flush());
    await beat.stop(token.isCancellationRequested);
    if (token.isCancellationRequested) {
        // A run torn down by Stop is not a failed run.
        logChannel.appendLine(`[${stamp()}] stopped by the user: ${error}`);
        refreshStatus(cwd);
        return { metadata: { kind, agent: agentLabel, sessionId: state.id, cwd, turns: state.turns, cancelled: true } };
    }
    setStatus("$(warning) OpenCode", "The last OpenCode run failed", true);
    const err = error as NodeJS.ErrnoException;
    // The session that may hold this turn: the chat binds to it, so Continue goes
    // where the work is (threadSession reads `sessionId` + numeric `turns`).
    const sentTo = promptSentTo(error);
    const bound: SessionState | undefined = sentTo ? (sentTo === state.id ? { ...state, turns: state.turns + 1 } : { id: sentTo, turns: 1 }) : undefined;
    if (bound) {
        await setActiveSession(cwd, bound);
    }
    if (err.code === "ENOENT") {
        response.markdown(
            `\n\nCouldn't launch OpenCode (\`${executable}\`). Install the OpenCode CLI, ` +
            "or set an absolute path in the `opencodeCopilotBridge.executable` setting."
        );
        response.button({ command: "opencodeCopilotBridge.diagnose", title: "Run diagnostics" });
    } else if (notSent(error)) {
        // Each says what happened and what to do: nothing reached OpenCode.
        response.markdown(`\n\n> ${mark("fail")} ${err.message}`);
        response.button({ command: "opencodeCopilotBridge.showLog", title: "Show debug log" });
    } else if (bound) {
        response.markdown(`\n\n> ${mark("fail")} OpenCode failed after the message was sent, so it was not sent again: ${plainError(err instanceof Error ? err.message : String(error))}`);
        response.button({ command: "opencodeCopilotBridge.showLog", title: "Show debug log" });
    } else {
        const message = err instanceof Error ? err.message : String(error);
        response.markdown(`\n\nOpenCode failed to start: ${message}`);
        response.button({ command: "opencodeCopilotBridge.showLog", title: "Show debug log" });
    }
    // Nothing was sent: Continue would send "continue" to a session that never
    // got the task — Retry resends the words (chips outcomeOf).
    return {
        metadata: {
            kind,
            agent: agentLabel,
            error: String(err?.message ?? error),
            prompt: replay,
            ...(notSent(error) ? { notSent: true } : {}),
            ...(bound
                ? { sessionId: bound.id, cwd, turns: bound.turns, tokensIn: bound.tokensIn, tokensOut: bound.tokensOut, cost: bound.cost, toolOutputBytes: bound.toolOutputBytes, model: bound.lastModel, context: bound.context }
                : {})
        }
    };
}

/** A provider's wait in words: `45 s`, `12 min`, `1 h`, `2 h 30 min`. */
export function waitFor(ms: number): string {
    const minutes = Math.round(ms / 60000);
    if (ms < 60000) {
        return `${Math.max(1, Math.round(ms / 1000))} s`;
    }
    if (minutes < 60) {
        return `${minutes} min`;
    }
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m ? `${h} h ${m} min` : `${h} h`;
}
