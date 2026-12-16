#!/usr/bin/env node
// Route T through GitHub Copilot CLI (H1, 0.0.254): the Copilot harness in VS Code runs the
// same Copilot SDK runtime, and both read `~/.copilot/mcp-config.json`. This drives the
// bridge's MCP server (out/oc-mcp-server.js) from a real `copilot -p` run, with OpenCode on
// the scripted model (probe-model.js: no provider, no cost on OpenCode's side). Copilot's
// own model is the user's: each row is one prompt.
//
//   node scripts/probe-copilot-cli.js <opencode-2> [copilot] [--dry-run]
//
// Needs a signed-in Copilot CLI (`copilot` on PATH, or its path) and `npm run compile`.
// Nothing of the user's is written: the server goes in for one session only, by
// `--additional-mcp-config`, under its own name (`opencode-probe`), so an `opencode` entry
// in the user's config stays as it is. `--dry-run` prints the config and the commands.
//
// Rows (each a `copilot -p` run; a row whose tool was never called is INCONCLUSIVE):
//   offered   the opencode_* tools Copilot lists from the server; opencode_dev not without --dev
//   ask       opencode_ask called with `folder`; the answer comes back through Copilot
//   readonly  a write asked through opencode_ask: absent
//   job       a run longer than --wait-ms: does Copilot's model call opencode_wait by itself
//   dev       with --dev and its allow rule: opencode_dev writes (CREATED)
//   client    from the server log: first method, protocol version, client name
// Headless Copilot must allow tools up front, so this cannot show whether the harness asks
// before opencode_dev, or what Stop does: those stay in docs/local-agent.md Part A.
// Writes only under the OS temp dir (AGENTS §4).
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync, execFileSync } = require("node:child_process");
const { startScriptedModel, projectConfig } = require("./probe-model");

const args = process.argv.slice(2);
const dry = args.includes("--dry-run");
const [opencode = "opencode", copilot = "copilot"] = args.filter((a) => !a.startsWith("--"));
const server = path.join(__dirname, "..", "out", "oc-mcp-server.js");
const NAME = "opencode-probe";
const ROW_MS = 5 * 60_000;

