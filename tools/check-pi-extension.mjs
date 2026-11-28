#!/usr/bin/env node
// What the shipped pi extension does, checked without a model.
//
// The extension is the only carrier that names the current activity to the agent
// on every turn, and it runs inside a process we cannot unit-test from cargo. So
// this asks the file itself, with a fake `pi` that records what the handlers
// return: the header path, the per-turn line, the change notice, the stale nudge,
// the tool, and the fail-open cases.
//
//   node tools/check-pi-extension.ts            # or: ./tools/probe-activity.sh --offline
//
// It needs node >= 22 (type stripping) and a `typebox` it can resolve, which the
// pi install provides; the probe links it beside a copy of the file.

import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, copyFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..");
const extension = join(repo, "harness/pi.ts");

/// Where pi's own `node_modules` lives, so a copy of the extension can import
/// `typebox` exactly as it does inside the agent.
function piNodeModules() {
  const candidates = [
    process.env.PI_NODE_MODULES,
    "/usr/lib/node_modules/@earendil-works/pi-coding-agent/node_modules",
    "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/node_modules",
  ].filter(Boolean);
  for (const path of candidates) {
    if (existsSync(join(path, "typebox"))) return path;
  }
  throw new Error(
    `no pi install to borrow typebox from; set PI_NODE_MODULES to one of ${candidates.join(", ")}`,
  );
}

/// A live file shaped like the one the worker writes.
function liveFile(activity, extra = {}) {
  const words = [
    { key: "explore", label: "exploring", icon: "compass", tone: "info", when: "reading before writing" },
    { key: "code", label: "coding", icon: "code", tone: "neutral", when: "writing the change" },
    { key: "test", label: "testing", icon: "flask-conical", tone: "success", when: "proving it" },
  ];
  return {
    session_id: "cf11af87da7e4bf0",
    generated_at: "2026-11-29T10:00:00Z",
    enabled: true,
    targets: [{ kind: "header", name: "X-AoE-Tags", value: `aoe,activity:${activity.value ?? ""}` }],
    activity: {
      session: "cf11af87da7e4bf0",
      family: "default",
      source: "built-in",
      value: activity.value ?? null,
      label: activity.label ?? null,
      note: activity.note ?? "",
      nudge: 3,
      words,
      ...extra,
    },
  };
}

/// Load the extension with a fake `pi`, a fresh live file, and a fake binary.
async function load(dir, live, exec = {}) {
  const livePath = join(dir, "live.json");
  writeFileSync(livePath, typeof live === "string" ? live : JSON.stringify(live));
  const handlers = new Map();
  const tools = new Map();
  const execs = [];
  const pi = {
    on(event, handler) {
      handlers.set(event, handler);
    },
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    async exec(command, args) {
      execs.push([command, ...args]);
      return {
        code: exec.code ?? 0,
        stdout: exec.code ? "" : "activity code (coding)\n",
        stderr: exec.code ? "no such word `nonsense`" : "",
        command,
        args,
      };
    },
  };
  process.env.AOE_LLM_TAGS_LIVE = livePath;
  // `bin: null` is a launch that exported no binary at all, which is what a
  // session started before this milestone looks like.
  if (exec.bin === null) delete process.env.AOE_LLM_TAGS_BIN;
  else process.env.AOE_LLM_TAGS_BIN = "/opt/plugin/bin/aoe-llm-tags";
  // A fresh module per case: the extension caches the file and its own state.
  const copy = join(dir, `pi-${Math.random().toString(16).slice(2)}.ts`);
  copyFileSync(extension, copy);
  const { default: install } = await import(copy);
  install(pi);
  return { handlers, tools, execs, livePath };
}

const results = [];
function check(name, run) {
  results.push([name, run]);
}

