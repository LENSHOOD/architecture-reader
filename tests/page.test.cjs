'use strict';
// The published page is one script assembled from the files under web/. Check that script,
// not the single files. Any of these breaks the whole page: a name a view uses without
// declaring it, a name it reads from a context that does not provide it, a view member the
// core calls that the view does not return, or a file nobody assembles.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Linter } = require('eslint');

const ROOT = path.join(__dirname, '..');
const web = path.join(ROOT, 'web');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');
const webFile = (name) => read(path.join('web', name));

// What a browser gives a page. A name that is missing here shows up as "not defined".
const BROWSER = Object.fromEntries(
  (
    'AbortController CSS DOMPoint Event FormData Intl MouseEvent Path2D ResizeObserver ' +
    'TextDecoder URL URLSearchParams cancelAnimationFrame clearTimeout console document fetch ' +
    'getComputedStyle history localStorage location navigator requestAnimationFrame ' +
    'setTimeout window module'
  ).split(' ').map((name) => [name, name === 'module' ? 'writeable' : 'readonly'])
);

// --- The two pages and the files each is assembled from --------------------------------------
// The file list that follows an opening bracket in a Python assembler. `after` skips an
// earlier list with the same opening, such as the style sheets.
function assembled(source, opening, after = 0) {
  const found = source.indexOf(opening, after);
  assert.ok(found >= 0, `${opening} not found`);
  const start = found + opening.length;
  const list = source.slice(start, source.indexOf(opening.endsWith('[') ? ']' : ')', start));
  return [...list.matchAll(/"([a-z-]+\.js)"/g)].map((match) => match[1]);
}

const publication = read(path.join('archreader', 'publication.py'));
const PAGES = {
  'the reader page': assembled(publication, 'for p in (', publication.indexOf('js = ')),
  'the workbench page': assembled(read(path.join('archreader', 'server.py')), '"SCRIPT": ['),
};

// --- The views, what the core gives them and what they give back -----------------------------
const core = webFile('reader.js');
const camel = (file) => file.replace(/(^|-)([a-z])/g, (_, separator, letter) => letter.toUpperCase()).replace(/\.js$/, '');
const fileOf = (factory) => factory.replace(/^create/, '').replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase() + '.js';

// `const cityView = createCityView(ctx);` and the one view whose context extends another's.
// Other factories of the page take a snapshot or a reader and are not views.
const VIEWS = Object.fromEntries(
  [...core.matchAll(/^ {2}const (\w+) = (create\w+View)\((.+)\);$/gm)].map(([, view, factory, builtWith]) => [
    view,
    { view, factory, builtWith, file: fileOf(factory) },
  ])
);

// The keys of the object a view returns, i.e. what the rest of the page may call on it.
// Keys sit directly inside the returned braces; method bodies are one level deeper.
function returned(factory) {
  const source = webFile(fileOf(factory));
  const start = source.lastIndexOf('return {');
  assert.ok(start >= 0, `${factory} returns no object`);
  const keys = [];
  let depth = 0;
  let atKey = false;
  for (const match of source.slice(start + 'return '.length).matchAll(/[{}(),]|\.\.\.|[$\w]+|"[^"\n]*"|'[^'\n]*'/g)) {
    const token = match[0];
    if (token === '{') (depth += 1), depth === 1 && (atKey = true);
    else if (token === '}') {
      depth -= 1;
      if (!depth) break;
    } else if (depth === 1) {
      if (token === ',') atKey = true;
      else if (/^[$\w]+$/.test(token) && atKey) (keys.push(token), (atKey = false));
      else if (token !== '...') atKey = false;
    }
  }
  assert.ok(keys.length, `${factory} returns an object without keys`);
  return keys;
}

