#!/usr/bin/env node
// OpenCode 2 routes behind /btw, /undo and /redo, and a permission reply of `always`
// (0.0.251), against a REAL 2.x binary and the scripted model (probe-model.js). Raw HTTP,
// not out/: it measures what the routes do before the bridge relies on them.
//
//   node scripts/probe-revert-btw.js <path-to-opencode-2>
//
// Rows:
//   generate  POST /api/session/:id/generate {prompt}: text back, history unchanged
//   revert    POST …/revert/stage {messageID, files:true}: the turn's file gone, files listed;
//             DELETE …/revert puts it back; a new prompt after a stage; …/revert/commit
//   always    a permission reply `always`: is the next ask of the same kind skipped, in this
//             session and a new one, and does it land in /api/permission/saved
// Writes only under the OS temp dir (AGENTS §4).
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn, execFileSync } = require("node:child_process");
const { startScriptedModel, projectConfig } = require("./probe-model");

const exe = process.argv[2] || "opencode";
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-probe-rb-"));
    const home = path.join(root, "home");
    const project = path.join(root, "project");
    const outside = path.join(root, "outside");
    fs.mkdirSync(home);
    fs.mkdirSync(project);
    fs.mkdirSync(outside);
    const git = (...a) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: project });
    git("init", "-q");
    fs.writeFileSync(path.join(project, "README"), "probe\n");
    const model = await startScriptedModel({});
    // Asks for a path outside the folder, as the bridge's own sessions do (stock 2.4.3 asked none).
    fs.writeFileSync(path.join(project, "opencode.json"), JSON.stringify({ ...projectConfig(model.url), permission: { external_directory: "ask" } }, null, 1));
    git("add", ".");
    git("commit", "-qm", "init");
    const env = {
        ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, ".local", "share"),
        XDG_CACHE_HOME: path.join(home, ".cache"), XDG_STATE_HOME: path.join(home, ".local", "state"),
        OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost"
    };
    delete env.OPENCODE_CONFIG_CONTENT;
    const server = spawn(exe, ["serve", "--port", "0", "--hostname", "127.0.0.1"], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
    let said = "";
    server.stdout.on("data", (d) => (said += d));
    server.stderr.on("data", (d) => (said += d));
    let base;
    let secret;
    for (let i = 0; i < 300 && !(base && secret); i++) {
        base = said.match(/listening on (http:\/\/\S+)/)?.[1];
        secret = said.match(/server password\s+(\S+)/)?.[1];
        await delay(100);
    }
    if (!base || !secret) {
        console.log(`FAIL server did not start: ${said.slice(0, 300)}`);
        process.exit(1);
    }
    const auth = "Basic " + Buffer.from(`opencode:${secret}`).toString("base64");
    const call = (method, p, body) => new Promise((resolve, reject) => {
        const u = new URL(`${base}/api${p}`);
        const req = http.request(u, { method, headers: { authorization: auth, "content-type": "application/json" } }, (res) => {
            let b = "";
            res.on("data", (d) => (b += d));
            res.on("end", () => {
                let json;
                try {
                    json = b ? JSON.parse(b) : undefined;
                } catch {
                    json = b;
                }
                resolve({ status: res.statusCode, json });
            });
        });
        req.on("error", reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
    });
    const loc = `location[directory]=${encodeURIComponent(project)}`;
    // Events: the server-wide stream, kept for the whole probe.
    const events = [];
    http.get(`${base}/api/event`, { headers: { authorization: auth } }, (res) => {
        let buf = "";
        res.on("data", (d) => {
            buf += d;
            let i;
            while ((i = buf.indexOf("\n\n")) >= 0) {
                const frame = buf.slice(0, i);
                buf = buf.slice(i + 2);
                const line = frame.split("\n").find((l) => l.startsWith("data:"));
                if (line) {
                    try {
                        events.push(JSON.parse(line.slice(5)));
                    } catch { /* not JSON */ }
                }
            }
        });
    });
    await delay(300);
    const typeOf = (e) => e?.type ?? e?.payload?.type;
    const dataOf = (e) => e?.data ?? e?.properties ?? e?.payload?.properties ?? {};
    const created = async () => (await call("POST", "/session", { location: { directory: project }, metadata: { title: "probe" } })).json?.data?.id;
    const setModel = (id) => call("POST", `/session/${id}/model`, { model: { id: "scripted", providerID: "probe" } });
    // A run's last event comes a moment before its session stops being busy (a 409 in between).
    const settled = async (id) => {
        for (let i = 0; i < 50; i++) {
            const active = (await call("GET", "/session/active")).json?.data ?? {};
            if (!active[id]) {
                return i;
            }
            await delay(100);
        }
        return -1;
    };
    const messages = async (id) => (await call("GET", `/session/${id}/message`)).json?.data ?? [];
    // A turn: post, answer every permission ask with `reply`, wait for idle. Returns the asks seen.
    const turn = async (id, text, reply = "once") => {
        const from = events.length;
        const asks = [];
        const answered = new Set();
        const r = await call("POST", `/session/${id}/prompt`, { text });
        if (r.status !== 200) {
            return { asks, status: r.status, body: JSON.stringify(r.json).slice(0, 200) };
        }
        const until = Date.now() + 60000;
        while (Date.now() < until) {
            for (const e of events.slice(from)) {
                const d = dataOf(e);
                if (typeOf(e) === "permission.asked" && d.sessionID === id && !answered.has(d.id)) {
                    answered.add(d.id);
                    asks.push(`${d.action}:${(d.resources ?? []).join(",")}`);
                    await call("POST", `/session/${id}/permission/${d.id}/reply`, { decision: reply });
                }
            }
            // 2.x ends a run with session.execution.* (the bridge's translator calls that idle).
            if (events.slice(from).some((e) => /^session\.(idle|execution\.(succeeded|failed|interrupted))$/.test(typeOf(e)) && dataOf(e).sessionID === id)) {
                return { asks, status: 200 };
            }
            await delay(100);
        }
        return { asks, status: "timeout" };
    };
    const lines = [];
    const row = (label, got, expect, note = "") => {
        const line = (`${expect === undefined ? "info" : got === expect ? "ok  " : "FAIL"} ${label}: ${got}${expect !== undefined && got !== expect ? ` (expected ${expect})` : ""}${note ? ` · ${note}` : ""}`);
        lines.push(line);
        console.log(line);
    };
    const version = execFileSync(exe, ["--version"], { env }).toString().trim();
    console.log(`opencode ${version}`);

    // generate (/btw)
    const s1 = await created();
    await setModel(s1);
    await turn(s1, "[[probe:text]] first");
    const before = (await messages(s1)).length;
    const g = await call("POST", `/session/${s1}/generate`, { prompt: "[[probe:text]] a side question" });
    const after = (await messages(s1)).length;
    row("generate answers", g.status === 200 && typeof g.json?.data?.text === "string" ? "text" : `status ${g.status}`, "text",
        `text=${JSON.stringify(String(g.json?.data?.text ?? "").slice(0, 50))} tokens=${JSON.stringify(g.json?.data?.tokens)} cost=${g.json?.data?.cost}`);
    row("generate leaves history as it was", after === before ? "unchanged" : `${before} → ${after}`, "unchanged");
    const lastUser = (await messages(s1)).find((m) => m.type === "user");
    row("message shape (newest first)", JSON.stringify(Object.keys(lastUser ?? {})));

    // revert
    const target = path.join(project, "w-undo.txt");
    await turn(s1, `[[probe:write:${target}]]`);
    row("the turn wrote its file", fs.existsSync(target) ? "CREATED" : "absent", "CREATED");
    const writeMsg = (await messages(s1)).find((m) => m.type === "user");
    const count1 = (await messages(s1)).length;
    await settled(s1);
    const st = await call("POST", `/session/${s1}/revert/stage`, { messageID: writeMsg?.id, files: true });
    row("stage answers", String(st.status), "200", JSON.stringify(st.json).slice(0, 260));
    row("…and the file is gone", fs.existsSync(target) ? "CREATED" : "absent", "absent");
    const staged = await messages(s1);
    row("…messages listed after a stage", `${count1} → ${staged.length}`);
    const view = await call("GET", `/session/${s1}`);
    row("…session shows the revert", JSON.stringify(view.json?.data?.revert ?? null).slice(0, 160));
    const cl = await call("DELETE", `/session/${s1}/revert`);
    row("clear answers", String(cl.status), "204");
    row("…and the file is back", fs.existsSync(target) ? "CREATED" : "absent", "CREATED");
    row("…session revert after clear", JSON.stringify((await call("GET", `/session/${s1}`)).json?.data?.revert ?? null));
    // A new prompt after a stage.
    await call("POST", `/session/${s1}/revert/stage`, { messageID: writeMsg?.id, files: true });
    await settled(s1);
    const mark = events.length;
    const t3 = await turn(s1, "[[probe:text]] after a stage");
    row("a prompt after a stage", String(t3.status), "200", t3.body ?? "");
    row("…its events", events.slice(mark).map((e) => `${typeOf(e)}${dataOf(e).sessionID && dataOf(e).sessionID !== s1 ? "(other)" : ""}`).filter((t) => !/delta|heartbeat/.test(t)).slice(0, 30).join(" "));
    row("…assistant messages then", String((await messages(s1)).filter((m) => m.type === "assistant").length));
    row("…the revert is committed before the run starts", events.slice(mark).map(typeOf).join(" ").includes("session.revert.committed session.inbox.enqueued") ? "yes" : "no", "yes");
    const afterPrompt = await messages(s1);
    row("…messages then (texts)", afterPrompt.filter((m) => m.type === "user").map((m) => String(m.text).slice(0, 24)).join(" | "));
    row("…the file after that prompt", fs.existsSync(target) ? "CREATED" : "absent", "absent");
    row("…session revert after that prompt", JSON.stringify((await call("GET", `/session/${s1}`)).json?.data?.revert ?? null));
    await settled(s1);
    const cl2 = await call("DELETE", `/session/${s1}/revert`);
    row("…clear after that prompt", String(cl2.status), undefined, String(JSON.stringify(cl2.json)).slice(0, 160));
    row("…the file after that clear", fs.existsSync(target) ? "CREATED" : "absent");
    // commit
    const target2 = path.join(project, "w-commit.txt");
    await turn(s1, `[[probe:write:${target2}]]`);
    const m2 = (await messages(s1)).find((m) => m.type === "user");
    row("busy after the run's last event, 100 ms polls", String(await settled(s1)));
    const st2 = await call("POST", `/session/${s1}/revert/stage`, { messageID: m2?.id, files: true });
    row("stage once idle", String(st2.status), "200");
    const cm = await call("POST", `/session/${s1}/revert/commit`);
    row("commit answers", String(cm.status), "204");
    row("…the file after commit", fs.existsSync(target2) ? "CREATED" : "absent", "absent");
    const cl3 = await call("DELETE", `/session/${s1}/revert`);
    row("…clear after commit", String(cl3.status), undefined, String(JSON.stringify(cl3.json)).slice(0, 120));
    row("…the file after clear after commit", fs.existsSync(target2) ? "CREATED" : "absent", "absent");
    // Two undos: the boundary moves to the older message, then forward again.
    const s7 = await created();
    await setModel(s7);
    const fa = path.join(project, "w-a.txt");
    const fb = path.join(project, "w-b.txt");
    await turn(s7, `[[probe:write:${fa}]]`);
    await turn(s7, `[[probe:write:${fb}]]`);
    await settled(s7);
    const [ub, ua] = (await messages(s7)).filter((m) => m.type === "user");
    const both = () => `a ${fs.existsSync(fa) ? "CREATED" : "absent"}, b ${fs.existsSync(fb) ? "CREATED" : "absent"}`;
    await call("POST", `/session/${s7}/revert/stage`, { messageID: ub?.id, files: true });
    row("undo once (stage at the newer message)", both(), "a CREATED, b absent");
    const st7 = await call("POST", `/session/${s7}/revert/stage`, { messageID: ua?.id, files: true });
    row("undo twice (stage moved to the older one)", both(), "a absent, b absent", `status=${st7.status} files=${(st7.json?.data?.files ?? []).map((f) => f.file).join(",")}`);
    row("…the session's revert names the older one", (await call("GET", `/session/${s7}`)).json?.data?.revert?.messageID === ua?.id ? "yes" : "no", "yes");
    await call("POST", `/session/${s7}/revert/stage`, { messageID: ub?.id, files: true });
    row("the boundary moved forward again", both(), "a CREATED, b absent");
    await call("DELETE", `/session/${s7}/revert`);
    row("clear after both", both(), "a CREATED, b CREATED");
    // Revert while busy.
    const s3 = await created();
    await setModel(s3);
    await turn(s3, "[[probe:text]] one");
    const firstMsg = (await messages(s3)).find((m) => m.type === "user");
    await call("POST", `/session/${s3}/prompt`, { text: "[[probe:slow]]" });
    await delay(1500);
    const busy = await call("POST", `/session/${s3}/revert/stage`, { messageID: firstMsg?.id, files: true });
    row("stage while the session runs", String(busy.status), undefined, String(JSON.stringify(busy.json)).slice(0, 160));
    const gBusy = await call("POST", `/session/${s3}/generate`, { prompt: "[[probe:text]] side while busy" });
    row("generate while the session runs", String(gBusy.status), undefined, String(JSON.stringify(gBusy.json)).slice(0, 120));
    await call("POST", `/session/${s3}/interrupt`);

    // permission `always`
    const savedBefore = (await call("GET", `/permission/saved?${loc}`)).json?.data ?? [];
    const s2 = await created();
    await setModel(s2);
    const a1 = await turn(s2, `[[probe:write:${path.join(outside, "a.txt")}]]`, "always");
    const a2 = await turn(s2, `[[probe:write:${path.join(outside, "b.txt")}]]`, "once");
    const savedAfter = (await call("GET", `/permission/saved?${loc}`)).json?.data ?? [];
    row("first write outside: asks", a1.asks.join(" ; ") || "none");
    row("second write outside, same session, after `always`: asks", a2.asks.join(" ; ") || "none");
    row("saved permissions", `${savedBefore.length} → ${savedAfter.length}`, undefined, JSON.stringify(savedAfter).slice(0, 300));
    const s4 = await created();
    await setModel(s4);
    const a3 = await turn(s4, `[[probe:write:${path.join(outside, "c.txt")}]]`, "once");
    row("a write outside in a NEW session: asks", a3.asks.join(" ; ") || "none");
    row("files outside", fs.readdirSync(outside).sort().join(","));
    // A session rule instead (what the bridge uses): PATCH appends or replaces, and does it stay in its session?
    const outside2 = path.join(root, "outside2");
    fs.mkdirSync(outside2);
    const s5 = await created();
    await setModel(s5);
    const rulesOf = async (id) => (await call("GET", `/session/${id}`)).json?.data?.permissions ?? [];
    const r0 = await rulesOf(s5);
    const pr = await call("PATCH", `/session/${s5}`, { permissions: [{ action: "external_directory", resource: `${outside2}/*`, effect: "allow" }] });
    const r1 = await rulesOf(s5);
    row("session PATCH with one rule", `${pr.status}: ${r0.length} → ${r1.length} rules`, undefined, `last=${JSON.stringify(r1[r1.length - 1])}`);
    const a5 = await turn(s5, `[[probe:write:${path.join(outside2, "d.txt")}]]`, "reject");
    row("a write outside2 in that session: asks", a5.asks.join(" ; ") || "none", "none");
    const s6 = await created();
    await setModel(s6);
    const a6 = await turn(s6, `[[probe:write:${path.join(outside2, "e.txt")}]]`, "reject");
    row("the same write in a NEW session: asks", a6.asks.join(" ; ") || "none", `external_directory:${outside2}/*`);
    row("saved permissions after the session rule", String(((await call("GET", `/permission/saved?${loc}`)).json?.data ?? []).length), "1");
    row("files outside2", fs.readdirSync(outside2).sort().join(","), "d.txt");
    await call("PATCH", `/session/${s5}`, { permissions: [{ action: "doom_loop", resource: "*", effect: "ask" }] });
    const r2 = await rulesOf(s5);
    row("a second PATCH with another rule (1.x appended)", r2.length === r1.length + 1 ? "appends" : "replaces", "replaces", `${r1.length} → ${r2.length} rules`);
    // /btw from a plan turn: does generate offer tools?
    const g2 = path.join(project, "w-generate.txt");
    const gw = await call("POST", `/session/${s1}/generate`, { prompt: `[[probe:write:${g2}]]` });
    row("generate with a write asked: the file", fs.existsSync(g2) ? "CREATED" : "absent", "absent", `status=${gw.status} text=${JSON.stringify(String(gw.json?.data?.text ?? JSON.stringify(gw.json)).slice(0, 80))}`);

    server.kill();
    model.close?.();
    const bad = lines.filter((l) => l.startsWith("FAIL"));
    console.log(bad.length ? `${bad.length} ROW(S) NOT AS EXPECTED — ${version}` : `ALL ${lines.filter((l) => l.startsWith("ok")).length} ROWS AS EXPECTED — ${version}; work ${root}`);
    process.exit(bad.length ? 1 : 0);
})().catch((error) => {
    console.log(`FAIL ${error.stack}`);
    process.exit(1);
});
