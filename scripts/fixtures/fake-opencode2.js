// A fake OpenCode 2 (`opencode v2.0.29`) for the suite's TW group: its server
// answers what 2.0.29 answered (REFS, scripts/fixtures/wire-v2.json) — the web
// app on every path but `/api`, Basic `opencode:<password>` there, and each
// prompt's event frames replayed from the recording with the session ids put
// back. Dev only. Run as `node fake-opencode2.js <argv>` through writeFake.
//
// Env: FAKE_OC2_RECORD   file that gets one JSON line per request
//      FAKE_OC2_VERSION  the version it names (default: the recording's)
//      a prompt's `[[say:<text>]]` makes the text turn answer <text>
//      a prompt's `[[probe:dropafter]]` queues its run, then drops the connection
//                        before answering: delivered, and the POST failed (0.0.249)
//      FAKE_OC2_SCRIPT_DIR  a prompt's `[[script:<name>]]` plays <dir>/<name>.json, read per
//                        prompt: `{ paceMs, hold, fail, onlyModel, events: [{reasoning}|{tool, input, output}|{text}|{retry}] }`
//                        inside the recorded text turn's envelope; `text` may be an array of
//                        deltas; `hold` goes silent until the bridge interrupts (the recorded
//                        interrupt's end follows); `fail: {type, message}` ends the run failed
//      FAKE_OC2_DROP=1   the server ignores the injected overrides (a 2.x that
//                        does not apply them: the bridge must refuse plan turns)
//      FAKE_OC2_AGENT_MODEL  `provider/id`: the plan agent's own model
//      FAKE_OC2_DEFAULT  "none" answers null at /model/default, "gone" 404s
//      FAKE_OC2_BOOT_DELAY_MS  wait this long before listening
//      FAKE_OC2_TMP      the scratch folder /info names (`paths.tmp`; default /tmp)
//      a scripted event `{retry: {attempt, message}}` is 2.2.0+'s provider backoff frame
//      a prompt's `[[edits:a.js,b.js]]` names the files its turn "changed": a staged
//                        revert (/undo, 0.0.251) at or before it lists them, as 2.4.3 does
//      `models`          the catalog's ids, as 2.5.1's `opencode models` prints them
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");

const wire = require(path.join(__dirname, "wire-v2.json"));
const PASSWORD = "fake-oc2-PW0rd";
const VERSION = process.env.FAKE_OC2_VERSION || wire.version;
// 2.1+ archives a session itself (`archived: true`); 2.0.x answers 204 and ignores it (2.2.0, 2.0.18 measured).
const ARCHIVES = (([a, b]) => a > 2 || (a === 2 && b >= 1))(VERSION.split(".").map(Number));