// The keys of the one context object the core builds: `name,`, `name: value,` and the
// two accessors, `get name() {` and `set name(value) {`.
function contextKeys() {
  const start = core.indexOf('const ctx = {');
  assert.ok(start >= 0, 'the core no longer builds one context object for the views');
  const literal = core.slice(start, core.indexOf('\n  };', start));
  const keys = [...literal.matchAll(/^ {4}(?:get |set )?([$\w]+)(?:,|\(|:)/gm)].map((match) => match[1]);
  assert.ok(keys.length > 2, 'the context object has no names');
  return new Set(keys);
}

const shared = contextKeys();
function providedFor({ builtWith }) {
  if (builtWith === 'ctx') return shared;
  // `Object.assign(Object.create(ctx), curatedView)`: the shared names plus another view's.
  const layered = builtWith.match(/^Object\.assign\(Object\.create\(ctx\), (\w+)\)$/);
  const base = layered && VIEWS[layered[1]];
  assert.ok(base, `a view is created with ${builtWith}, which is neither the shared context nor another view layered on it`);
  return new Set([...shared, ...returned(base.factory)]);
}

const usedFromContext = (file) => [...new Set([...webFile(file).matchAll(/\bctx\.([$\w]+)/g)].map((match) => match[1]))].sort();
// Built from a string, so that the backslashes reach the expression intact.
const calledOn = (view) => [...new Set([...core.matchAll(new RegExp('\\b' + view + '\\.([$\\w]+)', 'g'))].map((match) => match[1]))].sort();

test('every script under web/ is assembled, and listed once per page', () => {
  // A dialog shared by both pages, such as the model settings, belongs to both.
  const placed = Object.values(PAGES).flat();
  for (const name of fs.readdirSync(web).filter((name) => name.endsWith('.js'))) {
    assert.ok(placed.includes(name), `${name} under web/ is not assembled into any page`);
  }
  for (const [page, files] of Object.entries(PAGES)) {
    assert.equal(new Set(files).size, files.length, `${page} lists a file twice`);
    for (const name of files) {
      assert.ok(fs.existsSync(path.join(web, name)), `${page}: ${name} is listed but does not exist`);
    }
  }
});

test('every *-view.js is a view the core creates, and nothing else is', () => {
  const files = fs.readdirSync(web).filter((name) => name.endsWith('-view.js')).sort();
  assert.ok(files.length >= 2, 'no view modules found under web/');
  assert.deepEqual(Object.values(VIEWS).map((view) => view.file).sort(), files);
  for (const view of Object.values(VIEWS)) assert.ok(fs.existsSync(path.join(web, view.file)), `${view.factory} has no file`);
});

test('each view reads from its context only names the core provides, and every provided name is read', () => {
  const readSomewhere = new Set();
  for (const view of Object.values(VIEWS)) {
    const provided = providedFor(view);
    const used = usedFromContext(view.file);
    const missing = used.filter((name) => !provided.has(name));
    assert.deepEqual(missing, [], `${view.file} reads ${missing.map((name) => 'ctx.' + name).join(', ')}, which its context does not provide`);
    used.forEach((name) => readSomewhere.add(name));
  }
  const unused = [...shared].filter((name) => !readSomewhere.has(name));
  assert.deepEqual(unused, [], `the context provides ${unused.join(', ')}, which no view reads`);
});

test('the design intent is the first page of an interpretation that carries one', () => {
  // It is what the page opens on when the interpretation has an intent, and it is offered only then.
  assert.match(core, /view: snapshot\.intent \? 'intent' : snapshot\.model \? 'map' : 'deps'/);
  assert.match(core, /if \(state\.view === 'intent' && !intentView\.hasData\(\)\) state\.view = defaults\(\)\.view;/);
  assert.match(core, /querySelectorAll\('\[data-view="intent"\]'\)\) b\.hidden = !intentView\.hasData\(\)/);
  assert.match(webFile('shell.html'), /<button data-view="intent" hidden>.*?设计意图<\/button>/);
  // Its page and its step share the names the other views use, so it writes them into the address last,
  // and the scenario does not read a step that is the intent's.
  assert.match(core, /if \(state\.view === 'intent'\) intentView\.save\(p\);\n {4}const next = new URL\(location\.href\);/);
  assert.equal([...core.matchAll(/state\.view !== 'intent' &&/g)].length, 2);
  // A search result names a part of the intent as `<kind>:<id>` and the view says whether it has it.
  assert.match(core, /case 'find-intent': \{\n {8}const cut = value\.indexOf\(':'\);\n {8}if \(cut < 0 \|\| !intentView\.jump\(value\.slice\(0, cut\), value\.slice\(cut \+ 1\)\)\) return;\n {8}state\.view = 'intent';/);
  assert.match(webFile('finder-view.js'), /act: 'find-intent'/);
});

test('the core calls only members a view returns', () => {
  for (const view of Object.values(VIEWS)) {
    const members = new Set(returned(view.factory));
    const unknown = calledOn(view.view).filter((name) => !members.has(name));
    assert.deepEqual(unknown, [], `the core calls ${unknown.map((name) => `${view.view}.${name}`).join(', ')}, which ${view.file} does not return`);
  }
});

// The actions a script of the page asks the core for: the name a `dispatch(…)` or `button(…)` call
// opens with, be it a plain name or a choice between two, and the action a search result carries.
function askedFor(source) {
  const names = new Set();
  for (const [, choice] of source.matchAll(/\bact: ('[^'\n]*')/g)) choice.replace(/'([a-z-]+)'/g, (_, name) => names.add(name));
  for (const call of source.matchAll(/\b(?:dispatch|button)\(/g)) {
    // The first argument, up to the comma that ends it. Whatever lies inside quotes is kept as it is.
    let argument = '';
    let depth = 0;
    let quote = '';
    for (let i = call.index + call[0].length; i < source.length; i++) {
      const char = source[i];
      if (quote) {
        argument += char;
        if (char === '\\') argument += source[++i];
        else if (char === quote) quote = '';
        continue;
      }
      if (char === '\'' || char === '"' || char === '`') quote = char;
      else if ('([{'.includes(char)) depth += 1;
      else if (')]}'.includes(char)) {
        if (!depth) break;
        depth -= 1;
      } else if (char === ',' && !depth) break;
      argument += char;
    }
    // A name, or a choice between two names: `grouped ? 'city-area' : 'file'`.
    if (/^[\s\w$?.:'"-]*$/.test(argument))
      for (const [, name] of argument.matchAll(/'([a-z]+(?:-[a-z]+)*)'/g)) names.add(name);
  }
  return names;
}

test('every action a script of the reader page asks the core for is one the core performs', () => {
  // A button that names an action the core has no branch for does nothing when it is clicked.
  const performed = new Set(
    [...core.matchAll(/\baction === '([a-z-]+)'|\bcase '([a-z-]+)':/g)].map((match) => match[1] || match[2])
  );
  assert.ok(performed.size > 20, 'the core no longer dispatches by action name');
  for (const file of PAGES['the reader page']) {
    if (file === 'reader.js') continue;
    for (const name of askedFor(webFile(file)))
      assert.ok(performed.has(name), `${file} asks for '${name}', which the core does not perform`);
  }
  // The mast names one in the page's own markup.
  for (const [, name] of webFile('shell.html').matchAll(/data-act="([a-z-]+)"/g))
    assert.ok(performed.has(name), `shell.html asks for '${name}', which the core does not perform`);
});

// Rules whose every finding is a fault when the page runs, such as a constant that is assigned again
// or a branch that cannot be reached. Left out: the ones that also flag writing that is intended,
// like a full-width space inside Chinese text.
const FAULTS = [
  'for-direction',
  'no-async-promise-executor',
  'no-caller',
  'no-class-assign',
  'no-compare-neg-zero',
  'no-cond-assign',
  'no-const-assign',
  'no-constant-binary-expression',
  'no-constant-condition',
  'no-control-regex',
  'no-debugger',
  'no-dupe-args',
  'no-dupe-class-members',
  'no-dupe-else-if',
  'no-dupe-keys',
  'no-duplicate-case',
  'no-empty-character-class',
  'no-empty-pattern',
  'no-ex-assign',
  'no-extra-boolean-cast',
  'no-fallthrough',
  'no-func-assign',
  'no-import-assign',
  'no-invalid-regexp',
  'no-loss-of-precision',
  'no-misleading-character-class',
  'no-new-native-nonconstructor',
  'no-nonoctal-decimal-escape',
  'no-obj-calls',
  'no-promise-executor-return',
  'no-prototype-builtins',
  'no-regex-spaces',
  'no-self-assign',
  'no-setter-return',
  'no-shadow-restricted-names',
  'no-sparse-arrays',
  'no-unreachable',
  'no-unreachable-loop',
  'no-unsafe-finally',
  'no-unsafe-negation',
  'no-unsafe-optional-chaining',
  'no-unused-labels',
  'no-unused-private-class-members',
  'no-useless-backreference',
  'no-useless-catch',
  'no-useless-escape',
  'require-yield',
  'use-isnan',
  'valid-typeof',
];

for (const [page, files] of Object.entries(PAGES)) {
  test(`${page} declares every name it uses, leaves no name unused and has no statement that faults`, () => {
    const source = files.map(webFile).join('\n');
    const messages = new Linter().verify(
      source,
      [
        {
          languageOptions: { ecmaVersion: 2024, sourceType: 'script', globals: BROWSER },
          rules: {
            'no-undef': 'error',
            'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
            ...Object.fromEntries(FAULTS.map((rule) => [rule, 'error'])),
          },
        },
      ],
      { filename: 'page.js' }
    );
    assert.deepEqual(
      messages.map((message) => `${message.line}:${message.column} ${message.message}`),
      []
    );
  });
}
