// Follow-up chips: the answer-derived ones kept per turn, and the chips a
// finished turn gets, a pure function of its metadata (./followups.json).
import * as vscode from "vscode";
import { config, logChannel, stamp } from "./core";
import { extensionContext } from "./host";
import { StepRecord } from "./metrics";
import { CASES, ChipKey, Outcome, chipLabel, chipOf, fillPrompt, prompt as promptText } from "./followups";
import { naturalFollowups } from "./natural";
import { failedLanes, recallLanes, retryLanesPrompt, splitLanes } from "./lanes";

// ---------------------------------------------------------------------------
// smart follow-ups
// ---------------------------------------------------------------------------
//
// Chips read from the finished answer (./natural), kept in memory, not in
// metadata: a chip only matters right after its turn.

export interface Followup {
    label: string;
    prompt: string;
    /** Set on every chip: Copilot keeps the last command sticky, so the kind
     * lives here and the prompt is only the sentence. `worktree`: a chip under
     * a /worktree turn, which continues that worktree. */
    command: "dev" | "plan" | "parallel" | "worktree";
    /** What made it (./natural), for the backoff. Never sent to the host. */
    kind?: string;
}

// Runs inside the turn's try: a throw here would report a finished answer as
// "OpenCode failed to start". A bug costs the chips, never the turn.
export function suggestFollowups(input: { agent: string; answer: string; steps: StepRecord[]; nextEffort?: string }): Followup[] {
    try {
        // `autoParallel: off` takes the "Run N as lanes" chip away too.
        const lanes = config().get<string>("autoParallel", "offer") !== "off";
        // A kind held back gives its place to the next cue.
        return naturalFollowups(input, 3, lanes ? splitLanes : undefined, heldKinds());
    } catch (error) {
        logChannel.appendLine(`[${stamp()}] follow-up chips left out: ${error}`);
        return [];
    }
}

const followupStore = new Map<string, Followup[]>();
const FOLLOWUP_STORE_CAP = 64;

export function rememberFollowups(sessionId: string, turns: number, chips: Followup[]): void {
    const key = `${sessionId}#${turns}`;
    followupStore.delete(key);
    followupStore.set(key, chips);
    while (followupStore.size > FOLLOWUP_STORE_CAP) {
        followupStore.delete(followupStore.keys().next().value as string);
    }
}

export function recalledFollowups(sessionId: string | undefined, turns: number): Followup[] {
    return sessionId ? followupStore.get(`${sessionId}#${turns}`) ?? [] : [];
}

/** A /worktree turn's chips are kept under its own session at this turn: its
 * session is not the chat's, and its turns are not counted. */
export const WORKTREE_TURN = 0;

// ---------------------------------------------------------------------------
// Chip backoff. claim:chip-backoff
//
// A cue chip (Test it, Review, Ship it, Dig deeper, Compact, …) whose kind was
// passed over three times running is held back for the next 2 messages, then
// 4, 8, … 32 each time it is passed over again; taking a chip of that kind
// clears it. Counted when the next message arrives: a chip taken is that
// message, a typed task passes over every chip shown, a control command
// (`/help`, `/session`) is neither. The agent's own offers and choices are its
// words, and Resume and Rerun are unfinished work: never held. In globalState:
// the user's habit, not the folder's.

const BACKOFF_KEY = "opencodeCopilotBridge.chipBackoff";
const BACKOFF_AFTER = 3;
const BACKOFF_MAX_HOLD = 32;
const NEVER_HELD = new Set(["offer", "choice", "RESUME_TASK", "RERUN_TASK", "COLLECT_TASK", "CUT_OFF"]);

interface Backoff {
    /** Messages counted so far: a hold lasts until this reaches `until`. */
    message: number;
    kinds: Record<string, { passed: number; until: number }>;
}

