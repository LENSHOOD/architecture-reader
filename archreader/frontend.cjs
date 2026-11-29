'use strict';
const fs = require('node:fs');
const path = require('node:path').posix;
const ts = require('typescript');
const {
  entries,
  root,
  configs = [],
  legacy,
  reviewShapes,
} = JSON.parse(fs.readFileSync(0, 'utf8'));
const paths = new Set(entries.map(([p]) => p));
const extensions = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
];
function findFile(prefix) {
  const stems = [prefix];
  if (/\.[mc]?jsx?$/.test(prefix))
    stems.push(prefix.replace(/\.[mc]?jsx?$/, ''));
  for (const stem of stems) {
    if (paths.has(stem)) return stem;
    for (const ext of extensions)
      for (const name of [stem + ext, stem + '/index' + ext])
        if (paths.has(name)) return name;
  }
}
const workspace = require('./workspaces.cjs').workspaceIndex(
  configs,
  paths,
  findFile,
);
function resolve(source, spec) {
  if (spec.startsWith('@/')) return findFile(path.join(root, spec.slice(2)));
  if (spec.startsWith('.'))
    return findFile(path.join(path.dirname(source), spec));
  return workspace.resolve(source, spec);
}
const result = {
  symbols: {},
  sites: [],
  problems: {},
  workspacePackages: workspace.catalog,
};
if (reviewShapes) result.shapes = [];
const { collect } = require('./smell-shapes.cjs');
for (const [p, text] of entries) {
  const ast = ts.createSourceFile(p, text, ts.ScriptTarget.Latest, true);
  if (ast.parseDiagnostics.length) {
    result.problems[p] = 'TypeScript AST 解析失败';
    continue;
  }
  if (reviewShapes) result.shapes.push(...collect(ast, p));
  const lines = text.split(/\r?\n/);
  const at = (n) => ast.getLineAndCharacterOfPosition(n);
  const symbols = (result.symbols[p] = []);
  function add(node, name) {
    const line = at(node.getStart(ast)).line;
    if (name)
      symbols.push([name, line + 1, lines[line], at(node.end).line + 1]);
  }
  function site(node, spec) {
    if (!spec || !ts.isStringLiteralLike(spec)) return;
    const target = resolve(p, spec.text);
    if (!target) return;
    const start = node.getStart(ast),
      pos = at(start);
    result.sites.push([
      p,
      pos.line + 1,
      pos.character,
      text.slice(start, node.end),
      [target],
    ]);
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      site(node, node.moduleSpecifier);
    else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    )
      site(node, node.arguments[0]);
    else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    )
      site(node, node.moduleReference.expression);
    ts.forEachChild(node, visit);
  }
  if (!legacy) visit(ast);
  for (const s of ast.statements) {
    if (ts.isImportDeclaration(s)) {
      if (legacy) site(s, s.moduleSpecifier);
    } else if (
      ts.isClassDeclaration(s) ||
      ts.isFunctionDeclaration(s) ||
      ts.isInterfaceDeclaration(s) ||
      ts.isTypeAliasDeclaration(s) ||
      ts.isEnumDeclaration(s)
    ) {
      const name = s.name?.getText(ast);
      add(s, name);
      if (name && ts.isClassDeclaration(s))
        for (const method of s.members)
          if (ts.isMethodDeclaration(method))
            add(method, `${name}.${method.name.getText(ast)}`);
    } else if (ts.isVariableStatement(s)) {
      for (const decl of s.declarationList.declarations)
        if (ts.isIdentifier(decl.name)) add(decl, decl.name.text);
    }
  }
}
process.stdout.write(JSON.stringify(result));
