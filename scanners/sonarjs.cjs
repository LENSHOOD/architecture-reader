'use strict';
const fs = require('node:fs');
const { Linter } = require('eslint');
const sonarjs = require('eslint-plugin-sonarjs');
const parser = require('@typescript-eslint/parser');
const linter = new Linter();
const selected = {
  'cognitive-complexity': ['S3776', 'complex-flow'],
  'no-duplicated-branches': ['S1871', 'maintainability'],
  'no-nested-conditional': ['S3358', 'maintainability'],
};
const rules = Object.fromEntries(Object.keys(selected).map(k => [`sonarjs/${k}`, 'warn']));
const config = { files: ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'], plugins: { sonarjs }, rules,
  languageOptions: { parser, parserOptions: { project: false, ecmaFeatures: { jsx: true } } },
  linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'off' } };
const hits = [], checked = [], skipped = {};
for (const path of JSON.parse(fs.readFileSync(0, 'utf8'))) {
  const messages = linter.verify(fs.readFileSync(path, 'utf8'), [config], { filename: path, allowInlineConfig: false });
  if (messages.some(m => m.fatal || !m.ruleId)) { skipped[path] = '无法解析此文件'; continue; }
  checked.push(path);
  for (const m of messages) {
    const [rule, kind] = selected[m.ruleId.split('/')[1]];
    const score = rule === 'S3776' && Number(/from (\d+) to/.exec(m.message)?.[1]);
    hits.push({ kind, rule, message: m.message, metrics: score ? { cognitiveComplexity: score } : {},
      weight: score ? score / 15 : 1, sites: [{ path, start: m.line, end: m.endLine || m.line }] });
  }
}
process.stdout.write(JSON.stringify({ hits, checked, skipped }));
