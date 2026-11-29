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

test('the core calls only members a view returns', () => {
  for (const view of Object.values(VIEWS)) {
    const members = new Set(returned(view.factory));
    const unknown = calledOn(view.view).filter((name) => !members.has(name));
    assert.deepEqual(unknown, [], `the core calls ${unknown.map((name) => `${view.view}.${name}`).join(', ')}, which ${view.file} does not return`);
  }
});

for (const [page, files] of Object.entries(PAGES)) {
  test(`${page} declares every name it uses and leaves no name unused`, () => {
    const source = files.map(webFile).join('\n');
    const messages = new Linter().verify(
      source,
      [
        {
          languageOptions: { ecmaVersion: 2024, sourceType: 'script', globals: BROWSER },
          rules: { 'no-undef': 'error', 'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }] },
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
