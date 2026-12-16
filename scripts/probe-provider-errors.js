#!/usr/bin/env node
// What a provider error looks like on OpenCode 2's event stream (0.0.253), against a REAL
// 2.x binary and the scripted model (probe-model.js). Raw HTTP, not out/: it measures the
// frames the bridge's translator (v2-events.ts) and rate-limit handoff read.
//
//   node scripts/probe-provider-errors.js <path-to-opencode-2>
//
// Rows:
//   quota      429 `insufficient_quota` on every call: how many model calls, any retry
//              frame, and the run's failure frame (its error object, printed raw)
//   ratelimit  control: 429 rate_limit_error once, then text: a retry frame, then success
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
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-probe-pe-"));
    const home = path.join(root, "home");
    const project = path.join(root, "project");
    fs.mkdirSync(home);
    fs.mkdirSync(project);
    const git = (...a) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: project });
    git("init", "-q");
    fs.writeFileSync(path.join(project, "README"), "probe\n");
    const model = await startScriptedModel({});
    fs.writeFileSync(path.join(project, "opencode.json"), JSON.stringify(projectConfig(model.url), null, 1));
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
    const version = String(execFileSync(exe, ["--version"], { env })).trim();
    console.log(`opencode ${version}`);
    let failures = 0;
    const row = (ok, name, detail) => {
        if (!ok) {
            failures += 1;
        }
        console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${detail}`);
    };
    // One prompt, then every frame of this session until its run ends (or 90 s).
    const run = async (text) => {
        const id = await created();
        await setModel(id);
        const from = events.length;
        const callsBefore = model.calls.length;
        const posted = await call("POST", `/session/${id}/prompt`, { text });
        const started = Date.now();
        let end;
        while (Date.now() - started < 90000 && !end) {
            end = events.slice(from).find((e) => /^session\.execution\.(succeeded|failed|interrupted)$/.test(typeOf(e)) && dataOf(e).sessionID === id);
            await delay(100);
        }
        const mine = events.slice(from).filter((e) => dataOf(e).sessionID === id);
        // The agent's own calls carry tools; a title request quotes the prompt too, with none.
        const chat = model.calls.slice(callsBefore).filter((c) => /\/chat\/completions$/.test(c.path ?? "") && c.scenario?.kind === "action" && c.tools.length);
        return { id, posted: posted.status, end, ms: Date.now() - started, types: [...new Set(mine.map(typeOf))], retries: mine.filter((e) => typeOf(e) === "session.retry.scheduled"), chat };
    };

    const q = await run("[[probe:quota]] hi");
    row(Boolean(q.end), "quota · the run ends", q.end ? `${typeOf(q.end)} after ${q.ms} ms` : `no end in ${q.ms} ms`);
    row(q.chat.length === 1, "quota · the agent's model calls (1 = not retried)", String(q.chat.length));
    row(q.retries.length === 0, "quota · retry frames", String(q.retries.length));
    console.log(`info quota · failure frame: ${JSON.stringify(dataOf(q.end) ?? {}).slice(0, 700)}`);
    console.log(`info quota · frames: ${q.types.join(" ")}`);

    const r = await run("[[probe:ratelimit:1]] hi");
    row(r.retries.length >= 1, "control: ratelimit · a retry frame", `${r.retries.length} · ${JSON.stringify(dataOf(r.retries[0] ?? {})).slice(0, 300)}`);
    row(typeOf(r.end) === "session.execution.succeeded", "control: ratelimit · then the run succeeds", `${typeOf(r.end) ?? "none"} after ${r.ms} ms`);

    console.log(failures ? `${failures} ROW(S) NOT AS EXPECTED — opencode ${version}; work ${root}` : `ALL 5 ROWS AS EXPECTED — opencode ${version}; work ${root}`);
    server.kill();
    await model.close();
    process.exit(failures ? 1 : 0);
})().catch((error) => {
    console.log(`FAIL ${error?.stack ?? error}`);
    process.exit(1);
});