const readBackoff = (): Backoff => {
    const stored = extensionContext?.globalState?.get<Backoff>(BACKOFF_KEY);
    const message = typeof stored?.message === "number" && Number.isFinite(stored.message) ? stored.message : 0;
    const kinds: Backoff["kinds"] = {};
    for (const [kind, k] of Object.entries(stored?.kinds ?? {})) {
        if (typeof k?.passed === "number" && typeof k.until === "number") {
            kinds[kind] = { passed: k.passed, until: k.until };
        }
    }
    return { message, kinds };
};

/** The kinds held back right now. */
export function heldKinds(): Set<string> {
    const b = readBackoff();
    return new Set(Object.entries(b.kinds).filter(([, k]) => b.message < k.until).map(([kind]) => kind));
}

// What each finished turn's chips were, by `${sessionId}#${turns}`: the next
// message in that session is read against them once.
const offeredStore = new Map<string, Array<{ kind?: string; prompt: string; command?: string }>>();

/** The message after a turn: a chip taken clears its kind, a typed task passes over the chips shown. */
export function noteNextMessage(sessionId: string | undefined, turns: number, command: string, prompt: string, control: boolean): void {
    const key = `${sessionId}#${turns}`;
    const offered = sessionId ? offeredStore.get(key) : undefined;
    const taken = offered?.find((c) => (c.command ?? "") === command && c.prompt.trim() === prompt.trim());
    if (control && !taken) {
        return;
    }
    offeredStore.delete(key);
    const b = readBackoff();
    b.message += 1;
    if (taken?.kind) {
        // Docs (chat follow-ups): measure what the user actually takes, next to
        // the offered line — the backoff counts passes, this counts hits.
        logChannel.appendLine(`[${stamp()}] chip taken: ${taken.kind}`);
        delete b.kinds[taken.kind];
    } else if (offered && !taken) {
        for (const kind of new Set(offered.map((c) => c.kind ?? ""))) {
            if (!kind || NEVER_HELD.has(kind)) {
                continue;
            }
            const k = Object.hasOwn(b.kinds, kind) ? b.kinds[kind] : { passed: 0, until: 0 };
            k.passed += 1;
            if (k.passed >= BACKOFF_AFTER) {
                const hold = Math.min(2 ** (k.passed - BACKOFF_AFTER + 1), BACKOFF_MAX_HOLD);
                k.until = b.message + hold;
                logChannel.appendLine(`[${stamp()}] chip "${kind}" passed over ${k.passed} times running: held back for ${hold} messages`);
            }
            b.kinds[kind] = k;
        }
    }
    void extensionContext?.globalState?.update(BACKOFF_KEY, b);
}

/** For the suite: forget the backoff and what was offered. */
export function resetChipBackoff(): void {
    offeredStore.clear();
    void extensionContext?.globalState?.update(BACKOFF_KEY, undefined);
}

// ---------------------------------------------------------------------------
// Follow-up chips, a pure function of the turn's metadata: the one channel for
// "the next message". Words and cases live in ./followups.json. At most three:
// a fourth wraps in the ~320px Chat view.

const PROMPT_CONTINUE = promptText("CONTINUE");

// A replayed prompt carries its kind in front; a chip keeps it in `command`.
const stripKind = (text: string): string => text.replace(/^\/(?:dev|plan)\b\s*/i, "");

// A failure that looks like the bridge could not reach OpenCode at all gets
// Ping (check the connection) instead of Continue — an `opencode` that is not
// OpenCode 1, or that `--version` could not confirm, included (/ping names its version).
const UNREACHABLE = /ENOENT|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ETIMEDOUT|not found on PATH|could not be started|unreachable|socket hang up|fetch failed|not OpenCode 1|not confirmed as OpenCode 1/i;
// A failure the model or its provider caused — a rate limit, a spent quota, an
// overload, a key or a model id it refused — gets Pick model: Continue would
// meet the same wall.
const MODEL_TROUBLE = /rate[ _-]?limit|too many requests|\b429\b|\bquota\b|insufficient[ _](?:quota|credits?|funds|balance)|credit balance|billing|overloaded|\bmodel\b[^.\n]{0,40}\bnot (?:found|supported|available)|unknown model|no such model|ModelNotFound|unauthori[sz]ed|\b401\b|invalid[ _-]?(?:api[ _-]?)?key|api[ _-]?key|ProviderAuth|authentication failed/i;

