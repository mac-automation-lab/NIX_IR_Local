import type TS from "typescript";
import { isSensitive } from "../compress/rules.js";
import { safeEditIndex, safeReadPath } from "./focus.js";

type Callable = TS.FunctionDeclaration | TS.MethodDeclaration | TS.ArrowFunction | TS.FunctionExpression;
type Field = { name: string; text: string };

// Syntax only. Never construct a program, resolve modules, evaluate a schema,
// or emit a whole declaration. The caller supplies an already checked snapshot.
async function select(path: string, source: string, symbols: string[], editName?: string,
    refs?: Map<string,string[]>, preferred?: Set<string>, compact = false): Promise<string[]> {
  if (!/\.[cm]?[jt]sx?$/iu.test(path) || !safeReadPath(path) || Buffer.byteLength(source) > 192 * 1024 ||
      (isSensitive(source) && !safeEditIndex(source))) return [];
  const { default: ts } = await import("typescript");
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  if ((file as TS.SourceFile & { parseDiagnostics?: unknown[] }).parseDiagnostics?.length) return [];

  const requested = new Set(symbols.slice(0, 12));
  const words = new Set([...requested].filter(s => s !== editName).flatMap(s =>
    s.replace(/([a-z])([A-Z])/gu, "$1 $2").toLowerCase().split(/[ _]+/u).filter(w => w.length >= 3)));
  const output = new Set<string>();
  function add(text: string | undefined) {
    if (text && text.length <= 180 && !isSensitive(text) && output.size < 4) output.add(text);
  }
  // Reject ambiguous declarations, including overloads and shadowing.
  const named = new Map<string, TS.Node | null>();
  const shapes = new Map<string, TS.ObjectLiteralExpression | null>();
  function register<T>(index: Map<string, T | null>, name: string, node: T) {
    index.set(name, index.has(name) ? null : node);
  }
  function walk(node: TS.Node, visit: (node: TS.Node) => void) {
    visit(node);
    ts.forEachChild(node, child => walk(child, visit));
  }
  // Only unwrap schema modifiers whose arguments do not define the shape.
  function base(expr: TS.Expression) {
    while (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) &&
      /^(strict|refine|readonly|min|max|optional|nonempty|int|nonnegative|positive)$/u.test(expr.expression.name.text))
      expr = expr.expression.expression;
    return expr;
  }
  function arrayShape(expr: TS.Expression) {
    const array = base(expr);
    if (!ts.isCallExpression(array) || !ts.isPropertyAccessExpression(array.expression) ||
        array.expression.name.text !== "array") return;
    const object = base(array.arguments[0] ?? array.expression.expression);
    if (ts.isCallExpression(object) && ts.isPropertyAccessExpression(object.expression) &&
        object.expression.name.text === "object" && object.arguments.length && ts.isObjectLiteralExpression(object.arguments[0]))
      return object.arguments[0];
  }
  walk(file, node => {
    if ((ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) ||
        ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node) ||
        ts.isImportSpecifier(node) || ts.isImportClause(node) || ts.isNamespaceImport(node) ||
        ts.isParameter(node) || ts.isBindingElement(node) || ts.isTypeParameterDeclaration(node) ||
        ts.isFunctionExpression(node) || ts.isClassExpression(node) || ts.isEnumDeclaration(node))
        && node.name && ts.isIdentifier(node.name)) register(named, node.name.text, node);
    if (editName && ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)) {
      const shape = arrayShape(node.initializer);
      if (shape) register(shapes, node.name.text, shape);
    }
  });

  function callable(node: TS.Node): Callable | undefined {
    if (ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) return node;
    if (ts.isVariableDeclaration(node) && node.initializer &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) return node.initializer;
  }
  function typeText(type: TS.TypeNode) {
    // No literal values, computed keys, comments or source expressions.
    const text = type.getText(file);
    if (text.length <= 96 && /^[\p{L}\p{N}_$.,\[\] |&<>?\s]+$/u.test(text))
      return text.replace(/\s+/gu, " ");
  }
  function signature(name: string, fn: Callable) {
    const params: string[] = [];
    for (const [i, p] of fn.parameters.entries()) {
      if (!ts.isIdentifier(p.name)) return;
      // A default before a required position still consumes an argument.
      if (p.initializer && fn.parameters.slice(i+1).some(x => !x.initializer && !x.questionToken && !x.dotDotDotToken)) return;
      const type = p.type && typeText(p.type);
      if (p.type && !type) return;
      params.push((p.dotDotDotToken ? "..." : "") + p.name.text + (p.questionToken || p.initializer ? "?" : "") +
        (type ? ":" + type : ""));
    }
    const ret = fn.type && typeText(fn.type);
    return name + "(" + params.join(",") + ")" + (ret ? ":" + ret : "");
  }

  const accessed = new Map<string, Set<string>>();
  const receivers = new Map<string, Set<string>>();
  const highlighted = new Set<string>();
  function shape(name: string, fields: Field[], total: number, used: Set<string>) {
    if (new Set(fields.map(f => f.name)).size !== fields.length) return;
    const rank = (field: Field) => !editName && preferred?.has(field.name) ? 5 : requested.has(field.name) ? 4 : words.has(field.name.toLowerCase()) ? 3 :
      used.has(field.name) ? highlighted.has(field.name) ? 2 : 1 : 0;
    const selected = fields.filter(f => !editName || rank(f)).sort((a,b) => rank(b) - rank(a)).slice(0, 6);
    if (selected.length) add(name + "{" + selected.map(f => f.text).join(",") + (total > selected.length ? ",…" : "") + "}");
  }
  function describe(name: string, node: TS.Node) {
    const fn = callable(node);
    if (fn) return add(signature(name, fn));
    if (!ts.isInterfaceDeclaration(node) && !ts.isTypeAliasDeclaration(node)) return;
    if (ts.isTypeAliasDeclaration(node) && !ts.isTypeLiteralNode(node.type)) {
      const type = typeText(node.type);
      if (type) add(name + "=" + type);
      return;
    }
    const members = ts.isInterfaceDeclaration(node) ? node.members :
      ts.isTypeLiteralNode(node.type) ? node.type.members : [];
    const fields: Field[] = [];
    for (const m of members) {
      if (!ts.isPropertySignature(m) || !ts.isIdentifier(m.name) || !m.type) continue;
      const type = typeText(m.type);
      const prefix = m.modifiers?.some(mod => mod.kind === ts.SyntaxKind.ReadonlyKeyword) ? "readonly " : "";
      if (type) fields.push({ name: m.name.text, text: prefix + m.name.text + (m.questionToken ? "?:" : ":") + type });
    }
    const owners = receivers.get(name) ?? new Set(accessed.keys());
    shape(name, fields, members.length, new Set([...owners].flatMap(s => [...(accessed.get(s) ?? [])])));
  }

  if (!editName) {
    for (const name of requested) {
      const node = named.get(name);
      if (!node) continue;
      const declaration = ts.isVariableDeclaration(node) ? node.parent.parent : node;
      if (declaration.parent === file && ts.canHaveModifiers(declaration) &&
          ts.getModifiers(declaration)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) &&
          !ts.getModifiers(declaration)?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) describe(name, node);
    }
    return [...output];
  }

  const target = named.get(editName);
  const fn = target && callable(target);
  if (!fn?.body) return [];
  const calls = new Set<string>(), methods = new Set<string>(), types = new Set<string>(), arrays = new Map<string, string>();
  walk(fn, node => {
    if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
      const type = node.typeName.text;
      types.add(type);
      const declaration = node.parent;
      if ((ts.isParameter(declaration) || ts.isVariableDeclaration(declaration)) && ts.isIdentifier(declaration.name)) {
        const names = receivers.get(type) ?? new Set<string>();
        names.add(declaration.name.text);
        receivers.set(type, names);
      }
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const receiver = node.expression.text;
      const fields = accessed.get(receiver) ?? new Set<string>();
      fields.add(node.name.text);
      preferred?.add(node.name.text);
      accessed.set(receiver, fields);
      const parent = ts.findAncestor(node, ts.isPropertyAssignment);
      if (parent && ts.isIdentifier(parent.name) && requested.has(parent.name.text)) highlighted.add(node.name.text);
    }
    if (!ts.isCallExpression(node)) return;
    const e = node.expression;
    if (ts.isIdentifier(e)) calls.add(e.text);
    if (ts.isPropertyAccessExpression(e) && e.expression.kind === ts.SyntaxKind.ThisKeyword)
      methods.add(e.name.text);
    if (ts.isPropertyAccessExpression(e) && e.name.text === "find" && ts.isPropertyAccessExpression(e.expression)
        && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name))
      arrays.set(e.expression.name.text, node.parent.name.text);
  });
  // For a local callback, a neighboring call sometimes supplies the
  // missing property of a captured argument. Expose at most one lexical
  // member name, never the surrounding statement, initializer or value.
  if (compact && target && ts.isVariableDeclaration(target) && ts.isVariableStatement(target.parent.parent)) {
    const statement = target.parent.parent, block = statement.parent;
    if (ts.isBlock(block) && statement.declarationList.declarations.length === 1) {
      const i = block.statements.indexOf(statement);
      const next = i >= 0 ? block.statements[i+1] : undefined;
      const captures = new Set<string>(), uses = new Set<string>();
      walk(fn, node => {
        if (ts.isCallExpression(node)) for (const arg of node.arguments) {
          if (!ts.isIdentifier(arg) || !/^[a-zA-Z_$][\w$]*$/u.test(arg.text)) continue;
          const local = block.statements.slice(0, i).some(s => ts.isVariableStatement(s) &&
            (s.declarationList.flags & ts.NodeFlags.Const) !== 0 &&
            s.declarationList.declarations.some(d => ts.isIdentifier(d.name) && d.name.text === arg.text));
          if (local && !fn.parameters.some(p => !ts.isIdentifier(p.name) || p.name.text === arg.text))
            captures.add(arg.text);
        }
      });
      if (next && captures.size && next.getWidth(file) <= 512) {
        const inspect = (node: TS.Node) => {
          if (ts.isFunctionLike(node) || ts.isBlock(node)) return;
          if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) &&
              captures.has(node.expression.text) && /^[a-zA-Z_$][\w$]*$/u.test(node.name.text))
            uses.add(node.expression.text + "." + node.name.text);
          ts.forEachChild(node, inspect);
        };
        inspect(next);
        if (uses.size === 1) add("adjacent " + [...uses][0]);
      }
    }
  }
  // A matching collection name alone is insufficient. Require field accesses
  // in the edit as corroboration and omit all validator arguments and bodies.
  for (const [name, binding] of arrays) {
    const object = shapes.get(name);
    const used = accessed.get(binding);
    if (!object || !used || object.properties.some(ts.isSpreadAssignment)) continue;
    const fields: Field[] = [];
    for (const p of object.properties) {
      if (!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name)) continue;
      const expr = base(p.initializer);
      const optional = ts.isCallExpression(p.initializer) && ts.isPropertyAccessExpression(p.initializer.expression) &&
        p.initializer.expression.name.text === "optional";
      let type = ts.isIdentifier(expr) ? expr.text : undefined;
      if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression)) {
        const kind = expr.expression.name.text;
        if (/^(number|string|boolean|bigint)$/u.test(kind)) type = kind;
        const arg = expr.arguments[0];
        if (kind === "literal" && arg && (arg.kind === ts.SyntaxKind.TrueKeyword || arg.kind === ts.SyntaxKind.FalseKeyword))
          type = arg.getText(file);
      }
      if (type) fields.push({ name: p.name.text, text: p.name.text + (optional ? "?:" : ":") + type });
    }
    if (!fields.some(f => used.has(f.name))) continue;
    if (compact) {
      // Report only prompt-related fields absent from a named edit.
      // Suppress duplicate/unknown shapes, values and validator code.
      const missing = fields.filter(f => !used.has(f.name) &&
        (requested.has(f.name) || words.has(f.name.toLowerCase())));
      if (missing.length && new Set(fields.map(f => f.name)).size === fields.length) {
        // An adjacent presence flag can qualify an optional field. Include
        // only its type if the target already uses it. Never infer a guard.
        const selected = missing.slice(0, 3);
        if (missing.length === 1 && missing[0].text.includes("?:")) {
          const index = object.properties.findIndex(p => ts.isPropertyAssignment(p) &&
            ts.isIdentifier(p.name) && p.name.text === missing[0].name);
          const previous = object.properties[index-1];
          if (previous && ts.isPropertyAssignment(previous) && ts.isIdentifier(previous.name)) {
            const name = previous.name.text;
            const flag = fields.find(f => f.name === name && /\?:(?:true|false|boolean)$/u.test(f.text));
            if (flag && used.has(name)) selected.unshift(flag);
          }
        }
        add(binding + "{" + selected.map(f => f.text).join(",") + ",…}");
      }
    } else shape(name + "[]", fields, object.properties.length, used);
  }
  for (const name of new Set([...requested, ...types, ...calls, ...methods])) {
    if (name === editName) continue;
    const node = named.get(name);
    if (!node) continue;
    if (ts.isMethodDeclaration(node)) {
      if (methods.has(name) && ts.isMethodDeclaration(fn) && ts.isClassDeclaration(fn.parent)
          && node.parent === fn.parent) describe(name, node);
      continue;
    }
    if (!calls.has(name) && !types.has(name)) continue;
    if (refs && ts.isImportSpecifier(node) && !node.propertyName) {
      const statement = node.parent.parent.parent;
      if (ts.isImportDeclaration(statement) && statement.parent === file && ts.isStringLiteral(statement.moduleSpecifier)
          && (!calls.has(name) || !(node.isTypeOnly || statement.importClause?.isTypeOnly))) {
        const specifier = statement.moduleSpecifier.text;
        if (/^\.{1,2}\/[\p{L}\p{M}\p{N}_./-]{1,236}$/u.test(specifier) &&
            statement.moduleSpecifier.getText(file).slice(1,-1) === specifier && !isSensitive(name)) {
          const names = refs.get(specifier) ?? [];
          if (!names.includes(name)) names.push(name);
          refs.set(specifier, names);
        }
      }
      continue;
    }
    const declaration = ts.isVariableDeclaration(node) ? node.parent.parent : node;
    if (declaration.parent === file || ts.findAncestor(fn, p => p === declaration.parent)) describe(name, node);
  }
  return [...output];
}

export async function contracts(path: string, source: string, editName: string, symbols: string[],
    refs?: Map<string,string[]>, preferred?: Set<string>, compact = false): Promise<string[]> {
  return editName ? select(path, source, symbols, editName, refs, preferred, compact).catch(() => []) : [];
}

export async function exportedContracts(path: string, source: string, symbols: string[], preferred?: Set<string>): Promise<string[]> {
  return select(path, source, symbols, undefined, undefined, preferred).catch(() => []);
}
