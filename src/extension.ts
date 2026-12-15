import * as vscode from "vscode";

import { logChannel, setLogChannel, stamp } from "./core";
import { resolveFolder, setExtensionContext } from "./host";
import { expandShimVar, readShimTarget, resolveExecutable, tokenizeCmdLine } from "./proc";
import { httpGetJson, httpPostJson, knownServerBase, lastServeLine, resetOpenCode1Deprecation, setStartupDeadline, stopServer, withDirectory } from "./net";
import { api, serverMajor } from "./oc-api";
import { toolFilePath } from "./metrics";
import { discoverOpenCodeEnv, openCodeConfigModel, readJsonc, summariseEnv } from "./env";
import { isVaguePrompt, planTimeout } from "./prompt";
import { createFileLinker, parseChatPrompt, splitLanePrefixes, splitModelPrefix, splitModelsFanout } from "./context";
import {
    handoffChain,
    harnessNote,
    notifyIfSlow,
    resolveSessionState,
    threadSession
} from "./session";
import { contextNote, effortFor, getModelCatalog, higherEffort, modelLabel, parseModelList, parseProviders, parseVerboseModels, resolveModelRef } from "./models";
import { compactSession, emitKeyedDelta, isMissingSessionError, isMissingSessionRun, noteTask, partDeltaOf, providerRetryOf, safeSessionId, sessionPath, sessionRoot, setReplyConfirmWait, stepDetail, readOnlyReach, turnPermission } from "./runs";
import { coldEnforcement, enforcedConfigContent, readOnlyLeaks } from "./enforce";
import { laneProblem } from "./compose";
import { laneAgentProblem, parseAgentList, prewarmFolder } from "./agents";
import { CHILD_MAX_ROWS, GROUP_MAX_ROWS, KIND_COMMAND_NAMES, LANE_ANSWER_CAP, LANE_STORE_CAP, SETTLE_MS, chatStream, commandAliases, outcomeOf, recallLanes, rememberLanes, resolveAlias, retryLanesPrompt, ROUTED_COMMANDS, resetChipBackoff, nextMilestone, splitLanes, startHeartbeat, stepLabel, supportsTaskProgress, suggestFollowups, thoughtLine, SLASH_COMMANDS } from "./chat-boot";
import { badge, chipOf, createBadger, followupsProblems } from "./followups";
import { createEchoGate, createLeakGate } from "./format";
import { CONTEXT_HOLD_BYTES } from "./context-markers";
import { laneItems, naturalFollowups } from "./natural";
import { registerCommands } from "./commands-registry";
import { slugify } from "./worktree";
import { registerGitScan } from "./git-scan-mcp";
import { copilotConfigNote, registerOcMcp } from "./oc-mcp";

// Activation is kept deliberately thin. 1.0 registers no chat participant:
// this file owns the palette commands, gitScan, the MCP server for the Copilot
// harness, the __test handle the suite reads, and shutdown. The chat layer
// (./chat and what it imports) is still compiled and nothing here registers it:
// the suite drives it, and its removal is staged (AGENTS.md, §1).

export function activate(context: vscode.ExtensionContext): void {
    setExtensionContext(context);
    const channel = vscode.window.createOutputChannel("OpenCode");
    setLogChannel(channel);
    context.subscriptions.push(channel);
    // A broken followups.json is logged, never thrown: the MCP tools' next steps read it too.
    for (const problem of followupsProblems()) {
        logChannel.appendLine(`followups.json: ${problem}`);
    }
    logChannel.appendLine(
        `[${stamp()}] VS Code ${vscode.version ?? "?"} · ${harnessNote()} · no @oc chat participant in this build: OpenCode reaches Copilot as MCP tools (OpenCode: Copy MCP Config for Copilot)`
    );
    registerCommands(context);
    registerGitScan(context);
    // The route with no chat participant (the Copilot harness): never in activation's way.
    try {
        registerOcMcp(context);
    } catch (err) {
        logChannel.appendLine(`MCP server unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
}

export const __test = {
    copilotConfigNote,
    resolveExecutable,
    emitKeyedDelta,
    toolFilePath,
    parseChatPrompt,
    splitLanes,
    parseModelList,
    getModelCatalog,
    resolveFolder,
    notifyIfSlow,
    safeSessionId,
    api,
    serverMajor,
    knownServerBase,
    readShimTarget,
    tokenizeCmdLine,
    expandShimVar,
    httpGetJson,
    httpPostJson,
    planTimeout,
    isVaguePrompt,
    discoverOpenCodeEnv,
    summariseEnv,
    readJsonc,
    handoffChain,
    withDirectory,
    isMissingSessionError,
    isMissingSessionRun,
    threadSession,
    resolveSessionState,
    slashCommands: [...SLASH_COMMANDS],
    kindCommands: [...KIND_COMMAND_NAMES],
    routedCommands: [...ROUTED_COMMANDS],
    suggestFollowups,
    thoughtLine,
    nextMilestone,
    slugify,
    sessionPath,
    supportsTaskProgress,
    startHeartbeat,
    stepLabel,
    GROUP_MAX_ROWS,
    badge,
    naturalFollowups: (input: Parameters<typeof naturalFollowups>[0], max?: number) => naturalFollowups(input, max, splitLanes),
    laneItems,
    effortFor,
    higherEffort,
    contextNote,
    stepDetail,
    createFileLinker,
    chatStream,
    SETTLE_MS,
    parseAgentList,
    openCodeConfigModel,
    compactSession,
    noteTask,
    chipOf,
    createBadger,
    followupsProblems,
    parseVerboseModels,
    parseProviders,
    resolveModelRef,
    modelLabel,
    splitModelPrefix,
    splitModelsFanout,
    resolveAlias,
    commandAliases,
    laneProblem,
    rememberLanes,
    recallLanes,
    LANE_STORE_CAP,
    LANE_ANSWER_CAP,
    sessionRoot,
    splitLanePrefixes,
    laneAgentProblem,
    retryLanesPrompt,
    turnPermission,
    readOnlyReach,
    enforcedConfigContent,
    coldEnforcement,
    readOnlyLeaks,
    lastServeLine,
    setStartupDeadline,
    setReplyConfirmWait,
    resetChipBackoff,
    resetOpenCode1Deprecation,
    CHILD_MAX_ROWS,
    // What activation schedules: the server, then the folder's agent list.
    prewarmServer: prewarmFolder,
    createLeakGate,
    CONTEXT_HOLD_BYTES,
    createEchoGate,
    partDeltaOf,
    providerRetryOf,
    outcomeOf
};

export function deactivate(): void {
    stopServer();
}