export function outcomeOf(metadata: Record<string, unknown>): Outcome {
    switch (metadata.kind) {
        case "new":
        case "help":
        case "idle":
        case "model":
        case "stop":
        case "worktree":
        case "compact":
        case "btw":
        case "redo":
            return "silent";
        // /undo: the way back is the next message.
        case "undo":
            return "undone";
        case "clarify":
            return "clarify";
        case "parallel":
            if (metadata.notSent === true && typeof metadata.error === "string" && metadata.error) {
                break;
            }
            // Lanes ran in isolated sessions that are already closed; a turn
            // that ran none offers the composer.
            return metadata.lanesMissing ? "lanesMissing" : "parallel";
        case "composed":
            return "composed";
    }
    const turns = typeof metadata.turns === "number" ? metadata.turns : 0;
    const error = typeof metadata.error === "string" ? metadata.error : "";
    switch (true) {
        case Boolean(error) && UNREACHABLE.test(error):
            return "failedNet";
        // Refused before the message reached OpenCode (its permission rules
        // could not be set): there is nothing to continue.
        case Boolean(error) && metadata.notSent === true:
            return "failedEarly";
        case Boolean(error) && MODEL_TROUBLE.test(error):
            return "failedModel";
        // Stopped while a tool still ran: that tool, not the session, is the problem.
        case Boolean(metadata.timedOut) && typeof metadata.stuckTool === "string" && Boolean(metadata.stuckTool):
            return "failedStuck";
        // A continuing session that timed out is usually carrying a huge tool
        // output; a fresh session is the fix.
        case Boolean(metadata.timedOut) && turns > 1:
            return "failedLong";
        case Boolean(metadata.timedOut) || Boolean(error):
            return "failed";
        // Stopped before the message reached OpenCode: there is nothing to continue.
        case Boolean(metadata.cancelled) && metadata.notSent === true && typeof metadata.prompt === "string":
            return "cancelledEarly";
        case Boolean(metadata.cancelled):
            return "cancelled";
        default:
            return "done";
    }
}

