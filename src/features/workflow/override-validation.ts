import type { AnyNode, Node } from "acorn";
import { childOverridesSchema, readChildOverrides } from "../../core/child-overrides.ts";
import { discoverAgents } from "../subagents/agents.ts";
import { resolveProfileOverrides } from "../subagents/prepare.ts";

export type OverrideDiagnostic = { code: "override"; severity: "warning" | "error"; message: string; line?: number; column?: number };
const dynamic = Symbol("not a static JSON value");
type StaticJson = null | boolean | number | string | StaticJson[] | { [key: string]: StaticJson };
function directToolMember(node: AnyNode): string | undefined {
  if (node.type !== "MemberExpression" || node.object.type !== "Identifier" || node.object.name !== "tools") return;
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  if (node.computed && node.property.type === "Literal" && typeof node.property.value === "string") return node.property.value;
}

function children(node: AnyNode): AnyNode[] {
  const result: AnyNode[] = [];
  for (const field of Object.values(node)) {
    for (const child of Array.isArray(field) ? field : [field]) {
      if (child && typeof child.type === "string" && typeof child.start === "number") result.push(child);
    }
  }
  return result;
}

function propertyName(prop: Extract<AnyNode, { type: "Property" }>): string | undefined {
  if (!prop.computed && prop.key.type === "Identifier") return prop.key.name;
  if (prop.key.type === "Literal" && (typeof prop.key.value === "string" || typeof prop.key.value === "number")) return String(prop.key.value);
}

/** Read the final literal property; a later spread/computed key may replace it. */
function field(object: Extract<AnyNode, { type: "ObjectExpression" }>, key: string) {
  for (let i = object.properties.length - 1; i >= 0; i--) {
    const prop = object.properties[i];
    if (prop.type === "SpreadElement") return dynamic;
    const name = propertyName(prop);
    if (name === undefined) return dynamic;
    if (name === key) return prop.kind === "init" && !prop.method ? prop.value : dynamic;
  }
  return undefined;
}

function literal(node: AnyNode | undefined, depth = 0): StaticJson | typeof dynamic {
  if (!node || depth > 8) return dynamic;
  if (node.type === "Literal") {
    const { value } = node;
    return value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) ? value : dynamic;
  }
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.cooked ?? dynamic;
  if (node.type === "UnaryExpression" && node.operator === "-" && node.argument.type === "Literal" && typeof node.argument.value === "number") return -node.argument.value;
  if (node.type === "ArrayExpression") {
    const values: StaticJson[] = [];
    for (const entry of node.elements) {
      const val = literal(entry ?? undefined, depth + 1);
      if (val === dynamic) return dynamic;
      values.push(val);
    }
    return values;
  }
  if (node.type === "ObjectExpression") {
    const result: Record<string, StaticJson> = Object.create(null);
    for (const prop of node.properties) {
      if (prop.type !== "Property" || prop.kind !== "init" || prop.method) return dynamic;
      const name = propertyName(prop);
      if (name === undefined || (!prop.computed && name === "__proto__")) return dynamic;
      const val = literal(prop.value, depth + 1);
      if (val === dynamic) return dynamic;
      result[name] = val;
    }
    return result;
  }
  return dynamic;
}

