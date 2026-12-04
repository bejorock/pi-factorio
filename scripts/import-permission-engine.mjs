// Normalize the pinned upstream source into a *new* directory for comparison or review.
// Usage: node scripts/import-permission-engine.mjs extracted-upstream-package new-directory
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export function normalize(text, file, root) {
  const parsed = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true);
  const edits = [];
  function visit(node) {
    if (ts.isConstructorDeclaration(node)) {
      const properties = node.parameters.filter((parameter) => ts.isParameterPropertyDeclaration(parameter, node));
      if (properties.length) {
        if (!node.body || node.parent.heritageClauses?.some((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)) {
          throw new Error(`Review parameter property initialization order in ${file}`);
        }
        const start = node.getStart(parsed);
        const indent = text.slice(text.lastIndexOf("\n", start - 1) + 1, start);
        if (!/^\s*$/.test(indent)) throw new Error(`Unsupported constructor indentation in ${file}`);
        const members = [];
        const assignments = [];
        for (const parameter of properties) {
          if (!ts.isIdentifier(parameter.name)) throw new Error(`Unsupported parameter property in ${file}`);
          const name = parameter.name.text;
          const type = parameter.type?.getText(parsed) ?? (parameter.initializer?.kind === ts.SyntaxKind.FalseKeyword ? "boolean" : undefined);
          if (!type) throw new Error(`Unannotated parameter property ${name} in ${file}`);
          const modifiers = parameter.modifiers.map((modifier) => modifier.getText(parsed));
          const access = modifiers.filter((modifier) => modifier !== "readonly");
          members.push(`${[...access, "declare", ...modifiers.filter((modifier) => modifier === "readonly")].join(" ")} ${name}${parameter.questionToken ? "?" : ""}: ${type};`);
          assignments.push(`${indent}  this.${name} = ${name};`);
          edits.push([parameter.getStart(parsed), parameter.name.getStart(parsed), ""]);
        }
        edits.push([start, start, `${members.join(`\n${indent}`)}\n\n${indent}`]);
        const body = node.body.getStart(parsed) + 1;
        edits.push([body, body, `\n${assignments.join("\n")}${text[body] === "}" ? `\n${indent}` : ""}`]);
      }
    }
    let specifier;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) specifier = node.argument.literal;
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) specifier = node.arguments[0];
    if (root && specifier && ts.isStringLiteral(specifier)) {
      const name = specifier.text;
      if (name.startsWith("#src/") || name.startsWith(".")) {
        const wanted = name.startsWith("#src/") ? resolve(root, name.slice(5)) : resolve(dirname(file), name);
        const actual = [wanted.endsWith(".ts") ? wanted : `${wanted}.ts`, join(wanted, "index.ts")].find(existsSync);
        if (!actual) throw new Error(`Cannot resolve ${name} in ${file}`);
        let updated = relative(dirname(file), actual).split(sep).join("/");
        if (!updated.startsWith(".")) updated = `./${updated}`;
        edits.push([specifier.getStart(parsed) + 1, specifier.getEnd() - 1, updated]);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return edits.sort((a, b) => b[0] - a[0]).reduce((value, [start, end, replacement]) =>
    value.slice(0, start) + replacement + value.slice(end), text);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [source, target] = process.argv.slice(2);
  if (!source || !target || existsSync(target)) throw new Error("Provide an extracted npm package and a destination that does not exist.");
  const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  if (manifest.name !== "@gotgenes/pi-permission-system" || manifest.version !== "46.1.1" || manifest.license !== "MIT") {
    throw new Error("Expected the MIT source of @gotgenes/pi-permission-system@46.1.1.");
  }
  const root = resolve(source, "src");
  mkdirSync(target);
  for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(".ts")) continue;
    const path = join(file.parentPath, file.name);
    const destination = join(target, relative(root, path));
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, normalize(readFileSync(path, "utf8"), path, root));
  }
  cpSync(join(source, "LICENSE"), join(target, "LICENSE"));
}
