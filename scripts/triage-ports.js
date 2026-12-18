#!/usr/bin/env node
// Which suite groups still drive an OpenCode 1 fake (0.0.254): the data for the OpenCode 1
// removal (AGENTS §1). Run the suite with OCB_TRIAGE_LOG set, then this on the same file:
//
//   OCB_TRIAGE_LOG=/tmp/ocb-triage.jsonl node scripts/verify-chat-output.js
//   node scripts/triage-ports.js /tmp/ocb-triage.jsonl
//
// Every fake run (writeFake) is counted for the first check added after it, then summed
// by group code. `--version` runs are left out: the identity check, not a turn. A group
// with 1.x runs and none on the 2.x fake is still to port, or 1.x-only (it goes with the
// CLI): which of the two is a reading of the group, not of this table. The suite's own
// 1.x servers (v5, the J* servers) log each request on a 1.x path: the server-requests column.
"use strict";
const fs = require("node:fs");

const file = process.argv[2];
if (!file || !fs.existsSync(file) || !fs.existsSync(`${file}.checks`)) {
    console.error("usage: node scripts/triage-ports.js <OCB_TRIAGE_LOG file> (and its .checks beside it)");
    process.exit(2);
}
const lines = (f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
// Fakes of other programs, not OpenCode: `UP`'s fake VS Code CLI (`code --install-extension`).
const NOT_OPENCODE = new Set(["fake-code.js"]);
const runs = lines(file).filter((r) => !r.version && !NOT_OPENCODE.has(r.fake)).sort((a, b) => a.t - b.t);
const checks = lines(`${file}.checks`).sort((a, b) => a.t - b.t);
const code = (name) => name.match(/^([A-Z][A-Z0-9]{0,3})\s/)?.[1] ?? "?";
const groups = new Map();
const group = (c) => groups.get(c) ?? groups.set(c, { checks: 0, one: 0, hits: 0, two: 0, fakes: new Set(), first: Infinity }).get(c);
for (const [i, c] of checks.entries()) {
    const g = group(code(c.name));
    g.checks += 1;
    g.first = Math.min(g.first, i);
}
let at = 0;
for (const r of runs) {
    while (at < checks.length && checks[at].t < r.t) {
        at += 1;
    }
    const g = group(at < checks.length ? code(checks[at].name) : "(after the last check)");
    g[r.two ? "two" : r.http ? "hits" : "one"] += 1;
    if (!r.two) {
        g.fakes.add(r.fake);
    }
}
const rows = [...groups.entries()].sort((a, b) => a[1].first - b[1].first);
const onOne = rows.filter(([, g]) => g.one > 0 || g.hits > 0);
console.log(`${checks.length} checks · ${runs.filter((r) => !r.http).length} fake runs (no --version) · ${runs.filter((r) => r.http).length} 1.x server requests · ${rows.length} groups · ${onOne.length} groups drive a 1.x fake\n`);
console.log("| Group | Checks | 1.x runs | 1.x server requests | 2.x runs | 1.x fakes |");
console.log("| --- | --- | --- | --- | --- | --- |");
for (const [c, g] of onOne) {
    console.log(`| \`${c}\` | ${g.checks} | ${g.one} | ${g.hits} | ${g.two} | ${[...g.fakes].slice(0, 4).join(", ")}${g.fakes.size > 4 ? ", …" : ""} |`);
}
console.log(`\nNo 1.x run: ${rows.filter(([, g]) => g.one === 0 && g.hits === 0).map(([c]) => c).join(" ")}`);
