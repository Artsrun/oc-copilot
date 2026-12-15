import * as path from "node:path";
import * as vscode from "vscode";
import { config, logChannel } from "./core";
import { activeCwd, resolveFolder } from "./host";
import { getModelCatalog, setDefaultModel } from "./models";
import { diagnose, pickWorktree, quickActions } from "./commands";
import { chatQuery, composeParallel, insertIntoChat } from "./compose";
import { refreshStatus, setActiveSession } from "./session";
import { forgetDataFolderClashes, stopServer } from "./net";
import { baseText, changedFiles, removeWorktree, worktreeDiff } from "./worktree";

// Read-only documents: a worktree file as its base commit has it.
const BASE_SCHEME = "ocb-base";

// The non-chat commands in the manifest, registered once at activation, and the
// ones only the chat layer's buttons run (retryLast, newChat, newSession, sessions,
// composeParallel, the worktree set): undeclared since 1.0, so no palette entry,
// kept until the chat layer goes (AGENTS.md, §1). The chat-generated commands
// (`/new`, `/model`, …) are handled inside handleChat.
export function registerCommands(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
        vscode.commands.registerCommand("opencodeCopilotBridge.setModel", () => setDefaultModel()),
        vscode.commands.registerCommand("opencodeCopilotBridge.showLog", () => logChannel.show()),
        vscode.commands.registerCommand("opencodeCopilotBridge.diagnose", () => diagnose()),
        vscode.commands.registerCommand("opencodeCopilotBridge.refreshModels", async () => {
            const settings = config();
            const cwd = activeCwd();
            const catalog = await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: "Refreshing the OpenCode model catalog",
                    cancellable: false
                },
                () => getModelCatalog(settings.get<string>("executable", "opencode"), cwd, { force: true })
            );
            void vscode.window.showInformationMessage(
                catalog.source === "live"
                    ? `OpenCode: cached ${catalog.models.length} models.`
                    : `OpenCode: could not reach the CLI — still using ${catalog.models.length} model(s) from the ${catalog.source} tier.`
            );
        }),
        vscode.commands.registerCommand("opencodeCopilotBridge.quickActions", () => quickActions()),
        // /worktree buttons: arguments come from the button the run rendered.
        // VS Code's multi-file diff, one row per file; the base side comes from
        // BASE_SCHEME below, so nothing is written. A host without `vscode.changes`
        // gets the whole diff as text, as before.
        vscode.commands.registerCommand("opencodeCopilotBridge.worktreeDiff", async (wt?: { path: string; baseSha: string; branch: string }) => {
            if (!wt?.path) {
                return;
            }
            const maxMB = config().get<number>("worktreeDiffMaxMB", 16);
            const files = await changedFiles(wt, maxMB);
            if (!files.length) {
                void vscode.window.showInformationMessage(`OpenCode: no changes in ${wt.branch ?? wt.path}.`);
                return;
            }
            const base = (rel: string, empty = false): vscode.Uri =>
                vscode.Uri.from({ scheme: BASE_SCHEME, path: `/${rel}`, query: JSON.stringify({ wt: wt.path, base: wt.baseSha, rel, ...(empty ? { empty: true } : {}) }) });
            const rows = files.map((f) => {
                const onDisk = vscode.Uri.file(path.join(wt.path, f.path));
                return [onDisk, base(f.path, f.status === "A"), f.status === "D" ? base(f.path, true) : onDisk];
            });
            try {
                await vscode.commands.executeCommand("vscode.changes", `${wt.branch ?? "worktree"} against ${String(wt.baseSha).slice(0, 7)}`, rows);
            } catch (error) {
                logChannel.appendLine(`worktree diff: vscode.changes failed (${error instanceof Error ? error.message : String(error)}); the diff opens as text`);
                const doc = await vscode.workspace.openTextDocument({ content: (await worktreeDiff(wt, false, maxMB)) || "(no changes)", language: "diff" });
                await vscode.window.showTextDocument(doc, { preview: true });
            }
        }),
        vscode.commands.registerCommand("opencodeCopilotBridge.worktrees", () => pickWorktree()),
        vscode.commands.registerCommand("opencodeCopilotBridge.worktreeOpen", async (wt?: { path: string }) => {
            if (wt?.path) {
                await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(wt.path), { forceNewWindow: true });
            }
        }),
        vscode.commands.registerCommand("opencodeCopilotBridge.worktreeRemove", async (wt?: { root: string; path: string; branch: string }) => {
            if (!wt?.path) {
                return;
            }
            const pick = await vscode.window.showWarningMessage(
                `Remove worktree ${wt.path} and delete branch ${wt.branch}? Uncommitted changes there are lost.`,
                { modal: true },
                "Remove"
            );
            if (pick !== "Remove") {
                return;
            }
            const res = await removeWorktree(wt.root, wt.path, wt.branch);
            void (res.code === 0
                ? vscode.window.showInformationMessage(`Removed ${wt.path} and ${wt.branch}.`)
                : vscode.window.showErrorMessage(`git worktree remove failed: ${res.stderr.trim()}`));
        }),
        vscode.commands.registerCommand("opencodeCopilotBridge.retryLast", async (promptArg?: string) => {
            // With no prompt: open the chat with `@oc ` typed. `chat.open`
            // without isPartialQuery SUBMITS (chatActions.ts); only an explicit
            // prompt is sent.
            const text = typeof promptArg === "string" ? promptArg.trim() : "";
            const query = text ? `@oc ${text}` : "@oc ";
            try {
                await vscode.commands.executeCommand(
                    "workbench.action.chat.open",
                    text ? { query } : { query, isPartialQuery: true }
                );
            } catch {
                await vscode.env.clipboard?.writeText?.(query);
                void vscode.window.showInformationMessage(
                    "Copied the prompt to the clipboard — paste it into Copilot Chat."
                );
            }
        }),
        // The only reset that clears what the user can SEE: `/new` resets the
        // OpenCode session, this resets the Copilot thread around it. A brand-new
        // thread has no history for threadSession() to walk, so a fresh session
        // follows for free. Both command ids are tried because the host owns
        // their naming, and failing to open a chat must never throw.
        // `prefill`: a bare command word only (`/worktree `, from the New worktree
        // button); anything else is ignored, and nothing is ever sent.
        vscode.commands.registerCommand("opencodeCopilotBridge.newChat", async (prefill?: unknown) => {
            const word = typeof prefill === "string" && /^\/[a-z]+ $/.test(prefill) ? prefill : "";
            for (const id of ["workbench.action.chat.newChat", "workbench.action.chat.new"]) {
                try {
                    await vscode.commands.executeCommand(id);
                    // Prefill the participant so the empty thread is one keystroke
                    // from useful rather than one more thing to remember to type.
                    try {
                        await vscode.commands.executeCommand("workbench.action.chat.open", {
                            query: `@oc ${word}`,
                            isPartialQuery: true
                        });
                    } catch {
                        // The thread is open and empty; the prefill is a nicety.
                    }
                    return;
                } catch {
                    // Try the next id.
                }
            }
            void vscode.window.showInformationMessage(
                "OpenCode: this VS Code build has no \"new chat\" command — use the + button in the Chat view."
            );
        }),
        // New Session = a new chat with `@oc ` typed. A new thread has no
        // history, so its first message starts a fresh OpenCode session; the
        // chat you left keeps its own. Under workspace scope the folder pointer
        // is reset too.
        vscode.commands.registerCommand("opencodeCopilotBridge.newSession", async () => {
            const cwd = resolveFolder()?.folder.uri.fsPath;
            if (cwd && config().get<string>("sessionScope", "thread") === "workspace") {
                await setActiveSession(cwd, { turns: 0 });
                refreshStatus(cwd);
            }
            await vscode.commands.executeCommand("opencodeCopilotBridge.newChat");
        }),
        // `@oc /sessions` in the chat: the list needs a chat to bind to.
        vscode.commands.registerCommand("opencodeCopilotBridge.sessions", async () => {
            try {
                await vscode.commands.executeCommand("workbench.action.chat.open", { query: "@oc /sessions" });
            } catch {
                void vscode.window.showInformationMessage("OpenCode: send `@oc /sessions` in a chat.");
            }
        }),
        vscode.commands.registerCommand("opencodeCopilotBridge.composeParallel", async () => {
            const lanes = await composeParallel();
            if (lanes && !(await insertIntoChat(chatQuery(lanes)))) {
                await vscode.env.clipboard?.writeText?.(chatQuery(lanes));
                void vscode.window.showInformationMessage("Copied the /parallel command — paste it into Copilot Chat.");
            }
        }),
        vscode.workspace.onDidChangeConfiguration?.((event) => {
            if (event.affectsConfiguration("opencodeCopilotBridge")) {
                refreshStatus();
            }
            // Another data folder: this window's server runs on the old one, and a
            // remembered 2.x clash may not hold there. An adopted server keeps its own.
            if (event.affectsConfiguration("opencodeCopilotBridge.dataHome")) {
                forgetDataFolderClashes();
                stopServer();
                logChannel.appendLine("dataHome changed: the managed server stops; the next message starts one on the new folder");
            }
            // A server keeps the environment it started with (OTEL_EXPORTER_OTLP_ENDPOINT).
            if (event.affectsConfiguration("opencodeCopilotBridge.otlpEndpoint")) {
                stopServer();
                logChannel.appendLine("otlpEndpoint changed: the managed server stops; the next message starts one with the new endpoint");
            }
        }) ?? { dispose: () => undefined },
        // The left side of Show full diff: a file as the worktree's base commit has it.
        vscode.workspace.registerTextDocumentContentProvider?.(BASE_SCHEME, {
            provideTextDocumentContent: async (uri) => {
                try {
                    const q = JSON.parse(uri.query) as { wt?: unknown; base?: unknown; rel?: unknown; empty?: unknown };
                    return q.empty || typeof q.wt !== "string" || typeof q.base !== "string" || typeof q.rel !== "string" ? "" : await baseText(q.wt, q.base, q.rel);
                } catch {
                    return "";
                }
            }
        }) ?? { dispose: () => undefined }
    );
    refreshStatus();
}