'use strict';
const { createHash } = require('node:crypto');
const ts = require('typescript');

// Only named implementations are reviewed. Declarations, overloads and callback literals are excluded.
exports.collect = function collect(ast, path) {
  const shapes = [];
  const line = (pos) => ast.getLineAndCharacterOfPosition(pos).line + 1;
  function visit(node, scope) {
    let name = node.name?.getText(ast);
    const bound =
      ts.isVariableDeclaration(node.parent || ast) ||
      ts.isPropertyAssignment(node.parent || ast) ||
      ts.isPropertyDeclaration(node.parent || ast);
    if (!name && bound) name = node.parent.name?.getText(ast);
    if (ts.isConstructorDeclaration(node)) name = 'constructor';
    const isClass = ts.isClassDeclaration(node) || ts.isClassExpression(node);
    const isFunction = ts.isFunctionLike(node) && node.body;
    if (name && (isClass || isFunction)) {
      scope = scope ? `${scope}.${name}` : name;
      const start = line(node.getStart(ast)),
        end = line(node.end);
      const shape = { path, symbol: scope, start, end };
      if (isClass) {
        const methods = node.members.filter(
          (m) => ts.isFunctionLike(m) && m.body,
        );
        Object.assign(shape, {
          kind: 'class',
          methods: methods.length,
          outline: methods
            .slice(0, 32)
            .map((m) => m.name?.getText(ast) || 'constructor'),
        });
      } else {
        Object.assign(shape, {
          kind: 'function',
          params: node.parameters.filter((p) => p.name.getText(ast) !== 'this')
            .length,
        });
        if (node.body.statements?.length >= 3 && end - start + 1 >= 8) {
          shape.digest =
            'tsjs:' +
            createHash('sha256').update(node.body.getText(ast)).digest('hex');
        }
      }
      shapes.push(shape);
    }
    ts.forEachChild(node, (child) => visit(child, scope));
  }
  visit(ast, '');
  return shapes;
};