const dir = mkdtempSync(join(tmpdir(), "aoe-pi-"));
try {
  symlinkSync(piNodeModules(), join(dir, "node_modules"));

  check("headers come from the live file", async () => {
    const { handlers } = await load(dir, liveFile({ value: "code", label: "coding" }));
    const event = { headers: {} };
    handlers.get("before_provider_headers")(event);
    assert.deepEqual(event.headers, { "X-AoE-Tags": "aoe,activity:code" });
  });

  check("a revoked extension sends nothing", async () => {
    const live = liveFile({ value: "code", label: "coding" });
    live.enabled = false;
    const { handlers } = await load(dir, live);
    const event = { headers: {} };
    handlers.get("before_provider_headers")(event);
    assert.deepEqual(event.headers, {});
  });

  check("a half-written live file loses the tag, not the request", async () => {
    const { handlers, tools } = await load(dir, '{"enabled":true,"targets":[{"kind":"hea');
    const event = { headers: {} };
    handlers.get("before_provider_headers")(event);
    assert.deepEqual(event.headers, {});
    assert.deepEqual(handlers.get("context")({ messages: [] }), undefined);
    const shown = await tools.get("aoe_activity").execute("id", { show: true });
    assert.match(shown.content[0].text, /no live file/);
  });

  check("the run's prompt names the value, the family and the words", async () => {
    const { handlers } = await load(dir, liveFile({ value: "test", label: "testing" }));
    const event = { systemPromptOptions: {} };
    handlers.get("before_agent_start")(event);
    const line = event.systemPromptOptions.sections["aoe-activity"];
    assert.match(line, /`test`/);
    assert.match(line, /default family/);
    assert.match(line, /explore, code, test/);
  });

  check("no activity set is a sentence, not an absence", async () => {
    const { handlers } = await load(dir, liveFile({}));
    const event = { systemPromptOptions: {} };
    handlers.get("before_agent_start")(event);
    assert.match(event.systemPromptOptions.sections["aoe-activity"], /no activity set/);
  });

  check("a changed value is said once, not every request", async () => {
    const { handlers, livePath } = await load(dir, liveFile({ value: "code", label: "coding" }));
    // The run start tells the model `code`.
    handlers.get("before_agent_start")({ systemPromptOptions: {} });
    const first = handlers.get("context")({ messages: [] });
    assert.equal(first, undefined, "the value was already announced at run start");
    // The session moves on; the next request says so, and only once.
    writeFileSync(livePath, JSON.stringify(liveFile({ value: "test", label: "testing" })));
    const changed = handlers.get("context")({ messages: [] });
    assert.equal(changed.messages.length, 1);
    assert.equal(changed.messages[0].role, "system");
    assert.match(changed.messages[0].content, /`test`/);
    assert.equal(handlers.get("context")({ messages: [] }), undefined);
  });

  check("a stale value is nudged once per nudge window, and never written", async () => {
    const { handlers, execs } = await load(dir, liveFile({ value: "test", label: "testing" }));
    handlers.get("before_agent_start")({ systemPromptOptions: {} });
    const end = handlers.get("tool_execution_end");
    for (let turn = 1; turn <= 3; turn += 1) end({});
    const nudged = handlers.get("context")({ messages: [] });
    assert.equal(nudged.messages.length, 1);
    assert.match(nudged.messages[0].content, /still `test` after 3 tool turns/);
    // Not again on the next request: a reminder per request is noise.
    assert.equal(handlers.get("context")({ messages: [] }), undefined);
    // And nothing was set: a nudge states a fact and stops.
    assert.deepEqual(execs, []);
    for (let turn = 4; turn <= 6; turn += 1) end({});
    assert.match(handlers.get("context")({ messages: [] }).messages[0].content, /after 6 tool turns/);
  });

  check("a nudge of 0 never fires", async () => {
    const live = liveFile({ value: "test", label: "testing" }, { nudge: 0 });
    const { handlers } = await load(dir, live);
    handlers.get("before_agent_start")({ systemPromptOptions: {} });
    const end = handlers.get("tool_execution_end");
    for (let turn = 1; turn <= 50; turn += 1) end({});
    assert.equal(handlers.get("context")({ messages: [] }), undefined);
  });

  check("the tool writes through this plugin's own binary", async () => {
    const { tools, execs } = await load(dir, liveFile({ value: "code", label: "coding" }));
    const result = await tools.get("aoe_activity").execute("id", { value: "test" });
    assert.deepEqual(execs, [["/opt/plugin/bin/aoe-llm-tags", "activity", "test"]]);
    assert.equal(result.isError, undefined);
    assert.match(result.content[0].text, /`code`|`test`/, "the reply says where it stands");
  });

  check("clear is the CLI's clear", async () => {
    const { tools, execs } = await load(dir, liveFile({ value: "code", label: "coding" }));
    await tools.get("aoe_activity").execute("id", { clear: true });
    assert.deepEqual(execs, [["/opt/plugin/bin/aoe-llm-tags", "activity", "--clear"]]);
  });

  check("show changes nothing", async () => {
    const { tools, execs } = await load(dir, liveFile({ value: "code", label: "coding" }));
    const result = await tools.get("aoe_activity").execute("id", { show: true });
    assert.deepEqual(execs, []);
    assert.match(result.content[0].text, /`code`/);
    assert.match(result.content[0].text, /explore, code, test/);
  });

  check("a word the family refuses is reported as a failure", async () => {
    // The binary is the thing that validates, so its refusal is the answer: the
    // agent has to see it as an error, not as a silent no-op it repeats.
    const { tools, execs } = await load(dir, liveFile({ value: "code", label: "coding" }), {
      code: 2,
    });
    const result = await tools.get("aoe_activity").execute("id", { value: "nonsense" });
    assert.deepEqual(execs, [["/opt/plugin/bin/aoe-llm-tags", "activity", "nonsense"]]);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /not changed \(exit 2\)/);
    assert.match(result.content[0].text, /no such word/);
  });

  check("a launch with no binary still offers the tool, and says where to look", async () => {
    const { tools } = await load(dir, liveFile({ value: "code", label: "coding" }), {
      bin: null,
    });
    const result = await tools.get("aoe_activity").execute("id", { value: "test" });
    assert.equal(result.isError, undefined);
    assert.match(result.content[0].text, /AOE_LLM_TAGS_BIN/);
    assert.match(result.content[0].text, /aoe-llm-tags activity/);
  });

  check("the tool is registered with a snippet and a guideline", async () => {
    const { tools } = await load(dir, liveFile({ value: "code", label: "coding" }));
    const tool = tools.get("aoe_activity");
    assert.ok(tool, "the tool exists");
    assert.equal(tool.name, "aoe_activity");
    assert.match(tool.promptSnippet, /activity/);
    assert.ok(tool.promptGuidelines.some((line) => line.includes("aoe_activity")));
    assert.ok(tool.parameters, "a schema, so the model sees the fields");
  });

  let failed = 0;
  for (const [name, run] of results) {
    try {
      await run();
      console.log(`ok   ${name}`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL ${name}\n     ${error.message}`);
    }
  }
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exitCode = failed === 0 ? 0 : 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
