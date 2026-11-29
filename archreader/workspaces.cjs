'use strict';
// All inputs are blobs from the selected commit. Never ask Node to load a package from the checkout.
const path = require('node:path').posix;
const ts = require('typescript');
const yaml = require('yaml');
const picomatch = require('picomatch');

function workspaceIndex(configs, paths, findFile) {
  const manifests = new Map(),
    scopes = new Map(),
    tsconfigs = new Map();
  for (const [file, raw] of configs) {
    const dir = path.dirname(file);
    try {
      if (path.basename(file) === 'pnpm-workspace.yaml') {
        const globs = yaml.parse(raw)?.packages;
        if (Array.isArray(globs)) scopes.set(dir, globs);
      } else if (path.basename(file) === 'tsconfig.json') {
        const options = ts.parseConfigFileTextToJson(file, raw).config
          ?.compilerOptions;
        if (options) tsconfigs.set(dir, options);
      } else manifests.set(dir, JSON.parse(raw));
    } catch {
      /* A malformed or unsupported manifest cannot prove a local binding. */
    }
  }
  for (const [dir, pkg] of manifests) {
    const globs = pkg.workspaces?.packages ?? pkg.workspaces;
    if (!scopes.has(dir) && Array.isArray(globs)) scopes.set(dir, globs);
  }
  const members = new Map(),
    names = new Map(),
    catalog = {};
  for (const [base, patterns] of [...scopes].sort(
    ([a], [b]) => a.length - b.length,
  )) {
    const globs = patterns.filter((x) => typeof x === 'string');
    const includes = globs
      .filter((g) => !g.startsWith('!'))
      .map((g) => picomatch(g.replace(/^\.\//, '')));
    const excludes = globs
      .filter((g) => g.startsWith('!'))
      .map((g) => picomatch(g.slice(1)));
    const local = new Map();
    for (const [dir, pkg] of manifests) {
      const rel = path.relative(base, dir);
      if (
        rel.startsWith('../') ||
        (rel && (!includes.some((m) => m(rel)) || excludes.some((m) => m(rel))))
      )
        continue;
      members.set(dir, base);
      if (typeof pkg.name !== 'string') continue;
      local.set(pkg.name, local.has(pkg.name) ? null : dir);
      if (rel)
        catalog[dir] = {
          name: pkg.name,
          description: String(pkg.description || '').slice(0, 230),
        };
    }
    names.set(base, local);
  }
  const cache = new Map();
  function targets(value, star) {
    if (typeof value === 'string')
      return [star === undefined ? value : value.replaceAll('*', star)];
    if (!value || typeof value !== 'object') return [];
    return Object.values(value).flatMap((v) => targets(v, star));
  }
  function entry(pkg, key) {
    const ex = pkg.exports;
    if (ex === undefined)
      return key === '.'
        ? [pkg.source, pkg.module, pkg.main, pkg.types, 'index.js'].filter(
            Boolean,
          )
        : [key];
    if (
      !ex ||
      typeof ex !== 'object' ||
      !Object.keys(ex).some((k) => k.startsWith('.'))
    )
      return key === '.' ? targets(ex) : [];
    if (Object.hasOwn(ex, key)) return targets(ex[key]);
    for (const pat of Object.keys(ex)
      .filter((k) => k.includes('*'))
      .sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length)) {
      const [start, end] = pat.split('*');
      if (key.startsWith(start) && key.endsWith(end))
        return targets(
          ex[pat],
          key.slice(start.length, key.length - end.length),
        );
    }
    return [];
  }
  function resolve(source, spec) {
    const match = /^(@[^/]+\/[^/]+|[^@./][^/]*)(?:\/(.+))?$/.exec(spec);
    if (
      !match ||
      !scopes.size ||
      spec.includes('\\') ||
      spec.split('/').some((s) => s === '..' || s === '.')
    )
      return;
    let dir = path.dirname(source);
    while (!manifests.has(dir) && dir !== '.') dir = path.dirname(dir);
    const dest = names.get(members.get(dir))?.get(match[1]);
    if (!dest) return;
    const cacheKey = `${dest}\0${spec}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey);
    const options = tsconfigs.get(dest) || {};
    const resolved = new Set();
    for (const target of entry(
      manifests.get(dest),
      match[2] ? './' + match[2] : '.',
    )) {
      if (
        typeof target !== 'string' ||
        target.startsWith('/') ||
        target.split('/').includes('..')
      )
        continue;
      const built = path.join(dest, target);
      const candidates = [built];
      for (const out of [options.declarationDir, options.outDir]) {
        if (typeof out !== 'string' || typeof options.rootDir !== 'string')
          continue;
        const prefix = path.join(dest, out) + '/';
        if (built.startsWith(prefix))
          candidates.push(
            path.join(
              dest,
              options.rootDir,
              built.slice(prefix.length).replace(/\.d\.([mc]?ts)$/, '.$1'),
            ),
          );
      }
      for (const candidate of candidates) {
        const found = findFile(candidate);
        if (
          found &&
          paths.has(found) &&
          (dest === '.' || found.startsWith(dest + '/'))
        )
          resolved.add(found);
      }
    }
    const result = resolved.size === 1 ? [...resolved][0] : undefined;
    cache.set(cacheKey, result);
    return result;
  }
  return { resolve, catalog };
}
module.exports = { workspaceIndex };