/** Only inspect direct calls. Never evaluate script code or perform launch preparation. */
export async function inspectWorkflowOverrides(statements: readonly AnyNode[], cwd: string, trusted: () => boolean, isolated: boolean, signal?: AbortSignal) {
  const candidates: { node: Node; warningOnly?: string; agent?: string; fields?: string[]; invalidField?: boolean; value?: StaticJson | typeof dynamic; partial?: Record<string, StaticJson> }[] = [];
  let truncated = false;
  let ambiguousTools = false;
  const add = (candidate: typeof candidates[number]) => {
    if (candidates.length < 24) candidates.push(candidate);
    else truncated = true;
  };
  const defer = (node: Node) => add({ node, warningOnly: "Computed agent request; any overrides will be checked at runtime." });
  const inspectTask = (node: AnyNode) => {
    if (node.type !== "ObjectExpression") return defer(node);
    const override = field(node, "overrides");
    if (override === undefined) return;
    if (override === dynamic) return defer(node);
    const agentNode = field(node, "agent");
    const agent = agentNode !== dynamic ? literal(agentNode) : dynamic;
    const fields = override.type === "ObjectExpression" ? [...new Set(override.properties.flatMap((prop) => {
      const name = prop.type === "Property" && propertyName(prop);
      return typeof name === "string" && (name !== "__proto__" || (prop.type === "Property" && prop.computed)) ? [name] : [];
    }))] : undefined;
    const value = literal(override);
    // Keep unambiguous literal fields even when a sibling uses runtime inputs.
    const partial: Record<string, StaticJson> = Object.create(null);
    if (override.type === "ObjectExpression" && value === dynamic) {
      for (const name of Object.keys(childOverridesSchema.properties)) {
        const expr = field(override, name);
        const entry = expr === dynamic ? dynamic : literal(expr);
        if (entry !== dynamic) partial[name] = entry;
      }
    }
    add({ node: override, agent: typeof agent === "string" && /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(agent) ? agent : undefined,
      value, partial: fields ? partial : undefined, invalidField: fields?.some((name) => !Object.hasOwn(childOverridesSchema.properties, name)),
      fields: fields?.filter((name) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)).slice(0, 24) });
  };
  const inspectList = (node: AnyNode) => {
    if (node.type !== "ArrayExpression") return defer(node);
    for (const entry of node.elements) if (entry) inspectTask(entry);
  };
  const stack = [...statements].reverse().map((node) => ({ node, parent: undefined as AnyNode | undefined }));
  while (stack.length) {
    signal?.throwIfAborted();
    const { node, parent } = stack.pop()!;
    if (node.type === "Identifier" && node.name === "tools"
      && !(parent?.type === "MemberExpression" && !parent.computed && parent.property === node)
      && !(parent?.type === "Property" && !parent.computed && !parent.shorthand && parent.key === node)
      && !(parent?.type === "MemberExpression" && parent.object === node && directToolMember(parent) !== undefined)) ambiguousTools = true;
    if (node.type === "MemberExpression" && directToolMember(node) === "subagent" && !(parent?.type === "CallExpression" && parent.callee === node)) ambiguousTools = true;
    if (node.type === "CallExpression" && directToolMember(node.callee) === "subagent") {
      const input = node.arguments[0];
      if (input?.type === "ObjectExpression") {
        const tasks = field(input, "tasks");
        if (tasks === dynamic) defer(input);
        else if (tasks) inspectList(tasks);
      } else if (input) defer(input);
    }
    const nested = children(node);
    for (let i = nested.length - 1; i >= 0; i--) stack.push({ node: nested[i], parent: node });
  }

  const diagnostics: OverrideDiagnostic[] = [];
  const report = (node: Node, severity: OverrideDiagnostic["severity"], message: string) => {
    const loc = node.loc?.start;
    diagnostics.push({ code: "override", severity, message: message.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "?").slice(0, 1024),
      ...(loc && { line: loc.line, column: loc.column + 1 }) });
  };
  const catalog = !ambiguousTools && candidates.some(({ agent }) => agent)
    ? new Map((await discoverAgents(cwd, trusted())).agents.map((agent) => [agent.name, agent])) : undefined;
  signal?.throwIfAborted();
  for (const { node, warningOnly, agent, fields, value, partial, invalidField } of candidates) {
    if (warningOnly) { report(node, "warning", warningOnly); continue; }
    if (ambiguousTools) { report(node, "warning", "The tools binding may be shadowed, changed or aliased; any overrides will be checked at runtime."); continue; }
    const profile = agent ? catalog?.get(agent) : undefined;
    const label = agent ? `Agent ${agent}` : "Computed agent name";
    try {
      const check = value === dynamic ? partial : value;
      if (profile) resolveProfileOverrides(profile, check, isolated);
      else readChildOverrides(check);
      if (invalidField) throw new Error("Invalid overrides: unsupported profile field; name and allowOverride cannot be changed.");
    } catch (error) {
      report(node, "error", `${label}: ${error instanceof Error ? error.message : "Invalid overrides."}`);
      continue;
    }
    const list = fields?.length ? ` (${fields.join(", ")})` : "";
    const deferred = value === dynamic || !profile;
    report(node, "warning", `${label}: overrides supplied${list}. ${deferred ? "Computed values or unresolved profiles are checked at runtime." : "Confirm these changes are intentional; launch checks still apply."}`);
  }
  if (truncated || (ambiguousTools && !diagnostics.length)) {
    diagnostics.push({ code: "override", severity: "warning", message: truncated
      ? "Override diagnostics limited to 24 sites; remaining calls are checked at runtime."
      : "The tools binding is used indirectly; overrides passed through aliases or helpers are checked at runtime." });
  }
  return diagnostics;
}
