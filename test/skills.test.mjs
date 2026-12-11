import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { Value } from "typebox/value";
import piFactorio from "../src/index.ts";
import { questionnaireSchema, validationError } from "../src/features/ask/questions.ts";
import { discoverAgents } from "../src/features/subagents/agents.ts";
import { compileIsolatedWorkflow } from "../src/features/workflow/isolated.ts";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const skillsRoot = new URL("../skills/", import.meta.url);
const skills = Object.fromEntries(["ask", "permissions", "subagents", "todos", "workflows"].map((feature) => {
  const directory = new URL(`factorio-${feature}/`, skillsRoot);
  const url = new URL("SKILL.md", directory);
  return [feature, { url, text: readFileSync(url, "utf8") }];
}));
const documents = new Map(readdirSync(skillsRoot, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
  .map((entry) => {
    const url = pathToFileURL(join(entry.parentPath, entry.name));
    return [url.href, readFileSync(url, "utf8")];
  }));
const reference = (feature, name) => documents.get(new URL(`references/${name}.md`, skills[feature].url).href);
const codeExamples = (text, lang) => [...text.matchAll(new RegExp(`\`\`\`${lang}\\n([\\s\\S]*?)\\n\`\`\``, "g"))].map(([, code]) => code);
const tableKeys = (text) => [...text.matchAll(/^\| `([^`]+)` \|/gm)].map(([, key]) => key).sort();

function headingId(heading) {
  return heading.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-");
}

test("Factorio delegation guidance describes tool use without a separate user-request gate", async () => {
  const tools = [];
  await piFactorio({
    registerCommand() {}, registerFlag() {},
    registerTool: (tool) => tools.push(tool),
    events: { on: () => () => {} }, on() {},
  });
  const requestGates = [
    /\b(?:on|at) (?:(?:the )?user(?:['’]s)? )?(?:explicit )?request\b/i,
    /\b(?:only (?:delegate )?when|unless) the user (?:asks|asked|requests|requested|wants)\b/i,
    /\b(?:if requested|only when asked|user-requested|explicit user request)\b/i,
  ];
  const checkGuidance = (text, location) => {
    for (const gate of requestGates) assert.doesNotMatch(text, gate, location);
  };
  const delegationTools = tools.filter(({ name }) => name === "subagent" || name.startsWith("workflow_") || name === "list_factorio_workflows");
  assert.ok(delegationTools.some(({ name }) => name === "subagent"));
  assert.ok(delegationTools.some(({ name }) => name === "workflow_run"));
  assert.equal(tools.some(({ name }) => name === "subagent_run"), false, "legacy subagent_run alias must not be registered");
  for (const { name, description, promptSnippet, promptGuidelines, parameters } of delegationTools) {
    checkGuidance(JSON.stringify({ description, promptSnippet, promptGuidelines, parameters }), name);
  }
  for (const [path, text] of documents) {
    if (/factorio-(?:subagents|workflows)\//.test(path)) checkGuidance(text, path);
  }
});

test("every registered Factorio tool and command is named in the bundled skills", async () => {
  const commands = [];
  const tools = [];
  await piFactorio({
    registerCommand: (name) => commands.push(`/${name}`),
    registerTool: ({ name }) => tools.push(name), registerFlag() {},
    events: { on: () => () => {} }, on() {},
  });
  assert.ok(commands.length > 0 && tools.length > 0, "Factorio registration did not run");
  assert.deepEqual(manifest.pi.skills, ["./skills"]);
  const guidance = [...documents.values()].join("\n");
  for (const name of [...commands, ...tools, "ask_supervisor", "structured_output", "task_update", "notes"]) {
    // Match an entire code token or a call, not a substring of a different tool.
    assert.ok(guidance.includes(`\`${name}\``) || guidance.includes(`\`${name}(`), `No skill documents ${name}`);
  }
});