export function followupsFor(metadata: Record<string, unknown>): vscode.ChatFollowup[] {
    // A finished /worktree turn: the answer's own chips, kept by ./chat-worktree
    // and sent as `/worktree`; a failed one has no recovery chips (its buttons).
    if (metadata.kind === "worktree") {
        const session = typeof metadata.worktreeSession === "string" ? metadata.worktreeSession : undefined;
        return metadata.error || metadata.timedOut || metadata.cancelled
            ? []
            : recalledFollowups(session, WORKTREE_TURN).map(({ label, prompt, command }) => ({ label, prompt, command }));
    }
    const outcome = outcomeOf(metadata);
    const kind: "dev" | "plan" = metadata.agent === "dev" || metadata.kind === "dev" ? "dev" : "plan";
    const own = typeof metadata.prompt === "string" ? metadata.prompt : undefined;
    // Rate-limited with no answer (0.0.251): the session holds the task, so Continue, on another model.
    const switchTo = typeof metadata.switchModel === "string" && /^[\w.@-]+\/\S+$/.test(metadata.switchModel) ? metadata.switchModel : "";
    const switched = (list: vscode.ChatFollowup[]): vscode.ChatFollowup[] => {
        const chip = switchTo ? chipOf("SWITCH_MODEL", kind, `model:${switchTo} ${PROMPT_CONTINUE}`) : undefined;
        return chip ? [{ ...chip, label: `${chip.label} ${switchTo.split("/").pop()}` }, ...list].slice(0, 3) : list;
    };
    const chips = (keys: readonly ChipKey[], text: Partial<Record<ChipKey, string>> = {}): vscode.ChatFollowup[] =>
        keys.flatMap((k) => {
            const chip = chipOf(k, kind, text[k]);
            if (!chip) {
                logChannel.appendLine(`[${stamp()}] follow-up chip ${k} left out: it has no text to send`);
            }
            return chip ? [chip] : [];
        });

    switch (outcome) {
        case "clarify":
            // The only honest follow-up to "I did not act on this" is the
            // original text, unchanged, under the kind the user was in.
            // A /worktree turn's chip goes back as /worktree.
            return own === undefined
                ? []
                : chips(CASES.clarify, { RUN_ANYWAY: own }).map((chip) => (metadata.agent === "worktree" ? { ...chip, command: "worktree" } : chip));
        case "failed":
        case "failedLong":
        case "failedNet":
        case "failedModel":
        case "failedEarly":
        case "cancelledEarly": {
            // A launch failure carries the user's words, and there may be no
            // session to "try again" in — so Retry resends them.
            const again = own ? stripKind(own) : "";
            return switched(chips(CASES[outcome], again ? { RETRY: again } : {}).map((chip) => {
                if (metadata.kind === "parallel" && chip.command === kind && chip.prompt === again) {
                    chip.command = "parallel";
                }
                return chip;
            }));
        }
        case "cancelled":
            return switched(chips(CASES.cancelled));
        case "failedStuck": {
            const tool = typeof metadata.stuckTool === "string" && metadata.stuckTool ? metadata.stuckTool : "tool";
            return chips(CASES.failedStuck, { SKIP_STUCK: fillPrompt("SKIP_STUCK", { tool }) });
        }
        case "composed":
            // The composed lanes are the next message: a chip, not a button.
            // `composedLanes` is text; `lanes` stays a count on the run path.
            return typeof metadata.composedLanes === "string" && metadata.composedLanes
                ? chips(CASES.composed, { RUN_LANES: metadata.composedLanes })
                : [];
        case "parallel": {
            // Merge needs two answers to have anything to merge; Retry needs a
            // lane that ran and failed. A cancelled turn stored no run.
            const runId = typeof metadata.laneRunId === "string" ? metadata.laneRunId : "";
            const stored = runId ? recallLanes(runId) ?? [] : [];
            if (!runId || metadata.cancelled) {
                return [];
            }
            const answered = typeof metadata.laneAnswers === "number" ? metadata.laneAnswers : 0;
            const retries = typeof metadata.laneRetries === "number" ? metadata.laneRetries : 0;
            const failed = failedLanes(stored);
            const keys: ChipKey[] = [];
            const text: Partial<Record<ChipKey, string>> = {};
            // One task on several models: which answer holds up, before the merge.
            if (answered >= 2 && metadata.laneSameTask === true) {
                keys.push("COMPARE_LANES");
                text.COMPARE_LANES = fillPrompt("COMPARE_LANES", { run: runId });
            }
            if (answered >= 2) {
                keys.push("MERGE_LANES");
                text.MERGE_LANES = fillPrompt("MERGE_LANES", { run: runId });
            }
            if (retries && failed.length) {
                keys.push("RETRY_LANES");
                text.RETRY_LANES = retryLanesPrompt(failed);
            }
            // One failed lane cannot be a /parallel turn: it is refused under two
            // lanes, so it is resent as a single turn under this run's own kind.
            const retryKind: "dev" | "plan" = metadata.laneWrite ? "dev" : "plan";
            return keys.flatMap((k) => {
                const chip = chipOf(k, retryKind, text[k]);
                if (chip && k === "RETRY_LANES" && failed.length < 2) {
                    chip.command = retryKind;
                }
                return chip ? [chip] : [];
            });
        }
        case "done": {
            // What the run left unfinished first (a subagent that stopped, a
            // context near its window), then what this answer points at
            // (./natural), else nothing.
            const sessionId = typeof metadata.sessionId === "string" ? metadata.sessionId : undefined;
            const turns = typeof metadata.turns === "number" ? metadata.turns : 0;
            const seen = new Set<string>();
            const held = heldKinds();
            const shown: Offered[] = [...stateChips(metadata, kind), ...recalledFollowups(sessionId, turns)]
                .filter((f) => !seen.has(`${f.command}|${f.prompt}`) && Boolean(seen.add(`${f.command}|${f.prompt}`)))
                .filter((f) => !f.kind || !held.has(f.kind))
                .slice(0, 3);
            if (shown.length && sessionId) {
                const key = `${sessionId}#${turns}`;
                offeredStore.delete(key);
                offeredStore.set(key, shown.map((f) => ({ kind: f.kind, prompt: f.prompt, command: f.command })));
                while (offeredStore.size > FOLLOWUP_STORE_CAP) {
                    offeredStore.delete(offeredStore.keys().next().value as string);
                }
                // Docs (chat follow-ups): "any other user interaction… as a
                // positive metric" — what a turn offered, next to what got taken
                // (noteNextMessage), for tuning the cap and the backoff.
                logChannel.appendLine(`[${stamp()}] chips offered: ${shown.map((f) => f.kind ?? "?").join(", ")}`);
            }
            return shown.map(({ label, prompt, command }) => ({ label, prompt, command }));
        }
        default:
            return chips(CASES[outcome]);
    }
}