module.exports = (argv) => {
    const a = argv.slice(2);
    if (a.includes("--version")) {
        process.stdout.write(`opencode v${VERSION}\n`);
        process.exit(0);
    }
    // `models` as 2.5.1 answers it (measured 2026-12-18): ids, one per line, exit 0; it has
    // no `--verbose` (exit 1, "Unrecognized flag"), so the bridge falls back to the plain list.
    if (a[0] === "models") {
        if (a.includes("--verbose")) {
            process.stderr.write("\nERROR\n  Unrecognized flag: --verbose in command opencode models\n");
            process.exit(1);
        }
        process.stdout.write("probe/scripted\n" + (process.env.FAKE_OC2_AGENT_MODEL === "probe/other" ? "probe/other\n" : ""));
        process.exit(0);
    }
    const portAt = a.indexOf("--port");
    if (!a.includes("serve") || portAt < 0) {
        process.stderr.write("fake-opencode2: only --version, models and serve\n");
        process.exit(2);
    }
    const port = Number(a[portAt + 1]);
    const record = (entry) => {
        if (process.env.FAKE_OC2_RECORD) fs.appendFileSync(process.env.FAKE_OC2_RECORD, JSON.stringify(entry) + "\n");
    };
    let occ = {};
    try {
        occ = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || "{}") || {};
    } catch {
        occ = { unparsable: true };
    }
    record({ boot: true, occ });
    // 2.0.29's stock rules for these agents (GET /api/agent), then the injected ones APPENDED (measured).
    const R = (action, effect, resource = "*") => ({ action, resource, effect });
    const stock = {
        build: [R("*", "allow")],
        plan: [R("*", "allow"), R("read", "ask", "*.env"), R("question", "allow"), R("edit", "deny")],
        explore: [R("*", "allow"), R("*", "deny"), R("shell", "allow"), R("read", "allow"), R("subagent", "deny")],
        general: [R("*", "allow")]
    };
    const modes = { build: "primary", plan: "primary", explore: "subagent", general: "subagent" };
    const agentInfo = (id, stockOnly = false) => ({
        id, name: id, mode: modes[id], hidden: false,
        ...(id === "plan" && process.env.FAKE_OC2_AGENT_MODEL ? { model: { providerID: process.env.FAKE_OC2_AGENT_MODEL.split("/")[0], id: process.env.FAKE_OC2_AGENT_MODEL.split("/")[1] } } : {}),
        permissions: [...stock[id], ...(stockOnly || process.env.FAKE_OC2_DROP === "1" ? [] : occ.agents?.[id]?.permissions ?? []), R("browser", "deny")]
    });
    // A folder's agents load in stages, started by its first request: `[]`, then the stock
    // rules alone for ~200–430 ms (2.3.0: until 613–751 ms), then with the injected ones.
    // Measured: staged on 2.0.29, 2.1.4 and again on 2.2.7 and 2.3.0; 2.2.0, 2.2.5 and 2.2.6
    // answer the first request loaded (REFS 0.0.233, 0.0.239, 0.0.240).
    const STAGED = (([a, b, c]) => a === 2 && (b < 2 || b > 2 || c >= 7))(VERSION.split(".").map(Number));
    const firstAsked = new Map();
    const agentList = (dir) => {
        if (!STAGED) return Object.keys(stock).map((id) => agentInfo(id));
        if (!firstAsked.has(dir)) firstAsked.set(dir, Date.now());
        const age = Date.now() - firstAsked.get(dir);
        return age < 200 ? [] : Object.keys(stock).map((id) => agentInfo(id, age < 450));
    };

    const sessions = new Map();
    const clients = new Set();
    const emit = (frame) => {
        for (const res of clients) res.write(`data: ${frame}\n\n`);
    };
    let n = 0;
    const turns = new Map(); // sessionID → { frames, at, waitingAsk, interrupted }
    const pump = (sid) => {
        const t = turns.get(sid);
        if (!t || t.paused) return;
        while (t.at < t.frames.length) {
            const frame = t.frames[t.at];
            // The bridge replies to an ask; the recorded reply waits for it.
            if (frame.includes('"type":"permission.replied"') && !t.replied) {
                t.paused = true;
                return;
            }
            // An interrupted run streams until the bridge interrupts it.
            if (t.kind === "interrupt" && frame.includes('"type":"session.step.failed"') && !t.interrupted) {
                t.paused = true;
                return;
            }
            t.at += 1;
            emit(frame);
            // A scripted turn's pace: one frame, then the next after `pace` ms.
            if (t.pace && t.at < t.frames.length) {
                setTimeout(() => pump(sid), t.pace);
                return;
            }
            if (frame.includes('"type":"permission.asked"')) {
                setTimeout(() => pump(sid), 5);
                return;
            }
        }
        turns.delete(sid);
    };
    // A script with `onlyModel` plays only for a session on that model: another model
    // (a handoff's) gets the plain text turn, as a different provider would answer.
    const scriptFor = (name, session) => {
        const spec = JSON.parse(fs.readFileSync(path.join(process.env.FAKE_OC2_SCRIPT_DIR || ".", `${name}.json`), "utf8"));
        return !spec.onlyModel || session.model?.id === spec.onlyModel;
    };
    // A scripted turn (`[[script:<name>]]`): the recorded text turn's envelope around the
    // events the suite wrote, each a frame of OpenCode 2's own shape (wire-v2.json).
    const scripted = (name) => {
        const spec = JSON.parse(fs.readFileSync(path.join(process.env.FAKE_OC2_SCRIPT_DIR || ".", `${name}.json`), "utf8"));
        const tpl = wire.turns.text.frames.map((f) => JSON.parse(f));
        const at = (type) => tpl.findIndex((f) => f.type === type);
        const msg = tpl[at("session.step.started")].data.assistantMessageID;
        let stepSeq = 0;
        let stepOpen = true;
        let curMsg = msg;
        const frame = (type, data) => JSON.stringify({ id: `evt_s${type}${Math.random().toString(36).slice(2, 8)}`, created: Date.now(), type, data: { sessionID: "ses_ROOT", assistantMessageID: curMsg, ...data } });
        const body = [];
        let ordinal = 0;
        let open = "";
        const close = () => {
            if (open) body.push(frame(`session.${open}.ended`, { ordinal, text: "" }));
            if (open) ordinal += 1;
            open = "";
        };
        const ensureStep = () => {
            if (!stepOpen) {
                curMsg = `${msg}_${stepSeq}`;
                body.push(frame("session.step.started", { agent: "plan", model: { id: "scripted", providerID: "probe", variant: "default" }, snapshot: "", started: Date.now() }));
                stepOpen = true;
            }
        };
        spec.events.forEach((e, i) => {
            ensureStep();
            if (typeof e.reasoning === "string") {
                if (open !== "reasoning") { close(); open = "reasoning"; body.push(frame("session.reasoning.started", { ordinal })); }
                body.push(frame("session.reasoning.delta", { ordinal, delta: e.reasoning }));
            } else if (typeof e.text === "string" || Array.isArray(e.text)) {
                close();
                const deltas = [].concat(e.text);
                body.push(frame("session.text.started", { ordinal }), ...deltas.map((delta) => frame("session.text.delta", { ordinal, delta })), frame("session.text.ended", { ordinal, text: deltas.join("") }));
                ordinal += 1;
            } else if (e.retry) {
                close();
                body.push(frame("session.retry.scheduled", { attempt: e.retry.attempt, at: Date.now() + 2000, error: { type: "provider.rate-limit", message: e.retry.message ?? "Rate limit reached" } }));
            } else if (e.step) {
                close();
                stepSeq += 1;
                stepOpen = false;
                body.push(frame("session.step.ended", { finish: e.step.finish ?? "tool-calls", rawFinish: e.step.finish ?? "tool_calls", tokens: e.step.tokens ?? { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }, cost: e.step.cost ?? 0, snapshot: "", files: [] }));
            } else if (e.tool) {
                close();
                const id = `call_s${i}`;
                body.push(frame("session.tool.input.started", { id, name: e.tool }), frame("session.tool.called", { id, input: e.input ?? {}, executed: false }),
                    frame("session.tool.success", { id, content: [{ type: "text", text: String(e.output ?? "") }], metadata: { status: "completed" }, executed: false }));
            }
        });
        close();
        const head = wire.turns.text.frames.slice(0, at("session.text.started"));
        const tail = spec.hold
            ? wire.turns.interrupt.frames.slice(wire.turns.interrupt.frames.findIndex((f) => f.includes('"type":"session.step.failed"')))
            : spec.fail
                ? [frame("session.execution.failed", { error: spec.fail })]
                : wire.turns.text.frames.slice(at(!stepOpen ? "session.step.ended" : "session.text.ended") + 1);
        return { frames: [...head, ...body, ...tail], pace: Number(spec.paceMs) || 0, hold: Boolean(spec.hold) };
    };
    const kindOf = (text) => (/probe:initfail/.test(text) ? "initfail" : /probe:ratelimit/.test(text) ? "retry" : /probe:slow/.test(text) ? "interrupt" : /probe:task@/.test(text) ? "subagent" : /probe:bash/.test(text) ? "permission" : "text");

    const server = http.createServer((req, res) => {
        const u = new URL(req.url, "http://x");
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
            const json = (() => { try { return body ? JSON.parse(body) : undefined; } catch { return undefined; } })();
            const authed = req.headers.authorization === "Basic " + Buffer.from(`opencode:${PASSWORD}`).toString("base64");
            record({ method: req.method, path: u.pathname, query: u.search, authed, body: json, traceparent: req.headers.traceparent });
            const send = (code, payload) => {
                res.writeHead(code, { "content-type": "application/json" });
                res.end(payload === undefined ? "" : JSON.stringify(payload));
            };
            if (!u.pathname.startsWith("/api/")) {
                res.writeHead(200, { "content-type": "text/html" });
                return res.end("<!doctype html><html><title>OpenCode</title></html>");
            }
            if (!authed) return send(401, { _tag: "UnauthorizedError", message: "Authentication required" });
            const p = u.pathname.slice(4);
            if (p === "/info") return send(200, { version: VERSION, pid: process.pid, urls: [`http://127.0.0.1:${port}`], paths: { tmp: process.env.FAKE_OC2_TMP || "/tmp" } });
            if (p === "/event") {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({ id: "evt_fake", type: "server.connected", data: {} })}\n\n`);
                clients.add(res);
                res.on("close", () => clients.delete(res));
                return;
            }
            if (p === "/agent") return send(200, { location: { directory: u.searchParams.get("location[directory]") }, data: agentList(u.searchParams.get("location[directory]")) });
            const agent = p.match(/^\/agent\/([^/]+)$/);
            if (agent) return stock[agent[1]] ? send(200, { data: agentInfo(agent[1]) }) : send(404, { _tag: "AgentNotFoundError" });
            // 2.2.5's model route: the catalog, and the model a session with none runs on.
            const catalog = [{ id: "scripted", modelID: "scripted", providerID: "probe", name: "Scripted", limit: { context: 64000, output: 4096 }, variants: [{ id: "high" }], enabled: true }];
            if (process.env.FAKE_OC2_AGENT_MODEL === "probe/other") catalog.push({ id: "other", modelID: "other", providerID: "probe", name: "Other", limit: { context: 64000, output: 4096 }, variants: [{ id: "high" }, { id: "low" }], enabled: true });
            if (p === "/model") return send(200, { data: catalog });
            if (p === "/model/default") return process.env.FAKE_OC2_DEFAULT === "gone" ? send(404, { _tag: "NotFound", path: p }) : send(200, { data: process.env.FAKE_OC2_DEFAULT === "none" ? null : catalog[0] });
            if (p === "/session/active") return send(200, { data: Object.fromEntries([...turns.keys()].map((s) => [s, { type: "running" }])) });
            if (p === "/session" && req.method === "POST") {
                n += 1;
                const id = `ses_fakeTwo${String(n).padStart(4, "0")}AbCdEfGhIjKl`;
                sessions.set(id, { id, ...(typeof json?.parentID === "string" ? { parentID: json.parentID } : {}), time: { created: Date.now(), updated: Date.now() }, permissions: json?.permissions ?? [], metadata: json?.metadata ?? {} });
                return send(200, { data: sessions.get(id) });
            }
            if (p === "/session" && req.method === "GET") {
                const hide = ARCHIVES && u.searchParams.get("archived") === "false";
                // A real 2.x lists only a parent's children with `parentID` (2.5.1, measured
                // 2026-12-18); this fake listed every session, so Stop's child abort also hit the
                // parent and every other session in the record.
                const parent = u.searchParams.get("parentID");
                return send(200, { data: [...sessions.values()].filter((x) => (!hide || !x.time.archived) && (!parent || x.parentID === parent)), cursor: {} });
            }
            const one = p.match(/^\/session\/([^/]+)(\/.*)?$/);
            if (!one) return send(404, { _tag: "NotFound" });
            const [, sid, tail = ""] = one;
            const s = sessions.get(sid);
            if (!s) return send(404, { _tag: "SessionNotFoundError" });
            if (!tail && req.method === "GET") return send(200, { data: s });
            if (!tail && req.method === "PATCH") {
                // 2.x REPLACES a session's rules (2.4.3, scripts/probe-revert-btw.js); 1.x appended.
                if (json?.permissions) s.permissions = [...json.permissions];
                // A metadata PATCH replaces the whole object (both versions measured: the title went).
                if (json && "metadata" in json) s.metadata = json.metadata ?? {};
                if (ARCHIVES && json && "archived" in json) {
                    if (typeof json.archived !== "boolean" && json.archived !== null) return send(400, { _tag: "InvalidRequestError", message: "Expected boolean | null", kind: "Payload" });
                    s.time = { ...s.time, archived: json.archived ? Date.now() : undefined };
                }
                return send(204);
            }
            if (!tail && req.method === "DELETE") { sessions.delete(sid); return send(204); }
            if (tail === "/agent") return send(200, { data: {} });
            // The session keeps a model and its variant until the next switch; info names "default" (2.2.5 session/info.ts).
            if (tail === "/model") {
                s.model = { ...json?.model, variant: json?.model?.variant ?? "default" };
                return send(204);
            }
            // User messages, newest first (2.4.3's list), each with the files its turn "changed".
            if (tail === "/message") return send(200, { data: [...(s.messages ?? [])].reverse().map(({ id, text, time }) => ({ id, type: "user", text, time })) });
            // 2.4.3: text from the session's context, history untouched, answered while it runs.
            if (tail === "/generate" && req.method === "POST") {
                s.generated = (s.generated ?? 0) + 1;
                const say = String(json?.prompt ?? "").match(/\[\[say:([^\]]+)\]\]/)?.[1];
                return send(200, { data: { text: say ?? "A side answer from the session.", tokens: { input: 120, output: 9, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.0012 } });
            }
            if (tail === "/revert/stage" && req.method === "POST") {
                if (turns.has(sid)) return send(409, { _tag: "SessionBusyError", sessionID: sid, message: `Session is busy: ${sid}` });
                const list = s.messages ?? [];
                const at = list.findIndex((m) => m.id === json?.messageID);
                if (at < 0) return send(404, { _tag: "MessageNotFoundError" });
                s.revert = { messageID: json.messageID, files: list.slice(at).flatMap((m) => m.files).map((file) => ({ file, patch: "", additions: 0, deletions: 1, status: "modified" })) };
                return send(200, { data: s.revert });
            }
            if (tail === "/revert" && req.method === "DELETE") {
                if (turns.has(sid)) return send(409, { _tag: "SessionBusyError", sessionID: sid, message: `Session is busy: ${sid}` });
                delete s.revert;
                return send(204);
            }
            if (tail === "/prompt") {
                // A prompt after a stage makes it final first (2.4.3: revert.committed, then the run).
                if (s.revert) {
                    s.messages = (s.messages ?? []).slice(0, (s.messages ?? []).findIndex((m) => m.id === s.revert.messageID));
                    delete s.revert;
                }
                const edits = String(json?.text ?? "").match(/\[\[edits:([^\]]+)\]\]/)?.[1];
                s.messages = [...(s.messages ?? []), { id: `msg_fakeUser${String((s.messages ?? []).length + 1).padStart(4, "0")}${sid.slice(-6)}`, text: String(json?.text ?? ""), time: { created: Date.now() }, files: edits ? edits.split(",") : [] }];
                const kind = kindOf(String(json?.text ?? ""));
                const scriptName = String(json?.text ?? "").match(/\[\[script:([\w-]+)\]\]/)?.[1] ?? process.env.FAKE_OC2_SCRIPT;
                // 2.0.18 on a project with instruction files (live, 2026-10-29): the run fails before the prompt is delivered.
                const turn = kind === "initfail"
                    ? { frames: ["session.inbox.enqueued", "session.execution.started", "session.execution.failed"].map((type, i) => JSON.stringify({
                        id: `evt_initfail${i}`, created: Date.now(), type,
                        data: { sessionID: "ses_ROOT", ...(type === "session.inbox.enqueued" ? { inboxID: "msg_initfail" } : {}), ...(type === "session.execution.failed" ? { error: { type: "instructions.unavailable", message: "Instruction initialization blocked by unavailable sources: core/instructions" } } : {}) }
                    })) }
                    : scriptName && scriptFor(scriptName, s)
                        ? scripted(scriptName)
                        : wire.turns[kind];
                // `[[say:<text>]]` (0.0.243): the recorded answer says <text> instead.
                const say = String(json?.text ?? "").match(/\[\[say:([^\]]+)\]\]/)?.[1];
                const frames = turn.frames.map((f) => f.split("ses_ROOT").join(sid).replace(/ses_CHILD(\d+)/g, (_, k) => `${sid}c${k}`))
                    .map((f) => (s.model?.id && s.model?.providerID ? f.split('"model":{"id":"scripted","providerID":"probe","variant":"default"}').join(`"model":${JSON.stringify({ id: s.model.id, providerID: s.model.providerID, variant: s.model.variant ?? "default" })}`) : f))
                    .map((f) => (say ? f.split("Hello from the scripted model.").join(JSON.stringify(say).slice(1, -1)) : f));
                const inbox = JSON.parse(frames.find((f) => f.includes('"type":"session.inbox.enqueued"'))).data.inboxID;
                turns.set(sid, { frames, at: 0, kind: turn.hold ? "interrupt" : kind, pace: turn.pace ?? 0 });
                setTimeout(() => pump(sid), 10);
                if (/\[\[probe:dropafter\]\]/.test(String(json?.text ?? ""))) return req.socket.destroy();
                return send(200, { data: { id: inbox, sessionID: sid, type: "user", payload: { text: json?.text }, delivery: "steer" } });
            }
            const reply = tail.match(/^\/permission\/([^/]+)\/reply$/);
            if (reply) {
                const t = turns.get(sid);
                if (t) { t.replied = true; t.paused = false; setTimeout(() => pump(sid), 5); }
                return send(204);
            }
            if (tail === "/interrupt") {
                const t = turns.get(sid);
                if (t) { t.interrupted = true; t.paused = false; setTimeout(() => pump(sid), 5); }
                return send(200, { interrupted: Boolean(t) });
            }
            if (tail === "/compact") return send(200, { data: { id: "msg_fakecompact", sessionID: sid, type: "compaction" } });
            return send(404, { _tag: "NotFound", path: p });
        });
    });
    const listen = () => server.listen(port, "127.0.0.1", () => {
        process.stdout.write(`server listening on http://127.0.0.1:${port}\n`);
        process.stdout.write(`server password ${PASSWORD}\n`);
    });
    const bootDelay = Number(process.env.FAKE_OC2_BOOT_DELAY_MS);
    if (Number.isFinite(bootDelay) && bootDelay > 0) {
        setTimeout(listen, bootDelay);
    } else {
        listen();
    }
};