test("local links resolve within the packaged skills and every reference is discoverable", () => {
  assert.ok(manifest.files.includes("skills/"));
  const visited = new Set();
  const queue = Object.values(skills).map(({ url }) => url.href);
  while (queue.length) {
    const url = queue.shift();
    if (visited.has(url)) continue;
    visited.add(url);
    const links = [...documents.get(url).matchAll(/\[[^\]\n]+\]\(([^)\s]+)\)/g)];
    for (const [, path] of links) {
      if (/^https?:\/\//.test(path)) continue;
      const target = new URL(path, url);
      const fragment = decodeURIComponent(target.hash.slice(1));
      target.hash = "";
      assert.ok(documents.has(target.href), `Missing skill reference ${path} from ${url}`);
      if (fragment) {
        const headings = [...documents.get(target.href).matchAll(/^#{1,6}\s+(.+)$/gm)];
        assert.ok(headings.some(([, heading]) => headingId(heading) === fragment), `Missing section ${path} from ${url}`);
      }
      queue.push(target.href);
    }
  }
  assert.deepEqual([...visited].sort(), [...documents.keys()].sort());
});

test("the Ask reference example passes the tool schema and questionnaire validation", () => {
  const [source] = codeExamples(reference("ask", "contract"), "js");
  const example = runInNewContext(source, { questionnaire: (args) => args });
  assert.ok(Value.Check(questionnaireSchema, example));
  assert.equal(validationError(example.questions), undefined);
});

test("the profile reference lists each supported YAML key and its example is discoverable by Pi Factorio", async () => {
  const frontmatter = reference("subagents", "frontmatter");
  assert.deepEqual(tableKeys(frontmatter), [
    "allowOverride", "completionGuard", "defaultContext", "defaultReads", "description", "extensions", "fallbackModels",
    "inheritProjectContext", "inheritSkills", "maxSubagentDepth", "memory", "model", "modelCategory", "name", "package",
    "skillPath", "skills", "subagentOnlyExtensions", "systemPromptMode", "thinking", "timeoutMs", "toolBudget", "tools", "turnBudget",
  ].sort());
  const [profile] = codeExamples(frontmatter, "markdown");
  const [groupProfile] = codeExamples(reference("workflows", "recovery"), "markdown");
  assert.ok(profile);
  assert.ok(groupProfile);
  const project = mkdtempSync(join(tmpdir(), "factorio-skill-profile-"));
  try {
    const dir = join(project, ".pi", "extensions", "pi-factorio", "agents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "example.md"), profile);
    writeFileSync(join(dir, "note-summarizer.md"), groupProfile);
    const { agents, errors } = await discoverAgents(project, true, join(project, "no-personal-profiles"));
    assert.deepEqual(errors, []);
    assert.equal(agents.length, 2);
    const agent = agents.find(({ name }) => name === "requirements-reviewer");
    const groupAgent = agents.find(({ name }) => name === "note-summarizer");
    assert.deepEqual(groupAgent.tools, []);
    assert.deepEqual(groupAgent.extensions, []);
    assert.equal(groupAgent.defaultContext, "fresh");
    assert.equal(groupAgent.inheritProjectContext, false);
    assert.notEqual(groupAgent.inheritSkills, true);
    assert.equal(agent.name, "requirements-reviewer");
    assert.deepEqual(agent.tools, []);
    assert.deepEqual(agent.extensions, []);
    assert.equal(agent.allowOverride, false);
    assert.deepEqual(agent.turnBudget, { maxTurns: 8, graceTurns: 1 });
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("the unified workflow validator accepts source and exposes no saved-validation alias", async () => {
  let validator;
  const tools = [];
  await piFactorio({
    registerCommand() {}, registerFlag() {},
    registerTool(tool) { tools.push(tool); if (tool.name === "workflow_validate") validator = tool; },
    events: { on: () => () => {} }, on() {},
  });
  assert.equal(tools.filter(({ name }) => name === "workflow_validate").length, 1);
  assert.equal(tools.some(({ name }) => name === "workflow_validate_saved"), false, "saved scripts share workflow_validate");
  const [json] = codeExamples(reference("workflows", "calls"), "json");
  const args = JSON.parse(json);
  assert.deepEqual(Object.keys(args), ["source"]);
  assert.ok(Value.Check(validator.parameters, args));
  const ctx = { cwd: process.cwd(), isProjectTrusted: () => false };
  const result = await validator.execute("skill-example", args, undefined, undefined, ctx);
  assert.equal(result.details.valid, true);
  assert.equal(result.details.meta.name, "preview");
  const mixed = await validator.execute("skill-example", { ...args, name: "preview" }, undefined, undefined, ctx);
  assert.equal(mixed.details.valid, false);
  assert.match(mixed.details.diagnostics[0].message, /exactly one of source.*name/);
});

test("the workflow references cover metadata and their examples compile and join results", async () => {
  const authoring = reference("workflows", "authoring");
  assert.deepEqual(tableKeys(authoring.split("## Runtime and activities")[0]), [
    "agentReplay", "description", "isolated", "name", "parallelRelaunch", "phases", "recoverable", "tools",
  ]);
  const [starter] = codeExamples(skills.workflows.text, "js");
  const [state, structured] = codeExamples(authoring, "js");
  const stateWorkflow = compileIsolatedWorkflow(state);
  assert.deepEqual(stateWorkflow.grants, ["workflow_state"]);
  const operations = [];
  assert.deepEqual(await stateWorkflow.compiled.run(undefined, {
    dispatch: ({ name, input }) => {
      assert.equal(name, "workflow_state");
      operations.push(JSON.parse(JSON.stringify(input)));
      return input.op === "get" ? { found: false } : { ok: true, revision: 1 };
    },
  }), { status: "completed", value: { ok: true, revision: 1 } });
  assert.deepEqual(operations, [
    { op: "get", key: "review/status" },
    { op: "set", key: "review/status", value: { done: true }, expectedRevision: null },
  ]);
  const [group] = codeExamples(reference("workflows", "recovery"), "js");
  assert.deepEqual(compileIsolatedWorkflow(starter).grants, ["read"]);
  const structuredWorkflow = compileIsolatedWorkflow(`export const meta = { name: "test", description: "Structured example", isolated: true, tools: ["subagent"] };\n${structured}`);
  assert.deepEqual(structuredWorkflow.grants, ["subagent"]);
  const output = await structuredWorkflow.compiled.run({ agent: "example" }, {
    dispatch: () => assert.fail("the example should not call a direct Pi tool"),
    dispatchAgent: ({ name, input }) => {
      assert.equal(name, "subagent");
      assert.equal(input.tasks.length, 1);
      const [task] = input.tasks;
      assert.equal(task.key, "review");
      assert.deepEqual(task.outputSchema.required, ["verdict"]);
      return [{ status: "completed", value: { verdict: "pass" } }];
    },
  });
  assert.deepEqual(output, { status: "completed", value: "pass" });
  const { compiled, grants } = compileIsolatedWorkflow(group);
  assert.deepEqual(grants, ["subagent"]);
  assert.equal(compiled.meta.parallelRelaunch, true);
  const groups = [];
  const report = await compiled.run({ reviewer: "note-summarizer", a: "One", b: "Two" }, {
    dispatch: () => assert.fail("the relaunch example should not call a direct Pi tool"),
    dispatchAgent: ({ name, input }) => {
      assert.equal(name, "subagent");
      groups.push(input.tasks.map(({ key }) => key));
      return input.tasks.map(({ task }) => ({ status: "completed", value: task }));
    },
  });
  assert.deepEqual(groups, [["review-a", "review-b"], ["report"]]);
  assert.deepEqual(report, { status: "completed", value: "Combine: Review One\nReview Two" });
});
