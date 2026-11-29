'use strict';
// Bind uses to declarations with the TypeScript checker. Resolve cross-file
// imports only through the file targets recorded by the snapshot index.
const ts = require('typescript');
const fs = require('node:fs');
const entries = JSON.parse(fs.readFileSync(0, 'utf8'));
const options = { allowJs: true, noLib: true, noResolve: true, jsx: ts.JsxEmit.Preserve };
const host = ts.createCompilerHost(options);
const paths = new Map(entries.map(e => ['/' + e.path, e]));
host.getSourceFile = name => paths.has(name) ? ts.createSourceFile(name, paths.get(name).text, ts.ScriptTarget.Latest, true) : undefined;
host.fileExists = name => paths.has(name);
host.readFile = name => paths.get(name)?.text;
const program = ts.createProgram([...paths.keys()], options, host);
const checker = program.getTypeChecker();
const refs = {};
for (const file of program.getSourceFiles()) {
  const entry = paths.get(file.fileName), lines = entry.text.split(/\r?\n/);
  const bound = new Map();
  for (const stmt of file.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    const line = file.getLineAndCharacterOfPosition(stmt.getStart()).line + 1;
    const target = entry.imports[line];
    const names = stmt.importClause?.namedBindings;
    if (!target || target.length !== 1 || !names || !ts.isNamedImports(names)) continue;
    for (const imp of names.elements) bound.set(checker.getSymbolAtLocation(imp.name), [target[0], (imp.propertyName || imp.name).text]);
  }
  const declarations = file.statements.flatMap(stmt => ts.isVariableStatement(stmt) ? [...stmt.declarationList.declarations] : [stmt]);
  for (const d of declarations) {
    if (d.name && ts.isIdentifier(d.name) && entry.names.includes(d.name.text)) bound.set(checker.getSymbolAtLocation(d.name), [entry.id, d.name.text]);
  }
  const result = [];
  for (const d of declarations) {
    if (!d.name || !entry.names.includes(d.name.text)) continue;
    const owner = ts.isFunctionDeclaration(d) || ts.isArrowFunction(d.initializer || d) ? '' : d.name.text;
    function walk(n, method, type) {
      if (ts.isMethodDeclaration(n)) method = n.name.getText(file);
      if (ts.isTypeNode(n)) type = true;
      if (ts.isIdentifier(n) && n !== d.name) {
        const dest = bound.get(checker.getSymbolAtLocation(n));
        if (dest && !(dest[0] === entry.id && dest[1] === d.name.text)) {
          const expr = ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n ? n.parent : n;
          const call = (ts.isCallExpression(expr.parent) || ts.isNewExpression(expr.parent)) && expr.parent.expression === expr;
          const kind = type ? 'type' : call ? 'call' : expr !== n ? 'attribute' : 'reference';
          const line = file.getLineAndCharacterOfPosition(n.getStart()).line + 1;
          result.push([owner, ...dest, kind, method, line, lines[line-1].trim().slice(0,300)]);
        }
      }
      ts.forEachChild(n, child => walk(child, method, type));
    }
    walk(d, owner ? '' : d.name.text, false);
  }
  if (result.length) refs[entry.id] = result;
}
process.stdout.write(JSON.stringify(refs));