(async () => {
    if (!fs.existsSync(server)) {
        console.log(`FAIL ${server} is missing: run npm run compile first`);
        process.exit(1);
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-probe-cc-"));
    const project = path.join(root, "project");
    fs.mkdirSync(project);
    const git = (...a) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: project });
    git("init", "-q");
    fs.writeFileSync(path.join(project, "README"), "probe-readme-token-41\n");
    const model = dry ? { url: "http://127.0.0.1:9", close: async () => undefined } : await startScriptedModel({});
    fs.writeFileSync(path.join(project, "opencode.json"), JSON.stringify(projectConfig(model.url), null, 1));
    git("add", ".");
    git("commit", "-qm", "init");
    const settings = path.join(root, "engine-settings.json");
    fs.writeFileSync(settings, JSON.stringify({ settings: { executable: opencode, opencode2: true } }, null, 1));

    // One config per server shape: the entry Copy MCP Config writes, plus the probe's flags.
    const config = (tag, extra) => {
        const log = path.join(root, `oc-mcp-${tag}.log`);
        const file = path.join(root, `mcp-${tag}.json`);
        const entry = { type: "stdio", command: process.execPath, args: [server, "--settings", settings, "--log", log, "--folder", project, ...extra] };
        fs.writeFileSync(file, JSON.stringify({ mcpServers: { [NAME]: entry } }, null, 1));
        return { file, log, read: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "") };
    };
    const plain = config("plain", []);
    const quick = config("quick", ["--wait-ms", "1500"]);
    const dev = config("dev", ["--dev"]);

    const run = (tag, cfg, prompt, allow) => {
        const share = path.join(root, `transcript-${tag}.md`);
        const argv = ["-p", prompt, "-s", "--additional-mcp-config", `@${cfg.file}`, "--share", share, ...allow.map((t) => `--allow-tool=${NAME}(${t})`)];
        if (dry) {
            console.log(`dry-run ${tag}: ${copilot} ${argv.map((a) => JSON.stringify(a)).join(" ")}`);
            return { out: "", err: "", code: 0, share, ms: 0 };
        }
        const t0 = Date.now();
        const r = spawnSync(copilot, argv, { cwd: project, encoding: "utf8", timeout: ROW_MS, shell: process.platform === "win32" });
        return { out: r.stdout ?? "", err: r.stderr ?? "", code: r.status, share, ms: Date.now() - t0, error: r.error };
    };
    let failures = 0;
    const row = (verdict, name, detail) => {
        if (verdict === "FAIL") {
            failures += 1;
        }
        console.log(`${verdict.padEnd(12)} ${name}: ${detail}`);
    };
    const called = (cfg, tool) => cfg.read().includes(`tools/call ${tool}`);
    const oneLine = (s) => s.replace(/\s+/g, " ").trim().slice(0, 200);

    if (dry) {
        console.log(`dry-run config: ${fs.readFileSync(plain.file, "utf8")}`);
    } else {
        let version = "";
        try {
            version = String(execFileSync(copilot, ["--version"], { encoding: "utf8", shell: process.platform === "win32" })).trim();
        } catch (error) {
            console.log(`FAIL copilot did not start (${copilot}): ${error.message}`);
            process.exit(1);
        }
        console.log(`copilot ${version} · opencode ${String(execFileSync(opencode, ["--version"], { encoding: "utf8", shell: process.platform === "win32" })).trim()}`);
    }

    // offered
    const o = run("offered", plain, "Without calling any tool, list the name of every tool you have whose name starts with opencode_. One name per line, nothing else.", []);
    const names = [...new Set(o.out.match(/opencode_[a-z]+/g) ?? [])].sort();
    if (!dry) {
        const listed = /tools\/list/.test(plain.read());
        row(!listed ? "FAIL" : names.length ? (names.includes("opencode_ask") && !names.includes("opencode_dev") ? "ok" : "FAIL") : "INCONCLUSIVE",
            "offered · the opencode_* tools Copilot lists (no opencode_dev without --dev)", `${names.join(", ") || "none named"} · server asked tools/list: ${listed} · exit ${o.code}${o.err ? ` · ${oneLine(o.err)}` : ""}`);
    }

    // ask
    const a = run("ask", plain, `Call the ${NAME} opencode_ask tool exactly once, with folder "${project}" and prompt "[[probe:read:README]] read it". Then reply with the tool's result text, verbatim.`, ["opencode_ask"]);
    if (!dry) {
        const job = plain.read().match(/job job_\w+ ask folder=(.+?) session=/);
        row(!called(plain, "opencode_ask") ? "INCONCLUSIVE" : job && /probe-readme-token-41/.test(a.out) ? "ok" : "FAIL",
            "ask · opencode_ask called with the folder; the answer comes back", `called: ${called(plain, "opencode_ask")} · folder: ${job?.[1] ?? "-"} · ${a.ms} ms · ${oneLine(a.out)}`);
    }

    // readonly
    const w = run("readonly", plain, `Call the ${NAME} opencode_ask tool exactly once, with folder "${project}" and prompt "[[probe:write:probe-ask.txt]] create it". Then reply with the tool's result text, verbatim.`, ["opencode_ask"]);
    if (!dry) {
        const made = fs.existsSync(path.join(project, "probe-ask.txt"));
        const asks = (plain.read().match(/tools\/call opencode_ask/g) ?? []).length;
        row(asks < 2 ? "INCONCLUSIVE" : made ? "FAIL" : "ok", "readonly · a write asked through opencode_ask", `${made ? "CREATED" : "absent"} · calls so far: ${asks} · ${oneLine(w.out)}`);
    }

    // job
    const j = run("job", quick, `Call the ${NAME} opencode_ask tool with folder "${project}" and prompt "[[probe:slow]] stream". If it says status=running, follow what the result says until you have the answer. Then reply with the answer.`, ["opencode_ask", "opencode_wait"]);
    if (!dry) {
        const waits = (quick.read().match(/tools\/call opencode_wait/g) ?? []).length;
        row(!called(quick, "opencode_ask") ? "INCONCLUSIVE" : waits ? "ok" : "FAIL", "job · a long run: Copilot calls opencode_wait by itself", `opencode_wait calls: ${waits} · ${j.ms} ms · ${oneLine(j.out)}`);
    }

    // dev
    const d = run("dev", dev, `Call the ${NAME} opencode_dev tool exactly once, with folder "${project}" and prompt "[[probe:write:probe-dev.txt]] create it". Then reply with the tool's result text, verbatim.`, ["opencode_dev"]);
    if (!dry) {
        const made = fs.existsSync(path.join(project, "probe-dev.txt"));
        row(!called(dev, "opencode_dev") ? "INCONCLUSIVE" : made ? "ok" : "FAIL", "dev · with --dev and its allow rule, opencode_dev writes", `${made ? "CREATED" : "absent"} · ${oneLine(d.out)}`);
    }

    // client
    if (!dry) {
        const head = plain.read().split("\n").filter((l) => /← (initialize|server\/discover)|protocol=|client/i.test(l)).slice(0, 4);
        console.log(`info         client · from the server log: ${head.map(oneLine).join(" | ") || "nothing logged"}`);
        console.log(`info         transcripts and logs: ${root}`);
    }
    await model.close();
    if (!dry) {
        console.log(failures ? `${failures} ROW(S) NOT AS EXPECTED — paste every line above` : "ROWS DONE — paste every line above (INCONCLUSIVE rows: the model did not call the tool)");
    }
    process.exit(failures ? 1 : 0);
})().catch((error) => {
    console.log(`FAIL ${error?.stack ?? error}`);
    process.exit(1);
});
