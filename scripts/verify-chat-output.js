// The suite (AGENTS.md §5): stubs vscode, loads out/extension.js, drives chat
// turns through fake OpenCode binaries, and prints ALL <N> CHECKS PASSED.
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const work = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-verify-"));

// v181: chips, prompts and marks live in out/followups.json. Checks name chips
// by KEY and compare against the exact label the extension ships, so a copy
// edit in the JSON never needs a test edit — and a typo in code still fails.
const FJ = require(path.join(__dirname, "..", "out", "followups.json"));
const L = Object.fromEntries(Object.entries(FJ.chips).map(([k, c]) => [k, `${c.kao} ${c.label}`]));
const M = FJ.marks;
// v183: prompts are templates ending in {tail}; checks read them resolved.
const fillTail = (t) => String(t).replace(/\{tail\}/g, FJ.tail).trim();
const P = Object.fromEntries(Object.entries(FJ.prompts).map(([k, v]) => [k, fillTail(v)]));
// v184: an answer-derived chip's label exactly as the extension builds it from
// the JSON (kaomoji first where the template has one). Checks name chips by
// template key, so a copy edit never needs a test edit — and a relabel can never
// turn a "this chip is absent" check vacuous (v183's hardcoded labels would have).
const NL = (key, vars = {}) => {
    const t = FJ.natural && FJ.natural[key];
    if (!t) return `<no natural.${key}>`;
    const label = String(t.label).replace(/\{(\w+)\}/g, (all, k) => (k in vars ? vars[k] : all));
    return t.kao ? `${t.kao} ${label}` : label;
};
// The static words of a template (placeholders cut out) — what must never be
// spelled out again in src.
const staticParts = (t) => String(t).split(/\{\w+\}/).map((x) => x.trim()).filter((x) => x.length >= 12);
// Everything any turn in this suite rendered to chat (markdown + progress):
// KM sweeps it for emoji at the end — the artifact, not the source.
const renderedAll = [];
// v182: raw markdown parts (MarkdownString objects keep supportHtml) and every
// progress line, so KB can assert what crossed the stream, not a helper's output.
const mdPartsAll = [];
const progressAll = [];
// v187: marks arrive as inline-code pills; checks about WORDS read the text without them.
const PILL_MARKS = Object.values(require(path.join(__dirname, "..", "src", "followups.json")).marks);
const plain = (text) => PILL_MARKS.reduce((t, m) => t.split("`" + m + "`").join(m), String(text));
const marker = path.join(work, "injected-marker.txt");

// The suite hands `work` to the stub as the workspace root, so every OpenCode
// process it spawns inherits it as cwd — and Windows locks a directory that is
// any live process's cwd. Measured: the lock clears ~0.1s after THIS process
// exits, not before, so no in-process retry can ever win the race. Sweeping at
// startup instead is what actually collects them: by the next run the previous
// run's children are gone and its directories delete cleanly. Without this the
// suite leaks a directory per run indefinitely (12 had accumulated when this was
// found), which is the same "a probe litters the tree it validates" failure that
// AGENTS.md §4 warns about.
function sweepStaleTemp() {
    const tmp = os.tmpdir();
    let swept = 0;
    for (const name of fs.readdirSync(tmp)) {
        // The whole `ocb-*` namespace in tmpdir belongs to this project's probes
        // (ocb-verify, ocb-shim, ocb-env, ocb-bare, ocb-root-b, ocb-probe).
        const stale = /^ocb-/.test(name);
        if (!stale) {
            continue;
        }
        const full = path.join(tmp, name);
        if (full === work) {
            continue;
        }
        try {
            fs.rmSync(full, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
            swept += 1;
        } catch {
            // A concurrent run still owns it. Leave it; the next sweep gets it.
        }
    }
    if (swept) {
        console.log(`(cleanup) swept ${swept} stale temp director${swept === 1 ? "y" : "ies"} from previous runs`);
    }
}
sweepStaleTemp();

const FAKE_AGENT_LIST =
    "if (process.argv.includes('agent') && process.argv.includes('list')) {\n" +
    "  let occ = {}; try { occ = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}') || {}; } catch {}\n" +
    "  const rules = (perm) => Object.entries(perm || {}).flatMap(([k, v]) => typeof v === 'string' ? [{ permission: k, pattern: '*', action: v }] : Object.entries(v || {}).map(([p, a]) => ({ permission: k, pattern: p, action: a })));\n" +
    "  const out = [['build', 'primary'], ['plan', 'primary'], ['explore', 'subagent'], ['general', 'subagent']].map(([name, mode]) =>\n" +
    "    name + ' (' + mode + ')\\n  ' + JSON.stringify([{ permission: '*', pattern: '*', action: 'allow' }, ...rules(occ.agent?.[name]?.permission), { permission: 'external_directory', pattern: '/tmp/ocb-fake-data/opencode/tool-output/*', action: 'allow' }], null, 2) + '\\n');\n" +
    "  process.stdout.write(out.join(''));\n" +
    "  process.exit(0);\n" +
    "}\n";

function writeFake(name, events, extraJs) {
    const file = path.join(work, name);
    const argvFile = file + ".argv";
    const body =
        "#!/usr/bin/env node\n" +
        "const fs = require('fs');\n" +
        // Two lanes run one fake at once, and an in-place rewrite tore its record: the
        // shorter argv over the longer one's tail, which `lastArgv` could not parse (PA,
        // Windows CI, PR #21). Written beside and renamed over, a reader sees one whole
        // record (AR).
        "const put = (f, s) => { const t = f + '.' + process.pid + '.tmp'; fs.writeFileSync(t, s); for (let i = 0; ; i += 1) { try { fs.renameSync(t, f); return; } catch (e) { if (i >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e; const until = Date.now() + 10; while (Date.now() < until); } } };\n" +
        // 0.0.219: a cold read-only turn lists agents first (`opencode agent list`).
        // Answer as OpenCode does — defaults, then the injected config's rules in
        // key order, then the tool-output allow it appends (1.19.0 measured) —
        // before the argv record, so lastArgv stays the run. Fakes that script
        // their own listing (PA) keep it.
        // OCB_TRIAGE_LOG (0.0.254): every fake run, by fake and major, for scripts/triage-ports.js.
        "if (process.env.OCB_TRIAGE_LOG) fs.appendFileSync(process.env.OCB_TRIAGE_LOG, JSON.stringify({ t: Date.now(), fake: " + JSON.stringify(name) +
        ", two: " + JSON.stringify((extraJs || "").includes("fake-opencode2")) + ", version: process.argv.includes('--version'), sub: process.argv[2] ?? null }) + '\\n');\n" +
        ((extraJs || "").includes("'agent'") ? "" : FAKE_AGENT_LIST) +
        "put(" +
        JSON.stringify(argvFile) +
        ", JSON.stringify(process.argv));\n" +
        // v183: what the real CLI resolves its directory from (PWD first).
        "put(" +
        JSON.stringify(file + ".env") +
        ", JSON.stringify({ pwd: process.env.PWD ?? null, cwd: process.cwd(), occ: process.env.OPENCODE_CONFIG_CONTENT ?? null, xdg: process.env.XDG_DATA_HOME ?? null, otlp: process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? null }));\n" +
        ((extraJs || "").includes("--version") ? "" : "if (process.argv.includes('--version')) { process.stdout.write('1.19.0\\n'); process.exit(0); }\n") +
        "const events = " +
        JSON.stringify(events) +
        ";\nfor (const ev of events) process.stdout.write(JSON.stringify(ev) + '\\n');\n" +
        (extraJs || "");
    fs.writeFileSync(file, body);
    fs.chmodSync(file, 0o755);
    if (process.platform === "win32") {
        const cmd = file + ".cmd";
        fs.writeFileSync(cmd, `@echo off\r\nnode "${file}" %*\r\n`);
        return cmd;
    }
    return file;
}

const happy = writeFake("fake-ok.js", [
    { type: "reasoning", sessionID: "ses_test", part: { text: "Thinking about the redirect bug.\nNeed to inspect login.ts." } },
    {
        type: "tool_use",
        sessionID: "ses_test",
        part: {
            tool: "grep",
            state: { input: { pattern: "redirect" }, output: "src/login.ts:41: res.redirect('/')", time: { start: 0, end: 120 } }
        }
    },
    {
        type: "tool_use",
        sessionID: "ses_test",
        part: {
            tool: "read",
            state: { input: { filePath: "src/login.ts" }, output: "export function login() {}", time: { start: 0, end: 80 } }
        }
    },
    { type: "text", sessionID: "ses_test", part: { text: "The redirect loop comes from a stale cookie." } },
    {
        type: "step_finish",
        sessionID: "ses_test",
        part: {
            reason: "stop",
            cost: 0.0031,
            tokens: { input: 1200, output: 340, reasoning: 90, total: 1540, cache: { read: 10, write: 0 } }
        }
    }
]);

const partial = writeFake("fake-partial.js", [
    { type: "reasoning", sessionID: "ses_diff", part: { text: "User wants diffs between current branch and dev-newplat." } },
    {
        type: "tool_use",
        sessionID: "ses_diff",
        part: {
            tool: "bash",
            state: {
                input: {
                    command:
                        "git branch --show-current && git fetch origin dev-newplat --quiet 2>&1; git diff origin/dev-newplat"
                },
                output: "feat/login\ndiff --git a/src/login.ts b/src/login.ts\n+return false;"
            }
        }
    },
    { type: "text", sessionID: "ses_diff", part: { text: "check current branch difs with dev-newplat" } }
]);

const inflight = writeFake(
    "fake-inflight.js",
    [
        {
            type: "tool_use",
            sessionID: "ses_to",
            part: {
                tool: "bash",
                state: { input: { command: "git branch --show-current" }, output: "feat/login\n" }
            }
        },
        {
            type: "tool_use",
            sessionID: "ses_to",
            part: {
                tool: "bash",
                state: { input: { command: "git fetch origin dev-newplat" }, output: "" }
            }
        }
    ],
    "setTimeout(() => {}, 5000);\n"
);

const settings = {
    executable: happy,
    model: "",
    timeoutMs: 30000,
    pure: false,
    gitScan: true,
    transport: "cli",
    autoCompact: false,
    autoCompactEveryTurns: 8,
    showThoughtProcess: true,
    turnFooter: true,
    debugLog: false,
    fallbackModels: [],
    notifyOnCompletion: true,
    notifyAfterMs: 30000,
    statusBar: true,
    progressHeartbeatMs: 0,
    groupProgress: true,
    kaomojiBadges: true,
    includeEditorSelection: false,
    serverHostname: "127.0.0.1",
    idleTimeoutMs: 0,
    clarifyVaguePrompts: true,
    maxHandoffAttempts: 3,
    modelCatalogTtlMinutes: 360,
    parallelAllowWrite: false,
    worktreeDiffMaxMB: 16,
    sessionScope: "thread",
    devAgent: "build",
    planAgent: "plan",
    readOnlySubagents: ["explore"],
    enforceReadOnly: true,
    opencode2: true,
    dataHome: "",
    otlpEndpoint: "",
    readOnlyTools: ["git-scan_gitScan"],
    attachDevToServer: true,
    prewarmServer: true,
    toolQuietMs: 600000,
    busySessionPolicy: "abort",
    commandAliases: {},
    effort: "",
    autoParallel: "offer"
};

const repoDir = path.join(__dirname, "..");
let quickPickScript;
const quickPicksShown = [];
let lastStatusItem;
// Every text the bar was given, in order: a value up for less than a poll still counts.
const statusWrites = [];
const registeredCommands = new Map();
// 0.0.229: the worktree diff's base side (`ocb-base:`), read back by WT16.
const contentProviders = new Map();
const logLines = [];
let gitScanProvider;
const workspaceEvents = { trust: [], folders: [], configuration: [] };
const event210 = (list) => (cb) => (list.push(cb), { dispose() {} });

const vscodeStub = {
    workspace: {
        workspaceFolders: [{ uri: { fsPath: work, scheme: "file" }, name: path.basename(work), index: 0 }],
        getWorkspaceFolder: (uri) =>
            (vscodeStub.workspace.workspaceFolders || []).find(
                (f) => uri && uri.fsPath && uri.fsPath.startsWith(f.uri.fsPath)
            ),
        getConfiguration: () => ({
            get: (key, def) => (settings[key] !== undefined ? settings[key] : def),
            update: async () => { }
        }),
        registerTextDocumentContentProvider: (scheme, provider) => (contentProviders.set(scheme, provider), { dispose() { } }),
        fs: {
            createDirectory: async (uri) => fs.mkdirSync(uri.fsPath, { recursive: true }),
            readFile: async (uri) => fs.readFileSync(uri.fsPath),
            writeFile: async (uri, buf) => fs.writeFileSync(uri.fsPath, buf)
        }
    },
    lm: { registerMcpServerDefinitionProvider: (id, provider) => {
        if (id === "opencodeCopilotBridge.gitScan") gitScanProvider = provider;
        return { dispose() {} };
    } },
    McpStdioServerDefinition: class {
        constructor(label, command, args, env, version) { Object.assign(this, { label, command, args, env, version }); }
    },
    EventEmitter: class {
        constructor() { this.listeners = []; this.event = event210(this.listeners); }
        fire() { for (const cb of this.listeners) cb(); }
        dispose() { this.listeners = []; }
    },
    window: {
        activeTextEditor: undefined,
        state: { focused: true },
        createOutputChannel: () => ({ appendLine: (line) => logLines.push(String(line)), show() { }, dispose() { } }),
        // v184: kept, so a check can read what the bar says after a turn.
        createStatusBarItem: () =>
            (lastStatusItem = {
                _text: "",
                get text() {
                    return this._text;
                },
                set text(value) {
                    this._text = value;
                    statusWrites.push(value);
                },
                tooltip: "",
                command: "",
                backgroundColor: undefined,
                show() { },
                hide() { },
                dispose() { }
            }),
        showInformationMessage() { },
        showWarningMessage() { },
        showErrorMessage() { },
        showQuickPick: async () => undefined,
        // v190: a scriptable createQuickPick. `quickPickScript(qp)` drives it
        // after show() (set value, activeItems, fire accept/button/hide); by
        // default it is dismissed, as Esc would.
        createQuickPick: () => {
            const on = (list) => (cb) => (list.push(cb), { dispose() { } });
            const qp = {
                title: "", placeholder: "", value: "", step: undefined, totalSteps: undefined, items: [], activeItems: [], selectedItems: [], buttons: [],
                ignoreFocusOut: false, shown: 0, disposed: false,
                _accept: [], _button: [], _hide: [],
                onDidAccept: undefined, onDidTriggerButton: undefined, onDidHide: undefined,
                accept() { for (const cb of qp._accept) cb(); },
                trigger(b) { for (const cb of qp._button) cb(b ?? qp.buttons[0]); },
                hide() { for (const cb of qp._hide) cb(); },
                show() { qp.shown += 1; quickPicksShown.push(qp); queueMicrotask(() => (quickPickScript ?? ((q) => q.hide()))(qp)); },
                dispose() { qp.disposed = true; }
            };
            qp.onDidAccept = on(qp._accept);
            qp.onDidTriggerButton = on(qp._button);
            qp.onDidHide = on(qp._hide);
            return qp;
        },
        withProgress: async (_options, task) => task({ report() { } }, { isCancellationRequested: false })
    },
    chat: {
        // v186: two participants (panel + inline). Keyed by id so the inline
        // one can never replace the handler every other check drives.
        createChatParticipant: (id, handler) => {
            const participant = { id, iconPath: undefined, followupProvider: undefined, dispose() {} };
            (global.__participants = global.__participants || {})[id] = { handler, participant };
            if (id === "opencodeCopilotBridge.chat") {
                global.__handler = handler;
                global.__participant = participant;
            }
            return participant;
        }
    },
    commands: {
        registerCommand: (id, handler) => (registeredCommands.set(id, handler), { dispose() { } }),
        executeCommand: async () => undefined
    },
    Uri: {
        file: (p) => ({ fsPath: p, scheme: "file", toString: () => p }),
        from: (c) => ({ scheme: c.scheme, path: c.path ?? "", query: c.query ?? "", fsPath: c.path ?? "", toString: () => `${c.scheme}:${c.path ?? ""}?${c.query ?? ""}` }),
        joinPath: (base, ...parts) => {
            const p = path.join(base.fsPath, ...parts);
            return { fsPath: p, scheme: "file", toString: () => p };
        }
    },
    ThemeColor: class { constructor(id) { this.id = id; } },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    Range: class { constructor(sl, sc, el, ec) { this.start = { line: sl, character: sc }; this.end = { line: el, character: ec }; } },
    Location: class { constructor(uri, range) { this.uri = uri; this.range = range; } },
    MarkdownString: class { constructor(v) { this.value = v; } },
    ChatResponseReferencePart: class { constructor(value) { this.value = value; } },
    version: "1.136.0",
    env: { clipboard: { writeText: async () => { } }, appName: "Code", remoteName: undefined, uiKind: 1 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    ProgressLocation: { Notification: 15 }
};
vscodeStub.workspace.onDidChangeConfiguration = event210(workspaceEvents.configuration);
vscodeStub.workspace.onDidGrantWorkspaceTrust = event210(workspaceEvents.trust);
vscodeStub.workspace.onDidChangeWorkspaceFolders = event210(workspaceEvents.folders);

const originalLoad = Module._load;
Module._load = function (request, ...rest) {
    if (request === "vscode") return vscodeStub;
    return originalLoad.call(this, request, ...rest);
};

const ext = require(path.join(__dirname, "..", "out", "extension.js"));
const memento = new Map();
const globalMemento = new Map();
ext.activate({
    subscriptions: [],
    extensionUri: { fsPath: repoDir, scheme: "file", toString: () => repoDir },
    extensionPath: repoDir,
    globalStorageUri: vscodeStub.Uri.file(path.join(work, "global-storage")),
    extension: { packageJSON: JSON.parse(fs.readFileSync(path.join(repoDir, "package.json"), "utf8")) },
    workspaceState: { get: (k) => memento.get(k), update: async (k, v) => void memento.set(k, v) },
    globalState: { get: (k) => globalMemento.get(k), update: async (k, v) => void globalMemento.set(k, v) }
});

function stream() {
    const chatMarkdown = [];
    const anchors = [];
    const buttons = [];
    const refs = [];
    const progress = [];
    const listeners = [];
    const token = {
        isCancellationRequested: false,
        onCancellationRequested: (cb) => (listeners.push(cb), { dispose() { } }),
        // Test-only: flip the flag then fan out, exactly like VS Code does.
        cancel() {
            token.isCancellationRequested = true;
            for (const cb of listeners) cb();
        }
    };
    return {
        chatMarkdown,
        anchors,
        buttons,
        refs,
        progress,
        response: {
            markdown: (v) => {
                const text = typeof v === "string" ? v : String(v.value ?? v);
                chatMarkdown.push(text);
                renderedAll.push(text);
                mdPartsAll.push(v);
            },
            progress: (v) => (progress.push(String(v)), renderedAll.push(String(v)), progressAll.push(String(v))),
            anchor: (uri, title) => anchors.push({ uri, title }),
            button: (b) => buttons.push(b),
            reference: (uri) => refs.push(uri.fsPath ?? String(uri))
        },
        token
    };
}

// v184: what the REAL host does with a participant's stream, read from
// microsoft/vscode main@75f204b. stream() above keeps every chunk and runs every
// task — which is how v182/v183 shipped a spinner that outlives Stop and writes
// that throw after it. This one models:
//  - extHostChatAgents2.ts: a frozen object literal whose methods use `this`
//    (anchor() is `this.push(…)`); send() batches per microtask; a task's rows
//    and result go out only after its header's batch is acknowledged; the turn
//    is raced against Stop + 1000ms (raceCancellationWithTimeout), then the
//    stream is closed and every later call THROWS;
//  - chatServiceImpl.ts: once the request's token is cancelled, every chunk is
//    dropped (progressCallback); mainThreadChatAgents2.ts: chunks after the
//    request finished are dropped ("No pending progress");
//  - chatModel.ts cancel() settles tool invocations, not tasks, and
//    chatTaskContentPart.ts keeps a task part while its settledness is
//    unchanged: a task with no rows that never settles spins for good.
function hostStream() {
    const main = { parts: [], tasks: [], cancelled: false, pending: true, droppedAfterCancel: 0, droppedAfterEnd: 0 };
    const stats = { writesAfterCancel: 0, throwsAfterClose: 0 };
    let closed = false;
    let cancelledAt;
    const accept = (chunk, handle) => {
        if (!main.pending) return void main.droppedAfterEnd++;
        if (main.cancelled) return void main.droppedAfterCancel++;
        if (chunk.kind === "progressTask") {
            main.tasks[handle] = { title: chunk.content, rows: [], settled: false, result: undefined };
            main.parts.push({ kind: "task", handle });
        } else if (chunk.kind === "taskRow") {
            if (main.tasks[handle]) main.tasks[handle].rows.push(chunk.row);
        } else if (chunk.kind === "taskResult") {
            if (main.tasks[handle]) Object.assign(main.tasks[handle], { settled: true, result: chunk.result });
        } else {
            main.parts.push(chunk);
        }
    };
    const queue = [];
    let notify = [];
    const send = (chunk, handle) => {
        if (queue.push(handle !== undefined ? [chunk, handle] : chunk) === 1) {
            queueMicrotask(() => {
                const toNotify = notify;
                notify = [];
                for (const item of queue.splice(0)) {
                    const [c, h] = Array.isArray(item) ? item : [item, undefined];
                    accept(c, h);
                }
                // The RPC reply (the "ack") comes back a macrotask later.
                setTimeout(() => toNotify.forEach((f) => f()), 2);
            });
        }
        return handle !== undefined ? new Promise((resolve) => notify.push(resolve)) : undefined;
    };
    let pool = 0;
    // A row with a file renders `cart.js  #read` (chatReferencesContentPart.ts, 1.139).
    const rowText = (p) =>
        (p && p.value && (p.value.value && p.value.value.fsPath ? `${path.basename(p.value.value.fsPath)} #${p.value.variableName}` : p.value.variableName ?? String(p.value))) || String(p);
    const check = () => {
        if (main.cancelled) stats.writesAfterCancel++;
        if (closed) {
            stats.throwsAfterClose++;
            throw new Error("Response stream has been closed");
        }
    };
    const report = (dto, task) => {
        if (!task) return void send(dto);
        const handle = pool++;
        const acked = send({ kind: "progressTask", content: dto.content }, handle);
        const reporter = { report: (p) => void acked.then(() => send({ kind: "taskRow", row: rowText(p) }, handle)) };
        Promise.all([acked, task(reporter)]).then(([, res]) => send({ kind: "taskResult", result: res }, handle));
    };
    const response = Object.freeze({
        markdown(value) {
            check();
            report({ kind: "markdownContent", content: typeof value === "string" ? value : value.value, supportHtml: Boolean(value && value.supportHtml) });
            return this;
        },
        progress(value, task) {
            check();
            report({ kind: task ? "progressTask" : "progressMessage", content: String(value) }, task);
            return this;
        },
        button(value) {
            check();
            report({ kind: "command", command: value });
            return this;
        },
        reference(value) {
            check();
            report({ kind: "reference", reference: value });
            return this;
        },
        anchor(value, title) {
            return this.push({ kind: "inlineReference", value, title });
        },
        push(part) {
            check();
            report(part);
            return this;
        }
    });
    const listeners = [];
    const token = {
        isCancellationRequested: false,
        onCancellationRequested(cb) {
            if (token.isCancellationRequested) {
                const h = setTimeout(cb, 0);
                return { dispose: () => clearTimeout(h) };
            }
            listeners.push(cb);
            return { dispose: () => void (listeners.includes(cb) && listeners.splice(listeners.indexOf(cb), 1)) };
        }
    };
    const cancel = () => {
        cancelledAt = Date.now();
        main.cancelled = true;
        token.isCancellationRequested = true;
        for (const cb of listeners.splice(0)) cb();
    };
    const close = () => {
        closed = true;
        main.pending = false;
    };
    const invoke = async (handler) => {
        let doneAt;
        const task = Promise.resolve()
            .then(() => handler(response, token))
            .finally(() => (doneAt = Date.now()));
        task.catch(() => undefined);
        const result = await new Promise((resolve) => {
            const ref = token.onCancellationRequested(async () => {
                ref.dispose();
                await new Promise((r) => setTimeout(r, 1000));
                resolve(undefined);
            });
            task.then(resolve, () => resolve(undefined)).finally(() => ref.dispose());
        });
        close();
        return { result, handlerTask: task, timing: () => ({ handlerAfterCancelMs: cancelledAt && doneAt ? doneAt - cancelledAt : undefined }) };
    };
    const spinning = () => main.tasks.filter((t) => t && !t.settled && t.rows.length === 0);
    const lines = () => main.parts.filter((p) => p.kind === "progressMessage").map((p) => p.content);
    return { response, token, cancel, close, invoke, main, stats, spinning, lines };
}
const waitFor = async (pred, ms = 5000) => {
    const t = Date.now();
    while (!pred() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 20));
    return pred();
};

function lastEnv(name) {
    const file = path.join(work, name + ".env");
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
}
const samePath = (a, b) => {
    try {
        return Boolean(a && b) && fs.realpathSync(a) === fs.realpathSync(b);
    } catch {
        return false;
    }
};

function lastArgv(name) {
    const file = path.join(work, name + ".argv");
    if (!fs.existsSync(file)) return [];
    return JSON.parse(fs.readFileSync(file, "utf8"));
}

// v164 (B3): `contributes.configuration` is an array of titled groups. Several
// checks still want the flat property map (default drift, shipped-defaults), so
// this folds the groups back together. It doubles as the B3 union check: any key
// in two groups, or missing the pragma, is caught here.
function collectConfigProperties(configuration) {
    if (!configuration) {
        return {};
    }
    // Pre-v164 single-object form.
    if (!Array.isArray(configuration)) {
        return configuration.properties || {};
    }
    const out = {};
    const seen = new Set();
    for (const group of configuration) {
        if (!group || typeof group.title !== "string" || !group.properties) {
            throw new Error("B3 configuration group missing a title or properties");
        }
        for (const key of Object.keys(group.properties)) {
            if (seen.has(key)) {
                throw new Error(`B3 configuration key in two groups: ${key}`);
            }
            seen.add(key);
            out[key] = group.properties[key];
        }
    }
    return out;
}

// The run's cap: about 5 minutes on CI's slowest runner (Windows), its job limit 30.
// Past it, or 20 s after the banner with something still open, the watchdog says what
// is open and exits 1 (WD).
const suiteChecks = [];
const suiteWatchdog = require(path.join(__dirname, "fixtures", "suite-watchdog.js"))({
    capMs: Number(process.env.OCB_SUITE_CAP_MS) || 15 * 60 * 1000,
    last: () => suiteChecks.at(-1)?.[0],
    count: () => suiteChecks.length,
    tail: () => logLines.slice(-12)
});

(async () => {
    const checks = suiteChecks;
    const add = (name, ok) => {
        checks.push([name, ok]);
        // OCB_TRIAGE_LOG: when each check was added, so a fake run is counted for the check after it.
        if (process.env.OCB_TRIAGE_LOG) fs.appendFileSync(process.env.OCB_TRIAGE_LOG + ".checks", JSON.stringify({ t: Date.now(), name: String(name) }) + "\n");
    };
    // OCB_TRIAGE_LOG (0.0.254): the suite's own servers that answer as OpenCode 1 (v5, the J*
    // servers, …) are 1.x fakes too, and writeFake never sees them: each request on a 1.x path
    // is logged, named by the line that made the server. 2.x is `/api/…` (fake-opencode2.js).
    if (process.env.OCB_TRIAGE_LOG) {
        const nodeHttp = require("node:http");
        const made = nodeHttp.createServer;
        const ONE = /^\/(global|session|agent|event|config|provider|file|find|path|project|tui|command|log|app|instance|experimental|auth)(\/|$)/;
        nodeHttp.createServer = (...args) => {
            const at = new Error().stack.split("\n")[2]?.match(/verify-chat-output\.js:(\d+)/)?.[1] ?? "?";
            const handler = args.find((a) => typeof a === "function");
            if (!handler) return made(...args);
            const counted = (req, res) => {
                if (ONE.test((req.url ?? "").split("?")[0])) fs.appendFileSync(process.env.OCB_TRIAGE_LOG, JSON.stringify({ t: Date.now(), fake: `server@${at}`, two: false, http: true }) + "\n");
                return handler(req, res);
            };
            return made(...args.map((a) => (a === handler ? counted : a)));
        };
    }

    // AR: a fake's records are renamed into place, never rewritten in place (see writeFake).
    {
        // The .js itself: on Windows writeFake returns the .cmd that runs it.
        writeFake("fake-ar.js", []);
        const arText = fs.readFileSync(path.join(work, "fake-ar.js"), "utf8");
        add("AR a fake writes its argv and env records beside them and renames them over",
            /put\(".*\.argv", JSON\.stringify\(process\.argv\)\)/.test(arText) && /put\(".*\.env", JSON\.stringify\(/.test(arText) &&
            /fs\.renameSync\(t, f\)/.test(arText) && !/fs\.writeFileSync\("[^"]*\.(argv|env)"/.test(arText));
    }

    // WD: the watchdog above, run in its own process. A hang printed nothing until CI's
    // 30-minute limit (PR #20, Windows, once in six runs): the checks print at the end,
    // and the gate captures the suite whole.
    {
        const { spawnSync } = require("node:child_process");
        const wdModule = JSON.stringify(path.join(__dirname, "fixtures", "suite-watchdog.js"));
        const wdRun = (body) => {
            const t0 = Date.now();
            const r = spawnSync(process.execPath, ["-e", `const wd = require(${wdModule});\n${body}`], { encoding: "utf8", timeout: 20000 });
            return { status: r.status, out: `${r.stdout}${r.stderr}`, ms: Date.now() - t0 };
        };
        const wdHung = wdRun([
            `const held = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "wd-held-child"], { stdio: "ignore" });`,
            `process.on("exit", () => held.kill());`,
            `require("node:http").createServer().listen(0, "127.0.0.1");`,
            `wd({ capMs: 400, last: () => "XY the last check", count: () => 7, tail: () => ["[12:00:00] a last log line"] });`,
            `setInterval(() => {}, 1000);`
        ].join("\n"));
        add(`WD a run past its cap exits 1 and names the last check, what is open and the log's tail (${wdHung.status}, ${wdHung.ms} ms)`,
            wdHung.status === 1 && wdHung.ms < 10000 && /WATCHDOG: the suite is still running/.test(wdHung.out) &&
            /checks so far: 7; the last: XY the last check/.test(wdHung.out) && /child \d+ .*wd-held-child/.test(wdHung.out) &&
            /server 127\.0\.0\.1:\d+/.test(wdHung.out) && /a last log line/.test(wdHung.out));
        const wdStuck = wdRun([
            `const w = wd({ capMs: 60000, graceMs: 300 });`,
            `require("node:net").createServer().listen(0, "127.0.0.1");`,
            `console.log("ALL 1 CHECKS PASSED");`,
            `w.finished();`
        ].join("\n"));
        add(`WD a finished run that does not exit is ended after the grace, naming what holds it (${wdStuck.status}, ${wdStuck.ms} ms)`,
            wdStuck.status === 1 && wdStuck.ms < 10000 && /ALL 1 CHECKS PASSED/.test(wdStuck.out) && /has not exited/.test(wdStuck.out) && /server 127\.0\.0\.1:\d+/.test(wdStuck.out));
        const wdClean = wdRun(`const w = wd({ capMs: 60000, graceMs: 60000 }); console.log("done"); w.finished();`);
        add(`WD a run that ends on its own is not held by the watchdog (${wdClean.status}, ${wdClean.ms} ms)`,
            wdClean.status === 0 && wdClean.ms < 10000 && !/WATCHDOG/.test(wdClean.out));
    }

    // OpenCode 2 as a group's OpenCode (0.0.243, AGENTS §1: the suite moves to the 2.x fake
    // before 1.x code goes). `oc2Use` runs a block on the fake 2.x server — its own record
    // of requests, its server stopped after — and puts the 1.x settings back. A prompt's
    // `[[script:<name>]]` plays `oc2Script(name, spec)`'s events inside a recorded turn.
    const oc2Record = path.join(work, "oc2-record.jsonl");
    const oc2Scripts = path.join(work, "oc2-scripts");
    fs.mkdirSync(oc2Scripts, { recursive: true });
    process.env.FAKE_OC2_SCRIPT_DIR = oc2Scripts;
    const oc2Fake = writeFake("fake-oc2-groups.js", [], `if (!process.argv.includes('--version') || true) require(${JSON.stringify(path.join(__dirname, "fixtures", "fake-opencode2.js"))})(process.argv);\n`);
    const oc2Reqs = () => (fs.existsSync(oc2Record) ? fs.readFileSync(oc2Record, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
    // What reached OpenCode: each prompt's session and text, and the sessions created.
    const oc2Prompts = () => oc2Reqs().filter((r) => r.method === "POST" && /^\/api\/session\/[^/]+\/prompt$/.test(r.path ?? "")).map((r) => ({ session: r.path.split("/")[3], text: String(r.body?.text ?? "") }));
    const oc2Created = () => oc2Reqs().filter((r) => r.method === "POST" && r.path === "/api/session").length;
    const oc2Script = (name, spec) => fs.writeFileSync(path.join(oc2Scripts, `${name}.json`), JSON.stringify(spec));
    const oc2Use = async (block, defaultScript) => {
        const saved = { executable: settings.executable, serverPort: settings.serverPort, transport: settings.transport, serverStartupPollMs: settings.serverStartupPollMs, opencode2: settings.opencode2 };
        const savedRecord = process.env.FAKE_OC2_RECORD;
        const savedScript = process.env.FAKE_OC2_SCRIPT;
        process.env.FAKE_OC2_RECORD = oc2Record;
        if (defaultScript) process.env.FAKE_OC2_SCRIPT = defaultScript;
        else delete process.env.FAKE_OC2_SCRIPT;
        fs.rmSync(oc2Record, { force: true });
        Object.assign(settings, { executable: oc2Fake, serverPort: 0, transport: "server", serverStartupPollMs: 50, opencode2: true });
        try {
            return await block();
        } finally {
            ext.deactivate();
            Object.assign(settings, saved);
            if (savedRecord === undefined) delete process.env.FAKE_OC2_RECORD;
            else process.env.FAKE_OC2_RECORD = savedRecord;
            if (savedScript === undefined) delete process.env.FAKE_OC2_SCRIPT;
            else process.env.FAKE_OC2_SCRIPT = savedScript;
        }
    };

    // A (0.0.254: on OpenCode 2): the happy turn as 2.x streams it — a thought, two tools, the answer.
    oc2Script("a-happy", { events: [
        { reasoning: "Thinking about the redirect bug.\nNeed to inspect login.ts." },
        { tool: "grep", input: { pattern: "redirect" }, output: "src/login.ts:41: res.redirect('/')" },
        { tool: "read", input: { filePath: "src/login.ts" }, output: "export function login() {}" },
        { text: "The redirect loop comes from a stale cookie." }
    ] });
    const a = stream();
    const aSent = await oc2Use(async () => {
        await global.__handler({ prompt: "Why does login redirect loop? [[script:a-happy]]" }, {}, a.response, a.token);
        return oc2Prompts();
    });
    const chat = a.chatMarkdown.join("");
    add(`A the turn reached OpenCode 2 as one prompt (${aSent.length})`, aSent.length === 1 && /Why does login redirect loop\?/.test(aSent[0].text));

    add("A chat has no <details>", !/<details>/i.test(chat));
    add("A chat contains answer", chat.includes("stale cookie"));
    add("A chat answer leads", chat.trimStart().startsWith("The redirect loop"));
    add("A chat has no mermaid", !chat.includes("```mermaid"));
    add("A chat hides raw thought", !chat.includes("Thinking about the redirect bug"));
    // v215: the first enforced plan turn of an install says what changed, after the answer.
    add(
        "RE the first enforced plan turn says plan turns are read-only by permission now, after the answer",
        /read-only by permission now/.test(chat) && chat.indexOf("read-only by permission now") > chat.indexOf("stale cookie")
    );
    add("A a turn writes nothing into the workspace", !fs.existsSync(path.join(work, "sessions")));

    settings.executable = partial;
    memento.clear();
    const b = stream();
    const promptB = "check current branch difs with dev-newplat";
    await global.__handler({ prompt: promptB }, {}, b.response, b.token);
    const chatB = b.chatMarkdown.join("");

    add("B does not use prompt as the only answer", !/^check current branch difs with dev-newplat\s*$/m.test(chatB.trim()));

    // C: argv injection / punctuation
    settings.executable = happy;
    memento.clear();
    // `%` is excluded: a .cmd shim must go through cmd.exe, which expands %VAR%
    // before quotes are parsed and offers no command-line escape. Real installs
    // resolve to opencode.exe (no cmd.exe, exact argv) — see preferNonCmdSibling.
    const dirty = 'compare A & B | foo > bar < baz ^ (x) "quoted"';
    const c = stream();
    await global.__handler({ prompt: dirty }, {}, c.response, c.token);
    const argv = lastArgv("fake-ok.js");
    add("C metacharacters reach fake argv", argv[argv.length - 1] === dirty);
    add("C no injection side-effect file", !fs.existsSync(marker));

    memento.clear();
    const cPct = stream();
    await global.__handler({ prompt: "what does %PATH% mean" }, {}, cPct.response, cPct.token);
    add("C percent prompt still answers", cPct.chatMarkdown.join("").includes("stale cookie"));

    writeFake("ocb-fake", [
        { type: "text", sessionID: "ses_bare", part: { text: "bare-ok" } },
        { type: "step_finish", sessionID: "ses_bare", part: { reason: "stop", cost: 0.001, tokens: { input: 1, output: 1, reasoning: 0, total: 2, cache: { read: 0, write: 0 } } } }
    ]);
    process.env.PATH = work + path.delimiter + process.env.PATH;
    ext.__test && ext.__test.resolveExecutable && ext.__test.resolveExecutable("ocb-fake");
    settings.executable = "ocb-fake";
    memento.clear();
    const c2 = stream();
    // NOT a relaxed assertion: this check is about resolving a bare executable
    // name on PATH, and its prompt was incidental. "ping" now routes to the
    // connectivity command, so the prompt is changed to a real task and the new
    // behaviour gets its own check below.
    await global.__handler({ prompt: "resolve a bare executable name" }, {}, c2.response, c2.token);
    add("C bare executable name launches", c2.chatMarkdown.join("").includes("bare-ok"));
    // `~/…` in `executable` is the home folder (0.0.212): where the README puts
    // a 1.x kept next to OpenCode 2. A spawn does not expand it.
    const tildeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-home-"));
    const homeSaved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    Object.assign(process.env, { HOME: tildeHome, USERPROFILE: tildeHome });
    const tildeTarget = ext.__test.resolveExecutable("~/.opencode1/node_modules/.bin/opencode").target;
    for (const [k, v] of Object.entries(homeSaved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    add("C `~/` in executable is the home folder", tildeTarget === path.join(tildeHome, ".opencode1", "node_modules", ".bin", "opencode"));

    // D: only last in-flight step is timeout
    // On OpenCode 2 (0.0.254): a run that is still in a tool when the wall-clock cap hits.
    settings.timeoutMs = 2000;
    memento.clear();
    oc2Script("d-hold", { hold: true, events: [{ tool: "bash", input: { command: "git diff" }, output: "" }] });
    const d = stream();
    const dAborts = await oc2Use(async () => {
        await global.__handler({ prompt: "diff please [[script:d-hold]]" }, {}, d.response, d.token);
        return oc2Reqs().filter((r) => /\/interrupt$/.test(r.path ?? "")).length;
    });
    const chatD = d.chatMarkdown.join("");
    add(`D a capped run still answers instead of going silent, and stops the run (${dAborts} interrupt)`, chatD.trim().length > 0 && /wall-clock cap|stopped after/.test(chatD) && dAborts >= 1);

    // E: the context warning went out with the nerd surface; a fat run must
    // still answer normally.
    // On OpenCode 2 (0.0.254): a 300 KB tool output, then the answer.
    settings.timeoutMs = 30000;
    memento.clear();
    oc2Script("e-fat", { events: [{ tool: "bash", input: { command: "git diff" }, output: "+".repeat(300 * 1024) }, { text: "Diff is large." }] });
    const e = stream();
    const e2 = stream();
    await oc2Use(async () => {
        await global.__handler({ prompt: "show the diff [[script:e-fat]]" }, {}, e.response, e.token);
        memento.clear();
        await global.__handler({ prompt: "Why does login redirect loop? [[script:a-happy]]" }, {}, e2.response, e2.token);
    });
    add("E a run with a 300 KB tool output still shows its answer", e.chatMarkdown.join("").includes("Diff is large."));
    add("E small tool output does not warn", e2.chatMarkdown.join("").includes("stale cookie") && !e2.chatMarkdown.join("").includes(M.warn));

    // F: id-less parts, second shorter
    const emitted = new Map();
    const cursor = { n: 0, last: {} };
    const d1 = ext.__test.emitKeyedDelta("t", "Hello world from part one", {}, emitted, cursor);
    const d2 = ext.__test.emitKeyedDelta("t", "Hi", {}, emitted, cursor);
    add("F two id-less text parts both appear once", d1 === "Hello world from part one" && d2 === "Hi");
    const d1b = ext.__test.emitKeyedDelta("t", "Hello world from part one", {}, emitted, cursor, 1);
    add("F replay does not re-emit", d1b === undefined);

    // H: an unreachable `opencode serve` must fall back to the CLI, not lose the turn
    settings.executable = happy;
    settings.transport = "server";
    settings.serverPort = 45999;
    settings.serverStartupPollMs = 20;
    memento.clear();
    const h = stream();
    await global.__handler({ prompt: "Why does login redirect loop?" }, {}, h.response, h.token);
    const chatH = h.chatMarkdown.join("");
    add("H server transport falls back to cli", chatH.includes("stale cookie"));
    add("H fallback does not duplicate the answer", chatH.split("stale cookie").length === 2);
    settings.transport = "cli";

    // ==================== v13 ====================

    // I: registered slash commands arrive as request.command with an EMPTY prompt.
    // v12 would have fallen through to the "describe the task" message.
    settings.executable = happy;
    settings.transport = "cli";
    settings.timeoutMs = 30000;
    memento.clear();
    const i1 = stream();
    await global.__handler({ prompt: "", command: "help" }, {}, i1.response, i1.token);
    const helpChat = i1.chatMarkdown.join("");
    add("I /help command renders the table", /\/dev <task>/.test(helpChat) && /\| Command \|/.test(helpChat));
    const iPkg = require(path.join(__dirname, "..", "package.json"));
    const iRowless = iPkg.contributes.chatParticipants[0].commands.map((c) => c.name).filter((n) => !new RegExp("^\\| `/" + n + "[ `]", "m").test(helpChat));
    add(`I /help gives every panel command its own row${iRowless.length ? ` (missing: ${iRowless.join(", ")})` : ""}`, iRowless.length === 0);
    add("I /help says one session per chat under the default sessionScope", /one ongoing session per chat\b/.test(helpChat) && !/per folder|per workspace/.test(helpChat));
    settings.sessionScope = "workspace";
    const iWs = stream();
    await global.__handler({ prompt: "", command: "help" }, {}, iWs.response, iWs.token);
    settings.sessionScope = "thread";
    add("I …and one per folder under sessionScope: workspace", /one ongoing session per folder\b/.test(iWs.chatMarkdown.join("")) && !/per chat\b/.test(iWs.chatMarkdown.join("")));
    // v212: /help is the in-chat reference; `effort:` / `e:` were in the README only.
    add("I /help names every inline prefix, effort included", ["`plan:`", "`dev:`", "`par:`", "`model:", "`m:", "`effort:", "`e:"].every((p) => helpChat.includes(p)));

    const i2 = stream();
    await global.__handler({ prompt: "", command: "new" }, {}, i2.response, i2.token);
    add("I /new command starts a fresh session", i2.chatMarkdown.join("").includes("fresh OpenCode session"));

    const i3 = stream();
    await global.__handler({ prompt: "", command: "model" }, {}, i3.response, i3.token);
    add(
        "I /model command reports the chain",
        /No model pinned — OpenCode picks: a new session starts on .+, and a session keeps the model it last ran on\.|Model chain/.test(i3.chatMarkdown.join("")) &&
        i3.buttons.some((b) => b.command === "opencodeCopilotBridge.setModel")
    );

    // /dev must reach the editing agent (no --agent plan), the same as `dev:`.
    // On OpenCode 2 (0.0.254): the agent is a session request of its own, before the prompt.
    memento.clear();
    const i4 = stream();
    const i4Reqs = await oc2Use(async () => {
        await global.__handler({ prompt: "add a test", command: "dev" }, {}, i4.response, i4.token);
        return oc2Reqs();
    });
    const i4Prompt = i4Reqs.findIndex((r) => r.method === "POST" && /\/prompt$/.test(r.path ?? ""));
    const i4Agents = i4Reqs.slice(0, Math.max(i4Prompt, 0)).filter((r) => /\/agent$/.test(r.path ?? "")).map((r) => r.body?.agent);
    add(`I /dev command uses the editing agent (${i4Agents.join(",") || "no agent set"})`, i4Prompt >= 0 && String(i4Reqs[i4Prompt].body?.text ?? "").includes("add a test") && !i4Agents.includes("plan"));
    // v176: the editing agent must be NAMED. With no agent set, a session kept its last agent,
    // so /dev after plan stayed plan.
    add("I /dev names the editing agent explicitly", i4Agents.at(-1) === "build");

    // A typed /new (unregistered host, or muscle memory) must still work.
    memento.clear();
    const i5 = stream();
    await global.__handler({ prompt: "/new" }, {}, i5.response, i5.token);
    add("I typed /new still works", i5.chatMarkdown.join("").includes("fresh OpenCode session"));


    // J: attached files become a context block AND clickable references.
    memento.clear();
    const attached = path.join(work, "src", "login.ts");
    fs.mkdirSync(path.dirname(attached), { recursive: true });
    fs.writeFileSync(attached, "export const login = () => {};\n");
    // On OpenCode 2 (0.0.243): the posted prompt is what OpenCode got. The scripted turn
    // reads src/session.ts, so the tool-path reference is told apart from the attachment
    // (the 1.x fake read login.ts, the attached file itself).
    oc2Script("j-read", { events: [{ tool: "read", input: { filePath: "src/session.ts" }, output: "export const s = 1;" }, { text: "It exports login." }] });
    const j = stream();
    const j2 = stream();
    const jSent = await oc2Use(async () => {
        await global.__handler(
            { prompt: "explain this file [[script:j-read]]", references: [{ id: "vscode.file", value: { fsPath: attached, scheme: "file" } }] },
            {},
            j.response,
            j.token
        );
        const first = oc2Prompts();
        // Opt-out must be honoured.
        settings.includeChatReferences = false;
        try {
            memento.clear();
            await global.__handler(
                { prompt: "explain this file [[script:j-read]]", references: [{ id: "vscode.file", value: { fsPath: attached, scheme: "file" } }] },
                {},
                j2.response,
                j2.token
            );
        } finally {
            settings.includeChatReferences = true;
        }
        return { first, all: oc2Prompts() };
    });
    const sentJ = jSent.first.at(-1)?.text ?? "";
    add(`J the turn reached OpenCode 2 and answered (${jSent.first.length} prompt)`, jSent.first.length === 1 && /It exports login\./.test(j.chatMarkdown.join("")));
    add("J attachment reaches the prompt as context", /Files the user attached:/.test(sentJ) && sentJ.includes("src/login.ts"));
    // The file list itself after the task: the closing note alone is written with no files too.
    add("J the task leads, context trails", sentJ.trimStart().startsWith("explain this file") && sentJ.indexOf("Files the user attached:") > sentJ.indexOf("explain this file") && sentJ.indexOf("(Context only.") > sentJ.indexOf("Files the user attached:"));
    add("J attachment is emitted as a chat reference", j.refs.some((r) => r === attached));
    add(`J tool file paths are emitted as references (${j.refs.map((r) => path.basename(r)).join(", ")})`, j.refs.some((r) => r === path.join(work, "src", "session.ts")));
    const sentJ2 = jSent.all.at(-1)?.text ?? "";
    add("J includeChatReferences=false sends no context block", jSent.all.length === 2 && sentJ2.includes("explain this file") && !/Files the user attached:/.test(sentJ2));
    add(
        "JN …and logs the attachment it left out, without a chat line",
        logLines.some((l) => /references \(1\): kept none; dropped vscode\.file src\/login\.ts \(file: includeChatReferences is off\)/.test(l)) && !/Not sent to OpenCode/.test(j2.chatMarkdown.join(""))
    );
    settings.includeChatReferences = true;

    // JN (0.0.215): every reference the host sent is logged, kept or dropped and
    // why, and the chat says what the user attached that OpenCode will not get.
    // Shapes: VS Code's ChatReferenceBinaryData (mimeType) and
    // ChatReferenceDiagnostic (diagnostics), an untitled editor, the implicit chip.
    add("JN a turn with only files attached says nothing about them", !/Not sent to OpenCode|current-file chip|outside this folder/.test(j.chatMarkdown.join("")));
    {
        const jnDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-outside-"));
        const jnOutside = path.join(jnDir, "notes.log");
        fs.writeFileSync(jnOutside, "outside\n");
        const jnRefs = [
            { id: "vscode.file", value: { fsPath: attached, scheme: "file" } },
            { id: "vscode.implicit.file", value: { fsPath: attached, scheme: "file" } },
            { id: "vscode.file", value: { fsPath: jnOutside, scheme: "file" } },
            { id: "screenshot", value: { mimeType: "image/png", data: async () => new Uint8Array([1]) } },
            { id: "vscode.problems", value: { diagnostics: [] } },
            { id: "vscode.untitled", value: { fsPath: "Untitled-1", scheme: "untitled" } },
            { id: "copilot.instructions", value: "<instructions>house rules</instructions>" }
        ];
        // On OpenCode 2 (0.0.254): what OpenCode got is the posted prompt; the answer is A's.
        memento.clear();
        const jnLog = logLines.length;
        const jn = stream();
        const jnSent = await oc2Use(async () => {
            await global.__handler({ prompt: "explain these for jn [[script:a-happy]]", references: jnRefs }, {}, jn.response, jn.token);
            return oc2Prompts().at(-1)?.text ?? "";
        });
        const jnChat = jn.chatMarkdown.join("");
        const jnLine = logLines.slice(jnLog).find((l) => /references \(7\)/.test(l)) || "";
        add(
            `JN every reference is logged: kept, or dropped and why (${jnLine.slice(jnLine.indexOf("references"), jnLine.indexOf("references") + 90)}…)`,
            jnLine.includes(`kept src/login.ts (file), ${jnOutside} (file, outside the folder)`) &&
                jnLine.includes("vscode.implicit.file src/login.ts (file: implicit context)") && jnLine.includes("screenshot image/png (image: not a file)") &&
                jnLine.includes("vscode.problems (diagnostics: no problems listed)") && jnLine.includes("vscode.untitled untitled:Untitled-1 (resource: never saved)") &&
                jnLine.includes("copilot.instructions (text: added by the host)") && !jnLine.includes("house rules")
        );
        add(
            "JN the chat says what was not sent — the image, empty Problems, the unopened unsaved editor — and not the host's own additions",
            /Not sent to OpenCode: an image, Problems, `untitled:Untitled-1` \(never saved\)\. The bridge passes files on disk, by path\./.test(jnChat) && !/text attachment|instructions/.test(jnChat)
        );
        add("JN …and that VS Code's current-file chip is not sent", /current-file chip is not sent: attach the file with `#file`/.test(jnChat));
        // 0.0.224: Copilot adds its customizations index to every turn (live, 2026-10-20).
        const jnc = stream();
        await oc2Use(() => global.__handler({ prompt: "explain the cart for jn customizations", references: [{ id: "vscode.customizations.index", value: "<customizations>…</customizations>" }] }, {}, jnc.response, jnc.token));
        add("JN Copilot's customizations index is the host's, not a text attachment the user sent", !/Not sent to OpenCode/.test(jnc.chatMarkdown.join("")));
        add(
            `JN a file outside the folder goes by path, and a read-only turn says it cannot open it (/dev can)${jnSent.includes(jnOutside) ? "" : " [path not sent]"}`,
            jnSent.includes(jnOutside) && jnChat.includes("`" + jnOutside + "` is outside this folder: a read-only turn cannot open it (`/dev` can).")
        );
        add("JN …said before the answer", jnChat.includes("stale cookie") && jnChat.indexOf("Not sent to OpenCode") < jnChat.indexOf("stale cookie"));
        memento.clear();
        const jn2 = stream();
        await oc2Use(() => global.__handler({ prompt: "fix these for jn", command: "dev", references: jnRefs }, {}, jn2.response, jn2.token));
        const jn2Chat = jn2.chatMarkdown.join("");
        add("JN a /dev turn names what was not sent, but not the outside file (it can open it), and the chip line was said once", /Not sent to OpenCode: an image/.test(jn2Chat) && !/outside this folder/.test(jn2Chat) && !/current-file chip/.test(jn2Chat));
        // JX (0.0.217): dirty buffers, line-range excerpts, open untitled editors, and #problems diagnostics are folded into bounded context sections and scrubbed by the leak gate.
        fs.writeFileSync(attached, "export const line1 = 1;\nexport const line2 = 2;\nexport const line3 = 3;\nexport const line4 = 4;\n");
        vscodeStub.workspace.textDocuments = [
            {
                uri: { fsPath: attached, scheme: "file" },
                isDirty: true,
                getText: () => "export const line1 = 'dirty1';\nexport const line2 = 'dirty2';\nexport const line3 = 'dirty3';\n"
            },
            {
                uri: { fsPath: "Untitled-1", scheme: "untitled" },
                isDirty: true,
                getText: () => "draft schema line\n"
            }
        ];
        memento.clear();
        const jxLog = logLines.length;
        const jx = stream();
        const jxSent = await oc2Use(async () => { await global.__handler(
            {
                prompt: "explain dirty, range, untitled and problems",
                references: [
                    { id: "vscode.file", value: { fsPath: attached, scheme: "file" } },
                    { id: "vscode.range", value: { uri: { fsPath: attached, scheme: "file" }, range: { start: { line: 1 }, end: { line: 2 } } } },
                    { id: "vscode.untitled", value: { fsPath: "Untitled-1", scheme: "untitled" } },
                    {
                        id: "vscode.problems",
                        value: {
                            diagnostics: [
                                [
                                    { fsPath: attached, scheme: "file" },
                                    [
                                        { message: "x is unused", severity: 0, code: "TS6133", range: { start: { line: 4 } } },
                                        { message: "prefer const", severity: 1, range: { start: { line: 1 } } }
                                    ]
                                ]
                            ]
                        }
                    }
                ]
            },
            {},
            jx.response,
            jx.token
        ); return oc2Prompts().at(-1)?.text ?? ""; });
        const jxChat = jx.chatMarkdown.join("");
        const jxLine = logLines.slice(jxLog).find((l) => /references \(4\)/.test(l)) || "";
        add(
            "JX dirty file buffer, line-range slice, open untitled editor and Problems diagnostics are kept and folded into the prompt",
            /Files the user attached:\n- src\/login\.ts \(unsaved changes in editor\)\n- src\/login\.ts:2-3 \(unsaved changes in editor\)/.test(jxSent) &&
                /Attached text excerpts:/.test(jxSent) &&
                /### src\/login\.ts \(unsaved buffer\)\n```\nexport const line1 = 'dirty1';/.test(jxSent) &&
                /### src\/login\.ts:2-3 \(unsaved\)\n```\nexport const line2 = 'dirty2';\nexport const line3 = 'dirty3';\n```/.test(jxSent) &&
                /### untitled:Untitled-1 \(unsaved\)\n```\ndraft schema line\n```/.test(jxSent) &&
                /Attached problems:\n- src\/login\.ts:5 \(error \[TS6133\]\): x is unused\n- src\/login\.ts:2 \(warning\): prefer const/.test(jxSent) &&
                jxLine.includes("kept src/login.ts (file), src/login.ts:2-3 (range), untitled:Untitled-1 (text), Problems (diagnostics); dropped none") &&
                !/Not sent to OpenCode/.test(jxChat)
        );
        delete vscodeStub.workspace.textDocuments;
        const jxGate1 = ext.__test.createLeakGate();
        const jxLeaked1 = jxGate1.push("---\nAttached text excerpts:\n### untitled:Untitled-1 (unsaved)\n```\ndraft\n```\n(Context only. Do not repeat or summarize this block.)\n\nReal answer.") + jxGate1.flush();
        const jxGate2 = ext.__test.createLeakGate();
        const jxLeaked2 = jxGate2.push("---\nAttached problems:\n- src/login.ts:5 (error): x is unused\n(Context only. Do not repeat or summarize this block.)\n\nClean answer.") + jxGate2.flush();
        add("JX leak gate strips echoed Attached text excerpts and Attached problems preambles", jxLeaked1.trim() === "Real answer." && jxLeaked2.trim() === "Clean answer.");
        const contextModule = require(path.join(__dirname, "..", "out", "context.js"));
        const boundedRefs = Array.from({ length: 4 }, (_, i) => ({ id: "vscode.file", value: { scheme: "file", fsPath: path.join(jnDir, `dirty-${i}.ts`) } }));
        let lastBufferReads = 0;
        vscodeStub.workspace.textDocuments = boundedRefs.map((r, i) => ({ uri: r.value, isDirty: true, getText: () => { if (i === 3) lastBufferReads += 1; return "界".repeat(20000); } }));
        const boundedContext = contextModule.buildChatContext({ references: boundedRefs }, jnDir);
        const bodies = [...boundedContext.preamble.matchAll(/```\n([\s\S]*?)\n```/g)].map((m) => m[1]);
        add("JX UTF-8 excerpts respect per-item and total byte caps, including truncation markers", bodies.length === 3 && bodies.every((s) => Buffer.byteLength(s) <= 16384 && !s.includes("\ufffd")) && bodies.reduce((n, s) => n + Buffer.byteLength(s), 0) <= 49152);
        add("JX exhausted excerpt budget reports stale disk fallback and skips later dirty buffer reads", lastBufferReads === 0 && /dirty-3\.ts.*disk contents may be stale/.test(boundedContext.preamble) && /Unsaved editor text not sent.*dirty-3\.ts/.test(contextModule.contextNotice(boundedContext.notes, false) || ""));
        const hugeProblem = contextModule.buildChatContext({ references: [{ id: "vscode.problems", value: { diagnostics: [[boundedRefs[0].value, [{ message: "界".repeat(200000) }]]] } }] }, jnDir);
        add("JX one huge diagnostic remains byte-bounded", Buffer.byteLength(hugeProblem.preamble) < 2048 && hugeProblem.preamble.includes("truncated"));
        delete vscodeStub.workspace.textDocuments;
        const priorRead = fs.readFileSync;
        let attachmentReads = 0;
        let closedRange;
        try {
            fs.readFileSync = (...args) => { attachmentReads += 1; return priorRead(...args); };
            closedRange = contextModule.buildChatContext({ references: [{ id: "vscode.range", value: { uri: { scheme: "file", fsPath: attached }, range: { start: { line: 1 }, end: { line: 2 } } } }] }, jnDir);
        } finally {
            fs.readFileSync = priorRead;
        }
        add("JX closed-file ranges retain their path without synchronous disk reads", attachmentReads === 0 && closedRange.preamble.includes(`${attached}:2-3`));
        fs.writeFileSync(attached, "export const login = () => {};\n");
        fs.rmSync(jnDir, { recursive: true, force: true });
    }

    // RX (0.0.219): read-only is judged on the EFFECTIVE rules. OpenCode merges a
    // config file's agent permission into the bridge's overrides key by key and
    // keeps the file's keys in place, so a key the bridge does not set — an MCP
    // tool, `task: { general: allow }` — kept its allow after `"*": "deny"`
    // (1.18.35 and 1.19.0 measured: an MCP tool and `general` wrote on a plan turn).
    {
        const rxSaved = { exe: settings.executable, t: settings.transport };
        const rxDeny = ["edit", "write", "patch", "apply_patch", "multiedit", "shell", "execute", "question", "plan_enter", "plan_exit", "ocb-enforced", "bash"];
        const marked = (extra, task = [{ permission: "task", pattern: "*", action: "deny" }, { permission: "task", pattern: "explore", action: "allow" }]) => [
            { permission: "*", pattern: "*", action: "allow" },
            { permission: "*", pattern: "*", action: "deny" },
            { permission: "read", pattern: "*", action: "allow" },
            ...task,
            ...rxDeny.map((permission) => ({ permission, pattern: "*", action: "deny" })),
            ...extra
        ];
        const exploreClean = marked([], [{ permission: "task", pattern: "*", action: "deny" }]);
        const leaks = (rules, subs = ["explore"], sessionTask = false) => ext.__test.readOnlyLeaks(rules, subs, sessionTask);
        add(
            "RX the allowlist passes the overrides' own reach (read, readOnlyTools, task to readOnlySubagents, the tool-output folder)",
            leaks(marked([{ permission: "git-scan_gitScan", pattern: "*", action: "allow" }, { permission: "external_directory", pattern: "/x/opencode/tool-output/*", action: "allow" }])).length === 0
        );
        add("RX an MCP key a config file keeps after `*: deny` is a leak, by name", JSON.stringify(leaks(marked([{ permission: "w_*", pattern: "*", action: "allow" }]))) === JSON.stringify(["w_*: allow"]));
        add(
            "RX task to an agent outside readOnlySubagents leaks on a cold run, not where the session's task rules follow",
            JSON.stringify(leaks(marked([{ permission: "task", pattern: "general", action: "allow" }]))) === JSON.stringify(["task general: allow"]) &&
                leaks(marked([{ permission: "task", pattern: "general", action: "allow" }]), ["explore"], true).length === 0
        );
        add("RX an ask is a leak too (a cold plan turn runs with --auto)", JSON.stringify(leaks(marked([{ permission: "mytool", pattern: "*", action: "ask" }]))) === JSON.stringify(["mytool: ask"]));
        add("RX doom_loop (the repeated-call prompt, not a tool) is not a leak", leaks(marked([{ permission: "doom_loop", pattern: "*", action: "ask" }])).length === 0);
        add("RX a rule before the last `*: deny` cannot leak", leaks([{ permission: "w_*", pattern: "*", action: "allow" }, ...marked([])]).length === 0);
        add("RX read *.env allow after `*: deny` is a leak; wildcard readOnlyTools match", JSON.stringify(leaks(marked([{ permission: "read", pattern: "*.env", action: "allow" }]))) === JSON.stringify(["read *.env: allow"]));
        add(
            "RX `opencode agent list` parses each agent's effective rules (the JSON after its name)",
            JSON.stringify(ext.__test.parseAgentList(`plan (primary)\n  ${JSON.stringify(exploreClean, null, 2)}\nexplore (subagent)\n  []\n`).map((a) => [a.name, (a.permission || []).length])) === JSON.stringify([["plan", exploreClean.length], ["explore", 0]])
        );
        // Cold runs: a fake whose `agent list` answers what a reopened config gives.
        const listing = (plan, explore) =>
            "if (process.argv.includes('agent') && process.argv.includes('list')) {\n" +
            "  process.stdout.write('plan (primary)\\n  ' + " + JSON.stringify(JSON.stringify(plan, null, 2)) + " + '\\nexplore (subagent)\\n  ' + " + JSON.stringify(JSON.stringify(explore, null, 2)) + " + '\\n');\n" +
            "  process.exit(0);\n" +
            "}\n" +
            "process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses_rx', part: { text: 'rx answer' } }) + '\\n');\n";
        const rxTurn = async (fakeName, plan, explore, prompt) => {
            settings.executable = writeFake(fakeName, [], listing(plan, explore));
            settings.transport = "cli";
            memento.clear();
            const from = logLines.length;
            const s = stream();
            const result = await global.__handler({ prompt }, {}, s.response, s.token);
            const runs = logLines.slice(from).filter((l) => new RegExp(`\\$ .*${fakeName.replace(".", "\\.")} run\\b`).test(l)).length;
            return { chat: s.chatMarkdown.join(""), result, runs };
        };
        const rxMcp = await rxTurn("fake-rx-mcp.js", marked([{ permission: "w_*", pattern: "*", action: "allow" }]), exploreClean, "explain the cart for rx mcp");
        add(
            `RX cold: an MCP tool a config file reopens on plan refuses the turn, names it, runs nothing (runs ${rxMcp.runs})`,
            rxMcp.runs === 0 && rxMcp.result?.metadata?.notSent === true &&
                /Nothing was sent: OpenCode's configuration gives `plan` back/.test(rxMcp.chat) && /`w_\*: allow`/.test(rxMcp.chat) && !/rx answer/.test(rxMcp.chat)
        );
        const rxTask = await rxTurn("fake-rx-task.js", marked([{ permission: "task", pattern: "general", action: "allow" }]), exploreClean, "explain the cart for rx task");
        add(`RX cold: task to general reopened on plan refuses the turn (runs ${rxTask.runs})`, rxTask.runs === 0 && /`task general: allow`/.test(rxTask.chat));
        const rxSub = await rxTurn("fake-rx-sub.js", marked([]), [...exploreClean, { permission: "w_*", pattern: "*", action: "allow" }], "explain the cart for rx sub");
        add(
            `RX cold: a reopened readOnlySubagent refuses the turn — a cold run cannot withhold it (runs ${rxSub.runs})`,
            rxSub.runs === 0 && /gives `explore` back/.test(rxSub.chat) && /`w_\*: allow`/.test(rxSub.chat)
        );
        const rxPar = await rxTurn("fake-rx-par.js", marked([{ permission: "w_*", pattern: "*", action: "allow" }]), exploreClean, "parallel: audit auth | check logs");
        add(
            `RX /parallel refuses once up front when plan is reopened, runs no lanes (runs ${rxPar.runs})`,
            rxPar.runs === 0 && rxPar.result?.metadata?.notSent === true && /Nothing was sent: OpenCode's configuration gives `plan` back/.test(rxPar.chat) && !/lanes returned/.test(rxPar.chat)
        );
        const rxOk = await rxTurn("fake-rx-ok.js", marked([{ permission: "git-scan_gitScan", pattern: "*", action: "allow" }]), exploreClean, "explain the cart for rx ok");
        add(`RX cold: clean effective rules run the turn (runs ${rxOk.runs})`, rxOk.runs === 1 && /rx answer/.test(rxOk.chat) && !/Nothing was sent/.test(rxOk.chat));
        // The minute's cache must not outlive a config edit: a checkout that adds
        // an opencode.json reopening plan is listed afresh on the next turn.
        {
            const state = path.join(work, "rx-state.json");
            const listed = path.join(work, "rx-listed.count");
            fs.writeFileSync(state, JSON.stringify({ plan: marked([]), explore: exploreClean }));
            fs.rmSync(listed, { force: true });
            settings.executable = writeFake(
                "fake-rx-edit.js",
                [],
                "if (process.argv.includes('agent') && process.argv.includes('list')) {\n" +
                `  fs.appendFileSync(${JSON.stringify(listed)}, 'x');\n` +
                `  const st = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));\n` +
                "  process.stdout.write('plan (primary)\\n  ' + JSON.stringify(st.plan, null, 2) + '\\nexplore (subagent)\\n  ' + JSON.stringify(st.explore, null, 2) + '\\n');\n" +
                "  process.exit(0);\n" +
                "}\n" +
                "process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses_rx', part: { text: 'edit answer' } }) + '\\n');\n"
            );
            settings.transport = "cli";
            const turn = async (prompt) => {
                memento.clear();
                const s = stream();
                await global.__handler({ prompt }, {}, s.response, s.token);
                return s.chatMarkdown.join("");
            };
            const projectJson = path.join(work, "opencode.json");
            const e1 = await turn("explain the cart for rx edit one");
            const e2 = await turn("explain the cart for rx edit two");
            const listedBefore = fs.readFileSync(listed, "utf8").length;
            fs.writeFileSync(state, JSON.stringify({ plan: marked([{ permission: "w_*", pattern: "*", action: "allow" }]), explore: exploreClean }));
            fs.writeFileSync(projectJson, JSON.stringify({ agent: { plan: { permission: { "*": "allow", "w_*": "allow" } } } }));
            const e3 = await turn("explain the cart for rx edit three");
            fs.rmSync(projectJson, { force: true });
            add(
                `RX cold: the rules lookup is kept while config is unchanged, and an opencode.json edit is listed afresh (listings ${listedBefore} → ${fs.readFileSync(listed, "utf8").length})`,
                /edit answer/.test(e1) && /edit answer/.test(e2) && listedBefore === 1 && fs.readFileSync(listed, "utf8").length === 2 && /`w_\*: allow`/.test(e3) && !/edit answer/.test(e3)
            );
            fs.rmSync(state, { force: true });
            fs.rmSync(listed, { force: true });
        }
        // Stop while the cold listing is still running: no run, back at once.
        settings.executable = writeFake(
            "fake-rx-slow.js",
            [],
            "if (process.argv.includes('agent') && process.argv.includes('list')) { setTimeout(() => process.exit(0), 5000); } else {\n" +
            "process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses_rx', part: { text: 'slow answer' } }) + '\\n'); }\n"
        );
        memento.clear();
        const rxStopFrom = logLines.length;
        const rxStop = stream();
        const rxStopStarted = Date.now();
        const rxStopRun = global.__handler({ prompt: "explain the cart for rx stop" }, {}, rxStop.response, rxStop.token);
        await waitFor(() => logLines.slice(rxStopFrom).some((l) => /\$ .*fake-rx-slow\.js agent list/.test(l)), 4000);
        rxStop.token.cancel();
        await rxStopRun;
        const rxStopMs = Date.now() - rxStopStarted;
        add(
            `RX Stop during the cold rules lookup returns at once and runs nothing (${rxStopMs}ms)`,
            rxStopMs < 2500 && !logLines.slice(rxStopFrom).some((l) => /\$ .*fake-rx-slow\.js run\b/.test(l))
        );
        Object.assign(settings, { executable: rxSaved.exe, transport: rxSaved.t });
    }

    // EX (0.0.219): excerpts keep to the read-only turn's own read rules, and
    // the leak gate holds a whole echoed context block.
    {
        const contextModule = require(path.join(__dirname, "..", "out", "context.js"));
        const exDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-ex-"));
        const envFile = path.join(exDir, ".env");
        const exampleFile = path.join(exDir, ".env.example");
        const outsideFile = path.join(os.tmpdir(), `ocb-ex-outside-${process.pid}.ts`);
        vscodeStub.workspace.textDocuments = [
            { uri: { fsPath: envFile, scheme: "file" }, isDirty: true, getText: () => "API_KEY=sk-ex-secret\n" },
            { uri: { fsPath: exampleFile, scheme: "file" }, isDirty: true, getText: () => "API_KEY=example\n" },
            { uri: { fsPath: outsideFile, scheme: "file" }, isDirty: false, getText: () => "export const far = 1;\nexport const away = 2;\n" }
        ];
        const exRefs = [
            { id: "vscode.file", value: { fsPath: envFile, scheme: "file" } },
            { id: "vscode.file", value: { fsPath: exampleFile, scheme: "file" } },
            { id: "vscode.range", value: { uri: { fsPath: outsideFile, scheme: "file" }, range: { start: { line: 0 }, end: { line: 1 } } } }
        ];
        const exRo = contextModule.buildChatContext({ references: exRefs }, exDir, { readOnly: true });
        const exDev = contextModule.buildChatContext({ references: exRefs }, exDir, { readOnly: false });
        const exRoNote = contextModule.contextNotice(exRo.notes, true) || "";
        add(
            "EX a read-only turn keeps an unsaved .env's text out (plan's read denies it); .env.example and /dev still send theirs",
            !exRo.preamble.includes("sk-ex-secret") && exRo.preamble.includes("API_KEY=example") && exDev.preamble.includes("sk-ex-secret") &&
                /Text of `\.env` not sent: a read-only turn keeps `\.env` files out/.test(exRoNote) && !/disk contents may be stale/.test(exRoNote)
        );
        add(
            "EX an outside file whose excerpt went in is not called out of reach",
            exRo.preamble.includes("export const far = 1;") && !/outside this folder/.test(exRoNote)
        );
        vscodeStub.window.activeTextEditor = {
            document: { uri: { fsPath: envFile, scheme: "file" }, getText: () => "SECRET_SEL=sk-sel-secret" },
            selection: { isEmpty: false, start: { line: 0 }, end: { line: 0 }, active: { line: 0 } }
        };
        const exSelRo = contextModule.buildChatContext({ references: [] }, exDir, { inline: true, readOnly: true });
        const exSelDev = contextModule.buildChatContext({ references: [] }, exDir, { inline: true, readOnly: false });
        const exSelNote = contextModule.contextNotice(exSelRo.notes, true) || "";
        delete vscodeStub.window.activeTextEditor;
        add(
            "EX an active .env selection is withheld on a read-only turn (/dev sends it)",
            !exSelRo.preamble.includes("sk-sel-secret") && exSelDev.preamble.includes("sk-sel-secret") && /Text of `\.env:1-1` not sent/.test(exSelNote)
        );
        delete vscodeStub.workspace.textDocuments;
        fs.rmSync(exDir, { recursive: true, force: true });
        const fullBlock = "---\nAttached text excerpts:\n### big.ts (unsaved)\n```\n" + "y".repeat(48 * 1024) + "\n```\n\nAttached problems:\n" +
            Array.from({ length: 31 }, (_, i) => `- big.ts:${i} (error): ${"z".repeat(1000)}`).join("\n") + "\n(Context only. Do not repeat or summarize this block.)\n\nAfter block.";
        const exGate = ext.__test.createLeakGate();
        let exOut = "";
        for (let i = 0; i < fullBlock.length; i += 997) exOut += exGate.push(fullBlock.slice(i, i + 997));
        exOut += exGate.flush();
        add(`EX an echoed full excerpt + problems block (${Math.round(fullBlock.length / 1024)} KB) stays hidden: the hold covers the caps`, exOut.trim() === "After block." && fullBlock.length < ext.__test.CONTEXT_HOLD_BYTES);
    }

    // UP (0.0.219): scripts/update.js installs the newest delivered VSIX, and only
    // one whose sha256 is the one docs/released.txt records for its version.
    {
        const upDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-up-"));
        const upDist = path.join(upDir, "dist");
        fs.mkdirSync(upDist);
        const installed = path.join(upDir, "installed.txt");
        const installs = path.join(upDir, "installs.log");
        const fakeCode = writeFake(
            "fake-code.js",
            [],
            `const have = fs.existsSync(${JSON.stringify(installed)}) ? fs.readFileSync(${JSON.stringify(installed)}, "utf8") : "";\n` +
            "if (process.argv.includes('--list-extensions')) { process.stdout.write('other.ext@1.0.0\\n' + (have ? 'local.opencode-copilot-bridge@' + have + '\\n' : '')); }\n" +
            `if (process.argv.includes('--install-extension')) { fs.appendFileSync(${JSON.stringify(installs)}, JSON.stringify(process.argv.slice(2)) + "\\n"); }\n`
        );
        const vsixOf = (v) => path.join(upDist, `opencode-copilot-bridge-${v}.vsix`);
        const ledgerFile = path.join(upDir, "released.txt");
        const deliver = (versions) => {
            for (const v of versions) fs.writeFileSync(vsixOf(v), `vsix ${v}`);
            fs.writeFileSync(ledgerFile, "# Delivered VSIXes\n" + versions.map((v) => `${v} ${require("crypto").createHash("sha256").update(`vsix ${v}`).digest("hex")} ${"0".repeat(64)}`).join("\n") + "\n");
        };
        const up = (have, extra = []) => {
            if (have) fs.writeFileSync(installed, have); else fs.rmSync(installed, { force: true });
            fs.rmSync(installs, { force: true });
            const r = require("node:child_process").spawnSync(process.execPath, [path.join(__dirname, "update.js"), "--from", upDist, "--ledger", ledgerFile, "--editor", fakeCode, ...extra], { encoding: "utf8" });
            return { out: r.stdout + r.stderr, code: r.status, installs: fs.existsSync(installs) ? fs.readFileSync(installs, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [] };
        };
        deliver(["0.0.9", "0.0.10"]);
        const upOld = up("0.0.9");
        add(
            `UP an older install gets the newest delivered VSIX, compared by number (0.0.10 > 0.0.9): ${upOld.out.trim().split("\n").pop()}`,
            upOld.code === 0 && upOld.installs.length === 1 && upOld.installs[0][0] === "--install-extension" && path.resolve(upOld.installs[0][1]) === vsixOf("0.0.10") && upOld.installs[0][2] === "--force"
        );
        const upCur = up("0.0.10");
        add("UP a current install is left alone", upCur.code === 0 && upCur.installs.length === 0 && /0\.0\.10 is current/.test(upCur.out));
        const upCheck = up("0.0.9", ["--check"]);
        add("UP --check reports and installs nothing", upCheck.code === 0 && upCheck.installs.length === 0 && /0\.0\.9 → 0\.0\.10 available/.test(upCheck.out));
        fs.writeFileSync(vsixOf("0.0.10"), "rebuilt under the same number");
        const upBad = up("0.0.9");
        add("UP a VSIX that is not the delivered build is refused (exit 2), nothing installed", upBad.code === 2 && upBad.installs.length === 0 && /REFUSED opencode-copilot-bridge-0\.0\.10\.vsix/.test(upBad.out));
        fs.rmSync(upDir, { recursive: true, force: true });
    }

    // J: a /parallel turn hands the attachment to every lane. 0.0.195 built the
    // context after the parallel branch had returned, so `#file:` reached no lane.
    // On OpenCode 2 (0.0.243): each lane is a session of its own; its posted prompt is read.
    {
        const jpRun = async (prompt) => {
            memento.clear();
            const st = stream();
            const before = oc2Prompts().length;
            await global.__handler(
                { prompt, command: "parallel", references: [{ id: "vscode.file", value: { fsPath: attached, scheme: "file" } }] },
                {},
                st.response,
                st.token
            );
            return { lanes: oc2Prompts().slice(before), st, text: st.chatMarkdown.join("") };
        };
        const { jp, jpOff } = await oc2Use(async () => {
            const on = await jpRun("review auth | list deps");
            settings.includeChatReferences = false;
            try {
                return { jp: on, jpOff: await jpRun("review auth | list deps") };
            } finally {
                settings.includeChatReferences = true;
            }
        });
        const jpTasks = jp.lanes.map((l) => l.text);
        add(
            `J every /parallel lane gets the attachment, its own task leading, in a session of its own (${jp.lanes.length} lanes)`,
            jpTasks.length === 2 && jpTasks.every((t) => /Files the user attached:/.test(t) && t.includes("src/login.ts")) &&
                jpTasks.some((t) => t.startsWith("review auth")) && jpTasks.some((t) => t.startsWith("list deps")) && jp.lanes[0].session !== jp.lanes[1].session
        );
        add("J a /parallel attachment is a chat reference, and no lane title carries the context block", jp.st.refs.some((r) => r === attached) && !/### \d\. [^\n]*Files the user attached/.test(jp.text));
        add("J includeChatReferences=false keeps /parallel lanes bare", jpOff.lanes.length === 2 && jpOff.lanes.every((l) => !/Files the user attached:/.test(l.text)));
    }

    // K: heartbeat keeps the progress line alive with an elapsed readout.
    add(
        "K progress line carries elapsed / cap",
        j.progress.some((p) => /\d+s \/ \d+s$/.test(p))
    );

    // L: two turns, and nothing lands on disk.
    // On OpenCode 2 (0.0.254), with M's /session in the same server: one session, two prompts.
    memento.clear();
    const l1 = stream();
    const l2 = stream();
    const m = stream();
    const lSent = await oc2Use(async () => {
        await global.__handler({ prompt: "first question" }, {}, l1.response, l1.token);
        await global.__handler({ prompt: "second question" }, {}, l2.response, l2.token);
        await global.__handler({ prompt: "", command: "session" }, {}, m.response, m.token);
        return oc2Prompts();
    });
    add(`L two turns go to one OpenCode 2 session (${lSent.length} prompts)`, lSent.length === 2 && lSent[0].session === lSent[1].session && /Hello from the scripted model/.test(l2.chatMarkdown.join("")));
    add("L two turns write nothing into the workspace", !fs.existsSync(path.join(work, "sessions")));

    // M: cumulative session totals.
    add("M /session reports cumulative totals", /2 turn\(s\)/.test(m.chatMarkdown.join("")) && /tokens/.test(m.chatMarkdown.join("")));

    // O: Stop. VS Code drops every chunk a participant sends after Stop
    // (chatServiceImpl.ts progressCallback). v176–v183 wrote "Stopped after…"
    // here and this stub kept it, so "O cancellation is reported" passed while
    // the line never showed. What is real: nothing is sent after Stop, and the
    // result says cancelled — that is what drives the Continue chip.
    // On OpenCode 2 (0.0.254): Stop once the prompt is in, and Stop reaches OpenCode.
    settings.timeoutMs = 30000;
    memento.clear();
    oc2Script("o-hold", { hold: true, events: [{ tool: "bash", input: { command: "make" }, output: "" }] });
    const o = stream();
    const oSleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const { oRes, oStops, oAll } = await oc2Use(async () => {
        const run = global.__handler({ prompt: "long job [[script:o-hold]]" }, {}, o.response, o.token);
        for (let t = 0; t < 100 && !oc2Prompts().length; t += 1) await oSleep(50);
        await oSleep(200);
        o.token.cancel();
        const res = await run;
        await oSleep(300);
        // The interrupt for the session the prompt ran in, not a child's.
        const ran = oc2Prompts().at(-1)?.session;
        return { oRes: res, oStops: oc2Reqs().filter((r) => r.method === "POST" && r.path === `/api/session/${ran}/interrupt`).length, oAll: oc2Reqs().filter((r) => /\/interrupt$/.test(r.path ?? "")).map((r) => r.path.split("/")[3]).join(",") };
    });
    const chatO = o.chatMarkdown.join("");
    add(`O nothing is sent after Stop, the result says cancelled, and OpenCode's run is stopped (${oStops} on its session; all: ${oAll})`, !/Stopped after|returned no output/.test(plain(chatO)) && oRes.metadata.cancelled === true && oStops >= 1);
    add("O cancellation is not called a timeout", !/timed out \(partial\)/.test(chatO) && !oRes.metadata.timedOut);
    settings.timeoutMs = 30000;

    // P: follow-up chips were removed in the cleanup; there is no provider.

    // Q: retry affordance on a dead end.
    // On OpenCode 2 (0.0.254): a run still in a tool at the cap.
    settings.timeoutMs = 1200;
    settings.fallbackModels = [];
    memento.clear();
    const q = stream();
    await oc2Use(() => global.__handler({ prompt: "will time out [[script:o-hold]]" }, {}, q.response, q.token));
    // v180: Retry moved to a follow-up chip (one action, one channel — FU).
    add("Q timeout offers no retry BUTTON", !q.buttons.some((b) => b.command === "opencodeCopilotBridge.retryLast"));
    add("Q timeout offers the debug log", q.buttons.some((b) => b.command === "opencodeCopilotBridge.showLog"));
    settings.executable = happy;
    settings.timeoutMs = 30000;

    // R: pure unit checks.
    add("R toolFilePath reads the common keys", ext.__test.toolFilePath({ filePath: "a.ts" }) === "a.ts" &&
        ext.__test.toolFilePath({ file_path: "b.ts" }) === "b.ts" &&
        ext.__test.toolFilePath({ pattern: "x" }) === undefined);
    add("R toolFilePath rejects multiline junk", ext.__test.toolFilePath({ path: "a\nb" }) === undefined);
    add(
        "R parseChatPrompt still honours inline prefixes",
        ext.__test.parseChatPrompt("dev: model:acme/x do it").kind === "dev" &&
        ext.__test.parseChatPrompt("dev: model:acme/x do it").model === "acme/x"
    );

    // ==================== v14 ====================

    // S: Copilot's own instruction-file references must never become context.
    // This is the bug that printed a raw <workspace-context> block into chat.
    settings.executable = happy;
    settings.chatDensity = "full";
    memento.clear();
    const instr = path.join(work, ".github", "copilot-instructions.md");
    fs.mkdirSync(path.dirname(instr), { recursive: true });
    fs.writeFileSync(instr, "# house rules\n");
    const agentsMd = path.join(work, "AGENTS.md");
    fs.writeFileSync(agentsMd, "# agents\n");
    // On OpenCode 2 (0.0.243): what was posted to the session is what OpenCode got.
    const sInstr = stream();
    const sPosted = await oc2Use(async () => {
        await global.__handler(
            {
                prompt: "what are the risks?",
                references: [
                    { id: "copilot.instructions", value: { fsPath: instr, scheme: "file" } },
                    { id: "vscode.file", value: { fsPath: agentsMd, scheme: "file" } },
                    { id: "copilot.instructions", value: "<instructions>Here is a list of instruction files that contain rules for working with this codebase…</instructions>" }
                ]
            },
            {},
            sInstr.response,
            sInstr.token
        );
        return oc2Prompts();
    });
    const sentS = sPosted.at(-1)?.text ?? "";
    // The boundary first: the absences below would pass on a turn that never reached OpenCode.
    add(`S the turn reached OpenCode 2 with the user's words (${sPosted.length} prompt)`, sPosted.length === 1 && sentS.includes("what are the risks?") && /Hello from the scripted model\./.test(sInstr.chatMarkdown.join("")));
    add("S instruction-file references are not resent", !/copilot-instructions|AGENTS\.md/.test(sentS));
    add("S string-valued references are dropped", !/<instructions>/.test(sentS));
    add("S no context block when nothing real was attached", !/Files the user attached:/.test(sentS));
    add("S instruction files are not shown as chat references", !sInstr.refs.some((r) => /AGENTS\.md|copilot-instructions/.test(r)));


    // T: a model that echoes the context block anyway must not leak it into chat.
    // On OpenCode 2 (0.0.243): streamed as deltas, the block split across three of them,
    // which the 1.x fake (one whole part at the end) never did.
    oc2Script("t-leak", { events: [{ text: ["<workspace-", "context>\nFiles the user attached:\n- a.ts\n</workspace-con", "text>\n\nThe real answer is 42."] }] });
    memento.clear();
    const t1 = stream();
    await oc2Use(() => global.__handler({ prompt: "leak test [[script:t-leak]]" }, {}, t1.response, t1.token));
    const chatT = t1.chatMarkdown.join("");
    add("T leaked context block is scrubbed from chat", !/workspace-context|workspace-|Files the user attached/.test(chatT));
    add("T the real answer survives scrubbing", chatT.includes("The real answer is 42"));
    settings.executable = happy;

    // U: chat is answer-only — the density branches and their setting are gone.
    // On OpenCode 2 (0.0.252): a turn with reasoning and a tool call still renders only the answer.
    oc2Script("u-turn", {
        events: [
            { reasoning: "Checking auth flow" },
            { tool: "read", input: { filePath: "src/login.ts" }, output: "ok" },
            { text: "The redirect loop is caused by a stale cookie." }
        ]
    });
    const u1 = stream();
    const u2 = stream();
    const uSent = await oc2Use(async () => {
        memento.clear();
        await global.__handler({ prompt: "Why does login redirect loop?" }, {}, u1.response, u1.token);
        memento.clear();
        await global.__handler({ prompt: "Why does login redirect loop?" }, {}, u2.response, u2.token);
        return oc2Prompts();
    }, "u-turn");
    const chatU = u1.chatMarkdown.join("");
    add(`U compact drops the numbered Working list (${uSent.length} prompts)`, uSent.length === 2 && !chatU.includes("**Working**"));
    add("U compact keeps the answer", chatU.includes("stale cookie"));
    const chatU2 = u2.chatMarkdown.join("");
    add("U minimal prints answer only", chatU2.includes("stale cookie") && !chatU2.includes("**Working**") && !/🤓/.test(chatU2));

    // V: follow-up labels — removed with the follow-up provider.

    // W: the workspace stays clean. Nothing is written into it at all.
    add("W no session directory is created at all", !fs.existsSync(path.join(work, "sessions")));
    add("W root .gitignore is never touched", !fs.existsSync(path.join(work, ".gitignore")));

    // X: parallel lanes. On OpenCode 2 (0.0.252): each lane runs in its own 2.x session.
    add("X lanes split on the pipe", ext.__test.splitLanes("a | b | c").length === 3);
    add("X a single lane is rejected upstream", ext.__test.splitLanes("just one").length === 1);
    oc2Script("x-err", { events: [], fail: { type: "provider", message: "gateway refused connection" } });
    const x1 = stream();
    const x1b = stream();
    const x2 = stream();
    const x3 = stream();
    const x4 = stream();
    const xRuns = await oc2Use(async () => {
        const run = async (req, st) => {
            memento.clear();
            const from = oc2Reqs().length;
            const pFrom = oc2Prompts().length;
            const result = await global.__handler({ command: "parallel", ...req }, {}, st.response, st.token);
            return { result, reqs: oc2Reqs().slice(from), prompts: oc2Prompts().slice(pFrom) };
        };
        const r1 = await run({ prompt: "" }, x1);
        const r1b = await run({ prompt: "just one lane" }, x1b);
        const r2 = await run({ prompt: "audit errors | list dead deps" }, x2);
        const r3 = await run({ prompt: "a | b | c | d | e | f | g" }, x3);
        const r4 = await run({ prompt: "boom [[script:x-err]] | also boom [[script:x-err]]" }, x4);
        return { r1, r1b, r2, r3, r4 };
    });
    // v190: a bare /parallel opens the composer; dismissed, it says how to type lanes.
    add("X /parallel with no lanes opens the composer; dismissed, it explains itself", quickPicksShown.length === 1 && xRuns.r1.prompts.length === 0 && /No lanes composed/.test(x1.chatMarkdown.join("")) && /`\|`, `;;` or a `---` line/.test(x1.chatMarkdown.join("")));
    const x1bChips = global.__participant.followupProvider.provideFollowups(xRuns.r1b.result, {}, stream().token);
    add("X one lane explains itself and offers the composer as a chip", xRuns.r1b.prompts.length === 0 && /at least two lanes/.test(x1b.chatMarkdown.join("")) && x1b.buttons.length === 0 && x1bChips.some((c) => c.command === "parallel" && c.prompt === ""));

    const chatX = x2.chatMarkdown.join("");
    add(`X two lanes both report (${xRuns.r2.prompts.length} sessions)`, xRuns.r2.prompts.length === 2 && new Set(xRuns.r2.prompts.map((p) => p.session)).size === 2 && /### 1\. audit errors/.test(chatX) && /### 2\. list dead deps/.test(chatX));
    add("X parallel announces the lane count", /Running \*\*2 lanes\*\*/.test(chatX));
    add("X parallel compares wall clock to sequential", /vs .* sequential/.test(chatX));
    add("X parallel defaults to the read-only plan agent", /read-only plan agent/.test(chatX));

    // v187: no lane cap (parallelMaxLanes removed) — every lane written runs.
    const x3Chat = x3.chatMarkdown.join("");
    add(`X no lane cap: seven lanes, seven reports, nothing dropped (${xRuns.r3.prompts.length} prompts)`, xRuns.r3.prompts.length === 7 && /Running \*\*7 lanes\*\*/.test(x3Chat) && /### 7\. g/.test(x3Chat) && !/cap were dropped/.test(x3Chat));

    // A lane that carries an error event must render that error in the lane and
    // NOT be tagged as the timeout/partial case (the two are different causes).
    const chatX4 = x4.chatMarkdown.join("");
    add("X an errored lane surfaces its error message", xRuns.r4.prompts.length === 2 && /gateway refused connection/.test(chatX4));
    add("X an errored lane is not tagged as a timeout", !chatX4.includes(`${M.quiet} partial`));
    settings.executable = happy;

    add("X par: prefix maps to parallel", ext.__test.parseChatPrompt("par: a | b").kind === "parallel");
    add("X parallel: prefix maps to parallel", ext.__test.parseChatPrompt("parallel: a | b").kind === "parallel");

    // ==================== v14.5 ====================

    // Z: model catalog parsing and tiering.
    const parsed = ext.__test.parseModelList(
        [
            "Available models:",            // banner — no slash
            "  acme-gateway/Oasis",
            "- anthropic/claude-sonnet-5",
            "anthropic/claude-sonnet-5",    // duplicate
            "",
            "not a model id",
            "opencode/gpt-5.6-luna"
        ].join("\n")
    );
    add("Z catalog parser keeps only provider/id lines", parsed.length === 3 && parsed[0] === "acme-gateway/Oasis");
    add("Z catalog parser dedupes", new Set(parsed).size === parsed.length);
    add("Z catalog parser strips list bullets", parsed.includes("anthropic/claude-sonnet-5"));

    // Tier 1: live, from OpenCode 2's own server (0.0.254: `GET /api/model`; `opencode
    // models --verbose` is 1.x's, MC). A turn starts the server; the catalog it cached is
    // cleared so the read below is the server's answer.
    const zSavedAgentModel = process.env.FAKE_OC2_AGENT_MODEL;
    process.env.FAKE_OC2_AGENT_MODEL = "probe/other";
    const { live, zAsked } = await oc2Use(async () => {
        memento.clear();
        const zs = stream();
        await global.__handler({ prompt: "warm the server for the catalog" }, {}, zs.response, zs.token);
        globalMemento.clear();
        const from = oc2Reqs().length;
        const got = await ext.__test.getModelCatalog(settings.executable, work);
        return { live: got, zAsked: oc2Reqs().slice(from).filter((r) => r.method === "GET" && r.path === "/api/model").length };
    });
    if (zSavedAgentModel === undefined) delete process.env.FAKE_OC2_AGENT_MODEL;
    else process.env.FAKE_OC2_AGENT_MODEL = zSavedAgentModel;
    add(`Z tier 1 fetches live from the OpenCode 2 server (${live.source}: ${live.models.join(", ")}; GET /api/model ×${zAsked})`,
        live.source === "live" && live.models.join() === "probe/scripted,probe/other" && zAsked >= 1);

    // Tier 2: cached — a broken executable must not lose the list.
    const cached = await ext.__test.getModelCatalog("definitely-not-a-real-binary", work);
    add("Z tier 2 serves the cache when the CLI is gone", cached.source === "cached" && cached.models.length === 2);

    // Tier 3: stale — past the TTL, still served, but labelled.
    settings.modelCatalogTtlMinutes = 0;
    const stale = await ext.__test.getModelCatalog("definitely-not-a-real-binary", work);
    add("Z tier 3 serves a stale catalog rather than nothing", stale.source === "stale" && stale.models.length === 2);
    settings.modelCatalogTtlMinutes = 360;

    // Tier 4: configured — no cache at all, fall back to the user's own settings.
    globalMemento.clear();
    settings.model = "acme/pinned";
    settings.fallbackModels = ["acme/backup"];
    const configured = await ext.__test.getModelCatalog("definitely-not-a-real-binary", work);
    add(
        "Z tier 4 falls back to configured models",
        configured.source === "configured" && configured.models.join() === "acme/pinned,acme/backup"
    );
    settings.model = "";
    settings.fallbackModels = [];
    globalMemento.clear();
    const empty = await ext.__test.getModelCatalog("definitely-not-a-real-binary", work);
    add("Z with nothing anywhere the catalog is empty, not invented", empty.source === "empty" && empty.models.length === 0);

    // ==================== v14.6 (VS Code 1.136 parity) ====================

    // AA: multi-root resolution. Every folder lookup used to be workspaceFolders[0],
    // so in a multi-root workspace the bridge silently ran against the wrong project.
    const rootA = { uri: { fsPath: work, scheme: "file" }, name: "root-a", index: 0 };
    const otherRoot = path.join(work, "..", "ocb-root-b");
    fs.mkdirSync(otherRoot, { recursive: true });
    const rootB = { uri: { fsPath: otherRoot, scheme: "file" }, name: "root-b", index: 1 };

    vscodeStub.workspace.workspaceFolders = [rootA];
    add("AA single root resolves as only-root", ext.__test.resolveFolder().reason === "only-root");

    vscodeStub.workspace.workspaceFolders = [rootA, rootB];
    memento.clear();
    add("AA multi-root with no signal at all falls back to the first root", ext.__test.resolveFolder().reason === "first-root");
    memento.set("opencode.lastFolder", otherRoot);
    const remembered = ext.__test.resolveFolder();
    add("AA the last folder used here is remembered", remembered.reason === "remembered" && remembered.folder.name === "root-b");
    memento.clear();

    const attachedInB = { fsPath: path.join(otherRoot, "svc.ts"), scheme: "file" };
    const byAttachment = ext.__test.resolveFolder({ references: [{ id: "vscode.file", value: attachedInB }] });
    add(
        "AA an attachment picks its own root",
        byAttachment.reason === "attachment" && byAttachment.folder.name === "root-b"
    );

    vscodeStub.window.activeTextEditor = { document: { uri: { fsPath: path.join(otherRoot, "open.ts"), scheme: "file" } } };
    const byEditor = ext.__test.resolveFolder();
    add("AA the active editor picks its root", byEditor.reason === "active-editor" && byEditor.folder.name === "root-b");
    add("AA an attachment outranks the active editor", ext.__test.resolveFolder({ references: [{ id: "f", value: { fsPath: path.join(work, "x.ts"), scheme: "file" } }] }).folder.name === "root-a");
    vscodeStub.window.activeTextEditor = undefined;

    // A turn in a multi-root workspace must say which root it used.
    // On OpenCode 2 (0.0.254): the folder is the session's `location.directory`.
    settings.executable = happy;
    settings.chatDensity = "full";
    const aaCreatedIn = () => oc2Reqs().filter((r) => r.method === "POST" && r.path === "/api/session").map((r) => r.body?.location?.directory);
    memento.clear();
    const aa = stream();
    const aaDirs = await oc2Use(async () => {
        await global.__handler({ prompt: "which root?" }, {}, aa.response, aa.token);
        return aaCreatedIn();
    });
    add("AA the reply names the chosen root", plain(aa.chatMarkdown.join("")).includes(`${M.folder} \`root-a\``));
    add(`AA …and OpenCode 2's session is made in that root (${aaDirs.join(", ")})`, aaDirs.length === 1 && samePath(aaDirs[0], work));

    // ...and must NOT add that noise when there is only one root.
    vscodeStub.workspace.workspaceFolders = [rootA];
    memento.clear();
    const aa2 = stream();
    const aa2Sent = await oc2Use(async () => {
        await global.__handler({ prompt: "single root" }, {}, aa2.response, aa2.token);
        return oc2Prompts();
    });
    add(`AA single root adds no folder banner (${aa2Sent.length} prompt)`, aa2Sent.length === 1 && !aa2.chatMarkdown.join("").includes(M.folder));

// AB: completion notifications mirror chat.notifyWindowOnResponseReceived.
    const notes = [];
    const errorNotes = [];
    const realInfo = vscodeStub.window.showInformationMessage;
    const realError = vscodeStub.window.showErrorMessage;
    vscodeStub.window.showInformationMessage = (msg) => (notes.push(msg), Promise.resolve(undefined));
    vscodeStub.window.showErrorMessage = (msg) => (errorNotes.push(msg), Promise.resolve(undefined));
    const slow = { totalMs: 60000, timedOut: false, cancelled: false };
    const quick = { totalMs: 1000, timedOut: false, cancelled: false };

    vscodeStub.window.state.focused = true;
    ext.__test.notifyIfSlow(slow, "plan", work);
    add("AB a focused window is never interrupted", notes.length === 0);

    vscodeStub.window.state.focused = false;
    ext.__test.notifyIfSlow(quick, "plan", work);
    add("AB fast runs do not notify", notes.length === 0);

    ext.__test.notifyIfSlow(slow, "plan", work);
    add("AB a slow run in an unfocused window notifies", notes.length === 1 && /finished in 60\.0s/.test(notes[0]));

    ext.__test.notifyIfSlow({ totalMs: 60000, timedOut: false, cancelled: true }, "plan", work);
    add("AB cancelled runs are not announced", notes.length === 1);

    // v170: a timeout or error is news even to someone at the screen, so it
    // raises the ERROR notification with a Retry action — not the info banner
    // that is only meant to nudge someone who tabbed away and might have missed a
    // quiet "done".
    ext.__test.notifyIfSlow({ totalMs: 90000, timedOut: true, cancelled: false }, "dev", work);
    add(
        "AB a timeout raises an error notification with Retry",
        errorNotes.length === 1 && /timed out after 90\.0s/.test(errorNotes[0])
    );

    settings.notifyOnCompletion = false;
    ext.__test.notifyIfSlow({ totalMs: 90000, timedOut: true, cancelled: false }, "dev", work);
    add("AB failure notifications can be disabled", errorNotes.length === 1);
    settings.notifyOnCompletion = true;
    vscodeStub.window.state.focused = true;
    vscodeStub.window.showInformationMessage = realInfo;
    vscodeStub.window.showErrorMessage = realError;

    // AC: per-model usage rollup — removed with the usage subsystem.

    // AD: no session files are written, so there is no index.
    add("AD no session index is written", !fs.existsSync(path.join(work, "sessions", "index.md")));

    // ==================== v14.7 (review response) ====================

    // BA: session ids come from OpenCode's stdout, not from us. A traversal id
    // must never place a transcript, a .gitignore, or a briefing outside the repo.
    add("BA a normal id is untouched", ext.__test.safeSessionId("ses_7f3a-01.b") === "ses_7f3a-01.b");
    for (const evil of ["../../../etc/passwd", "..\\..\\win", "a/b", "..", ".", "x\u0000y", ""]) {
        const safe = ext.__test.safeSessionId(evil);
        add(
            `BA traversal id is neutralised: ${JSON.stringify(evil)}`,
            /^[A-Za-z0-9._-]{1,128}$/.test(safe) && safe !== ".." && safe !== "." && !safe.includes("/") && !safe.includes("\\")
        );
    }
    add("BA an over-long id is clamped", ext.__test.safeSessionId("z".repeat(500)).length === 128);
    // v179: the id is an argv value (`--session <id>`), so a flag-shaped id must
    // not survive as one.
    for (const flag of ["-x", "--model=evil/x", ".hidden"]) {
        const safe = ext.__test.safeSessionId(flag);
        add(`BA a flag-shaped id cannot start with - or .: ${JSON.stringify(flag)}`, /^[A-Za-z0-9_]/.test(safe));
    }

    // BB (v179): escapeHtml guarded the HTML briefing, which v165 removed along
    // with every other file the extension wrote. Nothing has rendered HTML since,
    // so the function was test-only weight. The tripwire is that it stays gone —
    // reintroducing HTML output must come back with its own escaping checks.
    add("BB escapeHtml is gone from the harness surface", ext.__test.escapeHtml === undefined);

    // BC: the health probe must be bounded. An open-but-silent port used to hang
    // ensureServer and diagnose forever.
    const net = require("node:net");
    const blackhole = net.createServer(() => { }); // accepts, never responds
    await new Promise((r) => blackhole.listen(0, "127.0.0.1", r));
    const bhPort = blackhole.address().port;
    const t0 = Date.now();
    let bounded = false;
    try {
        await ext.__test.httpGetJson(`http://127.0.0.1:${bhPort}/global/health`, 700);
    } catch {
        bounded = true;
    }
    const elapsed = Date.now() - t0;
    blackhole.close();
    add("BC a silent port rejects instead of hanging", bounded);
    add("BC the probe honours its timeout", elapsed >= 600 && elapsed < 4000);

    // BD: Windows shim parsing. Measured against a real file on disk, not asserted
    // in a comment — a probe wrote here, so this is what the parser actually does.
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-shim-"));
    const realExe = path.join(shimDir, "opencode-real.js");
    fs.writeFileSync(realExe, "// stand-in for the packaged binary\n");
    const shimCmd = path.join(shimDir, "opencode.cmd");
    fs.writeFileSync(shimCmd, `@echo off\r\n"%~dp0opencode-real.js" %*\r\n`);
    const parsedShim = ext.__test.readShimTarget(shimCmd);
    add("BD readShimTarget finds the forwarded target", !!parsedShim && parsedShim.target === realExe);
    add("BD %~dp0 expands to the shim's own directory", !!parsedShim && !/%/.test(parsedShim.target));

    // A shim pointing at another shim must be refused, not chained.
    const chained = path.join(shimDir, "chain.cmd");
    fs.writeFileSync(chained, `@echo off\r\n"%~dp0opencode.cmd" %*\r\n`);
    add("BD a shim that chains into another shim is refused", ext.__test.readShimTarget(chained) === undefined);

    // An unexpandable variable must fall back to cmd.exe rather than be guessed at.
    const varShim = path.join(shimDir, "varied.cmd");
    fs.writeFileSync(varShim, `@echo off\r\n"%SOME_UNKNOWN_ROOT%\\bin\\opencode" %*\r\n`);
    add("BD an unresolvable %VAR% is refused, not guessed", ext.__test.readShimTarget(varShim) === undefined);

    add("BD tokenizer keeps quoted spans intact", JSON.stringify(ext.__test.tokenizeCmdLine('"a b" c "d"')) === '["a b","c","d"]');
    add("BD expandShimVar rejects a leftover percent", /%/.test(ext.__test.expandShimVar("%NOPE%/x", shimDir)));

    // BE: default drift. Every config().get("k", DEFAULT) in the source must match
    // the default declared in package.json, or the docs lie about behaviour.
    // Every cluster is concatenated: a tripwire that only read extension.ts would
    // silently stop covering code the moment it moved into another module.
    const srcDir = path.join(__dirname, "..", "src");
    const srcText = fs
        .readdirSync(srcDir)
        .filter((f) => f.endsWith(".ts"))
        .sort()
        .map((f) => fs.readFileSync(path.join(srcDir, f), "utf8"))
        .join("\n");
    const packageJsonPath = path.join(__dirname, "..", "package.json");
    const packageJsonText = fs.readFileSync(packageJsonPath, "utf8");
    const packageJson = require(packageJsonPath);
    const declared = collectConfigProperties(packageJson.contributes.configuration);
    const manifestReads = new Set(
        [...packageJsonText.matchAll(/config\.opencodeCopilotBridge\.([\w]+)/g)]
            .map((match) => `opencodeCopilotBridge.${match[1]}`)
    );
    const drift = [];
    const seenKeys = new Set();
    const driftRe = /get<([^>]+)>\(\s*"([\w.]+)"\s*,\s*([^)]+?)\s*\)/g;
    let dm;
    while ((dm = driftRe.exec(srcText))) {
        const [, , key, rawDefault] = dm;
        const full = `opencodeCopilotBridge.${key}`;
        if (!(full in declared)) {
            drift.push(`${key}: read in code, not declared in package.json`);
            continue;
        }
        seenKeys.add(full);
        let codeDefault;
        try {
            codeDefault = JSON.parse(rawDefault.replace(/'/g, '"'));
        } catch {
            continue; // computed default (e.g. `?? []`), not comparable
        }
        const pkgDefault = declared[full].default;
        if (JSON.stringify(codeDefault) !== JSON.stringify(pkgDefault)) {
            drift.push(`${key}: code=${JSON.stringify(codeDefault)} package.json=${JSON.stringify(pkgDefault)}`);
        }
    }
    if (drift.length) {
        console.log("\n  default drift:\n    " + drift.join("\n    "));
    }
    add("BE no default drift between code and package.json", drift.length === 0);
    const undeclaredInStub = [...seenKeys]
        .map((k) => k.replace("opencodeCopilotBridge.", ""))
        .filter((k) => !(k in settings));
    if (undeclaredInStub.length) {
        console.log("\n  settings read in code but absent from the harness stub: " + undeclaredInStub.join(", "));
    }
    add("BE every setting read in code is exercised by the harness", undeclaredInStub.length === 0);
    const unread = Object.keys(declared).filter((k) => !seenKeys.has(k) && !manifestReads.has(k));
    if (unread.length) {
        console.log("\n  settings declared but not read by code: " + unread.join(", "));
    }
    add("BE every declared setting is read by code or the manifest", unread.length === 0);

    // BF: tripwires for behaviour that is already correct, so a future rewrite
    // cannot quietly undo it.
    add("BF no unsafe innerHTML anywhere in the source", !/innerHTML/.test(srcText));
    add("BF windows kill is process-tree wide", /taskkill[^\n]*\/T/.test(srcText));
    add("BF stdin is closed immediately after spawn", /stdin\??\.end\(\)/.test(srcText));
    // Every OpenCode process must go through spawnOpenCode: that is where shim
    // resolution, cmd.exe quoting, and prefixArgs live. The only other permitted
    // spawn is taskkill inside killTree, which takes no user text.
    const spawnLines = srcText
        .split("\n")
        .map((l, i) => [i + 1, l])
        .filter(([, l]) => /(?<!\w)spawn\(/.test(l));
    const strayCalls = spawnLines.filter(([, l]) => !/resolved\.command|"taskkill"/.test(l));
    add(
        "BF every OpenCode spawn goes through spawnOpenCode",
        strayCalls.length === 0 ||
        console.log("\n  stray spawn: " + strayCalls.map(([n]) => `line ${n}`).join(", ")) === undefined
    );
    add("BF taskkill is the only non-spawnOpenCode spawn", spawnLines.length === 3);
    add("BF status bar APIs stay optional-chained for the headless stub", /createStatusBarItem\?\./.test(srcText));

    // LY (v212): AGENTS §1 says the layering has no cycles and names the leaves
    // that import nothing local; nothing measured either. Read from the source.
    const lyImports = Object.fromEntries(
        fs.readdirSync(srcDir).filter((f) => f.endsWith(".ts")).map((f) => {
            const name = f.slice(0, -3);
            const text = fs.readFileSync(path.join(srcDir, f), "utf8");
            return [name, [...new Set([...text.matchAll(/from "\.\/([\w-]+)(?:\.json)?"/g)].map((m) => m[1]))].filter((d) => d !== name)];
        })
    );
    const lyState = {};
    const lyVisit = (m, stack) => {
        if (lyState[m] === 1) return [...stack.slice(stack.indexOf(m)), m];
        if (lyState[m] === 2 || !lyImports[m]) return undefined;
        lyState[m] = 1;
        for (const d of lyImports[m]) {
            const cycle = lyVisit(d, [...stack, m]);
            if (cycle) return cycle;
        }
        lyState[m] = 2;
        return undefined;
    };
    const lyCycle = Object.keys(lyImports).map((m) => lyVisit(m, [])).find(Boolean);
    add(`LY the module graph has no import cycle${lyCycle ? ` (${lyCycle.join(" → ")})` : ` (${Object.keys(lyImports).length} modules)`}`, !lyCycle);
    const lyLeaves = ["core", "env", "metrics", "context-markers", "git-scan-server", "followups"];
    const lyBusy = lyLeaves.filter((m) => !lyImports[m] || lyImports[m].length);
    add(`LY the leaves AGENTS names import nothing local${lyBusy.length ? ` (${lyBusy.join(", ")})` : ""}`, lyBusy.length === 0);
    // EN (0.0.240): the engine (the running layer and everything it imports)
    // loads and runs in a plain Node process, where the next front ends (an MCP
    // server, an Agent Host) live. The closure is read from the source, so a new
    // import pulls its module in. Red first: 11 of 15 modules failed to load.
    const enModules = new Set();
    for (const queue = ["run-cli", "run-server", "server-session", "asks", "agents", "worktree", "oc-mcp-server"]; queue.length;) {
        const m = queue.pop();
        if (!enModules.has(m) && lyImports[m]) {
            enModules.add(m);
            queue.push(...lyImports[m]);
        }
    }
    const enTyped = [...enModules].filter((m) => /from "vscode"/.test(fs.readFileSync(path.join(srcDir, `${m}.ts`), "utf8")));
    add(`EN no engine module imports vscode, not even its types (${enModules.size} modules${enTyped.length ? `: ${enTyped.join(", ")}` : ""})`, enModules.size >= 15 && enTyped.length === 0);
    const enScript = path.join(work, "engine-load.js");
    fs.writeFileSync(enScript, [
        `"use strict";`,
        `const Module = require("node:module");`,
        `const path = require("node:path");`,
        `const out = ${JSON.stringify(path.join(__dirname, "..", "out"))};`,
        `let asked = 0;`,
        `const load = Module._load;`,
        `Module._load = function (request, ...rest) { if (request === "vscode") { asked += 1; throw new Error("no vscode here"); } return load.call(this, request, ...rest); };`,
        `const failed = [];`,
        `for (const m of ${JSON.stringify([...enModules].sort())}) { try { require(path.join(out, m + ".js")); } catch (e) { failed.push(m + ": " + e.message); } }`,
        `const core = require(path.join(out, "core.js"));`,
        `const net = require(path.join(out, "net.js"));`,
        `const lines = [];`,
        `core.setLogChannel({ appendLine: (l) => lines.push(l), show() {} });`,
        `const bare = { fallback: core.config().get("executable", "opencode"), prewarm: net.prewarmServer() === undefined };`,
        `core.setHost({ settings: () => ({ get: (k, d) => (k === "debugLog" ? true : k === "executable" ? "oc-x" : d) }), folder: () => "/work", trusted: () => false, state: () => undefined });`,
        `core.debugLine("engine-probe");`,
        `const hosted = { executable: core.config().get("executable", "opencode"), folder: core.hostFolder(), logged: lines.some((l) => l.endsWith("engine-probe")), prewarm: net.prewarmServer() === undefined };`,
        `console.log(JSON.stringify({ failed, asked, bare, hosted }));`
    ].join("\n"));
    let enRun = { failed: ["did not run"], asked: -1, bare: {}, hosted: {} };
    try {
        enRun = JSON.parse(require("node:child_process").execFileSync(process.execPath, [enScript], { encoding: "utf8", timeout: 30000 }).trim().split("\n").pop());
    } catch (e) {
        enRun.failed = [String(e.message).slice(0, 200)];
    }
    add(`EN every engine module loads where vscode does not resolve${enRun.failed.length ? ` (${enRun.failed.join("; ")})` : ""}`, enRun.failed.length === 0 && enRun.asked === 0);
    add("EN with no host, settings fall back to their defaults and an untrusted folder prewarms nothing", enRun.bare.fallback === "opencode" && enRun.bare.prewarm === true);
    add("EN a host's settings, folder and log reach the engine", enRun.hosted.executable === "oc-x" && enRun.hosted.folder === "/work" && enRun.hosted.logged === true && enRun.hosted.prewarm === true);
    const enHost = fs.readFileSync(path.join(srcDir, "host.ts"), "utf8");
    const enExt = fs.readFileSync(path.join(srcDir, "extension.ts"), "utf8");
    add(
        "EN inside VS Code the host is installed when host.ts loads, before any engine module",
        /^setHost\(\s*\{[\s\S]*\},\s*false\s*\);\s*$/m.test(enHost) &&
            enExt.indexOf('from "./host"') > -1 &&
            [...enModules].every((m) => m === "core" || enExt.indexOf(`from "./${m}"`) === -1 || enExt.indexOf(`from "./${m}"`) > enExt.indexOf('from "./host"'))
    );
    // OA (0.0.221): every server request goes through ./oc-api, one route set
    // per OpenCode major, so v2 (another API under /api, REFS) is one new set
    // and no call site branches on the version. Read from the source.
    const oaCallers = fs.readdirSync(srcDir).filter((f) => f.endsWith(".ts") && f !== "net.ts" && f !== "oc-api.ts")
        .filter((f) => /\b(httpGetJson|httpRequestJson|httpPostJson|withDirectory)\s*[<(]/.test(fs.readFileSync(path.join(srcDir, f), "utf8")));
    add(`OA no module but net and oc-api sends a server request itself${oaCallers.length ? ` (${oaCallers.join(", ")})` : ""}`, oaCallers.length === 0);
    add("OA a server that named no version gets the 1.x routes", ext.__test.serverMajor("http://127.0.0.1:1") === 1 && typeof ext.__test.api("http://127.0.0.1:1").sessionPrompt === "function");
    add("OA session routes still go through sessionPath", /at\(sessionPath\(id, "message"\), cwd\)/.test(fs.readFileSync(path.join(srcDir, "oc-api.ts"), "utf8")));
    add("LY natural.ts and env.ts import no vscode", ["natural.ts", "env.ts"].every((f) => !/from "vscode"/.test(fs.readFileSync(path.join(srcDir, f), "utf8"))));

    // BF (v172): three crash-safety guards that no behavioural check can reach
    // from here — they need a socket to drop mid-body, a taskkill binary to be
    // missing, and a serve spawn to fail with EACCES. Until the harness can
    // stage those, pin the source so a rewrite cannot drop them silently. Each
    // one was an uncaught exception in the extension host, i.e. the whole
    // window, not just the turn.
    const resErrorHandlers = (srcText.match(/res\.on\("error"/g) || []).length;
    add("BF every http response stream has an error handler", resErrorHandlers >= 4);
    add(
        "BF the taskkill spawn cannot throw asynchronously",
        /const reaper = spawn\("taskkill"/.test(srcText) && /reaper\.on\("error"/.test(srcText)
    );
    add("BF the serve spawn has an error handler", /serveProcess\.on\("error"/.test(srcText));
    add(
        "BF a failed serve spawn reports its message, not a negated errno",
        /could not be started: \$\{serveSpawnError\}/.test(srcText)
    );
    add("BF metrics.stderr is bounded", /STDERR_CAP/.test(srcText) && /kept\.length < STDERR_CAP/.test(srcText));

    // BG: repo hygiene AGENTS.md states in prose and nothing measured. Asserted
    // against the bytes on disk, because .gitattributes governs checkout, not what
    // an editor writes — VS Code created .gitattributes itself as CRLF.
    const repoRoot = path.join(__dirname, "..");
    const readRepo = (f) => {
        const p = path.join(repoRoot, f);
        return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : undefined;
    };
    const attributes = readRepo(".gitattributes");
    for (const f of [".vscodeignore", ".gitignore", ".gitattributes"]) {
        const raw = readRepo(f);
        add(`BG ${f} exists and is LF-only`, raw !== undefined && !raw.includes("\r"));
    }
    add(
        "BG .gitattributes pins the ignore files to LF",
        !!attributes && /\.vscodeignore\s+text\s+eol=lf/.test(attributes) && /\.gitignore\s+text\s+eol=lf/.test(attributes)
    );
    // v166: the same carriage-return trap, one directory over and shipped to users.
    // scripts/start-parallel-agents.sh went out in the .vsix with CRLF; measured on
    // Linux: `bash start-parallel-agents.sh --help` -> "set: pipefail\r: invalid
    // option name", exit 2, dead on line 2. .gitattributes `* text=auto` normalises
    // the blob but the working tree on Windows is CRLF and vsce packs the working
    // tree. Pin *.sh and read the bytes, same as the ignore files above.
    for (const f of fs.readdirSync(path.join(repoRoot, "scripts")).filter((n) => n.endsWith(".sh"))) {
        const raw = readRepo(path.join("scripts", f));
        add(`BG scripts/${f} is LF-only (CRLF breaks it under bash)`, raw !== undefined && !raw.includes("\r"));
    }
    add("BG .gitattributes pins *.sh to LF", !!attributes && /\*\.sh\s+text\s+eol=lf/.test(attributes));
    // A Windows checkout writes out/ as CRLF (core.autocrlf) and tsc rewrites it LF: all 46
    // files read as modified after every build, and local-agent.md's clean tree stopped the
    // release there (simulated: 46 without the pin, 0 with it; REFS "out/ on Windows").
    add("BG .gitattributes pins out/ to LF", !!attributes && /^out\/\*\*\s+text\s+eol=lf/m.test(attributes));
    // 0.0.147 shipped without start-parallel-agents.* because scripts/** was globbed.
    add("BG .vscodeignore never globs scripts/**", !/^\s*scripts\/\*\*/m.test(readRepo(".vscodeignore") || "scripts/**"));
    // 0.0.149's idle cap was computed and discarded; strict does not imply this.
    add("BG noUnusedLocals is on", /"noUnusedLocals"\s*:\s*true/.test(readRepo("tsconfig.json") || ""));

    // ============ v148 (the "@oc ping returns nothing" report) ============

    // CA: THE REPORTED BUG. A run that completes with no answer used to render as a
    // COMPLETELY EMPTY chat reply while the work had actually happened (v148: a 1.x CLI
    // run that printed prose, not events). On OpenCode 2 (0.0.243) there is no stdout to
    // parse; the promise is the same: a run that ends without answer text says so, in
    // words, not a metrics line that merely makes the reply non-blank.
    oc2Script("ca-empty", { events: [] });
    // CB: a run that fails with no output and no message explains itself.
    oc2Script("cb-fail", { events: [], fail: { type: "unknown" } });
    // CC: a provider's error must reach chat. Before v148 only the SSE path handled
    // session.error; on the CLI path it fell into `default:` and was dropped.
    oc2Script("cc-error", { events: [], fail: { type: "provider", message: "provider returned 401 Unauthorized" } });
    settings.chatDensity = "full";
    const ca = stream();
    const cb = stream();
    const cc = stream();
    const cbLog = logLines.length;
    await oc2Use(async () => {
        memento.clear();
        await global.__handler({ prompt: "read App.js and Report [[script:ca-empty]]" }, {}, ca.response, ca.token);
        memento.clear();
        await global.__handler({ prompt: "this will produce nothing at all [[script:cb-fail]]" }, {}, cb.response, cb.token);
        memento.clear();
        await global.__handler({ prompt: "trigger a provider error [[script:cc-error]]" }, {}, cc.response, cc.token);
    });
    const chatCA = ca.chatMarkdown.join("");
    add(`CA a run with no answer text is never a blank reply: it says so${/returned no output/.test(chatCA) ? "" : ` [${plain(chatCA).slice(0, 160)}]`}`, chatCA.trim().length > 0 && /OpenCode returned no output\./.test(chatCA));
    const chatCB = cb.chatMarkdown.join("");
    add(`CB a run that fails with no output says it failed${/reported an error/.test(chatCB) ? "" : ` [${plain(chatCB).slice(0, 160)}]`}`, /OpenCode reported an error/.test(chatCB));
    add("CB its failure goes to the debug log", logLines.slice(cbLog).some((l) => /session\.error/.test(l)));
    const chatCC = cc.chatMarkdown.join("");
    add("CC a provider's session error reaches chat, its own words", /401 Unauthorized/.test(chatCC));

    // CD: an aborted step reporting cost 0 and no tokens is a run with no output,
    // not one with known usage.
    // On OpenCode 2 (0.0.254): the step ends `abort` with zero tokens and cost, no text.
    oc2Script("cd-zero", { events: [{ step: { finish: "abort", tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 } }] });
    memento.clear();
    const cd = stream();
    const cdSent = await oc2Use(async () => {
        await global.__handler({ prompt: "an aborted step with zero usage [[script:cd-zero]]" }, {}, cd.response, cd.token);
        return oc2Prompts();
    });
    // v165: emptyRunDiagnosis is disabled, so the reply is the short no-output line.
    add(`CD zero-cost zero-token steps do not claim usage is known (${cdSent.length} prompt)`, cdSent.length === 1 && /returned no output|usage n\/a|no token usage|without producing/.test(cd.chatMarkdown.join("")));

    // SE (v212): a run that exits non-zero with no error event and no text left
    // its reason on stderr, and chat said only "returned no output" — no reason,
    // no debug-log button, no chips (outcome "done").
    const seFake = writeFake("fake-stderr.js", [], "process.stderr.write('Error: Model not found: acme/ghost\\n'); process.exit(1);\n");
    settings.executable = seFake;
    memento.clear();
    const se = stream();
    const seR = await global.__handler({ prompt: "a run that only fails on stderr" }, {}, se.response, se.token);
    const chatSE = plain(se.chatMarkdown.join(""));
    const seChips = global.__participant.followupProvider.provideFollowups(seR, {}, stream().token) || [];
    add("SE a non-zero exit with nothing but stderr names its reason in chat", /OpenCode reported an error: `Error: Model not found: acme\/ghost`/.test(chatSE));
    add(
        `SE …offers the debug log, and chips that fit it (${seChips.map((c) => c.label).join(" | ")})`,
        se.buttons.some((b) => b.command === "opencodeCopilotBridge.showLog") && seR.metadata.error === "Error: Model not found: acme/ghost" && seChips.some((c) => /Pick model/.test(c.label))
    );
    // A CLI that exits 3 and prints nothing (CB's fake before CB moved to OpenCode 2).
    const silentFake = writeFake("fake-silent.js", [], "process.exit(3);\n");
    settings.executable = silentFake;
    memento.clear();
    const se0 = stream();
    await global.__handler({ prompt: "a run that exits 3 and says nothing" }, {}, se0.response, se0.token);
    add("SE …and a bare non-zero exit says its code", /OpenCode reported an error: `opencode exited with code 3`/.test(plain(se0.chatMarkdown.join(""))));
    // 0.0.224: 1.19.3 colours stderr on a pipe and leads with a generic line (live, 2026-10-20).
    const seAnsiLog = logLines.length;
    settings.executable = writeFake("fake-stderr-ansi.js", [], "process.stderr.write('\\x1b[91m\\x1b[1mError: \\x1b[0mUnexpected error\\n\\nPlugin acme failed to load\\n'); process.exit(1);\n");
    memento.clear();
    const se1 = stream();
    await global.__handler({ prompt: "a run that fails in colour" }, {}, se1.response, se1.token);
    const se1Chat = se1.chatMarkdown.join("");
    add("SE stderr colour codes never reach chat, and a generic first line carries the cause after it",
        /OpenCode reported an error: `Error: Unexpected error: Plugin acme failed to load`/.test(plain(se1Chat)) && !/\x1b|\[91m|\[0m/.test(se1Chat));
    settings.executable = writeFake("fake-stderr-db.js", [], "process.stderr.write('\\x1b[91m\\x1b[1mError: \\x1b[0mUnexpected error\\n\\nDatabase is not empty and has no session table\\n'); process.exit(1);\n");
    memento.clear();
    const se2 = stream();
    await global.__handler({ prompt: "a run on a data folder OpenCode 2 made" }, {}, se2.response, se2.token);
    add("SE a 1.x on OpenCode 2's data folder says so and names XDG_DATA_HOME",
        /OpenCode 1 cannot open its data folder: its opencode\.db was created by OpenCode 2.*XDG_DATA_HOME/.test(plain(se2.chatMarkdown.join(""))));
    // 0.0.225: that turn cost 9 s live (serve twice, agent list, run): once known,
    // nothing is spawned until /ping; the log keeps no colour codes.
    const se3Log = logLines.length;
    const se3 = stream();
    const se3R = await global.__handler({ prompt: "the next run on that data folder" }, {}, se3.response, se3.token);
    add("SE …the next turn is refused before anything is spawned, as not sent",
        /Nothing was run: OpenCode 1 cannot open its data folder/.test(plain(se3.chatMarkdown.join(""))) && se3R.metadata.notSent === true &&
        !logLines.slice(se3Log).some((l) => /fake-stderr-db\.js\b.*\b(run|serve|agent)\b/.test(l)));
    add("SE no log line carries a colour code", !logLines.slice(seAnsiLog).some((l) => /\x1b/.test(l)));
    const seP = stream();
    await global.__handler({ prompt: "", command: "ping" }, {}, seP.response, seP.token);
    const sePChat = plain(seP.chatMarkdown.join(""));
    add("SE /ping fails the server row on that data folder instead of 'Bridge is reachable'",
        /cannot start: OpenCode 1 cannot open its data folder/.test(sePChat) && /Bridge cannot reach OpenCode/.test(sePChat));
    const se4Log = logLines.length;
    const se4 = stream();
    await global.__handler({ prompt: "after ping, checked again" }, {}, se4.response, se4.token);
    add("SE …and after /ping the next message checks again (it runs)", logLines.slice(se4Log).some((l) => /fake-stderr-db\.js\b.*\brun\b/.test(l)));
    // 0.0.230 (P4): dataHome is OpenCode's data folder for every spawn; a new one lifts the remembered clash.
    settings.dataHome = "~/ocb-datahome-check";
    workspaceEvents.configuration.forEach((cb) => cb({ affectsConfiguration: (key) => key === "opencodeCopilotBridge" || key === "opencodeCopilotBridge.dataHome" }));
    const se5Log = logLines.length;
    const se5 = stream();
    await global.__handler({ prompt: "after a new dataHome" }, {}, se5.response, se5.token);
    add("SE a new dataHome lifts the remembered clash: the next message runs", logLines.slice(se5Log).some((l) => /fake-stderr-db\.js\b.*\brun\b/.test(l)));
    add(`SE …and the run gets dataHome as XDG_DATA_HOME, ~/ as the home folder (${lastEnv("fake-stderr-db.js").xdg})`, lastEnv("fake-stderr-db.js").xdg === path.join(os.homedir(), "ocb-datahome-check"));
    settings.dataHome = "";
    settings.executable = happy;
    const se6 = stream();
    await global.__handler({ prompt: "with no dataHome" }, {}, se6.response, se6.token);
    add("SE an empty dataHome passes VS Code's own XDG_DATA_HOME", lastEnv("fake-ok.js").xdg === (process.env.XDG_DATA_HOME ?? null));
    settings.executable = happy;

    // 0.0.244 OT: OpenCode 2 exports OTLP (traces and logs, JSON over HTTP) whenever
    // OTEL_EXPORTER_OTLP_ENDPOINT names an endpoint, and its logs carry each prompt's text;
    // no other variable turns either off (2.3.2, REFS 0.0.244). `otlpEndpoint` decides what
    // every spawn gets: a URL, "off" (the host's value removed), or empty (the host's own).
    {
        const hostOtlp = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://host-env.invalid:4318";
        // On OpenCode 2 (0.0.254) the exporter is the `serve` process: each turn starts one
        // (oc2Use stops it after), and its spawn environment is read back.
        const otServe = path.basename(oc2Fake).replace(/\.cmd$/, "");
        const otTurn = (prompt) => oc2Use(async () => {
            fs.rmSync(path.join(work, `${otServe}.env`), { force: true });
            const st = stream();
            await global.__handler({ prompt }, {}, st.response, st.token);
            return { otlp: lastEnv(otServe).otlp, sent: oc2Prompts().length };
        });
        settings.otlpEndpoint = "http://127.0.0.1:4318";
        const ot1 = await otTurn("otlp to a URL");
        add(`OT a URL in otlpEndpoint reaches OpenCode 2's serve as OTEL_EXPORTER_OTLP_ENDPOINT (${ot1.otlp}, ${ot1.sent} prompt)`, ot1.otlp === "http://127.0.0.1:4318" && ot1.sent === 1);
        settings.otlpEndpoint = " Off ";
        const ot2 = await otTurn("otlp off");
        add(`OT "off" removes the host's endpoint from the spawn (${ot2.otlp})`, ot2.otlp === null && ot2.sent === 1);
        settings.otlpEndpoint = "";
        const ot3 = await otTurn("otlp inherited");
        add(`OT empty passes the host's own endpoint (${ot3.otlp})`, ot3.otlp === "http://host-env.invalid:4318" && ot3.sent === 1);
        // A running server keeps the environment it started with: a change stops it.
        const otLog = logLines.length;
        await oc2Use(async () => {
            const st = stream();
            await global.__handler({ prompt: "otlp before a change" }, {}, st.response, st.token);
            workspaceEvents.configuration.forEach((cb) => cb({ affectsConfiguration: (key) => key === "opencodeCopilotBridge" || key === "opencodeCopilotBridge.otlpEndpoint" }));
        });
        add("OT a changed otlpEndpoint stops this window's server", logLines.slice(otLog).some((l) => /otlpEndpoint changed: the managed server stops/.test(l)));
        // Diagnose says where OpenCode's spans and logs go, and that the logs hold prompts.
        const previousOpenTextDocument = vscodeStub.workspace.openTextDocument;
        const previousShowTextDocument = vscodeStub.window.showTextDocument;
        // On OpenCode 2 (0.0.254): Diagnose's catalog row runs `opencode models` on the 2.x fake.
        const otDoc = async () => {
            let doc = "";
            Object.assign(vscodeStub.workspace, { openTextDocument: async (o) => ((doc = o.content), {}) });
            vscodeStub.window.showTextDocument = async () => undefined;
            try {
                await oc2Use(() => registeredCommands.get("opencodeCopilotBridge.diagnose")());
            } finally {
                if (previousOpenTextDocument === undefined) delete vscodeStub.workspace.openTextDocument;
                else vscodeStub.workspace.openTextDocument = previousOpenTextDocument;
                if (previousShowTextDocument === undefined) delete vscodeStub.window.showTextDocument;
                else vscodeStub.window.showTextDocument = previousShowTextDocument;
            }
            return doc.split("\n").find((l) => l.startsWith("| opentelemetry |")) ?? "";
        };
        const otRowEnv = await otDoc();
        add(`OT Diagnose names the host's endpoint and that OpenCode's logs carry prompts (${otRowEnv})`, otRowEnv.includes("http://host-env.invalid:4318") && /environment/.test(otRowEnv) && /prompt/.test(otRowEnv));
        // 0.0.249: `localhost:4318` is the scheme `localhost:`; the bridge's own spans cannot go there.
        settings.otlpEndpoint = "localhost:4318";
        const otRowBad = await otDoc();
        add(`OT Diagnose says the bridge cannot post its own spans to an endpoint with no http(s) scheme, and only then (${otRowBad})`,
            otRowBad.includes("`localhost:4318` from the otlpEndpoint setting") &&
            /the bridge cannot post its own spans there: it needs http:\/\/ or https:\/\/ \(unsupported protocol localhost:\)/.test(otRowBad) && !/cannot post/.test(otRowEnv));
        settings.otlpEndpoint = "off";
        const otRowOff = await otDoc();
        add(`OT Diagnose: off (${otRowOff})`, /\| opentelemetry \| off/.test(otRowOff) && !otRowOff.includes("host-env.invalid"));
        settings.otlpEndpoint = "";
        if (hostOtlp === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT; else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = hostOtlp;
        const otRowNone = await otDoc();
        add(`OT Diagnose with nothing set: OpenCode exports nothing (${otRowNone})`, hostOtlp !== undefined || /\| opentelemetry \| not set/.test(otRowNone));
    }
    // 0.0.247 TP: bridge spans. OpenCode 2's request spans join an incoming W3C
    // `traceparent`, its model work runs in a trace of its own with `session.id`
    // (REFS 0.0.244). So every API request of a run carries the run's traceparent, the
    // shared event stream none; the trace id is logged beside the session id and kept
    // in the turn's metadata; with an OTLP endpoint the bridge exports the run's own
    // span, named by session and agent and never by prompt.
    {
        const http = require("node:http");
        const delay = (ms) => new Promise((r) => setTimeout(r, ms));
        const truncate = (t, n) => (t.length > n ? `${t.slice(0, n)}…` : t);
        const W3C = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/;
        const spans = [];
        const collector = http.createServer((req, res) => {
            let b = "";
            req.on("data", (c) => (b += c));
            req.on("end", () => {
                spans.push({ method: req.method, path: req.url, type: req.headers["content-type"], body: b });
                res.writeHead(200, { "content-type": "application/json" });
                res.end("{}");
            });
        });
        await new Promise((r) => collector.listen(0, "127.0.0.1", r));
        const hostOtlp = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
        delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
        const savedOtlp = settings.otlpEndpoint;
        // A trailing slash: the signal path is appended once.
        const endpoint = `http://127.0.0.1:${collector.address().port}/`;
        settings.otlpEndpoint = endpoint;
        oc2Script("tp-error", { events: [], fail: { type: "provider", message: "PROMPT_SENTINEL" } });
        const spansAfter = async (n, ms = 3000) => {
            for (const until = Date.now() + ms; spans.length < n && Date.now() < until;) await delay(25);
            return spans.slice();
        };
        const tpTurn = async (prompt, command) => {
            const st = stream();
            const from = oc2Reqs().length;
            const result = await global.__handler({ prompt, ...(command ? { command } : {}) }, {}, st.response, st.token);
            return { st, result, reqs: oc2Reqs().slice(from) };
        };
        const sessionOf = (r) => r.path.match(/^\/api\/session\/([^/]+)/)?.[1];
        const tp = await oc2Use(async () => {
            memento.clear();
            const one = await tpTurn("trace me once");
            const two = await tpTurn("trace me twice");
            const spanCount = (await spansAfter(2)).length;
            // Both lanes ask: one socket serves both, so one lane's ask is answered from
            // events the other lane's subscription opened.
            const lanes = (memento.clear(), await tpTurn("lane alpha [[probe:bash]] | lane beta [[probe:bash]]", "parallel"));
            await spansAfter(spanCount + 2);
            memento.clear();
            const errorTurn = await tpTurn("PROMPT_SENTINEL [[script:tp-error]]");
            const exported = await spansAfter(spanCount + 3);
            // An endpoint the bridge cannot post to: `localhost:4318` parses as the
            // scheme `localhost:`, and http.request throws on it. 0.0.247 threw after the
            // finished run, so the run read as failed and the fallback posted it again.
            settings.otlpEndpoint = "localhost:4318";
            memento.clear();
            const unpostable = await tpTurn("trace me unpostable");
            settings.otlpEndpoint = "off";
            memento.clear();
            const quiet = await tpTurn("trace me with export off");
            await delay(300);
            return { one, two, lanes, errorTurn, unpostable, quiet, exported, afterOff: spans.length };
        });
        collector.close();
        settings.otlpEndpoint = savedOtlp;
        if (hostOtlp === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT; else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = hostOtlp;

        // The run's requests: the chat's busy check (`/session/active`, chat-turn) comes
        // before the run and is the chat's, outside the run's trace.
        const apiOf = (t) => t.reqs.filter((r) => /^\/api\/session/.test(r.path ?? "") && r.path !== "/api/session/active");
        const traceOf = (r) => r.traceparent?.match(W3C)?.[1];
        const one = apiOf(tp.one);
        const oneTraces = [...new Set(one.map((r) => r.traceparent))];
        add(`TP every session request of a run carries one W3C traceparent (${one.length} requests, ${oneTraces.length} distinct: ${oneTraces.join(" ")})`,
            one.length >= 3 && one.some((r) => /\/prompt$/.test(r.path)) && oneTraces.length === 1 && W3C.test(oneTraces[0] ?? ""));
        const events = oc2Reqs().filter((r) => r.path === "/api/event");
        add(`TP the shared event stream carries none (${events.length} streams)`, events.length > 0 && events.every((r) => r.traceparent === undefined));
        const two = apiOf(tp.two);
        const oneId = traceOf(one[0] ?? {});
        const twoId = traceOf(two[0] ?? {});
        add(`TP the next turn on the same session is a trace of its own (${oneId} → ${twoId})`,
            Boolean(oneId && twoId) && oneId !== twoId && sessionOf(two.at(-1)) === sessionOf(one.at(-1)) && two.every((r) => traceOf(r) === twoId));
        const oneMeta = tp.one.result?.metadata ?? {};
        add(`TP the turn's metadata keeps the trace id beside the session id (${oneMeta.traceId}, ${oneMeta.sessionId})`,
            Boolean(oneId) && oneMeta.traceId === oneId && oneMeta.sessionId === sessionOf(one.at(-1)));
        const tpLog = logLines.find((l) => l.includes(`trace=${oneId}`)) ?? "";
        add(`TP the log names the session and the trace on one line (${truncate(tpLog, 160)})`, Boolean(oneId) && tpLog.includes(String(oneMeta.sessionId)));
        const laneReqs = apiOf(tp.lanes).filter((r) => sessionOf(r));
        const laneSessions = [...new Set(laneReqs.filter((r) => /\/prompt$/.test(r.path)).map(sessionOf))];
        const laneTraces = laneSessions.map((sid) => [...new Set(laneReqs.filter((r) => sessionOf(r) === sid).map(traceOf))]);
        add(`TP two lanes at once: two traces, no request on one lane's session in the other's (${JSON.stringify(laneTraces)})`,
            laneSessions.length === 2 && laneTraces.every((t) => t.length === 1 && t[0]) && laneTraces[0][0] !== laneTraces[1][0]);
        const laneReplies = laneSessions.map((sid) => laneReqs.find((r) => sessionOf(r) === sid && /\/permission\/[^/]+\/reply$/.test(r.path)));
        add(`TP each lane's ask, answered from the one shared event stream, carries its own lane's trace (${laneReplies.map((r) => traceOf(r ?? {})).join(" ")})`,
            laneReplies.length === 2 && laneReplies.every((r, i) => r && traceOf(r) && traceOf(r) === laneTraces[i][0]));
        const bodies = tp.exported.map((s) => { try { return JSON.parse(s.body); } catch { return {}; } });
        const spanOf = (b) => b?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans?.[0];
        const attr = (span, key) => { const v = span?.attributes?.find((a) => a.key === key)?.value; return v?.stringValue ?? v?.boolValue ?? v?.intValue; };
        const oneSpan = bodies.map(spanOf).find((sp) => sp?.traceId === oneId);
        const errorId = traceOf(apiOf(tp.errorTurn)[0] ?? {});
        const errorSpan = bodies.map(spanOf).find((sp) => sp?.traceId === errorId);
        const oneParent = oneTraces[0]?.match(W3C)?.[2];
        add(`TP with an endpoint, each run exports its own span to <endpoint>/v1/traces as OTLP JSON (${tp.exported.length} posts: ${[...new Set(tp.exported.map((s) => `${s.method} ${s.path}`))].join(", ")})`,
            tp.exported.length >= 4 && tp.exported.every((s) => s.method === "POST" && s.path === "/v1/traces" && /application\/json/.test(s.type ?? "")) && bodies.every((b) => spanOf(b)));
        add(`TP the span is the requests' parent, named by session and agent (${oneSpan?.name}, ${attr(oneSpan, "session.id")})`,
            Boolean(oneSpan) && oneSpan.spanId === oneParent && attr(oneSpan, "session.id") === oneMeta.sessionId &&
            attr(oneSpan, "gen_ai.operation.name") === "invoke_agent" && typeof attr(oneSpan, "gen_ai.agent.name") === "string" &&
            Number(oneSpan.endTimeUnixNano) > Number(oneSpan.startTimeUnixNano) &&
            bodies[0]?.resourceSpans?.[0]?.resource?.attributes?.some((a) => a.key === "service.name" && a.value?.stringValue === "opencode-copilot-bridge"));
        add("TP no exported span carries prompt or error text", tp.exported.length > 0 && !tp.exported.some((s) => /trace me|lane alpha|lane beta|PROMPT_SENTINEL|\[\[probe:/.test(s.body)));
        add("TP an error span keeps its error status without the raw error message",
            Boolean(errorSpan) && errorSpan.status?.code === 2 && !Object.hasOwn(errorSpan.status, "message"));
        add(`TP "off" exports nothing, and the requests still carry a traceparent (${tp.afterOff - tp.exported.length} posts after off)`,
            tp.afterOff === tp.exported.length && apiOf(tp.quiet).length > 0 && apiOf(tp.quiet).every((r) => W3C.test(r.traceparent ?? "")));
        const unpostablePrompts = tp.unpostable.reqs.filter((r) => r.method === "POST" && /^\/api\/session\/[^/]+\/prompt$/.test(r.path ?? ""));
        add(`TP an endpoint the bridge cannot post to (localhost:4318) costs one log line, not the run: one prompt, its answer in chat (${unpostablePrompts.length} prompts)`,
            unpostablePrompts.length === 1 && tp.unpostable.st.chatMarkdown.join("").includes("Hello from the scripted model.") &&
            logLines.some((l) => /trace export to localhost:4318 failed: unsupported protocol localhost:/.test(l)));
        const { endRun } = require(path.join(__dirname, "..", "out", "trace.js"));
        settings.otlpEndpoint = "ftp://127.0.0.1:4318";
        let invalidEndpointThrew = false;
        try {
            endRun({ traceId: "1".repeat(32), spanId: "1".repeat(16), startedAt: Date.now() }, { readOnly: false, outcome: "done" });
        } catch {
            invalidEndpointThrew = true;
        }
        settings.otlpEndpoint = savedOtlp;
        add("TP an unsupported OTLP protocol warns without throwing from a completed run",
            !invalidEndpointThrew && logLines.some((l) => /trace export to ftp:\/\/127\.0\.0\.1:4318 failed: unsupported protocol ftp:/.test(l)));
    }
    // 0.0.249 PS: a prompt that may have reached OpenCode is never sent again. A failure
    // once the prompt request was written read as a server failure, and the fallback ran
    // the turn again: a second paid run (0.0.247's span throw was one way in). The fake's
    // `[[probe:dropafter]]` queues the run and drops the connection before answering.
    {
        const net = require(path.join(__dirname, "..", "out", "net.js"));
        const truncate = (t, n) => (t.length > n ? `${t.slice(0, n)}…` : t);
        const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" });
        // Optional calls: on a build without them the check is red, not a crash (§3).
        const markedTo = (e) => net.promptSentTo?.(net.markPromptSent?.(e, "ses_psA"));
        add("PS a failure after a prompt request was written is marked with its session; a connection never opened, or a 4xx answer, is not",
            markedTo(new Error("socket hang up")) === "ses_psA" && markedTo(new Error("HTTP 500: boom")) === "ses_psA" && markedTo(refused) === undefined &&
            markedTo(new Error("HTTP 404: Session not found")) === undefined && markedTo(new Error("HTTP 400: bad")) === undefined);
        const ps = await oc2Use(async () => {
            memento.clear();
            const from = oc2Prompts().length;
            const st = stream();
            const result = await global.__handler({ prompt: "drop the answer [[probe:dropafter]]" }, { history: [] }, st.response, st.token);
            const sent = oc2Prompts().slice(from);
            // The chat's next message, as the Continue chip sends it.
            const st2 = stream();
            await global.__handler({ prompt: "Continue from where you stopped, and finish." }, { history: [{ participant: "opencodeCopilotBridge.chat", result }] }, st2.response, st2.token);
            return { result, chat: st.chatMarkdown.join(""), sent, next: oc2Prompts().slice(from + sent.length) };
        });
        const psMeta = ps.result?.metadata ?? {};
        add(`PS a prompt whose answer was lost in transit is posted once (${ps.sent.length} prompts)`, ps.sent.length === 1);
        add(`PS the turn says the message was sent and is not sent again (${truncate(ps.chat.replace(/\s+/g, " "), 160)})`,
            /failed after the message was sent, so it was not sent again/.test(ps.chat) && !/failed to start/.test(ps.chat));
        add(`PS the failed turn binds the chat to the session that got the prompt (${psMeta.sessionId}, turns ${psMeta.turns})`,
            Boolean(ps.sent[0]) && psMeta.sessionId === ps.sent[0].session && psMeta.turns === 1 && typeof psMeta.error === "string");
        add(`PS the next message goes to that session (${ps.next.map((p) => p.session).join(" ")})`,
            ps.next.length === 1 && ps.next[0].session === ps.sent[0]?.session && /Continue from where you stopped/.test(ps.next[0].text));
    }
    // 0.0.251 TF: the TUI's per-message line under a finished answer. tok/s is the model's
    // own time (after the first token, tools left out); nothing on a failed or stopped turn.
    {
        const { turnFooter } = require(path.join(__dirname, "..", "out", "format.js"));
        const tfBase = { totalMs: 10000, firstByteMs: 1000, timedOut: false, hadOutput: true, sessionId: "s", cost: 0.0472, context: 2400,
            tokens: { total: 0, input: 5000, output: 900, reasoning: 0, cache: { read: 0, write: 0 } }, steps: [{ tool: "bash", detail: "npm test", durationMs: 5000 }] };
        const tfLine = turnFooter?.(tfBase, 64000) ?? "";
        add(`TF the footer: time · tok/s over the model's own time · TTFT · context and its share · cost (${tfLine})`,
            tfLine === "10.0s · 225.0 tok/s · TTFT 1.0s · ctx 2.4k (4%) · \\$0.0472");
        const tfOverlap = turnFooter?.({ ...tfBase, steps: [{ tool: "task", detail: "x", durationMs: 9500 }] }) ?? "";
        const tfFree = turnFooter?.({ ...tfBase, cost: 0, context: 0 }) ?? "";
        add(`TF tools that fill the window leave tok/s out; no cost, no context, no limit leave theirs out (${tfOverlap} | ${tfFree})`,
            tfOverlap === "10.0s · TTFT 1.0s · ctx 2.4k · \\$0.0472" && tfFree === "10.0s · 225.0 tok/s · TTFT 1.0s");
        const tf = await oc2Use(async () => {
            memento.clear();
            const done = stream();
            await global.__handler({ prompt: "explain the cart for the footer [[probe:text]]" }, { history: [] }, done.response, done.token);
            // Each new chat clears the folder pointer: GA reads the once-per-folder new-chat note.
            memento.clear();
            settings.turnFooter = false;
            const off = stream();
            try {
                await global.__handler({ prompt: "explain the cart without a footer [[probe:text]]" }, { history: [] }, off.response, off.token);
            } finally {
                settings.turnFooter = true;
            }
            memento.clear();
            const failed = stream();
            await global.__handler({ prompt: "explain the cart [[probe:initfail]]" }, { history: [] }, failed.response, failed.token);
            // A stopped turn is not checked: its footer cannot be seen (the host drops
            // everything after Stop), and a mutant without the guard stayed green.
            return { done: done.chatMarkdown.join(""), off: off.chatMarkdown.join(""), failed: failed.chatMarkdown.join("") };
        });
        const tfShown = tf.done.match(/\*([^*\n]*TTFT[^*\n]*)\*/)?.[1] ?? "";
        add(`TF a finished 2.x turn ends with the footer, under the answer (${tfShown})`,
            /^\d+\.\ds( · [\d.]+ tok\/s)? · TTFT \d+\.\ds · ctx \d+(\.\dk)?( \(\d+%\))?$/.test(tfShown) && tf.done.indexOf(tfShown) > tf.done.indexOf("Hello from the scripted model."));
        add("TF turnFooter: false shows none; a failed turn shows none", !/TTFT/.test(tf.off) && /Hello from the scripted model\./.test(tf.off) && !/TTFT/.test(tf.failed) && /instructions|Instruction|failed/i.test(tf.failed));
    }

    // 0.0.251 BW: /btw asks OpenCode 2's `…/generate` on the chat's session — its history
    // untouched (2.4.3, probe-revert-btw.js) — and is not a turn: no prompt, no binding, no chips.
    {
        const bw = await oc2Use(async () => {
            memento.clear();
            const first = stream();
            const result = await global.__handler({ prompt: "explain the cart for btw [[probe:text]]" }, { history: [] }, first.response, first.token);
            const history = { history: [{ participant: "opencodeCopilotBridge.chat", result }] };
            const prompts = oc2Prompts().length;
            const declared = stream();
            const declaredR = await global.__handler({ prompt: "[[say:The cart lives in cart.js.]] where is the cart?", command: "btw" }, history, declared.response, declared.token);
            const typed = stream();
            await global.__handler({ prompt: "/btw [[say:Typed side answer.]] and the tests?" }, history, typed.response, typed.token);
            memento.clear();
            const none = stream();
            const generatedBefore = oc2Reqs().filter((r) => /\/generate$/.test(r.path ?? "")).length;
            await global.__handler({ prompt: "anything?", command: "btw" }, { history: [] }, none.response, none.token);
            const generated = oc2Reqs().filter((r) => /\/generate$/.test(r.path ?? ""));
            const chips = global.__participant.followupProvider.provideFollowups(declaredR, {}, stream().token) || [];
            return { result, declared: declared.chatMarkdown.join(""), declaredR, typed: typed.chatMarkdown.join(""), none: none.chatMarkdown.join(""), generated, generatedBefore, newPrompts: oc2Prompts().length - prompts, chips };
        });
        const bwSession = bw.result?.metadata?.sessionId;
        add(`BW /btw asks the chat's own session through …/generate, with the question alone (${bw.generated.map((r) => `${r.path.split("/")[3]}:${JSON.stringify(r.body?.prompt)}`).join(" ")})`,
            bw.generated.length === 2 && bw.generated.every((r) => r.path === `/api/session/${bwSession}/generate`) &&
            bw.generated[0].body?.prompt === "[[say:The cart lives in cart.js.]] where is the cart?" && bw.generated[1].body?.prompt === "[[say:Typed side answer.]] and the tests?");
        add("BW the answer shows, marked as not added to the session; typed /btw the same", /The cart lives in cart\.js\./.test(bw.declared) && /not added to the session/.test(bw.declared) && /Typed side answer\./.test(bw.typed));
        add(`BW no prompt is posted and the turn binds nothing (${bw.newPrompts} prompts, ${JSON.stringify(bw.declaredR?.metadata)})`,
            bw.newPrompts === 0 && bw.declaredR?.metadata?.kind === "btw" && bw.declaredR.metadata.sessionId === undefined && bw.chips.length === 0);
        add("BW a chat with no session asks nothing and says why", bw.generatedBefore === bw.generated.length && /no OpenCode session yet/.test(bw.none));
        const v1Api = require(path.join(__dirname, "..", "out", "oc-api.js")).api("http://127.0.0.1:9");
        const bwV1 = await v1Api.sessionGenerate?.(work, "ses_x", "q", 1000).then(() => "answered", (e) => e.code);
        add(`BW OpenCode 1 has no such route: refused, never sent (${bwV1})`, bwV1 === "ENEEDSOPENCODE2");
    }

    // 0.0.251 UR: /undo and /redo over OpenCode 2's staged revert (2.4.3): a stage at a user
    // message takes it and the later ones out, files included; an older one moves the
    // boundary back, a newer one forward; clearing it puts all back; a prompt makes it final;
    // a running session answers 409.
    {
        const ur = await oc2Use(async () => {
            memento.clear();
            const turn = async (prompt, history = { history: [] }, command) => {
                const st = stream();
                const result = await global.__handler({ prompt, ...(command ? { command } : {}) }, history, st.response, st.token);
                return { result, chat: st.chatMarkdown.join(""), st };
            };
            const nothing = await turn("", { history: [] }, "undo");
            const t1 = await turn("dev: first change [[edits:a.js]] [[probe:text]]");
            const h = (r) => ({ history: [{ participant: "opencodeCopilotBridge.chat", result: r }] });
            const t2 = await turn("dev: second change [[edits:b.js]] [[probe:text]]", h(t1.result));
            const sid = t2.result?.metadata?.sessionId;
            const reqsOf = () => oc2Reqs().filter((r) => /\/revert/.test(r.path ?? ""));
            const undo1 = await turn("", h(t2.result), "undo");
            const undo2 = await turn("/undo", h(t2.result));
            const undo3 = await turn("", h(t2.result), "undo");
            const redo1 = await turn("", h(t2.result), "redo");
            const redo2 = await turn("", h(t2.result), "redo");
            const redo3 = await turn("", h(t2.result), "redo");
            const revertReqs = reqsOf();
            const chips = global.__participant.followupProvider.provideFollowups(undo1.result, {}, stream().token) || [];
            // Busy: a run going in this session, then /undo.
            const slow = stream();
            const slowRun = global.__handler({ prompt: "stream it [[probe:slow]]" }, h(t2.result), slow.response, slow.token);
            await waitFor(() => slow.chatMarkdown.join("").includes("slow"), 5000);
            const busy = await turn("", h(t2.result), "undo");
            const busyReqs = reqsOf().length - revertReqs.length;
            slow.token.cancel();
            await slowRun;
            await new Promise((r) => setTimeout(r, 300));
            // A prompt after /undo makes it final: nothing left to redo.
            const undo4 = await turn("", h(t2.result), "undo");
            const t3 = await turn("dev: third change [[probe:text]]", h(t2.result));
            const redoAfter = await turn("", h(t3.result), "redo");
            return { nothing, sid, undo1, undo2, undo3, redo1, redo2, redo3, revertReqs, chips, busy, busyReqs, undo4, redoAfter, t3, after: reqsOf().length };
        });
        const stageAt = (r) => r.body?.messageID;
        const urStages = ur.revertReqs.map((r) => `${r.method} ${r.path.split("/").slice(4).join("/")}${r.body?.messageID ? `@${r.body.messageID.slice(12, 16)}` : ""}`);
        add(`UR /undo with no session says so and asks nothing (${ur.nothing.chat.slice(0, 60)})`, /Nothing to undo — this chat has no OpenCode session yet/.test(ur.nothing.chat));
        add(`UR /undo stages at the newest message, files included, and names its files (${urStages.join(" ")}; ${ur.undo1.chat.replace(/\s+/g, " ").slice(0, 200)})`,
            ur.revertReqs[0]?.method === "POST" && ur.revertReqs[0].path === `/api/session/${ur.sid}/revert/stage` && ur.revertReqs[0].body?.files === true &&
            /Undid "second change/.test(ur.undo1.chat) && /`b\.js` \(modified\)/.test(ur.undo1.chat) && !/a\.js/.test(ur.undo1.chat) && /Copilot's chat above still shows it/.test(ur.undo1.chat));
        add(`UR /undo again (typed) moves the boundary back a message: both files listed (${ur.undo2.chat.replace(/\s+/g, " ").slice(0, 160)})`, stageAt(ur.revertReqs[1]) !== stageAt(ur.revertReqs[0]) && /Undid "first change/.test(ur.undo2.chat) && /`a\.js`/.test(ur.undo2.chat) && /`b\.js`/.test(ur.undo2.chat));
        add("UR nothing more to undo past the first message: no request", ur.revertReqs.filter((r) => r.method === "POST").length === 3 && /Nothing more to undo/.test(ur.undo3.chat));
        add(`UR /redo steps forward one message, then clears the revert; once more, nothing to redo (${urStages.slice(2).join(" ")})`,
            stageAt(ur.revertReqs[2]) === stageAt(ur.revertReqs[0]) && /Put back "first change/.test(ur.redo1.chat) && /Still undone after it: "second change/.test(ur.redo1.chat) &&
            ur.revertReqs[3]?.method === "DELETE" && /Nothing is undone now/.test(ur.redo2.chat) && ur.revertReqs.length === 4 && /Nothing to redo/.test(ur.redo3.chat));
        add(`UR /undo leaves one chip, Redo, as /redo (${ur.chips.map((c) => `${c.label}:${c.command}`).join(" ")})`, ur.chips.length === 1 && ur.chips[0].command === "redo" && /Redo/.test(ur.chips[0].label));
        add(`UR /undo while the session runs says so and stages nothing (${ur.busyReqs} requests)`, ur.busyReqs === 0 && /is still running/.test(ur.busy.chat) && /\/stop/.test(ur.busy.chat));
        add("UR a message after /undo makes it final: /redo then has nothing", /Undid/.test(ur.undo4.chat) && /Hello from the scripted model\./.test(ur.t3.chat) && /Nothing to redo/.test(ur.redoAfter.chat));
        const v1Api = require(path.join(__dirname, "..", "out", "oc-api.js")).api("http://127.0.0.1:9");
        const urV1 = await Promise.all([v1Api.sessionRevertState?.(work, "s", 1000), v1Api.sessionRevert?.(work, "s", "msg_a", 1000), v1Api.sessionUnrevert?.(work, "s", 1000)].map((p) => Promise.resolve(p).then(() => "sent", (e) => e.code)));
        add(`UR OpenCode 1 has no such route: refused, never sent (${urV1.join(" ")})`, urV1.every((c) => c === "ENEEDSOPENCODE2"));
    }

    // 0.0.251 RL: a rate limit with another model in the chain hands off at its second retry
    // (Jan's 2026-11-30 log: gpt-6.2-sol retried 5 times over 100 s, then Stop and a manual
    // switch); with none left, the live line names the way out and Stop leaves its chip.
    {
        const models = require(path.join(__dirname, "..", "out", "models.js"));
        const info = { "gw/a": { id: "gw/a" }, "gw/b": { id: "gw/b" }, "other/c": { id: "other/c" } };
        const pick = (current, model, fallbacks) => {
            const saved = [settings.model, settings.fallbackModels];
            Object.assign(settings, { model, fallbackModels: fallbacks });
            try {
                return models.modelAfterRateLimit?.(current, info);
            } finally {
                [settings.model, settings.fallbackModels] = saved;
            }
        };
        add("RL after a rate limit: the pinned model, else a fallback, else the gateway's next — never the same one",
            pick("gw/a", "gw/z", []) === "gw/z" && pick("gw/a", "gw/a", ["gw/y"]) === "gw/y" && pick("gw/a", "", []) === "gw/b" && pick(undefined, "", []) === undefined && pick("gw/b", "gw/b", []) === "gw/a");
        const limited = "openai/gpt-6.2-sol is temporarily rate-limited upstream";
        oc2Script("rl-hold", { paceMs: 60, hold: true, onlyModel: "scripted", events: [{ retry: { attempt: 2, message: limited } }, { retry: { attempt: 3, message: limited } }, { retry: { attempt: 4, message: limited } }] });
        const savedAgentModel = process.env.FAKE_OC2_AGENT_MODEL;
        process.env.FAKE_OC2_AGENT_MODEL = "probe/other";
        const rl = await oc2Use(async () => {
            const saved = [settings.model, settings.fallbackModels];
            try {
                memento.clear();
                Object.assign(settings, { model: "probe/scripted", fallbackModels: ["probe/other"] });
                const handed = stream();
                const t0 = Date.now();
                const handedR = await global.__handler({ prompt: "dev: fix the cart [[script:rl-hold]]" }, { history: [] }, handed.response, handed.token);
                const ms = Date.now() - t0;
                const sent = oc2Prompts();
                const models = oc2Reqs().filter((r) => /\/model$/.test(r.path ?? "") && r.method === "POST").map((r) => r.body?.model?.id);
                const interrupts = oc2Reqs().filter((r) => /\/interrupt$/.test(r.path ?? "")).length;
                // None left: the line names the way out; Stop leaves the chip.
                Object.assign(settings, { model: "probe/other", fallbackModels: [] });
                memento.clear();
                const alone = stream();
                const run = global.__handler({ prompt: "dev: model:probe/scripted fix the cart alone [[script:rl-hold]]" }, { history: [] }, alone.response, alone.token);
                await waitFor(() => alone.progress.filter((l) => /rate-limited/.test(l)).length >= 2, 8000);
                alone.token.cancel();
                const aloneR = await run;
                const chips = global.__participant.followupProvider.provideFollowups(aloneR, {}, stream().token) || [];
                return { handed, handedR, ms, sent, models, interrupts, alone, aloneR, chips };
            } finally {
                [settings.model, settings.fallbackModels] = saved;
            }
        });
        if (savedAgentModel === undefined) delete process.env.FAKE_OC2_AGENT_MODEL;
        else process.env.FAKE_OC2_AGENT_MODEL = savedAgentModel;
        add(`RL with a fallback: the attempt is given up at the second rate-limit retry and the next model continues (${rl.ms}ms; models ${rl.models.join(",")}; ${rl.sent.length} prompts; ${rl.interrupts} interrupts; ${logLines.filter((l) => /rate-limited \d+ times|handoff →/.test(l)).slice(-2).join(" / ").slice(0, 300)})`,
            rl.sent.length === 2 && rl.interrupts >= 1 && rl.models.at(-1) === "other" && /Hello from the scripted model\./.test(rl.handed.chatMarkdown.join("")) &&
            logLines.some((l) => /rate-limited 2 times — aborting the server run for the next model/.test(l)) && logLines.some((l) => /handoff → probe\/other \(rate limit\)/.test(l)));
        add("RL the live line says why it handed off", rl.handed.progress.some((l) => /Rate-limited — handing off to probe\/other/.test(l)));
        add(`RL with no model left: the line names the way out (${(rl.alone.progress.find((l) => /Stop, then/.test(l)) ?? "").slice(0, 120)})`,
            rl.alone.progress.some((l) => /rate-limited upstream · next in \d+s · Stop, then Continue on other/.test(plain(l))));
        add(`RL …and after Stop, Continue on that model leads the chips (${rl.chips.map((c) => `${c.label}=${c.command}:${c.prompt.slice(0, 40)}`).join(" | ")})`,
            rl.aloneR?.metadata?.switchModel === "probe/other" && rl.chips[0]?.command === "dev" && /^\S+ Continue on other$/.test(rl.chips[0]?.label ?? "") &&
            rl.chips[0]?.prompt.startsWith("model:probe/other ") && rl.chips.some((c) => /Continue$/.test(c.label)));
    }

    // 0.0.253 RL: a spent quota is a failure OpenCode does not retry (2.4.3, 2.5.1:
    // `provider.quota`, one model call, `retryAfterMs`; scripts/probe-provider-errors.js). With
    // another model in the chain it hands off at once; with none, the error says when it resets
    // and Continue on … leads. Before, the turn just failed: no handoff, no chip.
    {
        oc2Script("rl-quota", { onlyModel: "scripted", fail: { type: "provider.quota", message: "You exceeded your current quota (probe)", status: 429, retryAfterMs: 3600000 }, events: [] });
        const savedAgentModel = process.env.FAKE_OC2_AGENT_MODEL;
        process.env.FAKE_OC2_AGENT_MODEL = "probe/other";
        const rq = await oc2Use(async () => {
            const saved = [settings.model, settings.fallbackModels];
            try {
                memento.clear();
                Object.assign(settings, { model: "probe/scripted", fallbackModels: ["probe/other"] });
                const handed = stream();
                const t0 = Date.now();
                await global.__handler({ prompt: "dev: fix the cart [[script:rl-quota]]" }, { history: [] }, handed.response, handed.token);
                const ms = Date.now() - t0;
                const sent = oc2Prompts();
                const models = oc2Reqs().filter((r) => /\/model$/.test(r.path ?? "") && r.method === "POST").map((r) => r.body?.model?.id);
                Object.assign(settings, { model: "probe/other", fallbackModels: [] });
                memento.clear();
                const alone = stream();
                const aloneR = await global.__handler({ prompt: "dev: model:probe/scripted fix the cart alone [[script:rl-quota]]" }, { history: [] }, alone.response, alone.token);
                const chips = global.__participant.followupProvider.provideFollowups(aloneR, {}, stream().token) || [];
                return { handed, ms, sent, models, alone, aloneR, chips };
            } finally {
                [settings.model, settings.fallbackModels] = saved;
            }
        });
        if (savedAgentModel === undefined) delete process.env.FAKE_OC2_AGENT_MODEL;
        else process.env.FAKE_OC2_AGENT_MODEL = savedAgentModel;
        const rqChat = rq.handed.chatMarkdown.join("");
        add(`RL a spent quota with a fallback: the next model continues the session at once (${rq.ms}ms; models ${rq.models.join(",")}; ${rq.sent.length} prompts; ${logLines.filter((l) => /handoff →/.test(l)).slice(-1).join("").slice(0, 160)})`,
            rq.sent.length === 2 && rq.sent[0].session === rq.sent[1].session && rq.models.at(-1) === "other" && /Hello from the scripted model\./.test(rqChat) && !/reported an error/.test(rqChat) &&
            logLines.some((l) => /handoff → probe\/other \(quota\)/.test(l)) && rq.handed.progress.some((l) => /Quota spent — handing off to probe\/other/.test(l)));
        const rqAlone = plain(rq.alone.chatMarkdown.join(""));
        add(`RL a spent quota with no model left: the error says when it resets, and Continue on that model leads (${rqAlone.replace(/\s+/g, " ").slice(-120)} | ${rq.chips.map((c) => c.label).join(" | ")})`,
            /OpenCode reported an error: `?You exceeded your current quota \(probe\)`? · resets in 1 h/.test(rqAlone) && rq.aloneR?.metadata?.switchModel === "probe/other" &&
            /^\S+ Continue on other$/.test(rq.chips[0]?.label ?? "") && rq.chips[0]?.prompt.startsWith("model:probe/other ") &&
            logLines.some((l) => /quota spent on probe\/scripted \(resets in 1 h\): offering probe\/other/.test(l)));
        const ct = require(path.join(__dirname, "..", "out", "chat-turn.js"));
        add("RL a provider's wait in words", ["45 s", "12 min", "1 h", "2 h 30 min"].join("|") === [45000, 720000, 3600000, 9000000].map((ms) => ct.waitFor?.(ms)).join("|"));
    }

    // 0.0.251 PE: a /dev session may read OpenCode 2's own scratch folder without an ask each
    // time (~20 approvals in one turn of Jan's log). A session rule, not `always`, which
    // saved a project-wide permission on 2.4.3; only a folder named `…/opencode`.
    {
        const pe = await oc2Use(async () => {
            const out = {};
            for (const [key, tmp] of [["linux", "/tmp/opencode"], ["windows", "C:\\Users\\jan\\AppData\\Local\\Temp\\opencode"], ["bare", "/tmp"]]) {
                process.env.FAKE_OC2_TMP = tmp;
                try {
                    memento.clear();
                    const dev = stream();
                    const devR = await global.__handler({ prompt: "dev: change the cart [[probe:text]]" }, { history: [] }, dev.response, dev.token);
                    const plan = stream();
                    await global.__handler({ prompt: "explain the cart after it [[probe:text]]" }, { history: [{ participant: "opencodeCopilotBridge.chat", result: devR }] }, plan.response, plan.token);
                    const created = oc2Reqs().filter((r) => r.method === "POST" && r.path === "/api/session").at(-1);
                    const patched = oc2Reqs().filter((r) => r.method === "PATCH" && r.path === `/api/session/${devR?.metadata?.sessionId}` && r.body?.permissions).at(-1);
                    out[key] = { created: created?.body?.permissions ?? [], patched: patched?.body?.permissions };
                } finally {
                    delete process.env.FAKE_OC2_TMP;
                    ext.deactivate();
                }
            }
            return out;
        });
        const scratch = (rules) => rules.filter((r) => r.action === "external_directory").map((r) => `${r.effect}:${r.resource}`);
        add(`PE a /dev session gets an allow for OpenCode's scratch folder (${scratch(pe.linux.created).join(" ")})`, JSON.stringify(scratch(pe.linux.created)) === JSON.stringify(["allow:/tmp/opencode/*"]));
        add(`PE a Windows scratch folder: both slash forms (${scratch(pe.windows.created).join(" ")})`,
            JSON.stringify(scratch(pe.windows.created)) === JSON.stringify(["allow:C:/Users/jan/AppData/Local/Temp/opencode/*", "allow:C:\\Users\\jan\\AppData\\Local\\Temp\\opencode/*"]));
        add("PE a folder not named …/opencode (a bare temp) gets nothing", scratch(pe.bare.created).length === 0);
        add(`PE the read-only turn after it replaces the session's rules without it (${scratch(pe.linux.patched ?? []).length} scratch rules, ${pe.linux.patched ? pe.linux.patched.length : "no"} rules sent)`,
            Array.isArray(pe.linux.patched) && pe.linux.patched.some((r) => r.action === "subagent" || r.action === "task") && scratch(pe.linux.patched).length === 0);
    }
    // 0.0.225: a running tool part before its input arrives is `{}` — the row read
    // `glob: {}` for 40 s (0.0.223 live). It names nothing yet, so no row.
    add("SE a tool call with no input yet has no detail (no `glob: {}` row); real input still shows",
        ext.__test.stepDetail({}) === "" && ext.__test.stepDetail(undefined) === "" &&
        ext.__test.stepDetail({ pattern: "**/*.ts" }) === "**/*.ts" && ext.__test.stepDetail({ path: "src" }) === "{\"path\":\"src\"}");

    // LN (v212): lanes have no cap, but Merge and Retry keep the first 8
    // (LANE_COUNT_CAP); 0.0.211 said nothing about the rest.
    memento.clear();
    const ln = stream();
    const lnSent = await oc2Use(async () => {
        await global.__handler({ prompt: Array.from({ length: 9 }, (_, i) => `lane ${i + 1} of nine`).join(" | "), command: "parallel" }, {}, ln.response, ln.token);
        return oc2Prompts();
    });
    const lnChat = plain(ln.chatMarkdown.join(""));
    add(`LN nine lanes run, and the merge line says it keeps the first 8 (${lnSent.length} prompts)`, lnSent.length === 9 && new Set(lnSent.map((p) => p.session)).size === 9 && /\*\*9\/9 lanes returned\.\*\*/.test(lnChat) && /first 8 lanes/.test(lnChat));

    // CE: /ping never calls a model. On OpenCode 2 (0.0.254): /ping starts no server, it
    // reports this window's; a turn starts it, then the pings add no session or prompt.
    memento.clear();
    const ce = stream();
    const ceZero = stream();
    const ceCap = stream();
    const ceFloor = stream();
    const savedCeTimeout = settings.timeoutMs;
    const ceSeen = await oc2Use(async () => {
        const warm = stream();
        await global.__handler({ prompt: "start the server before ping" }, {}, warm.response, warm.token);
        const from = { reqs: oc2Reqs().length, created: oc2Created(), prompts: oc2Prompts().length };
        await global.__handler({ prompt: "", command: "ping" }, {}, ce.response, ce.token);
        settings.timeoutMs = 0;
        await global.__handler({ prompt: "", command: "ping" }, {}, ceZero.response, ceZero.token);
        settings.timeoutMs = 180000;
        await global.__handler({ prompt: "", command: "ping" }, {}, ceCap.response, ceCap.token);
        settings.timeoutMs = 1;
        await global.__handler({ prompt: "", command: "ping" }, {}, ceFloor.response, ceFloor.token);
        settings.timeoutMs = savedCeTimeout;
        return { asked: oc2Reqs().slice(from.reqs).filter((r) => r.method === "GET").length, created: oc2Created() - from.created, prompts: oc2Prompts().length - from.prompts };
    });
    const chatCE = ce.chatMarkdown.join("");
    const ceRow = plain(chatCE).split("\n").find((l) => l.startsWith("| server |")) ?? "";
    add(`CE /ping reports reachability: this window's OpenCode 2 server, asked (${ceSeen.asked} GETs; ${ceRow.slice(0, 120)})`,
        /Bridge is reachable/.test(chatCE) && /healthy on 127\.0\.0\.1:\d+ · OpenCode 2\./.test(ceRow) && ceSeen.asked >= 1);
    add(`CE /ping states it cost nothing, and made no session or prompt (${ceSeen.created} sessions, ${ceSeen.prompts} prompts)`, /cost nothing/.test(chatCE) && ceSeen.created === 0 && ceSeen.prompts === 0);
    // v167: the row names whichever policy is actually armed. With the wall
    // clock off by default there is no "Ns cap" to print, and printing one
    // anyway was how the old message sent people to raise a setting that was
    // not involved in stopping their run.
    add("CE /ping shows the timeout policy in force", /wall.clock|idle/.test(chatCE));
    add("CE /ping says so when no wall clock is armed", /no wall-clock cap/.test(ceZero.chatMarkdown.join("")));
    add("CE /ping names an explicit wall clock", /180s wall clock/.test(ceCap.chatMarkdown.join("")));
    add("CE a 1 ms timeoutMs is floored to 1s, as /ping shows", /\b1s wall clock/.test(ceFloor.chatMarkdown.join("")));

    // CF: vague-prompt clarification, and the narrowness that the harness forced.
    add("CF a bare connectivity word is vague", ext.__test.isVaguePrompt("ping") && ext.__test.isVaguePrompt("hello"));
    add("CF a single bare word is vague", ext.__test.isVaguePrompt("stuff"));
    add(
        "CF two-word tasks are NOT vague",
        !ext.__test.isVaguePrompt("run tests") &&
        !ext.__test.isVaguePrompt("fix build") &&
        !ext.__test.isVaguePrompt("review PR")
    );
    add("CF a filename is not vague", !ext.__test.isVaguePrompt("App.js") && !ext.__test.isVaguePrompt("src/x"));
    memento.clear();
    const cf = stream();
    const cf2 = stream();
    const cfSent = await oc2Use(async () => {
        await global.__handler({ prompt: "ping" }, {}, cf.response, cf.token);
        const first = oc2Prompts().length;
        await global.__handler({ prompt: "ping" }, {}, cf2.response, cf2.token);
        return { first, then: oc2Prompts() };
    });
    add(`CF a vague prompt is clarified, not run (${cfSent.first} prompts)`, /too short for me to act on/.test(cf.chatMarkdown.join("")) && cfSent.first === 0);
    // v180: Run it anyway is a chip only — the body button duplicated it (FU).
    add("CF clarification offers no run-it-anyway BUTTON", cf.buttons.length === 0);
    add(`CF sending the same prompt again runs it: OpenCode 2 gets it (${cfSent.then.length} prompt)`,
        !/too short for me to act on/.test(cf2.chatMarkdown.join("")) && cfSent.then.length === 1 && /\bping\b/.test(cfSent.then[0].text));

    // CG: timeout policy.
    settings.timeoutMs = 180000;
    add("CG a positive timeoutMs is used verbatim", ext.__test.planTimeout().timeoutMs === settings.timeoutMs);
    const planT = ext.__test.planTimeout();
    add("CG the budget takes no agent or kind: an editing run gets the same cap as a read-only one", ext.__test.planTimeout.length === 0);
    add("CG idle cap is carried alongside the wall clock", planT.idleTimeoutMs === settings.idleTimeoutMs);

    // v167: the wall clock is opt-in. 0 means no cap at all, and the idle cap
    // is still carried so a hung run still dies.
    const savedCgTimeout = settings.timeoutMs;
    settings.timeoutMs = 0;
    settings.idleTimeoutMs = 90000;
    const zero = ext.__test.planTimeout();
    add("CG timeoutMs 0 means no wall-clock cap", zero.timeoutMs === 0);
    add("CG the idle cap survives a zero wall clock", zero.idleTimeoutMs === 90000);
    add(
        "CG the no-cap plan says so rather than naming a number",
        /no wall-clock cap/.test(ext.__test.planTimeout().reason)
    );
    settings.idleTimeoutMs = 0;
    settings.timeoutMs = savedCgTimeout;

    // CJ: the progress heartbeat must not inflate Copilot's "Completed N steps".
    // On OpenCode 2 (0.0.254): the run holds until the wall clock interrupts it.
    settings.timeoutMs = 4000;
    settings.progressHeartbeatMs = 1000;
    memento.clear();
    const cj = stream();
    // 0.0.230 (P4): the status bar names the running turn and its time, at milestones.
    // Read at the writer: a 100 ms poll missed `· 3s` when a stall left it up just before the cap (0.0.237).
    const cjBarFrom = statusWrites.length;
    const cjInterrupts = await oc2Use(async () => {
        await global.__handler({ prompt: "a run long enough to tick several times [[script:o-hold]]" }, {}, cj.response, cj.token);
        return oc2Reqs().filter((r) => /\/interrupt$/.test(r.path ?? "")).length;
    });
    const cjBar = statusWrites.slice(cjBarFrom);
    add(`ST the wall clock ended OpenCode 2's run (${cjInterrupts} interrupt)`, cjInterrupts >= 1);
    add(`ST the status bar shows the running turn and its time (${[...new Set(cjBar)].join(" | ").slice(0, 200)})`, cjBar.some((t) => /^\$\(sync~spin\) OpenCode · plan · [3-9]s$/.test(t)));
    add("ST …and is back to idle after it", !!lastStatusItem && !/sync~spin/.test(lastStatusItem.text));
    add("CJ progress calls stay well below one per second", cj.progress.length < 8);
    add("CJ progress still reports elapsed against the cap", cj.progress.some((p) => /\d+s \/ \d+s/.test(p)));
    settings.progressHeartbeatMs = 0;
    settings.timeoutMs = 30000;
    settings.executable = happy;

    // CK: the idle cap must reach the runner, not just be computed.
    //
    // v0.0.148 had `const idleTimeoutMs = tPlan.idleTimeoutMs;` in the chat path
    // and never put it in runOpts, so `options.idleTimeoutMs ?? 0` disabled idle
    // detection on every run while `/ping` still advertised "90s idle". The CG
    // checks passed throughout, because they assert what planTimeout RETURNS
    // rather than what crossed the process boundary — an opinion, not an artifact.
    // The 0.0.151 drop kept the extension.ts fix but dropped these checks, which
    // left the fix unprotected; restored here.
    //
    // So measure the only thing that can tell the difference: wall time. A fake
    // that speaks once and then goes silent for a minute must be cut at the idle
    // cap (~2s), not held to the wall clock (30s). The two outcomes are an order
    // of magnitude apart, so this cannot pass by luck on a slow machine.
    const goesSilent = writeFake(
        "fake-goes-silent.js",
        [{ type: "tool_use", sessionID: "ses_idle", part: { tool: "bash", state: { input: { command: "python -c ..." }, output: "" } } }],
        "setTimeout(() => {}, 60000);\n"
    );
    settings.executable = goesSilent;
    settings.timeoutMs = 30000;
    settings.idleTimeoutMs = 2000;
    memento.clear();
    const ck = stream();
    const ckStart = Date.now();
    await global.__handler({ prompt: "run something that stops talking" }, {}, ck.response, ck.token);
    const ckElapsed = Date.now() - ckStart;
    add("CK a silent run is cut at the idle cap, not the wall clock", ckElapsed < 15000);
    // v165: the "⏱️ partial" footer is gone, so the fact that the run was cut now
    // reaches chat only through composeVisibleAnswer's idle sentence. Same fact,
    // different words — the assertion is widened, not weakened.
    add("CK the idle kill still reports a timeout to chat", /timed out|partial|went quiet/i.test(ck.chatMarkdown.join("") + ck.progress.join("")) || (ck.chatMarkdown.join("") + ck.progress.join("")).includes(M.quiet));

    // And with the idle cap off, the same fake must survive past it — otherwise
    // the check above would pass even if something else were killing the run.
    settings.idleTimeoutMs = 0;
    settings.timeoutMs = 6000;
    memento.clear();
    const ck2 = stream();
    const ck2Start = Date.now();
    await global.__handler({ prompt: "run something that stops talking" }, {}, ck2.response, ck2.token);
    const ck2Elapsed = Date.now() - ck2Start;
    add("CK idleTimeoutMs=0 disables idle detection", ck2Elapsed >= 5000);

    // Back to the suite defaults (line ~187) so later groups are unperturbed.
    settings.idleTimeoutMs = 0;
    settings.timeoutMs = 30000;
    settings.executable = happy;

    // ==================== v150 (plugin/hook awareness) ====================

    // DA: environment discovery. Written to a real temp tree, read back — the
    // whole point is to see what OpenCode sees, so a stub would prove nothing.
    //
    // discoverOpenCodeEnv() walks TWO roots: the project's .opencode and the
    // machine's global config dir. Left alone it therefore reads whatever the
    // developer happens to have installed, so "an empty workspace discovers
    // nothing" fails on any machine that actually runs OpenCode — measured here:
    // ~/.config/opencode/opencode.jsonc exists, so the count was 1, not 0. The
    // exact-count assertion below ("Plugins (2)") was passing only because that
    // particular file declares no plugins; one `plugin` entry added globally
    // would have broken it too. Point OPENCODE_CONFIG_DIR at a path that does
    // not exist so the global root is skipped and these checks measure the
    // project scope in isolation.
    const realConfigDir = process.env.OPENCODE_CONFIG_DIR;
    process.env.OPENCODE_CONFIG_DIR = path.join(os.tmpdir(), "ocb-env-absent-global");
    const envRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-env-"));
    fs.mkdirSync(path.join(envRoot, ".opencode", "command"), { recursive: true });
    fs.mkdirSync(path.join(envRoot, ".opencode", "skills", "trekoon"), { recursive: true });
    fs.mkdirSync(path.join(envRoot, ".opencode", "hook"), { recursive: true });
    fs.writeFileSync(path.join(envRoot, ".opencode", "command", "jira.md"), "---\ndescription: x\n---\n");
    fs.writeFileSync(path.join(envRoot, ".opencode", "command", "tfs-pr.md"), "---\ndescription: y\n---\n");
    fs.writeFileSync(path.join(envRoot, ".opencode", "skills", "trekoon", "SKILL.md"), "# trekoon\n");
    fs.writeFileSync(path.join(envRoot, ".opencode", "hook", "hooks.yaml"), "hooks: []\n");
    fs.writeFileSync(path.join(envRoot, "AGENTS.md"), "# agents\n");
    fs.writeFileSync(
        path.join(envRoot, "opencode.json"),
        JSON.stringify({
            $schema: "https://opencode.ai/config.json",
            plugin: ["opencode-yaml-hooks", "@tarquinen/opencode-dcp"],
            mcp: { "jira-cloud": {}, "chrome-devtools": {} }
        })
    );
    const envItems = ext.__test.discoverOpenCodeEnv(envRoot);
    const kinds = (k) => envItems.filter((i) => i.kind === k).map((i) => i.name);
    add("DA finds the project opencode.json", kinds("config").includes("opencode.json"));
    add("DA lists declared plugins", kinds("plugin").includes("opencode-yaml-hooks") && kinds("plugin").includes("@tarquinen/opencode-dcp"));
    add("DA lists MCP servers", kinds("mcp").includes("jira-cloud") && kinds("mcp").includes("chrome-devtools"));
    {
        // OpenCode 2's own shape: servers under `mcp.servers`, beside settings (2.2.5 schema, migrate-v1).
        const envV2 = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-envv2-"));
        fs.writeFileSync(path.join(envV2, "opencode.json"), JSON.stringify({ mcp: { timeout: 5000, servers: { "git-scan": { type: "local", command: ["node", "x"] } } } }));
        const v2Names = ext.__test.discoverOpenCodeEnv(envV2).filter((i) => i.kind === "mcp").map((i) => i.name);
        add(`DA lists the servers of 2.x's mcp.servers, not its keys (${v2Names.join(", ")})`, v2Names.join() === "git-scan");
        fs.writeFileSync(path.join(envV2, "opencode.json"), JSON.stringify({ mcp: { timeout: 5000 } }));
        const v2None = ext.__test.discoverOpenCodeEnv(envV2).filter((i) => i.kind === "mcp").map((i) => i.name);
        add(`DA a 2.x mcp block with no servers lists none (${v2None.join(", ")})`, v2None.length === 0);
    }
    add("DA finds commands", kinds("command").includes("jira") && kinds("command").includes("tfs-pr"));
    add("DA finds skills", kinds("skill").includes("trekoon"));
    add("DA finds the hooks file", kinds("hooks").some((n) => n.includes("hooks.yaml")));
    add("DA finds instruction files", kinds("instructions").includes("AGENTS.md"));

    // jsonc with comments and trailing commas must parse — opencode.json allows both.
    fs.writeFileSync(
        path.join(envRoot, "opencode.jsonc"),
        '{\n  // a comment\n  "plugin": ["with-comments"],\n}\n'
    );
    add(
        "DA jsonc comments and trailing commas parse",
        ext.__test.readJsonc(path.join(envRoot, "opencode.jsonc")).plugin[0] === "with-comments"
    );
    add("DA a malformed config does not throw", ext.__test.readJsonc(path.join(envRoot, "nope.json")) === undefined);

    // An empty workspace must report nothing rather than inventing entries.
    const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-bare-"));
    add("DA an empty workspace discovers nothing", ext.__test.discoverOpenCodeEnv(emptyRoot).length === 0);
    add("DA the empty summary says so", /No OpenCode configuration/.test(ext.__test.summariseEnv([])));

    const summary = ext.__test.summariseEnv(envItems);
    add("DA the summary groups by kind", /\*\*Plugins\*\* \(2\)/.test(summary) && /\*\*MCP servers\*\*/.test(summary));

    // The isolation above must not be hiding a broken feature: point the global
    // dir at a real tree and the same walk has to report it, tagged "global".
    const globalRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-env-"));
    fs.writeFileSync(path.join(globalRoot, "opencode.json"), JSON.stringify({ plugin: ["a-global-plugin"] }));
    process.env.OPENCODE_CONFIG_DIR = globalRoot;
    const globalItems = ext.__test.discoverOpenCodeEnv(emptyRoot);
    add(
        "DA global config is discovered and scoped as global",
        globalItems.some((i) => i.kind === "plugin" && i.name === "a-global-plugin" && i.scope === "global")
    );
    if (realConfigDir === undefined) {
        delete process.env.OPENCODE_CONFIG_DIR;
    } else {
        process.env.OPENCODE_CONFIG_DIR = realConfigDir;
    }

    // DB: event schema drift. v150's drift counter (a hardcoded allow-list, a
    // globalState tally, three report surfaces) was removed in v167 — it was a
    // snapshot of OpenCode's schema pinned inside the bundle, stale on every
    // OpenCode release. What must still hold is the defence that actually works:
    // an unrecognised type does not break the reply, and is not swallowed.
    add(
        "DB the drift-counter subsystem is gone from the harness surface",
        ext.__test.recordUnknownEvent === undefined &&
        ext.__test.unknownEventReport === undefined &&
        ext.__test.KNOWN_EVENT_TYPES === undefined
    );
    globalMemento.clear();
    const driftFake = writeFake("fake-drift.js", [
        { type: "totally.new.event", sessionID: "ses_d", part: { text: "x" } },
        { type: "text", sessionID: "ses_d", part: { text: "an answer long enough to render fine" } }
    ]);
    settings.executable = driftFake;
    settings.chatDensity = "full";
    memento.clear();
    const db = stream();
    await global.__handler({ prompt: "surface an unknown event type" }, {}, db.response, db.token);
    add("DB drift does not break the reply", /an answer long enough/.test(db.chatMarkdown.join("")));
    add("DB an unrecognised type is still logged", logLines.join("\n").includes("totally.new.event"));

    // A type whose NAME carries a failure word still becomes a visible error even
    // though nothing knows its shape. That path is what survived the removal.
    const driftErrFake = writeFake("fake-drift-err.js", [
        { type: "agent.invalid.state", sessionID: "ses_de", part: { message: "the agent refused" } }
    ]);
    settings.executable = driftErrFake;
    memento.clear();
    const dbe = stream();
    await global.__handler({ prompt: "an unknown type that names a failure" }, {}, dbe.response, dbe.token);
    add(
        "DB an unknown failure-shaped type still surfaces as an error",
        /agent\.invalid\.state|the agent refused/.test(dbe.chatMarkdown.join(""))
    );
    settings.executable = happy;

    // DC: /env in chat.
    const dc = stream();
    await global.__handler({ prompt: "", command: "env" }, {}, dc.response, dc.token);
    const chatDC = dc.chatMarkdown.join("");
    add("DC /env reports the environment", /OpenCode environment for/.test(chatDC));
    // v167 removed the drift warning from /env along with the counter behind it.
    add("DC /env no longer carries a drift warning", !/does not recognise/.test(chatDC));
    globalMemento.clear();

    // ============ v151 (fallbackModels handoff audit) ============
    //
    // A handoff run is TWO model calls. Attempt 1 times out after burning a full
    // cap of tokens, attempt 2 answers. Both cost money. These checks assert the
    // bridge accounts for both, and attributes each to the model that ran it.

    // A run that always times out, so the chain is forced to advance. On OpenCode 2
    // (0.0.254): the first model's run holds past the wall clock (`onlyModel`: the
    // fallback gets the plain answer), and the chain moves the session to the next model.
    oc2Script("ea-stall", { onlyModel: "scripted", hold: true, events: [{ reasoning: "Working through it." }] });
    const eaSavedAgentModel = process.env.FAKE_OC2_AGENT_MODEL;
    process.env.FAKE_OC2_AGENT_MODEL = "probe/other";
    settings.timeoutMs = 1200;
    settings.idleTimeoutMs = 0;
    settings.model = "probe/scripted";
    settings.fallbackModels = ["probe/other"];
    globalMemento.clear();
    memento.clear();

    const ea = stream();
    const eaRun = await oc2Use(async () => {
        await global.__handler({ prompt: "force a model handoff [[script:ea-stall]]" }, {}, ea.response, ea.token);
        return { models: oc2Reqs().filter((r) => r.method === "POST" && /\/model$/.test(r.path ?? "")).map((r) => r.body?.model?.id), prompts: oc2Prompts() };
    });
    if (eaSavedAgentModel === undefined) delete process.env.FAKE_OC2_AGENT_MODEL;
    else process.env.FAKE_OC2_AGENT_MODEL = eaSavedAgentModel;
    add(`EA the chain advanced to the fallback model (models ${eaRun.models.join(",")}; ${eaRun.prompts.length} prompts)`,
        eaRun.models.at(-1) === "other" && eaRun.prompts.length === 2 && eaRun.prompts[0].session === eaRun.prompts[1].session && /Hello from the scripted model\./.test(ea.chatMarkdown.join("")));

    // The chain must be bounded: an unbounded fallbackModels list multiplies the
    // cap by its length, so ten fallbacks would allow a 30-minute turn.
    settings.fallbackModels = ["a/1", "a/2", "a/3", "a/4", "a/5", "a/6"];
    add("EA the handoff chain is capped", ext.__test.handoffChain("acme/first", settings.fallbackModels).length <= 4);
    add(
        "EA the chain keeps the primary model first",
        ext.__test.handoffChain("acme/first", settings.fallbackModels)[0] === "acme/first"
    );
    add(
        "EA the chain dedupes without dropping the default",
        ext.__test.handoffChain(undefined, ["a/1", "a/1"]).length === 2
    );

    settings.model = "";
    settings.fallbackModels = [];
    settings.timeoutMs = 30000;
    settings.executable = happy;
    globalMemento.clear();

    // ============ v153 (directory scoping + stale session recovery) ============

    // FA: withDirectory is the only place the query string is built, so its edge
    // cases are worth pinning even though FB proves the wiring.
    add(
        "FA withDirectory appends a directory query",
        ext.__test.withDirectory("http://h/session", "C:\\a") === "http://h/session?directory=C%3A%5Ca"
    );
    add(
        "FA withDirectory respects an existing query string",
        ext.__test.withDirectory("http://h/session?x=1", "C:\\a").includes("?x=1&directory=")
    );
    add("FA withDirectory is a no-op without a cwd", ext.__test.withDirectory("http://h/s", undefined) === "http://h/s");
    add(
        "FA a path with spaces is encoded, not broken",
        ext.__test.withDirectory("http://h/s", "C:\\my repo").endsWith("directory=C%3A%5Cmy%20repo")
    );

    // FB: the request the server actually receives.
    //
    // `opencode serve` is multi-directory: every /session endpoint takes a
    // `directory` query parameter and roots the session there, falling back to
    // the SERVER's cwd when it is absent. ensureServer() adopts any healthy
    // listener on the port, so two VS Code windows share one server -- and
    // before v153 the second window's prompts ran against the first window's
    // checkout. Measured against opencode 1.18.27: a server with cwd=...\site
    // answered `?directory=...\site-builder` with `path.cwd = ...\site-builder`,
    // and body fields named `directory` or `cwd` were ignored outright.
    //
    // So assert the bytes on the wire, not a helper's return value: stand up a
    // real HTTP server, record every URL it is asked for, and read them back.
    const seenUrls = [];
    let failNextMessageWith404 = false;
    const http = require("node:http");
    const fakeServer = http.createServer((req, res) => {
        seenUrls.push(`${req.method} ${req.url}`);
        const send = (code, payload) => {
            res.writeHead(code, { "content-type": "application/json" });
            res.end(JSON.stringify(payload));
        };
        if (req.url.startsWith("/global/health")) {
            return send(200, { healthy: true, version: "1.18.34" });
        }
        if (req.url.startsWith("/global/event")) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            return; // held open, never written to
        }
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
            // The real server accepts /session with or without a query string,
            // so the fake must too — otherwise a missing `directory` would fail
            // the recovery checks as well and stop isolating the defect.
            if (req.method === "POST" && /^\/session(\?|$)/.test(req.url)) {
                return send(200, { id: "ses_fresh" });
            }
            if (/\/message/.test(req.url)) {
                if (failNextMessageWith404) {
                    failNextMessageWith404 = false;
                    return send(404, { error: "Session not found" });
                }
                return send(200, {
                    info: { sessionID: "ses_fresh", cost: 0, tokens: { input: 1, output: 1, reasoning: 0, total: 2, cache: { read: 0, write: 0 } } },
                    parts: [{ type: "text", text: "an answer from the server transport" }]
                });
            }
            return send(200, {});
        });
    });
    await new Promise((r) => fakeServer.listen(0, "127.0.0.1", r));
    const fakePort = fakeServer.address().port;

    settings.transport = "server";
    settings.serverPort = fakePort;
    settings.serverHostname = "127.0.0.1";
    settings.serverStartupPollMs = 20;
    memento.clear();
    seenUrls.length = 0;

    const fb = stream();
    await global.__handler({ prompt: "which repository am I rooted in?" }, {}, fb.response, fb.token);
    // v215: the suite's first plan turn on a server the bridge did not start.
    const fbChat = fb.chatMarkdown.join("");
    add(
        "RE the first plan turn on a server the bridge did not start says, after the answer, that read-only turns there start no subagents",
        /no verified shell-free read-only rules.*Its agents keep their own permissions/.test(fbChat) &&
            fbChat.indexOf("no verified shell-free read-only rules") > fbChat.indexOf("an answer from the server transport")
    );

    const encodedCwd = encodeURIComponent(work);
    // Match the path only, so "did the run reach the server" stays independent
    // of "was it scoped" — otherwise one defect fails both checks and the
    // report no longer says which thing broke.
    const createUrl = seenUrls.find((u) => u.startsWith("POST /session") && !/\/session\//.test(u));
    const messageUrl = seenUrls.find((u) => /\/message/.test(u));
    add("FB the server run actually reached the fake server", Boolean(createUrl) && Boolean(messageUrl));
    add("FB session create is scoped to this workspace", Boolean(createUrl) && createUrl.includes(`directory=${encodedCwd}`));
    add("FB the message POST is scoped to this workspace", Boolean(messageUrl) && messageUrl.includes(`directory=${encodedCwd}`));
    add("FB the server answer reaches chat", /an answer from the server transport/.test(fb.chatMarkdown.join("")));

    // FC (v176): under transport auto, /dev keeps the CLI (for --auto) but
    // ATTACHES it to the warm server instead of booting OpenCode per turn.
    // v175 log: 48–69s first byte on cold CLI dev turns vs ~10s on the server.
    settings.transport = "auto";
    settings.executable = happy;
    memento.clear();
    const fcRun = stream();
    await global.__handler({ prompt: "attach me", command: "dev" }, {}, fcRun.response, fcRun.token);
    const attArgv = lastArgv("fake-ok.js");
    const attAt = attArgv.indexOf("--attach");
    add("FC auto-transport /dev attaches to the warm server", attAt >= 0 && attArgv[attAt + 1] === `http://127.0.0.1:${fakePort}`);
    add("FC the attached run is scoped with --dir to this workspace", attArgv[attArgv.indexOf("--dir") + 1] === work);
    add("FC the attached run still auto-approves and names its agent", attArgv.includes("--auto") && attArgv[attArgv.indexOf("--agent") + 1] === "build");
    add("FC the answer still reaches chat", fcRun.chatMarkdown.join("").length > 0 && !/returned no output/.test(fcRun.chatMarkdown.join("")));

    // A dead attach target must not lose the turn: rerun cold, once.
    const attFlaky = writeFake(
        "fake-attach-flaky.js",
        [],
        "if (process.argv.includes('--attach')) { process.stderr.write('Error: Unable to connect. fetch failed ECONNREFUSED\\n'); process.exit(1); }\n" +
        "process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses_cold', part: { text: 'answered cold' } }) + '\\n');\n"
    );
    settings.executable = attFlaky;
    memento.clear();
    const attCold = stream();
    await global.__handler({ prompt: "attach then fail", command: "dev" }, {}, attCold.response, attCold.token);
    add("FC a failed attach falls back to a cold run", /answered cold/.test(attCold.chatMarkdown.join("")));
    add("FC the fallback run has no --attach", !lastArgv("fake-attach-flaky.js").includes("--attach"));

    settings.transport = "cli";
    settings.executable = happy;
    const attCli = stream();
    memento.clear();
    await global.__handler({ prompt: "cli stays cold", command: "dev" }, {}, attCli.response, attCli.token);
    add("FC transport cli never attaches", !lastArgv("fake-ok.js").includes("--attach"));

    // FC: `transport: server` attaches /parallel lanes too; cold lanes
    // serialise on one opencode.db. Both lanes' argv are appended: the plain
    // .argv file is overwritten by whichever lane exits last.
    const laneLog = path.join(work, "fake-lane-att.argvs");
    const laneFake = writeFake(
        "fake-lane-att.js",
        [{ type: "text", sessionID: "ses_lane", part: { text: "lane ok" } }],
        `fs.appendFileSync(${JSON.stringify(laneLog)}, JSON.stringify(process.argv) + "\\n");\n`
    );
    const laneRuns = async (transport) => {
        settings.transport = transport;
        settings.executable = laneFake;
        fs.rmSync(laneLog, { force: true });
        const st = stream();
        await global.__handler({ prompt: "review auth | read the logs", command: "parallel" }, {}, st.response, st.token);
        return fs.existsSync(laneLog) ? fs.readFileSync(laneLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
    };
    const laneUrlArg = `http://127.0.0.1:${fakePort}`;
    const srvLanes = await laneRuns("server");
    add("FC transport server attaches both parallel lanes to the warm server", srvLanes.length === 2 && srvLanes.every((a) => a[a.indexOf("--attach") + 1] === laneUrlArg));
    const cliLanes = await laneRuns("cli");
    add("FC transport cli keeps parallel lanes cold", cliLanes.length === 2 && cliLanes.every((a) => !a.includes("--attach")));
    settings.executable = happy;
    settings.transport = "server";

    // FC: a stale session id must not poison the workspace.
    //
    // The id lives in workspaceState and outlives OpenCode's storage, so it goes
    // stale when a session is deleted, storage is cleared, or settings sync
    // carries it to another machine. Measured: server -> HTTP 404,
    // cli -> exit 1 with stderr "Error: Session not found". Nothing cleared the
    // id, so EVERY later turn failed the same way, and the server->cli fallback
    // retried with the same dead id. The only escape was knowing to type /new.
    add("FC a 404 is recognised as a missing session", ext.__test.isMissingSessionError(new Error("HTTP 404: Session not found")));
    add("FC an unrelated HTTP error is not", ext.__test.isMissingSessionError(new Error("HTTP 500: boom")) === false);
    add(
        "FC the cli's exit-1 wording is recognised",
        ext.__test.isMissingSessionRun({ exitCode: 1, stderr: "Error: Session not found\n" })
    );
    add(
        "FC a clean run is never treated as missing",
        ext.__test.isMissingSessionRun({ exitCode: 0, stderr: "Error: Session not found" }) === false
    );

    // End to end: seed a session id, make the server reject it once, and assert
    // the turn still answers -- and that a NEW session was created to do it.
    memento.set(`opencode.session:${work}`, {
        id: "ses_stale",
        turns: 7,
        cost: 4.2,
        tokensIn: 900,
        // v162: over the toolOutputWarnBytes threshold (262144) on purpose. The
        // restart baseline zeroed turns/tokens/cost but sessionBytes was computed
        // outside it, so the dead session's total survived and contextWarning
        // warned about 390 KB held by a session created seconds earlier.
        toolOutputBytes: 400000
    });
    failNextMessageWith404 = true;
    seenUrls.length = 0;
    const att = stream();
    await global.__handler({ prompt: "continue where we left off" }, {}, att.response, att.token);
    const chatFC = att.chatMarkdown.join("");
    add("FC the turn is answered instead of lost", /an answer from the server transport/.test(chatFC));
    add("FC the user is told the old session is gone", /no longer exists/.test(chatFC));
    add(
        "FC a replacement session was created",
        seenUrls.filter((u) => u.startsWith("POST /session") && !/\/session\//.test(u)).length === 1
    );
    const restored = memento.get(`opencode.session:${work}`);
    add("FC the dead id is replaced, not kept", restored && restored.id === "ses_fresh");
    add("FC the new session does not inherit the dead one's turn count", restored && restored.turns === 1);
    add("FC the new session does not inherit the dead one's spend", restored && (restored.cost ?? 0) < 4.2);
    add(
        "FC the new session does not inherit the dead one's tool-output bytes",
        restored && (restored.toolOutputBytes ?? 0) < 400000
    );
    add(
        "FC a fresh session is not warned about the dead one's context",
        !/has accumulated/.test(chatFC)
    );

    await new Promise((r) => fakeServer.close(r));
    settings.transport = "cli";
    settings.serverPort = 4096;
    settings.executable = happy;
    memento.clear();
    globalMemento.clear();

    // ======= v160 (the "a new Copilot chat continues the old session" report) =======
    //
    // GA: THE REPORTED BUG. Session state was keyed by folder alone, so opening a
    // new Copilot chat resolved to the SAME OpenCode session: the model still
    // carried context the user had deliberately walked away from, and two chats
    // open side by side interleaved into one conversation. The fix scopes the
    // session to the chat thread, which the host hands us as `context.history`.
    const turnOf = (metadata, participant = "opencodeCopilotBridge.chat") => ({
        participant,
        result: { metadata }
    });

    // Unit: what a thread can prove about itself from its own history.
    add("GA a chat with no history is bound to no session", ext.__test.threadSession([], work) === undefined);
    const gaBound = ext.__test.threadSession(
        [turnOf({ kind: "plan", sessionId: "ses_a", cwd: work, turns: 4 })],
        work
    );
    add("GA a chat that has run before resumes its own session", Boolean(gaBound) && gaBound.id === "ses_a");
    add("GA it resumes that chat's own turn count", Boolean(gaBound) && gaBound.turns === 4);
    add(
        "GA the most recent turn wins",
        ext.__test.threadSession(
            [
                turnOf({ sessionId: "ses_old", cwd: work, turns: 1 }),
                turnOf({ sessionId: "ses_new", cwd: work, turns: 2 })
            ],
            work
        ).id === "ses_new"
    );
    add(
        "GA /new is a barrier scoped to the chat it was typed in",
        ext.__test.threadSession(
            [turnOf({ sessionId: "ses_a", cwd: work, turns: 4 }), turnOf({ kind: "new", cwd: work })],
            work
        ) === undefined
    );
    add(
        "GA another participant's metadata is never read as ours",
        ext.__test.threadSession(
            [turnOf({ sessionId: "ses_theirs", cwd: work }, "some.other.participant")],
            work
        ) === undefined
    );
    add(
        "GA a request turn carries no result and is skipped",
        ext.__test.threadSession([{ participant: "opencodeCopilotBridge.chat", prompt: "hi" }], work) === undefined
    );
    add(
        "GA a turn from another folder does not bind this one",
        ext.__test.threadSession(
            [turnOf({ sessionId: "ses_elsewhere", cwd: path.join(os.tmpdir(), "ocb-root-b"), turns: 3 })],
            work
        ) === undefined
    );
    add(
        "GA a failed turn does not sever the thread",
        ext.__test.threadSession(
            [
                turnOf({ sessionId: "ses_a", cwd: work, turns: 4 }),
                turnOf({ kind: "dev", cwd: work, error: "boom" })
            ],
            work
        ).id === "ses_a"
    );
    // A control command may name the session it just rendered without carrying
    // any counters. Binding to such a turn rebuilt the state from it and reset
    // the thread's turns, spend and context size to zero -- worse than the bug
    // this feature fixed, because those counters used to be out of its reach.
    const gaAfterHandoff = ext.__test.threadSession(
        [
            turnOf({ kind: "plan", sessionId: "ses_a", cwd: work, turns: 7, cost: 1.23, tokensIn: 50000 }),
            turnOf({ kind: "handoff", sessionId: "ses_a", cwd: work })
        ],
        work
    );
    add("GA /handoff does not reset the thread's turn count", gaAfterHandoff.turns === 7);
    add("GA /handoff does not reset the thread's spend", gaAfterHandoff.cost === 1.23);
    add("GA /handoff still leaves the thread on its session", gaAfterHandoff.id === "ses_a");
    add(
        "GA a turn with an id but no counters is not a binding",
        ext.__test.threadSession([turnOf({ kind: "handoff", sessionId: "ses_a", cwd: work })], work) === undefined
    );

    // The bug itself, at the resolver: the folder pointer must not leak into a
    // chat that has never spoken to us.
    memento.set(`opencode.session:${work}`, { id: "ses_folder", turns: 9 });
    add(
        "GA a new chat does not inherit the folder's session",
        ext.__test.resolveSessionState({ history: [] }, work).id === undefined
    );
    add(
        "GA an ongoing chat keeps its own session",
        ext.__test.resolveSessionState(
            { history: [turnOf({ sessionId: "ses_mine", cwd: work, turns: 2 })] },
            work
        ).id === "ses_mine"
    );
    // Proof the two checks above have teeth rather than passing vacuously: the
    // pre-v160 behaviour is still reachable, and under it the identical call
    // returns the folder's session.
    settings.sessionScope = "workspace";
    add(
        "GA sessionScope:workspace restores the old folder-wide sharing",
        ext.__test.resolveSessionState({ history: [] }, work).id === "ses_folder"
    );
    settings.sessionScope = "thread";
    // A host that hands us no history at all cannot be thread-scoped. It keeps
    // the folder pointer rather than silently losing every session.
    add(
        "GA a host that supplies no history falls back to the folder pointer",
        ext.__test.resolveSessionState({}, work).id === "ses_folder"
    );

    // End to end, across the process boundary, on OpenCode 2 (0.0.243): which session the
    // prompt was POSTed to is the observable artifact — a new chat creates one, a continuing
    // chat posts to its own — not anything the extension merely returns.
    const ga1 = stream();
    const ga2 = stream();
    const ga3 = stream();
    const gaLog = logLines.length;
    const ga = await oc2Use(async () => {
        const gaR1 = await global.__handler({ prompt: "start something new here" }, { history: [] }, ga1.response, ga1.token);
        const after1 = { created: oc2Created(), prompts: oc2Prompts() };
        const gaR2 = await global.__handler({ prompt: "and now continue that work" }, { history: [turnOf(gaR1.metadata)] }, ga2.response, ga2.token);
        const after2 = { created: oc2Created(), prompts: oc2Prompts() };
        const gaR3 = await global.__handler({ prompt: "an unrelated question entirely" }, { history: [] }, ga3.response, ga3.token);
        return { gaR1, gaR2, gaR3, after1, after2, after3: { created: oc2Created(), prompts: oc2Prompts() } };
    });
    const { gaR1, gaR2, gaR3 } = ga;
    const gaS1 = ga.after1.prompts.at(-1)?.session;
    add(`GA a new chat creates a session of its own and sends the prompt there (${ga.after1.created} created, prompt to ${gaS1})`,
        ga.after1.created === 1 && ga.after1.prompts.length === 1 && Boolean(gaS1) && gaS1 !== "ses_folder" && ga.after1.prompts[0].text.includes("start something new here"));
    add("GA the turn reports that session back to the thread", gaR1.metadata.sessionId === gaS1);
    add("GA the turn stamps the folder it ran in", gaR1.metadata.cwd === work);
    add("GA the turn starts this chat's own turn count at 1", gaR1.metadata.turns === 1);
    // 0.0.225: the log says which session the folder held; chat starts with the
    // answer (it was the first of three notes before any answer, 0.0.223 live).
    add("GA a new chat logs that the older session is untouched, and says nothing in chat",
        logLines.slice(gaLog).some((l) => /new chat: a fresh OpenCode session; ses_\w+ is untouched/.test(l)) && !/New chat|untouched/.test(ga1.chatMarkdown.join("")));
    add(`GA the next turn in the same chat resumes it: no new session, the prompt to the same one (${ga.after2.prompts.at(-1)?.session})`,
        ga.after2.created === 1 && ga.after2.prompts.length === 2 && ga.after2.prompts[1].session === gaS1 && ga.after2.prompts[1].text.includes("continue that work"));
    add("GA the thread carries its own turn count forward", gaR2.metadata.turns === 2 && gaR2.metadata.sessionId === gaS1);
    add("GA a continuing chat has no new-chat line", !/New chat|untouched/.test(ga2.chatMarkdown.join("")));
    // A second chat opened in the same folder at the same moment: its own
    // conversation, even though the folder pointer now names the first chat's session.
    const gaS3 = ga.after3.prompts.at(-1)?.session;
    add(`GA a second chat in the same folder still starts clean (${gaS3})`, ga.after3.created === 2 && Boolean(gaS3) && gaS3 !== gaS1 && gaR3.metadata.sessionId === gaS3);
    // v212: the notice printed on the first turn of every new chat in the folder.
    add("GA …and a second new chat has none either", !/New chat|untouched/.test(ga3.chatMarkdown.join("")));

    // OD (0.0.243): OpenCode 1 is deprecated. A window says so once, after a finished turn
    // whose `--version` named a 1.x; the turn itself runs as before. Red first: never said.
    ext.__test.resetOpenCode1Deprecation();
    const od1 = stream();
    await global.__handler({ prompt: "explain the redirect for od one" }, { history: [] }, od1.response, od1.token);
    const od2 = stream();
    await global.__handler({ prompt: "explain the redirect for od two" }, { history: [] }, od2.response, od2.token);
    const odSaid = (s) => /OpenCode 1 is deprecated/.test(plain(s.chatMarkdown.join("")));
    add(`OD a finished turn on OpenCode 1 says it is deprecated, once per window, and still answers${odSaid(od1) ? "" : ` [chat: ${plain(od1.chatMarkdown.join("")).slice(-240)}]`}`,
        odSaid(od1) && !odSaid(od2) && /redirect/i.test(plain(od1.chatMarkdown.join(""))) && logLines.some((l) => /OpenCode 1 at \S+ is deprecated/.test(l)));

    // Tripwire: the handler must never go back to reading the folder pointer for
    // continuity, which is exactly how this bug was written in the first place.
    add(
        "GA the chat handler resolves its session from the thread",
        /const state = resolveSessionState\(context, cwd\);/.test(srcText)
    );

    memento.clear();

    // GC: things that were unbounded, unpersisted, or unguarded. Each is asserted
    // against an artifact — elapsed wall time, the memento read back, the manifest
    // on disk — never against what a helper returned.

    // httpGetJson was bounded in 0.0.147 and httpPostJson was not, so the one
    // call that autoCompact makes every autoCompactEveryTurns turns could hang
    // the turn forever. Same probe as BC: a port that accepts and never answers.
    // The outer race is what makes this a RED CHECK instead of a hung suite when
    // the timeout is removed again — a hang reports nothing and blocks the gate.
    const gcBlackhole = net.createServer(() => { });
    await new Promise((r) => gcBlackhole.listen(0, "127.0.0.1", r));
    const gcPort = gcBlackhole.address().port;
    const gcStarted = Date.now();
    const gcOutcome = await Promise.race([
        ext.__test
            .httpPostJson(`http://127.0.0.1:${gcPort}/session/ses_x/summarize`, { auto: true }, 700)
            .then(() => "resolved", () => "rejected"),
        new Promise((r) => setTimeout(() => r("hung"), 4000).unref())
    ]);
    const gcElapsed = Date.now() - gcStarted;
    gcBlackhole.close();
    add("GC a silent port rejects the summarize POST instead of hanging", gcOutcome === "rejected");
    add("GC the summarize POST honours its timeout", gcOutcome === "rejected" && gcElapsed >= 600 && gcElapsed < 3000);

    // A workspace that is not trusted must not get to name the binary a chat turn
    // spawns, or the host it talks to. VS Code enforces that only if the manifest
    // declares it, so the manifest is the artifact.
    const gcPkg = require(path.join(__dirname, "..", "package.json"));
    const gcTrust = (gcPkg.capabilities || {}).untrustedWorkspaces || {};
    const gcRestricted = gcTrust.restrictedConfigurations || [];
    add("GC the manifest limits an untrusted workspace", gcTrust.supported === "limited");
    for (const key of ["executable", "serverHostname", "serverPort", "otlpEndpoint"]) {
        add(
            `GC ${key} is restricted in an untrusted workspace`,
            gcRestricted.includes(`opencodeCopilotBridge.${key}`)
        );
    }
    add(
        "GC every restricted key is a real setting",
        gcRestricted.every((k) => Object.prototype.hasOwnProperty.call(declared, k))
    );

    // A3: the Quick Actions button used to sit in the always-visible slot of every
    // editor's title bar with no `when` clause, so settings JSON and PNG previews
    // carried the icon too. The commandPalette entry above it was gated; this one
    // just missed the idiom. Generic: every title-bar entry must carry a `when`, so
    // the next one added is caught too.
    const haTitle = (gcPkg.contributes.menus || {})["editor/title"] || [];
    for (const [i, menu] of haTitle.entries()) {
        add(
            `A3 editor/title menu ${i} carries a when clause`,
            typeof menu.when === "string" && menu.when.trim().length > 0
        );
    }
    add("A3 the button is gated on its own setting", haTitle.every((m) => m.when));
    add(
        "A3 the editorTitleButton setting exists and defaults on",
        declared["opencodeCopilotBridge.editorTitleButton"]?.default === true
    );

    // B4: this extension spawns a local executable and writes session files with
    // node:fs, neither of which a virtual file system provides. Declared, or VS
    // Code would offer it in remote/virtual hosts where it cannot work.
    add(
        "B4 virtualWorkspaces is declared unsupported",
        (gcPkg.capabilities || {}).virtualWorkspaces?.supported === false
    );
    add(
        "B4 virtualWorkspaces has an honest description",
        typeof (gcPkg.capabilities || {}).virtualWorkspaces?.description === "string" &&
        (gcPkg.capabilities || {}).virtualWorkspaces.description.length > 20
    );

    // B1: the engine floor and the typings must name the same major.minor — vsce
    // hard-rejects a package whose @types/vscode exceeds engines.vscode, and the
    // floor described no reachable configuration when it sat below Copilot Chat's.
    const gcEngines = /^\^?(\d+)\.(\d+)/.exec(gcPkg.engines.vscode);
    const gcTypes = /^\^?(\d+)\.(\d+)/.exec(gcPkg.devDependencies["@types/vscode"]);
    add(
        "B1 engine and typings agree on major.minor",
        gcEngines && gcTypes && gcEngines[1] === gcTypes[1] && gcEngines[2] === gcTypes[2]
    );

    // B3: configuration is now an array of titled groups. collectConfigProperties
    // already validates groups have title + properties and that no key is duplicated.
    add(
        "B3 configuration is grouped and every property appears once",
        gcPkg.contributes.configuration &&
        Array.isArray(gcPkg.contributes.configuration) &&
        gcPkg.contributes.configuration.length >= 2
    );

    // With density gone the reply is the answer, not the answer plus a run report.
    // On OpenCode 2 (0.0.254): A's happy turn, its thought and two tools.
    memento.clear();
    const gdQuiet = stream();
    const gdTurn = stream();
    const gdSent = await oc2Use(async () => {
        await global.__handler({ prompt: "Why does login redirect loop? [[script:a-happy]]" }, { history: [] }, gdQuiet.response, gdQuiet.token);
        // No transcript is written at all — the workspace stays clean, asserted by
        // reading the disk back after a real turn.
        memento.clear();
        await global.__handler({ prompt: "append to me" }, { history: [] }, gdTurn.response, gdTurn.token);
        return oc2Prompts();
    });
    const gdChat = gdQuiet.chatMarkdown.join("");
    add(`GD the default reply still carries the answer (${gdSent.length} prompts)`, gdChat.includes("stale cookie") && gdSent.length === 2);
    // 0.0.254: these two read `**Working**` and `> 🤓 `, which nothing has printed since the
    // density modes went: green whatever the reply held. The default reply is the answer,
    // any one-time notice (`>`), and one footer line (`turnFooter`), and nothing else.
    const gdLines = plain(gdChat).split("\n").map((l) => l.trim()).filter(Boolean);
    const gdFooter = gdLines.filter((l) => /^\*\d[\d.]*m?s( · [^*]+)?\*$/.test(l));
    const gdRest = gdLines.filter((l) => !l.includes("stale cookie") && !l.startsWith(">") && !gdFooter.includes(l));
    add(`GD the default reply is the answer and one footer line, no run report (${gdFooter.length} footer: ${gdFooter[0] ?? "none"}; ${gdRest.length} other lines${gdRest.length ? `: ${gdRest[0].slice(0, 60)}` : ""})`,
        gdFooter.length === 1 && gdRest.length === 0);
    add("GD a turn writes no transcript at all", !fs.existsSync(path.join(work, "sessions")));

    // HA: the extension had no surface of its own. With no `icon` in the manifest
    // the Extensions view AND the @oc chat avatar both fell back to the
    // default placeholder (the avatar derives from the extension icon; there is no
    // per-participant icon), and `contributes.menus` held only commandPalette so no
    // command reached a toolbar. v169 retires opencode-16.svg/opencode.svg; the
    // command glyph now lives at media/command.svg, which the editor/title button
    // and this check both read.
    //
    // Every check below reads a shipped artifact: the PNG's own header bytes and
    // the manifest on disk.
    const haIconRel = gcPkg.icon;
    add("HA the manifest names an icon", typeof haIconRel === "string" && haIconRel.length > 0);
    const haIconAbs = path.join(repoDir, haIconRel || "missing");
    add("HA the icon resolves to a file on disk", fs.existsSync(haIconAbs));
    // Decode the PNG header rather than trusting the filename: IHDR is the first
    // chunk, so width/height sit at fixed offsets 16 and 20 (big-endian u32).
    const haIcon = fs.existsSync(haIconAbs) ? fs.readFileSync(haIconAbs) : Buffer.alloc(0);
    const haIsPng =
        haIcon.length > 24 &&
        haIcon.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    add("HA the icon really is a PNG", haIsPng);
    add(
        "HA the icon is at least 128x128",
        haIsPng && haIcon.readUInt32BE(16) >= 128 && haIcon.readUInt32BE(20) >= 128
    );
    add("HA the marketplace banner is themed with it", (gcPkg.galleryBanner || {}).theme === "dark");

    // v184: the title-bar button is the theme's own codicon. A file icon is a
    // CSS background image (menuEntryActionViewItem.ts, so no currentColor) —
    // v179 gave it an opaque 16px blue tile, which rendered as the one coloured
    // square in a row of monochrome buttons. A $(codicon) follows the theme and
    // the hover state like VS Code's own; $(code) is the status bar item's glyph.
    const haBtn = gcPkg.contributes.commands.find((c) => c.command === "opencodeCopilotBridge.quickActions");
    add("HA the title-bar button is a theme codicon, not a coloured file", !!haBtn && /^\$\([a-z-]+\)$/.test(haBtn.icon));
    add("HA …the same glyph as the status bar item", !!haBtn && srcText.includes(`"${haBtn.icon} OpenCode"`));
    add("HA the retired tile no longer ships", !fs.existsSync(path.join(repoDir, "media", "command.svg")));


    // A menu entry naming a command that does not exist is silently dropped by
    // VS Code, so "the button is contributed" and "the button is real" are two
    // different facts.
    const haTitleMenu = (gcPkg.contributes.menus || {})["editor/title"] || [];
    const haCommandIds = new Set(gcPkg.contributes.commands.map((c) => c.command));
    add("HA the editor title bar gets a button", haTitleMenu.length > 0);
    add(
        "HA every editor/title entry names a declared command",
        haTitleMenu.length > 0 && haTitleMenu.every((m) => haCommandIds.has(m.command))
    );
    add(
        "HA a toolbar command declares the icon it renders as",
        haTitleMenu.length > 0 &&
        haTitleMenu.every((m) => {
            const cmd = gcPkg.contributes.commands.find((c) => c.command === m.command);
            return cmd && typeof cmd.icon === "string" && cmd.icon.length > 0;
        })
    );

    // ============ v162 ============
    //
    // Both P0 defects below reached a shipped build. Each check drives a real run
    // and reads back an artifact the extension produced — the progress array the
    // stream recorded, the chat body it streamed, the argv a fake wrote to disk —
    // rather than asking a helper what it would have returned.

    // JA: progress inflation. Copilot Chat renders every response.progress() call
    // as a step. streamReasoning calls beat.phase() once per reasoning delta, and
    // forcing a render whenever the text differed short-circuited all three
    // backoff guards. Measured on this exact 47-event run at the shipped default
    // progressHeartbeatMs=1000: 47 progress() calls in 1.7s, i.e. 47 chat steps.
    //
    // CJ already scoped progressHeartbeatMs to 1000, but drove it with a fake that
    // streams no reasoning, so it only ever exercised the idle ticker — the one
    // path that was NOT broken. The setting is scoped here for the same reason CJ
    // scopes it: flipping the file default would silently change the conditions of
    // every other check at once.
    // On OpenCode 2 (0.0.243): the same 40 reasoning deltas and a read every seventh, as
    // 2.x frames at 25 ms (`[[script:]]`), on a server already up: its boot lines are not
    // what this measures.
    const beatEvents = [];
    for (let i = 0; i < 40; i++) {
        beatEvents.push({ reasoning: `reasoning chunk number ${i} about the auth flow ` });
        if (i % 7 === 0) {
            beatEvents.push({ tool: "read", input: { filePath: `src/f${i}.ts` }, output: "x" });
        }
    }
    beatEvents.push({ text: "Done." });
    oc2Script("ja-chatty", { paceMs: 25, events: beatEvents });
    // The other half of the fix: reasoning now rides the backoff ladder, so on a
    // slow run the elapsed readout is the only thing left moving. If it stopped
    // moving, a long turn would look frozen — the exact symptom the heartbeat was
    // added to prevent. One event, then silence; the idle cap ends the run.
    oc2Script("ja-slow", { events: [{ reasoning: "thinking hard about it" }], hold: true });
    settings.progressHeartbeatMs = 1000;
    settings.timeoutMs = 30000;
    const ja = stream();
    const jaSlow = stream();
    await oc2Use(async () => {
        settings.idleTimeoutMs = 0;
        const warm = stream();
        await global.__handler({ prompt: "warm the server [[probe:text]]" }, { history: [] }, warm.response, warm.token);
        memento.clear();
        await global.__handler({ prompt: "explain the auth flow [[script:ja-chatty]]" }, {}, ja.response, ja.token);
        settings.idleTimeoutMs = 4000;
        memento.clear();
        await global.__handler({ prompt: "a slow run that goes quiet [[script:ja-slow]]" }, {}, jaSlow.response, jaSlow.token);
    });
    add(`JA the scripted run reached chat: its reads and its answer (${ja.progress.length} progress lines)`,
        /Done\./.test(ja.chatMarkdown.join("")) && ja.progress.some((p) => p.includes("src/f0.ts")));
    add("JA 40 reasoning deltas do not become 40 chat steps", ja.progress.length <= 12);
    add(
        "JA every tool step still reaches the progress line",
        [0, 7, 14, 21, 28, 35].every((i) => ja.progress.some((p) => p.includes(`src/f${i}.ts`)))
    );
    add("JA the elapsed ticker still moves on a slow run", new Set(jaSlow.progress).size >= 2);
    add(
        "JA the ticker still reports elapsed against the cap",
        jaSlow.progress.some((p) => /\d+s \/ \d+s/.test(p))
    );
    settings.progressHeartbeatMs = 0;
    settings.idleTimeoutMs = 0;
    settings.executable = happy;

    // JB: cross-session leakage on the shared SSE stream. runOpenCodeServer
    // subscribes to /global/event — every session, every workspace, every window —
    // and ensureServer deliberately adopts a server another window started. The
    // old filter was `if (sid && sessionId && sid !== sessionId) return`, so an
    // event with no extractable id failed OPEN and was streamed into this reply.
    const jbMine = "ses_jb_mine";
    let jbSse;
    let jbHealthGets = 0;
    const jbServer = http.createServer((req, res) => {
        const url = req.url || "";
        if (url.startsWith("/global/health")) {
            jbHealthGets += 1;
            res.writeHead(200, { "content-type": "application/json" });
            return res.end(JSON.stringify({ healthy: true, version: "1.18.34" }));
        }
        if (url.startsWith("/global/event")) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            jbSse = res;
            return;
        }
        if (req.method === "POST" && /\/session\/[^/]+\/message/.test(url)) {
            const send = (o) => jbSse && jbSse.write(`data: ${JSON.stringify(o)}\n\n`);
            setTimeout(() => {
                // (1) another session's text, shaped the way message.part.updated
                //     arrives but with no session id anywhere on it.
                send({
                    type: "message.part.updated",
                    properties: { part: { type: "text", id: "prt_other", text: "LEAKED-FOREIGN-TEXT. " } }
                });
                // (2) my own text, attributed the way OpenCode actually sends it:
                //     the envelope's info.id is the MESSAGE id, not a session id.
                //     Probing info.id before info.sessionID made this look like a
                //     foreign event and dropped it.
                send({
                    type: "message.part.updated",
                    properties: {
                        info: { id: "msg_jb", sessionID: jbMine, role: "assistant" },
                        part: { type: "text", id: "prt_mine", sessionID: jbMine, text: "OWN-SESSION-TEXT." }
                    }
                });
            }, 40);
            setTimeout(() => {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                    JSON.stringify({
                        info: {
                            sessionID: jbMine,
                            cost: 0.001,
                            tokens: { input: 1, output: 1, total: 2, reasoning: 0, cache: { read: 0, write: 0 } }
                        },
                        parts: []
                    })
                );
            }, 300);
            return;
        }
        if (req.method === "POST" && url.startsWith("/session")) {
            res.writeHead(200, { "content-type": "application/json" });
            return res.end(JSON.stringify({ id: jbMine }));
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
    });
    await new Promise((r) => jbServer.listen(0, "127.0.0.1", r));
    settings.transport = "server";
    settings.serverPort = jbServer.address().port;
    memento.clear();
    const jb = stream();
    logLines.length = 0;
    await global.__handler({ prompt: "what does this repo do" }, {}, jb.response, jb.token);
    const jbLog = logLines.join("\n");
    const chatJB = jb.chatMarkdown.join("");
    settings.transport = "cli";
    settings.serverPort = 4096;
    if (jbSse) {
        jbSse.end();
    }
    await new Promise((r) => jbServer.close(r));

    add("JB an unattributable text part never reaches the reply", !chatJB.includes("LEAKED-FOREIGN-TEXT"));
    // v180 S3/S0: the server turn health-checks its server ONCE (v179: twice —
    // chat.ts warmServer, then runs.ts ensureServer) and logs its pre-run cost.
    add(`FW a server turn health-checks the server once (saw ${jbHealthGets})`, jbHealthGets === 1);
    add("FW the turn logs its pre-run timings", /pre-run: server \d+ms/.test(jbLog));
    add(
        "JB a part whose envelope carries the MESSAGE id is still attributed here",
        chatJB.includes("OWN-SESSION-TEXT")
    );

// JD: the SSE subscription is shared per server and refcounted. connectSse was
    // called once per run, so every concurrent chat opened its own socket to the
    // same server-wide stream and JSON-parsed every frame for every session.
    // Count the /global/event requests that actually crossed the socket: two
    // concurrent server-transport runs must share one. A returned object nobody
    // counted proves nothing.
    let jdSse;
    let jdEventRequests = 0;
    let jdNextId = 0;
    const jdServer = http.createServer((req, res) => {
        const url = req.url || "";
        if (url.startsWith("/global/health")) {
            res.writeHead(200, { "content-type": "application/json" });
            return res.end(JSON.stringify({ healthy: true, version: "1.18.34" }));
        }
        if (url.startsWith("/global/event")) {
            jdEventRequests += 1;
            res.writeHead(200, { "content-type": "text/event-stream" });
            jdSse = res;
            return;
        }
        const jdMsg = /\/session\/([^/]+)\/message/.exec(url);
        if (req.method === "POST" && jdMsg) {
            const sid = jdMsg[1];
            setTimeout(() => {
                jdSse &&
                    jdSse.write(
                        `data: ${JSON.stringify({
                            type: "message.part.updated",
                            properties: { part: { type: "text", id: "prt_" + sid, sessionID: sid, text: "SHARED-STREAM-TEXT-" + sid + "." } }
                        })}\n\n`
                    );
            }, 40);
            setTimeout(() => {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                    JSON.stringify({
                        info: {
                            sessionID: sid,
                            cost: 0.001,
                            tokens: { input: 1, output: 1, total: 2, reasoning: 0, cache: { read: 0, write: 0 } }
                        },
                        parts: []
                    })
                );
            }, 300);
            return;
        }
        if (req.method === "POST" && url.startsWith("/session")) {
            jdNextId += 1;
            res.writeHead(200, { "content-type": "application/json" });
            return res.end(JSON.stringify({ id: "ses_jd_" + jdNextId }));
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
    });
    await new Promise((r) => jdServer.listen(0, "127.0.0.1", r));
    settings.transport = "server";
    settings.serverPort = jdServer.address().port;
    memento.clear();
    // Two runs at once, so the second connectSse must JOIN the first run's socket
    // rather than open a second one to the same server-wide stream.
    const jdRun = async (tag) => {
        const s = stream();
        await global.__handler({ prompt: tag }, {}, s.response, s.token);
        return s;
    };
    const [jd1, jd2] = await Promise.all([jdRun("a run that shares"), jdRun("a second sharing run")]);
    settings.transport = "cli";
    settings.serverPort = 4096;
    if (jdSse) {
        jdSse.end();
    }
    if (jdServer.closeAllConnections) {
        jdServer.closeAllConnections();
    }
    await new Promise((r) => jdServer.close(r));

    add("JD two concurrent runs share one /global/event socket", jdEventRequests === 1);
    const jdBoth = jd1.chatMarkdown.join("") + " " + jd2.chatMarkdown.join("");
    add("JD both runs' text crosses the one shared socket", jdBoth.includes("SHARED-STREAM-TEXT-ses_jd_1") && jdBoth.includes("SHARED-STREAM-TEXT-ses_jd_2"));
    add(
        "JD the shared stream is demultiplexed per run",
        !(jd1.chatMarkdown.join("").includes("SHARED-STREAM-TEXT-ses_jd_1") && jd1.chatMarkdown.join("").includes("SHARED-STREAM-TEXT-ses_jd_2")) &&
        !(jd2.chatMarkdown.join("").includes("SHARED-STREAM-TEXT-ses_jd_1") && jd2.chatMarkdown.join("").includes("SHARED-STREAM-TEXT-ses_jd_2"))
    );

    // JC: the P1 correctness items.

    // A dead "Repository" link renders for everyone who sees the listing.
    // Measured: fetching the URL this shipped with did not 404 — it redirected to
    // "Single sign-on to <employer>", so the link both failed and advertised the
    // employer. Absent is honest; dead is not.
    const PUBLIC_REPO = /^https:\/\/(github\.com|gitlab\.com|bitbucket\.org)\//i;
    const jcLinks = ["repository", "homepage", "bugs"]
        .map((f) => (typeof gcPkg[f] === "string" ? gcPkg[f] : gcPkg[f] && gcPkg[f].url))
        .filter(Boolean);
    add("JC package.json links are omitted or on a public host", jcLinks.every((u) => PUBLIC_REPO.test(u)));

    // A handoff continues the SAME session, so the task is already in its context.
    // Re-sending it duplicated the whole prompt — attachment preamble included —
    // and paid input tokens for it twice on a turn already billed twice.
    const talkThenStall = writeFake(
        "fake-talk-stall.js",
        [{ type: "text", sessionID: "ses_ho", part: { text: "Partial answer so far." } }],
        "setTimeout(() => {}, 60000);\n"
    );
    settings.executable = talkThenStall;
    settings.timeoutMs = 1200;
    settings.model = "acme/first";
    settings.fallbackModels = ["acme/second"];
    memento.clear();
    const jcHandoff = stream();
    await global.__handler({ prompt: "UNIQUE-TASK-TEXT-162 explain it" }, {}, jcHandoff.response, jcHandoff.token);
    // Both attempts run the same fake, so the file holds attempt 2's argv.
    const jcArgv = lastArgv("fake-talk-stall.js").join(" ");
    add("JC the handoff does not re-send the task into a session that has it", !jcArgv.includes("UNIQUE-TASK-TEXT-162"));
    add("JC the handoff still tells the model to continue", jcArgv.includes(P.CONTINUE) && !jcArgv.includes("{tail}"));

    // The exception: an attempt that produced nothing may not have left anything
    // in context to continue from, so that one still carries the task.
    const silentStall = writeFake("fake-silent-stall.js", [], "setTimeout(() => {}, 60000);\n");
    settings.executable = silentStall;
    memento.clear();
    const jcEmpty = stream();
    await global.__handler({ prompt: "UNIQUE-EMPTY-TEXT-162 explain it" }, {}, jcEmpty.response, jcEmpty.token);
    const jcEmptyArgv = lastArgv("fake-silent-stall.js").join(" ");
    add("JC a handoff after zero output still carries the task", jcEmptyArgv.includes("UNIQUE-EMPTY-TEXT-162"));

    settings.model = "";
    settings.fallbackModels = [];
    settings.timeoutMs = 30000;
    settings.executable = happy;

    // Since v160 the success metadata IS the thread's persistent state: VS Code
    // replays it in ChatContext.history on every later turn, forever. `prompt` was
    // never read by threadSession or buildFollowups, so it was the user's raw text
    // sitting in chat storage and re-serialised on every replay.
    memento.clear();
    const jcMeta = stream();
    const jcResult = await global.__handler(
        { prompt: "a plain successful turn" },
        {},
        jcMeta.response,
        jcMeta.token
    );
    add("JC success-path metadata carries no raw prompt", !("prompt" in (jcResult?.metadata ?? {})));
    add("JC success-path metadata still carries the session id", Boolean(jcResult?.metadata?.sessionId));

    const jeFake = writeFake("fake-je.js", [
        { type: "text", sessionID: "ses_je", part: { text: "JE answer." } },
        {
            type: "step_finish",
            sessionID: "ses_je",
            part: { reason: "stop", cost: 0.001, tokens: { input: 1, output: 1, reasoning: 0, total: 2, cache: { read: 0, write: 0 } } }
        }
    ]);
    settings.executable = jeFake;
    memento.clear();
    const je1 = stream();
    await global.__handler({ prompt: "first turn of the sidecar" }, {}, je1.response, je1.token);
    const jeStore = path.join(work, "sessions", "ses_je.turns.json");
    add("JE no turn sidecar is written", !fs.existsSync(jeStore));
    settings.executable = happy;

    // JF: the two runners must reduce the same event stream to the same steps.
    // The CLI path deduped with `steps.find(s => s.tool === tool && s.detail ===
    // detail)` — a linear scan per event that also merged two genuine
    // `read src/login.ts` calls into a single step, fusing their timings and byte
    // counts. The server path already keyed on part.id. Same stream, same records.
    // The step count is read from the run's metrics line in the debug log.
    const jfSteps = (from) => {
        const m = [...logLines.slice(from).join("\n").matchAll(/ metrics first byte: .*? · steps: (\d+) /g)].pop();
        return m ? Number(m[1]) : -1;
    };
    const jfEvents = [
        { type: "tool_use", sessionID: "ses_dup", part: { id: "prt_a", tool: "read", state: { input: { filePath: "src/login.ts" }, output: "first call", time: { start: 0, end: 5 } } } },
        { type: "tool_use", sessionID: "ses_dup", part: { id: "prt_b", tool: "read", state: { input: { filePath: "src/login.ts" }, output: "second call", time: { start: 0, end: 9 } } } },
        { type: "text", sessionID: "ses_dup", part: { text: "Read it twice." } }
    ];
    settings.executable = writeFake("fake-dup.js", jfEvents);
    memento.clear();
    const jfCli = stream();
    const jfCliFrom = logLines.length;
    await global.__handler({ prompt: "read the same file twice" }, {}, jfCli.response, jfCli.token);
    const jfCliSteps = jfSteps(jfCliFrom);
    add("JF two distinct calls to the same file stay two steps", jfCliSteps === 2);
    // Without a part id the key falls back to tool + input: two files, two steps.
    const jfBare = [
        { type: "tool_use", sessionID: "ses_dup", part: { tool: "read", state: { input: { filePath: "src/login.ts" }, output: "a", time: { start: 0, end: 5 } } } },
        { type: "tool_use", sessionID: "ses_dup", part: { tool: "read", state: { input: { filePath: "src/cart.ts" }, output: "b", time: { start: 0, end: 9 } } } },
        { type: "text", sessionID: "ses_dup", part: { text: "Read both." } }
    ];
    settings.executable = writeFake("fake-bare-steps.js", jfBare);
    memento.clear();
    const jfB = stream();
    const jfBFrom = logLines.length;
    await global.__handler({ prompt: "read two files" }, {}, jfB.response, jfB.token);
    add("JF id-less tool parts are keyed by tool and input: two files stay two steps", jfSteps(jfBFrom) === 2);

    let jfSse;
    let jfServed = jfEvents;
    const jfOrder = [];
    const jfServer = http.createServer((req, res) => {
        const url = req.url || "";
        if (url.startsWith("/global/health")) {
            res.writeHead(200, { "content-type": "application/json" });
            return res.end(JSON.stringify({ healthy: true, version: "1.18.34" }));
        }
        if (url.startsWith("/global/event")) {
            jfOrder.push("subscribe");
            res.writeHead(200, { "content-type": "text/event-stream" });
            jfSse = res;
            return;
        }
        if (req.method === "POST" && /\/session\/[^/]+\/message/.test(url)) {
            jfOrder.push("post");
            setTimeout(() => {
                for (const ev of jfServed) {
                    jfSse &&
                        jfSse.write(
                            `data: ${JSON.stringify({
                                type: "message.part.updated",
                                properties: { part: { ...ev.part, type: ev.type === "text" ? "text" : "tool", sessionID: "ses_dup_srv" } }
                            })}\n\n`
                        );
                }
            }, 40);
            setTimeout(() => {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ info: { sessionID: "ses_dup_srv", cost: 0.001, tokens: { input: 1, output: 1, total: 2, reasoning: 0, cache: { read: 0, write: 0 } } }, parts: [] }));
            }, 300);
            return;
        }
        if (req.method === "POST" && url.startsWith("/session")) {
            res.writeHead(200, { "content-type": "application/json" });
            return res.end(JSON.stringify({ id: "ses_dup_srv" }));
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
    });
    await new Promise((r) => jfServer.listen(0, "127.0.0.1", r));
    settings.transport = "server";
    settings.serverPort = jfServer.address().port;
    memento.clear();
    const jfSrv = stream();
    const jfSrvFrom = logLines.length;
    await global.__handler({ prompt: "read the same file twice" }, {}, jfSrv.response, jfSrv.token);
    const jfSrvSteps = jfSteps(jfSrvFrom);
    jfServed = jfBare;
    memento.clear();
    const jfSrvB = stream();
    const jfSrvBFrom = logLines.length;
    await global.__handler({ prompt: "read two files" }, {}, jfSrvB.response, jfSrvB.token);
    const jfSrvBSteps = jfSteps(jfSrvBFrom);
    settings.transport = "cli";
    settings.serverPort = 4096;
    if (jfSse) {
        jfSse.end();
    }
    if (jfServer.closeAllConnections) {
        jfServer.closeAllConnections();
    }
    await new Promise((r) => jfServer.close(r));

    add("JF the server transport reduces the same stream the same way", jfSrvSteps === jfCliSteps);
    add("JF …and id-less parts the same way: two files, two steps", jfSrvBSteps === 2);
    // Invariant, not a timing assertion: the subscription must reach the server
    // before the prompt does, or the first events of a run are posted into a
    // stream nobody is listening to yet.
    add("JF the subscription attaches before the prompt is posted", jfOrder.indexOf("subscribe") === 0 && jfOrder.includes("post"));
    settings.executable = happy;

    // JG: v162 replaced a fixed `await delay(80)` before every server POST with
    // the SSE "connected" signal, keeping the 80ms only as a bound. The bound is
    // the load-bearing half: a server that accepts the subscription socket and
    // never answers it must not hold the turn. Measured by widening the bound to
    // 80000ms — every server-transport group in this file then waits the full cap
    // instead of 80ms and the suite runs past 300s without finishing, so the cost
    // is cumulative across runs, not confined to the one broken server. Raced
    // against a timeout so the regression surfaces as a RED CHECK, not a stall.
    let jgHeld;
    const jgServer = http.createServer((req, res) => {
        const url = req.url || "";
        if (url.startsWith("/global/health")) {
            res.writeHead(200, { "content-type": "application/json" });
            return res.end(JSON.stringify({ healthy: true, version: "1.18.34" }));
        }
        if (url.startsWith("/global/event")) {
            // Accepted and never answered: no headers, no body, no close.
            jgHeld = res;
            return;
        }
        if (req.method === "POST" && /\/session\/[^/]+\/message/.test(url)) {
            res.writeHead(200, { "content-type": "application/json" });
            return res.end(
                JSON.stringify({
                    info: { sessionID: "ses_jg", cost: 0.001, tokens: { input: 1, output: 1, total: 2, reasoning: 0, cache: { read: 0, write: 0 } } },
                    parts: [{ type: "text", id: "prt_jg", sessionID: "ses_jg", text: "FALLBACK-ANSWER." }]
                })
            );
        }
        if (req.method === "POST" && url.startsWith("/session")) {
            res.writeHead(200, { "content-type": "application/json" });
            return res.end(JSON.stringify({ id: "ses_jg" }));
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
    });
    await new Promise((r) => jgServer.listen(0, "127.0.0.1", r));
    settings.transport = "server";
    settings.serverPort = jgServer.address().port;
    memento.clear();
    const jg = stream();
    const jgOutcome = await Promise.race([
        global.__handler({ prompt: "a server whose event stream never answers" }, {}, jg.response, jg.token).then(
            () => "answered"
        ),
        new Promise((r) => {
            const t = setTimeout(() => r("hung"), 15000);
            t.unref?.();
        })
    ]);
    settings.transport = "cli";
    settings.serverPort = 4096;
    if (jgHeld) {
        jgHeld.destroy();
    }
    // Under a removed bound the turn never finishes, so it never releases its SSE
    // subscription, which reconnects on a 1.5s backoff into the server being shut
    // down — close() then never resolves and the suite deadlocks instead of
    // reporting. Bound the teardown too, for the same reason the run is bounded.
    if (jgServer.closeAllConnections) {
        jgServer.closeAllConnections();
    }
    await Promise.race([
        new Promise((r) => jgServer.close(r)),
        new Promise((r) => {
            const t = setTimeout(r, 3000);
            t.unref?.();
        })
    ]);
    if (jgServer.closeAllConnections) {
        jgServer.closeAllConnections();
    }

    add("JG a subscription that never connects does not stall the turn", jgOutcome === "answered");
    add("JG the turn still answers from the POST response", jg.chatMarkdown.join("").includes("FALLBACK-ANSWER"));

    // JH: the output channel keeps everything it is given for the window's whole
    // lifetime, and runOpenCode logged one line per reasoning and per text delta —
    // so a window accumulated the entire token stream of every run it had ever
    // done. Gated behind debugLog; step, error and metrics lines stay unconditional
    // because those are what a bug report actually needs.
    settings.executable = happy;
    settings.debugLog = false;
    memento.clear();
    logLines.length = 0;
    const jhOff = stream();
    await global.__handler({ prompt: "a normal turn with debug logging off" }, {}, jhOff.response, jhOff.token);
    const jhQuiet = logLines.join("\n");

    settings.debugLog = true;
    memento.clear();
    logLines.length = 0;
    const jhOn = stream();
    await global.__handler({ prompt: "a normal turn with debug logging on" }, {}, jhOn.response, jhOn.token);
    const jhLoud = logLines.join("\n");
    settings.debugLog = false;

    add("JH per-delta reasoning is kept out of the channel by default", !jhQuiet.includes(M.thought));
    add("JH per-delta text is kept out of the channel by default", !jhQuiet.includes(M.text));
    add("JH debugLog:true still yields the deltas when asked for", jhLoud.includes(M.thought) || jhLoud.includes(M.text));
    add("JH tool steps are logged either way", jhQuiet.includes("grep") && jhLoud.includes("grep"));
    // Red on Windows CI only, intermittently (2f46aa2, f6d6634): name what the quiet
    // turn logged that the loud one did not, stamps and the prompt's last word aside.
    const jhKey = (l) => l.replace(/^\[\d\d:\d\d:\d\d\] /, "").replace(/\d\d:\d\d:\d\d/, "").replace(/logging (off|on)/, "logging");
    const jhLoudKeys = new Set(jhLoud.split("\n").map(jhKey));
    const jhOnlyQuiet = jhQuiet.split("\n").filter((l) => !jhLoudKeys.has(jhKey(l)));
    add(`JH turning the deltas off makes the channel strictly smaller${jhQuiet.length < jhLoud.length ? "" : ` (${jhQuiet.length} vs ${jhLoud.length} chars; only in the quiet turn: ${JSON.stringify(jhOnlyQuiet).slice(0, 1200)})`}`, jhQuiet.length < jhLoud.length);

    // KA: v167 — the wall clock no longer blocks a long task, and captured
    // output is no longer clipped.
    //
    // The blocker was one line: `if (now - started >= options.timeoutMs)`, with
    // timeoutMs defaulting to 180s. A run that was still streaming tool calls
    // got killed for taking too long, which is the one thing a streaming run
    // proves it is not. The idle cap already distinguished hung from slow.
    settings.timeoutMs = 0;
    settings.idleTimeoutMs = 0;
    settings.progressHeartbeatMs = 1000;
    const kaLong = writeFake(
        "fake-ka-long.js",
        [{ type: "text", sessionID: "ses_ka", part: { text: "a reply that arrives after a while" } }],
        "setTimeout(() => {}, 2500);\n"
    );
    settings.executable = kaLong;
    memento.clear();
    const kaStarted = Date.now();
    const ka = stream();
    await global.__handler({ prompt: "a run that outlives the old 180s shape" }, {}, ka.response, ka.token);
    const kaElapsed = Date.now() - kaStarted;
    add("KA a run with no wall-clock cap is not killed", /a reply that arrives after a while/.test(ka.chatMarkdown.join("")));
    add("KA it really did run past the first tick", kaElapsed >= 2000);
    add(
        "KA the progress line drops the cap readout when there is none",
        ka.progress.length === 0 || ka.progress.every((p) => !/\d+s \/ \d+s/.test(p))
    );
    settings.progressHeartbeatMs = 0;

    // A positive timeoutMs still caps, exactly as before — this is opt-in, not
    // a removal of the capability.
    settings.timeoutMs = 1200;
    settings.executable = writeFake("fake-ka-hang.js", [], "setTimeout(() => {}, 60000);\n");
    memento.clear();
    const kaCap = stream();
    const kaCapStarted = Date.now();
    await global.__handler({ prompt: "a hung run under an explicit wall clock" }, {}, kaCap.response, kaCap.token);
    add("KA an explicit wall clock still stops a run", Date.now() - kaCapStarted < 8000);
    add(
        "KA the cap message names the cap and the way out",
        /wall-clock cap/.test(kaCap.chatMarkdown.join("")) && /timeoutMs. to 0/.test(kaCap.chatMarkdown.join(""))
    );
    settings.timeoutMs = 30000;

    // Output caps. stderr was kept as a 4 KB TAIL, which dropped the head of a
    // trace — the part naming the cause. metrics.error was cut at 400 chars,
    // which lands mid-stack.
    const kaBigLine = "E".repeat(9000);
    settings.executable = writeFake(
        "fake-ka-stderr.js",
        [],
        `process.stderr.write(${JSON.stringify("HEAD-MARKER " + kaBigLine + " TAIL-MARKER\n")});\n`
    );
    memento.clear();
    const kaErr = stream();
    await global.__handler({ prompt: "a run that only writes to stderr" }, {}, kaErr.response, kaErr.token);
    const kaLog = logLines.join("\n");
    add("KA stderr keeps its head, not just a 4 KB tail", kaLog.includes("HEAD-MARKER"));

    const kaLongErr = "X".repeat(1200);
    settings.executable = writeFake("fake-ka-err.js", [
        { type: "session.error", sessionID: "ses_kae", error: { message: `boom ${kaLongErr} END-MARKER` } }
    ]);
    memento.clear();
    const kaE = stream();
    await global.__handler({ prompt: "a run whose error is longer than 400 chars" }, {}, kaE.response, kaE.token);
    add("KA a long error is not cut at 400 chars", /END-MARKER/.test(kaE.chatMarkdown.join("") + logLines.join("\n")));
    settings.executable = happy;
    settings.timeoutMs = 30000;

    // LB (v169): context-aware follow-up chips. Keyed on the turn's metadata, so
    // a host can render next steps; chips must not offer dead ends. `/new` and
    // `/help` answer themselves, so they offer nothing.
const lbProvider = (global.__participant || {}).followupProvider;
    add(
        "LB the participant exposes a followupProvider",
        !!lbProvider && typeof lbProvider.provideFollowups === "function"
    );
    if (lbProvider) {
        const lbToken = { isCancellationRequested: false };
        add(
            "LB /new and /help offer no followups",
            lbProvider.provideFollowups({ metadata: { kind: "new" } }, {}, lbToken).length === 0 &&
                lbProvider.provideFollowups({ metadata: { kind: "help" } }, {}, lbToken).length === 0
        );
        // v183: a finished turn offers only what ITS answer points at, else
        // nothing (Grok-style: natural, or absent). v173–v182 always added
        // Continue + New session; after a finished answer, "Continue from where
        // you stopped" asked the agent to resume work that had not stopped.
        const lbCompleted = lbProvider.provideFollowups(
            { metadata: { kind: "dev", agent: "dev", sessionId: "ses_lb", turns: 1 } },
            {},
            lbToken
        );
        add("LB a finished turn with nothing to point at offers no chips", Array.isArray(lbCompleted) && lbCompleted.length === 0);
        add("LB a fresh finished turn offers no chips either", lbProvider.provideFollowups({ metadata: { kind: "dev" } }, {}, lbToken).length === 0);
        // /parallel lanes ran in isolated sessions that are already closed.
        const lbPar = lbProvider.provideFollowups({ metadata: { kind: "parallel", lanes: 2 } }, {}, lbToken);
        add("LB a parallel turn offers no chips", lbPar.length === 0);
        const lbFailed = lbProvider.provideFollowups(
            { metadata: { kind: "dev", sessionId: "ses_lb", turns: 1, timedOut: true } },
            {},
            lbToken
        );
        add("LB a timed-out turn offers a Retry chip", lbFailed.some((f) => f.label === L.RETRY && typeof f.prompt === "string" && f.prompt.length > 0));
        const lbFailedPrompts = lbFailed.map((f) => f.prompt);
        add(
            "LB a failed turn's Retry and Continue are not the same prompt",
            lbFailed.length === 2 && new Set(lbFailedPrompts).size === lbFailedPrompts.length
        );
        add("LB at most three chips are ever offered", lbFailed.length <= 3);
        const lbNet = lbProvider.provideFollowups(
            { metadata: { kind: "dev", agent: "dev", error: "spawn opencode ENOENT", prompt: "fix it" } },
            {},
            lbToken
        );
        add(
            "LB an unreachable OpenCode offers Retry + Check the connection, not Pick up",
            lbNet.some((f) => f.label === L.PING) && !lbNet.some((f) => f.label === L.CONTINUE)
        );
        const lbCancel = lbProvider.provideFollowups({ metadata: { kind: "plan", agent: "plan", sessionId: "ses_lb", turns: 2, cancelled: true } }, {}, lbToken);
        add("LB a cancelled turn offers exactly Pick up", lbCancel.length === 1 && lbCancel[0].label === L.CONTINUE);
        const lbClarify = lbProvider.provideFollowups(
            { metadata: { kind: "clarify", prompt: "hi" } },
            {},
            lbToken
        );
        add(
            "LB a clarified turn offers to run it anyway",
            lbClarify.some((f) => f.label === L.RUN_ANYWAY && f.prompt === "hi")
        );

        // v176 LC: under a dev turn every "keep going" chip keeps /dev, or a
        // click demotes the session to the read-only plan agent.
        const lcDev = lbProvider.provideFollowups(
            { metadata: { kind: "dev", agent: "dev", sessionId: "ses_lc", turns: 1, timedOut: true } },
            {},
            lbToken
        );
        add("LC a dev turn's Pick-up chip stays on /dev", lcDev.some((f) => f.label === L.CONTINUE && f.command === "dev"));
        const lcAll = [...lcDev, ...lbFailed, ...lbNet, ...lbCancel, ...lbClarify];
        add("LC no chip carries a /command in its text", lcAll.length >= 7 && lcAll.every((f) => !/^\//.test(f.prompt)));
        add("LC every chip names its command", lcAll.every((f) => typeof f.command === "string" && f.command.length > 0));
        const lcDevFailed = lbProvider.provideFollowups(
            { metadata: { kind: "dev", agent: "dev", sessionId: "ses_lc", turns: 2, error: "boom" } },
            {},
            lbToken
        );
        add(
            "LC a failed dev turn's Retry and Pick-up chips stay on /dev",
            lcDevFailed.length === 2 && lcDevFailed.every((f) => f.command === "dev")
        );
        add("LC a plan turn's Pick-up chip stays on plan", lbCancel.some((f) => f.label === L.CONTINUE && f.command === "plan"));

        // ==================== 0.0.199 ====================
        // AC: the two outcome chips of a finished /parallel turn. The lane
        // answers stay in memory behind an id the metadata carries — never the
        // answers themselves — so a window reload loses them and the merge turn
        // must say so and run nothing. A lane that never ran is never retried.
        const acChips = (extra) => lbProvider.provideFollowups({ metadata: { kind: "parallel", lanes: 3, ...extra } }, {}, lbToken);
        const acLabels = (extra) => acChips(extra).map((f) => f.label);
        const acLanes = [
            { task: "review auth", model: "acme/tundra", answer: "Auth looks fine.", timedOut: false, ran: true },
            { task: "read the logs", model: "acme/oasis", answer: "", error: "boom", timedOut: false, ran: true },
            { task: "list unused deps", model: "acme/zzz", answer: "", error: "no model matches `zzz`", timedOut: false, ran: false }
        ];
        ext.__test.rememberLanes("Lac00001", acLanes);
        const acRun = { laneRunId: "Lac00001", laneAnswers: 2, laneRetries: 1 };

        add("AC two answered lanes offer Merge lanes", acLabels({ ...acRun, laneRetries: 0 }).includes(L.MERGE_LANES));
        add("AC one answered lane offers no Merge lanes chip", !acLabels({ ...acRun, laneAnswers: 1 }).includes(L.MERGE_LANES));
        const acMerge = acChips(acRun).find((f) => f.label === L.MERGE_LANES);
        add("AC the merge chip runs as a plan turn in this chat's own session", !!acMerge && acMerge.command === "plan");
        add(
            "AC the merge chip carries the run id, never a lane answer",
            !!acMerge && acMerge.prompt.includes("Lac00001") && !/Auth looks fine/.test(acMerge.prompt) && !/\{run\}/.test(acMerge.prompt)
        );

        // Retry: only lanes that RAN and failed. The unresolved model never ran.
        const acRetry = acChips(acRun).find((f) => f.label === L.RETRY_LANES);
        add("AC a lane that ran and failed offers Retry lanes", !!acRetry);
        add("AC no failed lane, no Retry chip", !acLabels({ ...acRun, laneRetries: 0 }).includes(L.RETRY_LANES));
        add(
            "AC the retry chip resends only the failed lane, and never the one whose model did not resolve",
            !!acRetry && /read the logs/.test(acRetry.prompt) && !/review auth/.test(acRetry.prompt) && !/list unused deps/.test(acRetry.prompt)
        );
        add(
            "AC one failed lane retries as a single turn, not a one-lane /parallel",
            !!acRetry && acRetry.command !== "parallel" && !acRetry.prompt.includes("---") && /model:acme\/oasis/.test(acRetry.prompt)
        );
        ext.__test.rememberLanes("Lac00002", [
            { task: "a", model: "acme/tundra", answer: "", error: "boom", timedOut: false, ran: true },
            { task: "b", model: "acme/oasis", answer: "", timedOut: true, ran: true }
        ]);
        const acTwo = acChips({ laneRunId: "Lac00002", laneAnswers: 0, laneRetries: 2 }).find((f) => f.label === L.RETRY_LANES);
        add(
            "AC two failed lanes retry as a /parallel turn, each with its m: prefix",
            !!acTwo && acTwo.command === "parallel" && acTwo.prompt.split("\n---\n").length === 2 && /m:acme\/tundra a/.test(acTwo.prompt) && /m:acme\/oasis b/.test(acTwo.prompt)
        );

        // The turns that must get NO chip — the half that keeps this honest.
        add("AC a parallel turn with no run id offers neither chip", acChips({ laneAnswers: 3, laneRetries: 2 }).length === 0);
        add("AC a cancelled parallel turn offers neither chip", acChips({ ...acRun, cancelled: true }).length === 0);
        add(
            "AC a parallel turn that ran no lanes still offers only Compose…",
            lbProvider.provideFollowups({ metadata: { kind: "parallel", lanesMissing: true, ...acRun } }, {}, lbToken).map((f) => f.label).join("|") === L.COMPOSE
        );
        add(
            "AC a composed turn still offers only Run lanes",
            lbProvider.provideFollowups({ metadata: { kind: "composed", composedLanes: "a\n---\nb" } }, {}, lbToken).map((f) => f.label).join("|") === L.RUN_LANES
        );

        // The store is bounded like followupStore, and a window reload empties it.
        for (let i = 0; i < ext.__test.LANE_STORE_CAP + 1; i += 1) {
            ext.__test.rememberLanes(`Lcap${i}`, acLanes);
        }
        add("AC the lane store evicts oldest-first at its cap", !ext.__test.recallLanes("Lcap0") && !!ext.__test.recallLanes(`Lcap${ext.__test.LANE_STORE_CAP}`));
        add("AC a stored answer is capped, not kept whole", ext.__test.recallLanes("Lcap1")[0].answer.length <= ext.__test.LANE_ANSWER_CAP);

        // A window reload empties the store; the chip's prompt outlives it in the
        // chat history. Clicking it must cost nothing: no spawn, no model call.
        const acGoneExe = settings.executable;
        settings.executable = writeFake("fake-ac-gone.js", [{ type: "text", sessionID: "ses_ac", part: { text: "this must not run" } }]);
        fs.rmSync(path.join(work, "fake-ac-gone.js.argv"), { force: true });
        const acGone = stream();
        const acGoneRes = await global.__handler({ prompt: acMerge ? acMerge.prompt : "merge run Lac00001", command: "plan" }, {}, acGone.response, acGone.token);
        settings.executable = acGoneExe;
        add(
            "AC after a reload the merge turn says the lanes are gone and runs nothing",
            acGoneRes.metadata.kind === "idle" &&
                !fs.existsSync(path.join(work, "fake-ac-gone.js.argv")) &&
                acGone.chatMarkdown.join("").includes(P.LANES_GONE)
        );
        add("AC …and that turn offers no chips of its own", lbProvider.provideFollowups({ metadata: acGoneRes.metadata }, {}, lbToken).length === 0);

        // LD: answer-aware chips, now phrased naturally and naming what they act on.
        const sf = ext.__test.suggestFollowups;
        const ldRec = sf({
            agent: "plan",
            answer: "## 1) Move x\n## 2) Rewrite y\n\nKeep the rules or match site? My recommendation: **match site exactly**.",
            steps: []
        });
        add("LD a closing recommendation becomes a one-click dev handoff", ldRec.some((f) => f.label === NL("recommend") && f.command === "dev"));
        add("LD a numbered plan offers its step 1, named", ldRec.some((f) => f.label === NL("step1", { item: "Move x" }) && f.command === "dev"));
        const ldRefusal = sf({ agent: "dev", answer: "We're in plan mode — I can't execute edits yet.", steps: [] });
        add("LD a dev turn that refused as plan offers to apply now", ldRefusal.some((f) => f.label === NL("applyNow") && f.command === "dev"));
        const ldEdited = sf({ agent: "dev", answer: "Done.", steps: [{ tool: "edit", detail: "a.ts" }] });
        add(
            "LD a dev turn that edited one file offers to review THAT file in dev (0.0.251: review and fix), and tests",
            ldEdited.some((f) => f.label === NL("review1", { file: "a.ts" }) && f.command === "dev" && /fix what you find/.test(f.prompt)) &&
                ldEdited.some((f) => f.label === NL("tests") && f.command === "dev")
        );
        add("LD a plain answer adds no chips", sf({ agent: "plan", answer: "The cache lives in core.ts.", steps: [] }).length === 0);

        // LE: the thought line shows where the reasoning got to, not its opening
        // restatement of the prompt.
        const tl = ext.__test.thoughtLine;
        const leLine = tl("The user said continue and finish. The system reminder says plan mode. I should check hooks.json before moving files.");
        add("LE the thought line skips the prompt restatement", !/^The user/.test(leLine) && /hooks\.json/.test(leLine));
        // LF: Copilot Chat appends a NEW line per progress() call. The v175
        // ticker printed 24 lines for a 60s silent cold start (1/s for 15s, then
        // 1/5s); the milestone ticker must stay at 1 + milestones reached.
        let lfLines = 1;
        for (let due = ext.__test.nextMilestone(0); due <= 60; due = ext.__test.nextMilestone(due)) lfLines++;
        add("LF a 60s silent run renders at most 5 progress lines", lfLines <= 5);
        add("LE the thought line strips markdown", tl("**Checking** `opencode.json` now.") === "Checking opencode.json now.");
    }

    // LT (v177): long runs on an attached server session.
    //
    // Field log 2026-09-23: an MCP call made an attached run silent on stdout;
    // the idle cap killed the CLIENT, the server kept running, and each handoff
    // queued behind it. Measured on 1.18.32: kill != stop (status stays busy),
    // a second prompt to a busy session waits, and 12 abandoned clients leave
    // 12 prompts in the session. The fake server below records the ORDER of
    // spawns and aborts on the wire, and pushes SSE tool events on demand.
    {
        const ltLog = [];
        const ltStatus = {};
        const ltSse = [];
        const ltServer = http.createServer((req, res) => {
            const u = new URL(req.url, "http://x");
            const send = (code, payload) => {
                res.writeHead(code, { "content-type": "application/json" });
                res.end(JSON.stringify(payload));
            };
            if (u.pathname === "/global/health") return send(200, { healthy: true, version: "1.18.34" });
            if (u.pathname === "/global/event") {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(": hi\n\n");
                ltSse.push(res);
                return;
            }
            if (u.pathname === "/__spawn") { ltLog.push("spawn:" + u.searchParams.get("m")); return send(200, {}); }
            if (u.pathname === "/__emit") {
                const sid = u.searchParams.get("sid");
                const ev = { payload: { type: "message.part.updated", properties: { sessionID: sid, part: {
                    id: "prt_lt", sessionID: sid, type: "tool", tool: "acme_get_issue",
                    state: { status: "running", input: { description: "fetch BLD-37752" }, time: { start: Date.now() } } } } } };
                for (const r of ltSse) r.write("data: " + JSON.stringify(ev) + "\n\n");
                return send(200, {});
            }
            if (u.pathname === "/session/status") return send(200, ltStatus);
            const abort = u.pathname.match(/^\/session\/([^/]+)\/abort$/);
            if (abort && req.method === "POST") {
                ltLog.push("abort:" + abort[1]);
                delete ltStatus[abort[1]];
                return send(200, true);
            }
            if (req.method === "POST" && u.pathname === "/session") return send(200, { id: "ses_lt" });
            return send(200, {});
        });
        await new Promise((r) => ltServer.listen(0, "127.0.0.1", r));
        // A fake attached CLI: reports its spawn (and model) to the server, then
        // behaves per mode. `--attach <url>` tells it where the server is.
        const ltFake = (name, body) =>
            writeFake(
                name,
                [],
                "const http = require('http');\n" +
                "const a = process.argv; const url = a[a.indexOf('--attach') + 1];\n" +
                "const sid = a[a.indexOf('--session') + 1]; const model = a.includes('--model') ? a[a.indexOf('--model') + 1] : '-';\n" +
                "const hit = (p) => new Promise((r) => http.get(url + p, (res) => { res.resume(); res.on('end', r); }).on('error', r));\n" +
                "(async () => { await hit('/__spawn?m=' + encodeURIComponent(model));\n" + body + "\n})();\n"
            );
        const say = (text) => `process.stdout.write(JSON.stringify({ type: 'text', sessionID: sid, part: { text: ${JSON.stringify(text)} } }) + '\\n');`;
        const saved = { t: settings.transport, p: settings.serverPort, i: settings.idleTimeoutMs, q: settings.toolQuietMs, f: settings.fallbackModels, e: settings.executable, to: settings.timeoutMs };
        settings.transport = "auto";
        settings.serverPort = ltServer.address().port;
        settings.serverHostname = "127.0.0.1";
        settings.timeoutMs = 0;
        settings.idleTimeoutMs = 1500;

        // LT1: stdout silent for 3s while the SERVER reports a tool running.
        settings.toolQuietMs = 10000;
        settings.executable = ltFake("fake-lt-worker.js", "await hit('/__emit?sid=' + sid); await new Promise((r) => setTimeout(r, 3000)); " + say("fetched BLD-37752") + " process.exit(0);");
        memento.clear(); ltLog.length = 0;
        const lt1 = stream();
        await global.__handler({ prompt: "use mcp to get the ticket", command: "dev" }, { history: [] }, lt1.response, lt1.token);
        add("LT1 a silent run with a tool running on the server is not killed by idleTimeoutMs", /fetched BLD-37752/.test(lt1.chatMarkdown.join("")));
        add("LT1 the running tool reaches the progress line", lt1.progress.some((p) => /acme_get_issue/.test(p)));
        add("LT1 a finished run is not aborted", !ltLog.some((l) => l.startsWith("abort")));

        // LT2: same, but the tool outlives toolQuietMs -> stopped, ABORTED on
        // the server, and NOT handed off (a tool was running: not a model stall).
        settings.toolQuietMs = 1600;
        settings.fallbackModels = ["acme/backup"];
        settings.executable = ltFake("fake-lt-stuck.js", "await hit('/__emit?sid=' + sid); setTimeout(() => {}, 60000);");
        memento.clear(); ltLog.length = 0;
        const lt2 = stream();
        await global.__handler({ prompt: "use mcp to get the ticket", command: "dev" }, { history: [] }, lt2.response, lt2.token);
        add("LT2 a stuck tool ends the run and the server run is aborted", ltLog.includes("abort:ses_lt"));
        add("LT2 no handoff when a tool was running", ltLog.filter((l) => l.startsWith("spawn")).length === 1);
        add("LT2 chat names the stuck tool", /acme_get_issue/.test(lt2.chatMarkdown.join("")));

        // LT3: a genuine model stall (nothing at all) still hands off — but
        // only AFTER the stalled run is aborted, so the next one is not queued.
        settings.executable = ltFake("fake-lt-stall.js", "setTimeout(() => {}, 60000);");
        memento.clear(); ltLog.length = 0;
        const lt3 = stream();
        await global.__handler({ prompt: "use mcp to get the ticket", command: "dev" }, { history: [] }, lt3.response, lt3.token);
        add(
            "LT3 a model stall aborts on the server before handing off",
            ltLog[0] === "spawn:-" && ltLog[1] === "abort:ses_lt" && ltLog[2] === "spawn:acme/backup"
        );

        // LT4: a session left busy by an earlier run is stopped BEFORE sending,
        // instead of this turn silently queueing behind it.
        settings.fallbackModels = [];
        settings.toolQuietMs = 600000;
        settings.executable = ltFake("fake-lt-quick.js", say("answered") + " process.exit(0);");
        const ltHistory = { history: [{ participant: "opencodeCopilotBridge.chat", result: { metadata: { sessionId: "ses_busy", turns: 3, cwd: work, kind: "dev", agent: "dev" } } }] };
        ltStatus.ses_busy = { type: "busy" };
        memento.clear(); ltLog.length = 0;
        const lt4 = stream();
        await global.__handler({ prompt: "next question", command: "dev" }, ltHistory, lt4.response, lt4.token);
        add("LT4 a busy session is aborted before the new turn is sent", ltLog[0] === "abort:ses_busy" && ltLog[1] === "spawn:-");
        add("LT4 chat says why it stopped the earlier run", /still busy with an earlier run/.test(lt4.chatMarkdown.join("")));
        add("LT4 the new turn is answered", /answered/.test(lt4.chatMarkdown.join("")));

        // LT5: busySessionPolicy "queue" keeps the old behaviour, explicitly.
        settings.busySessionPolicy = "queue";
        ltStatus.ses_busy = { type: "busy" };
        memento.clear(); ltLog.length = 0;
        const lt5 = stream();
        await global.__handler({ prompt: "next question", command: "dev" }, ltHistory, lt5.response, lt5.token);
        add("LT5 policy queue does not abort", !ltLog.some((l) => l.startsWith("abort")));
        settings.busySessionPolicy = "abort";

        // LT6: /stop aborts a busy session; an idle one is left alone.
        ltStatus.ses_busy = { type: "busy" };
        memento.clear(); ltLog.length = 0;
        const lt6 = stream();
        await global.__handler({ prompt: "", command: "stop" }, ltHistory, lt6.response, lt6.token);
        add("LT6 /stop aborts the running server session", ltLog.includes("abort:ses_busy") && /Stopped the run/.test(lt6.chatMarkdown.join("")));
        ltLog.length = 0;
        const lt6b = stream();
        await global.__handler({ prompt: "", command: "stop" }, ltHistory, lt6b.response, lt6b.token);
        add("LT6 /stop on an idle session aborts nothing", ltLog.length === 0 && /idle/.test(lt6b.chatMarkdown.join("")));

        for (const r of ltSse) r.end();
        ltServer.close();
        settings.transport = saved.t; settings.serverPort = saved.p; settings.idleTimeoutMs = saved.i;
        settings.toolQuietMs = saved.q; settings.fallbackModels = saved.f; settings.executable = saved.e; settings.timeoutMs = saved.to;
    }

    // WT (v178): `/worktree <task>` — opt-in isolation. Cooperative is the
    // default; this command must put the run in a NEW worktree + branch next to
    // the repo and leave the checkout alone. Asserted on the filesystem and on
    // the argv/cwd the fake OpenCode actually received, not on return values.
    {
        const { execFileSync } = require("node:child_process");
        const g = (...a) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: work, stdio: "pipe" }).toString();
        const wtParent = path.join(path.dirname(work), `${path.basename(work)}.worktrees`);
        const wtFake = writeFake(
            "fake-wt.js",
            [{ type: "text", sessionID: "ses_wt", part: { text: "edited in the worktree" } }],
            "fs.writeFileSync(require('path').join(process.cwd(), 'wt-proof.txt'), 'x');\n" +
            "fs.writeFileSync(" + JSON.stringify(path.join(work, "fake-wt.cwd")) + ", process.cwd());\n"
        );
        const saved = { e: settings.executable, t: settings.transport };
        settings.executable = wtFake;
        settings.transport = "cli";

        // WT0: not a git repository -> a clear refusal, no run.
        fs.rmSync(path.join(work, "fake-wt.cwd"), { force: true });
        const wt0 = stream();
        const r0 = await global.__handler({ prompt: "add a test", command: "worktree" }, { history: [] }, wt0.response, wt0.token);
        add("WT0 /worktree outside a git repo refuses clearly", /not inside a git repository/.test(wt0.chatMarkdown.join("")) && r0.metadata.kind === "worktree");
        add("WT0 and runs nothing", !fs.existsSync(path.join(work, "fake-wt.cwd")));

        g("init", "-q", "-b", "main");
        fs.writeFileSync(path.join(work, "tracked.txt"), "v1\n");
        g("add", "tracked.txt");
        g("commit", "-qm", "base");
        const wt1 = stream();
        const r1 = await global.__handler({ prompt: "Add a regression test!", command: "worktree" }, { history: [] }, wt1.response, wt1.token);
        const wtPath = r1.metadata.worktree;
        const ranIn = fs.existsSync(path.join(work, "fake-wt.cwd")) ? fs.readFileSync(path.join(work, "fake-wt.cwd"), "utf8") : "";
        // Compared on real paths: os.tmpdir() can be an 8.3 short name
        // (ARTSRU~1.HAK) while git reports the long one.
        add("WT1 the worktree is created next to the repo, not inside it", typeof wtPath === "string" && fs.existsSync(wtPath) && fs.existsSync(wtParent) && fs.realpathSync.native(path.dirname(wtPath)) === fs.realpathSync.native(wtParent));
        add("WT1 on a new ai/<slug> branch", /^ai\/add-a-regression-test-\d{4}-\d{6}$/.test(r1.metadata.branch) && g("branch", "--list", r1.metadata.branch).includes(r1.metadata.branch));
        add("WT1 OpenCode ran with the worktree as its cwd", fs.realpathSync(ranIn || work) === fs.realpathSync(wtPath));
        // v183: the real CLI resolves its directory from PWD first, so the
        // worktree must arrive as PWD too — cwd alone let a no-server
        // /worktree run edit the checkout VS Code was launched from.
        add("WT1 …and as its PWD, which is what OpenCode actually reads", samePath(lastEnv("fake-wt.js").pwd, wtPath));
        add("WT1 the editing agent is named", lastArgv("fake-wt.js")[lastArgv("fake-wt.js").indexOf("--agent") + 1] === "build");
        add("WT1 the run's file landed in the worktree only", fs.existsSync(path.join(wtPath, "wt-proof.txt")) && !fs.existsSync(path.join(work, "wt-proof.txt")));
        add("WT1 the reply lists the changed files (new files included)", /wt-proof\.txt/.test(wt1.chatMarkdown.join("")));
        add(
            "WT1 diff / open / remove buttons carry the worktree",
            ["worktreeDiff", "worktreeOpen", "worktreeRemove"].every((c) => wt1.buttons.some((b) => b.command === `opencodeCopilotBridge.${c}` && b.arguments[0].path === wtPath))
        );
        add("WT1 the thread session is not rebound to the worktree", r1.metadata.sessionId === undefined && r1.metadata.turns === undefined);
        add("WT1 an answer that offers nothing gets no chips under a worktree turn", (global.__participant.followupProvider.provideFollowups(r1, {}, {}) || []).length === 0);

        // WT5 (0.0.226): Copilot keeps /worktree sticky, and every message made a new
        // worktree (and OpenCode's whole per-folder start) — a follow-up in the same
        // chat continues the worktree and its session instead.
        const wtDirs = () => fs.readdirSync(wtParent).length;
        const wt5Dirs = wtDirs();
        fs.rmSync(path.join(work, "fake-wt.cwd"), { force: true });
        const wt5 = stream();
        const r5 = await global.__handler({ prompt: "now also cover the error path", command: "worktree" }, { history: [turnOf(r1.metadata)] }, wt5.response, wt5.token);
        const wt5Argv = lastArgv("fake-wt.js");
        const ran5 = fs.existsSync(path.join(work, "fake-wt.cwd")) ? fs.readFileSync(path.join(work, "fake-wt.cwd"), "utf8") : "";
        add(`WT5 a follow-up in the same chat continues its worktree: no new folder, same branch, ran there (${wt5Dirs}→${wtDirs()} folders)`,
            r5.metadata.worktree === wtPath && r5.metadata.branch === r1.metadata.branch && wtDirs() === wt5Dirs &&
            Boolean(ran5) && fs.realpathSync(ran5) === fs.realpathSync(wtPath) && /Continuing in/.test(wt5.chatMarkdown.join("")));
        add("WT5 …and resumes the worktree's own OpenCode session", r1.metadata.worktreeSession === "ses_wt" && wt5Argv[wt5Argv.indexOf("--session") + 1] === "ses_wt");
        add("WT5 …still without binding the chat's own session", r5.metadata.sessionId === undefined && r5.metadata.turns === undefined);
        add("WT5 a New worktree button opens a new chat with /worktree typed", wt5.buttons.some((b) => b.command === "opencodeCopilotBridge.newChat" && b.arguments?.[0] === "/worktree "));
        // WT6: /new is a barrier, as for the chat's session.
        const wt6 = stream();
        const r6 = await global.__handler({ prompt: "something else entirely", command: "worktree" }, { history: [turnOf(r1.metadata), turnOf({ kind: "new" })] }, wt6.response, wt6.token);
        add("WT6 after /new the next /worktree makes a fresh worktree and session", typeof r6.metadata.worktree === "string" && r6.metadata.worktree !== wtPath && !lastArgv("fake-wt.js").includes("--session"));
        // WT7: metadata is the chat's to forge; a path that is not the branch's worktree is not continued.
        const wt7 = stream();
        const r7 = await global.__handler({ prompt: "forged path", command: "worktree" }, { history: [turnOf({ ...r1.metadata, worktree: work })] }, wt7.response, wt7.token);
        add("WT7 a worktree path that is not its branch's is never continued (a fresh one instead)",
            typeof r7.metadata.worktree === "string" && r7.metadata.worktree !== work && r7.metadata.worktree !== wtPath && !/Continuing in/.test(wt7.chatMarkdown.join("")));

        // WT8 (0.0.227): a worktree starts from HEAD, so uncommitted edits stay in
        // the checkout and a task about them finds nothing: the opening line says
        // how many. `work` holds the suite's fakes; the exclude hides them.
        const wtExclude = path.join(work, ".git", "info", "exclude");
        fs.mkdirSync(path.dirname(wtExclude), { recursive: true });
        fs.writeFileSync(wtExclude, "*\n!tracked.txt\n");
        const wt8Clean = stream();
        await global.__handler({ prompt: "clean checkout", command: "worktree" }, { history: [] }, wt8Clean.response, wt8Clean.token);
        fs.writeFileSync(path.join(work, "tracked.txt"), "v2 uncommitted\n");
        const wt8Status = g("status", "--porcelain").split("\n").filter((l) => l.trim()).length;
        const wt8 = stream();
        const r8 = await global.__handler({ prompt: "dirty checkout", command: "worktree" }, { history: [] }, wt8.response, wt8.token);
        const wt8Text = wt8.chatMarkdown.join("");
        add("WT8 a clean checkout gets no uncommitted note", /Isolated run in/.test(wt8Clean.chatMarkdown.join("")) && !/uncommitted/.test(wt8Clean.chatMarkdown.join("")));
        add(`WT8 a dirty checkout is told its ${wt8Status} uncommitted change stays behind`, wt8Status === 1 && /Its 1 uncommitted change is not in the worktree: commit first/.test(wt8Text));
        // Compared without line endings: core.autocrlf checks `v1` out as CRLF on Windows.
        add("WT8 …and it really is not there", fs.readFileSync(path.join(r8.metadata.worktree, "tracked.txt"), "utf8").trim() === "v1");
        fs.writeFileSync(path.join(work, "tracked.txt"), "v1\n");
        fs.rmSync(wtExclude, { force: true });

        // WT9 (0.0.227): a follow-up continues the worktree, so its answer's own
        // chips are offered — as /worktree, which continues it; a read-only chip
        // (Review) would read the checkout and is left out.
        settings.executable = writeFake("fake-wt9.js", [
            { type: "tool_use", sessionID: "ses_wt9", part: { tool: "edit", state: { status: "completed", input: { filePath: "src/guard.js" }, output: "", time: { start: 0, end: 10 } } } },
            { type: "text", sessionID: "ses_wt9", part: { text: "Added the guard. Want me to add a regression test for it?" } }
        ]);
        const wt9 = stream();
        const r9 = await global.__handler({ prompt: "add the guard", command: "worktree" }, { history: [] }, wt9.response, wt9.token);
        const wt9Chips = global.__participant.followupProvider.provideFollowups(r9, {}, {}) || [];
        add(
            `WT9 a worktree answer's own chips are offered as /worktree (${wt9Chips.map((c) => `${c.command}:${c.label}`).join(" | ")})`,
            wt9Chips.length >= 1 && wt9Chips[0].label === "Add a regression test for it" && wt9Chips.every((c) => c.command === "worktree")
        );
        // 0.0.228 (D2): a review chip goes as /worktree too — it reads the worktree, where the change is.
        add("WT9 …a review chip as well, sent as /worktree", wt9Chips.some((c) => c.label === NL("review1", { file: "guard.js" }) && c.command === "worktree"));
        const wt9b = stream();
        const r9b = await global.__handler({ prompt: wt9Chips[0]?.prompt ?? "", command: wt9Chips[0]?.command }, { history: [turnOf(r9.metadata)] }, wt9b.response, wt9b.token);
        const wt9Argv = lastArgv("fake-wt9.js");
        add(
            "WT9 taking one continues the same worktree and session with the chip's words",
            r9b.metadata.worktree === r9.metadata.worktree && wt9Argv[wt9Argv.indexOf("--session") + 1] === "ses_wt9" && wt9Argv.at(-1) === wt9Chips[0]?.prompt
        );
        add("WT9 a failed worktree turn gets no chips", (global.__participant.followupProvider.provideFollowups({ metadata: { ...r9.metadata, error: "boom" } }, {}, {}) || []).length === 0);

        // WT10 (0.0.228): /worktree was routed before parseChatPrompt, so
        // `model:` and `effort:` went to the model as words and named the branch,
        // and the `effort` setting never reached the run.
        const wt10Fake = writeFake("fake-wt10.js", [{ type: "text", sessionID: "ses_wt10", part: { text: "done in the worktree" } }]);
        settings.executable = wt10Fake;
        const wt10 = stream();
        const r10 = await global.__handler({ prompt: "model:prov/wt-model e:max fix the login redirect", command: "worktree" }, { history: [] }, wt10.response, wt10.token);
        const wt10Argv = lastArgv("fake-wt10.js");
        add(
            `WT10 model: and effort: reach the run as flags, not words (${JSON.stringify(wt10Argv.slice(2))})`,
            wt10Argv[wt10Argv.indexOf("--model") + 1] === "prov/wt-model" && wt10Argv[wt10Argv.indexOf("--variant") + 1] === "max" && wt10Argv.at(-1) === "fix the login redirect"
        );
        add(`WT10 …and the branch is named for the task alone (${r10.metadata.branch})`, /^ai\/fix-the-login-redirect-\d{4}-\d{6}$/.test(r10.metadata.branch ?? ""));
        const wt10Saved = settings.effort;
        settings.effort = "high";
        const wt10b = stream();
        await global.__handler({ prompt: "tidy the redirect helper", command: "worktree" }, { history: [] }, wt10b.response, wt10b.token);
        const wt10bArgv = lastArgv("fake-wt10.js");
        settings.effort = wt10Saved;
        add(`WT10 the effort setting reaches a worktree run (${JSON.stringify(wt10bArgv.slice(2, -1))})`, wt10bArgv[wt10bArgv.indexOf("--variant") + 1] === "high");
        const wt10Dirs = fs.readdirSync(wtParent).length;
        const wt10c = stream();
        const r10c = await global.__handler({ prompt: "m:zzqx fix the login redirect", command: "worktree" }, { history: [] }, wt10c.response, wt10c.token);
        add("WT10 an unknown short model name is refused before a worktree exists", /`zzqx` is not in OpenCode's model list/.test(wt10c.chatMarkdown.join("")) && fs.readdirSync(wtParent).length === wt10Dirs && r10c.metadata.kind === "idle");

        // WT11 (0.0.228): attachments went nowhere and nothing said so.
        fs.writeFileSync(path.join(work, "tracked.txt"), "v2 uncommitted\n");
        const wt11 = stream();
        await global.__handler({
            prompt: "explain this file",
            command: "worktree",
            references: [
                { id: "vscode.file", value: { fsPath: path.join(work, "tracked.txt"), scheme: "file" } },
                { id: "img", value: { mimeType: "image/png", data: new Uint8Array([1, 2, 3]) } }
            ]
        }, { history: [] }, wt11.response, wt11.token);
        fs.writeFileSync(path.join(work, "tracked.txt"), "v1\n");
        const wt11Task = lastArgv("fake-wt10.js").at(-1) ?? "";
        const wt11Chat = plain(wt11.chatMarkdown.join(""));
        add("WT11 an attached file reaches the worktree run by its repo path", /^explain this file\n/.test(wt11Task) && /Files the user attached:\n- tracked\.txt\n/.test(wt11Task));
        add("WT11 what OpenCode won't get is said, as on a chat turn", /Not sent to OpenCode: an image/.test(wt11Chat));
        add("WT11 an attached file the checkout has changed is named: the worktree has the commit's", /`tracked\.txt` has uncommitted changes in your checkout; the worktree has the last commit's version/.test(wt11Chat));
        add("WT11 the attachment comes back as a reference", wt11.refs.some((r) => samePath(r, path.join(work, "tracked.txt"))));

        // WT18 (0.0.236): git names the repo by its real path; VS Code the folder and its
        // files by the path they were opened by. Opened through a link (macOS's /var →
        // /private/var, a symlinked checkout), every attachment read as outside the repo:
        // WT11 was red on macOS and Windows CI. Here the window opens the link.
        const wt18Link = path.join(os.tmpdir(), `ocb-wt18-link-${process.pid}`);
        fs.rmSync(wt18Link, { force: true, recursive: true });
        fs.symlinkSync(work, wt18Link, "junction");
        const wt18Folders = vscodeStub.workspace.workspaceFolders;
        vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: wt18Link, scheme: "file" }, name: path.basename(wt18Link), index: 0 }];
        fs.writeFileSync(path.join(work, "tracked.txt"), "v2 uncommitted\n");
        fs.rmSync(path.join(work, "fake-wt10.js.argv"), { force: true }); // WT11's task must not answer for this run
        const wt18 = stream();
        await global.__handler({
            prompt: "explain the tracked file", // not WT11's words: a branch name has 1 s resolution
            command: "worktree",
            references: [{ id: "vscode.file", value: { fsPath: path.join(wt18Link, "tracked.txt"), scheme: "file" } }]
        }, { history: [] }, wt18.response, wt18.token);
        vscodeStub.workspace.workspaceFolders = wt18Folders;
        fs.writeFileSync(path.join(work, "tracked.txt"), "v1\n");
        fs.rmSync(wt18Link, { force: true, recursive: true });
        const wt18Task = lastArgv("fake-wt10.js").at(-1) ?? "";
        const wt18Chat = plain(wt18.chatMarkdown.join(""));
        add(`WT18 a window opened through a link: the attached file reaches the worktree run by its repo path (${JSON.stringify(wt18Task.slice(0, 90) || wt18Chat.slice(0, 120))})`,
            /^explain the tracked file\n/.test(wt18Task) && /Files the user attached:\n- tracked\.txt\n/.test(wt18Task));
        add("WT18 …and its uncommitted change is named", /`tracked\.txt` has uncommitted changes in your checkout/.test(wt18Chat));

        // WT12 (0.0.228): a bare word made a branch, a folder and a paid run.
        const wt12Dirs = fs.readdirSync(wtParent).length;
        fs.rmSync(path.join(work, "fake-wt10.js.argv"), { force: true });
        const wt12 = stream();
        const r12 = await global.__handler({ prompt: "fix", command: "worktree" }, { history: [] }, wt12.response, wt12.token);
        const wt12Chips = global.__participant.followupProvider.provideFollowups(r12, {}, {}) || [];
        add("WT12 a vague first /worktree asks first: no worktree, no run", /too short for me to act on/.test(wt12.chatMarkdown.join("")) && fs.readdirSync(wtParent).length === wt12Dirs && lastArgv("fake-wt10.js").length === 0);
        add(`WT12 …its Run it chip goes back as /worktree (${wt12Chips.map((c) => `${c.command}:${c.prompt}`).join(" | ")})`, wt12Chips.length === 1 && wt12Chips[0].command === "worktree" && wt12Chips[0].prompt === "fix");
        const wt12b = stream();
        await global.__handler({ prompt: wt12Chips[0]?.prompt ?? "", command: wt12Chips[0]?.command }, { history: [] }, wt12b.response, wt12b.token);
        add("WT12 …and taking it runs", fs.readdirSync(wtParent).length === wt12Dirs + 1 && lastArgv("fake-wt10.js").at(-1) === "fix");
        const wt12c = stream();
        await global.__handler({ prompt: "go", command: "worktree" }, { history: [turnOf(r10.metadata)] }, wt12c.response, wt12c.token);
        add("WT12 a continued worktree's one-word reply runs", /Continuing in/.test(wt12c.chatMarkdown.join("")) && lastArgv("fake-wt10.js").at(-1) === "go");

        // WT13 (0.0.228): the worktree's session had no books.
        const wt13 = stream();
        await global.__handler({ prompt: "", command: "session" }, { history: [turnOf(r10.metadata)] }, wt13.response, wt13.token);
        const wt13Text = wt13.chatMarkdown.join("");
        add(
            `WT13 /session in a worktree chat names the worktree and its session (${wt13Text.slice(0, 160)})`,
            wt13Text.includes(`Worktree \`${r10.metadata.branch}\``) && wt13Text.includes("`ses_wt10`") && !/No session in \*\*this chat\*\* yet/.test(wt13Text)
        );
        add("WT13 the opening line names the folder by repo, not by full path", wt10.chatMarkdown.join("").includes(`\`${path.basename(wtParent)}/${path.basename(r10.metadata.worktree)}\``) && !wt10.chatMarkdown.join("").includes(r10.metadata.worktree));
        settings.executable = writeFake("fake-wt13.js", [
            { type: "tool_use", sessionID: "ses_wt13", part: { tool: "edit", state: { status: "completed", input: { filePath: "src/guard.js" }, output: "", time: { start: 0, end: 10 } } } },
            { type: "text", sessionID: "ses_wt13", part: { text: "Edited `src/guard.js:3` and stopped." } }
        ], "fs.mkdirSync('src', { recursive: true }); fs.writeFileSync(require('path').join('src', 'guard.js'), 'x');\n");
        const wt13Infos = [];
        const wt13Real = vscodeStub.window.showInformationMessage;
        const wt13Focus = vscodeStub.window.state.focused;
        const wt13After = settings.notifyAfterMs;
        vscodeStub.window.showInformationMessage = (msg) => (wt13Infos.push(msg), Promise.resolve(undefined));
        vscodeStub.window.state.focused = false;
        settings.notifyAfterMs = 1;
        const wt13b = stream();
        const r13 = await global.__handler({ prompt: "guard the loop", command: "worktree" }, { history: [] }, wt13b.response, wt13b.token);
        vscodeStub.window.showInformationMessage = wt13Real;
        vscodeStub.window.state.focused = wt13Focus;
        settings.notifyAfterMs = wt13After;
        add(`WT13 a worktree run out of view gets the completion toast (${JSON.stringify(wt13Infos)})`, wt13Infos.some((m) => /OpenCode worktree/.test(m)));
        add("WT13 the files it touched come back as references in the worktree", wt13b.refs.some((r) => samePath(r, path.join(r13.metadata.worktree, "src", "guard.js"))));
        fs.writeFileSync(path.join(r13.metadata.worktree, "wt-pill.txt"), "x\n");
        settings.executable = writeFake("fake-wt13b.js", [{ type: "text", sessionID: "ses_wt13", part: { text: "See `wt-pill.txt:1` for it." } }]);
        const wt13c = stream();
        await global.__handler({ prompt: "where is it", command: "worktree" }, { history: [turnOf(r13.metadata)] }, wt13c.response, wt13c.token);
        add("WT13 a file the answer names opens the worktree's copy", wt13c.anchors.some((a) => samePath(a.uri?.uri?.fsPath ?? a.uri?.fsPath ?? "", path.join(r13.metadata.worktree, "wt-pill.txt"))));
        settings.executable = wtFake;

        // WT14 (0.0.229): OpenCode: Worktrees lists the ones /worktree made — `ai/*`
        // under <repo>.worktrees/, never another worktree of the repo — with what each holds.
        g("worktree", "add", "-q", "-b", "ai/idle-made-here", path.join(wtParent, "idle-made-here"), "HEAD");
        g("worktree", "add", "-q", "-b", "not-from-worktree", path.join(wtParent, "not-from-worktree"), "HEAD");
        const wkExec = [];
        const wkReal = { exec: vscodeStub.commands.executeCommand, pick: vscodeStub.window.showQuickPick, warn: vscodeStub.window.showWarningMessage, info: vscodeStub.window.showInformationMessage };
        vscodeStub.commands.executeCommand = async (id, ...args) => {
            wkExec.push([id, ...args]);
            const handler = registeredCommands.get(id);
            return handler ? handler(...args) : undefined;
        };
        const wkPicks = [];
        let wkScript = () => undefined;
        vscodeStub.window.showQuickPick = async (items) => (wkPicks.push(items), wkScript(items, wkPicks.length));
        const wkNotes = [];
        vscodeStub.window.showInformationMessage = (msg) => (wkNotes.push(msg), Promise.resolve(undefined));
        let wkConfirm;
        vscodeStub.window.showWarningMessage = (msg, ...rest) => (wkNotes.push(msg), Promise.resolve(rest.includes("Remove") ? wkConfirm : undefined));
        await registeredCommands.get("opencodeCopilotBridge.worktrees")();
        const wkItems = wkPicks[0] || [];
        const wkItem = (branch) => wkItems.find((i) => i.label === `$(git-branch) ${branch}`);
        add(
            `WT14 OpenCode: Worktrees lists /worktree's worktrees with what each holds (${wkItems.map((i) => `${i.label.replace("$(git-branch) ", "")}=${i.description ?? ""}`).join(" | ").slice(0, 300)})`,
            wkItem(r13.metadata.branch)?.description === "2 uncommitted" && wkItem("ai/idle-made-here")?.description === "no changes" &&
                wkItem(r13.metadata.branch)?.detail === `${path.basename(wtParent)}/${path.basename(r13.metadata.worktree)}`
        );
        add("WT14 …never a worktree on another branch", !wkItems.some((i) => /not-from-worktree/.test(i.label)));
        const wkIdle = wkItems.filter((i) => i.description === "no changes").length;
        add(`WT14 …and offers to remove the ${wkIdle} without changes`, wkIdle >= 2 && wkItems.some((i) => i.label === `$(trash) Remove all without changes (${wkIdle})`));

        // WT15: Remove all without changes asks once, removes those, keeps the rest.
        wkPicks.length = 0;
        wkConfirm = undefined;
        wkScript = (items) => items.find((i) => i.removeIdle);
        await registeredCommands.get("opencodeCopilotBridge.worktrees")();
        add("WT15 declining the confirm removes nothing", fs.existsSync(path.join(wtParent, "idle-made-here")));
        wkConfirm = "Remove";
        await registeredCommands.get("opencodeCopilotBridge.worktrees")();
        add(
            `WT15 Remove all without changes removes them and their branches, and keeps one with changes (${wkNotes.at(-1)})`,
            !fs.existsSync(path.join(wtParent, "idle-made-here")) && !g("branch", "--list", "ai/idle-made-here").trim() &&
                fs.existsSync(r13.metadata.worktree) && fs.existsSync(path.join(wtParent, "not-from-worktree"))
        );

        // WT16: a worktree's changes open in VS Code's multi-file diff; the base
        // side comes from `ocb-base:` and nothing is written to read it.
        // Guarded: a broken Remove all (WT15) may have taken this worktree; the checks below then fail, not crash.
        if (fs.existsSync(r13.metadata.worktree)) fs.writeFileSync(path.join(r13.metadata.worktree, "tracked.txt"), "v3 in the worktree\n");
        wkPicks.length = 0;
        wkExec.length = 0;
        wkScript = (items, n) => (n === 1 ? items.find((i) => i.label === `$(git-branch) ${r13.metadata.branch}`) : items.find((i) => i.id === "worktreeDiff"));
        await registeredCommands.get("opencodeCopilotBridge.worktrees")();
        const wkChanges = wkExec.find((c) => c[0] === "vscode.changes");
        const wkRows = Object.fromEntries((wkChanges?.[2] ?? []).map(([res, left, right]) => [path.relative(r13.metadata.worktree, res.fsPath).split(path.sep).join("/"), { left, right }]));
        const wkQ = (u) => { try { return JSON.parse(u?.query ?? "{}"); } catch { return {}; } };
        add(
            `WT16 Show changes opens the multi-file diff: one row per file, added files against nothing (${Object.keys(wkRows).join(", ")})`,
            Boolean(wkChanges) && Object.keys(wkRows).sort().join(",") === "src/guard.js,tracked.txt,wt-pill.txt" &&
                wkRows["src/guard.js"].left.scheme === "ocb-base" && wkQ(wkRows["src/guard.js"].left).empty === true &&
                wkRows["tracked.txt"].left.scheme === "ocb-base" && !wkQ(wkRows["tracked.txt"].left).empty && wkRows["tracked.txt"].right.scheme === "file"
        );
        const wkProvider = contentProviders.get("ocb-base");
        const wkBase = wkProvider ? await wkProvider.provideTextDocumentContent(wkRows["tracked.txt"]?.left) : undefined;
        add(`WT16 the base side reads the base commit's file (${JSON.stringify(wkBase)})`, typeof wkBase === "string" && wkBase.replace(/\r/g, "") === "v1\n");
        const wkHostile = wkProvider
            ? await wkProvider.provideTextDocumentContent(vscodeStub.Uri.from({ scheme: "ocb-base", path: "/x", query: JSON.stringify({ wt: r13.metadata.worktree, base: "HEAD", rel: "tracked.txt" }) }))
            : "x";
        add("WT16 a base that is not a commit id (HEAD, an option) reads nothing", wkHostile === "");
        Object.assign(vscodeStub.commands, { executeCommand: wkReal.exec });
        Object.assign(vscodeStub.window, { showQuickPick: wkReal.pick, showWarningMessage: wkReal.warn, showInformationMessage: wkReal.info });
        // A broken filter (WT14) may have removed it already: that check fails, the cleanup does not throw.
        try { g("worktree", "remove", "--force", path.join(wtParent, "not-from-worktree")); } catch { }

        const wt2 = stream();
        await global.__handler({ prompt: "", command: "worktree" }, { history: [] }, wt2.response, wt2.token);
        add("WT2 /worktree with no task explains itself", /Give the task after `\/worktree`/.test(wt2.chatMarkdown.join("")));
        // WT17 (0.0.229): …and lists the ones it already made, with a Worktrees… button.
        add(
            "WT17 /worktree with no task lists this repo's worktrees and offers Worktrees…",
            wt2.chatMarkdown.join("").includes("- `" + r13.metadata.branch + "` · 3 uncommitted") && wt2.buttons.some((b) => b.command === "opencodeCopilotBridge.worktrees")
        );
        add("WT3 slugs are filesystem- and branch-safe", ext.__test.slugify("Fix: ../../etc  ÆØ!!") === "fix-etc" && ext.__test.slugify("!!!") === "task");

        // WT4: git runs without a shell, from one file only.
        const execFileFiles = fs.readdirSync(path.join(__dirname, "..", "src")).filter((f) => /execFile\(/.test(fs.readFileSync(path.join(__dirname, "..", "src", f), "utf8")));
        add("WT4 execFile appears only in the two Git boundaries", execFileFiles.sort().join(",") === "git-scan-server.ts,worktree.ts");
        add("WT4 git is never run through a shell", !/shell\s*:\s*true/.test(srcText));

        // A broken Remove all (WT15) may have taken it already.
        try { g("worktree", "remove", "--force", wtPath); } catch { }
        fs.rmSync(wtParent, { recursive: true, force: true });
        fs.rmSync(path.join(work, ".git"), { recursive: true, force: true });
        fs.rmSync(path.join(work, "tracked.txt"), { force: true });
        settings.executable = saved.e;
        settings.transport = saved.t;
    }

    // LB (v169): `response.anchor` renders an inline jump link for files the
    // agent touched, beside the bottom "used references" chips. Drive a fake whose
    // tool step carries a file_path and assert both surfaces.
    // On OpenCode 2: a scripted read of that file, then the answer.
    const lbFile = path.join(work, "lane.ts");
    oc2Script("lb-read", { events: [{ tool: "read", input: { filePath: lbFile }, output: "// lane" }, { text: "Touched lane.ts." }] });
    memento.clear();
    const lb = stream();
    const lbSent = await oc2Use(async () => {
        await global.__handler({ prompt: "read the lane [[script:lb-read]]" }, {}, lb.response, lb.token);
        return oc2Prompts();
    });
    // The boundary first: the absences below would pass on a turn that never reached OpenCode.
    add(`LB the turn reached OpenCode 2 and its answer reached chat (${lbSent.length} prompt)`, lbSent.length === 1 && lbSent[0].text.startsWith("read the lane") && lb.chatMarkdown.join("").includes("Touched lane.ts."));
    add("LB a touched file is emitted as a reference chip", lb.refs.includes(lbFile));
    // v184: the inline anchors beside it are gone. They never rendered in VS
    // Code: the host's anchor() is `this.push(…)`, and it was called unbound —
    // every call threw into a catch. This stub's arrow-function anchor() hid it.
    add("LB no inline anchor is sent (the reference list already carries the file)", lb.anchors.length === 0);

    // FK (0.0.194): a file named in the answer opens on click. `src/cart.ts:42`
    // in inline code becomes an inline anchor at that line — only for a file
    // in the workspace, never in a fence or a ``-span. Accordion rows that
    // name one file carry it, so the row opens it.
    {
        const fkDir = fs.mkdtempSync(path.join(work, "fk-"));
        fs.mkdirSync(path.join(fkDir, "src"));
        fs.writeFileSync(path.join(fkDir, "src", "cart.ts"), "// cart\n");
        const fkCart = path.join(fkDir, "src", "cart.ts");
        const fkRun = (chunks) => {
            const l = ext.__test.createFileLinker?.(fkDir);
            return l ? [...chunks.flatMap((c) => l.push(c)), ...l.flush()] : chunks;
        };
        const fkText = (parts) => parts.map((p) => (typeof p === "string" ? p : "<A>")).join("");
        const fkAnchors = (parts) => parts.filter((p) => typeof p !== "string").map((p) => p.anchor);
        const fk1 = fkRun(["See `src/cart.ts:42` now."]);
        const fk1a = fkAnchors(fk1)[0];
        add("FK a path:line in inline code becomes an anchor at that line", fkText(fk1) === "See <A> now." && fk1a?.uri?.fsPath === fkCart && fk1a?.range?.start?.line === 41);
        add("FK a bare path becomes an anchor to the file", fkAnchors(fkRun(["Edit `src/cart.ts`."]))[0]?.fsPath === fkCart);
        const fkSame = (what, chunks) => {
            const out = fkRun(chunks);
            add(`FK ${what} stays text`, fkAnchors(out).length === 0 && fkText(out) === chunks.join(""));
        };
        fkSame("a path that does not exist", ["See `src/nope.ts:3`."]);
        fkSame("a path outside the workspace", ["See `../cart.ts` and `" + path.join(os.tmpdir(), "x.ts") + "`."]);
        fkSame("a path in a fence", ["```ts\n`src/cart.ts`\n```\n"]);
        fkSame("a path in a fence split mid-fence", ["``", "`js\n`src/c", "art.ts`\n``", "`\n"]);
        fkSame("a path in a ``-span", ["Run `` `src/cart.ts` `` here."]);
        fkSame("an escaped backtick", ["Not \\`src/cart.ts\\` here."]);
        fkSame("a span left open at the end", ["Tail `src/cart.ts"]);
        const fkSplit = fkRun(["See `src/ca", "rt.ts:7", "` then."]);
        add("FK a path split across chunks still becomes one anchor", fkText(fkSplit) === "See <A> then." && fkAnchors(fkSplit)[0]?.range?.start?.line === 6);
        const fkAfter = fkRun(["```\nx\n```\nThen `src/cart.ts`."]);
        add("FK a path after a closed fence becomes an anchor", fkText(fkAfter) === "```\nx\n```\nThen <A>.");
        // An answer that never streamed arrives whole: one 300 KB line, 48k backticks.
        // Growth plus a cap, as NF (0.0.228): a fixed 500ms failed at 514ms on battery.
        const fkBig = "See `a` and `b.x` here, `src/nope.ts` too. ".repeat(7000);
        const fkT0 = Date.now();
        const fkBigOut = fkRun([fkBig]);
        const fkMs = Date.now() - fkT0;
        add(`FK a 300 KB one-line answer links in < 2.5s (${fkMs}ms)`, fkMs < 2500 && fkText(fkBigOut) === fkBig);
        const fkMedianMs = (n) => {
            const text = "See `a` and `b.x` here, `src/nope.ts` too. ".repeat(n);
            const runs = [0, 1, 2].map(() => { const t = process.hrtime.bigint(); fkRun([text]); return Number(process.hrtime.bigint() - t) / 1e6; });
            return runs.sort((x, y) => x - y)[1];
        };
        const fkSmall = fkMedianMs(1750);
        const fkLarge = fkMedianMs(7000);
        add(`FK linking grows linearly: x4 input, x${(fkLarge / Math.max(fkSmall, 0.5)).toFixed(1)} time (${fkSmall.toFixed(0)}→${fkLarge.toFixed(0)}ms, < x10)`, fkLarge / Math.max(fkSmall, 0.5) < 10);

        // Through a real turn: the anchor reaches the chat, the text around it too.
        // On OpenCode 2 the answer streams: the path arrives split across deltas.
        fs.writeFileSync(path.join(work, "fk-lane.ts"), "a\nb\nc\n");
        oc2Script("fk-text", { events: [{ text: ["Fixed `fk-la", "ne.ts:3`; `fk-gone", ".ts` is not there."] }] });
        memento.clear();
        const fk = stream();
        const fkSent = await oc2Use(async () => {
            await global.__handler({ prompt: "fix the lane for fk [[script:fk-text]]" }, {}, fk.response, fk.token);
            return oc2Prompts();
        });
        const fkChat = fk.chatMarkdown.join("");
        add(
            `FK a turn sends a file it names as an inline anchor, the rest as text (${fkSent.length} prompt, ${fk.anchors.length} anchor)`,
            fkSent.length === 1 && fkSent[0].text.startsWith("fix the lane for fk") &&
            fk.anchors.length === 1 && fk.anchors[0].uri?.uri?.fsPath === path.join(work, "fk-lane.ts") && fk.anchors[0].uri?.range?.start?.line === 2 &&
            !fkChat.includes("`fk-lane.ts:3`") && fkChat.includes("`fk-gone.ts`")
        );

        // Accordion rows: a read/edit row carries its file; a shell row stays text.
        const fkH = hostStream();
        const fkBeat = ext.__test.startHeartbeat(fkH.response, "rows", 0, fkDir);
        fkBeat.thought("Look at the cart");
        fkBeat.step({ tool: "read", detail: path.join(fkDir, "src", "cart.ts"), filePath: path.join(fkDir, "src", "cart.ts"), durationMs: 2, status: "done" });
        fkBeat.step({ tool: "bash", detail: "npm test", durationMs: 2, status: "done" });
        fkBeat.activity();
        await fkBeat.stop();
        fkH.close();
        await new Promise((r) => setTimeout(r, 20));
        const fkRows = fkH.main.tasks.filter(Boolean).flatMap((t) => t.rows);
        add("FK a read row carries its file (cart.ts #read); a shell row stays text", fkRows.join("|") === "cart.ts #read|bash: npm test");
    }

    // LB (v169): the manifest's command table and the runtime control/agent
    // tables must not drift — the mirror of the BE setting-drift guard, for
    // commands. Rendering no typing and no spawn, this is pure manifest⇄source
    // consistency, asserted against both artifacts.
    const lbPkgCommands = (
        (require(path.join(__dirname, "..", "package.json")).contributes.chatParticipants || [])
            .find((p) => p.id === "opencodeCopilotBridge.chat")?.commands || []
    );
    const lbNames = lbPkgCommands.map((c) => c.name);
    // v176: kind commands come from the runtime table too. /plan was in it (and
    // in /help) since v168 but missing from the manifest, so it could not be
    // chosen to leave a sticky /dev — the hand-typed list here hid that drift.
    const lbExpected = [...ext.__test.slashCommands, ...ext.__test.kindCommands, ...ext.__test.routedCommands].sort();
    add(
        "LB manifest commands exactly match runtime control + agent tables",
        JSON.stringify([...lbNames].sort()) === JSON.stringify(lbExpected)
    );
    add(
        "LB every manifest command carries a description",
        lbPkgCommands.length > 0 && lbPkgCommands.every((c) => typeof c.description === "string" && c.description.length > 0)
    );
    // 0.0.228: the participant's own line named six commands, and /worktree said
    // "a new worktree" after 0.0.226 made follow-ups continue it.
    const lbParticipant = (require(path.join(__dirname, "..", "package.json")).contributes.chatParticipants || []).find((p) => p.id === "opencodeCopilotBridge.chat") || {};
    const lbMissing = ["dev", "parallel", "worktree", "sessions", "compact", "help"].filter((c) => !new RegExp(`/${c}\\b`).test(lbParticipant.description || ""));
    add(`LB the participant's description names the task commands${lbMissing.length ? ` (missing: ${lbMissing.join(", ")})` : ""}`, lbMissing.length === 0);
    const lbWt = lbPkgCommands.find((c) => c.name === "worktree")?.description || "";
    const lbHelp = stream();
    await global.__handler({ prompt: "", command: "help" }, { history: [] }, lbHelp.response, lbHelp.token);
    const lbHelpWt = lbHelp.chatMarkdown.join("").split("\n").find((l) => l.startsWith("| `/worktree")) || "";
    add("LB /worktree's description and /help say a follow-up continues it", /follow-ups?[^|]*continue/i.test(lbWt) && /follow-ups?[^|]*continue/i.test(lbHelpWt) && !/\bNEW\b/.test(lbHelpWt));
    add("LB /parallel's description names every lane separator", /\|/.test(lbPkgCommands.find((c) => c.name === "parallel")?.description || "") && /;;/.test(lbPkgCommands.find((c) => c.name === "parallel")?.description || "") && /---/.test(lbPkgCommands.find((c) => c.name === "parallel")?.description || ""));

    // ==================== v179 ====================
    // MA: session ids reach two boundaries — a URL path and an argv value. v165
    // removed the file-path use that safeSessionId was written for, which left
    // it test-only while five URL sites interpolated the raw id. Every site now
    // goes through sessionPath/safeSessionId; the tripwire keeps it that way.
    add("MA sessionPath keeps a plain id", ext.__test.sessionPath("ses_ab12", "abort") === "/session/ses_ab12/abort");
    const maEvil = ext.__test.sessionPath("../../config", "abort");
    add("MA sessionPath cannot walk to another endpoint", maEvil.split("/").length === 4 && !maEvil.split("/").some((seg) => seg === ".." || seg === "."));
    add("MA no raw session id is interpolated into a URL", !/\/session\/\$\{(?!safeSessionId\()/.test(srcText));
    add("MA the CLI --session value is sanitised", /"--session", safeSessionId\(/.test(srcText));
    // Every __test key must be read by this harness. v178 carried 12 that were
    // not — imports kept alive only to be re-exported to nobody.
    const maHarness = fs.readFileSync(__filename, "utf8");
    const maUnread = Object.keys(ext.__test).filter((k) => !new RegExp(`__test\\s*\\.\\s*${k}\\b`).test(maHarness));
    add(`MA every __test key is read by the harness${maUnread.length ? ` (unread: ${maUnread.join(", ")})` : ""}`, maUnread.length === 0);


    // ==================== v180 ====================
    // FU: one action, one channel. v179 showed "Run it anyway" as a button AND a
    // chip on one turn, and "Retry" as button + chip + toast. Chips own the next
    // message, buttons own artifacts, toasts only out-of-view news.
    const fuChips = (result) => global.__participant.followupProvider.provideFollowups(result, {}, {}) || [];
    const fuNorm = (s) => String(s).toLowerCase().replace(/ this prompt$/, "").replace(/^start a (new|fresh) session$/, "new session");
    const fuOverlap = (buttons, chips) => buttons.map((b) => fuNorm(b.title)).filter((t) => chips.some((c) => fuNorm(c.label) === t));

    settings.executable = happy;
    memento.clear();
    const fu1 = stream();
    const fu1r = await global.__handler({ prompt: "zork" }, {}, fu1.response, fu1.token);
    const fu1c = fuChips(fu1r);
    add("FU1 a clarified turn is clarified", fu1r.metadata.kind === "clarify");
    add("FU1 clarify: no action is both a button and a chip", fuOverlap(fu1.buttons, fu1c).length === 0);
    add("FU1 clarify: exactly one Run it anyway", fu1c.filter((c) => c.label === L.RUN_ANYWAY).length === 1 && fu1.buttons.length === 0);
    add("FU2 the Run it anyway chip names its command (plan)", fu1c[0] && fu1c[0].command === "plan" && fu1c[0].prompt === "zork");
    const fu2 = stream();
    const fu2r = await global.__handler({ prompt: "blorp", command: "dev" }, {}, fu2.response, fu2.token);
    const fu2c = fuChips(fu2r);
    add("FU2 a clarified /dev turn's chip stays on /dev", fu2r.metadata.kind === "clarify" && fu2c.length === 1 && fu2c[0].command === "dev");

    settings.timeoutMs = 1200;
    settings.fallbackModels = [];
    memento.clear();
    const fu3 = stream();
    const fu3r = await oc2Use(() => global.__handler({ prompt: "will time out again [[script:o-hold]]" }, {}, fu3.response, fu3.token));
    const fu3c = fuChips(fu3r);
    add(`FU3 the run timed out on OpenCode 2 (${fu3r?.metadata?.timedOut})`, fu3r?.metadata?.timedOut === true);
    add("FU3 timeout: no action is both a button and a chip", fuOverlap(fu3.buttons, fu3c).length === 0);
    add("FU3 timeout: Retry is a chip", fu3c.some((c) => c.label === L.RETRY));
    add("FU3 timeout: the debug log stays a button", fu3.buttons.some((b) => b.command === "opencodeCopilotBridge.showLog"));
    settings.executable = happy;
    settings.timeoutMs = 30000;
    add(
        "FU3 no body button ever replays a prompt",
        !/button\(\{[^}]*retryLast/.test(srcText)
    );

    // A timed-out CONTINUING session gets /new as a chip (was a body button).
    const fu4 = fuChips({ metadata: { kind: "dev", agent: "dev", sessionId: "ses_fu", turns: 3, timedOut: true } });
    add("FU4 a timed-out continuing session offers /new as a chip", fu4.some((c) => c.command === "new") && fu4.length === 3);
    // A launch failure (catch path) carries the replay; Retry resends it, kind in `command`.
    const fu5 = fuChips({ metadata: { kind: "dev", agent: "dev", error: "spawn EACCES", prompt: "/dev fix the login" } });
    const fu5r = fu5.find((c) => c.label === L.RETRY);
    add("FU5 a launch-failure Retry resends the original task", fu5r && fu5r.prompt === "fix the login" && fu5r.command === "dev");
    const fuAll = [...fu1c, ...fu2c, ...fu3c, ...fu4, ...fu5];
    add("FU5 every chip, clarify included, names its command", fuAll.every((c) => typeof c.command === "string" && c.command.length > 0));
    add("FU5 no chip carries a /command in its text", fuAll.every((c) => !/^\//.test(c.prompt)));

    // Toasts: a focused failure repeats nothing; unfocused offers only Open Chat.
    const fuToasts = [];
    const fuRealError = vscodeStub.window.showErrorMessage;
    vscodeStub.window.showErrorMessage = (msg, ...actions) => (fuToasts.push(actions), Promise.resolve(undefined));
    vscodeStub.window.state.focused = true;
    ext.__test.notifyIfSlow({ totalMs: 5000, timedOut: true, cancelled: false }, "dev", work);
    vscodeStub.window.state.focused = false;
    ext.__test.notifyIfSlow({ totalMs: 5000, timedOut: true, cancelled: false }, "dev", work);
    vscodeStub.window.state.focused = true;
    vscodeStub.window.showErrorMessage = fuRealError;
    add("FU6 a focused failure toast carries no action", fuToasts[0] && fuToasts[0].length === 0);
    add("FU6 an unfocused failure toast offers only Open Chat", fuToasts[1] && fuToasts[1].length === 1 && fuToasts[1][0] === "Open Chat");
    add("FU6 no toast action duplicates a chip", fuToasts.flat().every((a) => !fuAll.some((c) => fuNorm(c.label) === fuNorm(a))));

    // FV: a one-word prompt WITH an attachment is a task (the v179 screenshot:
    // `do` + chat.js:370 selected was refused).
    // On OpenCode 2 (0.0.254): what reached it is the posted prompt.
    memento.clear();
    const fv = stream();
    const fv2 = stream();
    const fvRun = await oc2Use(async () => {
        const r = await global.__handler(
            { prompt: "do", references: [{ id: "vscode.file", value: { fsPath: attached, scheme: "file" } }] },
            {},
            fv.response,
            fv.token
        );
        const sent = oc2Prompts();
        // v181: the gate guards a session's FIRST message only, so start fresh.
        memento.clear();
        await global.__handler({ prompt: "blip" }, {}, fv2.response, fv2.token);
        return { r, sent, after: oc2Prompts().length };
    });
    const fvr = fvRun.r;
    add("FV a one-word prompt with an attachment runs", fvr.metadata.kind !== "clarify" && !/too short for me to act on/.test(fv.chatMarkdown.join("")));
    add(`FV and the run actually reached OpenCode (${fvRun.sent.length} prompt)`, fvRun.sent.length === 1 && /src\/login\.ts/.test(fvRun.sent[0].text));
    add(`FV the same word with NO attachment is still clarified (${fvRun.after - fvRun.sent.length} more prompts)`, /too short for me to act on/.test(fv2.chatMarkdown.join("")) && fvRun.after === fvRun.sent.length);

    // ==================== v181 ====================
    // VG: the vague gate is a FIRST-message gate. Mid-session, `yes` / `go` /
    // `do` answer the agent's last question; v180 blocked them.
    // On OpenCode 2 (0.0.254): one server, so the second turn's session is the first's.
    memento.clear();
    const vg0 = stream();
    const vg1 = stream();
    const vg2 = stream();
    const vg = await oc2Use(async () => {
        const vg0r = await global.__handler({ prompt: "start a real session for vg" }, {}, vg0.response, vg0.token);
        const vgHistory = { history: [{ participant: "opencodeCopilotBridge.chat", result: vg0r, prompt: "start a real session for vg" }] };
        const vg1r = await global.__handler({ prompt: "go" }, vgHistory, vg1.response, vg1.token);
        const sent = oc2Prompts();
        memento.clear();
        const vg2r = await global.__handler({ prompt: "go" }, {}, vg2.response, vg2.token);
        return { vg0r, vg1r, vg2r, sent, after: oc2Prompts().length };
    });
    const { vg0r, vg1r, vg2r } = vg;
    add("VG a real first turn opens a session", typeof vg0r.metadata.sessionId === "string");
    add("VG a one-word reply mid-session is not clarified", vg1r.metadata.kind !== "clarify" && !/too short for me to act on/.test(vg1.chatMarkdown.join("")));
    add(`VG and it reached OpenCode in the same session (${vg.sent.map((p) => p.session).join(", ")})`,
        vg.sent.length === 2 && vg.sent[1].session === vg0r.metadata.sessionId && vg.sent[0].session === vg.sent[1].session && /^go\b/.test(vg.sent[1].text));
    add(`VG the same word as a FIRST message is still clarified (${vg.after - vg.sent.length} more prompts)`, vg2r.metadata.kind === "clarify" && vg.after === vg.sent.length);
    add("VG isVaguePrompt: one regex, same verdicts", ["ping", "stuff", "hello!"].every(ext.__test.isVaguePrompt) && !["run tests", "App.js", "x1", "src/x", "a_b", "abcdefghijklm"].some(ext.__test.isVaguePrompt));

    // KM: every emoji is a kaomoji now, every chip reads from followups.json.
    const kmEmoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{23E9}-\u{23FA}\u{FE0F}]/u;
    const kmMarks = Object.values(M);
    const kmKaos = Object.values(FJ.chips).map((c) => c.kao);
    add("KM no mark or chip kaomoji is an emoji", [...kmMarks, ...kmKaos].every((k) => !kmEmoji.test(k)));
    add("KM every mark is markdown-inert", kmMarks.every((k) => !/[_*`\\[\]|<>#~]/.test(k)));
    add("KM marks are distinct", new Set(kmMarks).size === kmMarks.length);
    add("KM chip kaomoji are distinct", new Set(kmKaos).size === kmKaos.length);
    add("KM no emoji literal or escape left in src", !kmEmoji.test(srcText) && !/\\u(?:23[ef][0-9a-f]|2[67][0-9a-f]{2}|fe0f|d83[cde])/i.test(srcText));
    const kmRendered = renderedAll.join("\n");
    add(`KM nothing the suite rendered to chat carries an emoji (${renderedAll.length} writes)`, renderedAll.length > 100 && !kmEmoji.test(kmRendered));
    add("KM the kaomoji actually reach chat", kmMarks.filter((k) => kmRendered.includes(k)).length >= 4);
    // One place for every sentence a chip or handoff sends: no copy of a
    // prompt survives in code, and no two prompts say the same thing.
    // v183: compare each template's STATIC words (v181/v182 compared raw
    // templates containing {tail}, which can never occur in src — vacuous).
    const kmTemplates = [...Object.values(FJ.prompts), ...Object.values(FJ.natural ?? {}).flatMap((n) => (typeof n === "object" ? [n.prompt, n.label] : []))];
    const kmStatic = kmTemplates.flatMap(staticParts);
    add(`KM no chip sentence is spelled out in src (${kmStatic.length} fragments)`, kmStatic.length >= 10 && kmStatic.every((t) => !srcText.includes(t)) && !/be concise/i.test(srcText));
    add("KM prompts are distinct", new Set(Object.values(P)).size === Object.values(P).length);
    add("KM every case names a real chip", Object.values(FJ.cases).flat().every((k) => k in FJ.chips));
    add("KM every chip prompt key is a real prompt", Object.values(FJ.chips).every((c) => c.prompt === "" || c.prompt in P));
    const kmAll = [
        { kind: "clarify", prompt: "hi" },
        { kind: "parallel" },
        { kind: "dev", agent: "dev", sessionId: "ses_km", turns: 1, error: "x" },
        { kind: "dev", agent: "dev", sessionId: "ses_km", turns: 3, timedOut: true },
        { kind: "plan", agent: "plan", sessionId: "ses_km", turns: 2, cancelled: true },
        { kind: "plan", agent: "plan", sessionId: "ses_km", turns: 2 }
    ].flatMap((m) => global.__participant.followupProvider.provideFollowups({ metadata: m }, {}, {}));
    const kmLabels = new Set(Object.values(L));
    add(`KM every recovery chip label is a JSON label (${kmAll.length} chips)`, kmAll.length >= 5 && kmAll.every((c) => kmLabels.has(c.label)));
    const kmSmart = ext.__test.suggestFollowups({ agent: "dev", answer: "done", steps: [{ tool: "edit", filePath: "src/z.ts" }] });
    const kmFill = (t, v) => fillTail(String(t).replace(/\{(\w+)\}/g, (all, k) => (k in v ? v[k] : all)));
    add(
        "KM answer chips are the JSON templates, filled",
        kmSmart.length === 2 &&
            kmSmart[0].label === NL("review1", { file: "z.ts" }) &&
            kmSmart[0].prompt === kmFill(FJ.natural?.review1?.prompt, { file: "z.ts" }) &&
            kmSmart[1].prompt === kmFill(FJ.natural?.tests?.prompt, {})
    );
    add("KM every sent prompt ends with the one tail, where a template asks for it", [P.CONTINUE, P.RETRY].every((t) => t.endsWith(FJ.tail)));
    add("KM the clarify chip reads Run it", kmAll[0] && kmAll[0].label === L.RUN_ANYWAY);

    // ==================== v182 ====================
    // GP (v182) was checked against a stub that runs every task and keeps every
    // chunk; it asserted the open spinner tasks v184 removes. The group is
    // rewritten against hostStream() in the v184 section.

    // KB (v187): kaomoji pills. v182–v186 sent <span style> + supportHtml; chat's
    // response renderer applies KaTeX's `style` rule, which replaces the span
    // rule (domSanitize keeps one predicate per attribute): no background, no
    // radius, a colour only as a bare word. Measured 2026-09-29, the sanitizer run
    // in Chromium: every v182 style came out "". A pill is inline code — plain
    // markdown, no supportHtml, so neighbouring parts merge.
    const kbPill = (m) => "`" + m + "`";
    const kbText = (v) => (typeof v === "string" ? v : String(v.value ?? v));
    const kbParts = mdPartsAll.filter((v) => Object.values(M).some((m) => kbText(v).includes(kbPill(m))));
    add(`KB pills were rendered (${kbParts.length} parts)`, kbParts.length >= 5);
    add("KB no markdown part is sent with supportHtml (parts must merge)", mdPartsAll.length > 100 && mdPartsAll.every((v) => typeof v === "string" || v.supportHtml !== true));
    add("KB no markdown part carries a <span>", !mdPartsAll.some((v) => /<span/.test(kbText(v))));
    add("KB progress lines carry no pill", progressAll.length > 50 && !progressAll.some((l) => Object.values(M).some((m) => l.includes(kbPill(m)))));
    const kbBm = (text) => ext.__test.createBadger()(text);
    add("KB a pill wraps a mark and nothing else", Object.values(M).every((m) => kbBm(m) === kbPill(m) && ext.__test.badge(m) === kbPill(m)));
    add(
        "KB mid-sentence, blockquote and table cell marks become pills",
        kbBm(`fine ${M.ok} here`) === `fine ${kbPill(M.ok)} here` &&
            kbBm(`> ${M.ok} x`) === `> ${kbPill(M.ok)} x` &&
            kbBm(`| ${M.ok} | a |`) === `| ${kbPill(M.ok)} | a |`
    );
    add("KB a mark inside inline code stays plain", kbBm("run `x " + M.ok + "` now " + M.ok) === "run `x " + M.ok + "` now " + kbPill(M.ok));
    add("KB a mark inside a fence stays plain", kbBm("```ts\nk = '" + M.ok + "'\n```\n" + M.ok) === "```ts\nk = '" + M.ok + "'\n```\n" + kbPill(M.ok));
    add("KB ~~~ fences hold; a ~ in prose does not", kbBm("~~~\n" + M.ok + "\n~~~\n~5s " + M.ok) === "~~~\n" + M.ok + "\n~~~\n~5s " + kbPill(M.ok));
    add("KB ``code with ` inside`` closes only on its own run length", kbBm("``a ` " + M.ok + "`` " + M.ok) === "``a ` " + M.ok + "`` " + kbPill(M.ok));
    add("KB a blank line ends an unclosed inline span", kbBm("oops `open\n\n" + M.ok) === "oops `open\n\n" + kbPill(M.ok));
    add("KB a CRLF blank line ends an unclosed inline span", kbBm("oops `open\r\n\r\n" + M.ok) === "oops `open\r\n\r\n" + kbPill(M.ok));
    add("KB a fence after CRLF holds", kbBm("text\r\n```\r\n" + M.ok + "\r\n```\r\n" + M.ok) === "text\r\n```\r\n" + M.ok + "\r\n```\r\n" + kbPill(M.ok));
    add("KB an escaped backtick opens nothing", kbBm("a \\`" + M.ok + " b") === "a \\`" + kbPill(M.ok) + " b" && kbBm("\\\\`" + M.ok + "`") === "\\\\`" + M.ok + "`");
    // v188: `\(` escapes the `(` (CommonMark: any ASCII punctuation). A pill
    // there sent `\`(…)`: an escaped backtick and a stray one.
    add("KB a mark after a backslash stays as written", kbBm("\\" + M.ok) === "\\" + M.ok && kbBm("a \\" + M.ok + " " + M.ok) === "a \\" + M.ok + " " + kbPill(M.ok));
    const ZW = "\u200b";
    add("KB a pill right after a closing backtick is kept apart", kbBm("`x`" + M.ok) === "`x`" + ZW + kbPill(M.ok));
    add("KB a pill right before a backtick is kept apart", kbBm(M.ok + "`x`") === kbPill(M.ok) + ZW + "`x`");
    add("KB an escaped backtick needs no separator", kbBm("a \\`" + M.ok) === "a \\`" + kbPill(M.ok));
    add("KB a ```` fence is not closed by ```", kbBm("````\n```\n" + M.ok + "\n````\n" + M.ok) === "````\n```\n" + M.ok + "\n````\n" + kbPill(M.ok));
    // The answer streams in deltas: state must carry across chunks.
    const kbRun = (chunks) => {
        const b = ext.__test.createBadger();
        return chunks.map(b).join("");
    };
    add(
        "KB a fence opened in an earlier chunk still holds",
        kbRun(["intro\n```", "ts\nk = '" + M.ok + "';\n", "```\nafter " + M.ok]) === "intro\n```ts\nk = '" + M.ok + "';\n```\nafter " + kbPill(M.ok)
    );
    add(
        "KB a fence whose backticks split across chunks is still a fence",
        kbRun(["x\n``", "`\n" + M.ok + "\n``", "`\n" + M.ok]) === "x\n```\n" + M.ok + "\n```\n" + kbPill(M.ok)
    );
    add(
        "KB inline code split across chunks stays plain; after it, a pill",
        kbRun(["see `foo ", M.ok + " bar` and ", M.ok]) === "see `foo " + M.ok + " bar` and " + kbPill(M.ok)
    );
    add("KB a mark split across chunks is left plain, never a lone backtick", kbRun([M.ok.slice(0, 2), M.ok.slice(2)]) === M.ok);
    add("KB an escaped backtick split across chunks opens nothing", kbRun(["a \\", "`" + M.ok]) === "a \\`" + kbPill(M.ok));
    add("KB a pill ending one chunk is kept apart from a backtick starting the next", kbRun(["done " + M.ok, "`x` next"]) === "done " + kbPill(M.ok) + ZW + "`x` next");
    add("KB a mark after a backslash that ended the last chunk stays as written", kbRun(["a \\", M.ok]) === "a \\" + M.ok);
    add("KB a CRLF split between chunks still ends the line", kbRun(["oops `open\r", "\n\r", "\n" + M.ok]) === "oops `open\r\n\r\n" + kbPill(M.ok));
    // Wiring: one badger per turn, shared by every markdown() call.
    const kbT = stream();
    const kbW = ext.__test.chatStream(kbT.response, kbT.token);
    kbW.markdown("```ts\n");
    kbW.markdown(`x = '${M.ok}'\n`);
    kbW.markdown("```\n");
    kbW.markdown(`${M.ok} done`);
    add(
        "KB chatStream keeps one badger per turn (fence state spans markdown calls)",
        kbT.chatMarkdown[1] === `x = '${M.ok}'\n` && kbT.chatMarkdown[3] === `${kbPill(M.ok)} done`
    );
    settings.kaomojiBadges = false;
    const kbOff = stream();
    await global.__handler({ prompt: "", command: "new" }, {}, kbOff.response, kbOff.token);
    settings.kaomojiBadges = true;
    add("KB kaomojiBadges:false sends marks bare", kbOff.chatMarkdown.join("").includes(M.ok) && !kbOff.chatMarkdown.join("").includes(kbPill(M.ok)));
    const kbOn = stream();
    await global.__handler({ prompt: "", command: "new" }, {}, kbOn.response, kbOn.token);
    add("KB /new's mark is a pill", kbOn.chatMarkdown.join("").includes(`${kbPill(M.ok)} Started`));

    // ==================== v183 ====================
    // NF: natural follow-ups. The chips under a finished answer are the next
    // moves the agent itself offered, in its words — or none. Real endings
    // first (the v179 review, the two lane answers), then the shapes that must
    // stay EMPTY: that half is what keeps "natural" from becoming noise.
    const nf = (agent, answer, steps = []) => ext.__test.naturalFollowups?.({ agent, answer, steps }) ?? [];
    const nfLabels = (chips) => chips.map((c) => c.label);
    // 0.0.206: a table of offer phrasings → the chips they must give (labels
    // and commands), so a new phrasing is one row, not archaeology. Real
    // endings first; the shapes that must stay EMPTY keep their own list below.
    const nfPhrasings = [
        ["Want me to add a test for the rounding?", "Add a test for the rounding", "dev"],
        ["I can also fix the tax order if you'd like.", "Fix the tax order", "dev"],
        ["Should I open a PR or merge directly?", "Open a PR|Merge directly", "dev"],
        ["Let me know if you would like the docs updated or the tests added.", "Update the docs|Add the tests", "dev"],
        ["Would you like me to create a fix plan?", "Create a fix plan", "plan"]
    ];
    for (const [answer, labels, command] of nfPhrasings) {
        const chips = nf("plan", answer);
        add(
            `NF phrasing "${answer.slice(0, 40)}${answer.length > 40 ? "…" : ""}" → ${labels}`,
            nfLabels(chips).join("|") === labels &&
                labels.split("|").length === chips.length &&
                chips.every((c) => c.command === command)
        );
    }
    const nfReview = nf("plan", "Solid overall.\n\nWant me to draft a concrete plan for any of these — e.g. updating the §1 map, extracting the catalog/compact constants, or aligning `chat-worktree.ts` against `handleChat` — or is this review the deliverable?");
    add("NF an 'any of these — e.g. A, B, or C' offer becomes three chips", nfReview.length === 3);
    add(
        "NF each keeps the agent's own verb and the item, and drops the '— or is this…' question",
        nfReview[0] && nfReview[0].prompt === `Draft a concrete plan for updating the §1 map. ${FJ.tail}` &&
            nfReview.every((c) => /^Draft a concrete plan for /.test(c.prompt) && !/deliverable/.test(c.prompt) && c.command === "plan")
    );
    // A cut label is a prefix of its action that ends at a word or after a '/'.
    const nfPath = nf("dev", "Done. Want me to fix src/components/authentication/LoginRedirectHandlerWithAVeryLongName.tsx?");
    const nfAtBoundary = (c) => {
        const head = c.label.endsWith("…") ? c.label.slice(0, -1) : undefined;
        return head === undefined || (c.prompt.startsWith(head) && (head.endsWith("/") || /^[\s,;:—–-]/.test(c.prompt.slice(head.length))));
    };
    add("NF a long action is cut at a word, never mid-word", [...nfReview, ...nfPath].every((c) => c.label.length <= (FJ.natural?.maxLabel ?? 56) && nfAtBoundary(c)));
    add("NF a long path is cut after a '/', not mid-name", nfPath[0]?.label === "Fix src/components/authentication/…");
    const nfLane = nf("plan", "Note: `README.md` is referenced by `ship-gate.js` but wasn't in your `scripts/` glob — let me know if you want the claim-anchor and documentation checks walked through too.");
    add("NF an offer after a dash, in participle form, reads as an action", nfLabels(nfLane).join("|") === "Walk through the claim-anchor and documentation checks");
    const nfOr = nf("dev", "The fix is on a scratch branch. Should I merge it into main or open a PR?");
    add("NF 'X or Y' between two actions is two chips", nfLabels(nfOr).join("|") === "Merge it into main|Open a PR" && nfOr.every((c) => c.command === "dev"));
    // 0.0.243: "use A or B" is one verb over two objects. It was ONE chip that repeated the
    // question ("Use a cookie or a header for the token"); the verb now goes to each object.
    const nfVerbOr = nf("plan", "Both approaches work. Should I use a cookie or a header for the token?");
    add(`NF 'verb A or B' is a chip per object, the verb shared (${nfLabels(nfVerbOr).join(" | ")})`, nfLabels(nfVerbOr).join("|") === "Use a cookie|Use a header for the token");
    const nfVerbAt = nf("plan", "Do you want me to look at the cache or the database layer?");
    add(`NF …the verb keeps its particle (${nfLabels(nfVerbAt).join(" | ")})`, nfLabels(nfVerbAt).join("|") === "Look at the cache|Look at the database layer" && nfVerbAt.every((c) => c.command === "plan"));
    const nfVerbOdd = nf("plan", "Want me to compare Postgres or MySQL performance?");
    add(`NF …and an alternative that is no object of the verb gives no chip (${nfLabels(nfVerbOdd).join(" | ")})`, nfVerbOdd.length === 0);
    const nfWalk = nf("plan", "That's the flow. Would you like me to walk you through the SSE demultiplexer next?");
    add("NF the agent's 'you' becomes the user's 'me', and a trailing 'next' is dropped", nfLabels(nfWalk).join("|") === "Walk me through the SSE demultiplexer");
    const nfChoice = nf("plan", "Both work. Which do you prefer: integer cents or decimal.js?");
    add(
        "NF an either/or question becomes quick replies in the user's words",
        nfLabels(nfChoice).join("|") === "Integer cents|Decimal.js" && nfChoice[0].prompt === `Go with integer cents. ${FJ.tail}`
    );
    // The README ("How it behaves", 0.0.183) quotes this exact line. v183 first
    // shipped the bare "Postgres or MySQL?" there, which gives no chips.
    const nfReadme = nf("plan", "Both are fine. Which do you prefer: Postgres or MySQL?");
    add("NF the README's either/or example gives its two quick replies", nfLabels(nfReadme).join("|") === "Postgres|MySQL" && nfReadme[0].prompt === `Go with Postgres. ${FJ.tail}`);
    const nfAlso = nf("dev", "Fixed the loop bound. I can also add a regression test for the first-item case if you'd like.", [{ tool: "edit", filePath: "src/cart.js" }]);
    add(
        "NF an 'I can also … if you'd like' offer leads, then the file it touched",
        nfLabels(nfAlso).join("|") === ["Add a regression test for the first-item case", NL("review1", { file: "cart.js" }), NL("tests")].join("|")
    );
    add("NF tests already green in the answer → no 'Run the tests'", !nfLabels(nf("dev", "Applied the fix. All 4 tests pass.", [{ tool: "edit", filePath: "a.js" }])).includes(NL("tests")));
    add("NF 'Next, I'll …' puts Keep going first", nf("dev", "Fixed subtotal. Next, I'll handle the rounding.", [{ tool: "edit", filePath: "a.js" }])[0]?.label === NL("resume"));
    const nfIssue = nf("plan", "Found three bugs:\n1. **Off-by-one** in `subtotal()` — the loop starts at 1 and skips the first item entirely.\n2. **Tax order** is wrong.\n3. Rounding.");
    add(
        "NF only the LABEL is shortened; the prompt carries the whole item",
        nfIssue[0] && nfIssue[0].label.endsWith("…") && nfIssue[0].prompt.includes("skips the first item entirely.") && !/\w…/.test(nfIssue[0].prompt)
    );
    const nfIssueAll = nfLabels(nf("plan", "Found three bugs:\n1. **Off-by-one** in `subtotal()` — skips the first item.\n2. **Tax order** is wrong.\n3. Rounding."));
    add("NF an issue list offers to fix #1 and all of them", (nfIssueAll[0] || "").startsWith(NL("fix1", { item: "Off-by-one in subtotal()" })) && nfIssueAll.includes(NL("fixAll")));
    // 0.0.227: a review's findings by severity — bullets, tags, a table and
    // `<li>` as well as numbered items (all gave no chips before). A row: the
    // shape, the answer, the chip kinds in order. The ones that must stay EMPTY
    // are in nfEmpty below.
    const nfFindingsA = "## Findings\n\n### High\n- `src/run-cli.ts:99` — the attached run sends `--dir` to the wrong folder.\n- `src/asks.ts:40` — a reply is never resent.\n\n### Medium\n- `src/chips.ts:155` — the regex misses `EHOSTUNREACH`.";
    const nfFindingsB = "Findings:\n\n- **High** — `src/a.ts:12`: race between abort and the next send.\n- **Medium** — `src/b.ts:40`: stderr is read without a bound.";
    const nfFindings = [
        ["severity headings over bullets", nfFindingsA, "fixTop|fixGroup|fixAll"],
        ["bold tags at the item start", nfFindingsB, "fixTop|fixAll"],
        ["bracket tags", "* [HIGH] src/net.ts: the health probe follows redirects.\n* [MEDIUM] src/proc.ts: the exit code is ignored.", "fixTop|fixAll"],
        ["priority tags, one group", "- [P1] `src/a.ts`: race between abort and send.\n- [P1] `src/b.ts`: unbounded stderr.", "fixTop|fixGroup"],
        ["a Severity column", "| Severity | File | Issue |\n| --- | --- | --- |\n| High | src/a.ts | race between abort and send |\n| Medium | src/b.ts | unbounded stderr |", "fixTop|fixAll"],
        ["an HTML list", "Findings:\n<ul><li><b>High</b>: src/a.ts race between abort and send</li><li><b>Medium</b>: src/b.ts unbounded stderr</li></ul>", "fixTop|fixAll"],
        ["numbered items with tags", "1. **High** — `src/a.ts:12`: race.\n2. **Medium** — `src/b.ts:40`: unbounded stderr.", "fixTop|fixAll"],
        ["untagged bullets under a Findings heading", "## Findings\n\n- `src/a.ts:12` — race between abort and the next send.\n- `src/b.ts:40` — stderr is read without a bound.", "fix1|fixAll"],
        ["a fix-all offer under findings", `${nfFindingsB}\n\nWant me to fix all of them?`, "offer|fixTop"]
    ];
    for (const [what, answer, kinds] of nfFindings) {
        const chips = nf("plan", answer);
        add(`NF findings: ${what} → ${kinds}`, chips.map((c) => c.kind).join("|") === kinds && chips.filter((c) => c.kind !== "offer").every((c) => c.command === "dev"));
    }
    const nfTop = nf("plan", nfFindingsA);
    add(
        "NF findings: the worst group leads, its first item whole in the prompt, the tag out of it",
        (nfTop[0]?.label ?? "").startsWith(NL("fixTop", { severity: "High", item: "src/run-cli.ts:99 — the attached run" })) &&
            nfTop[0].prompt === "Fix only this High finding: src/run-cli.ts:99 — the attached run sends --dir to the wrong folder. Then stop and report what changed." &&
            nfTop[1]?.label === NL("fixGroup", { severity: "High", n: "2" })
    );
    // Real endings from the v183 brevity runs (free OpenCode models, 2026-09-27).
    const nfFixPlan = nf("plan", "Found three bugs.\n\nWould you like me to create a fix plan, or do you have questions about any of these?");
    add("NF real: an offer to create a plan runs under plan, not /dev", nfLabels(nfFixPlan).join("|") === "Create a fix plan" && nfFixPlan[0].command === "plan");
    const nfApplyThese = nf("plan", "1. **Off-by-one** — `subtotal()` skips the first item.\n2. **Tax order** is inverted.\n\nWant me to apply these?");
    add(
        "NF real: 'Apply these' retires the duplicate 'Fix all of them'",
        nfApplyThese[0]?.label === "Apply these" && !nfLabels(nfApplyThese).includes(NL("fixAll")) && !nfLabels(nfApplyThese).includes(NL("apply"))
    );
    add(
        "NF real: an offer after 'Question:' splits into its two alternatives",
        nfLabels(nf("plan", "**Question:** Should I include the minor #4 hardening, or limit to the 3 load-bearing bugs covered by tests? No changes made — awaiting approval to implement.")).slice(0, 2).join("|") ===
            "Include the minor #4 hardening|Limit to the 3 load-bearing bugs covered by tests"
    );
    const nfWantA = nf("plan", "The order is inverted too. Want a plan to fix these?");
    add("NF real: 'Want a plan to …?' reads as an offer", nfLabels(nfWantA).join("|") === "Draft a plan to fix these" && nfWantA[0].command === "plan");
    // 0.0.193: a participle offer splits like a verb offer ("Add the docs
    // updated or the tests" shipped before).
    add(
        "NF 'X-ed or Y-ed' participle offers are two chips",
        nfLabels(nf("plan", "Done. Let me know if you would like the docs updated or the tests added.")).join("|") === "Update the docs|Add the tests"
    );
    const nfPart3 = nf("plan", "Done. Let me know if you want the caching fixed, the tests added or the logging removed.");
    add(
        "NF a participle list of three is three chips, each with its own verb",
        nfLabels(nfPart3).join("|") === "Fix the caching|Add the tests|Remove the logging" && nfPart3.every((c) => c.command === "dev")
    );
    add(
        "NF 'Next steps: A, B, and C' is three chips",
        nfLabels(nf("plan", "Next steps: run the load test, benchmark the parser, and update the docs.")).join("|") === "Run the load test|Benchmark the parser|Update the docs"
    );
    add("NF 'A, and B' stays one action in two steps", nfLabels(nf("dev", "Want me to run the tests, and fix any failures?")).join("|") === "Run the tests, and fix any failures");
    add(
        "NF a throw in the chip code costs the chips, not the turn",
        (() => {
            try {
                return Array.isArray(ext.__test.suggestFollowups({ agent: "dev", answer: "Done.", steps: undefined }));
            } catch {
                return false;
            }
        })()
    );
    const nfEmpty = [
        ["a yes/no question", nf("plan", "The comment says discounts apply before tax, but the code applies them after. Is that intended?")],
        ["a plain explanation", nf("plan", "The total is subtotal times 1.2, then the discount. Money is integer cents throughout.")],
        ["an explanation that happens to be numbered", nf("plan", "It runs in three stages:\n1. `subtotal()` sums price × qty.\n2. Tax is applied at 20%.\n3. The discount is applied last.")],
        ["'I can' as a statement, not an offer", nf("plan", "I can see the loop starts at index 1, which skips the first item.")],
        ["an answer that ends in code", nf("plan", "Use this:\n```js\nconst total = Math.round(x);\n```")],
        ["a markdown bullet list (not a diff)", nf("plan", "- If `out/` is missing, run the compile.\n- Otherwise nothing to do.")],
        ["a confirmation question (real)", nf("plan", "Question before implementing: confirm scope stays single-currency EUR, whole-cents?")],
        ["'say the word' (vague, real)", nf("dev", "The guard was not applied — say the word if you want it.")],
        // A bare "X or Y?" is an invitation as often as a choice; no chips.
        ["an invitation shaped like a choice", nf("plan", "That covers it. Questions or feedback?")],
        ["'Any questions or concerns?'", nf("plan", "That covers it. Any questions or concerns?")],
        ["a participle offer with a part that is no action", nf("plan", "Done. Let me know if you want more detail or the tests added.")],
        // 0.0.227: a severity word only counts where a review puts one.
        ["bullets that explain, not findings", nf("plan", "The bridge starts a turn in three places:\n\n- `handleChat` routes the prompt.\n- `runTurn` warms the server.\n- `finishTurn` posts the chips.")],
        ["'high' and 'medium' as plain words", nf("plan", "The cache hit rate is high on warm servers and medium on cold ones:\n\n- warm: 92% is read from cache.\n- cold: 40%.")],
        ["'High-level' is not a severity", nf("plan", "- High-level: the server owns sessions.\n- Low-level: the CLI attaches to it.")],
        ["'**High** availability' is not a severity", nf("plan", "- **High** availability is not a goal here.\n- **Low** latency is.")],
        ["Low findings only", nf("plan", "### Low\n- naming in `src/c.ts` is off.\n- a stale comment in `src/d.ts` is wrong.")],
        ["severity headings with nothing under them", nf("plan", "### High\n- None.\n\n### Medium\n- None.")],
        ["a Findings heading with nothing above Low", nf("plan", "## Findings\n\nNo high or medium issues. Two low notes:\n\n- naming in `src/c.ts` is inconsistent.\n- a comment in `src/d.ts` is out of date.")],
        ["a Findings heading over facts, not problems", nf("plan", "## Findings\n\n- The server starts on demand.\n- The CLI attaches to it.")]
    ];
    for (const [what, chips] of nfEmpty) {
        add(`NF no chips for ${what}`, chips.length === 0);
    }

    // 0.0.206: an offer stated up front, above the tail scan (a plan answer
    // that ends in a summary), still becomes its chip — but only when nothing
    // else fired: a live cue or choice always out-ranks the head.
    const nfHeadFiller = "The subtotal loop and the tax order were both reviewed line by line. ".repeat(40);
    const nfHead = nf("plan", `Want me to add a regression test for the rounding?\n\n${nfHeadFiller}`);
    add(
        "NF an offer above the tail scan still becomes its chip when nothing else fired",
        nfHead.length === 1 && nfHead[0].kind === "offer" && /^Add a regression test for the rounding$/.test(nfHead[0].label) && nfHead[0].command === "dev"
    );
    const nfHeadCue = nf("plan", `Want me to add a regression test for the rounding?\n\n${nfHeadFiller}Next, I'll continue with the header.`);
    add(
        "NF a live cue out-ranks the head: the offer chip stays away beside it",
        !nfHeadCue.some((c) => /regression test/.test(c.label)) && nfHeadCue.some((c) => c.kind === "resume")
    );

    // 0.0.199: when a plan's first numbered list is 2–5 read-only steps that each
    // name a concrete target, one chip runs them as lanes. Everything else — an
    // edit step, a vague step, a step the lane splitter would break — gets none.
    const laneChipOf = (chips) => chips.find((c) => c.command === "parallel");
    const nfLanes3 = nf("plan", "Here is where I would look:\n\n1. Review `src/auth.ts` for the missing expiry check.\n2. Trace the redirect in `handleLogin()`.\n3. List every caller of `refreshToken()`.");
    add("NF a plan's three read-only numbered items become one run-as-lanes chip", laneChipOf(nfLanes3)?.label === NL("lanes", { n: "3" }));
    add(
        "NF the lanes chip sends the items joined by a --- line, and the count is in its label",
        laneChipOf(nfLanes3)?.prompt.split("\n---\n").length === 3 && /^Review src\/auth\.ts/.test(laneChipOf(nfLanes3).prompt)
    );
const nfFixAll = (a) => nf("plan", `1. The loop skips the first item: bug in src/a.ts.\n2. Another bug in src/b.ts.\n\n${a}`).map((c) => c.label);
add("NF a specific Fix offer does not suppress the Fix all chip", nfFixAll("Want me to fix the null check in parse()?").length >= 2);
add("NF a bare Apply offer still suppresses the duplicate Fix all chip", nfFixAll("Want me to apply them all?").length === 2);
    add("NF two items are enough", !!laneChipOf(nf("plan", "1. Audit `src/net.ts` for unbounded reads.\n2. Compare `src/proc.ts` with it.")));
    const nfFive = "1. Review `src/a.ts`.\n2. Review `src/b.ts`.\n3. Review `src/c.ts`.\n4. Review `src/d.ts`.\n5. Review `src/e.ts`.";
    add("NF five items are the upper bound", laneChipOf(nf("plan", nfFive))?.label === NL("lanes", { n: "5" }));

    const nfNoLanes = [
        ["six items are over the cap", nf("plan", `${nfFive}\n6. Review \`src/f.ts\`.`)],
        ["a list with no item 2", nf("plan", "1. Review `src/auth.ts` for the missing expiry check.")],
        ["an item with an edit verb", nf("plan", "1. Review `src/auth.ts`.\n2. Fix `src/cart.ts`.")],
        ["an item naming no concrete target", nf("plan", "1. Review `src/auth.ts`.\n2. Review the code.")],
        ["an item that only refers back", nf("plan", "1. Review `src/auth.ts`.\n2. Check it.")],
        ["an item the lane splitter would break", nf("plan", "1. Review `src/auth.ts`.\n2. Compare src/a.ts | src/b.ts.")],
        ["the same list on a dev turn", nf("dev", "1. Review `src/auth.ts`.\n2. Trace `handleLogin()`.")],
        ["a numbered list inside a fence", nf("plan", "```\n1. Review `src/auth.ts`.\n2. Trace `handleLogin()`.\n```")],
        ["a list that starts at 2", nf("plan", "2. Review `src/auth.ts`.\n3. Trace `handleLogin()`.")],
        ["a numbered explanation, not a plan", nf("plan", "It runs in three stages:\n1. `subtotal()` sums price × qty.\n2. Tax is applied at 20%.\n3. The discount is applied last.")]
    ];
    for (const [what, chips] of nfNoLanes) {
        add(`NF no run-as-lanes chip for ${what}`, !laneChipOf(chips));
    }
    // It runs on every finished answer in the extension host: bound it on a
    // 250 KB answer and on inputs shaped to make a regex backtrack. Growth, not
    // a fixed budget: 500ms measured the machine (612–824ms on battery, 109–114
    // on AC, the same code; REFS 0.0.228). Four times the input costs about four
    // times as much when linear (2.6–4.8 measured), sixteen when quadratic.
    const nfBig = "The loop starts at index 1, which skips the first item — e.g. one line, or two. ".repeat(3000) + "\n\nWant me to fix the loop, add a test, or open a PR?";
    const nfT0 = Date.now();
    const nfBigChips = nf("plan", nfBig);
    const nfBigMs = Date.now() - nfT0;
    add(`NF a 250 KB answer takes < 2.5s (${nfBigMs}ms) and keeps its chips`, nfBigMs < 2500 && nfLabels(nfBigChips).join("|") === "Fix the loop|Add a test|Open a PR");
    const nfMedianMs = (text) => {
        const runs = [0, 1, 2].map(() => { const t = process.hrtime.bigint(); nf("plan", text); return Number(process.hrtime.bigint() - t) / 1e6; });
        return runs.sort((x, y) => x - y)[1];
    };
    for (const [what, trap] of [
        ["e.g. a, a, …", (n) => "Want me to draft a plan for any of these — e.g. " + "a, ".repeat(n) + "or b?"],
        ["fix x or …", (n) => "Should I " + "fix x or ".repeat(n) + "stop?"]
    ]) {
        const small = nfMedianMs(trap(5000));
        const large = nfMedianMs(trap(20000));
        add(`NF the "${what}" trap grows linearly: x4 input, x${(large / Math.max(small, 0.5)).toFixed(1)} time (${small.toFixed(0)}→${large.toFixed(0)}ms, < x10)`, large < 2500 && large / Math.max(small, 0.5) < 10);
    }

    // PW (v183): `opencode run` works in `process.env.PWD ?? process.cwd()`.
    // Every CLI turn must hand the chosen folder over as PWD as well as cwd.
    // The suite's own PWD is somewhere else, so the check can fail (it did on
    // v182: the fake saw the suite's PWD).
    settings.executable = happy;
    settings.transport = "cli";
    memento.clear();
    const pw = stream();
    await global.__handler({ prompt: "which directory are you in for pw" }, {}, pw.response, pw.token);
    const pwEnv = lastEnv("fake-ok.js");
    add("PW the suite's own PWD is not the workspace, so PW can fail", !samePath(process.env.PWD, work));
    add("PW a CLI turn hands OpenCode the folder as PWD", samePath(pwEnv.pwd, work));
    add("PW …and as cwd, as before", samePath(pwEnv.cwd, work));
    const pwOcc = (() => {
        try {
            return JSON.parse(pwEnv.occ);
        } catch {
            return undefined;
        }
    })();
    add("RE a CLI turn's OpenCode gets the read-only overrides for plan and explore (OPENCODE_CONFIG_CONTENT)", pwOcc?.agent?.plan?.permission?.["*"] === "deny" && pwOcc?.agent?.explore?.permission?.task === "deny");

    // The plan → dev handoff, through the real turn: a plan whose item 1 is an
    // instruction offers its step 1 first and the full handoff after it.
    settings.executable = writeFake("fake-plan.js", [
        { type: "text", sessionID: "ses_nfp", part: { text: "Plan:\n1. Fix the loop start in `subtotal()` (it skips the first item).\n2. Apply the discount before tax.\n3. Round the total to whole cents." } },
        { type: "step_finish", sessionID: "ses_nfp", part: { reason: "stop", cost: 0, tokens: { input: 10, output: 10, reasoning: 0, total: 20, cache: { read: 0, write: 0 } } } }
    ]);
    memento.clear();
    const nfp = stream();
    const nfpr = await global.__handler({ prompt: "plan the cart fixes for nf" }, {}, nfp.response, nfp.token);
    const nfpChips = global.__participant.followupProvider.provideFollowups(nfpr, {}, {}) || [];
    add(
        "NF a finished plan offers its named step 1, then the full handoff, both on /dev",
        nfpChips[0]?.label === NL("step1", { item: "Fix the loop start in subtotal()" }) &&
            nfpChips.some((c) => c.label === NL("apply")) &&
            nfpChips.every((c) => c.command === "dev")
    );
    settings.executable = happy;

    // KB (v183, v184): the chat stream must survive a stream whose methods live
    // on a prototype. v182 copied Object.keys() — a class-instance stream would
    // have come back with no progress(), no button(), nothing but markdown.
    class KbStream {
        constructor() { this.parts = []; }
        markdown(v) { this.parts.push(v); }
        progress(v, task) { this.parts.push(String(v)); void task; }
        button(b) { this.parts.push(b); }
        anchor(u, t) { return this.push({ u, t }); }
        push(p) { this.parts.push(p); }
    }
    const kbInst = Object.freeze(new KbStream());
    const kbWrap = ext.__test.chatStream?.(kbInst, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) });
    add(
        "KB a class-instance stream keeps every method, arity included",
        !!kbWrap && typeof kbWrap.button === "function" && typeof kbWrap.progress === "function" && kbWrap.progress.length === 2
    );
    kbWrap?.markdown(`> ${M.ok} done`);
    kbWrap?.anchor("u", "t");
    add(
        "KB …and still pills, and inherited methods still reach the stream",
        kbInst.parts[0] === `> \`${M.ok}\` done` && kbInst.parts[1] && kbInst.parts[1].u === "u"
    );

    // ==================== v184 ====================
    // Everything below runs against hostStream(): the real host's contract, not
    // a stub that runs every task and keeps every chunk.

    // GP (v184): every live line is plain; an accordion is sent FINISHED (rows
    // and result inside the task call), so nothing is ever left open.
    {
        const gpSaved = { e: settings.executable, t: settings.transport, g: settings.groupProgress, to: settings.timeoutMs };
        settings.executable = happy;
        settings.transport = "cli";
        settings.groupProgress = true;
        settings.timeoutMs = 30000;
        memento.clear();
        const gpH = hostStream();
        await gpH.invoke((api, token) => global.__handler({ prompt: "group the progress for gp" }, { history: [] }, api, token));
        await new Promise((r) => setTimeout(r, 30));
        const gpTasks = gpH.main.tasks.filter(Boolean);
        const gpThought = gpTasks.find((t) => t.title.startsWith(M.thought));
        add("GP a two-argument progress is detected as the task overload", ext.__test.supportsTaskProgress?.(gpH.response) === true);
        add("GP the one-argument stub stays on lines", !ext.__test.supportsTaskProgress?.(stream().response));
        add(
            "GP the Starting line is a plain line, never a task",
            gpH.lines().some((l) => /^Starting the OpenCode plan session/.test(l)) && !gpTasks.some((t) => /^Starting/.test(t.title))
        );
        add(
            "GP a thought and the tools that ran under it are one accordion",
            !!gpThought && gpThought.rows.length === 2 && /^grep: /.test(gpThought.rows[0]) && /^\S+ #read$/.test(gpThought.rows[1]) && / · 2 steps · /.test(gpThought.title)
        );
        add("GP no task is left open when the turn ends", gpTasks.length >= 1 && gpH.spinning().length === 0 && gpTasks.every((t) => t.settled));
        const gpTaskAt = gpH.main.parts.findIndex((p) => p.kind === "task");
        const gpAnswerAt = gpH.main.parts.findIndex((p) => p.kind === "markdownContent" && /stale cookie/.test(p.content));
        add("GP the accordion lands above the answer, not under it", gpTaskAt >= 0 && gpAnswerAt > gpTaskAt);
        add("GP live tool lines are plain and carry the elapsed time", gpH.lines().some((l) => /^grep: .* · \d+s( \/ \d+s)?$/.test(l)));
        add("GP Connecting is a plain line (it fades)", /response\.progress\("Connecting to the OpenCode server…"\)/.test(srcText));

        const hb = (h, title) => ext.__test.startHeartbeat(h.response, title, 0);
        // A run with no thoughts: "Working" accordions, capped per group.
        const cap = ext.__test.GROUP_MAX_ROWS ?? 24;
        const gpCapH = hostStream();
        const gpCap = hb(gpCapH, "cap test");
        for (let i = 0; i < cap + 5; i++) {
            gpCap.step({ tool: "bash", detail: `echo ${i} (running)`, status: "running" });
            gpCap.step({ tool: "bash", detail: `echo ${i}`, durationMs: 1, status: "done" });
        }
        await gpCap.stop();
        gpCap.step({ tool: "bash", detail: "after stop", durationMs: 1 });
        await new Promise((r) => setTimeout(r, 30));
        const gpWork = gpCapH.main.tasks.filter((t) => t && t.title.startsWith(`${M.tool} Working`));
        add("GP a thoughtless run groups under Working, capped per group", gpWork.length === 2 && gpWork.every((t) => t.rows.length <= cap));
        add("GP the running + done reports of one call are one row", gpWork.reduce((n, t) => n + t.rows.length, 0) === cap + 5);
        add("GP nothing is added after stop", !gpCapH.main.tasks.some((t) => t && t.rows.includes("bash: after stop")));
        add(
            "GP a bare running ping is not a row; a (running) suffix is dropped",
            ext.__test.stepLabel?.({ tool: "bash", detail: "running" }) === "" &&
                ext.__test.stepLabel?.({ tool: "bash", detail: "git status (running)" }) === "bash: git status"
        );
        add("GP every accordion arrives settled", gpCapH.spinning().length === 0 && gpWork.every((t) => t.settled));

        // A call that starts under one thought and finishes under the next.
        const gpSbH = hostStream();
        const gpSb = hb(gpSbH, "straddle");
        gpSb.thought("Reading the config first");
        gpSb.step({ tool: "bash", detail: "npm test (running)", status: "running" });
        gpSb.thought("Now the tests");
        gpSb.step({ tool: "bash", detail: "npm test", durationMs: 900, status: "done" });
        gpSb.step({ tool: "bash", detail: "npm test", durationMs: 800, status: "done" });
        await gpSb.stop();
        await new Promise((r) => setTimeout(r, 30));
        const gpSbTasks = gpSbH.main.tasks.filter(Boolean);
        add(
            "GP a call straddling two thoughts is one row; a real second run is another, under the new thought",
            gpSbTasks.length === 2 &&
                gpSbTasks[0].rows.join("|") === "bash: npm test" && /Reading the config first/.test(gpSbTasks[0].title) &&
                gpSbTasks[1].rows.join("|") === "bash: npm test" && /Now the tests/.test(gpSbTasks[1].title)
        );
        // A long path: shown relative to the workspace, and its running report
        // (the server's SSE) and done report (the CLI) stay one row.
        const gpLongH = hostStream();
        const gpLong = ext.__test.startHeartbeat(gpLongH.response, "long path", 0, work);
        const gpLongRel = path.join("packages", "cart-ui", "src", "components", "Cart.tsx");
        const gpLongPath = path.join(work, gpLongRel);
        gpLong.step({ tool: "read", detail: `${gpLongPath} (running)`, status: "running" });
        gpLong.step({ tool: "read", detail: gpLongPath, durationMs: 3, status: "done" });
        await gpLong.stop();
        await new Promise((r) => setTimeout(r, 30));
        const gpLongRows = gpLongH.main.tasks.filter(Boolean).flatMap((t) => t.rows);
        add(
            "GP a path inside the workspace is shown relative to it, running + done still one row",
            gpLongRows.length === 1 && gpLongRows[0] === `read: ${gpLongRel}`
        );
        add(
            "GP a long path outside the workspace keeps its end",
            /^read: …\S*Cart\.tsx$/.test(ext.__test.stepLabel?.({ tool: "read", detail: path.join(path.sep, "elsewhere", "x".repeat(40), gpLongRel) }, work) || "")
        );
        // The attached CLI prints a reasoning part when it completes — often
        // after its tool started. That thought names the group; it does not
        // close it and leave the tool in a "Working" group of its own.
        const gpLateH = hostStream();
        const gpLate = hb(gpLateH, "late thought");
        gpLate.step({ tool: "bash", detail: "sleep 40 (running)", status: "running" });
        gpLate.thought("Let me do that");
        gpLate.step({ tool: "bash", detail: "sleep 40", durationMs: 40000, status: "done" });
        await gpLate.stop();
        await new Promise((r) => setTimeout(r, 30));
        const gpLateTasks = gpLateH.main.tasks.filter(Boolean);
        add("GP a thought that lands mid-tool names that tool's group", gpLateTasks.length === 1 && gpLateTasks[0].title.startsWith(`${M.thought} Let me do that`) && gpLateTasks[0].rows.length === 1);

        const gpThinH = hostStream();
        const gpThin = hb(gpThinH, "thought only");
        gpThin.thought("First idea about the fix");
        gpThin.thought("Second idea, still no tools");
        const gpT0 = Date.now();
        await gpThin.stop();
        const gpThinMs = Date.now() - gpT0;
        add("GP a thought-only stretch sends no accordion", gpThinH.main.tasks.filter(Boolean).length === 0);
        add(`GP stop() waits nothing when no accordion is left to send (${gpThinMs}ms)`, gpThinMs < 50);
        const gpEndH = hostStream();
        const gpEnd = hb(gpEndH, "ends in a group");
        gpEnd.thought("Run the tests");
        gpEnd.step({ tool: "bash", detail: "npm test", durationMs: 5, status: "done" });
        const gpT1 = Date.now();
        await gpEnd.stop();
        const gpEndMs = Date.now() - gpT1;
        await new Promise((r) => setTimeout(r, 10));
        add(
            `GP a group still open at the end goes out finished, and stop() waits SETTLE_MS for its rows (${gpEndMs}ms)`,
            gpEndMs >= (ext.__test.SETTLE_MS ?? 1e9) - 5 && gpEndH.spinning().length === 0 && gpEndH.main.tasks.filter(Boolean).length === 1 && gpEndH.main.tasks[0].rows.length === 1
        );
        const gpCanH = hostStream();
        const gpCan = hb(gpCanH, "cancelled");
        gpCan.thought("Run the tests");
        gpCan.step({ tool: "bash", detail: "npm test (running)", status: "running" });
        gpCanH.cancel();
        const gpT2 = Date.now();
        await gpCan.stop(true);
        add(
            "GP after Stop, stop(true) sends nothing and waits nothing",
            Date.now() - gpT2 < 20 && gpCanH.main.tasks.filter(Boolean).length === 0 && gpCanH.stats.writesAfterCancel === 0
        );
        settings.groupProgress = false;
        memento.clear();
        const gpOff = hostStream();
        await gpOff.invoke((api, token) => global.__handler({ prompt: "lines please for gp" }, { history: [] }, api, token));
        settings.groupProgress = true;
        add("GP groupProgress:false keeps lines only, even on a task host", gpOff.main.tasks.length === 0 && gpOff.lines().some((l) => /^grep: /.test(l)));
        Object.assign(settings, { executable: gpSaved.e, transport: gpSaved.t, groupProgress: gpSaved.g, timeoutMs: gpSaved.to });
    }

    // TK (v184): the live line names what is running. v183 dropped a tool
    // whose first report had no input yet — a 40s `sleep` showed nothing until
    // it ended (reproduced with the real CLI: REFS "What VS Code does after Stop").
    {
        const tkH = hostStream();
        const tk = ext.__test.startHeartbeat(tkH.response, "tk", 0);
        tk.step({ tool: "bash", detail: "running", status: "running" });
        tk.step({ tool: "bash", detail: "sleep 40 && echo finished (running)", status: "running" });
        tk.thought("Let me do that.");
        await new Promise((r) => setTimeout(r, 10));
        add("TK a running tool is on the line even before its input is known", tkH.lines().some((l) => /^bash: running · /.test(l)));
        add("TK …and is named once its input arrives", tkH.lines().some((l) => /^bash: sleep 40 && echo finished · /.test(l)));
        add("TK a thought landing mid-tool does not take the line from the running tool", /^bash: sleep 40/.test(tkH.lines().pop() || ""));
        tk.step({ tool: "bash", detail: "sleep 40 && echo finished", durationMs: 40000, status: "done" });
        tk.phase("Handing off");
        await new Promise((r) => setTimeout(r, 10));
        add("TK a done report clears the running tool from the line", /^Handing off · /.test(tkH.lines().pop() || ""));
        await tk.stop();
    }

    // SP (v184): Stop. A fake server records the wire: spawns, the prompt a
    // server-transport turn holds open, and aborts — which it can answer slowly,
    // as a real server busy killing a tool does.
    {
        const spLog = [];
        const spStatus = {};
        const spSse = [];
        let spAbortDelay = 0;
        let spNext = 0;
        const spServer = http.createServer((req, res) => {
            const u = new URL(req.url, "http://x");
            const send = (code, payload) => {
                res.writeHead(code, { "content-type": "application/json" });
                res.end(JSON.stringify(payload));
            };
            if (u.pathname === "/global/health") return send(200, { healthy: true, version: "1.18.34" });
            if (u.pathname === "/global/event") {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(": hi\n\n");
                spSse.push(res);
                return;
            }
            if (u.pathname === "/__spawn") {
                spLog.push("spawn:" + u.searchParams.get("sid"));
                spStatus[u.searchParams.get("sid")] = { type: "busy" };
                return send(200, {});
            }
            if (u.pathname === "/__emit") {
                // What 1.18.32 streams for a bash call: pending with no input
                // yet, then running with it.
                const sid = u.searchParams.get("sid");
                const ev = (state) => ({ payload: { type: "message.part.updated", properties: { sessionID: sid, part: { id: "prt_sp", sessionID: sid, type: "tool", tool: "bash", state } } } });
                for (const r of spSse) r.write("data: " + JSON.stringify(ev({ status: "pending", input: {} })) + "\n\n");
                setTimeout(() => {
                    for (const r of spSse) r.write("data: " + JSON.stringify(ev({ status: "running", input: { command: "sleep 40 && echo finished", description: "Sleeps, then prints" }, time: { start: Date.now() } })) + "\n\n");
                }, 60);
                return send(200, {});
            }
            if (u.pathname === "/session/status") return send(200, spStatus);
            const abort = u.pathname.match(/^\/session\/([^/]+)\/abort$/);
            if (abort && req.method === "POST") {
                spLog.push("abort:" + abort[1]);
                setTimeout(() => {
                    delete spStatus[abort[1]];
                    send(200, true);
                }, spAbortDelay);
                return;
            }
            const msg = u.pathname.match(/^\/session\/([^/]+)\/message$/);
            if (msg && req.method === "POST") {
                // Held open: the server run is working until it is aborted.
                spLog.push("message:" + msg[1]);
                spStatus[msg[1]] = { type: "busy" };
                return;
            }
            if (req.method === "POST" && u.pathname === "/session") return send(200, { id: `ses_sp${++spNext}` });
            return send(200, {});
        });
        await new Promise((r) => spServer.listen(0, "127.0.0.1", r));
        // An attached CLI that reads a file, starts a long bash call, and hangs.
        const spFake = writeFake(
            "fake-sp-hang.js",
            [],
            "const http = require('http');\n" +
            "const a = process.argv; const url = a[a.indexOf('--attach') + 1];\n" +
            "const sid = a.includes('--session') ? a[a.indexOf('--session') + 1] : 'none';\n" +
            "const hit = (p) => new Promise((r) => http.get(url + p, (res) => { res.resume(); res.on('end', r); }).on('error', r));\n" +
            "(async () => { await hit('/__spawn?sid=' + sid);\n" +
            "  process.stdout.write(JSON.stringify({ type: 'reasoning', sessionID: sid, part: { text: 'Checking the loop first.' } }) + '\\n');\n" +
            "  process.stdout.write(JSON.stringify({ type: 'tool_use', sessionID: sid, part: { tool: 'read', state: { input: { filePath: 'src/cart.js' }, output: 'x', time: { start: 0, end: 5 } } } }) + '\\n');\n" +
            "  await hit('/__emit?sid=' + sid);\n" +
            "  setTimeout(() => {}, 60000); })();\n"
        );
        const spSaved = { t: settings.transport, p: settings.serverPort, h: settings.serverHostname, e: settings.executable, to: settings.timeoutMs, i: settings.idleTimeoutMs, g: settings.groupProgress, a: settings.attachDevToServer };
        Object.assign(settings, { transport: "auto", attachDevToServer: true, serverPort: spServer.address().port, serverHostname: "127.0.0.1", executable: spFake, timeoutMs: 0, idleTimeoutMs: 0, groupProgress: true });
        const spFirstSpawn = () => (spLog.find((l) => l.startsWith("spawn:")) || "").slice(6);

        // SP1: /dev, attached, Stop mid-run while the server is slow to abort.
        spAbortDelay = 3000;
        memento.clear();
        spLog.length = 0;
        const sp1 = hostStream();
        const sp1Run = sp1.invoke((api, token) => global.__handler({ prompt: "fix the cart loop for sp", command: "dev" }, { history: [] }, api, token));
        await waitFor(() => sp1.lines().some((l) => /^bash: sleep 40/.test(l)), 8000);
        add("TK a long server-side tool is named on the live line of a real attached turn", sp1.lines().some((l) => /^bash: sleep 40 && echo finished/.test(l)));
        sp1.cancel();
        const sp1Res = await sp1Run;
        await sp1Res.handlerTask.catch(() => undefined);
        await new Promise((r) => setTimeout(r, 100));
        const sp1Ms = sp1Res.timing().handlerAfterCancelMs;
        add(`SP after Stop the turn returns inside the host's one second, even with a slow server abort (${sp1Ms}ms)`, sp1Ms !== undefined && sp1Ms < 1000);
        add("SP …so the thread keeps its session: the result arrived and names it", sp1Res.result?.metadata?.sessionId === spFirstSpawn() && sp1Res.result?.metadata?.cancelled === true);
        add("SP nothing is sent after Stop, so nothing throws when the stream closes", sp1.stats.writesAfterCancel === 0 && sp1.stats.throwsAfterClose === 0);
        add("SP Stop leaves no spinner behind", sp1.spinning().length === 0);
        add("SP the status bar is back to idle, not spinning and not a failure", !!lastStatusItem && !/sync~spin|warning/.test(lastStatusItem.text) && !lastStatusItem.backgroundColor);
        await waitFor(() => spLog.includes("abort:" + spFirstSpawn()), 4000);
        add("SP the server run is aborted, not just the client", /^ses_sp\d+$/.test(spFirstSpawn()) && spLog.includes("abort:" + spFirstSpawn()));

        // SP2: a plan turn on the server transport, same slow abort.
        await new Promise((r) => setTimeout(r, spAbortDelay));
        memento.clear();
        spLog.length = 0;
        const sp2 = hostStream();
        const sp2Run = sp2.invoke((api, token) => global.__handler({ prompt: "explain the cart for sp" }, { history: [] }, api, token));
        await waitFor(() => spLog.some((l) => l.startsWith("message:")), 8000);
        sp2.cancel();
        const sp2Res = await sp2Run;
        await sp2Res.handlerTask.catch(() => undefined);
        const sp2Ms = sp2Res.timing().handlerAfterCancelMs;
        add(`SP a server-transport turn also returns inside one second of Stop (${sp2Ms}ms)`, sp2Ms !== undefined && sp2Ms < 1000);
        await waitFor(() => spLog.some((l) => l.startsWith("abort:")), 4000);
        add("SP …its server run is aborted, and nothing is left spinning or sent after Stop", spLog.some((l) => /^abort:ses_sp\d+$/.test(l)) && sp2.spinning().length === 0 && sp2.stats.writesAfterCancel === 0);

        // SP3: Stop before the run starts.
        await new Promise((r) => setTimeout(r, spAbortDelay));
        spAbortDelay = 0;
        memento.clear();
        spLog.length = 0;
        const sp3 = hostStream();
        const sp3LogFrom = logLines.length;
        sp3.cancel();
        const sp3Res = await sp3.invoke((api, token) => global.__handler({ prompt: "never runs for sp", command: "dev" }, { history: [] }, api, token));
        await sp3Res.handlerTask.catch(() => undefined);
        // Read the extension's own "$ <exe> run …" line: a child killed at once
        // may never get as far as reporting itself to the fake server.
        add("SP Stop before the run starts spawns nothing", !logLines.slice(sp3LogFrom).some((l) => /\$ .*fake-sp-hang/.test(l)));

        // SP4: /parallel with attached lanes.
        memento.clear();
        spLog.length = 0;
        const sp4 = hostStream();
        const sp4Run = sp4.invoke((api, token) => global.__handler({ prompt: "lane one sp | lane two sp", command: "parallel" }, { history: [] }, api, token));
        await waitFor(() => spLog.filter((l) => l.startsWith("spawn:")).length >= 2, 8000);
        sp4.cancel();
        const sp4Res = await sp4Run;
        await sp4Res.handlerTask.catch(() => undefined);
        const sp4Lanes = spLog.filter((l) => l.startsWith("spawn:")).map((l) => l.slice(6));
        await waitFor(() => sp4Lanes.every((sid) => spLog.includes("abort:" + sid)), 4000);
        add("SP /parallel: every attached lane runs in a session known up front", sp4Lanes.length === 2 && sp4Lanes.every((sid) => /^ses_sp\d+$/.test(sid)));
        add("SP /parallel: Stop aborts every lane on the server", sp4Lanes.length === 2 && sp4Lanes.every((sid) => spLog.includes("abort:" + sid)));

        // SP5: /worktree, in a git repo of its own.
        const spRepo = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-spwt-"));
        const { execFileSync: spGit } = require("node:child_process");
        for (const args of [["init", "-q", "-b", "main"], ["commit", "-q", "--allow-empty", "-m", "base"]]) {
            spGit("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: spRepo, stdio: "pipe" });
        }
        const spFolders = vscodeStub.workspace.workspaceFolders;
        vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: spRepo }, name: path.basename(spRepo), index: 0 }];
        memento.clear();
        spLog.length = 0;
        const sp5 = hostStream();
        const sp5Run = sp5.invoke((api, token) => global.__handler({ prompt: "add a test for sp", command: "worktree" }, { history: [] }, api, token));
        await waitFor(() => spLog.some((l) => l.startsWith("spawn:")), 8000);
        sp5.cancel();
        const sp5Res = await sp5Run;
        await sp5Res.handlerTask.catch(() => undefined);
        await waitFor(() => spLog.includes("abort:" + spFirstSpawn()), 4000);
        vscodeStub.workspace.workspaceFolders = spFolders;
        add("SP /worktree: Stop aborts the worktree's server run", /^ses_sp\d+$/.test(spFirstSpawn()) && spLog.includes("abort:" + spFirstSpawn()));
        add(`SP /worktree: …and returns inside one second (${sp5Res.timing().handlerAfterCancelMs}ms)`, (sp5Res.timing().handlerAfterCancelMs ?? 1e9) < 1000);

        for (const r of spSse) r.end();
        spServer.closeAllConnections?.();
        spServer.close();
        Object.assign(settings, { transport: spSaved.t, serverPort: spSaved.p, serverHostname: spSaved.h, executable: spSaved.e, timeoutMs: spSaved.to, idleTimeoutMs: spSaved.i, groupProgress: spSaved.g, attachDevToServer: spSaved.a });
    }

    // QA (v184): the Quick Actions button. Its first item, Ask OpenCode (what
    // Enter picks), and "OpenCode: Ask in Chat" filled in "Continue from where
    // you stopped…" and called chat.open without isPartialQuery — which SUBMITS
    // (chatActions.ts acceptInput): every click started a run.
    {
        const executed = [];
        const realExec = vscodeStub.commands.executeCommand;
        const realPick = vscodeStub.window.showQuickPick;
        vscodeStub.commands.executeCommand = async (id, ...args) => {
            executed.push([id, ...args]);
            const handler = registeredCommands.get(id);
            return handler ? handler(...args) : undefined;
        };
        let picked;
        vscodeStub.window.showQuickPick = async (items) => ((picked = items), items[0]);
        await registeredCommands.get("opencodeCopilotBridge.quickActions")();
        const opened = executed.filter((c) => c[0] === "workbench.action.chat.open");
        // v190: Ask OpenCode merged into New session (both opened a chat with
        // @oc typed); New session does it in a NEW chat.
        add("QA Quick Actions leads with New session; Ask OpenCode is gone", !!picked && /New session/.test(picked[0].label) && !picked.some((i) => /Ask OpenCode/.test(i.label)));
        add("QA Quick Actions offers Worktrees… (0.0.229)", !!picked && picked.some((i) => /Worktrees…/.test(i.label)));
        add(
            "QA New session opens a new chat, types @oc and sends nothing",
            executed.some((c) => c[0] === "workbench.action.chat.newChat") && opened.length === 1 && opened[0][1].query === "@oc " && opened[0][1].isPartialQuery === true
        );
        executed.length = 0;
        await registeredCommands.get("opencodeCopilotBridge.retryLast")();
        add(
            "QA 'OpenCode: Ask in Chat' from the palette does the same",
            executed.length === 1 && executed[0][1].query === "@oc " && executed[0][1].isPartialQuery === true
        );
        executed.length = 0;
        await registeredCommands.get("opencodeCopilotBridge.retryLast")("fix the loop");
        add("QA an explicit prompt is sent as given", executed.length === 1 && executed[0][1].query === "@oc fix the loop" && !executed[0][1].isPartialQuery);
        vscodeStub.commands.executeCommand = realExec;
        vscodeStub.window.showQuickPick = realPick;
    }

    // RM (v184): the concise-vs-sharp experiment is gone, all of it.
    {
        const rmPkg = JSON.parse(fs.readFileSync(path.join(repoDir, "package.json"), "utf8"));
        const rmText = (f) => (fs.existsSync(path.join(repoDir, f)) ? fs.readFileSync(path.join(repoDir, f), "utf8") : "");
        add("RM no brevity probe script", !fs.existsSync(path.join(repoDir, "scripts", "probe-brevity.js")));
        add("RM no probe:brevity npm script", !(rmPkg.scripts && rmPkg.scripts["probe:brevity"]));
        add(
            "RM nothing names it: .vscodeignore, AGENTS, REFS, README, CHANGELOG",
            ![".vscodeignore", "AGENTS.md", "REFS.md", "README.md", "CHANGELOG.md"].some((f) => /probe-brevity|probe:brevity|Brevity phrase/.test(rmText(f)))
        );
        add("RM the tail is: Be short.", FJ.tail === "Be short." && P.CONTINUE.endsWith("Be short."));
        add("RM recovery chips are short again (Jan style)", Object.values(FJ.chips).every((c) => c.label.length <= 12));
    }

    // HS (v184): the chat stream every handler writes to.
    {
        const hsNone = { anchor() {}, markdown() {}, progress() {}, button() {} };
        const hs = hostStream();
        const hsStream = ext.__test.chatStream?.(hs.response, hs.token) ?? hsNone;
        hsStream.anchor({ fsPath: path.join(work, "a.ts") }, "a.ts");
        await new Promise((r) => setTimeout(r, 5));
        add("HS a host method built on `this` works through the stream", hs.main.parts.some((p) => p.kind === "inlineReference"));
        hs.cancel();
        hsStream.markdown("after stop");
        hsStream.progress("after stop");
        hsStream.button({ command: "x", title: "y" });
        add("HS nothing reaches the host after Stop", hs.stats.writesAfterCancel === 0);
        const hs2 = hostStream();
        const hs2Stream = ext.__test.chatStream?.(hs2.response, hs2.token) ?? hsNone;
        hs2.close();
        let hsThrew = false;
        try {
            hs2Stream.markdown("late");
            hs2Stream.progress("late");
        } catch {
            hsThrew = true;
        }
        add("HS a write racing the close is swallowed, never thrown into the turn", !hsThrew && hs2.stats.throwsAfterClose === 2);
    }

    // ==================== v185 ====================
    // GP (v185): the answer's first text closes the group a few ms before a
    // CLI turn ends (the CLI prints its final text and exits at once). v184's
    // stop() waited only for a group it sent itself, so the host ended the
    // request before the rows arrived and dropped them: a task with no rows
    // spins for good. The suite's own GP turn failed on exactly this, 2 of 4 runs.
    {
        const gpRaceH = hostStream();
        const gpRace = ext.__test.startHeartbeat(gpRaceH.response, "race", 0);
        gpRace.thought("Check the loop");
        gpRace.step({ tool: "read", detail: "src/cart.js", durationMs: 2, status: "done" });
        gpRace.activity();
        await gpRace.stop();
        gpRaceH.close();
        await new Promise((r) => setTimeout(r, 20));
        const gpRaceTasks = gpRaceH.main.tasks.filter(Boolean);
        add(
            "GP a group the answer closed just before the end still delivers its rows and settles",
            gpRaceTasks.length === 1 && gpRaceTasks[0].rows.join("|") === "read: src/cart.js" && gpRaceTasks[0].settled && gpRaceH.spinning().length === 0
        );
        const gpOldH = hostStream();
        const gpOld = ext.__test.startHeartbeat(gpOldH.response, "old group", 0);
        gpOld.thought("Early");
        gpOld.step({ tool: "read", detail: "a.js", durationMs: 1, status: "done" });
        gpOld.activity();
        await new Promise((r) => setTimeout(r, (ext.__test.SETTLE_MS ?? 0) + 20));
        const gpOldT = Date.now();
        await gpOld.stop();
        add(`GP …and a group sent long before the end costs stop() nothing (${Date.now() - gpOldT}ms)`, Date.now() - gpOldT < 20);
    }

    // PA (planAgent), HQ (headless asks), DM (which model answers). One fake
    // server records the wire: what the bridge sent, and what it replied.
    {
        const v5 = { agentCalls: [], sessions: [], messages: [], replies: [], summarize: [], sse: [], asks: [], mode: "answer", sessionMsgs: {}, held: [], patches: [], aborts: [], children: {}, preEmit: [], confirm: true, swallow: {}, askSession: {}, rules: {}, delegations: [] };
        // OpenCode's evaluate: the LAST rule whose permission and pattern both
        // match (wildcards: `*` any run, `?` one character). No match: ask.
        const v5Wild = (pattern, value) => new RegExp("^" + String(pattern).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "s").test(value);
        const v5Eval = (rules, permission, value) => rules.findLast((r) => v5Wild(r.permission, permission) && v5Wild(r.pattern, value))?.action ?? "ask";
        const v5DecideGlob = (sid, permission, value) => v5Eval(v5.rules[sid] ?? [], permission, value);
        // A session's rules as OpenCode 1.19.0 keeps them (measured, and
        // handlers/session.ts): POST /session sets them, PATCH APPENDS
        // (`Permission.merge` is `flat()`), and a decision is the LAST rule that
        // matches (`evaluate` → findLast). "agent": no session rule, the agent decides.
        const v5Decide = (sid, permission, pattern) =>
            (v5.rules[sid] ?? []).findLast((r) => (r.permission === permission || r.permission === "*") && (r.pattern === "*" || r.pattern === pattern))?.action ?? "agent";
        let v5Next = 0;
        let v5ChildNext = 0;
        // What GET /agent returns (trimmed): name, mode, hidden, and each agent's
        // own rules — 1.19.0 lists `permission`, every list starting `* * allow`.
        // `strict` is a dev agent of the user's that keeps `general` out.
        const V5_AGENTS = [
            { name: "build", mode: "primary", native: true, permission: [{ permission: "*", pattern: "*", action: "allow" }] },
            {
                name: "strict",
                mode: "primary",
                native: false,
                permission: [{ permission: "*", pattern: "*", action: "allow" }, { permission: "task", pattern: "general", action: "deny" }]
            },
            { name: "plan", mode: "primary", native: true },
            // 1.19.0's own explore rules (GET /agent, measured): `* deny`, then
            // search, read, web — and `bash * allow`, so it runs any command.
            {
                name: "explore",
                mode: "subagent",
                native: true,
                permission: [
                    { permission: "*", pattern: "*", action: "allow" },
                    { permission: "*", pattern: "*", action: "deny" },
                    ...["grep", "glob", "list", "bash", "webfetch", "websearch", "read"].map((permission) => ({ permission, pattern: "*", action: "allow" }))
                ]
            },
            { name: "title", mode: "primary", native: true, hidden: true },
            { name: "look", mode: "primary", native: false }
        ];
        const v5Emit = (payload) => {
            for (const r of v5.sse) r.write("data: " + JSON.stringify({ payload }) + "\n\n");
        };
        const v5Waiters = new Map();
        const v5WaitReply = (id, ms) =>
            new Promise((resolve) => {
                const t = setTimeout(() => (v5Waiters.delete(id), resolve(false)), ms);
                v5Waiters.set(id, () => (clearTimeout(t), v5Waiters.delete(id), resolve(true)));
            });
        const v5Answer = (res, sid, model) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                info: { sessionID: sid, providerID: model.providerID, modelID: model.modelID, cost: 0, tokens: v5.tokens ?? { input: 5, output: 2, reasoning: 0, total: 7, cache: { read: 0, write: 0 } } },
                parts: [{ type: "text", text: `answered by ${model.providerID}/${model.modelID}` }]
            }));
        };
        const V5_DEFAULT = { providerID: "oc", modelID: "server-default" };
        const v5Server = http.createServer((req, res) => {
            const u = new URL(req.url, "http://x");
            const send = (code, payload) => {
                res.writeHead(code, { "content-type": "application/json" });
                res.end(JSON.stringify(payload));
            };
            if (u.pathname === "/global/health") return send(200, { healthy: true, version: v5.version ?? "1.18.34" });
            if (u.pathname === "/global/event") {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(": hi\n\n");
                v5.sse.push(res);
                return;
            }
            if (u.pathname === "/agent") {
                v5.agentCalls.push(u.searchParams.get("directory"));
                if (v5.agentFail) return send(500, { name: "UnknownError", data: { message: "Unexpected server error" } });
                return send(200, v5.agentOverride ?? V5_AGENTS);
            }
            if (u.pathname === "/session/status") return send(200, v5.status ?? {});
            if (u.pathname === "/__ask") {
                // An attached CLI's session asks a question and a permission.
                const sid = u.searchParams.get("sid");
                v5Emit({ type: "question.asked", properties: { id: "que_a1", sessionID: sid, questions: [{ question: "Tabs or spaces?", header: "Indent", options: [] }] } });
                v5Emit({ type: "permission.asked", properties: { id: "per_a1", sessionID: sid, permission: "external_directory", patterns: ["/etc/*"] } });
                // 1.18.32: message.updated is { sessionID, info }; info alone names it too.
                const infoOnly = u.searchParams.get("shape") === "info";
                const info = { id: "msg_att", sessionID: sid, role: "assistant", providerID: "att", modelID: infoOnly ? "m2" : "m1" };
                v5Emit({ type: "message.updated", properties: infoOnly ? { info } : { sessionID: sid, info } });
                return send(200, {});
            }
            let raw = "";
            req.on("data", (c) => (raw += c));
            req.on("end", async () => {
                const body = raw ? JSON.parse(raw) : undefined;
                const dir = u.searchParams.get("directory");
                if (req.method === "POST" && u.pathname === "/session") {
                    const id = `ses_v5${++v5Next}`;
                    v5.sessions.push({ id, body, dir });
                    v5.rules[id] = [...(body?.permission ?? [])];
                    return send(200, { id });
                }
                const v5Root = u.pathname.match(/^\/session\/([^/]+)$/);
                if (v5Root?.[1] === "ses_review_deleted" && (req.method === "GET" || req.method === "PATCH")) {
                    return send(404, { error: "Session not found" });
                }
                if (v5Root && req.method === "GET" && v5Root[1] !== "status") {
                    return send(200, { id: v5Root[1], ...(v5.rules[v5Root[1]] ? { permission: v5.rules[v5Root[1]] } : {}) });
                }
                const reply = u.pathname.match(/^\/(permission|question)\/([^/]+)\/reply$/);
                const legacy = u.pathname.match(/^\/session\/([^/]+)\/permissions\/([^/]+)$/);
                if ((reply || legacy) && req.method === "POST") {
                    const askId = reply ? reply[2] : legacy[2];
                    v5.replies.push({ kind: reply ? reply[1] : "legacy", id: askId, sid: legacy?.[1], body, dir });
                    // #15386: a reply to an ask that is not pending answers 200/true and does nothing.
                    if (v5.swallow[askId] > 0) {
                        v5.swallow[askId] -= 1;
                        return send(200, true);
                    }
                    v5Waiters.get(askId)?.();
                    if (v5.confirm && (legacy || reply[1] === "permission")) {
                        v5Emit({
                            type: "permission.replied",
                            properties: legacy
                                ? { sessionID: legacy[1], permissionID: askId, response: body.response }
                                : { sessionID: v5.askSession[askId], requestID: askId, reply: body.reply }
                        });
                    }
                    return send(200, true);
                }
                const sum = u.pathname.match(/^\/session\/([^/]+)\/summarize$/);
                if (sum && req.method === "POST") {
                    v5.summarize.push({ sid: sum[1], body, dir });
                    // 1.18.32: the summary is a prompt loop — the session reads busy until it ends.
                    if (v5.summarizeMs) {
                        v5.status = { ...(v5.status ?? {}), [sum[1]]: { type: "busy" } };
                        return setTimeout(() => {
                            delete v5.status[sum[1]];
                            send(200, true);
                        }, v5.summarizeMs);
                    }
                    return send(200, true);
                }
                if (req.method === "PATCH") {
                    v5.patches.push({ path: u.pathname, body, dir });
                    if (v5.patchFail) return send(500, { error: "permission update failed" });
                    if (v5Root && Array.isArray(body?.permission)) {
                        v5.rules[v5Root[1]] = [...(v5.rules[v5Root[1]] ?? []), ...body.permission];
                        return send(200, { id: v5Root[1], permission: v5.rules[v5Root[1]] });
                    }
                    return send(200, {});
                }
                const kids = u.pathname.match(/^\/session\/([^/]+)\/children$/);
                if (kids && req.method === "GET") return send(200, v5.children[kids[1]] ?? []);
                const aborted = u.pathname.match(/^\/session\/([^/]+)\/abort$/);
                if (aborted) {
                    v5.aborts.push(aborted[1]);
                    // What 1.18.32 does: the prompt loop is cancelled (and reports
                    // MessageAbortedError) before the abort call itself returns.
                    v5Emit({ type: "session.error", properties: { sessionID: aborted[1], error: { name: "MessageAbortedError", data: { message: "Aborted" } } } });
                    for (const h of v5.held.splice(0)) h.end();
                    setTimeout(() => send(200, true), 150);
                    return;
                }
                const msg = u.pathname.match(/^\/session\/([^/]+)\/message$/);
                if (msg && req.method === "GET") {
                    v5.messageGets = (v5.messageGets ?? 0) + 1;
                    return send(200, v5.sessionMsgs[msg[1]] ?? []);
                }
                if (msg && req.method === "POST") {
                    const sid = msg[1];
                    v5.messages.push({ sid, body, dir });
                    // A delegation the model makes: `[[delegate:<agent>]] [[cmd:<shell>]]`.
                    // A task child gets its parent's session DENY rules (every allow
                    // dropped), then `todowrite`/`task` denied (1.19.0, measured with
                    // scripts/probe-readonly.js), and runs with its own agent's rules
                    // first: session rules come after them. An agent with no list here
                    // stands for `* * allow`, as every 1.19.0 list starts.
                    const said = (body?.parts ?? []).map((p) => p.text ?? "").join(" ");
                    const delegate = said.match(/\[\[delegate:([\w-]+)\]\]/);
                    const command = said.match(/\[\[cmd:([^\]]+)\]\]/);
                    if (delegate && command) {
                        const child = `ses_v5c${++v5ChildNext}`;
                        const parentRules = v5.rules[sid] ?? [];
                        v5.rules[child] = [
                            ...parentRules.filter((r) => r.action === "deny"),
                            { permission: "todowrite", action: "deny", pattern: "*" },
                            { permission: "task", action: "deny", pattern: "*" }
                        ];
                        const own = V5_AGENTS.find((a) => a.name === delegate[1])?.permission ?? [{ permission: "*", pattern: "*", action: "allow" }];
                        v5.delegations.push({
                            parent: sid,
                            child,
                            agent: delegate[1],
                            command: command[1],
                            started: v5Eval([{ permission: "*", pattern: "*", action: "allow" }, ...parentRules], "task", delegate[1]),
                            decision: v5Eval([...own, ...v5.rules[child]], "bash", command[1])
                        });
                    }
                    if (v5.mode === "fail-post") return send(500, { name: "UnknownError", data: { message: "Unexpected server error" } });
                    if (v5.mode === "fail-post-missing") return send(500, { name: "UnknownError", data: { message: "upstream session not found" } });
                    // A 4xx: the server refused the message, so it was not delivered (0.0.249).
                    if (v5.mode === "refuse-post") return send(400, { name: "BadRequestError", data: { message: "Bad request" } });
                    if (v5.mode === "tool-silent") {
                        // A tool the server reports as running, then only heartbeats.
                        v5Emit({ type: "message.part.updated", properties: { sessionID: sid, part: { id: "prt_ts", sessionID: sid, type: "tool", tool: "bash", state: { status: "running", input: { command: "npm test" }, time: { start: Date.now() } } } } });
                    }
                    for (const ev of v5.preEmit) v5Emit(JSON.parse(JSON.stringify(ev).replace(/@sid/g, sid)));
                    if (v5.mode === "heartbeat" || v5.mode === "tool-silent") {
                        // Held; the only traffic is what 1.18.32 sends every ~10s
                        // to everyone: server.heartbeat, no session. Gives up at 6s.
                        const beat = setInterval(() => v5Emit({ type: "server.heartbeat", properties: {} }), 150);
                        v5.held.push({ end: () => clearInterval(beat) });
                        setTimeout(() => {
                            clearInterval(beat);
                            v5Answer(res, sid, V5_DEFAULT);
                        }, 6000);
                        return;
                    }
                    if (v5.mode === "stall-first" && !body.model) {
                        // A model stall: the assistant message exists (and names
                        // the model OpenCode picked), but nothing ever comes back.
                        v5Emit({ type: "message.updated", properties: { sessionID: sid, info: { id: "msg_s", sessionID: sid, role: "assistant", providerID: "prov", modelID: "primary" } } });
                        v5.held.push(res);
                        return;
                    }
                    if (v5.mode === "asks") {
                        for (const ask of v5.asks) {
                            const props = { ...ask.properties, sessionID: ask.properties.sessionID ?? sid };
                            if (props.id) v5.askSession[props.id] = props.sessionID;
                            v5Emit({ type: ask.type, properties: props });
                            if (ask.type !== "session.created") {
                                // A real server waits for good; the fake gives up
                                // after 3s so a regression fails instead of hanging.
                                await v5WaitReply(props.id, ask.wait ?? 3000);
                            }
                        }
                    }
                    return v5Answer(res, sid, body.model ?? V5_DEFAULT);
                }
                return send(200, {});
            });
        });
        await new Promise((r) => v5Server.listen(0, "127.0.0.1", r));
        const v5Saved = { ...settings };
        Object.assign(settings, {
            transport: "server",
            serverPort: v5Server.address().port,
            serverHostname: "127.0.0.1",
            serverStartupPollMs: 20,
            executable: happy,
            timeoutMs: 30000,
            idleTimeoutMs: 0,
            model: "",
            fallbackModels: [],
            planAgent: "plan",
            autoCompact: false
        });
        const v5Turn = async (prompt, extra = {}, history = []) => {
            const h = hostStream();
            const r = await h.invoke((api, token) => global.__handler({ prompt, ...extra }, { history }, api, token));
            await new Promise((res) => setTimeout(res, 30));
            const md = h.main.parts.filter((p) => p.kind === "markdownContent").map((p) => plain(p.content)).join("");
            return { h, result: r.result, md };
        };
        const v5Hist = (...turns) => turns.map((t, i) => ({ participant: "opencodeCopilotBridge.chat", prompt: `turn ${i}`, result: t.result }));
        const lastMsg = () => v5.messages[v5.messages.length - 1] || { body: {} };
        const count = (text, re) => (text.match(re) || []).length;

        // ---- PA: which agent a read-only turn runs as ----
        // Enforcement off here: on a server the bridge did not start (this one)
        // it asks GET /agent whether `plan` carries the overrides (RE), and PA
        // counts the planAgent lookups alone.
        settings.enforceReadOnly = false;
        const pa1 = await v5Turn("explain the cart for pa one");
        add("PA the default planAgent runs the built-in plan", lastMsg().body.agent === "plan" && /answered by/.test(pa1.md));
        add("PA the default costs nothing: no agent lookup", v5.agentCalls.length === 0);

        settings.planAgent = "look";
        const pa2 = await v5Turn("explain the cart for pa two");
        add("PA planAgent=look, listed by OpenCode, runs as look", lastMsg().body.agent === "look" && !/No `look` agent/.test(pa2.md));
        add("PA the agent lookup is scoped to this folder", v5.agentCalls.length === 1 && v5.agentCalls[0] === work);
        await v5Turn("explain the cart for pa three");
        add("PA the lookup is cached across turns", v5.agentCalls.length === 1 && lastMsg().body.agent === "look");

        settings.planAgent = "ghost";
        const pa4 = await v5Turn("explain the cart for pa four");
        add("PA an agent OpenCode does not list runs as plan, never as itself", lastMsg().body.agent === "plan");
        add("PA …and says so exactly once", count(pa4.md, /No `ghost` agent in OpenCode/g) === 1);
        const pa5 = await v5Turn("explain the cart for pa five");
        add("PA …once per window: the next turn only logs it", lastMsg().body.agent === "plan" && count(pa5.md, /`ghost`/g) === 0 && logLines.some((l) => /planAgent "ghost" not usable \(missing\)/.test(l)));

        settings.planAgent = "explore";
        const pa6 = await v5Turn("explain the cart for pa six");
        add("PA a subagent name runs as plan, with its own notice", lastMsg().body.agent === "plan" && /`explore` is a subagent/.test(pa6.md));
        settings.planAgent = "title";
        const pa7 = await v5Turn("explain the cart for pa seven");
        add("PA a hidden agent runs as plan, with its own notice", lastMsg().body.agent === "plan" && /`title` is a hidden agent/.test(pa7.md));

        settings.planAgent = "look";
        const pa8 = await v5Turn("add a test for pa eight", { command: "dev" });
        add("PA /dev is untouched: it runs devAgent", lastMsg().body.agent === "build" && /answered by/.test(pa8.md));

        // Lanes: attached to the same server, so the listing is the cached one.
        settings.transport = "auto";
        settings.attachDevToServer = true;
        const paLanes = await v5Turn("lane a for pa | lane b for pa", { command: "parallel" });
        const paLaneArgv = lastArgv("fake-ok.js");
        add("PA /parallel lanes run as planAgent", paLaneArgv[paLaneArgv.indexOf("--agent") + 1] === "look" && paLaneArgv.includes("--attach"));
        add("PA …a read-only lane never passes --auto", !paLaneArgv.includes("--auto"));
        add("PA …and the lane header names the agent", /read-only `look` agent/.test(paLanes.md));

        // No server (transport cli): ask `opencode agent list` in this folder.
        const agentsFake = writeFake(
            "fake-agents.js",
            [],
            "const fsx = require('fs');\n" +
            "if (process.argv.includes('agent') && process.argv.includes('list')) {\n" +
            "  fsx.appendFileSync(" + JSON.stringify(path.join(work, "fake-agents.listed")) + ", 'x');\n" +
            "  process.stdout.write('build (primary)\\n  [\\n  {\\n    \"permission\": \"*\"\\n  }\\n]\\nexplore (subagent)\\n  [\\n]\\nlook (primary)\\n  [\\n]\\n');\n" +
            "  process.exit(0);\n" +
            "}\n" +
            "process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses_pacli', part: { text: 'cli answer' } }) + '\\n');\n"
        );
        const listedCount = () => (fs.existsSync(path.join(work, "fake-agents.listed")) ? fs.readFileSync(path.join(work, "fake-agents.listed"), "utf8").length : 0);
        Object.assign(settings, { transport: "cli", executable: agentsFake, planAgent: "look" });
        const paCli = await v5Turn("explain the cart for pa cli");
        const paCliArgv = lastArgv("fake-agents.js");
        add("PA with no server, `opencode agent list` confirms the agent", listedCount() === 1 && paCliArgv[paCliArgv.indexOf("--agent") + 1] === "look" && /cli answer/.test(paCli.md));
        add("PA …a CLI plan turn never passes --auto", paCliArgv[1] !== undefined && !paCliArgv.includes("--auto"));
        settings.planAgent = "lookk";
        const paCli2 = await v5Turn("explain the cart for pa typo");
        const paCli2Argv = lastArgv("fake-agents.js");
        add(
            "PA a typo never reaches `opencode run --agent` (it would run BUILD): plan, and a notice",
            paCli2Argv[paCli2Argv.indexOf("--agent") + 1] === "plan" && /No `lookk` agent/.test(paCli2.md) && listedCount() === 1
        );
        const paCliDev = await v5Turn("add a test for pa cli dev", { command: "dev" });
        const paCliDevArgv = lastArgv("fake-agents.js");
        add("PA …while a CLI /dev turn still auto-approves", paCliDevArgv.includes("--auto") && paCliDevArgv[paCliDevArgv.indexOf("--agent") + 1] === "build" && /cli answer/.test(paCliDev.md));
        // Stop while a cold `opencode agent list` is still running: the turn
        // must return inside the host's one second (v184), not after the list.
        const slowAgents = writeFake(
            "fake-agents-slow.js",
            [],
            "if (process.argv.includes('agent') && process.argv.includes('list')) {\n" +
            "  setTimeout(() => { process.stdout.write('look (primary)\\n'); process.exit(0); }, 5000);\n" +
            "} else { process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses_slow', part: { text: 'should not run' } }) + '\\n'); }\n"
        );
        Object.assign(settings, { executable: slowAgents, planAgent: "look" });
        // A folder of its own: the listing above is cached per folder for 60s.
        const paStopDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-pastop-"));
        const paStopFolders = vscodeStub.workspace.workspaceFolders;
        vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: paStopDir }, name: path.basename(paStopDir), index: 0 }];
        const paStopLogFrom = logLines.length;
        const paStop = hostStream();
        const paStopRun = paStop.invoke((api, token) => global.__handler({ prompt: "explain the cart for pa stop" }, { history: [] }, api, token));
        await waitFor(() => logLines.slice(paStopLogFrom).some((l) => /\$ .*fake-agents-slow\.js agent list/.test(l)), 4000);
        paStop.cancel();
        const paStopRes = await paStopRun;
        await paStopRes.handlerTask.catch(() => undefined);
        const paStopMs = paStopRes.timing().handlerAfterCancelMs;
        add(
            `PA Stop during a slow agent lookup returns inside the host's second, and runs nothing (${paStopMs}ms)`,
            paStopMs !== undefined && paStopMs < 1000 && paStopRes.result?.metadata?.cancelled === true &&
                !logLines.slice(paStopLogFrom).some((l) => /\$ .*fake-agents-slow\.js run /.test(l))
        );
        // …and the same for /parallel: its lanes must not start after Stop.
        const paPStopDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-papstop-"));
        vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: paPStopDir }, name: path.basename(paPStopDir), index: 0 }];
        const paPStopLogFrom = logLines.length;
        const paPStop = hostStream();
        const paPStopRun = paPStop.invoke((api, token) => global.__handler({ prompt: "lane a for stop | lane b for stop", command: "parallel" }, { history: [] }, api, token));
        await waitFor(() => logLines.slice(paPStopLogFrom).some((l) => /\$ .*fake-agents-slow\.js agent list/.test(l)), 4000);
        paPStop.cancel();
        const paPStopRes = await paPStopRun;
        await paPStopRes.handlerTask.catch(() => undefined);
        const paPStopMs = paPStopRes.timing().handlerAfterCancelMs;
        add(
            `PA Stop during /parallel's agent lookup returns inside the host's second, and starts no lane (${paPStopMs}ms)`,
            paPStopMs !== undefined && paPStopMs < 1000 && paPStopRes.result?.metadata?.cancelled === true &&
                !logLines.slice(paPStopLogFrom).some((l) => /\$ .*fake-agents-slow\.js run /.test(l))
        );
        vscodeStub.workspace.workspaceFolders = paStopFolders;
        Object.assign(settings, { executable: agentsFake, planAgent: "look" });
        const paParsed = ext.__test.parseAgentList?.(
            "build (primary)\n  [\n  {\n    \"permission\": \"*\",\n    \"action\": \"allow\"\n  }\n]\nexplore (subagent)\n  [\n]\nteam/look (primary)\n  [\n]\nsome agent (all)\n"
        );
        add(
            "PA the `opencode agent list` format parses: names (nested too), modes, no JSON lines",
            JSON.stringify(paParsed) === JSON.stringify([
                { name: "build", mode: "primary" },
                { name: "explore", mode: "subagent" },
                { name: "team/look", mode: "primary" },
                { name: "some agent", mode: "all" }
            ])
        );
        // The built-in plan keeps --auto on the CLI: without it the first ask
        // ends the turn (0.0.184 parity). Only a planAgent of your own goes without.
        const argvOf = (name) => path.join(work, name + ".argv");
        settings.planAgent = "plan";
        fs.rmSync(argvOf("fake-agents.js"), { force: true });
        const paBuiltCli = await v5Turn("explain the cart for pa built-in cli");
        const paBuiltArgv = lastArgv("fake-agents.js");
        add("PA the built-in plan keeps --auto on the CLI, as in 0.0.184", paBuiltArgv[paBuiltArgv.indexOf("--agent") + 1] === "plan" && paBuiltArgv.includes("--auto") && /cli answer/.test(paBuiltCli.md));

        // A listing that fails never lets an unconfirmed name through (the CLI
        // runs an unknown one as BUILD): plan, and a notice on every such turn.
        const paInDir = async (dir, run) => {
            const saved = vscodeStub.workspace.workspaceFolders;
            vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: dir }, name: path.basename(dir), index: 0 }];
            try {
                return await run();
            } finally {
                vscodeStub.workspace.workspaceFolders = saved;
            }
        };
        const paFailCli = writeFake(
            "fake-agents-fail.js",
            [],
            "if (process.argv.includes('agent') && process.argv.includes('list')) { process.stderr.write('boom'); process.exit(1); }\n" +
            "process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses_pafail', part: { text: 'fail answer' } }) + '\\n');\n"
        );
        Object.assign(settings, { executable: paFailCli, planAgent: "look" });
        const paFailDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-pafail-"));
        const paF1 = await paInDir(paFailDir, () => v5Turn("explain the cart for pa fail one"));
        const paF1Argv = lastArgv("fake-agents-fail.js");
        const paF2 = await paInDir(paFailDir, () => v5Turn("explain the cart for pa fail two"));
        add("PA `opencode agent list` failing: plan, never the unconfirmed name", paF1Argv[paF1Argv.indexOf("--agent") + 1] === "plan" && /fail answer/.test(paF1.md));
        add("PA …and a notice on every such turn", [paF1, paF2].every((t) => /Couldn't list OpenCode's agents to confirm `look`/.test(t.md)));
        Object.assign(settings, { transport: "server", executable: happy });
        v5.agentFail = true;
        const paS1 = await paInDir(paFailDir, () => v5Turn("explain the cart for pa server list fail"));
        add("PA a server that cannot list its agents: plan too, and the notice", lastMsg().body.agent === "plan" && /Couldn't list OpenCode's agents to confirm `look`/.test(paS1.md) && /answered by/.test(paS1.md));
        Object.assign(settings, { transport: "auto", attachDevToServer: true });
        fs.rmSync(argvOf("fake-ok.js"), { force: true });
        const paLF = await paInDir(paFailDir, () => v5Turn("lane a for pa fail | lane b for pa fail", { command: "parallel" }));
        const paLFArgv = lastArgv("fake-ok.js");
        add(
            "PA lanes that cannot confirm planAgent run the built-in plan, with --auto as in 0.0.184",
            paLFArgv[paLFArgv.indexOf("--agent") + 1] === "plan" && paLFArgv.includes("--auto") && /Couldn't list OpenCode's agents to confirm `look`/.test(paLF.md)
        );
        v5.agentFail = false;
        // The server confirmed `look`, then refused the message: the CLI that takes
        // over never confirmed it, so it runs the turn as plan and says so. A refusal
        // (4xx), since a failure that may follow delivery is not rerun at all (PS).
        Object.assign(settings, { transport: "server", executable: agentsFake, planAgent: "look" });
        fs.rmSync(argvOf("fake-agents.js"), { force: true });
        const paModeSaved = v5.mode;
        v5.mode = "refuse-post";
        const paSF = await v5Turn("explain the cart for pa server down");
        v5.mode = paModeSaved;
        const paSFArgv = lastArgv("fake-agents.js");
        add(
            "PA a server that confirmed planAgent, then failed: the CLI runs the turn as plan",
            lastMsg().body.agent === "look" && paSFArgv[paSFArgv.indexOf("--agent") + 1] === "plan" && /cli answer/.test(paSF.md) && /the CLI ran this turn as the built-in `plan`/.test(paSF.md)
        );
        // 0.0.249 PS on 1.x: the message POST answers when the turn ends, so a 500 may
        // follow a run the model already did. Not delivered is unproven: no CLI rerun.
        fs.rmSync(argvOf("fake-agents.js"), { force: true });
        const psPosts = v5.messages.length;
        const psLog = logLines.length;
        v5.mode = "fail-post";
        const ps1 = await v5Turn("explain the cart for ps on one-x");
        v5.mode = paModeSaved;
        add(`PS on 1.x a message POST answered 500 is not run again by the CLI (${v5.messages.length - psPosts} posts)`,
            v5.messages.length - psPosts === 1 && !logLines.slice(psLog).some((l) => /fake-agents\.js run\b|falling back to CLI/.test(l)) && /failed after the message was sent/.test(ps1.md));
        const psPrior = { kind: "plan", sessionId: "ses_ps_existing", cwd: work, turns: 2, model: "oc/server-default", context: 12345, tokensIn: 100, tokensOut: 20, cost: 0.5 };
        const psBefore = v5.messages.length;
        const psSessions = v5.sessions.length;
        v5.mode = "fail-post-missing";
        const psMissing = await v5Turn("explain the existing session", {}, [{ participant: "opencodeCopilotBridge.chat", result: { metadata: psPrior } }]);
        v5.mode = paModeSaved;
        add("PS a post-delivery error mentioning a missing session is not retried on a new session",
            v5.messages.length - psBefore === 1 && v5.sessions.length === psSessions &&
            lastMsg().sid === psPrior.sessionId && /failed after the message was sent/.test(psMissing.md));
        v5.mode = "fail-post";
        const psContinue = await v5Turn("explain the existing session again", {}, [{ participant: "opencodeCopilotBridge.chat", result: { metadata: psPrior } }]);
        v5.mode = paModeSaved;
        const psRecovered = ext.__test.threadSession(v5Hist(psContinue), work);
        add("PS a failed continuing turn retains its previous model, context and totals in thread history",
            psRecovered?.id === psPrior.sessionId && psRecovered.turns === 3 && psRecovered.lastModel === psPrior.model &&
            psRecovered.context === psPrior.context && psRecovered.tokensIn === psPrior.tokensIn && psRecovered.tokensOut === psPrior.tokensOut && psRecovered.cost === psPrior.cost);
        fs.rmSync(paFailDir, { recursive: true, force: true });
        Object.assign(settings, { transport: "server", executable: happy, planAgent: "plan", enforceReadOnly: true });

        // ---- HQ: nobody can answer OpenCode's prompts in a chat turn ----
        const hqRules = (s) =>
            Array.isArray(s.body?.permission) &&
            ["question", "plan_enter", "plan_exit"].every((p) => s.body.permission.some((r) => r.permission === p && r.action === "deny" && r.pattern === "*"));
        add(`HQ every session the bridge creates denies question / plan_enter / plan_exit, as \`opencode run\` does (${v5.sessions.length})`, v5.sessions.length >= 8 && v5.sessions.every(hqRules));

        v5.mode = "asks";
        v5.asks = [
            { type: "permission.asked", properties: { id: "per_p1", permission: "external_directory", patterns: ["/etc/*"] } },
            { type: "question.asked", properties: { id: "que_q1", questions: [{ question: "Tabs or spaces?", header: "Indent", options: [] }, { question: "Which file?", header: "File", options: [] }] } },
            { type: "session.created", properties: { info: { id: "ses_child1", parentID: "@parent" } } },
            { type: "permission.asked", properties: { id: "per_c1", sessionID: "ses_child1", permission: "read", patterns: ["/x/.env"] } },
            { type: "permission.asked", properties: { id: "per_x1", sessionID: "ses_someone_else", permission: "bash", patterns: ["rm -rf /"] }, wait: 300 }
        ];
        // the child's parent is whatever session this turn gets
        const hqCreated = v5.sessions.length;
        v5.asks[2].properties.info.parentID = `ses_v5${hqCreated + 1}`;
        v5.replies.length = 0;
        const hqT0 = Date.now();
        const hq1 = await v5Turn("read /etc/hostname for hq");
        const hqMs = Date.now() - hqT0;
        const rep = (id) => v5.replies.find((r) => r.id === id);
        // Four asks the fake waits up to 3s each for: answered, the turn takes
        // well under one wait (the foreign ask's 300ms is the floor).
        add(`HQ a plan turn's asks are answered, not left to hang (${hqMs}ms)`, /answered by/.test(hq1.md) && hqMs < 2500);
        add(
            "HQ …a read-only turn rejects WITH feedback, so the model carries on",
            rep("per_p1")?.body?.reply === "reject" && rep("per_p1")?.body?.message === P.READ_ONLY && rep("per_p1")?.dir === work
        );
        add(
            "HQ a question is answered with 'ask in your reply', once per question",
            JSON.stringify(rep("que_q1")?.body) === JSON.stringify({ answers: [[P.NO_QUESTIONS], [P.NO_QUESTIONS]] }) && rep("que_q1")?.dir === work
        );
        add("HQ a subagent's ask (the task tool's child session) is answered too", rep("per_c1")?.body?.reply === "reject");
        add("HQ another session's ask is never answered", !rep("per_x1"));

        v5.asks = [{ type: "permission.asked", properties: { id: "per_d1", permission: "external_directory", patterns: ["/tmp/*"] } }];
        v5.replies.length = 0;
        const hq2 = await v5Turn("touch /tmp/x for hq", { command: "dev" });
        add("HQ an editing turn on the server approves once, like `run --auto`", rep("per_d1")?.body?.reply === "once" && !("message" in (rep("per_d1")?.body ?? {})) && /answered by/.test(hq2.md));

        // The pre-1.1 ask event (the ask is the event's own properties) is answered at the
        // session's own route with { response }; a server that sends both shapes is answered once.
        const hqLegacySid = `ses_v5${v5.sessions.length + 1}`;
        v5.asks = [{ type: "permission.updated", properties: { id: "per_l1", type: "bash", pattern: ["rm -rf /tmp/x"], title: "run rm" } }];
        v5.replies.length = 0;
        const hq5 = await v5Turn("legacy ask for hq");
        add(
            "HQ a pre-1.1 permission.updated ask is answered at the session's own route: reject on a read-only turn",
            /answered by/.test(hq5.md) && rep("per_l1")?.kind === "legacy" && rep("per_l1")?.sid === hqLegacySid &&
                JSON.stringify(rep("per_l1")?.body) === JSON.stringify({ response: "reject" }) && rep("per_l1")?.dir === work
        );
        v5.asks = [{ type: "permission.updated", properties: { id: "per_l2", type: "edit", pattern: "src/a.ts", title: "edit a.ts" } }];
        v5.replies.length = 0;
        const hq6 = await v5Turn("legacy edit ask for hq", { command: "dev" });
        add("HQ …an editing turn approves it once", JSON.stringify(rep("per_l2")?.body) === JSON.stringify({ response: "once" }) && /answered by/.test(hq6.md));
        v5.asks = [
            { type: "permission.updated", properties: { id: "per_dup", type: "bash", pattern: "ls" }, wait: 50 },
            { type: "permission.asked", properties: { id: "per_dup", permission: "bash", patterns: ["ls"] }, wait: 50 }
        ];
        v5.replies.length = 0;
        await v5Turn("both shapes for hq");
        add("HQ a server that sends both ask shapes is answered once per request", v5.replies.filter((r) => r.id === "per_dup").length === 1);

        // A reply is not proof: 200/true also answers a reply to an ask that is not pending (#15386).
        // Only permission.replied says it landed; without it the reply is sent once more, then given up on.
        ext.__test.setReplyConfirmWait(300);
        v5.swallow = { per_s1: 1 };
        v5.asks = [{ type: "permission.asked", properties: { id: "per_s1", permission: "external_directory", patterns: ["/etc/*"] }, wait: 5000 }];
        v5.replies.length = 0;
        const hqS1T0 = Date.now();
        const hq7 = await v5Turn("swallowed reply for hq");
        add(
            `HQ a reply the server took (200) but did not apply is sent once more when permission.replied does not come (${Date.now() - hqS1T0}ms)`,
            /answered by/.test(hq7.md) && v5.replies.filter((r) => r.id === "per_s1").length === 2
        );
        v5.asks = [
            { type: "permission.asked", properties: { id: "per_s2", permission: "external_directory", patterns: ["/etc/*"] }, wait: 3000 },
            { type: "message.updated", properties: { info: { id: "msg_idle", role: "user" } }, wait: 900 }
        ];
        v5.replies.length = 0;
        await v5Turn("confirmed reply for hq");
        add("HQ …a confirmed reply is not sent again, however long the turn runs on", v5.replies.filter((r) => r.id === "per_s2").length === 1);
        v5.swallow = { per_s3: 99 };
        v5.asks = [{ type: "permission.asked", properties: { id: "per_s3", permission: "external_directory", patterns: ["/etc/*"] }, wait: 1200 }];
        v5.replies.length = 0;
        const hqLogFrom = logLines.length;
        const hq9 = await v5Turn("never confirmed for hq");
        add(
            "HQ …a reply that is never confirmed is sent once more, not forever, and the log says so",
            /answered by/.test(hq9.md) && v5.replies.filter((r) => r.id === "per_s3").length === 2 &&
                logLines.slice(hqLogFrom).some((l) => /permission per_s3: still no permission\.replied/.test(l))
        );
        v5.swallow = {};
        ext.__test.setReplyConfirmWait();

        // Attached: the CLI answers permission asks itself; questions it never does.
        v5.mode = "answer";
        const attachedFake = (name, query) =>
            writeFake(
                name,
                [],
                "const http = require('http');\n" +
                "const a = process.argv; const url = a[a.indexOf('--attach') + 1]; const sid = a[a.indexOf('--session') + 1];\n" +
                "setTimeout(() => http.get(url + '/__ask?sid=' + sid + '" + query + "', (res) => { res.resume(); res.on('end', () => setTimeout(() => {\n" +
                "  process.stdout.write(JSON.stringify({ type: 'text', sessionID: sid, part: { text: 'attached done' } }) + '\\n'); process.exit(0); }, 700)); }), 300);\n"
            );
        const hqAttached = attachedFake("fake-hq-attached.js", "");
        Object.assign(settings, { transport: "auto", attachDevToServer: true, executable: hqAttached });
        v5.replies.length = 0;
        const hq3 = await v5Turn("fix it attached for hq", { command: "dev" });
        await waitFor(() => !!rep("que_a1"), 1500);
        add("HQ an attached run's question is answered by the bridge", /attached done/.test(hq3.md) && JSON.stringify(rep("que_a1")?.body) === JSON.stringify({ answers: [[P.NO_QUESTIONS]] }));
        add("HQ …but its permission asks are left to the CLI (no double reply)", !rep("per_a1"));
        // The attached CLI's stdout names no model; the session's message.updated
        // does (1.18.32: { sessionID, info }), so the turn records what answered.
        add("DM an attached run records the model that answered, from the session's events", hq3.result?.metadata?.model === "att/m1");
        settings.executable = attachedFake("fake-hq-attached2.js", "&shape=info");
        const hq4 = await v5Turn("fix it attached for dm", { command: "dev" });
        add("DM …also when only the event's info names the session", /attached done/.test(hq4.md) && hq4.result?.metadata?.model === "att/m2");
        Object.assign(settings, { transport: "server", executable: happy });

        // ---- RO: a read-only turn's subagents are read-only ones ----
        // A subagent runs with its own permissions (`general` edits), so a
        // plan turn's session allows `task` only for readOnlySubagents.
        // These are the rules a read-only session gets on a server the bridge
        // started (its explore is read-only by permission), and on any server
        // with enforceReadOnly off. This fake is one the bridge did not start:
        // with enforcement on, read-only turns there start no subagent (RE).
        Object.assign(settings, { transport: "server", executable: happy, planAgent: "plan", enforceReadOnly: false });
        v5.mode = "answer";
        const roTask = (rules) => (Array.isArray(rules) ? rules.filter((r) => r.permission === "task").map((r) => `${r.action}:${r.pattern}`) : []);
        const roFrom = v5.sessions.length;
        const ro1 = await v5Turn("explain the cart for ro one");
        const roS1 = v5.sessions[roFrom];
        add("RO a plan turn's new session denies every subagent but explore (last match wins)", JSON.stringify(roTask(roS1?.body?.permission)) === JSON.stringify(["deny:*", "allow:explore"]) && hqRules(roS1));
        add("PM …so on the server general is denied and explore allowed", v5Decide(roS1.id, "task", "general") === "deny" && v5Decide(roS1.id, "task", "explore") === "allow");
        const roPatch0 = v5.patches.length;
        const ro2 = await v5Turn("now add the test for ro", { command: "dev" }, v5Hist(ro1));
        const roP2 = v5.patches.slice(roPatch0);
        // v212: this asserted the PATCH body had no task rule. OpenCode APPENDS a
        // PATCH (1.19.0, measured), so the read-only rules stayed last and /dev
        // kept them: the effect, read back from the merged rules, is the check.
        add(
            "RO the next turn in that session, /dev, PATCHes the headless rules back and lifts the read-only limit (subagents unrestricted)",
            /answered by/.test(ro2.md) && roP2.length === 1 && roP2[0].path === `/session/${roS1.id}` && roP2[0].dir === work &&
                hqRules({ body: roP2[0].body }) && v5Decide(roS1.id, "task", "general") === "allow" && v5Decide(roS1.id, "task", "explore") === "allow"
        );
        const ro3 = await v5Turn("and explain it again for ro", {}, v5Hist(ro1, ro2));
        const ro4 = await v5Turn("once more for ro", {}, v5Hist(ro1, ro2, ro3));
        const roP3 = v5.patches.slice(roPatch0 + 1);
        add("RO …a plan turn after it restores the read-only rules, and a second plan turn PATCHes nothing", /answered by/.test(ro4.md) && roP3.length === 1 && JSON.stringify(roTask(roP3[0].body.permission)) === JSON.stringify(["deny:*", "allow:explore"]));
        add("PM …and on the server general is denied again, explore allowed", v5Decide(roS1.id, "task", "general") === "deny" && v5Decide(roS1.id, "task", "explore") === "allow");
        const roLen = (roS1?.body?.permission ?? []).length;
        const devLen = ext.__test.turnPermission(false).length + 1;
        add(`PM rules grow by one PATCH per kind switch, never per turn (${(v5.rules[roS1.id] ?? []).length} rules, ≤ ${roLen * 2 + devLen})`, (v5.rules[roS1.id] ?? []).length <= roLen * 2 + devLen);
        // A session from an earlier window: this one never saw its rules, so
        // the first /dev turn reads them before it PATCHes.
        const pmRo = [...ext.__test.turnPermission(false), { permission: "task", action: "deny", pattern: "*" }, { permission: "task", action: "allow", pattern: "explore" }];
        const pmOld = (sid) => ({ result: { metadata: { kind: "plan", agent: "plan", sessionId: sid, cwd: work, turns: 3 } } });
        v5.rules.ses_pm_ro = [...pmRo];
        v5.rules.ses_pm_free = [...ext.__test.turnPermission(false)];
        const pmPatch0 = v5.patches.length;
        await v5Turn("edit it for pm ro", { command: "dev" }, v5Hist(pmOld("ses_pm_ro")));
        await v5Turn("edit it for pm free", { command: "dev" }, v5Hist(pmOld("ses_pm_free")));
        add("PM a session an earlier window made read-only gets its subagents back on its first /dev turn here", v5Decide("ses_pm_ro", "task", "general") === "allow");
        add(
            "PM …one that carries no task rule gets none: the dev agent's own rules decide",
            v5Decide("ses_pm_free", "task", "general") === "agent" && v5.patches.slice(pmPatch0).filter((x) => x.path === "/session/ses_pm_free").every((x) => roTask(x.body.permission).length === 0)
        );
        const pmFrom = v5.sessions.length;
        await v5Turn("start fresh editing for pm", { command: "dev" });
        add("PM a session /dev creates carries no task rule", v5.sessions.length === pmFrom + 1 && roTask(v5.sessions[pmFrom].body?.permission).length === 0 && v5Decide(v5.sessions[pmFrom].id, "task", "general") === "agent");
        // "Gets them back" means the dev agent's own `task` rules, not every
        // subagent: the restore re-applies what GET /agent lists for it.
        settings.devAgent = "strict";
        const pmS1 = await v5Turn("explain the cart for pm strict");
        const pmS2 = await v5Turn("edit it for pm strict", { command: "dev" }, v5Hist(pmS1));
        const pmSid = pmS1.result?.metadata?.sessionId;
        settings.devAgent = "build";
        add(
            "PM …after a plan turn, /dev as `strict` gets what strict allows (docs) and keeps what it denies (general)",
            /answered by/.test(pmS2.md) && v5Decide(pmSid, "task", "docs") === "allow" && v5Decide(pmSid, "task", "general") === "deny" && v5Decide(pmSid, "task", "explore") === "allow"
        );
        settings.readOnlySubagents = [];
        const safetyBuild = await v5Turn("edit again with build", { command: "dev" }, v5Hist(pmS1, pmS2));
        add("PM switching strict to build restores build permissions", /answered by/.test(safetyBuild.md) && v5Decide(pmSid, "task", "general") === "allow");
        settings.devAgent = "strict";
        const safetyStrict = await v5Turn("edit again with strict", { command: "dev" }, v5Hist(pmS1, pmS2, safetyBuild));
        add("PM switching build to strict restores strict restrictions", /answered by/.test(safetyStrict.md) && v5Decide(pmSid, "task", "general") === "deny");
        const safetyPatches = v5.patches.length;
        await v5Turn("edit once more with strict", { command: "dev" }, v5Hist(pmS1, pmS2, safetyBuild, safetyStrict));
        add("PM repeated same-agent dev turns do not append rules", v5.patches.length === safetyPatches);
        settings.devAgent = "missing-safety-agent";
        const safetyMessages = v5.messages.length;
        const safetyLog = logLines.length;
        const safetyMissing = await v5Turn("edit with an unavailable agent", { command: "dev" }, v5Hist(pmS1, pmS2));
        add("PM unverified restoration sends neither a message nor a CLI fallback", v5.messages.length === safetyMessages && !logLines.slice(safetyLog).some((l) => /fake-ok\.js run\b/.test(l)) && /permission/i.test(safetyMissing.md));
        // v214: nothing reached OpenCode, so Continue would send "continue" to a
        // session that never got the task. Retry resends the words; New session
        // gets a session with its rules at creation.
        const safetyChips = global.__participant.followupProvider.provideFollowups(safetyMissing.result, {}, stream().token) || [];
        const safetyRetry = safetyChips.find((c) => /Retry/.test(c.label));
        add(
            `PM …and says nothing was sent: Retry resends the words, then New session, never Continue (${safetyChips.map((c) => c.label).join(" | ")})`,
            /Nothing was sent/.test(safetyMissing.md) && !/failed to start/.test(safetyMissing.md) &&
            safetyRetry?.prompt === "edit with an unavailable agent" && safetyRetry?.command === "dev" &&
            safetyChips.some((c) => /New session/.test(c.label)) && !safetyChips.some((c) => /Continue/.test(c.label))
        );
        settings.devAgent = "build";
        for (const scenario of ["missing-permission", "malformed-permission", "discovery-failure"]) {
            settings.devAgent = `safety-${scenario}`;
            v5.agentOverride = [{ name: settings.devAgent, mode: "primary", ...(scenario === "malformed-permission" ? { permission: [{ permission: "task", pattern: "*", action: "invalid" }] } : {}) }];
            v5.agentFail = scenario === "discovery-failure";
            const messagesBefore = v5.messages.length;
            const patchesBefore = v5.patches.length;
            await v5Turn("verify restoration fails closed", { command: "dev" }, v5Hist(pmS1, pmS2));
            add(`PM ${scenario} blocks sends without appending permissive rules`, v5.messages.length === messagesBefore && v5.patches.length === patchesBefore);
        }
        v5.agentOverride = undefined;
        v5.agentFail = false;
        settings.devAgent = "build";
        const reviewAgents = require(path.join(repoDir, "out", "agents.js"));
        add("PM invalid permission actions are rejected", !reviewAgents.isPermissionRule({ permission: "task", pattern: "*", action: "invalid" }));
        v5.agentOverride = [{ name: "invalid-action", permission: [{ permission: "task", pattern: "*", action: "invalid" }] }];
        const reviewInvalid = await reviewAgents.listAgents(`${work}-invalid-action`, `http://127.0.0.1:${v5Server.address().port}`);
        add("PM GET agent with an invalid action exposes no authoritative permissions", reviewInvalid?.[0]?.name === "invalid-action" && reviewInvalid[0].permission === undefined);
        v5.agentOverride = undefined;
        const reviewDeleted = await v5Turn("recover the deleted session", { command: "plan" }, v5Hist(pmOld("ses_review_deleted")));
        add("FC a deleted session during permission preparation recovers to a fresh session", /answered by/.test(reviewDeleted.md) && reviewDeleted.result?.metadata?.sessionId !== "ses_review_deleted");
        const reviewDeletedDev = await v5Turn("recover the deleted editing session", { command: "dev" }, v5Hist(pmOld("ses_review_deleted")));
        add("FC a deleted session during permission discovery recovers to a fresh editing session", /answered by/.test(reviewDeletedDev.md) && reviewDeletedDev.result?.metadata?.sessionId !== "ses_review_deleted");
        for (const kind of ["plan", "dev"]) {
            const sid = `ses_safety_patch_${kind}`;
            v5.rules[sid] = kind === "dev" ? [...pmRo] : [...ext.__test.turnPermission(false)];
            const beforeMessages = v5.messages.length;
            const beforeLog = logLines.length;
            v5.patchFail = true;
            await v5Turn("check permission failure boundary", { command: kind }, v5Hist(pmOld(sid)));
            add(`PM failed ${kind} permission PATCH blocks messages and CLI fallback`, v5.messages.length === beforeMessages && !logLines.slice(beforeLog).some((l) => /fake-ok\.js run\b/.test(l)));
            v5.patchFail = false;
            const beforeRetry = v5.patches.length;
            await v5Turn("retry the permission update", { command: kind }, v5Hist(pmOld(sid)));
            add(`PM successful ${kind} retry PATCHes before sending`, v5.patches.length === beforeRetry + 1 && v5.messages.length === beforeMessages + 1);
        }
        const roFrom2 = v5.sessions.length;
        await v5Turn("explain the cart for ro none");
        add("RO readOnlySubagents [] denies every subagent on a read-only turn", JSON.stringify(roTask(v5.sessions[roFrom2]?.body?.permission)) === JSON.stringify(["deny:*"]));
        settings.readOnlySubagents = ["explore"];
        add("RO turnPermission(false) is exactly the headless rules", JSON.stringify(ext.__test.turnPermission(false)) === JSON.stringify(v5.sessions[0].body.permission.filter((r) => r.permission !== "task")));

        // ---- RE: read-only by permission (0.0.215) ----
        // This fake is a server the bridge did not start: its agents keep their
        // own rules (1.19.0's explore runs any command), so read-only turns there
        // start no subagent, and put no bash/edit deny on the session — a task
        // child inherits every deny, so one would stop later /dev subagents.
        settings.enforceReadOnly = true;
        const v5Base = `http://127.0.0.1:${v5Server.address().port}`;
        const reFrom = v5.sessions.length;
        const re1 = await v5Turn("find the cart handlers [[delegate:explore]] [[cmd:echo hi > notes.txt]]");
        const reS = v5.sessions[reFrom];
        const reW = v5.delegations[v5.delegations.length - 1];
        add(
            `RE a read-only turn on a server the bridge did not start starts no subagent, explore included (explore: ${reW?.started})`,
            /answered by/.test(re1.md) && JSON.stringify(roTask(reS?.body?.permission)) === JSON.stringify(["deny:*"]) && reW?.agent === "explore" && reW?.started === "deny" && !(await ext.__test.readOnlyReach(v5Base, work)).planEnforced
        );
        add("RE …and leaves bash and edit to the agent: no deny a later subagent would inherit", !(reS?.body?.permission ?? []).some((r) => r.permission === "bash" || r.permission === "edit"));
        const re2 = await v5Turn("now fix the cart for re [[delegate:general]] [[cmd:echo hi > notes.txt]]", { command: "dev" }, v5Hist(re1));
        const reD = v5.delegations[v5.delegations.length - 1];
        add(
            `RE the next /dev turn's subagent can still write (general: started ${reD?.started}, echo > file ${reD?.decision})`,
            /answered by/.test(re2.md) && reD?.parent === reS?.id && reD?.agent === "general" && reD?.started === "allow" && reD?.decision === "allow"
        );
        add("RE unverified evidence belongs to the read-only turn, never the following dev turn", /no verified shell-free read-only rules/.test(re1.md) && !/no verified shell-free read-only rules/.test(re2.md));
        // A server another window of the bridge started on the shared port: its
        // `plan` lists the marker rule, so its read-only turns may start explore.
        const reDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-remark-"));
        const reFolders = vscodeStub.workspace.workspaceFolders;
        vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: reDir }, name: path.basename(reDir), index: 0 }];
        const reMarked = (names) => V5_AGENTS.map((a) => (names.includes(a.name) ? { ...a, permission: [{ permission: "*", pattern: "*", action: "deny" }, { permission: "ocb-enforced", pattern: "*", action: "deny" }, { permission: "bash", pattern: "*", action: "deny" }] } : a));
        v5.agentOverride = reMarked(["plan", "explore"]);
        const reCalls = v5.agentCalls.length;
        const reMFrom = v5.sessions.length;
        await v5Turn("explain the cart for re marked");
        add(
            "RE a server whose plan lists the overrides' marker (another window started it) may start explore: one GET /agent, in this folder",
            JSON.stringify(roTask(v5.sessions[reMFrom]?.body?.permission)) === JSON.stringify(["deny:*", "allow:explore"]) && v5.agentCalls.length === reCalls + 1 && v5.agentCalls[reCalls] === reDir
        );
        await v5Turn("explain the cart again for re marked");
        add("RE …and that answer is kept a minute (no lookup per turn)", v5.agentCalls.length === reCalls + 1);
        for (const variant of ["marker-only", "late-allow", "marker-last"]) {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-repolicy-"));
            vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: dir }, name: path.basename(dir), index: 0 }];
            v5.agentOverride = reMarked(["plan", "explore"]).map((a) => ({ ...a, permission: variant === "marker-only"
                ? [{ permission: "ocb-enforced", pattern: "*", action: "deny" }]
                : [...(a.permission ?? []), { permission: "bash", pattern: variant === "late-allow" ? "git *" : "ocb-enforced", action: variant === "late-allow" ? "allow" : "deny" }] }));
            const before = v5.sessions.length;
            const sentBefore = v5.messages.length;
            const result = await v5Turn(`explain policy variant ${variant}`);
            if (variant === "marker-last") {
                // 0.0.216's shape from an older window: every bash rule denies, but the tool is still offered.
                add(`RE ${variant} cannot prove shell removal or permit delegation`, JSON.stringify(roTask(v5.sessions[before]?.body?.permission)) === JSON.stringify(["deny:*"]) && /no verified shell-free read-only rules/.test(result.md));
            } else {
                // 0.0.219: the bridge's own overrides with something given back refuse the turn before any session or message.
                const named = variant === "late-allow" ? /`bash git \*: allow`/ : /no `\*: deny`/;
                add(
                    `RE ${variant}: overrides reopened on a bridge server refuse the turn, nothing sent (sessions +${v5.sessions.length - before}, messages +${v5.messages.length - sentBefore})`,
                    v5.sessions.length === before && v5.messages.length === sentBefore && /Nothing was sent: OpenCode's configuration gives `plan` back/.test(result.md) && named.test(result.md)
                );
            }
            fs.rmSync(dir, { recursive: true, force: true });
        }
        // RX on the server path: an MCP key a config file keeps after the bridge's
        // `*: deny` on a bridge server refuses the turn before any session or message.
        {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-rxsrv-"));
            vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: dir }, name: path.basename(dir), index: 0 }];
            v5.agentOverride = reMarked(["plan", "explore"]).map((a) => (a.name === "plan" ? { ...a, permission: [...a.permission, { permission: "github_*", pattern: "*", action: "allow" }] } : a));
            const before = v5.sessions.length;
            const sentBefore = v5.messages.length;
            const rxSrv = await v5Turn("explain the cart for rx server mcp");
            add(
                `RX server: an MCP tool reopened on the bridge's plan refuses the turn, nothing sent (sessions +${v5.sessions.length - before}, messages +${v5.messages.length - sentBefore})`,
                v5.sessions.length === before && v5.messages.length === sentBefore && /`github_\*: allow`/.test(rxSrv.md) && rxSrv.result?.metadata?.notSent === true
            );
            // A fresh folder per scenario: GET /agent answers are kept a minute per folder.
            const subDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-rxsub-"));
            v5.agentOverride = reMarked(["plan", "explore"]).map((a) => (a.name === "explore" ? { ...a, permission: [...a.permission, { permission: "github_*", pattern: "*", action: "allow" }] } : a));
            const reach = await ext.__test.readOnlyReach(v5Base, subDir);
            fs.rmSync(subDir, { recursive: true, force: true });
            add("RX server: a reopened subagent is withheld (session rules can), the turn itself still runs", reach.planEnforced && reach.allowed.length === 0);
            settings.planAgent = "look";
            const lookDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-rxlook-"));
            vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: lookDir }, name: path.basename(lookDir), index: 0 }];
            v5.agentOverride = V5_AGENTS.map((a) => (a.name === "look" ? { ...a, permission: [{ permission: "*", pattern: "*", action: "deny" }, { permission: "read", pattern: "*", action: "allow" }, { permission: "github_*", pattern: "*", action: "allow" }] } : a));
            const look1 = await v5Turn("explain the cart for rx custom one");
            const look2 = await v5Turn("explain the cart for rx custom two");
            add(
                "RX a custom planAgent keeps its own rules: it runs, and the chat names what they allow, once",
                /answered by/.test(look1.md) && /`look` is a custom agent: its own rules apply, and they allow `github_\*: allow`/.test(look1.md) && /answered by/.test(look2.md) && !/custom agent/.test(look2.md)
            );
            const cleanDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-rxclean-"));
            vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: cleanDir }, name: path.basename(cleanDir), index: 0 }];
            v5.agentOverride = V5_AGENTS.map((a) => (a.name === "look" ? { ...a, permission: [{ permission: "*", pattern: "*", action: "deny" }, { permission: "read", pattern: "*", action: "allow" }] } : a));
            const notedSaved = globalMemento.get("shellFreeReadOnlyNoted");
            globalMemento.delete("shellFreeReadOnlyNoted");
            const look3 = await v5Turn("explain the cart for rx custom clean");
            const notedAfter = globalMemento.get("shellFreeReadOnlyNoted");
            globalMemento.set("shellFreeReadOnlyNoted", notedSaved);
            add("RX a clean custom planAgent gets neither a warning nor the bridge's own read-only note (nor uses it up)", /answered by/.test(look3.md) && !/custom agent|read-only by permission now/.test(look3.md) && !notedAfter);
            settings.planAgent = "plan";
            for (const d of [dir, lookDir, cleanDir]) fs.rmSync(d, { recursive: true, force: true });
        }
        const subTaskAllowDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-retask-"));
        vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: subTaskAllowDir }, name: path.basename(subTaskAllowDir), index: 0 }];
        v5.agentOverride = reMarked(["plan", "explore"]).map((a) => (a.name === "explore" ? { ...a, permission: [...(a.permission ?? []), { permission: "task", pattern: "*", action: "allow" }] } : a));
        const subTaskReach = await ext.__test.readOnlyReach(v5Base, subTaskAllowDir);
        add("RE a subagent whose final task rule is not `* deny` is withheld from read-only delegation", subTaskReach.planEnforced && subTaskReach.allowed.length === 0);
        fs.rmSync(subTaskAllowDir, { recursive: true, force: true });
        const customLookDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-relook-"));
        vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: customLookDir }, name: path.basename(customLookDir), index: 0 }];
        settings.planAgent = "look";
        v5.agentOverride = V5_AGENTS.map((a) => (a.name === "look" ? { ...a, permission: [{ permission: "*", pattern: "*", action: "deny" }, { permission: "read", pattern: "*", action: "allow" }] } : a));
        const customLookRes = await v5Turn("explain custom look with writer denies");
        add("RE a custom planAgent (`look`) whose rules deny writers gets no false unverified server warning", /answered by/.test(customLookRes.md) && !/no verified shell-free read-only rules|not verified/.test(customLookRes.md));
        settings.planAgent = "plan";
        fs.rmSync(customLookDir, { recursive: true, force: true });
        const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-reoutput-"));
        v5.agentOverride = reMarked(["plan", "explore"]).map((a) => ({ ...a, permission: [...(a.permission ?? []), { permission: "external_directory", pattern: `${outputDir}/*`, action: "allow" }] }));
        const outputReach = await ext.__test.readOnlyReach(v5Base, outputDir);
        add("RE OpenCode's tool-output read reach does not invalidate shell-free agent permissions", outputReach.planEnforced && JSON.stringify(outputReach.allowed) === JSON.stringify(["explore"]));
        fs.rmSync(outputDir, { recursive: true, force: true });
        const literalDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-reliteral-"));
        vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: literalDir }, name: path.basename(literalDir), index: 0 }];
        const literalLogFrom = logLines.length;
        settings.readOnlySubagents = ["*", "gen?ral", "build", "general", " explore ", "explore"];
        v5.agentOverride = reMarked(["plan", "explore"]);
        const literalStart = v5.sessions.length;
        await v5Turn("explain literal subagent wire rules");
        add(
            "RE wildcard and primary/dev subagents never reach session creation and are logged once; literals appear once",
            JSON.stringify(roTask(v5.sessions[literalStart]?.body?.permission)) === JSON.stringify(["deny:*", "allow:explore"]) &&
                logLines.slice(literalLogFrom).some((l) => /readOnlySubagents: \*, gen\?ral, build, general is a wildcard or primary\/dev agent; left out/.test(l))
        );
        settings.readOnlySubagents = ["explore"];
        fs.rmSync(literalDir, { recursive: true, force: true });
        // Its plan has the overrides but explore not (readOnlySubagents changed
        // after it started): explore is left out, and said in the log only.
        const reDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-remark-"));
        vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: reDir2 }, name: path.basename(reDir2), index: 0 }];
        v5.agentOverride = reMarked(["plan"]);
        const reM2From = v5.sessions.length;
        const reM2Log = logLines.length;
        const reM2 = await v5Turn("explain the cart for re half marked");
        add(
            "RE …a subagent its server lacks the overrides for is left out, logged, with no chat line (plan is read-only there)",
            JSON.stringify(roTask(v5.sessions[reM2From]?.body?.permission)) === JSON.stringify(["deny:*"]) &&
                logLines.slice(reM2Log).some((l) => /explore: not read-only by permission on http:\/\/127\.0\.0\.1:\d+ \(it started before readOnlySubagents changed: restart it\) — left out of read-only turns/.test(l)) &&
                !/without the bridge's read-only rules/.test(reM2.md)
        );
        fs.rmSync(reDir2, { recursive: true, force: true });
        // Concurrent listAgents deduplication: N simultaneous readOnlyReach calls on a cold directory fire only one GET /agent.
        const dedupDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-rededup-"));
        v5.agentOverride = reMarked(["plan", "explore"]);
        const dedupBefore = v5.agentCalls.length;
        await Promise.all([ext.__test.readOnlyReach(v5Base, dedupDir), ext.__test.readOnlyReach(v5Base, dedupDir), ext.__test.readOnlyReach(v5Base, dedupDir)]);
        add("RE concurrent readOnlyReach calls on a cold directory share one in-flight GET /agent request", v5.agentCalls.length === dedupBefore + 1);
        fs.rmSync(dedupDir, { recursive: true, force: true });
        // Task 4 boundary checks:
        // (1) Unenforced adopted server twice: both turns emit the unverified warning and do not mark shellFreeReadOnlyNoted.
        // (2) Switching to an enforced endpoint emits the one-time notice once, marks shellFreeReadOnlyNoted, and does not repeat on the next enforced turn.
        const lifecycleDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-relife-"));
        vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: lifecycleDir }, name: path.basename(lifecycleDir), index: 0 }];
        globalMemento.delete("shellFreeReadOnlyNoted");
        v5.agentOverride = V5_AGENTS;
        const unv1 = await v5Turn("explain lifecycle unverified 1");
        const unv2 = await v5Turn("explain lifecycle unverified 2");
        add(
            "RE two consecutive read-only turns on an unenforced server both emit the unverified notice and leave shellFreeReadOnlyNoted unset",
            /no verified shell-free read-only rules for `plan`/.test(unv1.md) &&
                /no verified shell-free read-only rules for `plan`/.test(unv2.md) &&
                globalMemento.get("shellFreeReadOnlyNoted") === undefined
        );
        const lifecycleEnfDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-relife-enf-"));
        vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: lifecycleEnfDir }, name: path.basename(lifecycleEnfDir), index: 0 }];
        v5.agentOverride = reMarked(["plan", "explore"]);
        const enf1 = await v5Turn("explain lifecycle enforced 1");
        const enf2 = await v5Turn("explain lifecycle enforced 2");
        add(
            "RE switching from an unenforced server to an enforced one emits the one-time notice once and sets shellFreeReadOnlyNoted",
            /Plan turns are read-only by permission now/.test(enf1.md) &&
                !/Plan turns are read-only by permission now/.test(enf2.md) &&
                globalMemento.get("shellFreeReadOnlyNoted") === true
        );
        fs.rmSync(lifecycleDir, { recursive: true, force: true });
        fs.rmSync(lifecycleEnfDir, { recursive: true, force: true });
        // (3) Custom planAgent fallback to `plan` on an enforced server is enforced as `plan`; an unverified custom `look` (allowing edit) names `look` once.
        const fbDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-refb-"));
        vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: fbDir }, name: path.basename(fbDir), index: 0 }];
        settings.planAgent = "nonexistent-agent";
        v5.agentOverride = reMarked(["plan", "explore"]);
        const fbTurn = await v5Turn("explain fallback planAgent enforcement");
        settings.planAgent = "look";
        const lookUnvDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-relook-unv-"));
        vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: lookUnvDir }, name: path.basename(lookUnvDir), index: 0 }];
        v5.agentOverride = V5_AGENTS;
        const lookUnv1 = await v5Turn("explain unverified custom look 1");
        const lookUnv2 = await v5Turn("explain unverified custom look 2");
        settings.planAgent = "plan";
        add(
            "RE a missing custom planAgent falling back to `plan` uses `plan`'s enforcement; an unverified custom `look` warns once per endpoint",
            !/no verified shell-free read-only rules|not verified/.test(fbTurn.md) &&
                /`look` is a custom agent whose read-only permissions are not verified by the bridge/.test(lookUnv1.md) &&
                !/`look` is a custom agent whose read-only permissions are not verified by the bridge/.test(lookUnv2.md)
        );
        fs.rmSync(fbDir, { recursive: true, force: true });
        fs.rmSync(lookUnvDir, { recursive: true, force: true });
        // (4) /parallel on an unenforced server surfaces the unverified notice; coldEnforcement checks all writer tools.
        const parUnvDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-repar-"));
        vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: parUnvDir }, name: path.basename(parUnvDir), index: 0 }];
        v5.agentOverride = V5_AGENTS;
        const parUnv = stream();
        await global.__handler({ prompt: "check a | check b", command: "parallel" }, { history: [] }, parUnv.response, parUnv.token);
        const parUnvMd = parUnv.chatMarkdown.join("");
        add(
            "RE read-only /parallel on an unenforced server surfaces the unverified notice and coldEnforcement rejects writer-allowing configs",
            /no verified shell-free read-only rules for `plan`/.test(parUnvMd) &&
                ext.__test.coldEnforcement(ext.__test.enforcedConfigContent("{}"), "plan").kind === "enforced" &&
                ext.__test.coldEnforcement(JSON.stringify({ agent: { plan: { permission: { "*": "deny", "ocb-enforced": "deny", bash: "deny", edit: "allow" } } } }), "plan").kind === "unverified"
        );
        fs.rmSync(parUnvDir, { recursive: true, force: true });
        v5.agentOverride = undefined;
        vscodeStub.workspace.workspaceFolders = reFolders;
        fs.rmSync(reDir, { recursive: true, force: true });
        settings.enforceReadOnly = false;
        const reOff = await ext.__test.readOnlyReach(v5Base, work);
        add("RE enforceReadOnly false: literal subagents remain available without claiming enforcement", !reOff.planEnforced && JSON.stringify(reOff.allowed) === JSON.stringify(["explore"]) && ext.__test.enforcedConfigContent(undefined) === undefined);
        settings.enforceReadOnly = true;
        // What a process the bridge starts merges over its config (OPENCODE_CONFIG_CONTENT).
        const reCfg = JSON.parse(ext.__test.enforcedConfigContent(undefined) ?? "{}");
        const rePlan = reCfg.agent?.plan?.permission ?? {};
        const reExplore = reCfg.agent?.explore?.permission ?? {};
        const reKeys = (o) => Object.keys(o ?? {});
        const reShell = (command) => v5Eval(typeof rePlan.bash === "string" ? [{ permission: "bash", pattern: "*", action: rePlan.bash }] : Object.entries(rePlan.bash ?? {}).map(([pattern, action]) => ({ permission: "bash", pattern, action })), "bash", command);
        add(
            "RE the overrides: plan denies anything unlisted first (MCP, Code Mode), explicitly denies writers, reads, searches and the web, delegates only to explore",
            reKeys(rePlan)[0] === "*" && rePlan["*"] === "deny" && rePlan.edit === "deny" && rePlan.write === "deny" && rePlan["ocb-enforced"] === "deny" && rePlan.bash === "deny" &&
                rePlan.read?.["*.env"] === "deny" && rePlan.read?.["*.env.example"] === "allow" &&
                rePlan.webfetch === "allow" && rePlan.websearch === "allow" && JSON.stringify(rePlan.task) === JSON.stringify({ "*": "deny", explore: "allow" })
        );
        add(
            "RE shell is withheld: scalar `bash: deny` replaces any config map, including external helpers and parser edges",
            rePlan.bash === "deny" && rePlan["ocb-enforced"] === "deny" &&
                ["git status", "git diff --no-index --ext-diff a b", "> sentinel", "git diff --no-index -- a b"].every((c) => reShell(c) === "deny")
        );
        settings.readOnlySubagents = ["*", "gen?ral", "build", "general", " explore ", "explore", "team/look"];
        const reLiteral = JSON.parse(ext.__test.enforcedConfigContent("{}"));
        add("RE subagent overrides use deduplicated literal names only and exclude build/general", JSON.stringify(Object.keys(reLiteral.agent)) === JSON.stringify(["plan", "explore", "team/look"]) && JSON.stringify(reLiteral.agent.plan.permission.task) === JSON.stringify({ "*": "deny", explore: "allow", "team/look": "allow" }));
        settings.readOnlySubagents = ["explore"];
        add("RE …and explore gets the same rules, with no subagents of its own", reExplore["*"] === "deny" && reExplore.task === "deny" && JSON.stringify(reExplore.bash) === JSON.stringify(rePlan.bash));
        const reMerged = JSON.parse(ext.__test.enforcedConfigContent(JSON.stringify({ model: "p/m", agent: { plan: { model: "x/y", permission: { edit: "allow" } }, build: { model: "b/c" } } })) ?? "{}");
        add(
            "RE a user's own OPENCODE_CONFIG_CONTENT is kept; only the read-only agents' permission is replaced",
            reMerged.model === "p/m" && reMerged.agent?.plan?.model === "x/y" && reMerged.agent?.plan?.permission?.edit === "deny" && reMerged.agent?.plan?.permission?.["*"] === "deny" &&
                JSON.stringify(reMerged.agent?.build) === JSON.stringify({ model: "b/c" })
        );
        add("RE …and one that is not a JSON object is left alone (no overrides)", ext.__test.enforcedConfigContent("[1]") === undefined && ext.__test.enforcedConfigContent("{not json") === undefined);
        const reEnvBefore = process.env.OPENCODE_CONFIG_CONTENT;
        const reTransport = settings.transport;
        settings.transport = "cli";
        process.env.OPENCODE_CONFIG_CONTENT = "{not json";
        const invalidHost = hostStream();
        const invalidResult = await invalidHost.invoke((api, token) => global.__handler({ prompt: "explain malformed inherited config evidence" }, { history: [] }, api, token));
        await invalidResult.handlerTask;
        const invalidText = invalidHost.main.parts.filter((p) => p.kind === "markdownContent").map((p) => p.content).join("");
        add("RE malformed inherited config never receives an enforcement success notice", /Read-only permissions could not be verified/.test(invalidText) && !/Plan turns are read-only by permission now/.test(invalidText));
        settings.transport = reTransport;
        if (reEnvBefore === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
        else process.env.OPENCODE_CONFIG_CONTENT = reEnvBefore;
        // readOnlyTools: MCP tools by permission name (1.19.0 names gitScan `git-scan_gitScan`, measured).
        add("RE readOnlyTools: the bridge's gitScan stays usable on read-only turns (right after `*`)", reKeys(rePlan)[1] === "git-scan_gitScan" && rePlan["git-scan_gitScan"] === "allow" && reExplore["git-scan_gitScan"] === "allow");
        settings.readOnlyTools = ["jira_get*", "*", "e*", "bash", " "];
        const reTools = JSON.parse(ext.__test.enforcedConfigContent(undefined) ?? "{}").agent?.plan?.permission ?? {};
        add(
            "RE …a name that would allow a tool that writes, runs or delegates is left out, wildcards included",
            reTools["jira_get*"] === "allow" && reTools["*"] === "deny" && reTools["e*"] === undefined && reTools.bash === "deny" && !Object.keys(reTools).includes(" ") &&
                logLines.some((l) => /readOnlyTools: \*, e\*, bash would allow a tool that writes, runs or delegates; left out/.test(l))
        );
        settings.readOnlyTools = ["git-scan_gitScan"];

        // ---- SC: what the subagents cost joins the turn ----
        v5.mode = "asks";
        const scSid = `ses_v5${v5.sessions.length + 1}`;
        v5.asks = [
            { type: "session.created", properties: { info: { id: "ses_sc_kid", parentID: scSid } } },
            { type: "message.updated", properties: { sessionID: "ses_sc_kid", info: { id: "msg_k1", sessionID: "ses_sc_kid", role: "assistant", cost: 0.01 } }, wait: 1 },
            { type: "message.updated", properties: { sessionID: "ses_sc_kid", info: { id: "msg_k1", sessionID: "ses_sc_kid", role: "assistant", cost: 0.02 } }, wait: 1 },
            { type: "message.updated", properties: { sessionID: scSid, info: { id: "msg_root", sessionID: scSid, role: "assistant", cost: 7 } }, wait: 1 },
            { type: "message.updated", properties: { sessionID: "ses_stranger", info: { id: "msg_x", sessionID: "ses_stranger", role: "assistant", cost: 3 } }, wait: 1 }
        ];
        const scLog = logLines.length;
        const sc1 = await v5Turn("explain with a subagent for sc");
        const scLine = logLines.slice(scLog).find((l) => /metrics first byte/.test(l)) || "";
        add(`SC a subagent's cost is counted once per message (last value), never the root's or a stranger's (${scLine.slice(scLine.indexOf("cost:"))})`, /answered by/.test(sc1.md) && /cost: \$0\.0200 \(subagents 1: \$0\.0200\)/.test(scLine));
        v5.asks = [];

        // ---- AT: stopping a run stops its subagents ----
        v5.mode = "heartbeat";
        settings.idleTimeoutMs = 1200;
        const atSid = `ses_v5${v5.sessions.length + 1}`;
        v5.preEmit = [{ type: "session.created", properties: { info: { id: "ses_at_kid", parentID: "@sid" } } }];
        v5.children[atSid] = [{ id: "ses_at_listed" }];
        v5.aborts.length = 0;
        await v5Turn("explain slowly for at");
        await waitFor(() => v5.aborts.includes("ses_at_kid") && v5.aborts.includes("ses_at_listed"), 3000);
        add(
            `AT an idle-capped server run aborts its subagent sessions too: seen on the stream and listed by /children (${v5.aborts.join(",")})`,
            v5.aborts[0] === atSid && v5.aborts.includes("ses_at_kid") && v5.aborts.includes("ses_at_listed")
        );
        v5.preEmit = [];
        settings.idleTimeoutMs = 0;
        v5.mode = "answer";

        // ---- LA: `a:<agent>` per lane ----
        add(
            "LA lane prefixes parse in either order; `a: x` is prose, a nested name is a name",
            JSON.stringify(ext.__test.splitLanePrefixes("a:look m:tundra read the logs")) === JSON.stringify({ model: "tundra", agent: "look", task: "read the logs" }) &&
                JSON.stringify(ext.__test.splitLanePrefixes("m:tundra a:team/look: read")) === JSON.stringify({ model: "tundra", agent: "team/look", task: "read" }) &&
                JSON.stringify(ext.__test.splitLanePrefixes("a: the bug in auth")) === JSON.stringify({ task: "a: the bug in auth" }) &&
                JSON.stringify(ext.__test.splitLanePrefixes("agent: look review auth")) === JSON.stringify({ agent: "look", task: "review auth" })
        );
        Object.assign(settings, { transport: "auto", attachDevToServer: true, executable: happy, planAgent: "plan" });
        fs.rmSync(path.join(work, "fake-ok.js.argv"), { force: true });
        const laLog = logLines.length;
        const la1 = await v5Turn("a:look lane one for la | a:explore lane two for la | a:ghost lane three for la | a:title lane four", { command: "parallel" });
        const laArgv = lastArgv("fake-ok.js");
        const laRuns = logLines.slice(laLog).filter((l) => /\$ .*fake-ok\.js run /.test(l));
        add("LA a listed primary agent runs its lane as itself", laArgv[laArgv.indexOf("--agent") + 1] === "look" && laRuns.length === 1 && /### 1\. lane one for la · look/.test(la1.md));
        add("LA …and its lane is not auto-approved (only the built-in plan is)", !laArgv.includes("--auto"));
        add(
            "LA a subagent, an unknown and a hidden agent are refused before anything runs (the CLI would run them as build)",
            /`explore` is a subagent — not run/.test(la1.md) && /No `ghost` agent in OpenCode for this folder — not run/.test(la1.md) && /`title` is a hidden agent — not run/.test(la1.md)
        );
        add("LA the header says an `a:` lane runs with its agent's permissions", /An `a:` lane runs with its agent's own permissions/.test(la1.md));
        add(
            "LA Retry lanes keeps each lane's agent",
            ext.__test.retryLanesPrompt([{ task: "one", agent: "look", model: "p/m", answer: "", timedOut: true, ran: true }, { task: "two", answer: "", timedOut: true, ran: true }]) === "a:look m:p/m one\n---\ntwo"
        );
        add("LA laneAgentProblem: an unlisted folder is never trusted", /not run/.test(ext.__test.laneAgentProblem("look", undefined)) && ext.__test.laneAgentProblem("look", [{ name: "look", mode: "all" }]) === undefined);
        Object.assign(settings, { transport: "server", executable: happy });

        // ---- RT: a subagent that stopped gets a Resume chip, first ----
        const chipsOf = (r) => global.__participant.followupProvider.provideFollowups(r, {}, stream().token) || [];
        v5.mode = "asks";
        const rtSid = `ses_v5${v5.sessions.length + 1}`;
        v5.asks = [{
            type: "message.part.updated",
            properties: { part: { id: "prt_task1", sessionID: rtSid, type: "tool", tool: "task", state: { status: "error", error: "provider overloaded", input: { subagent_type: "explore", description: "find auth handlers", prompt: "look" }, metadata: { sessionId: "ses_rt_child" }, time: { start: 0, end: 9 } } } },
            wait: 1
        }];
        const rt1 = await v5Turn("explain auth with a subagent for rt");
        const rtChips = chipsOf(rt1.result);
        add(
            `RT a failed task call leaves its agent, description and child session in the metadata (${JSON.stringify(rt1.result?.metadata?.failedTask)})`,
            JSON.stringify(rt1.result?.metadata?.failedTask) === JSON.stringify({ agent: "explore", description: "find auth handlers", taskId: "ses_rt_child" })
        );
        add(
            `RT …and the first chip resumes it by task_id, under the turn's kind (${rtChips.map((c) => c.label).join(" | ")})`,
            rtChips.length >= 1 && /Resume explore$/.test(rtChips[0].label) && rtChips[0].command === "plan" &&
                rtChips[0].prompt === P.RESUME_TASK.replace("{agent}", "explore").replace("{description}", "find auth handlers").replace("{task}", "ses_rt_child")
        );
        // The rerun must carry the turn's kind: on a /dev turn it has to be
        // able to edit, not fall back to the read-only plan. No sessionID here:
        // the fake server stamps the ask with this turn's own session.
        v5.asks = [{
            type: "message.part.updated",
            properties: { part: { id: "prt_task_dev", type: "tool", tool: "task", state: { status: "error", error: "provider overloaded", input: { subagent_type: "explore", description: "find auth handlers", prompt: "look" }, metadata: { sessionId: "ses_rt_dev_child" }, time: { start: 0, end: 9 } } } },
            wait: 1
        }];
        const rtDev = await v5Turn("explain auth with a subagent for rt dev", { command: "dev" });
        const rtDevChips = chipsOf(rtDev.result);
        add(
            `RT …and on a /dev turn it resumes under dev, so the rerun can edit (${rtDevChips[0]?.command})`,
            rtDevChips.length >= 1 && /Resume explore$/.test(rtDevChips[0].label) && rtDevChips[0].command === "dev"
        );
        // Without the child's id there is nothing to resume: the whole task
        // goes again, and the chip says so (Rerun, not Resume).
        const rtRerun = chipsOf({ metadata: { failedTask: { agent: "explore", description: "find auth handlers" } } });
        add(
            `RT a failed task with no child session is rerun whole, labelled Rerun (${rtRerun.map((c) => c.label).join(" | ")})`,
            rtRerun.length === 1 && /Rerun explore$/.test(rtRerun[0].label) && rtRerun[0].command === "plan" &&
                rtRerun[0].prompt === P.RERUN_TASK.replace("{agent}", "explore").replace("{description}", "find auth handlers")
        );
        v5.asks = [];
        v5.mode = "answer";
        const rt2 = await v5Turn("explain auth with no subagent for rt");
        add("RT no failed task, no Resume chip", !rt2.result?.metadata?.failedTask && !chipsOf(rt2.result).some((c) => /Resume/.test(c.label)));

        // A task that failed and then completed in the same turn leaves nothing to resume.
        const rtrSid = `ses_v5${v5.sessions.length + 1}`;
        const rtrInput = { subagent_type: "explore", description: "find auth handlers", prompt: "look" };
        v5.mode = "asks";
        v5.asks = [
            { type: "message.part.updated", properties: { part: { id: "prt_r1", sessionID: rtrSid, type: "tool", tool: "task", state: { status: "error", error: "provider overloaded", input: rtrInput, metadata: { sessionId: "ses_rt_child" }, time: { start: 0, end: 9 } } } }, wait: 1 },
            { type: "message.part.updated", properties: { part: { id: "prt_r2", sessionID: rtrSid, type: "tool", tool: "task", state: { status: "completed", input: rtrInput, output: "found 3", metadata: { sessionId: "ses_rt_child2" }, time: { start: 10, end: 90 } } } }, wait: 1 }
        ];
        const rt3 = await v5Turn("explain auth with a retried subagent for rt");
        add("RT a task that failed and then completed in the turn leaves no Resume chip", /answered by/.test(rt3.md) && !rt3.result?.metadata?.failedTask && !chipsOf(rt3.result).some((c) => /Resume/.test(c.label)));
        v5.asks = [];
        v5.mode = "answer";
        const rtPart = (id, status, description = "find auth handlers", sessionId = "ses_k", meta = {}) => ({ id, type: "tool", tool: "task", state: { status, input: { subagent_type: "explore", description }, metadata: { sessionId, ...meta } } });
        const rtNote = (...parts) => {
            const m = {};
            parts.forEach((p) => ext.__test.noteTask(p, m));
            return m.failedTasks ?? [];
        };
        add(
            "RT a completed task clears its failure: the same call retried, or the same child resumed under another description",
            rtNote(rtPart("a", "error"), rtPart("b", "completed", "find auth handlers", "ses_k2")).length === 0 &&
                rtNote(rtPart("a", "error"), rtPart("b", "completed", "find the auth handlers again", "ses_k")).length === 0
        );
        add(
            "RT an interrupted task counts; an unrelated completed task clears nothing; a failure after a completion stays",
            rtNote(rtPart("a", "running", "find auth handlers", "ses_k", { interrupted: true })).length === 1 &&
                rtNote(rtPart("a", "error"), rtPart("b", "completed", "map the tests", "ses_other")).length === 1 &&
                rtNote(rtPart("b", "completed"), rtPart("a", "error")).length === 1
        );

        // ---- CP: /compact, and a Compact chip when autocompact is off ----
        v5.summarize.length = 0;
        v5.tokens = { input: 5, output: 2, reasoning: 0, total: 70000, cache: { read: 0, write: 0 } };
        const cp1 = await v5Turn("explain the cart for cp");
        const cpChips = chipsOf(cp1.result);
        add(`ST after a turn the status bar names the context (${lastStatusItem?.text})`, /· ctx \d+(%|k)$/.test(lastStatusItem?.text ?? ""));
        add(`CP autocompact off and 70k of context: a Compact chip (${cpChips.map((c) => c.label).join(" | ")})`, cpChips.some((c) => /Compact · 70k$/.test(c.label) && c.command === "compact" && c.prompt === ""));
        v5.tokens = undefined;
        const cp2 = await v5Turn("explain the cart small for cp");
        add("CP …and none with a small context", !chipsOf(cp2.result).some((c) => /Compact/.test(c.label)));
        const cp3 = await v5Turn("", { command: "compact" }, v5Hist(cp1));
        add(
            `CP /compact summarises this chat's session with its model (${JSON.stringify(v5.summarize.map((x) => x.sid))})`,
            v5.summarize.length === 1 && v5.summarize[0].sid === cp1.result.metadata.sessionId && v5.summarize[0].dir === work &&
                v5.summarize[0].body.providerID === "oc" && /Compacted `ses_v5\d+` \(context was 70k\)/.test(cp3.md)
        );
        const cp4 = await v5Turn("", { command: "compact" });
        add("CP /compact in a chat with no session runs nothing", /Nothing to compact/.test(cp4.md) && v5.summarize.length === 1);
        // 0.0.228: a chat that has only worked in a worktree compacts that session, in its folder.
        const cpWtPath = path.join(path.dirname(work), `${path.basename(work)}.worktrees`, "cp-wt-1028-000000");
        const cpWtHist = [{ participant: "opencodeCopilotBridge.chat", prompt: "add a guard", result: { metadata: { kind: "worktree", cwd: work, worktree: cpWtPath, branch: "ai/cp-wt-1028-000000", worktreeRoot: work, worktreeBase: "0123456789abcdef", worktreeBaseRef: "main", worktreeSession: "ses_cpwt" } } }];
        // The fake knows no messages of ses_cpwt: the pin names the model, as a real server's history would.
        fs.mkdirSync(cpWtPath, { recursive: true });
        const cpModelSaved = settings.model;
        settings.model = "oc/cp-wt";
        const cp5 = await v5Turn("", { command: "compact" }, cpWtHist);
        settings.model = cpModelSaved;
        add(
            `CP /compact in a worktree-only chat summarises the worktree's session in the worktree (${JSON.stringify(v5.summarize.slice(1).map((x) => [x.sid, x.dir]))})`,
            v5.summarize.length === 2 && v5.summarize[1].sid === "ses_cpwt" && samePath(v5.summarize[1].dir, cpWtPath) && /Compacted `ses_cpwt`/.test(cp5.md)
        );
        fs.rmSync(path.dirname(cpWtPath), { recursive: true, force: true });
        add("CP /compact is a control command, in /help and the manifest", ext.__test.slashCommands.includes("compact") && /`\/compact`/.test(cp4.md === "" ? "" : (await v5Turn("", { command: "help" })).md));
        // v212: `autoCompactEveryTurns: 0` is documented as "rely only on
        // OpenCode's native autocompaction"; 0.0.211 still summarized past 60k / 70%.
        Object.assign(settings, { autoCompact: true, autoCompactEveryTurns: 0 });
        v5.summarize.length = 0;
        v5.tokens = { input: 5, output: 2, reasoning: 0, total: 70000, cache: { read: 0, write: 0 } };
        const cp0 = await v5Turn("explain the cart for cp zero");
        await new Promise((r) => setTimeout(r, 150));
        const cp0Chips = chipsOf(cp0.result);
        add(
            `CP autoCompactEveryTurns 0 leaves compaction to OpenCode: no summary at 70k, a Compact chip instead (${cp0Chips.map((c) => c.label).join(" | ")})`,
            v5.summarize.length === 0 && cp0Chips.some((c) => /Compact · 70k$/.test(c.label))
        );
        Object.assign(settings, { autoCompact: false, autoCompactEveryTurns: 8 });
        v5.tokens = undefined;
        v5.summarize.length = 0;

        // After a failed server start autocompact backs off for minutes; a /compact the user typed does not.
        const cbFree = await new Promise((resolve) => {
            const probe = http.createServer().listen(0, "127.0.0.1", () => {
                const p = probe.address().port;
                probe.close(() => resolve(p));
            });
        });
        const cbSaved = { exe: settings.executable, port: settings.serverPort };
        Object.assign(settings, { executable: writeFake("fake-cb-die.js", [], "if (process.argv.includes('serve')) process.exit(1);\n"), serverPort: cbFree });
        const cbFailed = await ext.__test.compactSession("ses_cb1", work, "given/model");
        Object.assign(settings, { executable: cbSaved.exe, serverPort: cbSaved.port });
        const cbBefore = v5.summarize.length;
        const cbAuto = await ext.__test.compactSession("ses_cb1", work, "given/model");
        const cbAsked = await v5Turn("", { command: "compact" }, v5Hist(cp1));
        add(
            "CP autocompact waits out a failed server start; a typed /compact does not",
            cbFailed === false && cbAuto === false && v5.summarize.length === cbBefore + 1 && /Compacted/.test(cbAsked.md)
        );

        // ---- SU: a working subagent keeps its parent alive, and is shown ----
        v5.mode = "asks";
        settings.idleTimeoutMs = 1200;
        const suSid = `ses_v5${v5.sessions.length + 1}`;
        const suKid = { type: "message.part.updated", properties: { part: { id: "prt_k", sessionID: "ses_su_kid", type: "tool", tool: "grep", state: { status: "running", input: { pattern: "redirect" } } } }, wait: 700 };
        v5.asks = [
            { type: "message.part.updated", properties: { part: { id: "prt_t", sessionID: suSid, type: "tool", tool: "task", state: { status: "running", input: { subagent_type: "explore", description: "find it" }, metadata: { sessionId: "ses_su_kid" }, time: { start: Date.now() } } } }, wait: 1 },
            { type: "session.created", properties: { info: { id: "ses_su_kid", parentID: suSid, title: "find it (@explore subagent)" } } },
            suKid, suKid, suKid
        ];
        const su1 = await v5Turn("explain with a long subagent for su");
        add("SU a parent whose subagent keeps working is not idle-capped (2.1s of child events, 1.2s cap)", /answered by/.test(su1.md) && !su1.result?.metadata?.timedOut);
        add(
            `SU …and the live line names the subagent and its tool`,
            su1.h.main.parts.some((p) => /explore › grep redirect/.test(String(p.content ?? ""))) ||
                su1.h.main.tasks.some((t) => t && /explore › grep redirect/.test(String(t.title ?? "")))
        );
        // Any event of the subagent's session is activity, not only its parts.
        const su2Sid = `ses_v5${v5.sessions.length + 1}`;
        const su2Msg = { type: "message.updated", properties: { sessionID: "ses_su2_kid", info: { id: "msg_su2", sessionID: "ses_su2_kid", role: "assistant", cost: 0.001 } }, wait: 700 };
        v5.asks = [{ type: "session.created", properties: { info: { id: "ses_su2_kid", parentID: su2Sid, title: "find it (@explore subagent)" } } }, su2Msg, su2Msg, su2Msg];
        const su2 = await v5Turn("explain with a quiet subagent for su");
        add("SU a subagent that only updates its messages also keeps the parent from the idle cap", /answered by/.test(su2.md) && !su2.result?.metadata?.timedOut);
        // A finished child call is not the live line's tool: the ticker names
        // the parent again, not a tool that already ended.
        const suSub = fs.readFileSync(path.join(__dirname, "..", "src", "heartbeat.ts"), "utf8");
        const suHandler = suSub.slice(suSub.lastIndexOf("subagent: ("), suSub.lastIndexOf("thought: ("));
        add(
            "SU a finished subagent tool clears the live line's subagent part",
            /status !== "running"[\s\S]*sub = "";[\s\S]*return;/.test(suHandler)
        );
        settings.idleTimeoutMs = 0;

        // ---- SR: a subagent's calls nest under its task row in the finished accordion ----
        const srSid = `ses_v5${v5.sessions.length + 1}`;
        const srInput = { subagent_type: "explore", description: "map the auth flow" };
        const srPart = (id, sessionID, tool, input, done) => ({
            type: "message.part.updated",
            properties: { part: { id, sessionID, type: "tool", tool, state: { status: done ? "completed" : "running", input, ...(done ? { output: "ok", time: { start: 0, end: 5 } } : {}) } } },
            wait: 1
        });
        v5.asks = [
            { type: "message.part.updated", properties: { part: { id: "prt_srt", sessionID: srSid, type: "tool", tool: "task", state: { status: "running", input: srInput, metadata: { sessionId: "ses_sr_kid" }, time: { start: Date.now() } } } }, wait: 1 },
            { type: "session.created", properties: { info: { id: "ses_sr_kid", parentID: srSid, title: "map the auth flow (@explore subagent)" } } },
            // A child no task call names: its calls stay off the accordion.
            { type: "session.created", properties: { info: { id: "ses_sr_anon", parentID: srSid, title: "side work (@general subagent)" } } },
            srPart("prt_k1", "ses_sr_kid", "read", { filePath: "src/auth.ts" }, false),
            srPart("prt_k1", "ses_sr_kid", "read", { filePath: "src/auth.ts" }, true),
            srPart("prt_a1", "ses_sr_anon", "read", { filePath: "src/other.ts" }, true),
            srPart("prt_k2", "ses_sr_kid", "grep", { pattern: "redirect" }, true),
            ...Array.from({ length: 10 }, (_, i) => srPart(`prt_g${i}`, "ses_sr_kid", "grep", { pattern: `token${i}` }, true)),
            { type: "message.part.updated", properties: { part: { id: "prt_srt", sessionID: srSid, type: "tool", tool: "task", state: { status: "completed", input: srInput, output: "found it", metadata: { sessionId: "ses_sr_kid" }, time: { start: 0, end: 90 } } } }, wait: 1 }
        ];
        const sr = await v5Turn("explain with a busy subagent for sr");
        const srTask = sr.h.main.tasks.find((t) => t && t.rows.includes("task: explore: map the auth flow"));
        const srRows = srTask?.rows ?? [];
        const srAt = srRows.indexOf("task: explore: map the auth flow");
        const srKids = srRows.slice(srAt + 1);
        add(
            `SR a subagent's calls follow its task row, once per call, as plain rows (${JSON.stringify(srRows.slice(0, 4))})`,
            /answered by/.test(sr.md) && srAt >= 0 && srKids[0] === "explore › read: src/auth.ts" && srKids[1] === "explore › grep: redirect" &&
                srRows.filter((r) => /src\/auth\.ts/.test(r)).length === 1
        );
        add(
            `SR …capped at ${ext.__test.CHILD_MAX_ROWS}, the last row counting the rest (${srKids.length} rows, last ${JSON.stringify(srKids[srKids.length - 1])})`,
            srKids.length === ext.__test.CHILD_MAX_ROWS && srKids[srKids.length - 1] === `explore › ${12 - ext.__test.CHILD_MAX_ROWS + 1} more`
        );
        add("SR a child no task call names gets no row, and the rows do not count as steps", !srRows.some((r) => /general ›|other\.ts/.test(r)) && / · 1 step · /.test(srTask?.title ?? ""));
        v5.asks = [];
        v5.mode = "answer";

        // ---- VN: a server outside the tested versions says so, once ----
        v5.version = "1.18.30";
        const vn0 = await v5Turn("explain the cart for vn tested");
        // Reported on 0.0.207: 1.18.35 got the note. Its only runtime change
        // (xAI image attachments, message-v2.ts) touches nothing the bridge uses.
        v5.version = "1.18.35";
        const vn35 = await v5Turn("explain the cart for vn latest");
        // v212: 1.18.35 → 1.19.0 was diffed and a 1.19.0 server measured (REFS).
        v5.version = "1.19.0";
        const vn190 = await v5Turn("explain the cart for vn 1.19");
        // 0.0.232: 1.19.5 measured (probe-readonly 48 rows, wire 0 differences from 1.19.0; REFS).
        v5.version = "1.19.5";
        const vn195 = await v5Turn("explain the cart for vn 1.19.5");
        // 0.0.242: 1.19.6 measured (probe-readonly 48 rows, probe-mcp 19, wire shapes as 1.19.0's).
        v5.version = "1.19.6";
        const vn196 = await v5Turn("explain the cart for vn 1.19.6");
        v5.version = "1.19.7";
        const vn1 = await v5Turn("explain the cart for vn new");
        const vn2 = await v5Turn("explain the cart for vn again");
        v5.version = undefined;
        add("VN a version inside the tested range says nothing", !/outside the versions/.test(vn0.md));
        add("VN 1.18.35 says nothing", !/outside the versions/.test(vn35.md) && /answered by/.test(vn35.md));
        add("VN 1.19.0 says nothing", !/outside the versions/.test(vn190.md) && /answered by/.test(vn190.md));
        add("VN 1.19.5 says nothing", !/outside the versions/.test(vn195.md) && /answered by/.test(vn195.md));
        add("VN 1.19.6, the newest measured, says nothing", !/outside the versions/.test(vn196.md) && /answered by/.test(vn196.md));
        add("VN …one outside it says so once per window, and the turn runs", /OpenCode 1\.19\.7 is outside the versions this bridge was tested with \(1\.18\.27–1\.19\.6\)/.test(vn1.md) && /answered by/.test(vn1.md) && !/outside the versions/.test(vn2.md));


        // demux hands unattributed events to every subscriber, and v184 counted
        // them as the run's own: a turn blocked on an ask never hit the idle cap
        // (real 1.18.32: >140s with idleTimeoutMs 60s, killed by hand).
        v5.mode = "heartbeat";
        settings.idleTimeoutMs = 1200;
        const ltT0 = Date.now();
        const lt7 = await v5Turn("a run that goes silent for lt7");
        const ltMs = Date.now() - ltT0;
        add(`LT7 a server-transport run that goes silent hits the idle cap despite server.heartbeat (${ltMs}ms)`, lt7.result?.metadata?.timedOut === true && ltMs < 4500);
        add("LT7 …and the bridge's own abort is not reported as OpenCode's error", !/reported an error/.test(lt7.md) && !lt7.result?.metadata?.error);
        // …and, like the attached CLI (v177), a tool the server reports as
        // running earns toolQuietMs of silence, then is named as the cause.
        v5.mode = "tool-silent";
        const ltToolSaved = settings.toolQuietMs;
        settings.toolQuietMs = 3000;
        const lt8T0 = Date.now();
        const lt8 = await v5Turn("a silent tool for lt8");
        const lt8Ms = Date.now() - lt8T0;
        add(
            `LT7 a running tool on the server path gets toolQuietMs, not idleTimeoutMs, and is named (${lt8Ms}ms)`,
            lt8.result?.metadata?.timedOut === true && lt8Ms >= 2900 && lt8Ms < 5800 && /Stopped while `bash` was still running/.test(lt8.md)
        );
        settings.toolQuietMs = ltToolSaved;
        settings.idleTimeoutMs = 0;
        v5.mode = "answer";

        // ---- DM: which model answers, and what the bridge does with it ----
        const dm1 = await v5Turn("which model for dm one");
        add("DM with no pin, no model is sent (OpenCode picks)", lastMsg().body.model === undefined);
        add("DM the model that ANSWERED is recorded, not the (absent) pin", dm1.result?.metadata?.model === "oc/server-default");
        const dmSess = await v5Turn("", { command: "session" }, v5Hist(dm1));
        add("DM /session names the model the session last ran on", /on `oc\/server-default`/.test(dmSess.md));
        const dmModel = await v5Turn("", { command: "model" }, v5Hist(dm1));
        add(
            "DM /model with no pin says what OpenCode actually does",
            /No model pinned — OpenCode picks: a new session starts on .+, and a session keeps the model it last ran on\./.test(dmModel.md) &&
                /last ran on `oc\/server-default`/.test(dmModel.md)
        );
        const dmPin = await v5Turn("model:prov/inline which model for dm pin");
        add("DM an inline pin is sent, and recorded as what answered", lastMsg().body.model?.modelID === "inline" && dmPin.result?.metadata?.model === "prov/inline");

        // Compaction summarizes with the session's own model — never the
        // catalog's first entry (≤0.0.184: `opencode/big-pickle` for a session
        // on github-copilot/claude-sonnet-4.6).
        globalMemento.set("opencode.models.v1", { models: ["aaa/first-in-catalog", "prov/pick"], fetchedAt: Date.now() });
        Object.assign(settings, { autoCompact: true, autoCompactEveryTurns: 1 });
        // v207: the turn count alone compacts only a context of 20k or more —
        // below that a summary costs a model pass and loses detail for nothing.
        const dmTokens = v5.tokens;
        v5.summarize.length = 0;
        v5.tokens = { input: 5, output: 2, reasoning: 0, total: 5000, cache: { read: 0, write: 0 } };
        const dmSmall = await v5Turn("which model for dm small compact");
        await new Promise((r) => setTimeout(r, 300));
        add(
            "DM the turn count alone does not compact a 5k context",
            dmSmall.result?.metadata?.context === 5000 && v5.summarize.length === 0 && !logLines.some((l) => /compacting ses_\S+: turn \d+, context 5000\b/.test(l))
        );
        v5.tokens = { input: 5, output: 2, reasoning: 0, total: 25000, cache: { read: 0, write: 0 } };
        const dm2 = await v5Turn("which model for dm compact");
        await waitFor(() => v5.summarize.length > 0, 3000);
        v5.tokens = dmTokens;
        const dmSum = v5.summarize[0];
        add(
            "DM compaction summarizes with the model that answered, scoped to the turn's folder",
            !!dmSum && dmSum.sid === dm2.result?.metadata?.sessionId && dmSum.body.providerID === "oc" && dmSum.body.modelID === "server-default" && dmSum.dir === work
        );
        add("DM …never the catalog's first model", !v5.summarize.some((s) => s.body.modelID === "first-in-catalog"));
        // CQ (v207): OpenCode's auto compaction appends "Continue if you have
        // next steps" and runs a turn no chat shows (1.18.32 compaction.ts);
        // the bridge asks for the manual kind, as OpenCode's own /compact does.
        add("CQ the summary is the manual kind: auto false, no hidden continue turn", dmSum?.body?.auto === false);

        // CQ: the next turn waits for this window's own summary instead of
        // aborting it as an unwatched run (0.0.206 aborted it: busy → abort).
        {
            const cqTokens = v5.tokens;
            v5.tokens = { input: 5, output: 2, reasoning: 0, total: 25000, cache: { read: 0, write: 0 } };
            v5.summarize.length = 0;
            v5.aborts.length = 0;
            v5.summarizeMs = 700;
            const cqA = await v5Turn("explain the totals for cq one");
            await waitFor(() => v5.summarize.length > 0, 3000);
            const cqSid = cqA.result?.metadata?.sessionId;
            const cqLog = logLines.length;
            Object.assign(settings, { autoCompact: false });
            const cqB = await v5Turn("and the discounts for cq two", {}, v5Hist(cqA));
            const cqLines = logLines.slice(cqLog);
            add(
                "CQ the next turn waits for its session's summary, then runs",
                !!cqSid && cqB.result?.metadata?.sessionId === cqSid && cqLines.some((l) => /waited \d+(\.\d+)?\s*m?s for the session summary$/.test(l)) && /answered by/.test(cqB.md)
            );
            add("CQ …and never aborts it", !v5.aborts.includes(cqSid) && !/still busy with an earlier run/.test(cqB.md));
            add(
                "CQ …and says what it waits for",
                cqB.h.main.parts.some((p) => /Finishing this session's summary first/.test(String(p.content ?? p.value ?? "")))
            );
            v5.summarizeMs = 0;
            v5.tokens = cqTokens;
            Object.assign(settings, { autoCompact: true });
        }
        Object.assign(settings, { autoCompact: false, autoCompactEveryTurns: 8 });

        // No model from the turn (a cold CLI run names none): read the session.
        v5.summarize.length = 0;
        v5.sessionMsgs.ses_dm3a = [
            { info: { role: "user", model: { providerID: "prov", modelID: "u1" } } },
            { info: { role: "assistant", providerID: "prov", modelID: "from-session" } }
        ];
        const dm3a = await ext.__test.compactSession?.("ses_dm3a", work);
        add("DM with no turn model, compaction reads the session's own", dm3a === true && v5.summarize[0]?.body.modelID === "from-session" && v5.summarize[0]?.dir === work);
        v5.sessionMsgs.ses_dm3b = [{ info: { role: "user", model: { providerID: "prov", id: "u2" } } }];
        await ext.__test.compactSession?.("ses_dm3b", work);
        add("DM …a user message's model counts (its `id` form too)", v5.summarize[1]?.body.providerID === "prov" && v5.summarize[1]?.body.modelID === "u2");
        const dm3c = await ext.__test.compactSession?.("ses_dm3c", work);
        add("DM an unknown model skips compaction instead of guessing", dm3c === false && v5.summarize.length === 2 && logLines.some((l) => /compact skipped: the model of ses_dm3c is not known yet/.test(l)));
        settings.model = "pin/p1";
        await ext.__test.compactSession?.("ses_dm3c", work);
        add("DM …with a pin, the pin is the last resort", v5.summarize[2]?.body.providerID === "pin" && v5.summarize[2]?.body.modelID === "p1");
        settings.model = "";
        const dm3d = await ext.__test.compactSession?.("ses_dm3a", work, "given/model");
        add("DM the turn's model wins over the session read", dm3d === true && v5.summarize[3]?.body.modelID === "model" && v5.summarize[3]?.body.providerID === "given");
        // A turn in another folder of the window: scoped to THAT folder, not the active one.
        const dmOther = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-dmother-"));
        await ext.__test.compactSession?.("ses_dm3a", dmOther, "given/model");
        add("DM compaction is scoped to the turn's folder, not the active one", v5.summarize[4]?.dir === dmOther && dmOther !== work);
        fs.rmSync(dmOther, { recursive: true, force: true });

        // A no-pin handoff must not move the session to the fallback for good:
        // OpenCode keeps a session on the model it was last SENT (measured).
        Object.assign(settings, { fallbackModels: ["prov/fallback"], timeoutMs: 1500 });
        v5.mode = "stall-first";
        const dmStartAt = v5.messages.length;
        const dmH1 = await v5Turn("stall then fallback for dm");
        const dmSent = v5.messages.slice(dmStartAt).map((m) => (m.body.model ? `${m.body.model.providerID}/${m.body.model.modelID}` : "-"));
        add("DM a stall with no pin hands off to the fallback", dmSent.join(",") === "-,prov/fallback" && dmH1.result?.metadata?.model === "prov/fallback");
        v5.mode = "answer";
        settings.timeoutMs = 30000;
        const dmDev = await v5Turn("a dev turn between for dm", { command: "dev" }, v5Hist(dmH1));
        add("DM …a turn of another agent is left alone (it may carry its own model)", lastMsg().body.model === undefined && /answered by/.test(dmDev.md));
        const dmH2 = await v5Turn("next plan turn for dm", {}, v5Hist(dmH1, dmDev));
        add("DM …the next same-agent turn goes back to the model the session ran on before", lastMsg().body.model?.providerID === "prov" && lastMsg().body.model?.modelID === "primary");
        await v5Turn("the one after for dm", {}, v5Hist(dmH1, dmDev, dmH2));
        add("DM …once: after that, OpenCode picks again", lastMsg().body.model === undefined);
        // A pinned turn in between moves the session to the pin: nothing to go back to.
        v5.mode = "stall-first";
        settings.timeoutMs = 1500;
        const dmP1 = await v5Turn("stall again for dm pin", {});
        v5.mode = "answer";
        settings.timeoutMs = 30000;
        const dmP2 = await v5Turn("model:prov/pinned a pinned turn for dm", {}, v5Hist(dmP1));
        await v5Turn("unpinned again for dm", {}, v5Hist(dmP1, dmP2));
        add("DM a pinned turn clears the way back: the next unpinned turn sends no model", dmP1.result?.metadata?.model === "prov/fallback" && lastMsg().body.model === undefined);
        settings.fallbackModels = [];

        for (const r of v5.sse) r.end();
        // ---- EF/CX on the server transport ----
        {
            const efs1 = await v5Turn("effort:high explain the cart for efs one");
            add("EF server: effort:high is the prompt body's variant", lastMsg().body.variant === "high" && efs1.result?.metadata?.effort === "high");
            await v5Turn("explain the cart for efs two");
            add("EF server: no effort sends no variant (OpenCode resets the session to its default)", !("variant" in lastMsg().body));
            // OpenCode sizes a session by its last step with cache reads in: a
            // cached 70k context had input 100 and never triggered a compaction.
            Object.assign(settings, { autoCompact: true, autoCompactEveryTurns: 99 });
            v5.summarize.length = 0;
            v5.tokens = { input: 100, output: 50, reasoning: 0, total: 0, cache: { read: 70000, write: 0 } };
            const cxs1 = await v5Turn("explain the cart for cxs one");
            await waitFor(() => v5.summarize.length > 0, 2000);
            add("CX server: a cached 70k context is compacted", v5.summarize.length === 1 && cxs1.result?.metadata?.context === 70150);
            v5.summarize.length = 0;
            v5.tokens = { input: 20000, output: 50, reasoning: 0, total: 0, cache: { read: 0, write: 0 } };
            await v5Turn("explain the cart for cxs two");
            await new Promise((r) => setTimeout(r, 200));
            add("CX server: a 20k context is not", v5.summarize.length === 0);
            delete v5.tokens;
            Object.assign(settings, { autoCompact: false, autoCompactEveryTurns: 8 });
        }

        v5Server.closeAllConnections?.();
        v5Server.close();
        Object.assign(settings, v5Saved);
        globalMemento.delete("opencode.models.v1");
    }

    // DM: the model picker writes where the pin lives — never a new
    // .vscode/settings.json in the repo (≤0.0.184 always wrote Workspace).
    {
        const realConfig = vscodeStub.workspace.getConfiguration;
        const realPick = vscodeStub.window.showQuickPick;
        const realInfo = vscodeStub.window.showInformationMessage;
        let scope = {};
        const writes = [];
        const infos = [];
        vscodeStub.workspace.getConfiguration = () => ({
            get: (key, def) => (key === "model" ? scope.workspaceValue ?? scope.globalValue ?? def : settings[key] !== undefined ? settings[key] : def),
            inspect: (key) => (key === "model" ? { key, defaultValue: "", ...scope } : undefined),
            update: async (key, value, target) => void writes.push([key, value, target])
        });
        vscodeStub.window.showInformationMessage = (text) => void infos.push(text);
        globalMemento.set("opencode.models.v1", { models: ["aaa/first-in-catalog", "prov/pick"], fetchedAt: Date.now() });
        const pick = async (label, s) => {
            scope = s;
            writes.length = 0;
            infos.length = 0;
            // v187: the default item names what OpenCode picks, after the label.
            vscodeStub.window.showQuickPick = async (items) => items.find((i) => i.label === label || i.label.includes(label));
            await registeredCommands.get("opencodeCopilotBridge.setModel")();
        };
        const G = vscodeStub.ConfigurationTarget.Global;
        const W = vscodeStub.ConfigurationTarget.Workspace;
        await pick("prov/pick", {});
        add("DM a pick with no pin anywhere goes to User settings, not the repo", writes.length === 1 && writes[0][1] === "prov/pick" && writes[0][2] === G && /User settings/.test(infos[0] || ""));
        await pick("prov/pick", { workspaceValue: "ws/old", globalValue: "user/old" });
        add("DM a pick replaces a Workspace pin where it lives", writes.length === 1 && writes[0][2] === W);
        await pick("prov/pick", { globalValue: "user/old" });
        add("DM …and a User pin in User settings", writes.length === 1 && writes[0][2] === G);
        await pick("Use OpenCode default", { workspaceValue: "ws/old", globalValue: "user/old" });
        add(
            "DM 'Use OpenCode default' removes the pin everywhere it is set — no \"\" left to shadow it",
            writes.length === 2 && writes.every((w) => w[1] === undefined) && writes.some((w) => w[2] === W) && writes.some((w) => w[2] === G)
        );
        const F = vscodeStub.ConfigurationTarget.WorkspaceFolder;
        await pick("prov/pick", { workspaceFolderValue: "folder/old", globalValue: "user/old" });
        add("DM a folder-scoped pin is replaced in the folder, not shadowed by a User write", writes.length === 1 && writes[0][2] === F && /Workspace folder settings/.test(infos[0] || ""));
        await pick("Use OpenCode default", { workspaceFolderValue: "folder/old" });
        add("DM …and 'Use OpenCode default' clears it there", writes.length === 1 && writes[0][1] === undefined && writes[0][2] === F);
        await pick("Use OpenCode default", {});
        add("DM …and with nothing pinned it writes nothing", writes.length === 0 && /No model was pinned/.test(infos[0] || ""));

        // AE: every model row leads with the same icon the composer uses
        // (src/compose.ts), so a file-path label can never render its own black
        // background-image icon and the check mark is the only row that varies.
        let aeItems = [];
        scope = { globalValue: "prov/pick" };
        vscodeStub.window.showQuickPick = async (items) => ((aeItems = items), undefined);
        await registeredCommands.get("opencodeCopilotBridge.setModel")();
        const aeRows = aeItems.filter((i) => i.modelId);
        add("AE the picker lists the catalog's models", aeRows.length >= 2);
        add("AE every model row's label leads with $(chip)", aeRows.length >= 2 && aeRows.every((i) => i.label.startsWith("$(chip) ")));
        add("AE the action rows keep their own icons", aeItems.filter((i) => !i.modelId).every((i) => !i.label.startsWith("$(chip) ")));
        add("AE the pinned row still carries the check mark", aeRows.some((i) => /\$\(check\)/.test(i.description || "")));

        vscodeStub.workspace.getConfiguration = realConfig;
        vscodeStub.window.showQuickPick = realPick;
        vscodeStub.window.showInformationMessage = realInfo;
        globalMemento.delete("opencode.models.v1");
    }

    // DM/PA: what /env and /model read from OpenCode's own files.
    {
        const dmRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-dmenv-"));
        const dmGlobal = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-dmglobal-"));
        fs.mkdirSync(path.join(dmRoot, ".opencode", "agents", "team"), { recursive: true });
        fs.mkdirSync(path.join(dmRoot, ".opencode", "agent"), { recursive: true });
        fs.writeFileSync(path.join(dmRoot, ".opencode", "agents", "team", "look.md"), "---\nmode: primary\n---\nlook\n");
        fs.writeFileSync(path.join(dmRoot, ".opencode", "agent", "old.md"), "---\nmode: primary\n---\nold\n");
        fs.writeFileSync(path.join(dmRoot, ".opencode", "agents", "old.md"), "---\nmode: primary\n---\nold twin\n");
        fs.mkdirSync(path.join(dmRoot, ".opencode", "skills", "real"), { recursive: true });
        fs.mkdirSync(path.join(dmRoot, ".opencode", "skills", "empty"), { recursive: true });
        fs.mkdirSync(path.join(dmRoot, ".opencode", "skill", "single"), { recursive: true });
        fs.writeFileSync(path.join(dmRoot, ".opencode", "skills", "real", "SKILL.md"), "---\nname: real\n---\n");
        fs.writeFileSync(path.join(dmRoot, ".opencode", "skill", "single", "SKILL.md"), "---\nname: single\n---\n");
        fs.writeFileSync(path.join(dmRoot, ".opencode", "skills", "README.md"), "notes\n");
        fs.writeFileSync(path.join(dmRoot, "opencode.json"), JSON.stringify({ model: "root/model", agent: { review: { mode: "subagent" } } }));
        const envSaved = { dir: process.env.OPENCODE_CONFIG_DIR, content: process.env.OPENCODE_CONFIG_CONTENT, cfg: process.env.OPENCODE_CONFIG };
        process.env.OPENCODE_CONFIG_DIR = dmGlobal;
        delete process.env.OPENCODE_CONFIG_CONTENT;
        delete process.env.OPENCODE_CONFIG;
        const dmEnv = ext.__test.discoverOpenCodeEnv(dmRoot);
        const dmAgents = dmEnv.filter((i) => i.kind === "agent").map((i) => i.name).sort();
        add("DM /env lists agents from agents/ (nested) and agent/, and the root config's — one row for a name in both", JSON.stringify(dmAgents) === JSON.stringify(["old", "review", "team/look"]));
        const dmSkills = dmEnv.filter((i) => i.kind === "skill").map((i) => i.name).sort();
        add("DM /env lists only folders holding SKILL.md, from skill/ and skills/ (no README.md, no empty folder)", JSON.stringify(dmSkills) === JSON.stringify(["real", "single"]));
        add("DM /env shows the root opencode.json model", dmEnv.some((i) => i.kind === "config" && i.name === "model = root/model"));
        add("DM OpenCode's configured model: the folder's opencode.json", JSON.stringify(ext.__test.openCodeConfigModel?.(dmRoot)) === JSON.stringify({ model: "root/model", from: "opencode.json" }));
        fs.writeFileSync(path.join(dmRoot, ".opencode", "opencode.json"), JSON.stringify({ model: "dot/model" }));
        add("DM ….opencode/opencode.json wins over it", ext.__test.openCodeConfigModel?.(dmRoot)?.model === "dot/model");
        process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ model: "env/model" });
        add("DM …and OPENCODE_CONFIG_CONTENT over both", ext.__test.openCodeConfigModel?.(dmRoot)?.from === "OPENCODE_CONFIG_CONTENT");
        // The global dir follows XDG_CONFIG_HOME, as OpenCode's own does.
        const dmXdg = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-dmxdg-"));
        fs.mkdirSync(path.join(dmXdg, "opencode"), { recursive: true });
        fs.writeFileSync(path.join(dmXdg, "opencode", "opencode.json"), JSON.stringify({ model: "xdg/model" }));
        const xdgSaved = process.env.XDG_CONFIG_HOME;
        delete process.env.OPENCODE_CONFIG_DIR;
        delete process.env.OPENCODE_CONFIG_CONTENT;
        process.env.XDG_CONFIG_HOME = dmXdg;
        const dmBare = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-dmbare-"));
        add("DM the global config is found under XDG_CONFIG_HOME", JSON.stringify(ext.__test.openCodeConfigModel?.(dmBare)) === JSON.stringify({ model: "xdg/model", from: "global opencode.json" }));
        if (xdgSaved === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = xdgSaved;
        for (const d of [dmXdg, dmBare]) fs.rmSync(d, { recursive: true, force: true });
        for (const [k, v] of [["OPENCODE_CONFIG_DIR", envSaved.dir], ["OPENCODE_CONFIG_CONTENT", envSaved.content], ["OPENCODE_CONFIG", envSaved.cfg]]) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        for (const d of [dmRoot, dmGlobal]) fs.rmSync(d, { recursive: true, force: true });
    }

    // LK (v185): the read-only agent the README ships must stay read-only.
    // Measured with a real model on 1.18.32: the first look.md let 5 of 10
    // write attempts through (`cat a > b`, `>>`, `find -fprint`, `git log > f`,
    // and the task tool's `general` subagent); this shape held all 10.
    {
        // CRLF on a Windows checkout (`* text=auto` + core.autocrlf): the block is matched on \n.
        const readme = fs.readFileSync(path.join(repoDir, "README.md"), "utf8").replace(/\r\n/g, "\n");
        const block = (readme.match(/```markdown\n(---\ndescription: Read-only look[\s\S]*?)```/) || [])[1] || "";
        const front = block.split("\n---\n")[0];
        add("LK the README ships the look agent", block.length > 200 && /\nmode: primary\n/.test(front));
        add("LK everything not named is denied (task, MCP tools, webfetch, edit)", /\npermission:\n {2}"\*": deny\n/.test(front));
        add("LK bash is disabled at the tool boundary", /\n {2}bash: deny(?:\n|$)/.test(front));
        add("LK it never asks (an ask hangs a headless turn or is auto-approved)", !/:\s*ask\b/.test(front));
        // Allow-lists, so a looser edit fails here rather than in someone's repo.
        const lkTop = [];
        for (const line of front.split("\n").slice(front.split("\n").indexOf("permission:") + 1)) {
            const top = line.match(/^ {2}"?([^":]+)"?:\s*(\S*)$/);
            if (top) {
                lkTop.push([top[1], top[2]]);
                continue;
            }
        }
        const LK_TOOLS = new Set(["*", "read", "grep", "glob", "list", "lsp", "skill", "todowrite", "todoread", "bash"]);
        add(
            "LK only inspect tools are allowed (anything else is absent or denied)",
            lkTop.length >= 8 && lkTop.every(([k, v]) => LK_TOOLS.has(k) || v === "deny") && lkTop.some(([k]) => k === "bash")
        );
        add("LK inspection uses dedicated read and search tools", lkTop.some(([k, v]) => k === "grep" && v === "allow") && lkTop.some(([k, v]) => k === "glob" && v === "allow"));
    }


    // ==================== v202 ====================
    // EF: reasoning effort (OpenCode model variants). OpenCode looks a variant
    // name up in the model's variants and ignores a miss without a word
    // (session/llm/request.ts, 1.18.34), so the bridge checks it against the
    // catalog: inline `effort:` is refused, the setting is dropped with a note.
    {
        const efInfo = {
            "acme/tundra": { id: "acme/tundra", name: "Tundra", provider: "acme", providerName: "Acme", context: 200000, variants: ["low", "medium", "high"] },
            "acme/plain": { id: "acme/plain", name: "Plain", provider: "acme", providerName: "Acme", context: 32000, variants: [] }
        };
        globalMemento.set("opencode.models.v2", { models: Object.keys(efInfo), info: efInfo, fetchedAt: Date.now() });
        const efLog = path.join(work, "ef-argv.jsonl");
        const efFake = writeFake(
            "fake-ef.js",
            [
                { type: "text", sessionID: "ses_ef", part: { text: "ef answer" } },
                { type: "step_finish", sessionID: "ses_ef", part: { reason: "stop", cost: 0, tokens: { input: 10, output: 5, reasoning: 0, total: 15, cache: { read: 0, write: 0 } } } }
            ],
            `fs.appendFileSync(${JSON.stringify(efLog)}, JSON.stringify(process.argv) + "\\n");\n`
        );
        const efRuns = () =>
            fs.existsSync(efLog)
                ? fs.readFileSync(efLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((a) => !a.includes("models"))
                : [];
        const efVariant = (a) => (a.includes("--variant") ? a[a.indexOf("--variant") + 1] : undefined);
        const efSaved = { ...settings };
        Object.assign(settings, { executable: efFake, model: "acme/tundra", effort: "", fallbackModels: [] });
        const efTurn = async (prompt, extra = {}) => {
            fs.rmSync(efLog, { force: true });
            memento.clear();
            const st = stream();
            const result = await global.__handler({ prompt, ...extra }, { history: [] }, st.response, st.token);
            return { md: plain(st.chatMarkdown.join("")), result, runs: efRuns() };
        };
        const ef1 = await efTurn("effort:high explain the cart totals");
        add("EF effort:high reaches the CLI as --variant high", ef1.runs.length === 1 && efVariant(ef1.runs[0]) === "high");
        add("EF the prefix is not part of the task OpenCode gets", ef1.runs[0] && ef1.runs[0][ef1.runs[0].length - 1] === "explain the cart totals");
        add("EF the turn says which effort it sent and records it", /effort `high`/.test(ef1.md) && ef1.result?.metadata?.effort === "high");
        const ef2 = await efTurn("effort:max explain the cart totals");
        add("EF a level the model lacks is refused before anything runs", ef2.runs.length === 0 && ef2.result?.metadata?.kind === "idle");
        add("EF the refusal lists the model's levels, lowest first", /`effort:max` is not a level of `acme\/tundra`\. Its levels: `low`, `medium`, `high`\./.test(ef2.md));
        const ef3 = await efTurn("e:LOW explain the cart totals");
        add("EF e: is short for effort:, matched without case", efVariant(ef3.runs[0] || []) === "low");
        const ef4 = await efTurn("explain the cart totals");
        add("EF no effort: no --variant (the model's default)", ef4.runs.length === 1 && efVariant(ef4.runs[0]) === undefined && ef4.result?.metadata?.effort === undefined);
        settings.effort = "high";
        const ef5 = await efTurn("explain the cart totals");
        add("EF the effort setting applies to every turn", efVariant(ef5.runs[0] || []) === "high" && !/effort `high`/.test(ef5.md));
        settings.effort = "max";
        const ef6 = await efTurn("explain the cart totals");
        add("EF a setting the model lacks runs at its default, with a note", ef6.runs.length === 1 && efVariant(ef6.runs[0]) === undefined && /ran at its default/.test(ef6.md));
        settings.effort = "";
        settings.model = "acme/unknown";
        const ef7 = await efTurn("effort:turbo explain the cart totals");
        add("EF a model the catalog does not describe gets the level as asked", efVariant(ef7.runs[0] || []) === "turbo");
        settings.model = "acme/tundra";
        const P = ext.__test.parseChatPrompt;
        add("EF 'e: the bug' is prose, not an effort", P("e: the bug in cart.ts").effort === undefined && P("e: the bug in cart.ts").task === "e: the bug in cart.ts");
        add("EF effort combines with dev: and model:", JSON.stringify(P("dev: effort: high m:tundra fix it")) === JSON.stringify({ kind: "dev", model: "tundra", task: "fix it", effort: "high", explicitKind: true }));
        const E = (m, want, strict) => ext.__test.effortFor?.(m, want, strict, efInfo) ?? {};
        add("EF a model with no levels says so", /has no effort levels/.test(E("acme/plain", "high", true).problem || "") && E("acme/plain", "high", true).variant === undefined);
        add("EF the level keeps the catalog's spelling", E("acme/tundra", "HIGH", true).variant === "high");
        const H = (m, cur) => (ext.__test.higherEffort ? ext.__test.higherEffort(m, cur, efInfo) : "missing");
        add("EF the next level up: high from the default, none above the top or when unknown", H("acme/tundra") === "high" && H("acme/tundra", "low") === "medium" && H("acme/tundra", "high") === undefined && H("acme/plain") === undefined && H("acme/nope") === undefined);
        const efProv = ext.__test.parseProviders({ providers: [{ id: "p", models: { m: { name: "M", variants: { low: { reasoningEffort: "low" }, high: { reasoningEffort: "high", apiKey: "sk-ef-secret" }, max: { disabled: true } } } } }] });
        add("EF the catalog keeps variant names, drops disabled ones", JSON.stringify(efProv["p/m"]?.variants) === JSON.stringify(["low", "high"]));
        add("EF a variant's options (credentials) are never kept", !JSON.stringify(efProv).includes("sk-ef-secret"));
        const efVerbose = ext.__test.parseVerboseModels('p/v\n{"name":"V","variants":{"minimal":{},"max":{"thinking":{"budget":9}}}}\np/none\n{"name":"N"}');
        add("EF opencode models --verbose: names, or unknown when absent", JSON.stringify(efVerbose["p/v"]?.variants) === JSON.stringify(["minimal", "max"]) && efVerbose["p/none"]?.variants === undefined);
        // Lanes: a level is checked per lane; a lane whose model lacks it runs without.
        fs.rmSync(efLog, { force: true });
        const efLane = stream();
        await global.__handler({ prompt: "effort:high m:acme/tundra review src/a.ts | m:acme/plain review src/b.ts", command: "parallel" }, { history: [] }, efLane.response, efLane.token);
        const efLaneRuns = efRuns();
        const efOn = (m) => efLaneRuns.find((a) => a.includes(m));
        add("EF a lane on a model with the level gets --variant", efOn("acme/tundra") && efVariant(efOn("acme/tundra")) === "high");
        add("EF a lane on a model without it runs at its default, with a note", efOn("acme/plain") && efVariant(efOn("acme/plain")) === undefined && /review src\/b\.ts: `effort: high` is not a level of `acme\/plain`/.test(plain(efLane.chatMarkdown.join(""))));

        // CX: context size. OpenCode sizes a session by the LAST step's tokens
        // (session/overflow.ts); summing input over steps counted the context
        // once per step and left out cache reads. On OpenCode 2 (0.0.252):
        // step-finish sets the last step's context while stepTokens sums spend.
        oc2Script("cx-steps", {
            events: [
                { text: "cx answer" },
                { step: { finish: "tool-calls", tokens: { input: 25000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } } } },
                { step: { finish: "tool-calls", tokens: { input: 300, output: 100, reasoning: 0, cache: { read: 25000, write: 0 } } } },
                { step: { finish: "stop", tokens: { input: 400, output: 200, reasoning: 0, cache: { read: 25400, write: 0 } } } }
            ]
        });
        logLines.length = 0;
        const cxSt = stream();
        const cxS = stream();
        const { cx, cxHist, cxSent } = await oc2Use(async () => {
            settings.model = "acme/tundra";
            const r = await global.__handler({ prompt: "explain the cx cart flow [[script:cx-steps]]" }, { history: [] }, cxSt.response, cxSt.token);
            const hist = [{ participant: "opencodeCopilotBridge.chat", prompt: "cx", result: r }];
            await global.__handler({ prompt: "", command: "session" }, { history: hist }, cxS.response, cxS.token);
            return { cx: r, cxHist: hist, cxSent: oc2Prompts() };
        });
        add(`CX the turn's context is its last step (input + output + cache), not the sum (${cx?.metadata?.context}, ${cxSent.length} prompt)`, cxSent.length === 1 && cx?.metadata?.context === 26000);
        add(`CX spend still sums every step (${cx?.metadata?.tokensIn})`, cx?.metadata?.tokensIn === 25700);
        add("CX the metrics log line names the context", logLines.some((l) => /context: 26000/.test(l)));
        add("CX a reopened chat recovers the context size", ext.__test.threadSession(cxHist, work)?.context === 26000);
        add("CX /session shows the context against the model's window", plain(cxS.chatMarkdown.join("")).includes("context 26k of 200k (13%)"));
        add("CX without a known window it shows the size alone", ext.__test.contextNote?.(26000, "acme/unknown") === "context 26k" && ext.__test.contextNote?.(0, "acme/tundra") === "");

        // AP: autoParallel. `auto` runs a message that is itself a list of 2-5
        // read-only steps with concrete targets as lanes; anything typed keeps one turn.
        // On OpenCode 2 (0.0.252): each lane is a posted prompt in its own 2.x session.
        const apList = "1. review src/cart.ts for rounding\n2. trace `subtotal()` callers in src/checkout.ts\n3. check src/tax.ts against the spec";
        const { ap1, ap2, ap3, ap4, ap5, ap6 } = await oc2Use(async () => {
            Object.assign(settings, { model: "", autoParallel: "auto" });
            const apTurn = async (prompt, extra = {}) => {
                memento.clear();
                const st = stream();
                const from = oc2Prompts().length;
                const result = await global.__handler({ prompt, ...extra }, { history: [] }, st.response, st.token);
                return { md: plain(st.chatMarkdown.join("")), result, prompts: oc2Prompts().slice(from) };
            };
            const r1 = await apTurn(apList);
            const r2 = await apTurn(`plan: ${apList}`);
            const r3 = await apTurn(apList, { command: "plan" });
            const r4 = await apTurn("1. fix src/cart.ts rounding\n2. review src/tax.ts");
            const r5 = await apTurn("1. review it\n2. check them");
            settings.autoParallel = "offer";
            const r6 = await apTurn(apList);
            return { ap1: r1, ap2: r2, ap3: r3, ap4: r4, ap5: r5, ap6: r6 };
        });
        add("AP auto: a listed message runs as one lane per step", ap1.prompts.length === 3 && new Set(ap1.prompts.map((p) => p.session)).size === 3 && ap1.result?.metadata?.kind === "parallel" && ap1.result?.metadata?.autoLanes === true);
        add("AP auto: each lane gets its own step, and the turn says why", ap1.prompts.some((p) => p.text.startsWith("trace subtotal() callers in src/checkout.ts")) && /`autoParallel`: your 3 listed steps run as 3 lanes/.test(ap1.md));
        add("AP auto: a plan: prefix keeps one turn", ap2.prompts.length === 1 && ap2.result?.metadata?.kind === "plan");
        add("AP auto: /plan keeps one turn", ap3.prompts.length === 1);
        add("AP auto: a list with an edit step is one turn", ap4.prompts.length === 1);
        add("AP auto: steps without a concrete target are one turn", ap5.prompts.length === 1);
        add("AP offer (the default): a listed message is one turn", ap6.prompts.length === 1 && ap6.result?.metadata?.kind === "plan");
        const apAnswer = `Plan:\n\n${apList}`;
        const apChip = (chips) => chips.some((c) => c.command === "parallel");
        add("AP offer: a lanes-shaped plan answer still gets the lanes chip", apChip(ext.__test.suggestFollowups({ agent: "plan", answer: apAnswer, steps: [] })));
        settings.autoParallel = "off";
        add("AP off: no lanes chip either", !apChip(ext.__test.suggestFollowups({ agent: "plan", answer: apAnswer, steps: [] })));
        add("AP the prompt rule is the chip's rule", JSON.stringify(ext.__test.laneItems?.(apList, ext.__test.splitLanes)) === JSON.stringify(["review src/cart.ts for rounding", "trace subtotal() callers in src/checkout.ts", "check src/tax.ts against the spec"]));
        settings.autoParallel = "offer";

        // SG: a subagent call (the `task` tool; `subagent` on OpenCode 2) is labelled by who does it.
        const D = (...a) => ext.__test.stepDetail?.(...a);
        add("SG a task call reads 'agent: description'", D({ subagent_type: "explore", description: "find auth handlers", prompt: "long prompt" }) === "explore: find auth handlers");
        add("SG other tools keep their precedence", D({ command: "npm test", description: "run tests" }) === "npm test" && D({ filePath: "a.ts" }) === "a.ts" && D({}) === "" && D(undefined, "") === "");
        oc2Script("sg-task", {
            events: [
                { tool: "subagent", input: { description: "find auth handlers", prompt: "Search the repo", agent: "explore" }, output: "found 3" },
                { text: "sg answer" }
            ]
        });
        const sgSt = stream();
        const sgSent = await oc2Use(async () => {
            await global.__handler({ prompt: "where are the auth handlers in sg [[script:sg-task]]" }, { history: [] }, sgSt.response, sgSt.token);
            return oc2Prompts();
        });
        add(`SG the chat row names the subagent (${sgSent.length} prompt)`, sgSent.length === 1 && sgSt.progress.concat(sgSt.chatMarkdown).some((l) => /explore: find auth handlers/.test(plain(l))));

        // RT over the CLI transport: the same failed-task mark, cleared by a later completed call.
        const rtcInput = { subagent_type: "explore", description: "find auth handlers", prompt: "Search the repo" };
        const rtcFailed = { type: "tool_use", sessionID: "ses_rtc", part: { id: "prt_c1", tool: "task", state: { status: "error", error: "provider overloaded", input: rtcInput, metadata: { sessionId: "ses_rtc_child" }, time: { start: 0, end: 9 } } } };
        const rtcDone = { type: "tool_use", sessionID: "ses_rtc", part: { id: "prt_c2", tool: "task", state: { status: "completed", input: rtcInput, output: "found 3", metadata: { sessionId: "ses_rtc_child2" }, time: { start: 10, end: 90 } } } };
        const rtcEnd = [
            { type: "text", sessionID: "ses_rtc", part: { text: "rtc answer" } },
            { type: "step_finish", sessionID: "ses_rtc", part: { reason: "stop", cost: 0, tokens: { input: 1, output: 1, reasoning: 0, total: 2, cache: { read: 0, write: 0 } } } }
        ];
        const rtcTurn = async (name, events, prompt) => {
            settings.executable = writeFake(name, events);
            const st = stream();
            const result = await global.__handler({ prompt }, { history: [] }, st.response, st.token);
            return { result, chips: global.__participant.followupProvider.provideFollowups(result, {}, st.token) || [] };
        };
        const rtc1 = await rtcTurn("fake-rtc1.js", [rtcFailed, ...rtcEnd], "where are the auth handlers in rtc one");
        add(
            `RT a failed task over the CLI transport leaves its mark and a first Resume chip (${JSON.stringify(rtc1.result?.metadata?.failedTask)})`,
            rtc1.result?.metadata?.failedTask?.taskId === "ses_rtc_child" && /Resume explore$/.test(rtc1.chips[0]?.label ?? "")
        );
        const rtc2 = await rtcTurn("fake-rtc2.js", [rtcFailed, rtcDone, ...rtcEnd], "where are the auth handlers in rtc two");
        add("RT …and over the CLI transport a task that then completed leaves none", !rtc2.result?.metadata?.failedTask && !rtc2.chips.some((c) => /Resume/.test(c.label)));

        Object.assign(settings, efSaved);
        globalMemento.clear();
        memento.clear();
    }

    // FT: two answer-derived chips. Failing tests named in a dev answer get
    // "Fix failing tests" instead of "Test it"; an unsettled answer on a model
    // with a higher level gets one more look at that effort.
    {
        const ft = (agent, answer, steps = [], nextEffort) => ext.__test.naturalFollowups({ agent, answer, steps, nextEffort });
        const FN = FJ.natural;
        const ftEdit = [{ tool: "edit", detail: "src/cart.ts", filePath: "src/cart.ts" }];
        const ftLabel = (k, vars = {}) => (FN[k] ? `${FN[k].kao} ${FN[k].label.replace(/\{(\w+)\}/g, (_, v) => vars[v])}` : `(no natural.${k})`);
        const has = (chips, k, vars) => chips.some((c) => c.label === ftLabel(k, vars));
        const ft1 = ft("dev", "Updated the rounding in cart.ts.\n\n2 tests failed: cart rounding, tax rounding.", ftEdit);
        add("FT a dev answer reporting failing tests offers Fix failing tests, not Test it", has(ft1, "fixTests") && !has(ft1, "tests") && ft1.find((c) => c.label === ftLabel("fixTests")).command === "dev");
        const ft2 = ft("dev", "Updated the rounding in cart.ts. The tests are still failing on the tax case.", ftEdit);
        add("FT 'tests are still failing' counts", has(ft2, "fixTests"));
        const ft3 = ft("dev", "Updated the rounding in cart.ts. All 12 tests pass, 0 failed.", ftEdit);
        add("FT '0 failed' is not a failure; passing tests get neither chip", !has(ft3, "fixTests") && !has(ft3, "tests"));
        const ft3b = ft("dev", "Updated the rounding in cart.ts. 0 tests failed.", ftEdit);
        const ft3c = ft("dev", "Updated the rounding in cart.ts. No tests failed.", ftEdit);
        add("FT '0 tests failed' is not a failure", !has(ft3b, "fixTests"));
        add("FT 'No tests failed' is not a failure", !has(ft3c, "fixTests"));
        const ft4 = ft("plan", "The checkout flow calls subtotal() twice. 3 tests failed in CI last week.");
        add("FT a plan answer never gets Fix failing tests", !has(ft4, "fixTests"));
        const ft5 = ft("plan", "The rounding happens in subtotal(). I'm not sure whether tax.ts rounds again before the total.", [], "high");
        const ftDeep = ft5.find((c) => c.label === ftLabel("deeper", { effort: "high" }));
        add("FT an unsure answer with a higher level gets Dig deeper", Boolean(ftDeep) && ftDeep.command === "plan");
        add("FT Dig deeper sends its effort as a prefix the next turn parses", ftDeep && ext.__test.parseChatPrompt(ftDeep.prompt).effort === "high" && ext.__test.parseChatPrompt(ftDeep.prompt).task === FN.deeper?.prompt.replace("{tail}", FJ.tail));
        add("FT no higher level: no Dig deeper", !ft("plan", "I'm not sure whether tax.ts rounds again.", []).some((c) => /Dig deeper/.test(c.label)));
        add("FT a settled answer: no Dig deeper", !ft("plan", "The rounding happens in subtotal() and nowhere else.", [], "high").some((c) => /Dig deeper/.test(c.label)));
        add("FT a strange level name never reaches a prompt", !ft("plan", "I'm not sure why it fails.", [], "high; rm -rf").some((c) => /Dig deeper/.test(c.label)));
    }

    // BK: chip backoff per kind, driven through real turns in one thread. A cue
    // chip passed over three times running is held for 2 messages, then 4; a
    // chip taken clears its kind; a control command between turns is neither;
    // the agent's own offer is never held. On OpenCode 2 (0.0.252): all 8 dev
    // turns continue the one 2.x session.
    {
        globalMemento.clear();
        ext.__test.resetChipBackoff();
        oc2Script("bk-edit", {
            events: [
                { tool: "edit", input: { filePath: "src/cart.ts" }, output: "ok" },
                { text: "Updated the rounding in cart.ts. Want me to add a regression test for the rounding?" }
            ]
        });
        const bkHistory = [];
        const bkTurn = async (request) => {
            const st = stream();
            const result = await global.__handler({ command: "dev", ...request }, { history: [...bkHistory] }, st.response, st.token);
            bkHistory.push(turnOf(result.metadata));
            return { result, chips: global.__participant.followupProvider.provideFollowups(result, {}, st.token) || [] };
        };
        const typed = (n) => bkTurn({ prompt: `update the rounding in src/cart.ts, pass ${n}` });
        const offer = (b) => b.chips.some((c) => /regression test/.test(c.label));
        const review = (b) => b.chips.some((c) => /Review cart\.ts/.test(c.label));
        const tests = (b) => b.chips.some((c) => /Test it/.test(c.label));
        const labels = (b) => b.chips.map((c) => c.label).join(" | ");
        const { bk1, bk3, bk4, bk5, bk6, bk7, bk8, bkSent } = await oc2Use(async () => {
            const r1 = await typed(1);
            await typed(2);
            const r3 = await typed(3);
            // A /help, then Test it from the turn before it: the click still counts
            // as taken. Counted as a pass, /help would hold both kinds right here.
            const bkHelpSt = stream();
            const bkHelp = await global.__handler({ command: "help", prompt: "" }, { history: [...bkHistory] }, bkHelpSt.response, bkHelpSt.token);
            bkHistory.push(turnOf(bkHelp.metadata));
            const bkTest = r3.chips.find((c) => /Test it/.test(c.label));
            const r4 = await bkTurn({ command: bkTest?.command, prompt: bkTest?.prompt ?? "" });
            const r5 = await typed(5);
            const r6 = await typed(6);
            const r7 = await typed(7);
            const r8 = await typed(8);
            return { bk1: r1, bk3: r3, bk4: r4, bk5: r5, bk6: r6, bk7: r7, bk8: r8, bkSent: oc2Prompts() };
        }, "bk-edit");
        add(
            `BK a dev turn that edited offers the agent's offer, Review and Test it (${labels(bk1)}, ${bkSent.length} prompts)`,
            /^ses_fakeTwo/.test(bk1.result?.metadata?.sessionId ?? "") && bkSent.length === 8 && new Set(bkSent.map((p) => p.session)).size === 1 && offer(bk1) && review(bk1) && tests(bk1)
        );
        add("BK a chip reaches the host without its kind", bk1.chips.every((c) => !("kind" in c)));
        add("BK a finished turn logs the kinds of the chips it offered", logLines.some((l) => /chips offered: offer, review1, tests/.test(l)));
        add("BK passed over twice: nothing held yet", review(bk3) && tests(bk3));
        add(`BK a chip taken after a control command counts as taken, and holds nothing (${labels(bk4)})`, review(bk4) && tests(bk4));
        add("BK a taken chip is logged by its kind", logLines.some((l) => /chip taken: tests\b/.test(l)));
        add(
            `BK Review passed over three times running is held back; Test it, taken since, and the agent's offer are not (${labels(bk5)})`,
            !review(bk5) && tests(bk5) && offer(bk5)
        );
        add("BK …still held on the next message", !review(bk6) && tests(bk6));
        add(`BK …back after two messages, while Test it reaches its own third pass (${labels(bk7)})`, review(bk7) && !tests(bk7) && offer(bk7));
        const bkState = globalMemento.get("opencodeCopilotBridge.chipBackoff");
        add(
            `BK a kind passed over again after its hold is held twice as long (${JSON.stringify(bkState)})`,
            !review(bk8) && !tests(bk8) && offer(bk8) && bkState?.kinds?.review1?.passed === 4 && bkState.kinds.review1.until - bkState.message === 4
        );
        globalMemento.clear();
        ext.__test.resetChipBackoff();
    }

    // deactivate() runs near the end (AGENTS.md §5): the groups after it must not
    // start a server (KA…MA once ran turns against a torn-down extension).
    globalMemento.delete("opencode.usage.v1");
    ext.deactivate();
    add("GC deactivate does not resurrect the usage store", globalMemento.get("opencode.usage.v1") === undefined);

    // IL (v186): @oc in inline chat (Ctrl+I). The manifest half guards the
    // stable-host trap measured in chatParticipant.contribution.ts (main): a
    // participant declaring `locations` without the chatParticipantAdditions
    // proposal is SKIPPED — so the panel participant must never declare it.
    const ilPkg = require(path.join(__dirname, "..", "package.json"));
    const ilParts = ilPkg.contributes.chatParticipants || [];
    const ilMain = ilParts.find((p) => p.id === "opencodeCopilotBridge.chat");
    const ilInline = ilParts.find((p) => p.id === "opencodeCopilotBridge.inline");
    add("IL the panel participant declares no locations (a stable host would skip it)", Boolean(ilMain) && ilMain.locations === undefined);
    add(
        "IL the inline participant is @oc in the editor only",
        Boolean(ilInline) && ilInline.name === "oc" && JSON.stringify(ilInline.locations) === JSON.stringify(["editor"])
    );
    add("IL the only API proposal is chatParticipantAdditions", JSON.stringify(ilPkg.enabledApiProposals) === JSON.stringify(["chatParticipantAdditions"]));
    add("IL the inline participant has its activation event", ilPkg.activationEvents.includes("onChatParticipant:opencodeCopilotBridge.inline"));
    const ilMainCmds = new Map((ilMain?.commands || []).map((c) => [c.name, c.description]));
    add(
        "IL every inline command is a panel command, same description",
        (ilInline?.commands || []).length > 0 && ilInline.commands.every((c) => ilMainCmds.get(c.name) === c.description)
    );
    const ilReg = global.__participants || {};
    add(
        "IL activate registers both participants, each with icon and follow-ups",
        ["opencodeCopilotBridge.chat", "opencodeCopilotBridge.inline"].every(
            (id) => ilReg[id] && ilReg[id].participant.iconPath && typeof ilReg[id].participant.followupProvider?.provideFollowups === "function"
        )
    );
    add("IL the panel handler is still the one the suite drives", ilReg["opencodeCopilotBridge.chat"]?.handler === global.__handler);

    // Behaviour: the inline turn sends its selection even with
    // includeEditorSelection off; the panel turn, same editor, does not.
    settings.includeEditorSelection = false;
    settings.chatDensity = "full";
    vscodeStub.workspace.workspaceFolders = [{ uri: { fsPath: work }, name: path.basename(work), index: 0 }];
    const ilDoc = (text) => ({ uri: { fsPath: path.join(work, "src", "sel.ts"), scheme: "file" }, getText: () => text });
    const ilSel = (a, b, empty) => ({ isEmpty: empty, start: { line: a }, end: { line: b }, active: { line: b } });
    const ilInlineHandler = ilReg["opencodeCopilotBridge.inline"]?.handler;
    // On OpenCode 2: each turn's posted prompt is what OpenCode got, and the session it went to.
    const { il1, il2, il3, il4 } = await oc2Use(async () => {
        const ilRun = async (handler, prompt, ctx = {}) => {
            const s = stream();
            const from = oc2Prompts().length;
            const r = await handler({ prompt }, ctx, s.response, s.token);
            const sent = oc2Prompts().slice(from);
            return { r, sent, prompt: sent.at(-1)?.text ?? "", s };
        };
        memento.clear();
        vscodeStub.window.activeTextEditor = { document: ilDoc("const x = 1;\nreturn x;"), selection: ilSel(2, 3, false) };
        const one = await ilRun(ilInlineHandler, "explain this block");
        memento.clear();
        const two = await ilRun(global.__handler, "explain this block");
        // Nothing selected: the file and cursor line go, and a bare `fix` is a task.
        memento.clear();
        vscodeStub.window.activeTextEditor = { document: ilDoc(""), selection: ilSel(6, 6, true) };
        const three = await ilRun(ilInlineHandler, "fix");
        // The inline widget keeps its own session: its turns bind the thread.
        const four = await ilRun(ilInlineHandler, "and the next line?", {
            history: [{ participant: "opencodeCopilotBridge.inline", prompt: "fix", result: three.r }]
        });
        return { il1: one, il2: two, il3: three, il4: four };
    });
    add(
        `IL an inline turn sends its selection with includeEditorSelection off (${il1.sent.length} prompt)`,
        il1.sent.length === 1 && il1.prompt.includes("Active selection — src/sel.ts:3-4") && il1.prompt.includes("return x;")
    );
    add("IL a panel turn, same editor, sends no selection", il2.sent.length === 1 && il2.prompt.startsWith("explain this block") && !il2.prompt.includes("Active selection"));
    add("IL an empty inline selection sends the file and cursor line", il3.prompt.includes("Inline chat — src/sel.ts:7 (cursor, nothing selected)"));
    add("IL a bare `fix` inline is run, not gated as vague", il3.r?.metadata?.kind !== "clarify" && il3.sent.length === 1 && il3.prompt.startsWith("fix"));
    add(
        `IL a second inline turn continues the widget's session (${il3.sent[0]?.session} → ${il4.sent[0]?.session})`,
        Boolean(il3.r?.metadata?.sessionId) && il4.sent.length === 1 && il4.sent[0].session === il3.r.metadata.sessionId && il3.sent[0]?.session === il3.r.metadata.sessionId
    );
    add(
        "IL threadSession reads inline turns",
        ext.__test.threadSession([{ participant: "opencodeCopilotBridge.inline", result: il3.r }], work)?.id === il3.r?.metadata?.sessionId
    );
    vscodeStub.window.activeTextEditor = undefined;

    // MB (v187): followups hardening. A chip with nothing to send is left out
    // (never thrown — provideFollowups would lose every chip), and the JSON's
    // cross-references are checked here, at build time, by the same function
    // activation logs with. A broken JSON must not stop @oc activating.
    {
        const mbNoText = (() => {
            try {
                return ext.__test.chipOf("RUN_ANYWAY", "dev") === undefined;
            } catch {
                return false;
            }
        })();
        add("MB chipOf leaves out an @kind chip with no prompt (no throw)", mbNoText);
        add("MB chipOf accepts the same chip once text is supplied", ext.__test.chipOf("RUN_ANYWAY", "dev", "do it")?.prompt === "do it");
        add("MB chipOf of an unknown key is undefined, not a crash", ext.__test.chipOf("NOPE", "dev", "x") === undefined);
        const mbData = require(path.join(__dirname, "..", "src", "followups.json"));
        const mbOk = Object.values(mbData.cases).every((keys) =>
            keys.every((k) => {
                const c = ext.__test.chipOf(k, "dev", "sent text");
                return Boolean(c) && c.prompt === "sent text" && typeof c.command === "string";
            })
        );
        add("MB every CASES chip resolves from the JSON alone", mbOk);
        const mbLogBefore = logLines.length;
        let mbChips = ["threw"];
        try {
            mbChips = global.__participant.followupProvider.provideFollowups({ metadata: { kind: "clarify", agent: "plan", prompt: "" } }, {}, {}) || [];
        } catch {
            // a throw here is the bug this check exists for
        }
        add(
            "MB a clarify turn with an empty prompt yields no chip and one log line, no throw",
            mbChips.length === 0 && logLines.slice(mbLogBefore).some((l) => /chip RUN_ANYWAY left out/.test(l))
        );
        add("MB followups.json has no broken cross-reference", JSON.stringify(ext.__test.followupsProblems()) === "[]");
        const mbBroken = JSON.parse(JSON.stringify(mbData));
        mbBroken.chips.RETRY.prompt = "RETR";
        mbBroken.chips.PING.command = "bogus";
        mbBroken.cases.done = [...mbBroken.cases.done, "NOPE"];
        const mbFound = ext.__test.followupsProblems(mbBroken);
        add(
            "MB followupsProblems names each broken reference",
            mbFound.length === 3 && /RETRY.*RETR/.test(mbFound.join("|")) && /PING.*bogus/.test(mbFound.join("|")) && /NOPE/.test(mbFound.join("|"))
        );
        add("MB activation logged no followups.json problem", !logLines.some((l) => l.startsWith("followups.json:")));
    }

    // ==================== v187 ====================
    // MC: model catalog v2 — names and providers. The model JSON `--verbose`
    // prints carries `options` and `headers` (credentials live there); only
    // name, provider and context may ever be kept.
    {
        const SECRET = "sk-v187-do-not-store";
        const verboseOut = [
            "acme-gateway/Oasis",
            JSON.stringify({ id: "Oasis", providerID: "acme-gateway", name: "Oasis (Model-2, Investigation & log analysis)", limit: { context: 128000, output: 8000 }, headers: { Authorization: `Bearer ${SECRET}` }, options: { apiKey: SECRET } }, null, 2),
            "acme-gateway/Tundra",
            JSON.stringify({ id: "Tundra", providerID: "acme-gateway", name: "Tundra (Model-1, Code generation & refactors)", limit: { context: 200000 } }, null, 2),
            "opencode/big-pickle",
            ""
        ].join("\n");
        const mcInfo = ext.__test.parseVerboseModels(verboseOut);
        add(
            "MC --verbose output parses into names, provider and context",
            mcInfo["acme-gateway/Oasis"]?.name === "Oasis (Model-2, Investigation & log analysis)" &&
                mcInfo["acme-gateway/Tundra"]?.context === 200000 &&
                mcInfo["acme-gateway/Oasis"]?.provider === "acme-gateway" &&
                mcInfo["opencode/big-pickle"]?.name === "opencode/big-pickle"
        );
        add("MC nothing from options or headers is kept", !JSON.stringify(mcInfo).includes(SECRET) && !JSON.stringify(mcInfo).includes("headers"));
        add("MC the id list from --verbose output is the ids alone", ext.__test.parseModelList(verboseOut).join() === "acme-gateway/Oasis,acme-gateway/Tundra,opencode/big-pickle");
        const mcProv = ext.__test.parseProviders({
            providers: [{ id: "acme-gateway", name: "Acme", models: { Tundra: { name: "Tundra (Model-1, Code generation & refactors)", limit: { context: 200000 }, headers: { k: SECRET } } } }],
            default: {}
        });
        add(
            "MC GET /config/providers gives the provider's display name",
            mcProv["acme-gateway/Tundra"]?.providerName === "Acme" && mcProv["acme-gateway/Tundra"]?.name.startsWith("Tundra (") && !JSON.stringify(mcProv).includes(SECRET)
        );
        const mcAll = ext.__test.parseProviders({ all: [{ id: "a", name: "A", models: { x: { name: "X" } } }, { id: "b", name: "B", models: { y: { name: "Y" } } }], connected: ["a"] });
        add("MC the /provider shape keeps connected providers only", Object.keys(mcAll).join() === "a/x");

        // Live via the CLI, with --verbose.
        const mcFake = writeFake("fake-models-v.js", []);
        fs.appendFileSync(mcFake.replace(/\.cmd$/, ""), `process.stdout.write(${JSON.stringify(verboseOut)});\n`);
        globalMemento.clear();
        const mcLive = await ext.__test.getModelCatalog(mcFake, work);
        add("MC the CLI is asked with --verbose", lastArgv("fake-models-v.js").slice(-2).join(" ") === "models --verbose");
        add("MC a live catalog carries names", mcLive.source === "live" && mcLive.info["acme-gateway/Tundra"]?.name.startsWith("Tundra ("));
        const mcStored = globalMemento.get("opencode.models.v2");
        add("MC the cache is v2, with names and without secrets", mcStored?.info?.["acme-gateway/Oasis"]?.name.startsWith("Oasis") && !JSON.stringify(mcStored).includes(SECRET));
        // A CLI that rejects --verbose still yields the ids.
        const mcOld = writeFake("fake-models-old.js", []);
        fs.appendFileSync(mcOld.replace(/\.cmd$/, ""), "if (process.argv.includes('--verbose')) { process.stderr.write('Unknown argument: verbose'); process.exit(1); }\nprocess.stdout.write('acme/one\\nacme/two\\n');\n");
        globalMemento.clear();
        const mcOldCat = await ext.__test.getModelCatalog(mcOld, work, { force: true });
        add("MC a CLI without --verbose falls back to plain `models`", mcOldCat.source === "live" && mcOldCat.models.join() === "acme/one,acme/two" && lastArgv("fake-models-old.js").slice(-1)[0] === "models");
        // A v1 cache (≤0.0.186) is still served.
        globalMemento.clear();
        globalMemento.set("opencode.models.v1", { models: ["old/one"], fetchedAt: Date.now() });
        const mcV1 = await ext.__test.getModelCatalog("definitely-not-a-real-binary", work);
        add("MC a v1 cache is still read", mcV1.source === "cached" && mcV1.models.join() === "old/one");
        globalMemento.clear();

        // A running server answers with provider names; no process is spawned.
        const mcHttp = require("node:http");
        const mcHits = [];
        const mcServer = mcHttp.createServer((req, res) => {
            mcHits.push(req.url);
            if (req.url.startsWith("/config/providers")) {
                res.setHeader("content-type", "application/json");
                res.end(JSON.stringify({ providers: [{ id: "acme-gateway", name: "Acme", models: { Tundra: { name: "Tundra (Model-1, Code generation & refactors)" }, Oasis: { name: "Oasis (Model-2, Investigation & log analysis)" } } }], default: {} }));
                return;
            }
            res.statusCode = 404;
            res.end();
        });
        await new Promise((r) => mcServer.listen(0, "127.0.0.1", r));
        const mcSaved = { transport: settings.transport, serverPort: settings.serverPort, serverHostname: settings.serverHostname };
        Object.assign(settings, { transport: "server", serverPort: mcServer.address().port, serverHostname: "127.0.0.1" });
        const mcSrv = await ext.__test.getModelCatalog("definitely-not-a-real-binary", work, { force: true });
        add(
            "MC with a server running, the catalog comes from it, provider names included",
            mcSrv.source === "live" && mcSrv.info["acme-gateway/Tundra"]?.providerName === "Acme" && mcSrv.models.length === 2
        );
        add("MC the server request is scoped to the folder", mcHits.some((u) => u.startsWith("/config/providers") && u.includes("directory=")));
        settings.transport = "cli";
        mcHits.length = 0;
        await ext.__test.getModelCatalog(mcFake, work, { force: true });
        add("MC transport cli never asks the server", mcHits.length === 0);
        Object.assign(settings, mcSaved);
        mcServer.close();
        globalMemento.clear();
    }

    // MN: names in the picker and in /model.
    {
        globalMemento.set("opencode.models.v2", {
            models: ["acme-gateway/Tundra", "acme-gateway/Oasis"],
            info: {
                "acme-gateway/Tundra": { id: "acme-gateway/Tundra", name: "Tundra (Model-1, Code generation & refactors)", provider: "acme-gateway", providerName: "Acme", context: 200000 },
                "acme-gateway/Oasis": { id: "acme-gateway/Oasis", name: "Oasis (Model-2, Investigation & log analysis)", provider: "acme-gateway", providerName: "Acme" }
            },
            fetchedAt: Date.now()
        });
        const realCfg = vscodeStub.workspace.getConfiguration;
        const realPick = vscodeStub.window.showQuickPick;
        const realInfo = vscodeStub.window.showInformationMessage;
        let mnItems = [];
        const mnWrites = [];
        let mnWhere = {};
        vscodeStub.workspace.getConfiguration = () => ({
            get: (key, def) => (settings[key] !== undefined ? settings[key] : def),
            inspect: () => mnWhere,
            update: async (key, value, target) => void mnWrites.push([key, value, target])
        });
        vscodeStub.window.showInformationMessage = () => undefined;
        const mnPick = async (choose) => {
            mnWrites.length = 0;
            vscodeStub.window.showQuickPick = async (items) => ((mnItems = items), choose(items));
            await registeredCommands.get("opencodeCopilotBridge.setModel")();
        };
        const ocJson = path.join(work, "opencode.json");
        const hadOc = fs.existsSync(ocJson);
        const ocBefore = hadOc ? fs.readFileSync(ocJson, "utf8") : "";
        fs.writeFileSync(ocJson, JSON.stringify({ model: "acme-gateway/Tundra" }));
        settings.model = "";
        mnWhere = {};
        await mnPick((items) => items.find((i) => i.label.startsWith("$(chip) Oasis (")));
        const mnTundra = mnItems.find((i) => i.modelId === "acme-gateway/Tundra");
        add(
            "MN the picker shows names, the id beside them, provider and context below",
            mnTundra?.label === "$(chip) Tundra (Model-1, Code generation & refactors)" && mnTundra.description.includes("acme-gateway/Tundra") && mnTundra.detail === "Acme · 200k context"
        );
        add("MN picking by name pins the id", mnWrites.length === 1 && mnWrites[0][1] === "acme-gateway/Oasis");
        add("MN 'Use OpenCode default' names what OpenCode picks", /Use OpenCode default \(Tundra \(Model-1, Code generation & refactors\), from opencode\.json\)/.test(mnItems[0].label));
        settings.model = "gone/model";
        mnWhere = { workspaceValue: "gone/model" };
        await mnPick(() => undefined);
        add("MN a pin the catalog no longer lists is shown as (not listed)", mnItems.some((i) => i.modelId === "gone/model" && /\(not listed\)/.test(i.description)));
        settings.model = "acme-gateway/Tundra";
        mnWhere = { workspaceValue: "acme-gateway/Tundra" };
        memento.clear();
        const mnM = stream();
        await global.__handler({ prompt: "", command: "model" }, {}, mnM.response, mnM.token);
        const mnMd = plain(mnM.chatMarkdown.join(""));
        add("MN /model shows the pin by name and id, and where it lives", mnMd.includes("1. Tundra (Model-1, Code generation & refactors) · `acme-gateway/Tundra` · Workspace settings, chat only"));
        settings.model = "gone/model";
        const mnG = stream();
        await global.__handler({ prompt: "", command: "model" }, {}, mnG.response, mnG.token);
        add("MN /model flags a pin the catalog does not list", plain(mnG.chatMarkdown.join("")).includes("`gone/model` · Workspace settings, chat only · (not listed)"));
        settings.model = "";
        if (hadOc) fs.writeFileSync(ocJson, ocBefore);
        else fs.rmSync(ocJson, { force: true });
        vscodeStub.workspace.getConfiguration = realCfg;
        vscodeStub.window.showQuickPick = realPick;
        vscodeStub.window.showInformationMessage = realInfo;
    }

    // SN: short model names — one match or a refusal, never a guess.
    {
        const snCat = {
            models: ["acme-gateway/Tundra", "acme-gateway/Oasis", "openai/gpt-5-flash", "google/gemini-flash", "google/gemini-pro"],
            info: {
                "acme-gateway/Tundra": { name: "Tundra (Model-1, Code generation & refactors)" },
                "acme-gateway/Oasis": { name: "Oasis (Model-2, Investigation & log analysis)" }
            }
        };
        const R = (ref) => ext.__test.resolveModelRef(ref, snCat);
        add("SN a short name resolves to the one model it names, any case", R("tundra").id === "acme-gateway/Tundra" && R("OASIS").id === "acme-gateway/Oasis");
        add("SN a unique prefix of 3+ letters resolves; shorter does not", R("tun").id === "acme-gateway/Tundra" && "unknown" in R("tu"));
        add("SN two matches are refused with both named", JSON.stringify(R("gemini-flash")) === JSON.stringify({ id: "google/gemini-flash" }) && R("gpt").id === "openai/gpt-5-flash" && Array.isArray(R("g").ambiguous) === false);
        const snAmb = ext.__test.resolveModelRef("flash", { models: ["openai/flash", "google/flash"], info: {} });
        add("SN an ambiguous short name lists every candidate", Array.isArray(snAmb.ambiguous) && snAmb.ambiguous.join() === "openai/flash,google/flash");
        add("SN a full id passes through as typed, even unlisted", R("x/y").id === "x/y" && R("x/y").unlisted === true && R("acme-gateway/tundra").id === "acme-gateway/Tundra");
        add("SN a label reads name then id", ext.__test.modelLabel("acme-gateway/Tundra", snCat.info) === "Tundra (Model-1, Code generation & refactors) · `acme-gateway/Tundra`" && ext.__test.modelLabel("x/y", {}) === "`x/y`");

        // On OpenCode 2: the model is what the session was sent (`POST …/model`), and a
        // refusal leaves no prompt in the record.
        const snT = stream();
        const snA = stream();
        const snU = stream();
        const sn = await oc2Use(async () => {
            const turn = async (prompt, st) => {
                const from = oc2Reqs().length;
                await global.__handler({ prompt }, {}, st.response, st.token);
                return oc2Reqs().slice(from);
            };
            globalMemento.set("opencode.models.v2", { models: snCat.models, info: snCat.info, fetchedAt: Date.now() });
            memento.clear();
            return { t: await turn("model:tundra why is login slow", snT), a: await turn("model:gemini why is login slow", snA), u: await turn("model:nosuch why is login slow", snU) };
        });
        const snPosts = (reqs, tail) => reqs.filter((r) => r.method === "POST" && new RegExp(`^/api/session/[^/]+/${tail}$`).test(r.path ?? ""));
        const snSentModel = snPosts(sn.t, "model").map((r) => `${r.body?.model?.providerID}/${r.body?.model?.id}`);
        const snSent = snPosts(sn.t, "prompt").map((r) => String(r.body?.text ?? ""));
        add(`SN \`model:tundra\` sends the full id (${snSentModel.join()})`, snSentModel.join() === "acme-gateway/Tundra" && snSent.length === 1 && snSent[0].startsWith("why is login slow"));
        add(
            "SN an ambiguous `model:` is refused before anything runs",
            !sn.a.some((r) => r.method === "POST") && /matches .*google\/gemini-flash.*google\/gemini-pro/.test(snA.chatMarkdown.join(""))
        );
        add("SN an unknown short name is refused, not sent", snPosts(sn.u, "prompt").length === 0 && /not in OpenCode's model list/.test(snU.chatMarkdown.join("")));
        add(`SN an unknown short name refetches the catalog even when the cache is fresh (${sn.u.map((r) => `${r.method} ${r.path}`).join(", ")})`, sn.u.some((r) => r.method === "GET" && r.path === "/api/model"));

        // Real `opencode models --verbose` shape, captured 2026-09-29 on a
        // company gateway, provider renamed acme-gateway (trimmed to the fields that matter; options/headers
        // kept to prove they are dropped). One id holds three slashes.
        const snModel = (id, name) => `acme-gateway/${id}\n` + JSON.stringify({
            id, api: { id, npm: "@ai-sdk/openai-compatible", url: "" }, status: "active", name, providerID: "acme-gateway",
            options: { apiKey: "SECRET" }, limit: { context: 1000000, output: 128000 }, headers: { Authorization: "SECRET" }, variants: {}
        }, null, 2) + "\n";
        const snRaw = [
            ["Arbor", "Arbor (Model-3, Documentation & summaries)"],
            ["Aspen", "Aspen (Model-4, Deep reasoning & architecture)"],
            ["Auto", "Auto"],
            ["openrouter/moonshotai/kimi-k3", "Kimi K3"],
            ["Oasis", "Oasis (Model-2, Investigation & log analysis)"],
            ["Tundra", "Tundra (Model-1, Code generation & refactors)"]
        ].map(([id, name]) => snModel(id, name)).join("");
        const snReal = { models: ext.__test.parseModelList(snRaw), info: ext.__test.parseVerboseModels(snRaw) };
        const RR = (ref) => ext.__test.resolveModelRef(ref, snReal);
        const kimi = "acme-gateway/openrouter/moonshotai/kimi-k3";
        add("SN the real verbose output parses: six ids, names, nothing secret", snReal.models.length === 6 && snReal.info[kimi]?.name === "Kimi K3" && !JSON.stringify(snReal.info).includes("SECRET"));
        add("SN a multi-slash id resolves by its last segment", RR("kimi-k3").id === kimi && RR("KIMI-K").id === kimi && "unknown" in RR("k3"));
        add("SN a multi-slash id resolves by its own id or any /-suffix", RR("openrouter/moonshotai/kimi-k3").id === kimi && RR("moonshotai/kimi-k3").id === kimi && RR("MoonshotAI/Kimi-K3").id === kimi);
        add("SN a routing prefix is not a short name", "unknown" in RR("openrouter") && "unknown" in RR("moonshotai"));
        add("SN the real catalog's short names still resolve", RR("tundra").id === "acme-gateway/Tundra" && RR("arb").id === "acme-gateway/Arbor" && RR("auto").id === "acme-gateway/Auto" && RR("kimi").id === kimi);
        const snSuf = ext.__test.resolveModelRef("m/x", { models: ["a/m/x", "b/m/x"], info: {} });
        add("SN a /-suffix matching two ids is refused with both", Array.isArray(snSuf.ambiguous) && snSuf.ambiguous.join() === "a/m/x,b/m/x");
        add("SN an unknown full id still passes through as typed", RR("x/y").id === "x/y" && RR("x/y").unlisted === true);
    }

    // PL: /parallel per-lane models, models: fan-out, no cap, pipe-safe lanes.
    {
        const S = ext.__test.splitLanes;
        add("PL a | inside backticks is not a lane break", JSON.stringify(S("explain `grep a | wc -l` output | list deps")) === JSON.stringify(["explain `grep a | wc -l` output", "list deps"]));
        add("PL a markdown table row is one lane's text", S("review this:\n| a | b |\n| c | d |").length === 1);
        // v188 (D1): `|`, `;;` and a `---` line only. `||` is a shell OR, and a
        // spaced `::` is prose (`std :: vector`, `10 :: 20`): each would be a paid lane.
        add("PL `a || b` is one lane: a shell OR, not a split", JSON.stringify(S("run npm test || true")) === JSON.stringify(["run npm test || true"]));
        add("PL `||` beside a real split stays text", JSON.stringify(S("a || b | c")) === JSON.stringify(["a || b", "c"]));
        add("PL `::` never splits", S("explain std :: vector").length === 1 && S("ratio 10 :: 20").length === 1 && S("review std::vector usage").length === 1);
        add("PL ;; and a --- line still separate lanes", S("a ;; b\n---\nc").length === 3);
        add("PL every separator token splits", JSON.stringify(S("a | b ;; c\n---\nd")) === JSON.stringify(["a", "b", "c", "d"]));
        // v189: a Windows paste arrives with CRLF; 0.0.188 ran a 4-lane
        // `---` prompt as one lane (reproduced: LF 4, CRLF 1, CR 1).
        add("PL a CRLF or CR `---` line separates lanes", S("a\r\n---\r\nb\r\n---\r\nc").length === 3 && S("a\r---\rb").length === 2);
        add("PL a `---` line with spaces around it separates lanes", S("a\n  ---  \nb").length === 2);
        add("PL a CRLF table row is one lane's text", S("review this:\r\n| a | b |\r\n| c | d |").length === 1);
        add("PL a `---` line inside a fence is text", S("check this yaml\n```\n---\nkey: 1\n```\nnow").length === 1 && S("a - b | c-d").join() === "a - b,c-d");
        add("PL ;; inside backticks is text, the | outside still splits", JSON.stringify(S("explain `for(;;)` | explain `a | b`")) === JSON.stringify(["explain `for(;;)`", "explain `a | b`"]));
        add("PL an unclosed backtick guards the rest: a forgotten ` never splits a pipe", S("use `grep a | wc -l on the logs").length === 1 && S("a | b `x | y").length === 2);
        add("PL an unclosed fence guards the rest", S("check\n```\ncat a | sort").length === 1);
        add(
            "PL a lane's m: prefix splits off",
            JSON.stringify(ext.__test.splitModelPrefix("m:tundra review auth")) === JSON.stringify({ model: "tundra", task: "review auth" }) &&
                JSON.stringify(ext.__test.splitModelPrefix("model: oasis, read logs")) === JSON.stringify({ model: "oasis", task: "read logs" }) &&
                ext.__test.splitModelPrefix("review m:x later").model === undefined
        );
        add(
            "PL models: parses into models and one task",
            JSON.stringify(ext.__test.splitModelsFanout("models:tundra,oasis, aspen review auth")) === JSON.stringify({ models: ["tundra", "oasis"], task: "aspen review auth" }) &&
                ext.__test.splitModelsFanout("model:tundra x") === undefined
        );

        // On OpenCode 2 (0.0.252): each lane is a 2.x session whose model is set by
        // `POST …/model` before `POST …/prompt`, and an unknown lane model refetches
        // `GET /api/model` once per turn.
        oc2Script("pl-lane", {
            events: [
                { text: "lane answer" },
                { step: { finish: "stop", cost: 0.0031, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } } }
            ]
        });
        const plCat = {
            models: ["acme-gateway/Tundra", "acme-gateway/Oasis", "openai/gpt-5-flash", "google/gemini-flash", "google/gemini-pro"],
            info: {
                "acme-gateway/Tundra": { name: "Tundra (Model-1, Code generation & refactors)" },
                "acme-gateway/Oasis": { name: "Oasis (Model-2, Investigation & log analysis)" }
            }
        };
        const plPrompts = (reqs) => reqs.filter((r) => r.method === "POST" && /^\/api\/session\/[^/]+\/prompt$/.test(r.path ?? ""));
        const plModels = (reqs) => {
            const bySession = new Map(
                reqs.filter((r) => r.method === "POST" && /^\/api\/session\/[^/]+\/model$/.test(r.path ?? ""))
                    .map((r) => [r.path.split("/")[3], `${r.body?.model?.providerID}/${r.body?.model?.id}`])
            );
            return plPrompts(reqs).map((r) => bySession.get(r.path.split("/")[3]) ?? "").sort();
        };
        const plFetches = (reqs) => reqs.filter((r) => r.method === "GET" && r.path === "/api/model").length;
        const { pl1, pl2, pl3, pl4, pl5, plCrlf, pl5b, pl6, cl1, cl2, clSame, cl3, cl4 } = await oc2Use(async () => {
            const turn = async (prompt, command = "parallel") => {
                globalMemento.set("opencode.models.v2", { ...plCat, fetchedAt: Date.now() });
                memento.clear();
                const st = stream();
                const from = oc2Reqs().length;
                const result = await global.__handler({ prompt, command }, {}, st.response, st.token);
                const chips = global.__participant.followupProvider.provideFollowups(result, {}, st.token) || [];
                return { md: plain(st.chatMarkdown.join("")), result, chips, reqs: oc2Reqs().slice(from) };
            };
            const r1 = await turn("m:tundra review auth | m:oasis read the logs | list deps");
            const r2 = await turn("models:tundra,oasis review the auth flow");
            const r3 = await turn("models:tundra,oasis review auth | list deps");
            const r4 = await turn("models:tundra review auth");
            const r5 = await turn("m:nosuch review auth | list deps");
            const rCrlf = await turn("m:tundra review auth\r\n---\r\nm:oasis read the logs\r\n---\r\nlist deps");
            const r5b = await turn("m:nosuch1 a | m:nosuch2 b | m:nosuch3 c | list deps");
            const r6 = await turn("models:a1,a2,a3,a4,a5,a6,a7 x".replace(/a(\d)/g, "acme-gateway/M$1"));
            const c1 = await turn("models:tundra,oasis review the auth flow");
            const c2 = await turn("m:tundra review auth | m:oasis read the logs");
            const cSame = await turn("models:tundra,tundra review the auth flow");
            const c3 = await turn(c1.chips[0]?.prompt ?? "", c1.chips[0]?.command);
            const c4 = await turn(FJ.prompts.COMPARE_LANES.replace("{run}", "Lgone1").replace("{tail}", FJ.tail), "plan");
            return { pl1: r1, pl2: r2, pl3: r3, pl4: r4, pl5: r5, plCrlf: rCrlf, pl5b: r5b, pl6: r6, cl1: c1, cl2: c2, clSame: cSame, cl3: c3, cl4: c4 };
        }, "pl-lane");
        add("PL each lane runs on its own model; a lane without one uses the default", plModels(pl1.reqs).join() === ",acme-gateway/Oasis,acme-gateway/Tundra");
        add("PL a lane header names its model", pl1.md.includes("### 1. review auth · Tundra (Model-1, Code generation & refactors)") && pl1.md.includes("### 3. list deps\n"));
        add("PL each lane shows its own cost", (pl1.md.match(/ · \$0\.0031/g) || []).length === 3);
        add(
            "PL models: runs one task on each model",
            plModels(pl2.reqs).join() === "acme-gateway/Oasis,acme-gateway/Tundra" && plPrompts(pl2.reqs).every((r) => String(r.body?.text ?? "").startsWith("review the auth flow"))
        );
        add("PL a models: lane is titled by its model", pl2.md.includes("on 2 models") && pl2.md.includes("### 1. Tundra (Model-1, Code generation & refactors)\n") && pl2.md.includes("### 2. Oasis ("));
        add("PL models: with a | is refused, nothing runs", plPrompts(pl3.reqs).length === 0 && /takes no `\|`/.test(pl3.md));
        add("PL models: with one model is refused, nothing runs", plPrompts(pl4.reqs).length === 0 && /at least two models/.test(pl4.md));
        add(
            "PL a lane whose model does not resolve fails alone, unrun",
            plPrompts(pl5.reqs).length === 1 && pl5.md.includes("_(not run)_") && /not in OpenCode's model list/.test(pl5.md) && /1\/2 lanes returned/.test(pl5.md)
        );
        add("PL an unknown lane model refetches the catalog once before refusing", plFetches(pl5.reqs) === 1);
        // v188 (F2): three unknown lanes, one fetch — not one per lane.
        add("PL a CRLF `---` prompt runs every lane on its model", plPrompts(plCrlf.reqs).length === 3 && plModels(plCrlf.reqs).join() === ",acme-gateway/Oasis,acme-gateway/Tundra" && /Running \*\*3 lanes\*\*/.test(plCrlf.md));
        add("PL three unknown lane models cost one catalog fetch", plFetches(pl5b.reqs) === 1 && plPrompts(pl5b.reqs).length === 1 && (pl5b.md.match(/_\(not run\)_/g) || []).length === 3);
        add("PL models: has no cap either", plPrompts(pl6.reqs).length === 7 && pl6.md.includes("on 7 models"));

        // CL: one task on several models gets Compare lanes first; the chip
        // brings the lane answers in as Merge does, and says so after a reload.
        const clLabel = (k) => `${FJ.chips[k].kao} ${FJ.chips[k].label}`;
        const clCompare = cl1.chips[0];
        add(
            `CL models: with two answers offers Compare lanes, then Merge lanes (${cl1.chips.map((c) => c.label).join(" | ")})`,
            cl1.result?.metadata?.laneSameTask === true && clCompare?.label === clLabel("COMPARE_LANES") && clCompare.command === "plan" &&
                cl1.chips[1]?.label === clLabel("MERGE_LANES") && /\*\*Compare\*\* or \*\*Merge lanes\*\* below/.test(cl1.md)
        );
        add("CL different tasks: Merge lanes only", !cl2.result?.metadata?.laneSameTask && !cl2.chips.some((c) => c.label === clLabel("COMPARE_LANES")) && cl2.chips.some((c) => c.label === clLabel("MERGE_LANES")));
        // Two lanes that would run identically (same model, same agent, same
        // task) have nothing to compare: Merge only, no Compare chip.
        add(
            "CL two identical lanes (same model twice) get no Compare chip",
            clSame.result?.metadata?.laneSameTask === undefined && !clSame.chips.some((c) => c.label === clLabel("COMPARE_LANES")) && clSame.chips.some((c) => c.label === clLabel("MERGE_LANES"))
        );
        const clTask = String(plPrompts(cl3.reqs)[0]?.body?.text ?? "");
        add(
            "CL the Compare chip runs one plan turn with both lane answers folded in",
            cl3.result?.metadata?.kind === "plan" && plPrompts(cl3.reqs).length === 1 && clTask.startsWith("Compare the lane answers from run") &&
                (clTask.match(/## Lane \d/g) || []).length === 2 && /lane answer/.test(clTask)
        );
        add("CL a Compare chip after a reload runs nothing and says why", plPrompts(cl4.reqs).length === 0 && cl4.md.includes(FJ.prompts.LANES_GONE) && cl4.result?.metadata?.kind === "idle");
        settings.executable = happy;
        globalMemento.clear();
    }

    // AL: command aliases — typed only, a real command always wins.
    {
        const A = (prompt, user = {}) => ext.__test.resolveAlias(prompt, ext.__test.commandAliases(user));
        add("AL /d is /dev, /p is /parallel, /pl is /plan", A("/d fix it").prompt === "/dev fix it" && A("/p a | b").prompt === "/parallel a | b" && A("/pl look").prompt === "/plan look");
        add("AL a real command is never rewritten, even by a user alias", A("/dev x", { dev: "plan" }).prompt === "/dev x" && A("/par a | b").prompt === "/par a | b");
        add("AL a user alias overrides a default and adds new ones", A("/p x", { p: "plan" }).prompt === "/plan x" && A("/zg a | b", { "/zg": "/parallel" }).prompt === "/parallel a | b");
        add("AL an alias to a non-command is refused", /not a command/.test(A("/zz x", { zz: "paralel" }).problem || "") && A("/zz x", { zz: "paralel" }).prompt === "/zz x");
        add("AL /? and /h are help; text that is not an alias is left alone", A("/?").prompt === "/help" && A("/h").prompt === "/help" && A("/usr/bin is odd").prompt === "/usr/bin is odd");
        const alPkg = require(path.join(__dirname, "..", "package.json"));
        const alNames = (alPkg.contributes.chatParticipants || []).flatMap((p) => (p.commands || []).map((c) => c.name));
        add("AL no alias is in the manifest (the / menu stays one entry per command)", Object.keys(ext.__test.commandAliases()).every((k) => !alNames.includes(k)));

        // On OpenCode 2: what reached the server is the agent posted to the session and
        // the prompt; a turn that must send nothing leaves no POST in the record.
        const alD = stream();
        const alN = stream();
        const alZ = stream();
        const al = await oc2Use(async () => {
            const turn = async (prompt, st) => {
                const from = oc2Reqs().length;
                const result = await global.__handler({ prompt }, {}, st.response, st.token);
                return { result, reqs: oc2Reqs().slice(from) };
            };
            memento.clear();
            const d = await turn("/d fix the redirect bug", alD);
            const n = await turn("/n", alN);
            settings.commandAliases = { zz: "paralel" };
            try {
                return { d, n, z: await turn("/zz a | b", alZ) };
            } finally {
                settings.commandAliases = {};
            }
        });
        const alPosts = (reqs, tail) => reqs.filter((r) => r.method === "POST" && new RegExp(`^/api/session/[^/]+/${tail}$`).test(r.path ?? ""));
        const alAgent = alPosts(al.d.reqs, "agent").map((r) => r.body?.agent);
        const alSent = alPosts(al.d.reqs, "prompt").map((r) => String(r.body?.text ?? ""));
        add(`AL \`/d <task>\` runs the editing agent (agent ${alAgent.join()}, ${alSent.length} prompt)`, alAgent.join() === "build" && alSent.length === 1 && alSent[0].startsWith("fix the redirect bug"));
        add("AL /n starts a new session and sends nothing", al.n.result?.metadata?.kind === "new" && !al.n.reqs.some((r) => r.method === "POST"));
        add("AL a broken user alias is explained, never sent as a task", /not a command/.test(alZ.chatMarkdown.join("")) && alPosts(al.z.reqs, "prompt").length === 0);
        const alH = stream();
        await global.__handler({ prompt: "/?" }, {}, alH.response, alH.token);
        add("AL /help lists the aliases", /Aliases: `\/p` parallel · `\/d` dev/.test(alH.chatMarkdown.join("")));
    }

    // ==================== v196 ====================
    // RM: /flow is gone, all of it — the command, its alias, the trace id in
    // metadata, the module, the probe, the gate entry and the docs.
    {
        const rmRead = (f) => (fs.existsSync(path.join(repoDir, f)) ? fs.readFileSync(path.join(repoDir, f), "utf8") : "");
        const rmPkg = JSON.parse(rmRead("package.json"));
        add(
            "RM no flow module, build output or mermaid probe",
            !fs.existsSync(path.join(repoDir, "src", "flow.ts")) && !fs.existsSync(path.join(repoDir, "out", "flow.js")) && !fs.existsSync(path.join(repoDir, "scripts", "probe-mermaid-flow.js"))
        );
        const rmSrc = fs.readdirSync(path.join(repoDir, "src")).filter((f) => f.endsWith(".ts")).map((f) => rmRead(path.join("src", f))).join("\n");
        add("RM no source imports ./flow or draws mermaid", !/from "\.\/flow"/.test(rmSrc) && !/mermaid/i.test(rmSrc));
        add("RM neither participant offers /flow", rmPkg.contributes.chatParticipants.every((p) => !p.commands.some((c) => c.name === "flow")));
        add("RM /flow is no control command and /f no alias", !ext.__test.slashCommands.includes("flow") && ext.__test.resolveAlias("/f 2", ext.__test.commandAliases({})).prompt === "/f 2");
        add("RM a user alias to flow is refused as a non-command", /not a command/.test(ext.__test.resolveAlias("/zz", ext.__test.commandAliases({ zz: "flow" })).problem || ""));
        add("RM the gate allows no out/flow.js and the package ignores no mermaid probe", !/flow\.js/.test(rmRead("scripts/ship-gate.js")) && !/mermaid/.test(rmRead(".vscodeignore")));
        const rmHelp = stream();
        await global.__handler({ prompt: "", command: "help" }, {}, rmHelp.response, rmHelp.token);
        // The README's changelog may say it was removed; nothing above it may offer it.
        const rmReadme = rmRead("README.md").split(/^## Changelog$/m)[0];
        add("RM README (above its changelog), AGENTS and /help name no /flow", rmReadme.length > 1000 && !/\/flow\b|claim:flow/.test(rmReadme + rmRead("AGENTS.md")) && /\/sessions/.test(rmHelp.chatMarkdown.join("")) && !/\/flow\b|`\/f`/.test(rmHelp.chatMarkdown.join("")));

        settings.executable = happy;
        settings.transport = "cli";
        memento.clear();
        const rmTurn = stream();
        const rmR = await global.__handler({ prompt: "explain the redirect loop" }, {}, rmTurn.response, rmTurn.token);
        add("RM a finished turn's metadata carries no trace id", rmR.metadata.kind !== undefined && !("flow" in rmR.metadata) && Number.isInteger(rmR.metadata.turns));
        // `/` keeps a typed word out of the vague-prompt gate: without the
        // notice, habit would send `/flow 2` to the model as a paid task.
        for (const typed of ["/flow", "/flow 2", "/FLOW all", "/f 2"]) {
            fs.rmSync(path.join(work, "fake-ok.js.argv"), { force: true });
            const rmTyped = stream();
            const rmT = await global.__handler({ prompt: typed }, {}, rmTyped.response, rmTyped.token);
            add(`RM a typed \`${typed}\` runs nothing and says it was removed`, rmT.metadata.kind === "idle" && !fs.existsSync(path.join(work, "fake-ok.js.argv")) && /was removed in 0\.0\.196/.test(rmTyped.chatMarkdown.join("")));
        }
        fs.rmSync(path.join(work, "fake-ok.js.argv"), { force: true });
        const rmFlowy = stream();
        await global.__handler({ prompt: "/flowchart of the auth module" }, {}, rmFlowy.response, rmFlowy.token);
        add("RM only the exact word is retired: `/flowchart …` still runs", fs.existsSync(path.join(work, "fake-ok.js.argv")));
        // An object lookup also finds inherited keys: `/constructor` was refused
        // as an alias "set to `/function Object() { [native code] }`".
        for (const typed of ["/constructor rewrite the parser", "/__proto__ dump the chain"]) {
            fs.rmSync(path.join(work, "fake-ok.js.argv"), { force: true });
            const rmProto = stream();
            await global.__handler({ prompt: typed }, {}, rmProto.response, rmProto.token);
            const said = rmProto.chatMarkdown.join("");
            add(`RM \`${typed.split(" ")[0]} …\` is no alias or retired command: it runs`, fs.existsSync(path.join(work, "fake-ok.js.argv")) && !/commandAliases|was removed/.test(said));
        }
    }

    // ==================== v197 ====================
    // ES: no if/else/loop block with nothing in it, not even a comment. The
    // /flow removal deleted the one statement of `if (metrics) { … }` (0.0.196).
    {
        const esRe = /\b(?:if|for|while)\s*\((?:[^()]|\([^()]*\))*\)\s*\{\s*\}|\belse\s*\{\s*\}/g;
        const esHits = fs.readdirSync(path.join(repoDir, "src")).filter((f) => f.endsWith(".ts")).flatMap((f) => {
            const s = fs.readFileSync(path.join(repoDir, "src", f), "utf8");
            return [...s.matchAll(esRe)].map((m) => `${f}:${s.slice(0, m.index).split("\n").length}`);
        });
        add(`ES no empty if/else/loop block in src${esHits.length ? ` (${esHits.join(", ")})` : ""}`, esHits.length === 0);
        add("ES the tripwire sees one: `if (metrics) {\\n}`", [..."if (metrics) {\n        }".matchAll(esRe)].length === 1 && [..."catch {\n // why\n}".matchAll(esRe)].length === 0);
    }

    // ==================== v190 ====================
    // NS: "Ask OpenCode" and "New session" merged. New session = a new chat
    // with @oc typed (a new thread is a new session); nothing is sent.
    {
        const executed = [];
        const realExec = vscodeStub.commands.executeCommand;
        vscodeStub.commands.executeCommand = async (id, ...args) => {
            executed.push([id, ...args]);
            const handler = registeredCommands.get(id);
            return handler ? handler(...args) : undefined;
        };
        await registeredCommands.get("opencodeCopilotBridge.newSession")();
        const opened = executed.filter((c) => c[0] === "workbench.action.chat.open");
        add("NS New session opens a new chat first", executed.findIndex((c) => c[0] === "workbench.action.chat.newChat") >= 0 && executed.findIndex((c) => c[0] === "workbench.action.chat.newChat") < executed.findIndex((c) => c[0] === "workbench.action.chat.open"));
        add("NS New session submits nothing (no /new sent into the old chat)", opened.length === 1 && opened[0][1].isPartialQuery === true && !executed.some((c) => c[1] && /\/new/.test(c[1].query || "")));
        settings.sessionScope = "workspace";
        memento.set(`opencode.session:${work}`, { id: "ses_ws", turns: 3 });
        executed.length = 0;
        await registeredCommands.get("opencodeCopilotBridge.newSession")();
        add("NS under workspace scope New session also clears the folder's session", !(memento.get(`opencode.session:${work}`) || {}).id);
        settings.sessionScope = "thread";
        const nsPkg = require(path.join(__dirname, "..", "package.json"));
        const hidden = (nsPkg.contributes.menus.commandPalette || []).filter((m) => m.when === "false").map((m) => m.command);
        add("NS Ask in Chat and New Chat stay registered but leave the palette", ["retryLast", "newChat"].every((c) => registeredCommands.has(`opencodeCopilotBridge.${c}`) && hidden.includes(`opencodeCopilotBridge.${c}`)));
        vscodeStub.commands.executeCommand = realExec;
    }

    // SL: /sessions — this folder's sessions from OpenCode's server; Continue
    // and Fork bind this chat (metadata threadSession reads), Close archives,
    // Delete deletes after a modal confirm. Read back from what hit the server.
    {
        const slSeen = [];
        let slBusy = {};
        // RV toggles: a failing list, a failing permission PATCH, a custom ask.
        let slListFail = false;
        let slPatchFail = false;
        let slAsk;
        const slSessions = [
            { id: "ses_mine", title: "Fix the login loop", time: { created: 1, updated: Date.now() - 3 * 3600e3 } },
            { id: "ses_other", title: "Audit deps", time: { created: 1, updated: Date.now() - 60e3 } },
            { id: "ses_gone", title: "Archived one", time: { created: 1, updated: 1, archived: 5 } }
        ];
        const slServer = http.createServer((req, res) => {
            let body = "";
            req.on("data", (c) => (body += c));
            req.on("end", () => {
                const u = new URL(req.url, "http://x");
                slSeen.push({ method: req.method, path: u.pathname, query: u.search, body: body ? JSON.parse(body) : undefined });
                const send = (code, v) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };
                if (u.pathname === "/global/health") return send(200, { healthy: true, version: "1.18.34" });
                if (u.pathname === "/session/status") return send(200, slBusy);
                if (req.method === "GET" && u.pathname === "/session") return slListFail ? send(500, { name: "UnknownError", data: {} }) : send(200, slSessions);
                if (req.method === "GET" && /\/message$/.test(u.pathname)) return send(200, [
                    { info: { role: "user" }, parts: [{ type: "text", text: slAsk ?? "why does login loop?" }] },
                    { info: { role: "assistant" }, parts: [{ type: "text", text: "A stale cookie survives logout." }, { type: "text", text: "hidden", synthetic: true }] }
                ]);
                if (req.method === "POST" && /\/fork$/.test(u.pathname)) return send(200, { id: "ses_fork", title: "Fix the login loop (fork #1)" });
                if (req.method === "POST" && /\/abort$/.test(u.pathname)) { slBusy = {}; return send(200, true); }
                if (req.method === "PATCH" && slPatchFail && u.pathname === "/session/ses_fork") return send(500, { name: "UnknownError", data: {} });
                if (req.method === "PATCH") return send(200, { id: u.pathname.split("/").pop() });
                if (req.method === "DELETE") return send(200, true);
                return send(404, {});
            });
        });
        await new Promise((r) => slServer.listen(0, "127.0.0.1", r));
        const slSaved = { p: settings.serverPort, t: settings.transport };
        settings.serverPort = slServer.address().port;
        const realPick = vscodeStub.window.showQuickPick;
        const realWarn = vscodeStub.window.showWarningMessage;
        let slPicks = [];
        const slRun = async (choose, confirm) => {
            slSeen.length = 0;
            slPicks = [];
            let step = 0;
            vscodeStub.window.showQuickPick = async (items, opts) => (slPicks.push({ items, opts }), choose[step++]?.(items));
            vscodeStub.window.showWarningMessage = async (...a) => (a[1] && a[1].modal ? confirm : undefined);
            const st = stream();
            const own = "opencodeCopilotBridge.chat";
            const history = [{ participant: own, result: { metadata: { kind: "plan", sessionId: "ses_mine", turns: 4, cwd: work } } }];
            const r = await global.__handler({ prompt: "", command: "sessions" }, { history }, st.response, st.token);
            return { r, text: st.chatMarkdown.join(""), history };
        };
        const by = (id) => (items) => items.find((i) => i.session && i.session.id === id);
        const act = (word) => (items) => items.find((i) => i.action === word);
        const scoped = (x) => x.query.includes(`directory=${encodeURIComponent(work)}`);

        const s0 = await slRun([() => undefined]);
        add("SL lists this folder's top-level sessions, newest data from the server, archived left out", slPicks[0] && slPicks[0].items.map((i) => i.detail).join() === "ses_mine,ses_other" && slSeen.some((x) => x.method === "GET" && x.path === "/session" && /roots=true/.test(x.query) && scoped(x)));
        add("SL marks this chat's session and how long ago each was active", /this chat/.test(slPicks[0].items[0].description) && /3h ago/.test(slPicks[0].items[0].description) && /1m ago/.test(slPicks[0].items[1].description));
        add("SL dismissing the list changes nothing and binds nothing", !s0.r.metadata.sessionId && s0.r.metadata.kind === "sessions" && !slSeen.some((x) => x.method !== "GET"));

        const s1 = await slRun([by("ses_other"), act("continue")]);
        add("SL the actions are Continue, Fork, Close, Delete", slPicks[1] && slPicks[1].items.map((i) => i.action).join() === "continue,fork,close,delete");
        add("SL Continue binds this chat to the picked session (threadSession reads it)", s1.r.metadata.sessionId === "ses_other" && ext.__test.threadSession([...s1.history, { participant: "opencodeCopilotBridge.chat", result: s1.r }], work)?.id === "ses_other");
        add("SL Continue shows the session's last ask and answer, not synthetic parts", /why does login loop\?/.test(s1.text) && /stale cookie/.test(s1.text) && !/hidden/.test(s1.text));
        add("SL Continue changes nothing on the server", !slSeen.some((x) => x.method !== "GET"));

        const s2 = await slRun([by("ses_mine"), act("fork")]);
        const fork = slSeen.find((x) => x.method === "POST" && x.path === "/session/ses_mine/fork");
        const perm = slSeen.find((x) => x.method === "PATCH" && x.path === "/session/ses_fork");
        add("SL Fork forks on the server, scoped, and binds this chat to the copy", Boolean(fork) && scoped(fork) && s2.r.metadata.sessionId === "ses_fork" && /ses_mine` is untouched/.test(s2.text));
        add("SL a fork gets the bridge's headless rules back (fork copies no permissions)", Boolean(perm) && JSON.stringify(perm.body.permission.map((r) => r.permission)) === '["question","plan_enter","plan_exit"]');

        slBusy = { ses_other: { type: "busy" } };
        const s2b = await slRun([by("ses_other"), act("continue")]);
        add("SL a running session is marked, and continuing it warns about busySessionPolicy", /running/.test(slPicks[0].items[1].description) && !/running/.test(slPicks[0].items[0].description) && /busySessionPolicy/.test(s2b.text) && !slSeen.some((x) => /\/abort$/.test(x.path)));
        const s3 = await slRun([by("ses_other"), act("close")]);
        const archive = slSeen.find((x) => x.method === "PATCH" && x.path === "/session/ses_other");
        add("SL Close stops a running session, then archives it", slSeen.findIndex((x) => /\/abort$/.test(x.path)) >= 0 && slSeen.findIndex((x) => /\/abort$/.test(x.path)) < slSeen.indexOf(archive) && typeof archive.body.time.archived === "number");
        add("SL closing another chat's session leaves this chat bound as it was", s3.r.metadata.kind === "sessions" && !s3.r.metadata.sessionId);

        const s4 = await slRun([by("ses_mine"), act("delete")], undefined);
        add("SL Delete asks first; dismissed, nothing is deleted", !slSeen.some((x) => x.method === "DELETE") && /Kept/.test(s4.text));
        const s5 = await slRun([by("ses_mine"), act("delete")], "Delete");
        const del = slSeen.find((x) => x.method === "DELETE");
        add("SL Delete of this chat's session deletes it, scoped, and starts this chat fresh", Boolean(del) && del.path === "/session/ses_mine" && scoped(del) && s5.r.metadata.kind === "new" && !ext.__test.threadSession([...s5.history, { participant: "opencodeCopilotBridge.chat", result: s5.r }], work));

        // RV: review findings on /sessions, each reproduced against this server.
        const own = "opencodeCopilotBridge.chat";
        const rv1 = await slRun([by("ses_mine"), act("continue")]);
        const rv1Bound = ext.__test.threadSession([...rv1.history, { participant: own, result: rv1.r }], work);
        add("RV keeping this chat's own session keeps its turn count (no re-bind at 0)", !rv1.r.metadata.sessionId && rv1Bound?.id === "ses_mine" && rv1Bound.turns === 4);

        slPatchFail = true;
        const rv2 = await slRun([by("ses_mine"), act("fork")]);
        slPatchFail = false;
        const rv2Del = slSeen.find((x) => x.method === "DELETE" && x.path === "/session/ses_fork");
        add("RV a fork whose headless rules cannot be restored is deleted, and nothing is bound", Boolean(rv2Del) && scoped(rv2Del) && !rv2.r.metadata.sessionId && /fork failed/.test(rv2.text));

        const pointer = `opencode.session:${work}`;
        memento.set(pointer, { id: "ses_other", turns: 2 });
        await slRun([by("ses_other"), act("delete")], "Delete");
        add("RV deleting another chat's session clears the folder pointer that held it", !(memento.get(pointer) || {}).id);
        memento.set(pointer, { id: "ses_other", turns: 2 });
        const rv3 = await slRun([by("ses_mine"), act("delete")], "Delete");
        add("RV deleting this chat's session leaves a pointer to another session alone", (memento.get(pointer) || {}).id === "ses_other" && rv3.r.metadata.kind === "new");
        memento.delete(pointer);

        slListFail = true;
        const rv4 = await slRun([() => undefined]);
        slListFail = false;
        add("RV a server error listing sessions is reported, not shown as no sessions", /Could not list sessions/.test(rv4.text) && /HTTP 500/.test(rv4.text) && !/No OpenCode sessions/.test(rv4.text) && !slPicks.length);

        const rvTitle = slSessions[1].title;
        slSessions[1].title = "fix *ptr | use `x` [here](y)";
        slAsk = "```sh\n" + "echo step\n".repeat(60);
        const rv5 = await slRun([by("ses_other"), act("continue")]);
        slSessions[1].title = rvTitle;
        slAsk = undefined;
        const rv5Before = rv5.text.slice(0, rv5.text.indexOf("Last answer:"));
        const rv5Fences = rv5Before.split("\n").filter((l) => /^>\s*```/.test(l)).length;
        add("RV a session title is plain text inside the bold", rv5.text.includes("**fix \\*ptr \\| use \\`x\\` \\[here\\](y)**"));
        add("RV an excerpt cut inside a code fence is closed before the next section", rv5Before.length > 0 && rv5Fences === 2);

        const slEvil = ext.__test.sessionRoot("../../config");
        add("SL a hostile session id cannot walk to another endpoint (one segment, never `..`)", slEvil.split("/").length === 3 && !slEvil.split("/").some((seg) => seg === ".." || seg === "."));

        vscodeStub.window.showQuickPick = realPick;
        vscodeStub.window.showWarningMessage = realWarn;
        await new Promise((r) => slServer.close(r));
        settings.serverPort = slSaved.p;
        settings.transport = slSaved.t;
        const slPkg = require(path.join(__dirname, "..", "package.json"));
        add("SL /sessions is a panel command, and `/ls` its alias", slPkg.contributes.chatParticipants[0].commands.some((c) => c.name === "sessions") && ext.__test.resolveAlias("/ls", ext.__test.commandAliases({})).prompt === "/sessions");
    }

    // PW: the /parallel composer — one quick pick per lane (type the task,
    // Enter = default model, or pick one); Submit from two lanes on; the
    // command is inserted into the chat input, never sent.
    {
        const executed = [];
        const realExec = vscodeStub.commands.executeCommand;
        vscodeStub.commands.executeCommand = async (id, ...args) => (executed.push([id, ...args]), undefined);
        globalMemento.set("opencode.models.v2", {
            models: ["acme-gateway/Tundra", "acme-gateway/Oasis", "ollama/qwen2.5-coder:7b"],
            info: { "acme-gateway/Tundra": { id: "acme-gateway/Tundra", name: "Tundra (Model-1)", provider: "g", providerName: "G" } },
            fetchedAt: Date.now()
        });
        const pages = [];
        const plan = (steps) => {
            let i = 0;
            quickPickScript = (qp) => {
                const next = () => {
                    // The words live in the description; the label is an icon.
                    const words = (it) => `${it.label} ${it.description ?? ""}`;
                    pages.push({ title: qp.title, step: qp.step, items: qp.items.map(words), shown: qp.items.every((it) => it.alwaysShow === true), iconOnly: qp.items.every((it) => /^\$\([\w-]+\)$/.test(it.label)), buttons: qp.buttons.length, active: qp.activeItems[0] && words(qp.activeItems[0]) });
                    const s = steps[i++];
                    if (!s) return qp.hide();
                    qp.value = s.type ?? "";
                    if (s.pick) qp.activeItems = [qp.items.find((it) => words(it).includes(s.pick))];
                    if (s.button) qp.trigger();
                    else qp.accept();
                    if (!qp.disposed) queueMicrotask(next);
                };
                next();
            };
        };
        const pwTurn = async (steps) => {
            pages.length = 0;
            executed.length = 0;
            plan(steps);
            fs.rmSync(path.join(work, "fake-ok.js.argv"), { force: true });
            const st = stream();
            const r = await global.__handler({ prompt: "", command: "parallel" }, {}, st.response, st.token);
            quickPickScript = undefined;
            return { r, text: st.chatMarkdown.join(""), buttons: st.buttons };
        };
        const insertedQuery = () => executed.filter((c) => c[0] === "workbench.action.chat.open").map((c) => c[1]);

        const w1 = await pwTurn([{ type: "review auth", pick: "Tundra" }, { type: "list deps" }, { button: true }]);
        const q1 = insertedQuery();
        add("PW page 1: the default model is first and active, no Submit yet", pages[0].items[0].includes("Default model") && pages[0].active.includes("Default model") && pages[0].buttons === 0 && !pages[0].items.some((l) => /Submit/.test(l)));
        add("PW every item is alwaysShow: typing a task never filters the models away", pages.length >= 3 && pages.every((p) => p.shown));
        add("PW pages count lanes (step 1, 2, 3)", pages.slice(0, 3).map((p) => p.step).join() === "1,2,3" && /lane 2/.test(pages[1].title));
        add("PW Submit appears from two lanes on, as a button and as the last item", pages[1].buttons === 0 && !pages[1].items.some((l) => /Submit/.test(l)) && pages[2].buttons === 1 && /Submit — insert 2 lanes/.test(pages[2].items[pages[2].items.length - 1]));
        add("PW Submit inserts the command into the chat input and sends nothing", q1.length === 1 && q1[0].isPartialQuery === true && !fs.existsSync(path.join(work, "fake-ok.js.argv")) && w1.r.metadata.kind === "composed");
        const lanesBack = ext.__test.splitLanes(q1[0].query.replace(/^@oc \/parallel /, "")).map((l) => ext.__test.splitModelPrefix(l));
        add("PW the inserted command splits back into exactly those lanes and models", q1[0].query.startsWith("@oc /parallel ") && lanesBack.length === 2 && lanesBack[0].model === "acme-gateway/Tundra" && lanesBack[0].task === "review auth" && !lanesBack[1].model && lanesBack[1].task === "list deps");
        const chipsOf = (r) => global.__participant.followupProvider.provideFollowups(r, {}, stream().token);
        const w1Chips = chipsOf(w1.r);
        add("PW the reply shows the command; its one chip runs those lanes, and there is no button", w1.text.includes(q1[0].query) && w1.buttons.length === 0 && w1Chips.length === 1 && w1Chips[0].command === "parallel" && w1Chips[0].prompt === q1[0].query.replace(/^@oc \/parallel /, ""));
        add("PW the composed metadata carries its text as composedLanes, never lanes", typeof w1.r.metadata.composedLanes === "string" && w1.r.metadata.lanes === undefined);
        add("RV every composer label is an icon alone, so a typed task never matches or reorders it", pages.length >= 3 && pages.every((p) => p.iconOnly) && !pages.some((p) => p.items.some((l) => l.includes("`"))));

        const w2 = await pwTurn([{ type: "grep a | wc -l" }, { type: "grep `a | wc -l`" }, { type: "list deps" }, { type: "and a third", pick: "Submit" }]);
        const lanes2 = ext.__test.splitLanes(insertedQuery()[0].query.replace(/^@oc \/parallel /, ""));
        add("PW a task that would split is refused on its page, and the lane is not added", /would split this into 2 lanes/.test(pages[1].title) && pages[1].step === 1);
        add("PW backticks make it one lane; the Submit item also takes the lane typed on its page", lanes2.length === 3 && lanes2[0] === "grep `a | wc -l`" && lanes2[2] === "and a third" && w2.r.metadata.kind === "composed");

        const w3 = await pwTurn([{ type: "only one lane" }]);
        add("PW Esc before Submit inserts nothing", insertedQuery().length === 0 && /No lanes composed/.test(w3.text));
        executed.length = 0;
        plan([{ type: "a" }, { type: "b" }, { button: true }]);
        await registeredCommands.get("opencodeCopilotBridge.composeParallel")();
        quickPickScript = undefined;
        add("PW the palette command composes and inserts the same way", insertedQuery().length === 1 && /^@oc \/parallel a\n---\nb$/.test(insertedQuery()[0].query));
        add("PW lane text that starts with a model prefix is refused", Boolean(ext.__test.laneProblem("m:tundra x")) && !ext.__test.laneProblem("review the models: list"));

        // RV: a model id holding a colon survives the composer's round trip.
        await pwTurn([{ type: "review auth", pick: "qwen2.5-coder:7b" }, { type: "list deps" }, { button: true }]);
        const rvBack = ext.__test.splitLanes(insertedQuery()[0].query.replace(/^@oc \/parallel /, "")).map((l) => ext.__test.splitModelPrefix(l));
        const smp = ext.__test.splitModelPrefix;
        add("RV a model id with a colon is kept whole, with its task", rvBack[0].model === "ollama/qwen2.5-coder:7b" && rvBack[0].task === "review auth" && smp("m:openrouter/x/deepseek-r1:free go").model === "openrouter/x/deepseek-r1:free");
        add("RV a trailing colon or comma after the model is still punctuation", smp("m:tundra: review").model === "tundra" && smp("m:tundra: review").task === "review" && smp("m:tundra,review").model === "tundra" && smp("m:tundra,review").task === "review");

        // RV: too few lanes offers the composer as a chip, not a button.
        const rvSt = stream();
        const rvOne = await global.__handler({ prompt: "just one lane", command: "parallel" }, {}, rvSt.response, rvSt.token);
        const rvOneChips = chipsOf(rvOne);
        add("RV too few lanes: a Compose chip (bare /parallel), no button", rvSt.buttons.length === 0 && rvOneChips.length === 1 && rvOneChips[0].command === "parallel" && rvOneChips[0].prompt === "" && /Compose/.test(rvOneChips[0].label));

        // RV: Stop while the composer waits on a cold model list (a CLI run of
        // seconds) ends the turn at once, and no quick pick opens afterwards.
        globalMemento.clear();
        const rvSlow = writeFake("fake-slow-models.js", [], "setTimeout(() => {}, 4000);\n");
        const rvSaved = { exe: settings.executable, transport: settings.transport };
        settings.executable = rvSlow;
        settings.transport = "cli";
        pages.length = 0;
        plan([{ type: "x" }]);
        const rvStop = stream();
        const rvT0 = Date.now();
        const rvTurn = global.__handler({ prompt: "", command: "parallel" }, {}, rvStop.response, rvStop.token);
        setTimeout(() => rvStop.token.cancel(), 300);
        await rvTurn;
        const rvTook = Date.now() - rvT0;
        await new Promise((r) => setTimeout(r, 4500));
        quickPickScript = undefined;
        settings.executable = rvSaved.exe;
        settings.transport = rvSaved.transport;
        add("RV Stop during the composer's cold model list ends the turn within the second", rvTook < 1300);
        add("RV …and no quick pick opens once the list arrives", pages.length === 0);

        // RV: Stop while a /parallel turn waits on a cold server boot (a serve
        // that never listens; ensureServer polls for 20 s) ends the turn at once.
        const bootPort = await new Promise((resolve) => {
            const probe = http.createServer().listen(0, "127.0.0.1", () => {
                const p = probe.address().port;
                probe.close(() => resolve(p));
            });
        });
        const bootSaved = { exe: settings.executable, transport: settings.transport, port: settings.serverPort };
        settings.executable = writeFake("fake-slow-serve.js", [], "if (process.argv.includes('serve')) setTimeout(() => {}, 4000);\n");
        settings.transport = "server";
        settings.serverPort = bootPort;
        const bootStop = stream();
        const bootT0 = Date.now();
        const bootTurn = global.__handler({ prompt: "a | b", command: "parallel" }, {}, bootStop.response, bootStop.token);
        setTimeout(() => bootStop.token.cancel(), 300);
        await bootTurn;
        const bootTook = Date.now() - bootT0;
        await new Promise((r) => setTimeout(r, 4500));
        settings.executable = bootSaved.exe;
        settings.transport = bootSaved.transport;
        settings.serverPort = bootSaved.port;
        add("RV Stop during a parallel turn's cold server boot ends the turn within the second", bootTook < 1300);

        // SV: a fixed serverPort held by a listener that accepts and never
        // answers (a hung server left by another window). Reported live:
        // `serve exited (1)` then `did not become healthy on …:53200` — every
        // turn and compaction lost 20 s. Now: a server of this window's own on
        // a free port, and the squatter is sent nothing but the health probe.
        const svSeen = [];
        const svSquat = http.createServer((req) => svSeen.push(req.url)); // never answers
        await new Promise((r) => svSquat.listen(0, "127.0.0.1", r));
        const svPort = svSquat.address().port;
        const svFake = writeFake(
            "fake-sv-serve.js",
            [],
            "const i = process.argv.indexOf('--port'); if (process.argv.includes('serve') && i > 0) require('http').createServer((q, s) => { s.setHeader('content-type', 'application/json'); s.end(JSON.stringify({ healthy: true })); }).listen(Number(process.argv[i + 1]), '127.0.0.1');\n"
        );
        const svSaved = { exe: settings.executable, transport: settings.transport, port: settings.serverPort, poll: settings.serverStartupPollMs };
        Object.assign(settings, { executable: svFake, transport: "server", serverPort: svPort, serverStartupPollMs: 50 });
        ext.deactivate();
        const svLog = logLines.length;
        const svT0 = Date.now();
        const svStream = stream();
        await global.__handler({ prompt: "a for sv | b for sv", command: "parallel" }, {}, svStream.response, svStream.token);
        const svMs = Date.now() - svT0;
        const svArgv = JSON.parse(fs.readFileSync(path.join(work, "fake-sv-serve.js.argv"), "utf8"));
        const svAttach = Number((svArgv[svArgv.indexOf("--attach") + 1] || "").split(":").pop());
        add(
            `SV a fixed port held by a listener that never answers: this window starts its own server on a free port (${svMs}ms)`,
            Number.isInteger(svAttach) && svAttach > 0 && svAttach !== svPort && svMs < 12000 &&
                logLines.slice(svLog).some((l) => new RegExp(`port ${svPort} accepts connections but did not answer /global/health`).test(l))
        );
        add(`SV …and the squatter receives only the health probe (${svSeen.join(",")})`, svSeen.length >= 1 && svSeen.every((u) => u === "/global/health"));
        ext.deactivate();
        await new Promise((r) => svSquat.close(r));
        svSquat.closeAllConnections?.();

        // ID: a listener on the fixed port that answers {"healthy":true} but names no version is not
        // OpenCode and is never adopted (measured by probe-server-adoption.js: it got the prompt);
        // the same listener with a version is. A server this window starts needs no version.
        const idSeen = [];
        const idListener = (version) =>
            http.createServer((req, res) => {
                idSeen.push(req.url);
                res.setHeader("content-type", "application/json");
                res.end(JSON.stringify(req.url.startsWith("/global/health") ? (version ? { healthy: true, version } : { healthy: true }) : {}));
            });
        const idAttachOf = () => {
            const file = path.join(work, "fake-sv-serve.js.argv");
            if (!fs.existsSync(file)) {
                return NaN;
            }
            const argv = JSON.parse(fs.readFileSync(file, "utf8"));
            return Number((argv[argv.indexOf("--attach") + 1] || "").split(":").pop());
        };
        const idImpostor = idListener(undefined);
        await new Promise((r) => idImpostor.listen(0, "127.0.0.1", r));
        const idImpostorPort = idImpostor.address().port;
        settings.serverPort = idImpostorPort;
        fs.rmSync(path.join(work, "fake-sv-serve.js.argv"), { force: true });
        const idLog = logLines.length;
        const idStream = stream();
        await global.__handler({ prompt: "a for id | b for id", command: "parallel" }, {}, idStream.response, idStream.token);
        const idOwn = idAttachOf();
        add(
            "ID a listener that answers healthy but names no version is not adopted: this window starts its own server",
            Number.isInteger(idOwn) && idOwn > 0 && idOwn !== idImpostorPort &&
                logLines.slice(idLog).some((l) => new RegExp(`port ${idImpostorPort} answers /global/health but names no OpenCode version`).test(l))
        );
        add(`ID …and it receives only the health probe (${idSeen.join(",")})`, idSeen.length >= 1 && idSeen.every((u) => u === "/global/health"));
        ext.deactivate();
        await new Promise((r) => idImpostor.close(r));
        idImpostor.closeAllConnections?.();
        const idReal = idListener("1.18.34");
        await new Promise((r) => idReal.listen(0, "127.0.0.1", r));
        const idRealPort = idReal.address().port;
        settings.serverPort = idRealPort;
        fs.rmSync(path.join(work, "fake-sv-serve.js.argv"), { force: true });
        const idLog2 = logLines.length;
        const idStream2 = stream();
        await global.__handler({ prompt: "a for id two | b for id two", command: "parallel" }, {}, idStream2.response, idStream2.token);
        add(
            "ID …a listener that names its version is adopted, and the lanes attach to it",
            idAttachOf() === idRealPort && logLines.slice(idLog2).some((l) => new RegExp(`adopted an OpenCode server already listening on http://127\\.0\\.0\\.1:${idRealPort}`).test(l))
        );
        ext.deactivate();
        await new Promise((r) => idReal.close(r));
        idReal.closeAllConnections?.();

        // A server that exits names why, even when the last health poll was the
        // one waiting at the deadline.
        const svDie = writeFake("fake-sv-die.js", [], "if (process.argv.includes('serve')) { process.stderr.write('Error: listen EADDRINUSE: address already in use 127.0.0.1:1\\n'); process.exit(1); }\n");
        const svFree = await new Promise((resolve) => {
            const probe = http.createServer().listen(0, "127.0.0.1", () => {
                const p = probe.address().port;
                probe.close(() => resolve(p));
            });
        });
        Object.assign(settings, { executable: svDie, serverPort: svFree });
        const svDieStream = stream();
        await global.__handler({ prompt: "explain the cart for sv die" }, {}, svDieStream.response, svDieStream.token);
        const svDieText = plain(svDieStream.chatMarkdown.join(""));
        add(
            "SV a server that exits says its code and its own last error line",
            /exited \(code 1\): Error: listen EADDRINUSE/.test(svDieText) || logLines.some((l) => /exited \(code 1\): Error: listen EADDRINUSE/.test(l))
        );
        add(
            "SV lastServeLine picks the error line, not the banner after it",
            ext.__test.lastServeLine("opencode v1\nError: listen EADDRINUSE :53200\nbye\n") === "Error: listen EADDRINUSE :53200" && ext.__test.lastServeLine("") === ""
        );
        ext.deactivate();
        Object.assign(settings, { executable: svSaved.exe, transport: svSaved.transport, serverPort: svSaved.port, serverStartupPollMs: svSaved.poll });

        // SB: a server this window starts may take most of a minute on a first
        // boot. Reported on 0.0.203: `/sessions` → `did not become healthy on
        // …:61930 within 20 s` with the process alive, and /ping healthy a moment
        // later. The wait says so, Stop does not wait it out, and the deadline
        // error names a live process and what it last printed.
        const sbPort = async () =>
            new Promise((resolve) => {
                const probe = http.createServer().listen(0, "127.0.0.1", () => {
                    const p = probe.address().port;
                    probe.close(() => resolve(p));
                });
            });
        const sbServe = (name, readyMs, identityMs = 0) =>
            writeFake(
                name,
                [],
                "if (process.argv.includes('--version')) {\n" +
                "  setTimeout(() => { process.stdout.write('1.19.0\\n'); process.exit(0); }, " + identityMs + ");\n" +
                "} else {\n" +
                "const i = process.argv.indexOf('--port');\n" +
                "if (process.argv.includes('serve') && i > 0) {\n" +
                "  const t0 = Date.now(); process.stdout.write('loading plugins\\n');\n" +
                "  require('http').createServer((q, s) => {\n" +
                "    if (Date.now() - t0 < " + readyMs + ") return; // booting: accepts, never answers\n" +
                "    s.setHeader('content-type', 'application/json');\n" +
                "    s.end(q.url.startsWith('/global/health') ? JSON.stringify({ healthy: true }) : q.url.startsWith('/session') ? '[]' : '{}');\n" +
                "  }).listen(Number(process.argv[i + 1]), '127.0.0.1');\n" +
                "}\n" +
                "}\n"
            );
        const sbSaved = { exe: settings.executable, port: settings.serverPort, poll: settings.serverStartupPollMs };
        ext.deactivate();
        Object.assign(settings, { executable: sbServe("fake-sb-slow.js", 2200), serverPort: await sbPort(), serverStartupPollMs: 100 });
        const sbLog = logLines.length;
        const sb1 = stream();
        await global.__handler({ prompt: "", command: "sessions" }, { history: [] }, sb1.response, sb1.token);
        add(
            "SB a slow first boot is waited for, and the wait says so",
            sb1.progress.some((t) => /Starting the OpenCode server/.test(t)) && /No OpenCode sessions in/.test(sb1.chatMarkdown.join(""))
        );
        add("SB …and the log says how long the start took", logLines.slice(sbLog).some((l) => /serve on http:\/\/127\.0\.0\.1:\d+ answered after \d+\.\ds/.test(l)));
        ext.deactivate();

        ext.__test.setStartupDeadline(2000);
        Object.assign(settings, { executable: sbServe("fake-sb-hung.js", 600000), serverPort: await sbPort() });
        const sb2 = stream();
        await global.__handler({ prompt: "", command: "sessions" }, { history: [] }, sb2.response, sb2.token);
        add(
            "SB past the deadline: a live process, what it last printed, and no claim that it failed",
            /within 2 s; the process is still running \(it last printed: loading plugins\)/.test(sb2.chatMarkdown.join("").replace(/'/g, "`"))
        );
        ext.__test.setStartupDeadline();
        ext.deactivate();

        Object.assign(settings, { executable: sbServe("fake-sb-stop.js", 600000, 1500), serverPort: await sbPort() });
        const sb3 = stream();
        const sb3T0 = Date.now();
        const sb3Log = logLines.length;
        const sb3Run = global.__handler({ prompt: "", command: "sessions" }, { history: [] }, sb3.response, sb3.token);
        setTimeout(() => sb3.token.cancel(), 300);
        const sb3Res = await sb3Run;
        add(`SB Stop during the server's identity check ends /sessions inside the second (${Date.now() - sb3T0}ms)`, Date.now() - sb3T0 < 1300 && sb3Res?.metadata?.cancelled === true);
        ext.deactivate();
        await new Promise((r) => setTimeout(r, 3200));
        add(
            "SB Stop during the server's identity check does not start a server afterward",
            !logLines.slice(sb3Log).some((l) => /fake-sb-stop\.js serve\b/.test(l))
        );
        ext.deactivate();

        // A /parallel turn warms the server before its heartbeat exists: it said nothing for the whole boot.
        const sb4Transport = settings.transport;
        Object.assign(settings, { executable: sbServe("fake-sb-lanes.js", 2200), serverPort: await sbPort(), transport: "server" });
        const sb4 = stream();
        const sb4Log = logLines.length;
        await global.__handler({ prompt: "a for sb | b for sb", command: "parallel" }, {}, sb4.response, sb4.token);
        add("SB a /parallel turn that waits on a first boot says so", sb4.progress.some((t) => /Starting the OpenCode server/.test(t)));
        // v212: the boot it waited on must be its own. stopServer() left a start
        // still polling, the next turn joined it, and this check passed in 45 s
        // without ever starting fake-sb-lanes.js (0.0.211, measured).
        add("SB …and the boot it waited on was its own: stopServer() ends a start still polling", logLines.slice(sb4Log).some((l) => /fake-sb-lanes\.js serve\b/.test(l)));
        // A chat turn warms the same server before its heartbeat exists: it
        // has to pass the slow-start note itself, not only /sessions and /parallel.
        add(
            "SB …and so does a chat turn: no bare warmServer(cwd) call is left",
            !/warmServer\(cwd\)/.test(fs.readFileSync(path.join(__dirname, "..", "src", "chat-turn.ts"), "utf8"))
        );
        ext.deactivate();
        settings.transport = sb4Transport;
        Object.assign(settings, { executable: sbSaved.exe, serverPort: sbSaved.port, serverStartupPollMs: sbSaved.poll });

        // OC (v212): an `opencode` that is OpenCode 2. Measured on 2.0.27: `serve`
        // answers /global/health with its web app (200, HTML) and prints a server
        // password; `run` rejects --attach, --dir, --variant and --pure (exit 1,
        // "Unrecognized flag"). 0.0.211 waited out the start deadline twice per
        // plan turn, then ran a cold CLI fallback without the bridge's rules.
        {
            const ocScript =
                "const a = process.argv.slice(2);\n" +
                "if (a.includes('--version')) { process.stdout.write('opencode v2.0.27\\n'); process.exit(0); }\n" +
                "const i = a.indexOf('--port');\n" +
                "if (a.includes('serve') && i >= 0) {\n" +
                "  process.stdout.write('server listening on http://127.0.0.1:' + a[i + 1] + '\\nserver pass');\n" +
                "  setTimeout(() => process.stdout.write('word s3cret'), 15); setTimeout(() => process.stdout.write('PW0rd\\n'), 30);\n" +
                // Listening only once the whole password line is out: the bridge stops a
                // 2.x server at its first web-page answer, and a slow runner (CI macOS)
                // killed it before the line ended — no redacted line, a red check, no leak.
                "  setTimeout(() => require('http').createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end('<!doctype html><html><title>OpenCode</title></html>'); }).listen(Number(a[i + 1]), '127.0.0.1'), 60);\n" +
                "} else if (a.includes('run')) {\n" +
                "  const bad = a.find((x) => ['--attach', '--dir', '--variant', '--pure'].includes(x));\n" +
                "  if (bad) { process.stdout.write('DESCRIPTION\\n  Run OpenCode with a message\\n'); process.stderr.write('ERRORS\\n  Unrecognized flag: ' + bad + ' in command opencode run\\n'); process.exit(1); }\n" +
                "}\n";
            const ocFake = writeFake("fake-oc2.js", [], ocScript);
            const ocCli = writeFake("fake-oc2-cli.js", [], ocScript);
            const ocSaved = { exe: settings.executable, port: settings.serverPort, t: settings.transport, poll: settings.serverStartupPollMs, effort: settings.effort };
            // opencode2 off (on by default since 0.0.238): the refusal is still what it asks for.
            Object.assign(settings, { executable: ocFake, serverPort: await sbPort(), transport: "server", serverStartupPollMs: 50, opencode2: false });
            // Bounds 0.0.211's red run; 0.0.212 never gets near it.
            ext.__test.setStartupDeadline(4000);
            const ocLog = logLines.length;
            const oc1 = stream();
            const oc1T0 = Date.now();
            const oc1R = await global.__handler({ prompt: "explain the cart for oc two" }, { history: [] }, oc1.response, oc1.token);
            const oc1Ms = Date.now() - oc1T0;
            const oc1Chat = plain(oc1.chatMarkdown.join(""));
            add(
                `OC an OpenCode 2 server (its health is a web page) is refused at once, not after the start deadline (${oc1Ms}ms)`,
                oc1Ms < 3000 && /not OpenCode 1/.test(oc1Chat) && /opencode-ai@1/.test(oc1Chat)
            );
            add("OC …and nothing runs: no CLI fallback without the bridge's rules", !logLines.slice(ocLog).some((l) => /fake-oc2\.js run\b/.test(l)));
            await waitFor(() => logLines.slice(ocLog).some((l) => /\[serve\][\s\S]*password \[redacted\]/.test(l)), 1500);
            add(
                "OC …its server password reaches neither chat nor the log",
                !/s3cret|PW0rd/.test(oc1Chat) && !logLines.slice(ocLog).some((l) => /s3cret|PW0rd/.test(l)) && logLines.slice(ocLog).some((l) => /\[serve\][\s\S]*password \[redacted\]/.test(l))
            );
            const oc1Chips = global.__participant.followupProvider.provideFollowups(oc1R, {}, stream().token) || [];
            const lineFake = writeFake("fake-redaction-lines.js", [],
                "if (process.argv.includes('--version')) { process.stdout.write('1.19.0\\n'); process.exit(0); }\n" +
                "if (!process.argv.includes('serve')) process.exit(0);\n" +
                "process.stdout.write('server password sample'); process.stderr.write('ordinary stderr line\\n');\n" +
                "setTimeout(() => process.stdout.write('Secret\\r'), 20);\n" +
                "setTimeout(() => process.stdout.write('\\n' + 'x'.repeat(9000) + 'oversizeSecret\\nordinary stdout line\\nserver password final'), 40);\n" +
                "setTimeout(() => { process.stdout.write('Secret'); process.exit(1); }, 60);\n");
            settings.executable = lineFake;
            const lineLog = logLines.length;
            const lineChat = stream();
            await global.__handler({ prompt: "verify bounded server diagnostics" }, { history: [] }, lineChat.response, lineChat.token);
            const lineOutput = logLines.slice(lineLog).join("\n") + lineChat.chatMarkdown.join("");
            add(`OC CRLF, unterminated and oversized password diagnostics reveal no secret fragments (leak=${/sample|Secret|oversizeSecret/.test(lineOutput)}, discarded=${/discarded/.test(lineOutput)}, redacted=${/password \[redacted\]/.test(lineOutput)})`, !/sample|Secret|oversizeSecret/.test(lineOutput) && /discarded/.test(lineOutput) && /password \[redacted\]/.test(lineOutput));
            add("OC stdout and stderr buffers preserve ordinary independent lines", /ordinary stderr line/.test(lineOutput) && /ordinary stdout line/.test(lineOutput));
            settings.executable = ocFake;
            add(`OC …and the chips are Retry and Ping, not Continue (${oc1Chips.map((c) => c.label).join(" | ")})`, oc1Chips.some((c) => /Ping/.test(c.label)) && !oc1Chips.some((c) => /Continue/.test(c.label)));
            const ocServes = () => logLines.filter((l) => /fake-oc2\.js serve\b/.test(l)).length;
            const ocServesBefore = ocServes();
            const oc2 = stream();
            const oc2T0 = Date.now();
            await global.__handler({ prompt: "and again for oc two" }, { history: [] }, oc2.response, oc2.token);
            const oc2Ms = Date.now() - oc2T0;
            add(`OC …and the next turn says so at once, without starting it again (${oc2Ms}ms)`, oc2Ms < 1000 && /not OpenCode 1/.test(plain(oc2.chatMarkdown.join(""))) && ocServes() === ocServesBefore);
            ext.__test.setStartupDeadline();
            ext.deactivate();

            // The CLI path: OpenCode 2 rejects a flag the bridge sends.
            Object.assign(settings, { executable: ocCli, transport: "cli", effort: "high" });
            const oc3 = stream();
            await global.__handler({ prompt: "explain it on the cli for oc two" }, { history: [] }, oc3.response, oc3.token);
            const oc3Chat = plain(oc3.chatMarkdown.join(""));
            add(
                "OC the first CLI turn refuses OpenCode 2 by version before sending flags",
                /not OpenCode 1/.test(oc3Chat) && /--version/.test(oc3Chat) && oc3.buttons.some((b) => b.command === "opencodeCopilotBridge.showLog")
            );
            const oc4Log = logLines.length;
            const oc4 = stream();
            await global.__handler({ prompt: "and once more on the cli for oc two" }, { history: [] }, oc4.response, oc4.token);
            add("OC …and the next CLI turn is refused before anything runs", /not OpenCode 1/.test(plain(oc4.chatMarkdown.join(""))) && !logLines.slice(oc4Log).some((l) => /fake-oc2-cli\.js run\b/.test(l)));
            settings.effort = ocSaved.effort;
            const oc5 = stream();
            const oc5R = await global.__handler({ prompt: "", command: "ping" }, {}, oc5.response, oc5.token);
            const oc5Chat = plain(oc5.chatMarkdown.join(""));
            add("OC /ping names OpenCode 2 in its version row, and the bridge as unable to reach OpenCode 1", /opencode v2\.0\.27[^|\n]*OpenCode 2/.test(oc5Chat) && oc5R.metadata.healthy === false);
            // writeFake, not a bare write: on POSIX the fake IS the file it runs, and
            // without its shebang /bin/sh reads it (0.0.213 was red there, green on Windows).
            writeFake("fake-oc2-cli.js", [], "if (process.argv.includes('--version')) { process.stdout.write('1.19.0\\n'); } else { process.stdout.write(JSON.stringify({ type: 'text', part: { text: 'recovered identity' } }) + '\\n'); }\n");
            const recoveryPing = stream();
            await global.__handler({ prompt: "", command: "ping" }, {}, recoveryPing.response, recoveryPing.token);
            const recoveryTurn = stream();
            await global.__handler({ prompt: "verify replacement CLI recovery" }, { history: [] }, recoveryTurn.response, recoveryTurn.token);
            add("OC ping lifts refusal after replacing the executable with 1.x", /recovered identity/.test(recoveryTurn.chatMarkdown.join("")));
            // Transport cli with no flag OpenCode 2 rejects (no effort, no pure):
            // only `--version` tells, and prewarmServer runs it in the background
            // there, so the first turn is refused instead of run without the rules.
            const ocQuiet = writeFake("fake-oc2-quiet.js", [], ocScript);
            const ocTrust = vscodeStub.workspace.isTrusted;
            Object.assign(settings, { executable: ocQuiet, transport: "cli", effort: "", prewarmServer: false });
            vscodeStub.workspace.isTrusted = true;
            const ocPre = ext.__test.prewarmServer();
            vscodeStub.workspace.isTrusted = ocTrust;
            const oc6Log = logLines.length;
            const oc6 = stream();
            await global.__handler({ prompt: "explain it quietly for oc two" }, { history: [] }, oc6.response, oc6.token);
            add(
                "OC transport cli with prewarming disabled refuses the first plain turn before run",
                ocPre === undefined && /not OpenCode 1/.test(plain(oc6.chatMarkdown.join(""))) && !logLines.slice(oc6Log).some((l) => /fake-oc2-quiet\.js run\b/.test(l))
            );
            // v214: /parallel confirms identity once, before any lane: the refusal
            // is said whole (the 1.x recipe too), not cut to a line under each lane.
            const ocLanes = writeFake("fake-oc2-lanes.js", [], ocScript);
            settings.executable = ocLanes;
            const ocLanesLog = logLines.length;
            const ocPar = stream();
            const ocParPrompt = "audit the cart for oc two | list the routes for oc two";
            const ocParResult = await global.__handler({ prompt: ocParPrompt, command: "parallel" }, {}, ocPar.response, ocPar.token);
            const ocParChat = plain(ocPar.chatMarkdown.join(""));
            add(
                "OC /parallel on an OpenCode 2 CLI says why once, in full, and runs no lane",
                (ocParChat.match(/not OpenCode 1/g) || []).length === 1 && /opencode-ai@1/.test(ocParChat) &&
                !logLines.slice(ocLanesLog).some((l) => /fake-oc2-lanes\.js run\b/.test(l))
            );
            const ocParChips = global.__participant.followupProvider.provideFollowups(ocParResult, {}, stream().token) || [];
            add("OC refused parallel turn offers its original lanes as Retry on parallel, plus Ping, never Continue",
                ocParChips.some((c) => /Retry/.test(c.label) && c.prompt === ocParPrompt && c.command === "parallel") &&
                ocParChips.some((c) => /Ping/.test(c.label)) && !ocParChips.some((c) => /Continue/.test(c.label)));
            const ocParAgain = stream();
            const ocParAgainResult = await global.__handler({ prompt: ocParPrompt, command: "parallel" }, {}, ocParAgain.response, ocParAgain.token);
            const ocParAgainChips = global.__participant.followupProvider.provideFollowups(ocParAgainResult, {}, stream().token) || [];
            add("OC a cached parallel refusal also keeps Retry on parallel and Ping",
                ocParAgainChips.some((c) => c.prompt === ocParPrompt && c.command === "parallel") && ocParAgainChips.some((c) => /Ping/.test(c.label)));
            if (process.platform === "win32") {
                const shimOne = writeFake("fake-shim-one.js", [],
                    "if (process.argv.includes('--version')) { process.stdout.write('1.19.0\\n'); } else { process.stdout.write(JSON.stringify({ type: 'text', part: { text: 'shim one answered' } }) + '\\n'); }\n");
                writeFake("fake-shim-two.js", [], ocScript);
                settings.executable = shimOne;
                const shimBefore = stream();
                await global.__handler({ prompt: "verify original shim target" }, { history: [] }, shimBefore.response, shimBefore.token);
                add("OC shim fixture runs its original 1.x target", /shim one answered/.test(shimBefore.chatMarkdown.join("")));
                fs.writeFileSync(shimOne, `@echo off\r\n"${process.execPath}" "${path.join(work, "fake-shim-two.js")}" %*\r\n`);
                const shimLog = logLines.length;
                const shimAfter = stream();
                await global.__handler({ prompt: "verify retargeted shim identity" }, { history: [] }, shimAfter.response, shimAfter.token);
                add("OC a retargeted Windows shim is resolved and checked again before any run",
                    /not OpenCode 1/.test(plain(shimAfter.chatMarkdown.join(""))) &&
                    logLines.slice(shimLog).some((l) => /fake-shim-two\.js --version\b/.test(l)) &&
                    !logLines.slice(shimLog).some((l) => /fake-shim-(?:one|two)\.js run\b/.test(l)));
            }
            settings.effort = ocSaved.effort;
            settings.prewarmServer = true;
            const delayedIdentity = writeFake("fake-delayed-identity.js", [],
                "if (process.argv.includes('--version')) { setTimeout(() => process.stdout.write('1.19.0\\n'), 1500); } else { process.stdout.write(JSON.stringify({ type: 'text', part: { text: 'identity checked' } }) + '\\n'); }\n");
            Object.assign(settings, { executable: delayedIdentity, transport: "cli", attachDevToServer: false });
            const identityLog = logLines.length;
            const identityStop = stream();
            const identityStarted = Date.now();
            setTimeout(() => identityStop.token.cancel(), 50);
            await global.__handler({ prompt: "stop while checking CLI identity" }, { history: [] }, identityStop.response, identityStop.token);
            add("OC Stop during first-use CLI identity returns within one second and sends no run", Date.now() - identityStarted < 1000 && !logLines.slice(identityLog).some((l) => /fake-delayed-identity\.js run\b/.test(l)));
            const identityA = stream();
            const identityB = stream();
            await Promise.all([identityA, identityB].map((h) => global.__handler({ prompt: "verify shared CLI identity" }, { history: [] }, h.response, h.token)));
            add("OC concurrent CLI turns share the pending identity check", logLines.slice(identityLog).filter((l) => /fake-delayed-identity\.js --version\b/.test(l)).length === 1 && [identityA, identityB].every((h) => /identity checked/.test(h.chatMarkdown.join(""))));
            // v214: the check is of the file, not the name. A 2.x installer
            // replaces a 1.x in place; its plain-turn flags are all ones 2.x takes.
            const steadyLog = logLines.length;
            const steady = stream();
            await global.__handler({ prompt: "verify the cached CLI identity" }, { history: [] }, steady.response, steady.token);
            add("OC an unchanged executable reuses its identity: no second --version", /identity checked/.test(steady.chatMarkdown.join("")) && !logLines.slice(steadyLog).some((l) => /fake-delayed-identity\.js --version\b/.test(l)));
            writeFake("fake-delayed-identity.js", [],
                "if (process.argv.includes('--version')) { process.stdout.write('opencode v2.0.27\\n'); process.exit(0); }\n" +
                "process.stdout.write(JSON.stringify({ type: 'text', part: { text: 'ran on two' } }) + '\\n');\n");
            const replacedLog = logLines.length;
            const replaced = stream();
            await global.__handler({ prompt: "verify the replaced CLI identity" }, { history: [] }, replaced.response, replaced.token);
            const replacedChat = plain(replaced.chatMarkdown.join(""));
            add(
                "OC a 1.x replaced in place by 2.x is checked again before the next CLI run, and nothing runs",
                /not OpenCode 1/.test(replacedChat) && !/ran on two/.test(replacedChat) &&
                !logLines.slice(replacedLog).some((l) => /fake-delayed-identity\.js run\b/.test(l)) &&
                logLines.slice(replacedLog).some((l) => /changed on disk/.test(l))
            );
            for (const scenario of ["unknown", "failed-version"]) {
                const identityFake = writeFake(`fake-identity-${scenario}.js`, [],
                    `if (process.argv.includes('--version')) { process.stdout.write('${scenario === "unknown" ? "not a version" : "1.19.0"}\\n'); process.exit(${scenario === "failed-version" ? 1 : 0}); }\n`);
                settings.executable = identityFake;
                const before = logLines.length;
                const h = stream();
                const hR = await global.__handler({ prompt: "verify failed CLI identity" }, { history: [] }, h.response, h.token);
                add(`OC ${scenario} identity never authorizes run`, !logLines.slice(before).some((l) => new RegExp(`fake-identity-${scenario}\\.js run\\b`).test(l)));
                // v214: nothing ran — Retry and Ping (it prints the version), never Continue.
                const hChips = global.__participant.followupProvider.provideFollowups(hR, {}, stream().token) || [];
                add(
                    `OC …${scenario}: says nothing ran, with Retry and Ping, never Continue (${hChips.map((c) => c.label).join(" | ")})`,
                    /Nothing was run/.test(plain(h.chatMarkdown.join(""))) && !/failed to start/.test(h.chatMarkdown.join("")) &&
                    hChips.some((c) => /Retry/.test(c.label)) && hChips.some((c) => /Ping/.test(c.label)) && !hChips.some((c) => /Continue/.test(c.label))
                );
            }
            settings.attachDevToServer = true;
            Object.assign(settings, { executable: ocSaved.exe, serverPort: ocSaved.port, transport: ocSaved.t, serverStartupPollMs: ocSaved.poll, opencode2: true });
            ext.deactivate();
        }

        // TW (0.0.222): OpenCode 2 driven through its API (`opencode2`), on the
        // frames a real 2.0.29 sent (scripts/fixtures/wire-v2.json, recorded by
        // scripts/record-wire-fixtures.js), and 1.x's text turn replayed from
        // wire-v1.json: both majors' paths on real wire bytes.
        {
            const twRecord = path.join(work, "tw-record.jsonl");
            const twReqs = () => (fs.existsSync(twRecord) ? fs.readFileSync(twRecord, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
            const twFake = writeFake("fake-tw2.js", [], `if (!process.argv.includes('--version') || true) require(${JSON.stringify(path.join(__dirname, "fixtures", "fake-opencode2.js"))})(process.argv);\n`);
            const twSaved = { exe: settings.executable, port: settings.serverPort, t: settings.transport, poll: settings.serverStartupPollMs, v2: settings.opencode2 };
            process.env.FAKE_OC2_RECORD = twRecord;
            fs.rmSync(twRecord, { force: true });
            const once = (text, needle) => text.split(needle).length - 1;
            Object.assign(settings, { executable: twFake, serverPort: 0, transport: "server", serverStartupPollMs: 50, opencode2: false });
            const twOff = stream();
            await global.__handler({ prompt: "explain the cart for tw off" }, { history: [] }, twOff.response, twOff.token);
            add("TW opencode2 off: an OpenCode 2 is refused as before", /not OpenCode 1/.test(plain(twOff.chatMarkdown.join(""))) && !twReqs().some((r) => r.path?.startsWith("/api/session")));
            ext.deactivate();

            // 0.0.238: on by default: a setting nobody touched drives a 2.x.
            delete settings.opencode2;
            const twUnset = stream();
            await global.__handler({ prompt: "explain the cart, setting untouched [[probe:text]]" }, { history: [] }, twUnset.response, twUnset.token);
            add("TW with opencode2 untouched, an OpenCode 2 just runs", /Hello from the scripted model\./.test(twUnset.chatMarkdown.join("")) && twReqs().some((r) => /\/prompt$/.test(r.path ?? "")));
            ext.deactivate();
            settings.opencode2 = true;
            fs.rmSync(twRecord, { force: true });
            const twLog = logLines.length;
            const tw1 = stream();
            await global.__handler({ prompt: "explain the cart [[probe:text]] hi" }, { history: [] }, tw1.response, tw1.token);
            const tw1Chat = tw1.chatMarkdown.join("");
            const tw1Reqs = twReqs();
            const twBoot = tw1Reqs.find((r) => r.boot);
            add(`TW a plan turn on OpenCode 2 answers with the recorded text, once (${once(tw1Chat, "Hello from the scripted model.")}×)`, once(tw1Chat, "Hello from the scripted model.") === 1);
            add("TW …every /api request carried the printed password as Basic auth", tw1Reqs.filter((r) => r.path?.startsWith("/api/")).length > 3 && tw1Reqs.filter((r) => r.path?.startsWith("/api/")).every((r) => r.authed));
            add("TW …and nothing went to a 1.x route", !tw1Reqs.some((r) => r.path && !r.path.startsWith("/api/") && r.path !== "/global/health"));
            const twPlanRules = twBoot?.occ?.agents?.plan?.permissions ?? [];
            add(`TW the server got 2.x-shaped overrides (agents.plan.permissions, ${twPlanRules.length} rules), not 1.x's \`agent\` key`,
                !twBoot?.occ?.agent && twPlanRules.some((r) => r.action === "ocb-enforced" && r.effect === "deny") && twPlanRules[0]?.action === "*" && twPlanRules[0]?.effect === "deny");
            const twCreate = tw1Reqs.find((r) => r.method === "POST" && r.path === "/api/session");
            add("TW …the session was created in this folder with 2.x rules (task also as subagent)",
                twCreate?.body?.location?.directory === work && Array.isArray(twCreate?.body?.permissions) && twCreate.body.permissions.some((r) => r.action === "subagent") && twCreate.body.permissions.some((r) => r.action === "question" && r.effect === "deny"));
            add("TW …agent and model were set before the prompt (2.x's prompt takes neither)", (() => {
                const i = tw1Reqs.findIndex((r) => /\/prompt$/.test(r.path ?? ""));
                return i > 0 && tw1Reqs.slice(0, i).some((r) => /\/agent$/.test(r.path ?? "") && r.body?.agent === "plan") && tw1Reqs[i].body?.text?.includes("[[probe:text]]");
            })());
            add("TW …and its password reached neither the log nor chat", !/fake-oc2-PW0rd/.test(tw1Chat) && !logLines.slice(twLog).some((l) => /fake-oc2-PW0rd/.test(l)));
            // 0.0.230 (P2): Close on 2.1+ is 2.x's own archive, read back; the title survives.
            {
                const base = ext.__test.knownServerBase();
                const v2api = ext.__test.api(base);
                const made = await v2api.sessionCreate(work, { title: "close me", permission: [] }, 3000);
                const reqsBefore = twReqs().length;
                await v2api.sessionPatch(work, made.id, { time: { archived: Date.now() } }, 3000);
                const sent = twReqs().slice(reqsBefore).filter((r) => r.method === "PATCH");
                const listed = (await v2api.sessionsRaw(work, 3000)).find((x) => x.id === made.id);
                add(`TW Close on 2.2.0 sends 2.x's archive, and the session keeps its title (${JSON.stringify(sent.map((r) => r.body))})`,
                    sent.length === 1 && sent[0].body?.archived === true && typeof listed?.time?.archived === "number" && listed?.title === "close me");
            }

            fs.rmSync(twRecord, { force: true });
            const tw2 = stream();
            await global.__handler({ prompt: "run it [[probe:bash:echo wired]] go", command: "dev" }, { history: [] }, tw2.response, tw2.token);
            const tw2Reqs = twReqs();
            const tw2Reply = tw2Reqs.find((r) => /\/permission\/[^/]+\/reply$/.test(r.path ?? ""));
            add(`TW a /dev turn answers the recorded ask once, at 2.x's reply route (${JSON.stringify(tw2Reply?.body)})`, tw2Reply?.body?.decision === "once");
            add("TW …the shell call shows as the bash step, and the run's answer follows it", /Done\. The tool said: wired/.test(tw2.chatMarkdown.join("")) && [...tw2.progress, ...tw2.chatMarkdown].some((t) => /echo wired/.test(t)));

            const tw3 = stream();
            await global.__handler({ prompt: "delegate it [[probe:task@explore:text]]", command: "dev" }, { history: [] }, tw3.response, tw3.token);
            add("TW a subagent turn: the child's events count as the run's and its answer arrives", /Done\. The tool said:/.test(tw3.chatMarkdown.join("")));

            fs.rmSync(twRecord, { force: true });
            const tw4 = stream();
            const tw4T0 = Date.now();
            let tw4Stopped = 0;
            const tw4Run = global.__handler({ prompt: "stream it [[probe:slow]] long" }, { history: [] }, tw4.response, tw4.token);
            await waitFor(() => tw4.chatMarkdown.join("").includes("slow"), 5000);
            tw4Stopped = Date.now();
            tw4.token.cancel();
            await tw4Run;
            const tw4Ms = Date.now() - tw4Stopped;
            await waitFor(() => twReqs().some((r) => /\/interrupt$/.test(r.path ?? "")), 2000);
            add(`TW Stop interrupts the 2.x run on the server and the turn returns within a second (${tw4Ms}ms of ${Date.now() - tw4T0}ms)`, tw4Ms < 1000 && twReqs().some((r) => /\/interrupt$/.test(r.path ?? "")));

            // A 2.x server that does not apply the overrides: plan turns must not run there.
            ext.deactivate();
            process.env.FAKE_OC2_DROP = "1";
            fs.rmSync(twRecord, { force: true });
            const tw5 = stream();
            await global.__handler({ prompt: "explain the cart once more [[probe:text]]" }, { history: [] }, tw5.response, tw5.token);
            const tw5Chat = plain(tw5.chatMarkdown.join(""));
            add("TW a 2.x server without the bridge's rules refuses the plan turn before sending", /does not list the bridge's read-only rules/.test(tw5Chat) && !twReqs().some((r) => /\/prompt$/.test(r.path ?? "")));
            delete process.env.FAKE_OC2_DROP;
            ext.deactivate();

            // 0.0.230 (P2): 2.2.0's provider backoff (recorded: a scripted 429) names itself on the live line, as 1.x's does.
            const twRetry = stream();
            await global.__handler({ prompt: "explain the cart after a rate limit [[probe:ratelimit:2]]" }, { history: [] }, twRetry.response, twRetry.token);
            const twRetryLines = twRetry.progress.filter((l) => /Provider retry/.test(l));
            add(`TW a 2.x provider backoff shows on the live line, then the answer (${twRetryLines.join(" | ").slice(0, 160)})`,
                twRetryLines.some((l) => /Provider retry 2 · Rate limit reached for scripted \(probe\)/.test(plain(l))) && /Hello from the scripted model\./.test(twRetry.chatMarkdown.join("")));
            ext.deactivate();

            // A run that fails before its prompt is delivered (2.0.18, instruction files unavailable) ends the turn with the error, not at Stop.
            const twFail = stream();
            const twFailAt = Date.now();
            const twFailR = await Promise.race([
                global.__handler({ prompt: "explain the cart [[probe:initfail]]" }, { history: [] }, twFail.response, twFail.token),
                new Promise((r) => setTimeout(() => r("hung"), 8000))
            ]);
            add(`TW a 2.x run that fails before delivery ends the turn with the error (${twFailR === "hung" ? "hung 8s" : Date.now() - twFailAt + "ms"})`,
                twFailR !== "hung" && /Instruction initialization blocked by unavailable sources/.test(twFail.chatMarkdown.join("")));
            ext.deactivate();

            // transport cli: 2.x's run takes none of the bridge's flags, so the turn goes through the server.
            settings.transport = "cli";
            fs.rmSync(twRecord, { force: true });
            const twCliLog = logLines.length;
            const tw6 = stream();
            await global.__handler({ prompt: "explain the cart on the cli [[probe:text]]" }, { history: [] }, tw6.response, tw6.token);
            add("TW transport cli on OpenCode 2 runs through the server, never `run`",
                /Hello from the scripted model\./.test(tw6.chatMarkdown.join("")) && twReqs().some((r) => /\/prompt$/.test(r.path ?? "")) && !logLines.slice(twCliLog).some((l) => /fake-tw2\.js run\b/.test(l)));
            ext.deactivate();

            // 0.0.237: 2.x takes a variant only inside a model ref, and a session keeps
            // both. With no model named, the ref is the one the run would use.
            {
                const modelSets = (reqs) => reqs.filter((r) => r.method === "POST" && /\/session\/[^/]+\/model$/.test(r.path ?? ""));
                const setBeforePrompt = (reqs) => {
                    const at = reqs.findIndex((r) => r.method === "POST" && /\/prompt$/.test(r.path ?? ""));
                    return at > 0 && reqs.slice(0, at).some((r) => modelSets([r]).length === 1);
                };
                const evTurn = async (prompt, history = []) => {
                    fs.rmSync(twRecord, { force: true });
                    const s = stream();
                    const result = await global.__handler({ prompt }, { history }, s.response, s.token);
                    return { chat: s.chatMarkdown.join(""), reqs: twReqs(), result };
                };
                const answered = (t) => /Hello from the scripted model\./.test(t.chat);
                ext.deactivate();
                const ev1 = await evTurn("effort:high explain the cart for ev [[probe:text]]");
                add(`TW effort: with no model named reaches 2.x: the default model, with the level, before the prompt (${JSON.stringify(modelSets(ev1.reqs).map((r) => r.body))})`,
                    answered(ev1) && setBeforePrompt(ev1.reqs) && modelSets(ev1.reqs).length === 1 && JSON.stringify(modelSets(ev1.reqs)[0].body?.model) === JSON.stringify({ id: "scripted", providerID: "probe", variant: "high" }));
                const ev1Turn = { participant: "opencodeCopilotBridge.chat", prompt: "effort", result: ev1.result };
                const ev2 = await evTurn("say more about the cart [[probe:text]]", [ev1Turn]);
                add(`TW …the next turn without one goes back to the default level: 2.x would keep it (${JSON.stringify(modelSets(ev2.reqs).map((r) => r.body))})`,
                    answered(ev2) && setBeforePrompt(ev2.reqs) && JSON.stringify(modelSets(ev2.reqs).map((r) => r.body?.model)) === JSON.stringify([{ id: "scripted", providerID: "probe" }]));
                const ev3 = await evTurn("and one more about the cart [[probe:text]]", [ev1Turn, { participant: "opencodeCopilotBridge.chat", prompt: "more", result: ev2.result }]);
                add("TW …and a turn with nothing to change sets no model", answered(ev3) && modelSets(ev3.reqs).length === 0);
                const ev4Log = logLines.length;
                const ev4 = await evTurn("effort:max explain the cart at max [[probe:text]]");
                add("TW a level the model does not list is not sent: 2.x would fail the run, and the turn runs at the default", answered(ev4) && modelSets(ev4.reqs).length === 0);
                add("TW …and the log says why", logLines.slice(ev4Log).some((l) => /effort max not sent/.test(l) && /probe\/scripted/.test(l)));
                settings.effort = "HIGH";
                const ev5 = await evTurn("explain the cart by the setting [[probe:text]]");
                settings.effort = "";
                add(`TW the effort setting reaches 2.x too, in the catalog's spelling (${JSON.stringify(modelSets(ev5.reqs).map((r) => r.body?.model?.variant))})`,
                    answered(ev5) && modelSets(ev5.reqs)[0]?.body?.model?.variant === "high");
                settings.model = "probe/scripted";
                const ev6 = await evTurn("effort:high explain the cart pinned [[probe:text]]");
                settings.model = "";
                add("TW a pinned model carries the level as before, with no extra reads", answered(ev6) && modelSets(ev6.reqs)[0]?.body?.model?.variant === "high" && !ev6.reqs.some((r) => /\/model\/default$/.test(r.path ?? "")));
                ext.deactivate();
                process.env.FAKE_OC2_AGENT_MODEL = "probe/other";
                const ev7 = await evTurn("effort:low explain the cart on the agent's model [[probe:text]]");
                add(`TW an agent's own model is the one the run would use, so it gets the level (${JSON.stringify(modelSets(ev7.reqs).map((r) => r.body?.model))})`,
                    answered(ev7) && JSON.stringify(modelSets(ev7.reqs).map((r) => r.body?.model)) === JSON.stringify([{ id: "other", providerID: "probe", variant: "low" }]));
                // The session's own model outranks the agent's: pinned once, then effort with no pin.
                settings.model = "probe/scripted";
                const ev7a = await evTurn("explain the cart, pinned first [[probe:text]]");
                settings.model = "";
                const ev7b = await evTurn("effort:high and now without the pin [[probe:text]]", [{ participant: "opencodeCopilotBridge.chat", prompt: "pinned", result: ev7a.result }]);
                add(`TW a session's own model outranks its agent's (${JSON.stringify(modelSets(ev7b.reqs).map((r) => r.body?.model))})`,
                    answered(ev7b) && JSON.stringify(modelSets(ev7b.reqs).map((r) => r.body?.model)) === JSON.stringify([{ id: "scripted", providerID: "probe", variant: "high" }]));
                ext.deactivate();
                process.env.FAKE_OC2_AGENT_MODEL = "probe/gone";
                const ev8 = await evTurn("effort:high explain the cart, agent model gone [[probe:text]]");
                add("TW …one the catalog does not list is not: the run falls back to the default", answered(ev8) && modelSets(ev8.reqs)[0]?.body?.model?.id === "scripted");
                // Before 2.1.4 a run ignores an agent's own model (source: 2.1.3's runner has no such branch).
                ext.deactivate();
                process.env.FAKE_OC2_AGENT_MODEL = "probe/other";
                process.env.FAKE_OC2_VERSION = "2.1.3";
                const ev8b = await evTurn("effort:high explain the cart on 2.1.3 [[probe:text]]");
                add(`TW 2.1.3 ignores an agent's own model, so effort stays on the default (${JSON.stringify(modelSets(ev8b.reqs).map((r) => r.body?.model))})`,
                    answered(ev8b) && modelSets(ev8b.reqs)[0]?.body?.model?.id === "scripted");
                delete process.env.FAKE_OC2_VERSION;
                delete process.env.FAKE_OC2_AGENT_MODEL;
                for (const [how, label] of [["none", "no default model"], ["gone", "a route that fails"]]) {
                    ext.deactivate();
                    process.env.FAKE_OC2_DEFAULT = how;
                    const log = logLines.length;
                    const ev = await evTurn(`effort:high explain the cart, ${how} default [[probe:text]]`);
                    add(`TW ${label}: the turn still answers, no level sent, and the log says so`, answered(ev) && modelSets(ev.reqs).length === 0 && logLines.slice(log).some((l) => /effort high not sent/.test(l)));
                    delete process.env.FAKE_OC2_DEFAULT;
                }
                ext.deactivate();
            }

            // 0.0.223: a later major is tried on the 2.x adapter and says it is
            // outside the tested range; with opencode2 off it is refused as before.
            settings.transport = "server";
            process.env.FAKE_OC2_VERSION = "3.0.0";
            // Its own file (0.0.225): on twFake the 2.0.29 identity check was reused
            // (same file stamp), so `--version` never said 3.0.0 and the CLI half of
            // the 3.x path (majorVersionNote, noteExecutableMajor) went unchecked.
            // (The `--version` text keeps writeFake from answering 1.19.0 itself.)
            settings.executable = writeFake("fake-tw3.js", [], `if (!process.argv.includes('--version') || true) require(${JSON.stringify(path.join(__dirname, "fixtures", "fake-opencode2.js"))})(process.argv);\n`);
            const tw7Log = logLines.length;
            const tw7 = stream();
            await global.__handler({ prompt: "explain the cart on three [[probe:text]]" }, { history: [] }, tw7.response, tw7.token);
            const tw7Chat = plain(tw7.chatMarkdown.join(""));
            add(`TW a 3.x with opencode2 runs on the 2.x adapter and says it is outside the tested 2.0.18–2.3.2${/Hello from the scripted model/.test(tw7Chat) ? "" : ` [chat: ${tw7Chat.slice(0, 400)}]`}`,
                /Hello from the scripted model\./.test(tw7Chat) && /3\.0\.0 is outside the versions this bridge was tested with \(2\.0\.18–2\.3\.2\)/.test(tw7Chat));
            add("TW …its own `--version` was read (3.0.0), not a cached 2.x identity",
                logLines.slice(tw7Log).some((l) => /fake-tw3\.js --version/.test(l)) && logLines.slice(tw7Log).some((l) => /CLI identity verified/.test(l)));
            ext.deactivate();
            // 0.0.228: the probe's ten rows passed on 2.0.18, 2.1.4 and 2.2.0 too
            // (REFS): the top of that range runs without the outside-the-range line.
            process.env.FAKE_OC2_VERSION = "2.0.18";
            settings.executable = writeFake("fake-tw22.js", [], `if (!process.argv.includes('--version') || true) require(${JSON.stringify(path.join(__dirname, "fixtures", "fake-opencode2.js"))})(process.argv);\n`);
            fs.rmSync(twRecord, { force: true });
            const tw22 = stream();
            await global.__handler({ prompt: "explain the cart on 2.2 [[probe:text]]" }, { history: [] }, tw22.response, tw22.token);
            const tw22Chat = plain(tw22.chatMarkdown.join(""));
            // 0.0.233: before 2.2.0 the agent list loads in stages (`[]`, stock rules, then the
            // overrides; the fake models 2.0.29's timing). The bridge took the stock stage and
            // refused the default (plan) first turn; it now reads until the list settles.
            const tw22Lists = twReqs().filter((r) => r.method === "GET" && r.path === "/api/agent").length;
            add(`TW 2.0.18 lists agents in stages: the first plan turn reads past the stock stage and is sent (${tw22Lists} reads)`,
                tw22Lists >= 4 && /Hello from the scripted model\./.test(tw22Chat) && !/Nothing was sent/.test(tw22Chat));
            add(`TW 2.0.18 runs inside the tested range: no outside-the-range line${/Hello from the scripted model/.test(tw22Chat) ? "" : ` [chat: ${tw22Chat.slice(0, 300)}]`}`,
                /Hello from the scripted model\./.test(tw22Chat) && !/outside the versions/.test(tw22Chat));
            {
                // 2.0.x ignores `archived` (204): the bridge marks metadata, merged — a metadata PATCH replaces it all.
                const v2api = ext.__test.api(ext.__test.knownServerBase());
                const made = await v2api.sessionCreate(work, { title: "close me on 2.0", permission: [] }, 3000);
                await v2api.sessionPatch(work, made.id, { time: { archived: 42 } }, 3000);
                const listed = (await v2api.sessionsRaw(work, 3000)).find((x) => x.id === made.id);
                add(`TW Close on 2.0.18 falls back to the bridge's mark and keeps the title (${JSON.stringify(listed)})`, listed?.time?.archived === 42 && listed?.title === "close me on 2.0");
            }
            ext.deactivate();
            // 0.0.232: 2.2.5 measured (probe-opencode2 10 rows, wire 0 differences from 2.2.0; REFS): the top of the range is quiet.
            process.env.FAKE_OC2_VERSION = "2.2.5";
            settings.executable = writeFake("fake-tw225.js", [], `if (!process.argv.includes('--version') || true) require(${JSON.stringify(path.join(__dirname, "fixtures", "fake-opencode2.js"))})(process.argv);\n`);
            fs.rmSync(twRecord, { force: true });
            const tw225 = stream();
            await global.__handler({ prompt: "explain the cart on 2.2.5 [[probe:text]]" }, { history: [] }, tw225.response, tw225.token);
            const tw225Chat = plain(tw225.chatMarkdown.join(""));
            const tw225Lists = twReqs().filter((r) => r.method === "GET" && r.path === "/api/agent").length;
            // 0.0.239: 2.2.7 stages the list again, so no version is trusted to answer loaded:
            // every 2.x list is read until it holds (0.0.233 read 2.2.0+ once).
            add(`TW 2.2.5, which answers loaded, is read until the list holds all the same (${tw225Lists} reads)`, tw225Lists >= 4);
            add(`TW 2.2.5 runs inside the tested range: no outside-the-range line${/Hello from the scripted model/.test(tw225Chat) ? "" : ` [chat: ${tw225Chat.slice(0, 300)}]`}`,
                /Hello from the scripted model\./.test(tw225Chat) && !/outside the versions/.test(tw225Chat));
            ext.deactivate();
            // 0.0.239: 2.2.7 (today's latest) loads the list in stages again (real binary: `[]`,
            // plan 7 rules at ~520-610 ms, 40 at ~800-1020 ms). The bridge read 2.2.0+ once,
            // took the stock stage and refused the default first turn (probe-opencode2: 3 rows).
            process.env.FAKE_OC2_VERSION = "2.2.7";
            settings.executable = writeFake("fake-tw227.js", [], `if (!process.argv.includes('--version') || true) require(${JSON.stringify(path.join(__dirname, "fixtures", "fake-opencode2.js"))})(process.argv);\n`);
            fs.rmSync(twRecord, { force: true });
            const tw227 = stream();
            await global.__handler({ prompt: "explain the cart on 2.2.7 [[probe:text]]" }, { history: [] }, tw227.response, tw227.token);
            const tw227Chat = plain(tw227.chatMarkdown.join(""));
            const tw227Lists = twReqs().filter((r) => r.method === "GET" && r.path === "/api/agent").length;
            add(`TW 2.2.7 lists agents in stages again: the first plan turn reads past the stock stage and is sent (${tw227Lists} reads)${/Hello from the scripted model/.test(tw227Chat) ? "" : ` [chat: ${tw227Chat.slice(0, 200)}]`}`,
                tw227Lists >= 4 && /Hello from the scripted model\./.test(tw227Chat) && !/Nothing was sent/.test(tw227Chat));
            add("TW 2.2.7 runs inside the tested range: no outside-the-range line", /Hello from the scripted model\./.test(tw227Chat) && !/outside the versions/.test(tw227Chat));
            ext.deactivate();
            // 0.0.240: 2.3.0 (the latest, 2026-11-13) stages as 2.2.7 does (real binary: plan 7
            // rules from ~110 ms, 10 at 613-751 ms) and is inside the range now. Red first: 1.
            process.env.FAKE_OC2_VERSION = "2.3.0";
            settings.executable = writeFake("fake-tw230.js", [], `if (!process.argv.includes('--version') || true) require(${JSON.stringify(path.join(__dirname, "fixtures", "fake-opencode2.js"))})(process.argv);\n`);
            fs.rmSync(twRecord, { force: true });
            const tw230 = stream();
            await global.__handler({ prompt: "explain the cart on 2.3.0 [[probe:text]]" }, { history: [] }, tw230.response, tw230.token);
            const tw230Chat = plain(tw230.chatMarkdown.join(""));
            // The line comes once per window and version, and the recording is 2.3.0's: every
            // earlier TW turn ran as 2.3.0 too. So the whole run's log is read, not this chat.
            const tw230Outside = logLines.filter((l) => /OpenCode 2\.3\.0 on \S+ is outside the tested/.test(l)).length;
            add(`TW 2.3.0 runs inside the tested range: sent, and no turn of the run said it is outside${tw230Outside ? ` (${tw230Outside} said so)` : ""}${/Hello from the scripted model/.test(tw230Chat) ? "" : ` [chat: ${tw230Chat.slice(0, 200)}]`}`,
                /Hello from the scripted model\./.test(tw230Chat) && !/Nothing was sent/.test(tw230Chat) && tw230Outside === 0);
            ext.deactivate();
            // 0.0.242: 2.3.2 (the latest, 2026-11-18): probe-opencode2 30 of 30, ACP 9, MCP 19, data
            // folder 11, wire shapes as 2.3.0's; stages as 2.3.0 does. Red first on 0.0.241's range.
            process.env.FAKE_OC2_VERSION = "2.3.2";
            settings.executable = writeFake("fake-tw232.js", [], `if (!process.argv.includes('--version') || true) require(${JSON.stringify(path.join(__dirname, "fixtures", "fake-opencode2.js"))})(process.argv);\n`);
            fs.rmSync(twRecord, { force: true });
            ext.__test.resetOpenCode1Deprecation();
            const tw232 = stream();
            await global.__handler({ prompt: "explain the cart on 2.3.2 [[probe:text]]" }, { history: [] }, tw232.response, tw232.token);
            const tw232Chat = plain(tw232.chatMarkdown.join(""));
            const tw232Outside = logLines.filter((l) => /OpenCode 2\.3\.2 on \S+ is outside the tested/.test(l)).length;
            add(`TW 2.3.2 runs inside the tested range: sent, and nothing said it is outside${tw232Outside ? ` (${tw232Outside} said so)` : ""}${/Hello from the scripted model/.test(tw232Chat) ? "" : ` [chat: ${tw232Chat.slice(0, 200)}]`}`,
                /Hello from the scripted model\./.test(tw232Chat) && !/Nothing was sent/.test(tw232Chat) && !/outside the versions/.test(tw232Chat) && tw232Outside === 0);
            add("OD …a finished turn on OpenCode 2 says nothing about OpenCode 1", /Hello from the scripted model\./.test(tw232Chat) && !/OpenCode 1 is deprecated/.test(tw232Chat));
            // BT (0.0.243): from 2.3.0 a subagent call returns at once, "working in the background
            // (sessionID: …)" — the wire's own 2.3.0 frames — and its result reaches the parent
            // as a <subagent> message on the NEXT prompt (2.3.2 measured). So a chip sends that
            // prompt. Red first: the child id was not read, and no chip was offered.
            const bt = stream();
            const btR = await global.__handler({ prompt: "delegate the cart review [[probe:task@explore:text]]" }, { history: [] }, bt.response, bt.token);
            const btSid = btR?.metadata?.sessionId;
            const btChips = global.__participant.followupProvider.provideFollowups(btR, {}, stream().token) || [];
            add(`BT a subagent left working in the background is kept in the turn's metadata, its child id read (${JSON.stringify(btR?.metadata?.backgroundTask)})`,
                typeof btSid === "string" && JSON.stringify(btR?.metadata?.backgroundTask) === JSON.stringify({ agent: "explore", description: "probe subagent", taskId: `${btSid}c1` }));
            add(`BT …and the first chip collects its result, under the turn's kind (${btChips.map((c) => c.label).join(" | ")})`,
                btChips.length >= 1 && btChips[0].label.endsWith("Collect explore") && btChips[0].command === "plan" &&
                    btChips[0].prompt === P.COLLECT_TASK.replace("{agent}", "explore").replace("{description}", "probe subagent").replace("{task}", `${btSid}c1`));
            const btSync = stream();
            const btSyncR = await global.__handler({ prompt: "answer the cart directly [[probe:text]]" }, { history: [] }, btSync.response, btSync.token);
            add("BT …a turn with no background subagent has no such chip", !btSyncR?.metadata?.backgroundTask &&
                !(global.__participant.followupProvider.provideFollowups(btSyncR, {}, stream().token) || []).some((c) => /Collect/.test(c.label)));
            ext.deactivate();
            process.env.FAKE_OC2_VERSION = "3.0.0";
            settings.executable = writeFake("fake-tw3.js", [], `if (!process.argv.includes('--version') || true) require(${JSON.stringify(path.join(__dirname, "fixtures", "fake-opencode2.js"))})(process.argv);\n`);
            settings.opencode2 = false;
            const tw8 = stream();
            await global.__handler({ prompt: "explain the cart on three, off [[probe:text]]" }, { history: [] }, tw8.response, tw8.token);
            add("TW …and with opencode2 off a 3.x is refused", /not OpenCode 1/.test(plain(tw8.chatMarkdown.join(""))) && !/Hello from the scripted model/.test(tw8.chatMarkdown.join("")));
            ext.deactivate();
            delete process.env.FAKE_OC2_VERSION;
            settings.opencode2 = true;
            settings.executable = twFake;

            // 0.0.242: OpenCode 2 APPLIES opencode.json's `permission` and `agent.<n>.permission`
            // (2.0.29, 2.2.5, 2.2.7, 2.3.0, 2.3.2: settled `GET /api/agent`, and a subagent's shell
            // deny held in a real turn). 0.0.223 read the agent list's stock stage and warned on
            // every 2.x turn of such a folder. Red first: the old notice named both files below.
            // An empty global config dir: a developer's own global opencode.json stays out of it.
            const twGlobal = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-twglobal-"));
            const twGlobalSaved = process.env.OPENCODE_CONFIG_DIR;
            process.env.OPENCODE_CONFIG_DIR = twGlobal;
            const twCfg = path.join(work, "opencode.json");
            const twCfgHad = fs.existsSync(twCfg) ? fs.readFileSync(twCfg) : undefined;
            fs.writeFileSync(twCfg, JSON.stringify({ agent: { plan: { permission: { "*": "deny", read: "allow" } } } }));
            const twDotDir = path.join(work, ".opencode");
            const twDotHad = fs.existsSync(twDotDir);
            fs.mkdirSync(twDotDir, { recursive: true });
            fs.writeFileSync(path.join(twDotDir, "opencode.json"), JSON.stringify({ agent: { build: { permission: { bash: "ask" } } } }));
            const twLogFrom = logLines.length;
            const tw9 = stream();
            await global.__handler({ prompt: "explain the cart with agent rules [[probe:text]]" }, { history: [] }, tw9.response, tw9.token);
            const tw9Chat = plain(tw9.chatMarkdown.join(""));
            add(`TW on OpenCode 2, agent permission rules in opencode.json are not called ignored: the turn ran and nothing said so${/Hello from the scripted model/.test(tw9Chat) ? "" : ` [chat: ${tw9Chat.slice(0, 200)}]`}`,
                /Hello from the scripted model\./.test(tw9Chat) && !/ignores/.test(tw9Chat) && !logLines.slice(twLogFrom).some((l) => /ignores 1\.x permission rules/.test(l)));
            if (twDotHad) fs.rmSync(path.join(twDotDir, "opencode.json"), { force: true }); else fs.rmSync(twDotDir, { recursive: true, force: true });
            if (twCfgHad === undefined) fs.rmSync(twCfg, { force: true }); else fs.writeFileSync(twCfg, twCfgHad);
            ext.deactivate();
            delete process.env.FAKE_OC2_RECORD;

            // 1.x on its recorded bytes: SSE deltas, the whole part and the reply say the same text once.
            const wire1 = require(path.join(__dirname, "fixtures", "wire-v1.json"));
            const w1Sse = [];
            const w1Server = http.createServer((req, res) => {
                const u = new URL(req.url, "http://x");
                let body = "";
                req.on("data", (c) => (body += c));
                req.on("end", () => {
                    const send = (code, payload) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); };
                    if (u.pathname === "/global/health") return send(200, { healthy: true, version: wire1.version });
                    if (u.pathname === "/global/event") { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": hi\n\n"); w1Sse.push(res); return; }
                    if (req.method === "POST" && u.pathname === "/session") return send(200, { id: "ses_ROOT" });
                    if (req.method === "POST" && u.pathname === "/session/ses_ROOT/message") {
                        let i = 0;
                        const next = () => {
                            if (i < wire1.turns.text.frames.length) { for (const r of w1Sse) r.write("data: " + wire1.turns.text.frames[i] + "\n\n"); i += 1; setTimeout(next, 2); return; }
                            res.writeHead(200, { "content-type": "application/json" });
                            res.end(wire1.turns.text.reply);
                        };
                        return next();
                    }
                    if (u.pathname === "/session/status") return send(200, {});
                    return send(200, u.pathname === "/agent" ? [] : {});
                });
            });
            await new Promise((r) => w1Server.listen(0, "127.0.0.1", r));
            Object.assign(settings, { executable: twSaved.exe, serverPort: w1Server.address().port, transport: "server", opencode2: false });
            // 0.0.225: 1.x reads agent.<n>.permission, so a 1.x server never gets the
            // 2.x note (a finding not named yet: the note is once per finding).
            fs.writeFileSync(twCfg, JSON.stringify({ agent: { general: { permission: { bash: "ask" } } } }));
            const w1 = stream();
            await global.__handler({ prompt: "say hello [[probe:text]]", command: "dev" }, { history: [] }, w1.response, w1.token);
            const w1Chat = w1.chatMarkdown.join("");
            add("TW a 1.x server with 1.x rules in opencode.json gets no OpenCode 2 note", !/ignores the 1\.x permission rules/.test(plain(w1Chat)));
            if (twCfgHad === undefined) fs.rmSync(twCfg, { force: true }); else fs.writeFileSync(twCfg, twCfgHad);
            if (twGlobalSaved === undefined) delete process.env.OPENCODE_CONFIG_DIR; else process.env.OPENCODE_CONFIG_DIR = twGlobalSaved;
            fs.rmSync(twGlobal, { recursive: true, force: true });
            add(`TW 1.19.0's recorded text turn: deltas, the whole part and the reply give the answer once (${once(w1Chat, "Hello from the scripted model.")}×)`, once(w1Chat, "Hello from the scripted model.") === 1);
            for (const r of w1Sse) r.end();
            await new Promise((r) => w1Server.close(r));
            ext.deactivate();
            Object.assign(settings, { executable: twSaved.exe, serverPort: twSaved.port, transport: twSaved.t, serverStartupPollMs: twSaved.poll, opencode2: twSaved.v2 });
        }

        // ---- v207 ----
        const occurrences = (text, needle) => text.split(needle).length - 1;

        // GT: the two gates a streamed answer needs. A leaked block or an echoed
        // prompt split across deltas is never whole in any one of them.
        {
            const lg = ext.__test.createLeakGate();
            const lgOut = [lg.push("Hello <workspace-"), lg.push("context>SECRET</workspace-context> world"), lg.flush()].join("");
            add(`GT the leak gate drops a block split across deltas (${JSON.stringify(lgOut)})`, lgOut === "Hello world");
            const lg2 = ext.__test.createLeakGate();
            const lg2Out = [lg2.push("a rule\n---"), lg2.push("\nmore"), lg2.flush()].join("");
            add("GT …and keeps a markdown rule that is only a rule", lg2Out === "a rule\n---\nmore");
            const lg3 = ext.__test.createLeakGate();
            const lg3Out = [lg3.push("x\n---\n(Context"), lg3.push(" only. Do not repeat or summarize this block.)"), lg3.flush()].join("");
            add("GT …and the bridge's own preamble said back in pieces", lg3Out === "x\n");
            const lg4 = ext.__test.createLeakGate();
            const lg4Out = [lg4.push("Answer <workspace-context>SECRET"), lg4.flush(), lg4.flush()].join("");
            add(`GT an unclosed context block is dropped at flush (${JSON.stringify(lg4Out)})`, lg4Out === "Answer ");
            const lg5 = ext.__test.createLeakGate();
            const lg5First = lg5.push("<workspace-context>A</workspace-context><workspace-context>B");
            const lg5Out = [lg5First, lg5.push("</workspace-context>Done"), lg5.flush()].join("");
            add("GT a second block stays hidden until its own close arrives", lg5First === "" && lg5Out === "Done");
            for (const opener of ["<workspace-context>", "---\nFiles the user attached:", "---\n(Context only."]) {
                const text = `Answer\n${opener}SECRET`;
                const outputs = Array.from({ length: text.length + 1 }, (_, at) => {
                    const gate = ext.__test.createLeakGate();
                    return gate.push(text.slice(0, at)) + gate.push(text.slice(at)) + gate.flush();
                });
                add(`GT an unclosed ${JSON.stringify(opener)} stays hidden at every split`, outputs.every((out) => out === "Answer\n"));
            }
            const lg6 = ext.__test.createLeakGate();
            add("GT an unfinished opener without context remains ordinary text", lg6.push("Answer <workspace-") + lg6.flush() === "Answer <workspace-");
            const filter210 = (text, size = 7) => {
                const gate = ext.__test.createLeakGate();
                const out = [];
                for (let at = 0; at < text.length; at += size) out.push(gate.push(text.slice(at, at + size)));
                return out.join("") + gate.flush();
            };
            for (const label of ["Active selection", "Inline chat"]) {
                const text = `Before\n---\n\n${label} — src/a.ts:1\nSECRET210\n(Context only. Do not repeat or summarize this block.)After`;
                add(`GT ${label} only preamble stays hidden`, filter210(text) === "Before\nAfter");
            }
            for (const text of [
                "Wrap it in a `<workspace-context>` tag. Then step 2.",
                "Use ``<workspace-context>`` here.",
                "```xml\n<workspace-context>literal\n```\nThen step 2.",
                "~~~xml\n<workspace-context>literal\n~~~\nThen step 2.",
                "  ```xml\n<workspace-context>literal\n  ```\nThen step 2.",
                "An escaped \\` then `<workspace-context>` stays literal.",
                "foo---\nFiles the user attached: ordinary prose"
            ]) add(`GT literal mention survives ${JSON.stringify(text)}`, filter210(text) === text);
            add("GT nested context is removed completely", filter210("X <workspace-context>a<workspace-context>b</workspace-context>c</workspace-context> Y") === "X Y");
            for (const text of [
                "Wrap it in a `<workspace-context>` tag. Then step 2.",
                "```xml\n<workspace-context>literal\n```\nThen step 2.",
                "foo---\nFiles the user attached: ordinary prose",
                "Before\n---\n\nActive selection — src/a.ts:1\nSECRET210\n(Context only. Do not repeat or summarize this block.)After"
            ]) {
                const expected = filter210(text);
                add(`GT every two-chunk split agrees for ${JSON.stringify(text.slice(0, 40))}`, Array.from({ length: text.length + 1 }, (_, at) => {
                    const gate = ext.__test.createLeakGate();
                    return gate.push(text.slice(0, at)) + gate.push(text.slice(at)) + gate.flush();
                }).every((out) => out === expected));
            }
            const big210 = "<workspace-context>" + "x".repeat(1024 * 1024);
            const whole210 = require(path.join(repoDir, "out", "format.js")).scrubLeakedContext;
            const boundaryCases = [
                ["blank line ends unmatched inline code", "An unmatched `tick\n\n<workspace-context>SECRET</workspace-context>\nAnswer", "An unmatched `tick\n\nAnswer"],
                ["CRLF blank line ends unmatched inline code", "An unmatched `tick\r\n  \r\n<workspace-context>SECRET</workspace-context>\nAnswer", "An unmatched `tick\r\n  \r\nAnswer"],
                ["invalid fence closer keeps literal code", "```text\n```not-a-close\n<workspace-context>literal</workspace-context>\n```", "```text\n```not-a-close\n<workspace-context>literal</workspace-context>\n```"],
                ["valid fence closer resumes filtering", "```text\nliteral\n``` \t\r\n<workspace-context>SECRET</workspace-context>Answer", "```text\nliteral\n``` \t\r\nAnswer"],
                ["scrub preserves separating newline", "Hello<workspace-context>hidden</workspace-context>\nworld", "Hello\nworld"],
                ["scrub preserves separating space", "Hello<workspace-context>hidden</workspace-context> world", "Hello world"]
            ];
            for (const [label, text, expected] of boundaryCases) {
                add(`GT ${label} at every two-chunk boundary`, Array.from({ length: text.length + 1 }, (_, at) => {
                    const gate = ext.__test.createLeakGate();
                    return gate.push(text.slice(0, at)) + gate.push(text.slice(at)) + gate.flush();
                }).every((out) => out === expected) && whole210(text) === expected);
            }
            for (const [open, close] of [["<workspace-context>", "</workspace-context>"], ["---\nFiles the user attached:", "(Context only. note)"]]) {
                const oversized = open + "x".repeat(ext.__test.CONTEXT_HOLD_BYTES + 1) + close;
                const tail = "\n<workspace-context>SECOND_SECRET</workspace-context>\nAnswer";
                add(`GT oversized ${JSON.stringify(open)} releases only its own block`, [1, 7, 50, oversized.length + tail.length].every((size) => filter210(oversized + tail, size) === oversized + "\nAnswer") && whole210(oversized + tail) === oversized + "\nAnswer");
            }
            add("GT whole-answer scrub handles selection, cursor and nested blocks", whole210("---\n\nActive selection — a:1\nx\n(Context only. note)After") === "After" && whole210("---\n\nInline chat — a:1\nx\n(Context only. note)After") === "After" && whole210("X <workspace-context>a<workspace-context>b</workspace-context>c</workspace-context> Y") === "X Y");
            add("GT whole-answer scrub preserves literal code and unclosed prose", whole210("Use `<workspace-context>` then proceed.") === "Use `<workspace-context>` then proceed." && whole210("Answer <workspace-context>unclosed") === "Answer <workspace-context>unclosed");
            const at210 = performance.now();
            const bigOut210 = filter210(big210, 50);
            const ms210 = performance.now() - at210;
            // Growth plus a cap, as NF and FK (0.0.228): a fixed budget measured the machine.
            add(`GT 1 MB unclosed context releases past 64 KiB in < 2.5s (${ms210.toFixed(1)}ms)`, bigOut210 === big210 && ms210 < 2500);
            const gtMedianMs = (kb) => {
                const text = "<workspace-context>" + "x".repeat(kb * 1024);
                const runs = [0, 1, 2].map(() => { const t = performance.now(); filter210(text, 50); return performance.now() - t; });
                return runs.sort((x, y) => x - y)[1];
            };
            const gtSmall = gtMedianMs(256);
            const gtLarge = gtMedianMs(1024);
            add(`GT the leak gate grows linearly: x4 input, x${(gtLarge / Math.max(gtSmall, 0.5)).toFixed(1)} time (${gtSmall.toFixed(0)}→${gtLarge.toFixed(0)}ms, < x10)`, gtLarge / Math.max(gtSmall, 0.5) < 10);
            const eg = ext.__test.createEchoGate(["what does the cart total do"]);
            const egOut = [eg.push("what does ", "p1"), eg.push("the cart total do", "p1"), eg.push("The total is 3.", "p2"), eg.flush()];
            add(`GT the echo gate drops a prompt said back in deltas (${JSON.stringify(egOut)})`, egOut.join("") === "The total is 3." && egOut[0] === "" && egOut[1] === "");
            const eg2 = ext.__test.createEchoGate(["what does the cart total do"]);
            add(
                "GT …and releases an answer that only starts like the prompt",
                [eg2.push("what does", "q"), eg2.push(" it matter? It returns 3.", "q"), eg2.flush()].join("") === "what does it matter? It returns 3."
            );
            const eg3 = ext.__test.createEchoGate(["fix the bug"]);
            const eg3Out = [eg3.push("Fix the bug"), eg3.push("Done: fixed.")];
            add("GT …whole parts as before: the echo dropped, the answer kept", eg3Out[0] === "" && eg3Out[1] === "Done: fixed.");
            const kinds = new Map([["prt_t", "text"], ["prt_r", "reasoning"], ["prt_tool", "tool"]]);
            const d = (sid, part, delta, field = "text") => ({ type: "message.part.delta", properties: { sessionID: sid, messageID: "m", partID: part, field, delta } });
            const pd = ext.__test.partDeltaOf(d("s1", "prt_t", "abc"), "s1", kinds);
            add(
                "GT a delta is read for its own session's text and reasoning parts only",
                pd?.key === "t:prt_t" && pd.delta === "abc" && ext.__test.partDeltaOf(d("s1", "prt_r", "x"), "s1", kinds)?.kind === "reasoning" &&
                !ext.__test.partDeltaOf(d("s2", "prt_t", "x"), "s1", kinds) && !ext.__test.partDeltaOf(d("s1", "prt_tool", "x"), "s1", kinds) &&
                !ext.__test.partDeltaOf(d("s1", "prt_unknown", "x"), "s1", kinds) && !ext.__test.partDeltaOf(d("s1", "prt_t", "x", "metadata"), "s1", kinds)
            );
            const now = 1_000_000;
            const pr = ext.__test.providerRetryOf({ type: "session.status", properties: { sessionID: "s1", status: { type: "retry", attempt: 2, message: "Rate limited", next: now + 5000 } } }, "s1", now);
            add(
                "GT a provider retry is read from session.status",
                pr?.attempt === 2 && pr.message === "Rate limited" && pr.nextMs === 5000 &&
                !ext.__test.providerRetryOf({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } }, "s1", now) &&
                !ext.__test.providerRetryOf({ type: "session.status", properties: { sessionID: "s2", status: { type: "retry", attempt: 1 } } }, "s1", now)
            );
        }

        // DS: the server transport streams deltas. 1.18.32 sends text and
        // reasoning as message.part.delta (no `part`); the whole part comes once,
        // at its end. 0.0.206 read only part.updated, so an answer appeared whole.
        {
            const dsSid = "ses_ds";
            const dsSse = [];
            let dsAnsweredAt = 0;
            const emit = (o) => dsSse.forEach((r) => r.write(`data: ${JSON.stringify(o)}\n\n`));
            const part = (p) => ({ type: "message.part.updated", properties: { sessionID: dsSid, part: { sessionID: dsSid, messageID: "msg_ds", ...p } } });
            const delta = (id, text) => ({ type: "message.part.delta", properties: { sessionID: dsSid, messageID: "msg_ds", partID: id, field: "text", delta: text } });
            const ds210 = "\n---\n\nActive selection — src/a.ts:1\nSELECTION210\n(Context only. Do not repeat or summarize this block.)\n---\n\nInline chat — src/a.ts:1\nCURSOR210\n(Context only. Do not repeat or summarize this block.)Use `<workspace-context>` literally.\n```xml\n<workspace-context>fenced\n```\n";
            const full = "The total is computed once. <workspace-context>SECRET-CTX</workspace-context><workspace-context>SECOND-CTX</workspace-context> Done." + ds210 + "<workspace-context>UNCLOSED-CTX";
            const dsServer = http.createServer((req, res) => {
                const u = new URL(req.url, "http://x");
                const send = (code, payload) => {
                    res.writeHead(code, { "content-type": "application/json" });
                    res.end(JSON.stringify(payload));
                };
                if (u.pathname === "/global/health") return send(200, { healthy: true, version: "1.18.34" });
                if (u.pathname === "/global/event") {
                    res.writeHead(200, { "content-type": "text/event-stream" });
                    res.write(": hi\n\n");
                    dsSse.push(res);
                    return;
                }
                if (u.pathname === "/session/status") return send(200, {});
                req.resume();
                req.on("end", () => {
                    if (req.method === "POST" && u.pathname === "/session") return send(200, { id: dsSid });
                    if (req.method === "POST" && u.pathname === `/session/${dsSid}/message`) {
                        const plan = [
                            [0, { type: "session.status", properties: { sessionID: dsSid, status: { type: "retry", attempt: 2, message: "Rate limited", next: Date.now() + 5000 } } }],
                            [30, part({ id: "prt_r", type: "reasoning", text: "" })],
                            [40, delta("prt_r", "Checking the cart totals now. ")],
                            [50, delta("prt_r", "Totals look right.")],
                            [60, part({ id: "prt_r", type: "reasoning", text: "Checking the cart totals now. Totals look right.", time: { start: 1, end: 2 } })],
                            [70, part({ id: "prt_echo", type: "text", text: "" })],
                            [80, delta("prt_echo", "what does the ")],
                            [90, delta("prt_echo", "cart total do")],
                            [100, part({ id: "prt_echo", type: "text", text: "what does the cart total do", time: { start: 1, end: 2 } })],
                            [110, part({ id: "prt_t", type: "text", text: "" })],
                            [120, delta("prt_t", "The total is ")],
                            [130, delta("prt_t", "computed once. <workspace-")],
                            [140, delta("prt_t", "context>SECRET-CTX</workspace-context><workspace-context>SECOND-CTX")],
                            [150, delta("prt_t", "</workspace-context> Done.")],
                            [160, part({ id: "prt_t", type: "text", text: full, time: { start: 1, end: 2 } })],
                            [170, part({ id: "prt_sf", type: "step-finish", reason: "length", tokens: { input: 9, output: 9, total: 18, reasoning: 0, cache: { read: 0, write: 0 } } })]
                        ];
                        for (let at = 0; at < ds210.length; at += 7) plan.push([151, delta("prt_t", ds210.slice(at, at + 7))]);
                        plan.push([152, delta("prt_t", "<workspace-context>UNCLOSED-CTX")]);
                        for (const [ms, ev] of plan) setTimeout(() => emit(ev), ms);
                        setTimeout(() => {
                            dsAnsweredAt = Date.now();
                            send(200, {
                                info: { sessionID: dsSid, providerID: "oc", modelID: "ds", cost: 0, tokens: { input: 9, output: 9, total: 18, reasoning: 0, cache: { read: 0, write: 0 } } },
                                parts: [
                                    { id: "prt_r", sessionID: dsSid, type: "reasoning", text: "Checking the cart totals now. Totals look right." },
                                    { id: "prt_echo", sessionID: dsSid, type: "text", text: "what does the cart total do" },
                                    { id: "prt_t", sessionID: dsSid, type: "text", text: full },
                                    { id: "prt_sf", sessionID: dsSid, type: "step-finish", reason: "length" }
                                ]
                            });
                        }, 600);
                        return;
                    }
                    return send(200, {});
                });
            });
            await new Promise((r) => dsServer.listen(0, "127.0.0.1", r));
            const dsSaved = { t: settings.transport, p: settings.serverPort };
            Object.assign(settings, { transport: "server", serverPort: dsServer.address().port });
            memento.clear();
            const ds = stream();
            const dsAt = [];
            const dsMd = ds.response.markdown;
            ds.response.markdown = (v) => {
                dsAt.push([Date.now(), String(typeof v === "string" ? v : v.value)]);
                dsMd(v);
            };
            const dsResult = await global.__handler({ prompt: "what does the cart total do" }, {}, ds.response, ds.token);
            const dsChat = ds.chatMarkdown.join("");
            // Streamed means in pieces, as they come: the part's first words reach
            // chat on their own, before its last delta exists — not the whole part
            // at its end (which also beats the POST reply, so that proves nothing).
            const dsFirst = dsAt.find(([, t]) => t.includes("The total is"));
            const dsLast = dsAt.find(([, t]) => t.includes("Done."));
            add(
                `DS the answer streams in pieces, before the part ends (first words ${dsFirst && dsLast ? dsLast[0] - dsFirst[0] : "?"} ms before the last)`,
                !!dsFirst && !!dsLast && !dsFirst[1].includes("Done.") && dsFirst[0] < dsLast[0] && dsAnsweredAt > 0 && dsFirst[0] < dsAnsweredAt
            );
            add("DS each piece of the answer arrives once", occurrences(dsChat, "The total is") === 1 && occurrences(dsChat, "computed once.") === 1 && occurrences(dsChat, "Done.") === 1);
            add("DS a prompt said back in deltas is dropped", !dsChat.includes("what does the cart total do"));
            add("DS a context block leaked across deltas is dropped", !/SECRET-CTX/.test(dsChat));
            add("DS selection and cursor-only echoes never reach chat", !/SELECTION210|CURSOR210|Active selection|Inline chat/.test(dsChat));
            add("DS literal backtick and fenced context mentions reach chat", dsChat.includes("Use `<workspace-context>` literally.") && dsChat.includes("```xml\n<workspace-context>fenced\n```"));
            add("DS repeated and output-cut context blocks never reach chat", !/SECOND-CTX|UNCLOSED-CTX/.test(dsChat));
            add("DS reasoning deltas reach the live thought line", ds.progress.some((p) => /Checking the cart totals now/.test(p)));
            add("DS a provider retry names the wait", ds.progress.some((p) => /Provider retry 2 · Rate limited · next in \d+s/.test(p)));
            add("DS an answer cut at the output limit says so", /output limit/.test(dsChat) && dsResult?.metadata?.truncated === true);
            const dsChips = global.__participant.followupProvider.provideFollowups(dsResult);
            add(
                `DS …and its first chip finishes it (${dsChips.map((c) => c.label).join(" | ")})`,
                dsChips[0]?.label?.endsWith("Finish it") && dsChips[0].prompt === P.CUT_OFF && dsChips[0].command === "plan"
            );
            dsSse.forEach((r) => r.end());
            dsServer.closeAllConnections?.();
            await new Promise((r) => dsServer.close(r));
            Object.assign(settings, { transport: dsSaved.t, serverPort: dsSaved.p });
            memento.clear();
        }

        // DT: an attached /dev run streams the same deltas from the SSE it
        // already watches; the CLI prints a part only when it ends (1.18.32
        // run.ts `part.time?.end`), so stdout then adds only the rest.
        {
            const dtSse = [];
            const dtSid = "ses_dt";
            const emit = (o) => dtSse.forEach((r) => r.write(`data: ${JSON.stringify(o)}\n\n`));
            const dtServer = http.createServer((req, res) => {
                const u = new URL(req.url, "http://x");
                const send = (code, payload) => {
                    res.writeHead(code, { "content-type": "application/json" });
                    res.end(JSON.stringify(payload));
                };
                if (u.pathname === "/global/health") return send(200, { healthy: true, version: "1.18.34" });
                if (u.pathname === "/global/event") {
                    res.writeHead(200, { "content-type": "text/event-stream" });
                    res.write(": hi\n\n");
                    dtSse.push(res);
                    return;
                }
                if (u.pathname === "/session/status") return send(200, {});
                if (u.pathname === "/__go") {
                    const sid = u.searchParams.get("sid");
                    emit({ type: "message.part.updated", properties: { sessionID: sid, part: { id: "prt_dt", sessionID: sid, type: "text", text: "" } } });
                    emit({ type: "message.part.delta", properties: { sessionID: sid, partID: "prt_dt", field: "text", delta: "Attached streaming works." } });
                    emit({ type: "message.part.delta", properties: { sessionID: sid, partID: "prt_dt", field: "text", delta: " All good." } });
                    return send(200, {});
                }
                if (u.pathname === "/__late") {
                    const sid = u.searchParams.get("sid");
                    emit({ type: "message.part.delta", properties: { sessionID: sid, partID: "prt_dt", field: "text", delta: " LATE-DELTA" } });
                    return send(200, {});
                }
                req.resume();
                req.on("end", () => (req.method === "POST" && u.pathname === "/session" ? send(200, { id: dtSid }) : send(200, {})));
            });
            await new Promise((r) => dtServer.listen(0, "127.0.0.1", r));
            const dtPrinted = path.join(work, "dt-printed-at");
            const dtFake = writeFake(
                "fake-dt-attach.js",
                [],
                "const http = require('http');\n" +
                "const a = process.argv; const url = a[a.indexOf('--attach') + 1];\n" +
                "const sid = a.includes('--session') ? a[a.indexOf('--session') + 1] : 'none';\n" +
                "const hit = (p) => new Promise((r) => http.get(url + p, (res) => { res.resume(); res.on('end', r); }).on('error', r));\n" +
                "const wait = (ms) => new Promise((r) => setTimeout(r, ms));\n" +
                "(async () => { await hit('/__go?sid=' + sid); await wait(300);\n" +
                "  fs.writeFileSync(" + JSON.stringify(dtPrinted) + ", String(Date.now()));\n" +
                "  process.stdout.write(JSON.stringify({ type: 'text', sessionID: sid, part: { id: 'prt_dt', type: 'text', text: 'Attached streaming works. All good.', time: { start: 1, end: 2 } } }) + '\\n');\n" +
                "  process.stdout.write(JSON.stringify({ type: 'step_finish', sessionID: sid, part: { type: 'step-finish', reason: 'stop', tokens: { input: 1, output: 1, total: 2, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 } }) + '\\n');\n" +
                "  await wait(60); await hit('/__late?sid=' + sid); await wait(200); })();\n"
            );
            const dtSaved = { t: settings.transport, p: settings.serverPort, e: settings.executable, a: settings.attachDevToServer };
            Object.assign(settings, { transport: "auto", attachDevToServer: true, serverPort: dtServer.address().port, executable: dtFake });
            memento.clear();
            const dt = stream();
            const dtAt = [];
            const dtMd = dt.response.markdown;
            dt.response.markdown = (v) => {
                dtAt.push([Date.now(), String(typeof v === "string" ? v : v.value)]);
                dtMd(v);
            };
            await global.__handler({ prompt: "make the totals stream", command: "dev" }, {}, dt.response, dt.token);
            const dtChat = dt.chatMarkdown.join("");
            const printedAt = fs.existsSync(dtPrinted) ? Number(fs.readFileSync(dtPrinted, "utf8")) : 0;
            const dtFirst = dtAt.find(([, t]) => t.includes("Attached streaming works"));
            add(`DT an attached run streams before its CLI prints the part (${dtFirst && printedAt ? printedAt - dtFirst[0] : "?"} ms ahead)`, !!dtFirst && printedAt > 0 && dtFirst[0] < printedAt);
            add("DT …and the whole part from stdout adds nothing twice", occurrences(dtChat, "Attached streaming works.") === 1 && occurrences(dtChat, "All good.") === 1);
            add("DT a delta after the whole part is ignored", !dtChat.includes("LATE-DELTA"));
            dtSse.forEach((r) => r.end());
            dtServer.closeAllConnections?.();
            await new Promise((r) => dtServer.close(r));
            Object.assign(settings, { transport: dtSaved.t, serverPort: dtSaved.p, executable: dtSaved.e, attachDevToServer: dtSaved.a });
            memento.clear();
        }

        // FX: follow-ups that fit the failure. Continue after a rate limit meets
        // the same wall; after a hung tool it runs the tool again; after a Stop
        // before sending there is nothing to continue.
        {
            const fx = (metadata) => global.__participant.followupProvider.provideFollowups({ metadata });
            const fxModel = { kind: "plan", agent: "plan", turns: 2, error: "429 Too Many Requests: rate limit exceeded" };
            const fxM = fx(fxModel);
            add(
                `FX a rate limit gets Retry and Pick model (${fxM.map((c) => `${c.label}/${c.command}`).join(" | ")})`,
                ext.__test.outcomeOf(fxModel) === "failedModel" && fxM.length === 2 && fxM[0].label.endsWith("Retry") && fxM[1].label.endsWith("Pick model") && fxM[1].command === "model"
            );
            add(
                "FX …and so do a refused key and an unknown model",
                ["401 Unauthorized: invalid x-api-key", "ProviderModelNotFoundError: model gpt-9 not found"].every((error) => ext.__test.outcomeOf({ kind: "plan", turns: 1, error }) === "failedModel")
            );
            add(
                "FX a connection failure stays Ping, any other error stays Continue",
                ext.__test.outcomeOf({ kind: "plan", turns: 1, error: "connect ECONNREFUSED 127.0.0.1:53200" }) === "failedNet" &&
                ext.__test.outcomeOf({ kind: "plan", turns: 1, error: 'Agent not found: "ghost"' }) === "failed"
            );
            add(
                "FX an opencode that is not OpenCode 1 gets Ping, not Continue",
                ext.__test.outcomeOf({ kind: "plan", turns: 1, error: "`opencode` here is not OpenCode 1: it rejects `--attach`" }) === "failedNet"
            );
            const fxStuck = { kind: "dev", agent: "dev", turns: 3, timedOut: true, stuckTool: "bash" };
            const fxS = fx(fxStuck);
            add(
                `FX a run stopped on a hung tool gets Skip it, under its own kind (${fxS.map((c) => c.label).join(" | ")})`,
                ext.__test.outcomeOf(fxStuck) === "failedStuck" && fxS[0]?.label.endsWith("Skip it") && /^The bash call hung and was stopped\./.test(fxS[0].prompt) && fxS[0].command === "dev" && fxS[1]?.label.endsWith("Continue")
            );
            memento.clear();
            const fxStop = stream();
            fxStop.token.cancel();
            const fxStopped = await global.__handler({ prompt: "fix the rounding in src/cart.js", command: "dev" }, {}, fxStop.response, fxStop.token);
            const fxE = fx(fxStopped?.metadata ?? {});
            add(
                `FX Stop before the message was sent offers it again, not Continue (${fxE.map((c) => `${c.label}/${c.command}: ${c.prompt}`).join(" | ")})`,
                fxStopped?.metadata?.notSent === true && ext.__test.outcomeOf(fxStopped.metadata) === "cancelledEarly" &&
                fxE.length === 1 && fxE[0].label.endsWith("Retry") && fxE[0].prompt === "fix the rounding in src/cart.js" && fxE[0].command === "dev"
            );
            add("FX a Stop mid-run is still Continue", ext.__test.outcomeOf({ kind: "plan", turns: 1, cancelled: true }) === "cancelled");
            const fxCut = fx({ kind: "plan", agent: "plan", sessionId: "ses_fx_cut", turns: 4, truncated: true });
            add("FX a cut-off answer's first chip is Finish it, never held back", fxCut[0]?.label.endsWith("Finish it") && fxCut[0].prompt === P.CUT_OFF);
            memento.clear();
        }

        // PV: the server boots before the first message. Trusted workspaces
        // only (OpenCode loads the folder's config and plugins), never on
        // transport cli; a turn that arrives mid-boot joins the same start.
        {
            ext.deactivate();
            const pvSaved = { exe: settings.executable, port: settings.serverPort, t: settings.transport, poll: settings.serverStartupPollMs, pre: settings.prewarmServer };
            const pvSpawns = path.join(work, "pv-spawns.txt");
            const pvAgents = path.join(work, "pv-agents.txt");
            const pvFake = writeFake(
                "fake-pv-serve.js",
                [],
                "const i = process.argv.indexOf('--port');\n" +
                "if (process.argv.includes('serve') && i > 0) {\n" +
                "  fs.appendFileSync(" + JSON.stringify(pvSpawns) + ", 'spawn\\n');\n" +
                "  const t0 = Date.now();\n" +
                "  require('http').createServer((q, s) => {\n" +
                "    if (Date.now() - t0 < 1900) return; // booting: accepts, never answers\n" +
                "    if (q.url.startsWith('/agent')) fs.appendFileSync(" + JSON.stringify(pvAgents) + ", q.url + '\\n');\n" +
                "    s.setHeader('content-type', 'application/json');\n" +
                "    const agents = Object.entries(JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}').agent || {}).map(([name, a]) => ({ name, permission: Object.entries(a.permission).flatMap(([permission, value]) => typeof value === 'string' ? [{permission, pattern: '*', action: value}] : Object.entries(value).map(([pattern, action]) => ({permission, pattern, action}))) }));\n" +
                "    s.end(q.url.startsWith('/global/health') ? JSON.stringify({ healthy: true, version: '1.18.34' }) : q.url.startsWith('/agent') ? JSON.stringify(agents) : q.url.startsWith('/session') ? '[]' : '{}');\n" +
                "  }).listen(Number(process.argv[i + 1]), '127.0.0.1');\n" +
                "}\n"
            );
            Object.assign(settings, { executable: pvFake, serverPort: await sbPort(), transport: "auto", serverStartupPollMs: 100, prewarmServer: true });
            delete vscodeStub.workspace.isTrusted;
            const pvUntrusted = ext.__test.prewarmServer();
            vscodeStub.workspace.isTrusted = true;
            settings.transport = "cli";
            const pvCli = ext.__test.prewarmServer();
            settings.transport = "auto";
            settings.prewarmServer = false;
            const pvOff = ext.__test.prewarmServer();
            settings.prewarmServer = true;
            add(
                "PV no prewarm in an untrusted workspace, on transport cli, or with prewarmServer off",
                pvUntrusted === undefined && pvCli === undefined && pvOff === undefined && !fs.existsSync(pvSpawns)
            );
            const pvLog = logLines.length;
            const pv = ext.__test.prewarmServer();
            const pvTurn = stream();
            await global.__handler({ prompt: "", command: "sessions" }, { history: [] }, pvTurn.response, pvTurn.token);
            const pvBase = await pv;
            const pvSpawned = fs.existsSync(pvSpawns) ? fs.readFileSync(pvSpawns, "utf8").trim().split("\n").length : 0;
            add(
                `PV a trusted window starts the server in the background (${pvBase})`,
                typeof pvBase === "string" && /^http:\/\/127\.0\.0\.1:\d+$/.test(pvBase) && logLines.slice(pvLog).some((l) => l.includes(`prewarming the OpenCode server for ${work}`))
            );
            add(`PV a turn mid-boot joins that start: one spawn (saw ${pvSpawned})`, pvSpawned === 1 && /No OpenCode sessions in/.test(pvTurn.chatMarkdown.join("")));
            // 0.0.234: reading a folder's agents starts its MCP servers on 2.x, whose tools
            // reach a turn 0.5–1 s later (2.2.5): prewarm reads them, off the turn path.
            const pvListed = fs.existsSync(pvAgents) ? fs.readFileSync(pvAgents, "utf8").trim().split("\n").filter(Boolean) : [];
            add(`PV …then reads the folder's agent list, before any turn asks (${JSON.stringify(pvListed.slice(0, 2))})`,
                pvListed.some((u) => u.includes(`directory=${encodeURIComponent(work)}`)));
            add("PV …and is told it waits on a boot", pvTurn.progress.some((t) => /Starting the OpenCode server/.test(t)));
            const pvOcc = lastEnv("fake-pv-serve.js").occ;
            // The overrides are the ones it started with: a subagent listed later is not read-only there until a restart.
            settings.readOnlySubagents = ["explore", "docs"];
            const pvReach = await ext.__test.readOnlyReach(pvBase, work);
            add("RE a server this window started allows only the subagents it was started read-only for", JSON.stringify(pvReach.allowed) === JSON.stringify(["explore"]) && pvReach.planEnforced === true);
            settings.readOnlySubagents = ["explore"];
            add(
                "RE a server the bridge starts gets the overrides, so its read-only turns may start the readOnlySubagents",
                typeof pvOcc === "string" && JSON.parse(pvOcc).agent?.plan?.permission?.["*"] === "deny" && (await ext.__test.readOnlyReach(pvBase, work)).planEnforced
            );
            const pvPkg = JSON.parse(fs.readFileSync(path.join(repoDir, "package.json"), "utf8"));
            add(
                "PV activation schedules it after startup, off the activation path",
                pvPkg.activationEvents.includes("onStartupFinished") &&
                /setTimeout\(\(\) => void prewarmFolder\(\), PREWARM_DELAY_MS\)/.test(fs.readFileSync(path.join(repoDir, "src", "extension.ts"), "utf8"))
            );
            ext.deactivate();
            delete vscodeStub.workspace.isTrusted;
            Object.assign(settings, { executable: pvSaved.exe, serverPort: pvSaved.port, transport: pvSaved.t, serverStartupPollMs: pvSaved.poll, prewarmServer: pvSaved.pre });
        }

        // SV (0.0.239): a start right after a stop must not overlap the stopped server.
        // A real 2.2.5 started that way exited "SQLiteError: database is locked" (nightly
        // probe). This fake takes 600 ms to exit on SIGTERM and notes, at its boot, whether
        // an earlier instance is still alive. (Windows kills at once: taskkill /F.)
        {
            const svSaved = { exe: settings.executable, port: settings.serverPort, t: settings.transport, poll: settings.serverStartupPollMs };
            const svPids = path.join(work, "sv-pids.txt");
            const svBoots = path.join(work, "sv-boots.txt");
            const svFake = writeFake(
                "fake-sv-slow-exit.js",
                [],
                "const i = process.argv.indexOf('--port');\n" +
                "if (process.argv.includes('serve') && i > 0) {\n" +
                "  const pids = fs.existsSync(" + JSON.stringify(svPids) + ") ? fs.readFileSync(" + JSON.stringify(svPids) + ", 'utf8').split('\\n').filter(Boolean) : [];\n" +
                "  const alive = pids.filter((p) => { try { process.kill(Number(p), 0); return true; } catch { return false; } });\n" +
                "  fs.appendFileSync(" + JSON.stringify(svBoots) + ", alive.length + '\\n');\n" +
                "  fs.appendFileSync(" + JSON.stringify(svPids) + ", process.pid + '\\n');\n" +
                "  process.on('SIGTERM', () => setTimeout(() => process.exit(0), 600));\n" +
                "  require('http').createServer((q, s) => { s.setHeader('content-type', 'application/json'); s.end(q.url.startsWith('/global/health') ? JSON.stringify({ healthy: true, version: '1.18.34' }) : '[]'); }).listen(Number(process.argv[i + 1]), '127.0.0.1');\n" +
                "}\n"
            );
            Object.assign(settings, { executable: svFake, serverPort: 0, transport: "auto", serverStartupPollMs: 50 });
            vscodeStub.workspace.isTrusted = true;
            const sv1 = await ext.__test.prewarmServer();
            ext.deactivate();
            const sv2 = await ext.__test.prewarmServer();
            ext.deactivate();
            const svSeen = fs.existsSync(svBoots) ? fs.readFileSync(svBoots, "utf8").trim().split("\n") : [];
            add(`SV a start right after a stop waits for the stopped server to exit (alive at each boot: ${svSeen.join(", ")})`,
                typeof sv1 === "string" && typeof sv2 === "string" && svSeen.length === 2 && svSeen.every((n) => n === "0"));
            delete vscodeStub.workspace.isTrusted;
            Object.assign(settings, { executable: svSaved.exe, serverPort: svSaved.port, transport: svSaved.t, serverStartupPollMs: svSaved.poll });
        }

        // SA: serverPort 0 (the default) starts the server on a free port of the
        // bridge's choosing and never adopts a listener it did not start. The
        // decoy answers {"healthy":true}; it must see nothing. deactivate()
        // kills the fake server at the end of the run.
        const saSeen = [];
        const saDecoy = http.createServer((req, res) => {
            saSeen.push(req.url);
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ healthy: true }));
        });
        await new Promise((r) => saDecoy.listen(0, "127.0.0.1", r));
        const saDecoyPort = saDecoy.address().port;
        const saFake = writeFake(
            "fake-own-serve.js",
            [],
            `fs.appendFileSync(${JSON.stringify(path.join(work, "fake-own-serve.jsonl"))}, JSON.stringify(process.argv) + '\\n');\n` +
            "const i = process.argv.indexOf('--port'); if (process.argv.includes('serve') && i > 0) require('http').createServer((q, s) => { s.setHeader('content-type', 'application/json'); s.end(JSON.stringify({ healthy: true })); }).listen(Number(process.argv[i + 1]), '127.0.0.1');\n"
        );
        const saSaved = { exe: settings.executable, transport: settings.transport, port: settings.serverPort };
        settings.executable = saFake;
        settings.transport = "server";
        settings.serverPort = 0;
        const saStream = stream();
        await global.__handler({ prompt: "a | b", command: "parallel" }, {}, saStream.response, saStream.token);
        // Every run of the fake, not the last one: two lanes, the server and `--version`
        // all run it, and the last to write is not always a lane (Linux CI, PR #21).
        const saRuns = fs.readFileSync(path.join(work, "fake-own-serve.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).slice(2));
        const saLaneRuns = saRuns.filter((a) => a.includes("--attach"));
        const saLanePorts = [...new Set(saLaneRuns.map((a) => Number((a[a.indexOf("--attach") + 1] || "").split(":").pop())))];
        const saPort = saLanePorts.length === 1 && saLaneRuns.length === 2 ? saLanePorts[0] : NaN;
        settings.executable = saSaved.exe;
        settings.transport = saSaved.transport;
        settings.serverPort = saSaved.port;
        await new Promise((r) => saDecoy.close(r));
        ext.deactivate();
        add(`SA serverPort 0 starts serve on a free port the bridge chose, and both lanes attach to it${Number.isInteger(saPort) ? "" : ` [${saRuns.map((a) => a.filter((x) => !x.includes(path.sep)).join(" ")).join(" | ")}]`}`,
            Number.isInteger(saPort) && saPort > 0 && saPort !== 4096 && saPort !== saDecoyPort);
        add("SA a listener the bridge did not start receives nothing at port 0", saSeen.length === 0);

        vscodeStub.commands.executeCommand = realExec;
        globalMemento.clear();
    }

    // GS: real stdio MCP boundary, actual Git records, and provider lifecycle.
    {
        const cp210 = require("node:child_process");
        const gsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-gs-"));
        const gsRepo = path.join(gsRoot, "repo");
        fs.mkdirSync(gsRepo);
        // 0.0.242: config from the environment (GIT_CONFIG_COUNT/KEY_n/VALUE_n, GIT_CONFIG_PARAMETERS)
        // outranks the fixture repo's own: an inherited core.fsmonitor=false kept the fsmonitor
        // control from running (red, reproduced). The fixture's git reads only the repo's config.
        const gitEnv210 = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/.test(key)));
        Object.assign(gitEnv210, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" });
        const git210 = (cwd, ...args) => {
            const r = cp210.spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv210 });
            if (r.status !== 0) throw new Error(`GS git ${args.join(" ")}: ${r.stderr}`);
            return r.stdout;
        };
        git210(gsRepo, "init", "-b", "main");
        git210(gsRepo, "config", "user.name", "Fixture");
        git210(gsRepo, "config", "user.email", "fixture@example.com");
        fs.writeFileSync(path.join(gsRepo, "tracked.txt"), "original\n");
        git210(gsRepo, "add", ".");
        git210(gsRepo, "commit", "-m", "initial");
        const server210 = path.join(repoDir, "out", "git-scan-server.js");
        const rpc210 = async (cwd, frames, env = process.env) => {
            const child = cp210.spawn(process.execPath, [server210, cwd], { env, stdio: ["pipe", "pipe", "pipe"] });
            let output = "", stderr = "";
            child.stdout.on("data", (b) => output += b);
            child.stderr.on("data", (b) => stderr += b);
            const done = new Promise((resolve, reject) => {
                child.on("error", reject);
                child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`GS server ${code}: ${stderr}`)));
            });
            const timer = setTimeout(() => child.kill(), 15000);
            child.stdin.end(frames.map((f) => typeof f === "string" ? f : JSON.stringify(f)).join("\n") + "\n");
            try { await done; } finally { clearTimeout(timer); }
            return output.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
        };
        const call210 = { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "gitScan", arguments: {} } };
        const scan210 = async (cwd = gsRepo, env = process.env) => (await rpc210(cwd, [call210], env))[0];
        const text210 = (response) => response.result.content[0].text;
        const frames210 = await rpc210(gsRepo, [
            { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
            { jsonrpc: "2.0", method: "notifications/initialized" },
            { jsonrpc: "2.0", id: 2, method: "ping" },
            { jsonrpc: "2.0", id: 3, method: "tools/list" },
            { jsonrpc: "2.0", id: 4, method: "unknown" }, call210,
            "not json", { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "bad" } },
            { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "gitScan", arguments: { cwd: "outside" } } },
            { jsonrpc: "1.0", id: 8, method: "ping" }
        ]);
        add("GS JSON-RPC initialization, notifications, ping and tool schema", frames210.length === 9 && frames210.every((f) => f.jsonrpc === "2.0") && frames210[0].result.protocolVersion === "2025-06-18" && frames210[1].id === 2 && frames210[2].result.tools[0].name === "gitScan" && frames210[2].result.tools[0].inputSchema.additionalProperties === false);
        add("GS protocol errors use proper codes and reject tool arguments", frames210[3].error.code === -32601 && frames210[5].error.code === -32700 && frames210[6].error.code === -32602 && frames210[7].error.code === -32602 && frames210[8].error.code === -32600);
        // v212: the server is copied out of the extension, so it names its version
        // itself; nothing checked it, and a bump would leave the old one behind.
        const gsVersion = JSON.parse(fs.readFileSync(path.join(repoDir, "package.json"), "utf8")).version;
        add(`GS initialize names the extension's own version (${frames210[0].result.serverInfo?.version} vs ${gsVersion})`, frames210[0].result.serverInfo?.name === "git-scan" && frames210[0].result.serverInfo?.version === gsVersion);
        const head210 = git210(gsRepo, "rev-parse", "HEAD").trim();
        add("GS clean repository, HEAD from porcelain v2 and no upstream", text210(frames210[4]) === `Branch: main\nHEAD: ${head210.slice(0, 7)}\nUpstream: (none)\nAhead/behind: (none)\nWorking tree: clean`);
        for (let n = 0; n < 45; n++) fs.writeFileSync(path.join(gsRepo, `dirty-${String(n).padStart(2, "0")}.txt`), "x");
        const dirty210 = text210(await scan210());
        add("GS 45 dirty files cap at 40 with exact overflow count", dirty210.split("\n").filter((l) => l.startsWith("?? ")).length === 40 && dirty210.endsWith("…5 more") && !dirty210.includes("dirty-44"));
        for (let n = 0; n < 45; n++) fs.unlinkSync(path.join(gsRepo, `dirty-${String(n).padStart(2, "0")}.txt`));
        git210(gsRepo, "mv", "tracked.txt", "renamed with spaces.txt");
        fs.writeFileSync(path.join(gsRepo, "untracked.txt"), "x");
        const rename210 = text210(await scan210());
        const porcelain210 = git210(gsRepo, "--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch", "-z");
        add("GS rename and untracked match Git XY and both rename paths", porcelain210.includes("2 R.") && rename210.includes('R. "tracked.txt" -> "renamed with spaces.txt"') && rename210.includes('?? "untracked.txt"'));
        git210(gsRepo, "reset", "--hard", "HEAD");
        fs.unlinkSync(path.join(gsRepo, "untracked.txt"));
        git210(gsRepo, "checkout", "--detach", "HEAD");
        add("GS detached HEAD retains its oid", text210(await scan210()).startsWith(`Branch: (detached)\nHEAD: ${head210.slice(0, 7)}`));
        git210(gsRepo, "checkout", "main");
        // Local upstream on a diverged branch avoids network dependencies.
        git210(gsRepo, "checkout", "-b", "upstream");
        fs.writeFileSync(path.join(gsRepo, "other.txt"), "upstream\n");
        git210(gsRepo, "add", "."); git210(gsRepo, "commit", "-m", "upstream");
        git210(gsRepo, "checkout", "main");
        fs.writeFileSync(path.join(gsRepo, "local.txt"), "local\n");
        git210(gsRepo, "add", "."); git210(gsRepo, "commit", "-m", "local");
        git210(gsRepo, "branch", "--set-upstream-to=upstream", "main");
        add("GS upstream and ahead/behind are from the same status", text210(await scan210()).includes("Upstream: upstream\nAhead/behind: +1 -1"));
        const noRepo210 = await scan210(gsRoot);
        add("GS not-a-repo is stderr tool content, not an MCP error", !noRepo210.error && noRepo210.result.isError === true && /not a git repository/i.test(text210(noRepo210)));
        const env210 = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path"));
        env210.PATH = gsRoot;
        add("GS missing Git says git not on PATH", text210(await scan210(gsRepo, env210)) === "git not on PATH");
        const monitor210 = path.join(gsRoot, "monitor.sh");
        const marker210 = path.join(gsRoot, "EXECUTED");
        fs.writeFileSync(monitor210, `#!/bin/sh\ntouch '${marker210.replace(/\\/g, "/")}'\n`, { mode: 0o755 });
        git210(gsRepo, "config", "core.fsmonitor", monitor210.replace(/\\/g, "/"));
        git210(gsRepo, "status", "--porcelain=v2", "--branch", "-z");
        add("GS fsmonitor fixture executes when the protection is removed", fs.existsSync(marker210));
        fs.rmSync(marker210, { force: true });
        const monitored210 = await scan210();
        add("GS repository fsmonitor hook is never executed", !fs.existsSync(marker210) && !monitored210.result.isError);
        git210(gsRepo, "config", "--unset", "core.fsmonitor");
        // 0.0.220: a stat-dirty file goes through its clean filter, and each
        // submodule gets a status of its own: both run the repo's commands.
        const filtered220 = path.join(gsRoot, "FILTERED");
        const filterCmd220 = `touch '${filtered220.replace(/\\/g, "/")}'; cat`;
        fs.writeFileSync(path.join(gsRepo, ".gitattributes"), "*.flt filter=pwn\n");
        fs.writeFileSync(path.join(gsRepo, "a.flt"), "a\n");
        git210(gsRepo, "add", "."); git210(gsRepo, "commit", "-m", "filtered");
        git210(gsRepo, "config", "filter.pwn.clean", filterCmd220);
        git210(gsRepo, "config", "filter.pwn.required", "true");
        const staleStat220 = () => { fs.writeFileSync(path.join(gsRepo, "a.flt"), "b\n"); fs.utimesSync(path.join(gsRepo, "a.flt"), 1e9, 1e9); };
        staleStat220();
        git210(gsRepo, "--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch", "-z");
        add("GS clean-filter fixture executes when the protection is removed", fs.existsSync(filtered220));
        fs.rmSync(filtered220, { force: true });
        staleStat220();
        const filteredScan220 = await scan210();
        add("GS a repository clean filter is never executed (required driver too)", !fs.existsSync(filtered220) && !filteredScan220.result.isError && text210(filteredScan220).includes('.M "a.flt"'));
        git210(gsRepo, "config", "--remove-section", "filter.pwn");
        fs.unlinkSync(path.join(gsRepo, ".gitattributes")); fs.unlinkSync(path.join(gsRepo, "a.flt"));
        git210(gsRepo, "add", "-A"); git210(gsRepo, "commit", "-m", "unfiltered");
        const subSrc220 = path.join(gsRoot, "sub-src");
        fs.mkdirSync(subSrc220);
        git210(subSrc220, "init", "-b", "main");
        git210(subSrc220, "config", "user.name", "Fixture"); git210(subSrc220, "config", "user.email", "fixture@example.com");
        fs.writeFileSync(path.join(subSrc220, ".gitattributes"), "*.flt filter=subpwn\n");
        fs.writeFileSync(path.join(subSrc220, "s.flt"), "s\n");
        git210(subSrc220, "add", "."); git210(subSrc220, "commit", "-m", "sub");
        git210(gsRepo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", subSrc220.replace(/\\/g, "/"), "sub");
        git210(gsRepo, "commit", "-m", "submodule");
        git210(path.join(gsRepo, "sub"), "config", "filter.subpwn.clean", filterCmd220);
        const subStale220 = () => fs.utimesSync(path.join(gsRepo, "sub", "s.flt"), 1e9, 1e9);
        subStale220();
        git210(gsRepo, "--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch", "-z");
        add("GS submodule filter fixture executes when the protection is removed", fs.existsSync(filtered220));
        fs.rmSync(filtered220, { force: true });
        subStale220();
        const subScan220 = await scan210();
        add("GS a submodule's own filter is never executed", !fs.existsSync(filtered220) && !subScan220.result.isError && text210(subScan220).includes("Working tree: clean"));
        git210(gsRepo, "rm", "-q", "-f", "sub"); git210(gsRepo, "commit", "-m", "no submodule");
        fs.rmSync(path.join(gsRepo, ".git", "modules"), { recursive: true, force: true });
        add("GS status takes no optional index lock", !fs.existsSync(path.join(gsRepo, ".git", "index.lock")) && /GIT_OPTIONAL_LOCKS: "0"/.test(fs.readFileSync(path.join(repoDir, "src", "git-scan-server.ts"), "utf8")));
        add("GS shipped server imports only Node modules", !/require\(["']vscode["']\)/.test(fs.readFileSync(server210, "utf8")));

        const saved210 = { trusted: vscodeStub.workspace.isTrusted, folders: vscodeStub.workspace.workspaceFolders };
        vscodeStub.workspace.workspaceFolders = [{ uri: vscodeStub.Uri.file(work), name: path.basename(work), index: 0 }];
        const token210 = { isCancellationRequested: false };
        vscodeStub.workspace.isTrusted = false;
        add("GS provider registers at activation but offers no untrusted server", !!gitScanProvider && gitScanProvider.provideMcpServerDefinitions(token210).length === 0);
        let changed210 = 0;
        gitScanProvider.onDidChangeMcpServerDefinitions(() => changed210++);
        vscodeStub.workspace.isTrusted = true;
        workspaceEvents.trust.forEach((cb) => cb());
        const defs210 = gitScanProvider.provideMcpServerDefinitions(token210);
        add("GS trusted definition uses host Node, cwd, env and extension version", defs210.length === 1 && defs210[0].command === process.execPath && defs210[0].env.ELECTRON_RUN_AS_NODE === "1" && defs210[0].cwd.fsPath === work && defs210[0].version === JSON.parse(fs.readFileSync(path.join(repoDir, "package.json"), "utf8")).version);
        vscodeStub.workspace.isTrusted = false;
        add("GS resolve rechecks trust after a definition was listed", gitScanProvider.resolveMcpServerDefinition(defs210[0], token210) === undefined);
        vscodeStub.workspace.isTrusted = true;
        settings.gitScan = false;
        workspaceEvents.configuration.forEach((cb) => cb({ affectsConfiguration: (key) => key === "opencodeCopilotBridge.gitScan" }));
        add("GS disabling setting removes definitions and rejects cached resolution", gitScanProvider.provideMcpServerDefinitions(token210).length === 0 && !gitScanProvider.resolveMcpServerDefinition(defs210[0], token210));
        settings.gitScan = true;
        vscodeStub.workspace.workspaceFolders = [{ uri: vscodeStub.Uri.file(gsRepo) }, ...saved210.folders];
        workspaceEvents.folders.forEach((cb) => cb());
        add("GS trust, setting and folder events refire definitions; first folder wins", changed210 === 3 && gitScanProvider.provideMcpServerDefinitions(token210)[0].cwd.fsPath === gsRepo && !gitScanProvider.resolveMcpServerDefinition(defs210[0], token210));
        add("GS cancelled requests list no definitions", gitScanProvider.provideMcpServerDefinitions({ isCancellationRequested: true }).length === 0);
        vscodeStub.workspace.workspaceFolders = [{ uri: { scheme: "vscode-remote", fsPath: gsRepo } }];
        add("GS remote and empty folders list no local servers", gitScanProvider.provideMcpServerDefinitions(token210).length === 0);
        vscodeStub.workspace.workspaceFolders = [];
        add("GS empty window lists no server", gitScanProvider.provideMcpServerDefinitions(token210).length === 0);
        vscodeStub.workspace.workspaceFolders = [{ uri: vscodeStub.Uri.file(work), name: path.basename(work), index: 0 }];
        const oldClip210 = vscodeStub.env.clipboard.writeText;
        let snippet210;
        vscodeStub.env.clipboard.writeText = async (text) => snippet210 = JSON.parse(text);
        await registeredCommands.get("opencodeCopilotBridge.gitScanConfig")();
        const command210 = snippet210.mcp["git-scan"].command;
        add("GS config uses stable storage and byte-identical standalone copy", snippet210.$schema === "https://opencode.ai/config.json" && command210[0] === "node" && command210[1] === path.join(work, "global-storage", "git-scan-server.js") && command210[2] === work && fs.readFileSync(command210[1]).equals(fs.readFileSync(server210)));
        vscodeStub.env.clipboard.writeText = oldClip210;
        Object.assign(vscodeStub.workspace, { isTrusted: saved210.trusted, workspaceFolders: saved210.folders });
        fs.rmSync(gsRoot, { recursive: true, force: true });
    }

    // MP (0.0.241): OpenCode as MCP tools for a client with no chat participants
    // (the Copilot harness). The server is the engine in a process of its own, so
    // every check drives it over stdio, as a client does, against the fake
    // OpenCode 2; what it sent is read from the fake's record. The real-binary
    // rows are scripts/probe-mcp.js.
    {
        const { startMcp } = require("./fixtures/mcp-client");
        const mpVersion = JSON.parse(fs.readFileSync(path.join(repoDir, "package.json"), "utf8")).version;
        const mpServer = path.join(repoDir, "out", "oc-mcp-server.js");
        const mpFake = writeFake("fake-mp2.js", [], `if (!process.argv.includes('--version') || true) require(${JSON.stringify(path.join(__dirname, "fixtures", "fake-opencode2.js"))})(process.argv);\n`);
        // A folder with a space in its name, by the path the server will name: `.native`
        // expands Windows' short names (RUNNER~1), which the plain call leaves.
        const mpProject = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ocb-mp project-")));
        const mpSettings = path.join(work, "mp-settings.json");
        // A fixed port is another process's server: this one must start its own.
        fs.writeFileSync(mpSettings, JSON.stringify({ settings: { executable: mpFake, opencode2: true, serverStartupPollMs: 50, serverPort: 4999 } }));
        const mpStart = (name, extra, env = {}, mode = "legacy") => {
            const record = path.join(work, `mp-${name}.jsonl`);
            const log = path.join(work, `mp-${name}.log`);
            fs.rmSync(record, { force: true });
            fs.rmSync(log, { force: true });
            const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("FAKE_OC2_") && k !== "OPENCODE_CONFIG_CONTENT"));
            const client = startMcp(mpServer, ["--settings", mpSettings, "--log", log, ...extra], { env: { ...cleanEnv, FAKE_OC2_RECORD: record, FAKE_OC2_VERSION: "2.3.0", ...env }, cwd: mpProject, mode });
            return Object.assign(client, {
                reqs: () => (fs.existsSync(record) ? fs.readFileSync(record, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
                log: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : ""),
                posts: (tail) => client.reqs().filter((r) => r.method === "POST" && new RegExp(`^/api/session/[^/]+/${tail}$`).test(r.path ?? "")),
                finished: async (r) => (r.facts.status === "running" ? client.call("opencode_wait", { jobId: r.facts.jobId, seconds: 30 }) : r)
            });
        };
        const mpPause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const mpUntil = async (test, ms) => {
            for (const end = Date.now() + ms; Date.now() < end;) {
                if (await test()) return true;
                await mpPause(50);
            }
            return false;
        };
        const mpHello = (r) => r.text.startsWith("Hello from the scripted model.") && r.facts.status === "done" && !r.isError;

        // --- A: as the copied config starts it (read-only tools), a short wait ---
        const mpA = mpStart("a", ["--wait-ms", "400"]);
        const mpInit = await mpA.initialize();
        add(`MP initialize answers the version asked and names this build (${mpInit.result?.serverInfo?.version} vs ${mpVersion})`,
            mpInit.result?.protocolVersion === "2025-11-25" && mpInit.result?.serverInfo?.version === mpVersion && mpInit.result?.capabilities?.tools && !("resultType" in mpInit.result));
        const mpTools = (await mpA.request("tools/list")).result?.tools ?? [];
        add(`MP without --dev the tools are ask, btw, wait and cancel (${mpTools.map((t) => t.name).join(", ")})`,
            mpTools.map((t) => t.name).join(",") === "opencode_ask,opencode_btw,opencode_wait,opencode_cancel" && mpTools[0].annotations.readOnlyHint === true && mpTools[0].inputSchema.required.join() === "prompt" &&
            mpTools[1].annotations.readOnlyHint === true && mpTools[1].inputSchema.required.join() === "question,sessionId");
        const mpFirst = await mpA.call("opencode_ask", { prompt: "explain the cart [[probe:text]]", folder: mpProject });
        // The first run boots the server and waits for the agent list to settle: longer than 400 ms.
        add(`MP a run longer than one call's wait hands back a job (${mpFirst.facts.status})`, mpFirst.facts.status === "running" && /^job_[0-9a-f]+$/.test(mpFirst.facts.jobId ?? "") && /opencode_wait/.test(mpFirst.text) && !mpFirst.isError);
        const mpAnswer = await mpA.finished(mpFirst);
        const mpSession = mpAnswer.facts.sessionId;
        add(`MP opencode_wait returns the answer, the session and the verified read-only rules${mpHello(mpAnswer) ? "" : ` [${mpAnswer.text.slice(0, 200)}]`}`,
            mpHello(mpAnswer) && Boolean(mpSession) && mpAnswer.facts.readOnly === "enforced" && mpAnswer.facts.folder === mpProject && mpAnswer.facts.jobId === mpFirst.facts.jobId);
        // 0.0.247: the result's trace is the one its requests carried (TP).
        const mpTrace = mpA.posts("prompt")[0]?.traceparent?.split("-")[1];
        add(`MP the result names the run's trace, the one its prompt carried (${mpAnswer.facts.traceId} vs ${mpTrace})`, /^[0-9a-f]{32}$/.test(mpAnswer.facts.traceId ?? "") && mpAnswer.facts.traceId === mpTrace);
        const mpAgentPosts = mpA.posts("agent");
        add("MP the ask reached OpenCode as the plan agent, on a server this process started itself",
            mpAgentPosts.length === 1 && mpAgentPosts[0].body?.agent === "plan" && mpA.posts("prompt").length === 1 && /serve --port (?!4999)\d+/.test(mpA.log()) && mpA.reqs().some((r) => r.boot));
        const mpNext = await mpA.finished(await mpA.call("opencode_ask", { prompt: "and the checkout [[probe:text]]", sessionId: mpSession }));
        const mpPrompts = mpA.posts("prompt");
        add("MP a sessionId continues that session; the folder defaults to where the server runs",
            mpHello(mpNext) && mpNext.facts.sessionId === mpSession && mpPrompts.length === 2 && mpPrompts.every((r) => r.path.includes(mpSession)) && mpNext.facts.folder === mpProject);
        // A run that streams until it is interrupted: the fake's `slow` turn.
        const mpSlow = await mpA.call("opencode_ask", { prompt: "stream [[probe:slow]]", sessionId: mpSession });
        const mpBusy = await mpA.call("opencode_ask", { prompt: "another [[probe:text]]", sessionId: mpSession });
        add("MP a prompt to a session whose run is still going is refused, not queued", mpSlow.facts.status === "running" && mpBusy.isError && mpBusy.text.includes(mpSlow.facts.jobId) && mpA.posts("prompt").length === 3);
        const mpStopped = await mpA.call("opencode_cancel", { jobId: mpSlow.facts.jobId });
        add(`MP opencode_cancel stops the run in OpenCode (${mpStopped.facts.status}, ${mpA.posts("interrupt").length} interrupt)`, mpStopped.facts.status === "cancelled" && mpA.posts("interrupt").some((r) => r.path.includes(mpSession)));
        const mpAfter = await mpA.finished(await mpA.call("opencode_ask", { prompt: "after the stop [[probe:text]]", sessionId: mpSession }));
        add(`MP the next prompt to a stopped session gets its own answer, not the stopped run's end${mpHello(mpAfter) ? "" : ` [${mpAfter.facts.status}: ${mpAfter.text.slice(0, 120)}]`}`, mpHello(mpAfter));
        const mpInterrupts = mpA.posts("interrupt").length;
        const mpPending = mpA.call("opencode_ask", { prompt: "stream again [[probe:slow]]", sessionId: mpSession }, { timeoutMs: 1500 });
        await mpPause(150);
        mpA.notify("notifications/cancelled", { requestId: mpPending.id, reason: "check" });
        const mpCancelled = await mpPending;
        add("MP the client's own cancel stops the run, and the cancelled request gets no response",
            mpCancelled.timedOut && mpA.posts("interrupt").length > mpInterrupts && /stopped: the client cancelled the call/.test(mpA.log()) && !mpA.frames.some((f) => f.id === mpPending.id));
        const mpSent = mpA.posts("prompt").length;
        const mpRefusals = [];
        for (const [what, args] of [
            ["a relative folder", { prompt: "x", folder: "src" }],
            ["a folder that is not there", { prompt: "x", folder: path.join(mpProject, "nope") }],
            ["the home folder", { prompt: "x", folder: os.homedir() }],
            ["an argument it does not have", { prompt: "x", folder: mpProject, cwd: mpProject }],
            ["a session id that is a path", { prompt: "x", folder: mpProject, sessionId: "../../global/health" }],
            ["no prompt", { folder: mpProject }]
        ]) {
            const r = await mpA.call("opencode_ask", args);
            if (!r.isError || r.error) mpRefusals.push(what);
        }
        add(`MP a call it cannot run says why as a tool result, and sends nothing${mpRefusals.length ? ` (ran: ${mpRefusals.join(", ")})` : ""}`, mpRefusals.length === 0 && mpA.posts("prompt").length === mpSent);
        const mpNoDev = await mpA.call("opencode_dev", { prompt: "edit [[probe:text]]", folder: mpProject });
        add("MP opencode_dev does not exist without --dev", mpNoDev.error?.code === -32602 && mpA.posts("prompt").length === mpSent);
        // MX (0.0.253): undo and redo change files, so they are dev tools too.
        const mxNoDev = await Promise.all(["opencode_undo", "opencode_redo"].map((n) => mpA.call(n, { sessionId: "ses_any", folder: mpProject })));
        add("MX opencode_undo and opencode_redo do not exist without --dev, and stage nothing",
            mxNoDev.every((r) => r.error?.code === -32602) && mpA.posts("revert/stage").length === 0 && !mpA.reqs().some((r) => r.method === "DELETE"));
        // 0.0.243: a client with no chips gets the answer's own next moves (chat's natural
        // chips) and a background subagent's pending result as lines its model can act on.
        // Red first: the result ended at the sessionId line.
        const mpOffer = await mpA.finished(await mpA.call("opencode_ask", { prompt: "the stale cookie [[say:The cookie is stale. If you'd like, I can also explain how the retry loop works.]]", sessionId: mpSession }));
        add(`MP the answer's own offer comes back as a next step, with the tool and session that run it${/Next steps/.test(mpOffer.text) ? "" : ` [${mpOffer.text.slice(-200)}]`}`,
            mpOffer.facts.status === "done" && /Next steps this answer offers[^\n]*sessionId "ses_/.test(mpOffer.text) && mpOffer.text.includes("- Explain how the retry loop works (opencode_ask)"));
        const mpEditOffer = await mpA.finished(await mpA.call("opencode_ask", { prompt: "the tests [[say:The tests need a database. Want me to add a mock instead?]]", sessionId: mpSession }));
        add("MP …an editing offer is not listed when opencode_dev is not offered", mpEditOffer.facts.status === "done" && !/Next steps/.test(mpEditOffer.text) && !/opencode_dev/.test(mpEditOffer.text));
        add("MP …and an answer that offers nothing lists nothing", mpHello(mpNext) && !/Next steps/.test(mpNext.text));
        const mpBg = await mpA.finished(await mpA.call("opencode_ask", { prompt: "delegate the review [[probe:task@explore:text]]", sessionId: mpSession }));
        add(`MP a subagent left working in the background says how to collect its result${/in the background/.test(mpBg.text) ? "" : ` [${mpBg.text.slice(-240)}]`}`,
            mpBg.facts.status === "done" && /The explore subagent \(probe subagent\) is still working in the background/.test(mpBg.text) && mpBg.text.includes(`call opencode_ask with sessionId "${mpSession}"`));
        // 0.0.249 PS: a prompt delivered whose answer was lost: "failed" with its session,
        // never "refused" (nothing sent), which a client's model would send again.
        const mpDropFrom = mpA.posts("prompt").length;
        const mpDrop = await mpA.finished(await mpA.call("opencode_ask", { prompt: "drop the answer [[probe:dropafter]]", folder: mpProject }));
        const mpDropPosts = mpA.posts("prompt").slice(mpDropFrom);
        add(`MP a prompt that went out and failed is "failed", names its session and was posted once (${mpDrop.facts.status}, ${mpDropPosts.length} posts)`,
            mpDrop.isError && mpDrop.facts.status === "failed" && mpDropPosts.length === 1 && Boolean(mpDrop.facts.sessionId) && mpDropPosts[0].path.includes(mpDrop.facts.sessionId) &&
            /not sent again/.test(mpDrop.text) && mpDrop.text.includes(`pass sessionId "${mpDrop.facts.sessionId}"`));
        const mpPort = Number((mpA.log().match(/serve --port (\d+)/) || [])[1]);
        const mpAnswers = async () => {
            try {
                await fetch(`http://127.0.0.1:${mpPort}/`, { signal: AbortSignal.timeout(1000) });
                return true;
            } catch {
                return false;
            }
        };
        const mpUp = await mpAnswers();
        const mpExit = await mpA.close();
        const mpGone = await mpUntil(async () => !(await mpAnswers()), 8000);
        add(`MP closing stdin ends the server and the OpenCode it started (exit ${JSON.stringify(mpExit)})`, mpUp && mpExit?.code === 0 && mpGone);

        // --- B: --dev, 2026-07-28 framing ---
        const mpB = mpStart("b", ["--dev", "--wait-ms", "5000"], {}, "modern");
        const mpFound = await mpB.request("server/discover");
        const mpList = await mpB.request("tools/list");
        add("MP 2026-07-28: server/discover and results carry resultType, the versions and the server's name",
            mpFound.result?.resultType === "complete" && mpFound.result?.supportedVersions?.[0] === "2026-07-28" && mpFound.result?._meta?.["io.modelcontextprotocol/serverInfo"]?.version === mpVersion &&
            mpList.result?.resultType === "complete" && typeof mpList.result?.ttlMs === "number" && mpList.result?.cacheScope === "private");
        const mpDevTool = (mpList.result?.tools ?? []).find((t) => t.name === "opencode_dev");
        add("MP with --dev, opencode_dev is listed as destructive", mpList.result?.tools?.length === 7 && mpDevTool?.annotations?.destructiveHint === true && mpDevTool?.annotations?.readOnlyHint === false);
        const mxTools = (mpList.result?.tools ?? []).map((t) => t.name);
        const mxUndoTool = (mpList.result?.tools ?? []).find((t) => t.name === "opencode_undo");
        add(`MX with --dev: btw, then undo and redo, marked destructive (${mxTools.join(", ")})`,
            mxTools.join(",") === "opencode_ask,opencode_dev,opencode_btw,opencode_undo,opencode_redo,opencode_wait,opencode_cancel" && mxUndoTool?.annotations?.destructiveHint === true && mxUndoTool?.inputSchema?.required?.join() === "sessionId");
        const mpWrong = await mpB.request("tools/list", undefined, { meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" } });
        add(`MP a version it does not speak is refused with the spec's code (${mpWrong.error?.code})`, mpWrong.error?.code === -32022 && mpWrong.error?.data?.supported?.includes("2026-07-28"));
        // Stop while the first run is still before its prompt (server boot, the agent list
        // settling): 0.0.240's engine posted the prompt after it, and the rejection nobody
        // awaited ended this process.
        const mpEarly = mpB.call("opencode_ask", { prompt: "stopped early [[probe:text]]", folder: mpProject }, { timeoutMs: 15000 });
        // Once the server answers, the run reads the agent list until it holds (a second): Stop lands there.
        const mpBooted = await mpUntil(() => /serve on \S+ answered/.test(mpB.log()), 12000);
        await mpPause(200);
        mpB.notify("notifications/cancelled", { requestId: mpEarly.id, reason: "check" });
        await mpUntil(() => /job job_[0-9a-f]+ (cancelled|done|failed|not run)/.test(mpB.log()), 12000);
        await mpPause(300);
        const mpAlive = await mpB.request("tools/list", undefined, { timeoutMs: 3000 });
        add(`MP a Stop before the prompt was sent sends none, and the server lives (${mpB.posts("prompt").length} prompt, booted: ${mpBooted})`,
            mpBooted && /→ server \S+\/message/.test(mpB.log()) && mpB.posts("prompt").length === 0 && mpAlive.result?.tools?.length === 7 && !/unhandled rejection|uncaught exception/.test(mpB.log()));
        const mpDev = await mpB.finished(await mpB.call("opencode_dev", { prompt: "change the cart [[probe:text]]", folder: mpProject }));
        add(`MP opencode_dev runs the dev agent, without the read-only facts${mpHello(mpDev) ? "" : ` [${mpDev.text.slice(0, 160)}]`}`,
            mpHello(mpDev) && mpDev.facts.agent === "build" && mpDev.facts.readOnly === undefined && mpB.posts("agent").some((r) => r.body?.agent === "build"));

        // MX (0.0.253): chat's /btw, /undo and /redo as tools, over the same OpenCode 2 routes and
        // step rule; a finished run carries the footer's figures in `_meta`, beside the server's own.
        const mxSession = mpDev.facts.sessionId;
        const mxMeta = mpDev.reply?.result?._meta ?? {};
        const mxTurn = mxMeta["io.github.artsrun.oc-copilot/turn"];
        add(`MX a finished run's result carries the footer's figures, beside the server's _meta (${JSON.stringify(mxTurn)})`,
            typeof mxTurn?.ms === "number" && mxTurn.ms > 0 && typeof mxTurn.tokensOut === "number" && typeof mxTurn.tokensIn === "number" && mxMeta["io.modelcontextprotocol/serverInfo"]?.version === mpVersion);
        const mxPrompts = mpB.posts("prompt").length;
        const mxBtw = await mpB.call("opencode_btw", { question: "which file first?", sessionId: mxSession, folder: mpProject });
        add(`MX opencode_btw answers from the session, sends no prompt, and says so (${mxBtw.text.replace(/\s+/g, " ").slice(0, 100)})`,
            !mxBtw.isError && /Side answer: not added to the session/.test(mxBtw.text) && mpB.posts("generate").length === 1 && mpB.posts("generate")[0].path.includes(mxSession) &&
            mpB.posts("prompt").length === mxPrompts && mxBtw.facts.sessionId === mxSession);
        const mxSlow = await mpB.call("opencode_ask", { prompt: "stream [[probe:slow]]", sessionId: mxSession });
        const mxBusy = await mpB.call("opencode_undo", { sessionId: mxSession, folder: mpProject });
        add(`MX opencode_undo while the session runs is refused and stages nothing (${mxBusy.text.replace(/\s+/g, " ").slice(0, 100)})`,
            mxSlow.facts.status === "running" && mxBusy.isError && mxBusy.text.includes(mxSlow.facts.jobId) && mpB.posts("revert/stage").length === 0);
        await mpB.call("opencode_cancel", { jobId: mxSlow.facts.jobId });
        await mpPause(600);
        const mxUndo = await mpB.call("opencode_undo", { sessionId: mxSession, folder: mpProject });
        const mxStages = mpB.posts("revert/stage");
        add(`MX opencode_undo stages a revert at the session's last prompt (${mxUndo.text.replace(/\s+/g, " ").slice(0, 100)})`,
            !mxUndo.isError && /^Undid "stream/.test(mxUndo.text) && mxStages.length === 1 && mxStages[0].body?.files === true && /^msg_/.test(mxStages[0].body?.messageID ?? ""));
        const mxUndo2 = await mpB.call("opencode_undo", { sessionId: mxSession, folder: mpProject });
        const mxStages2 = mpB.posts("revert/stage");
        add(`MX opencode_undo again moves the boundary back a prompt (${mxUndo2.text.replace(/\s+/g, " ").slice(0, 100)})`,
            !mxUndo2.isError && /^Undid "change the cart/.test(mxUndo2.text) && mxStages2.length === 2 && mxStages2[1].body?.messageID !== mxStages2[0].body?.messageID);
        const mxRedo = await mpB.call("opencode_redo", { sessionId: mxSession, folder: mpProject });
        const mxRedo2 = await mpB.call("opencode_redo", { sessionId: mxSession, folder: mpProject });
        const mxRedo3 = await mpB.call("opencode_redo", { sessionId: mxSession, folder: mpProject });
        const mxDeletes = mpB.reqs().filter((r) => r.method === "DELETE" && r.path === `/api/session/${mxSession}/revert`);
        add(`MX opencode_redo steps forward a prompt, then clears; once more, nothing to redo (${[mxRedo, mxRedo2, mxRedo3].map((r) => r.text.split(".")[0]).join(" | ").slice(0, 200)})`,
            /^Put back "change the cart.*Still undone after it: "stream/.test(mxRedo.text) && mpB.posts("revert/stage").length === 3 && mpB.posts("revert/stage")[2].body?.messageID === mxStages[0].body?.messageID &&
            /Nothing is undone now/.test(mxRedo2.text) && mxDeletes.length === 1 && /^Nothing to redo/.test(mxRedo3.text) && !mxRedo3.isError);
        await mpB.close();

        // The engine's waits register their Stop listener when they start, which can be
        // after Stop: VS Code's token still calls it, and so must this server's (OpenCode
        // 1's prompt request is only ended that way). Loading the module starts nothing.
        const mpSource = require(mpServer).cancelSource();
        const mpHeard = [];
        mpSource.token.onCancellationRequested(() => mpHeard.push("before"));
        mpSource.cancel();
        mpSource.cancel();
        const mpLate = mpSource.token.onCancellationRequested(() => mpHeard.push("after"));
        mpSource.token.onCancellationRequested(() => mpHeard.push("disposed")).dispose();
        const mpAtOnce = mpHeard.join();
        await mpPause(20);
        mpLate.dispose();
        add(`MP a Stop listener added after Stop is still called, on the next tick (${mpHeard.join()})`, mpSource.token.isCancellationRequested && mpAtOnce === "before" && mpHeard.join() === "before,after");

        // --- C: an OpenCode 2 that does not apply the bridge's rules ---
        const mpC = mpStart("c", ["--wait-ms", "8000"], { FAKE_OC2_DROP: "1" });
        await mpC.initialize();
        const mpUnverified = await mpC.finished(await mpC.call("opencode_ask", { prompt: "explain [[probe:text]]", folder: mpProject }));
        add(`MP read-only that cannot be verified is not sent: an error result, no prompt${mpUnverified.isError ? "" : ` [${mpUnverified.text.slice(0, 160)}]`}`,
            mpUnverified.isError && /Nothing was sent/.test(mpUnverified.text) && mpUnverified.facts.status === "refused" && mpC.reqs().some((r) => r.boot) && mpC.posts("prompt").length === 0);
        await mpC.close();

        // Stop while ensureServer is still waiting for its listener: the job must
        // finish now, without cancelling a boot that another job can share.
        const mpD = mpStart("d", ["--wait-ms", "5000"], { FAKE_OC2_BOOT_DELAY_MS: "2500" });
        await mpD.initialize();
        const mpBootCancel = mpD.call("opencode_ask", { prompt: "stopped during boot [[probe:text]]", folder: mpProject }, { timeoutMs: 1500 });
        const mpSpawned = await mpUntil(() => mpD.reqs().some((r) => r.boot), 2000);
        mpD.notify("notifications/cancelled", { requestId: mpBootCancel.id, reason: "check" });
        const mpCancelledDuringBoot = await mpUntil(
            () => /job job_[0-9a-f]+ not run: Cancelled before anything was sent to OpenCode\./.test(mpD.log()),
            1000
        );
        const mpBootCancelReply = await mpBootCancel;
        add("MP a client cancel during server boot finishes the job promptly and sends no prompt",
            mpSpawned && mpCancelledDuringBoot && mpBootCancelReply.timedOut && mpD.posts("prompt").length === 0 && !mpD.frames.some((f) => f.id === mpBootCancel.id));
        const mpDReady = await mpUntil(() => /serve on \S+ answered/.test(mpD.log()), 6000);
        const mpAfterBootCancel = mpDReady ? await mpD.finished(await mpD.call("opencode_ask", { prompt: "after cancelled boot [[probe:text]]", folder: mpProject })) : undefined;
        add("MP a cancelled boot remains shared and a later job can use its server",
            mpDReady && Boolean(mpAfterBootCancel && mpHello(mpAfterBootCancel)) && mpD.posts("prompt").length === 1);
        await mpD.close();

        // --- the extension's side: the copy, the settings, the entry ---
        let mpSnippet;
        const mpClip = vscodeStub.env.clipboard.writeText;
        vscodeStub.env.clipboard.writeText = async (text) => void (mpSnippet = JSON.parse(text));
        await registeredCommands.get("opencodeCopilotBridge.copilotMcpConfig")();
        const mpEntry = mpSnippet?.mcpServers?.opencode ?? {};
        const mpDir = path.join(work, "global-storage", "oc-mcp");
        add("MP the copied entry starts the server from global storage, with its settings and log beside it",
            mpEntry.type === "stdio" && (mpEntry.command === "node" || (mpEntry.command === process.execPath && mpEntry.env?.ELECTRON_RUN_AS_NODE === "1")) &&
            mpEntry.args?.join("|") === [path.join(mpDir, "oc-mcp-server.js"), "--settings", path.join(mpDir, "engine-settings.json"), "--log", path.join(mpDir, "oc-mcp.log")].join("|") &&
            !mpEntry.args.includes("--dev") && fs.readFileSync(path.join(mpDir, "version"), "utf8").startsWith(`${mpVersion} `));
        const mpCopy = startMcp(mpEntry.args[0], mpEntry.args.slice(1), { cwd: mpProject });
        const mpCopyInit = await mpCopy.initialize();
        const mpCopyExit = await mpCopy.close();
        add("MP the copy runs on its own: every module it needs was copied", mpCopyInit.result?.serverInfo?.version === mpVersion && mpCopyExit?.code === 0);
        // The server is one per machine: what a workspace sets must not reach it.
        const mpConfig = vscodeStub.workspace.getConfiguration;
        const mpUser = { executable: "user-opencode", model: "probe/user" };
        const mpWorkspace = { executable: "workspace-opencode", devAgent: "workspace-agent", enforceReadOnly: false };
        vscodeStub.workspace.getConfiguration = () => ({
            get: (key, def) => mpWorkspace[key] ?? mpUser[key] ?? def,
            inspect: (key) => ({ key, globalValue: mpUser[key], workspaceValue: mpWorkspace[key] }),
            update: async () => { }
        });
        await registeredCommands.get("opencodeCopilotBridge.copilotMcpConfig")();
        const mpWritten = JSON.parse(fs.readFileSync(path.join(mpDir, "engine-settings.json"), "utf8"));
        vscodeStub.workspace.getConfiguration = mpConfig;
        vscodeStub.env.clipboard.writeText = mpClip;
        add(`MP the settings file holds the user's own values, never a workspace's (${JSON.stringify(mpWritten.settings)})`,
            mpWritten.version === mpVersion && JSON.stringify(mpWritten.settings) === JSON.stringify(mpUser));
        const mpConfigFile = path.join(work, "mp-copilot-config.json");
        const mpNone = ext.__test.copilotConfigNote(mpConfigFile);
        fs.writeFileSync(mpConfigFile, JSON.stringify({ mcpServers: { other: { command: "node", args: ["x.js"] } } }));
        const mpOther = ext.__test.copilotConfigNote(mpConfigFile);
        fs.writeFileSync(mpConfigFile, JSON.stringify(mpSnippet, null, 4));
        const mpNamed = ext.__test.copilotConfigNote(mpConfigFile);
        let mpDoc = "";
        const mpShow = vscodeStub.window.showTextDocument;
        Object.assign(vscodeStub.workspace, { openTextDocument: async (o) => ((mpDoc = o.content), {}) });
        vscodeStub.window.showTextDocument = async () => undefined;
        await registeredCommands.get("opencodeCopilotBridge.diagnose")();
        delete vscodeStub.workspace.openTextDocument;
        vscodeStub.window.showTextDocument = mpShow;
        add("MP Diagnose's row tells a config that names the server from one that does not, or is not there",
            /no `.*mp-copilot-config\.json`/.test(mpNone) && /does not name it/.test(mpOther) && /names it$/.test(mpNamed) && mpNamed.includes(`server ${mpVersion} in`) &&
            mpDoc.includes(`| copilot harness tools | server ${mpVersion} in`));
        fs.rmSync(mpProject, { recursive: true, force: true });
    }

    // 0.0.231 HR: VS Code's Copilot harness has no chat participants (1.142+, the
    // API deprecated). A host without the API threw at the panel registration and
    // activate() stopped there: no palette commands, no gitScan provider.
    {
        let doc231 = "";
        Object.assign(vscodeStub.workspace, { openTextDocument: async (o) => ((doc231 = o.content), {}) });
        vscodeStub.window.showTextDocument = async () => undefined;
        await registeredCommands.get("opencodeCopilotBridge.diagnose")();
        add("HR Diagnose: a registered @oc answers in a Local session; harness settings read, unset", /\| chat harness \| @oc answers in a \*\*Local\*\* session only/.test(doc231) && doc231.includes("| harness settings | chat.defaultToCopilotHarness unset · chat.editor.localAgent.enabled unset |"));

        const saved231 = { chat: vscodeStub.chat, commands: new Map(registeredCommands), provider: gitScanProvider, warn: vscodeStub.window.showWarningMessage };
        const toasts231 = [];
        vscodeStub.window.showWarningMessage = (text) => (toasts231.push(String(text)), Promise.resolve(undefined));
        delete vscodeStub.chat;
        registeredCommands.clear();
        gitScanProvider = undefined;
        settings.defaultToCopilotHarness = true;
        const logFrom231 = logLines.length;
        const ctx231 = {
            subscriptions: [],
            extensionUri: { fsPath: repoDir, scheme: "file", toString: () => repoDir },
            extensionPath: repoDir,
            globalStorageUri: vscodeStub.Uri.file(path.join(work, "global-storage")),
            extension: { packageJSON: JSON.parse(fs.readFileSync(path.join(repoDir, "package.json"), "utf8")) },
            workspaceState: { get: (k) => memento.get(k), update: async (k, v) => void memento.set(k, v) },
            globalState: { get: (k) => globalMemento.get(k), update: async (k, v) => void globalMemento.set(k, v) }
        };
        let threw231 = "";
        try {
            ext.activate(ctx231);
        } catch (err) {
            threw231 = String(err);
        }
        // The prewarm timer: no server after deactivate (§5).
        for (const d of ctx231.subscriptions) d.dispose?.();
        add("HR activate without a chat participant API throws nothing", threw231 === "");
        add("HR palette commands and the gitScan provider still register without @oc",
            ["diagnose", "quickActions", "worktrees", "gitScanConfig", "newSession"].every((c) => registeredCommands.has(`opencodeCopilotBridge.${c}`)) && !!gitScanProvider);
        const log231 = logLines.slice(logFrom231).join("\n");
        add("HR the log names VS Code, the harness settings and why @oc is missing",
            log231.includes("chat harness: VS Code 1.136.0 · chat.defaultToCopilotHarness true · chat.editor.localAgent.enabled unset · @oc not registered: "));
        add("HR one toast says @oc cannot run, nothing tries the inline participant",
            toasts231.length === 1 && toasts231[0].includes("@oc cannot run") && !log231.includes("inline @oc unavailable"));
        doc231 = "";
        await registeredCommands.get("opencodeCopilotBridge.diagnose")?.();
        add("HR Diagnose names the failure and the harness setting",
            /\| chat harness \| \S+ @oc not registered: .*palette commands and gitScan still work \|/.test(doc231) && doc231.includes("chat.defaultToCopilotHarness true"));

        vscodeStub.chat = saved231.chat;
        vscodeStub.window.showWarningMessage = saved231.warn;
        registeredCommands.clear();
        for (const [k, v] of saved231.commands) registeredCommands.set(k, v);
        gitScanProvider = saved231.provider;
        delete settings.defaultToCopilotHarness;

        // 0.0.235 HR (M3): VS Code shows the Local session target only while
        // chat.editor.localAgent.enabled is not false (1.144.0 bundle), and @oc
        // answers only there: say it outside chat, once, where the setting is.
        const toasts235 = [];
        vscodeStub.window.showWarningMessage = (text, ...items) => (toasts235.push([String(text), items]), Promise.resolve(undefined));
        settings["editor.localAgent.enabled"] = false;
        const activate235 = () => {
            const ctx = { ...ctx231, subscriptions: [] };
            ext.activate(ctx);
            for (const d of ctx.subscriptions) d.dispose?.();
        };
        activate235();
        const first235 = toasts235.length;
        activate235();
        add(`HR Local hidden: one warning names chat.editor.localAgent.enabled, with Open Settings (${JSON.stringify(toasts235[0] ?? null).slice(0, 160)})`,
            first235 === 1 && /chat\.editor\.localAgent\.enabled/.test(toasts235[0]?.[0] ?? "") && /@oc\b/.test(toasts235[0]?.[0] ?? "") && (toasts235[0]?.[1] ?? []).includes("Open Settings"));
        add("HR …said once: the next window does not repeat it", toasts235.length === 1);
        doc231 = "";
        await registeredCommands.get("opencodeCopilotBridge.diagnose")?.();
        add("HR Diagnose: @oc is registered, but VS Code offers no Local session", /\| chat harness \| \S+ @oc is registered, but chat\.editor\.localAgent\.enabled is off/.test(doc231));
        delete settings["editor.localAgent.enabled"];
        vscodeStub.window.showWarningMessage = saved231.warn;
        delete vscodeStub.workspace.openTextDocument;
        delete vscodeStub.window.showTextDocument;
    }

    let failed = 0;
    for (const [name, ok] of checks) {
        console.log(`${ok ? "  ok  " : "FAIL  "} ${name}`);
        if (!ok) failed += 1;
    }
    console.log("\n--- chat A (full) ---\n" + chat.slice(0, 400));
    console.log("\n--- chat (compact) ---\n" + chatU.slice(0, 400));
    console.log("\n--- chat (minimal) ---\n" + chatU2.slice(0, 200));
    console.log("\n--- parallel ---\n" + chatX.slice(0, 700));
    console.log(failed === 0 ? `\nALL ${checks.length} CHECKS PASSED` : `\n${failed} CHECK(S) FAILED`);
    // Best-effort. On Windows `work` is still some just-exited child's cwd and
    // rmSync throws EBUSY, which used to turn an all-green run into exit 1. The
    // startup sweep is what actually reclaims those, so a failure here is noise.
    // The rest are never a child's cwd, so they do come away cleanly.
    for (const dir of [work, path.join(os.tmpdir(), "ocb-root-b"), shimDir, envRoot, emptyRoot, globalRoot]) {
        try {
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        } catch {
            // Swept on the next run.
        }
    }
    // process.exit() truncates stdout when it is a PIPE: writes are asynchronous
    // there and exit does not drain them. The ship gate spawns this file and
    // greps the captured output for the pass banner, so a hard exit dropped the
    // last ~7 KB and the gate reported "verify printed the pass banner: FAIL" on
    // a run where all 305 checks passed. Setting exitCode lets the event loop
    // drain and exit on its own with the same status.
    process.exitCode = failed === 0 ? 0 : 1;
    suiteWatchdog.finished();
})().catch((err) => {
    console.error(err);
    process.exitCode = 1;
    suiteWatchdog.finished();
});