// Chips from what the run recorded, not from its words: structured, so they
// outrank the answer-derived ones. Metadata only carries the few fields they
// need (history replays it on every later turn).
type Offered = vscode.ChatFollowup & { kind?: string };

function stateChips(metadata: Record<string, unknown>, kind: "dev" | "plan"): Offered[] {
    const out: Offered[] = [];
    // An answer cut at the output limit: the rest of it comes first.
    if (metadata.truncated === true) {
        const chip = chipOf("CUT_OFF", kind);
        if (chip) {
            out.push({ ...chip, kind: "CUT_OFF" });
        }
    }
    const task = metadata.failedTask as { agent?: unknown; description?: unknown; taskId?: unknown } | undefined;
    if (task && typeof task.agent === "string" && task.agent) {
        const description = typeof task.description === "string" && task.description ? task.description : task.agent;
        const taskId = typeof task.taskId === "string" ? task.taskId : "";
        // With the child's id: Resume, and it picks up where it was; without:
        // Rerun, and the whole task goes again. Never held: unfinished work.
        const key: ChipKey = taskId ? "RESUME_TASK" : "RERUN_TASK";
        const text = fillPrompt(key, { agent: task.agent, description, task: taskId });
        const chip = chipOf(key, kind, text);
        if (chip) {
            chip.label = `${chipLabel(key)} ${task.agent}`;
            out.push({ ...chip, kind: key });
        }
    }
    // 2.3.0+: a subagent still working when the turn ended. Its result comes to the parent
    // with the next prompt, so the chip is that prompt. Never held: unfinished work.
    const waiting = metadata.backgroundTask as { agent?: unknown; description?: unknown; taskId?: unknown } | undefined;
    if (waiting && typeof waiting.agent === "string" && waiting.agent) {
        const description = typeof waiting.description === "string" && waiting.description ? waiting.description : waiting.agent;
        const text = fillPrompt("COLLECT_TASK", { agent: waiting.agent, description, task: typeof waiting.taskId === "string" ? waiting.taskId : "" });
        const chip = chipOf("COLLECT_TASK", kind, text);
        if (chip) {
            chip.label = `${chipLabel("COLLECT_TASK")} ${waiting.agent}`;
            out.push({ ...chip, kind: "COLLECT_TASK" });
        }
    }
    if (typeof metadata.compact === "string" && metadata.compact) {
        const chip = chipOf("COMPACT", kind);
        if (chip) {
            chip.label = `${chipLabel("COMPACT")} · ${metadata.compact}`;
            out.push({ ...chip, kind: "COMPACT" });
        }
    }
    return out;
}
