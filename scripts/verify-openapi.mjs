#!/usr/bin/env node
/**
 * Checks openapi.yaml and the generator that produces it.
 *
 * Zero dependencies — run with `node scripts/verify-openapi.mjs` from the repo root.
 * If `js-yaml` happens to be installed it also parses the emitted YAML with a real
 * parser and deep-compares; without it that one check is skipped and reported.
 *
 * The YAML emitter is the fragile part here: ~100 lines of hand-rolled escaping
 * where every rule encodes a subtlety that is not obvious from reading it. Most of
 * what follows exists so the next person to touch it finds out what they broke.
 */

import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

import {
  buildDocument,
  toYaml,
  emitValue,
  scalar,
  number,
  yamlKey,
  buildTree,
  mergeExample,
  renderNode,
  mergeSchemas,
  HEADER,
  OUT_FILE,
} from './build-openapi.mjs';

let failures = 0;
let passed = 0;

function check(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (error) {
    failures += 1;
    console.error(`FAIL  ${name}\n      ${error.message.split('\n')[0]}`);
  }
}

/* ------------------------------------------------------------------ *
 * Emitter                                                             *
 * ------------------------------------------------------------------ */

/**
 * Reads a string back out of the emitter's own output without a YAML parser.
 *
 * Each form the emitter produces is decodable on its own terms: the quoted form is a
 * JSON string literal (YAML double-quoted scalars are a superset), the block form is
 * its lines with the indent removed, and a plain scalar is itself. Anything else
 * means the emitter invented a fourth form.
 */
function decode(value, indent = 1) {
  const { head, lines } = emitValue(value, indent);
  if (head === '|-') {
    const pad = '  '.repeat(indent);
    return lines.map((line) => (line ? line.slice(pad.length) : '')).join('\n');
  }
  assert.equal(lines.length, 0, 'scalars carry no trailing lines');
  return head.startsWith('"') ? JSON.parse(head) : head;
}

const ADVERSARIAL = {
  'indented first line': '    24-char ObjectId\n\nFound in the profile URL.',
  'tab-indented first line': '\tIndented with tab\nsecond line',
  'leading blank line': '\nfoo',
  'trailing newline': 'line a\nline b\n',
  'trailing spaces': 'line a   \nline b',
  'whitespace-only middle line': 'line a\n   \nline b',
  'colon-space': 'key: value\nsecond: line',
  'hash marker': 'text # not a comment\nmore',
  'quotes and backslash': 'He said "hi"\\n\nnext',
  'reserved words': 'null\nyes',
  'list marker': '- item one\n- item two',
  'unicode': 'café — naïve\nsecond ✓',
  'CRLF': 'line a\r\nline b',
  'code fence': 'Use:\n\n```\nGET /x\n```',
  'single line': 'plain description',
  'empty string': '',
};

for (const [name, value] of Object.entries(ADVERSARIAL)) {
  check(`emitter round-trips: ${name}`, () => assert.equal(decode(value), value));
}

check('block form is only used when it survives', () => {
  for (const value of Object.values(ADVERSARIAL)) {
    const { head, lines } = emitValue(value, 1);
    if (head !== '|-') continue;
    // A block scalar takes its indentation from the first non-empty line, so an
    // indented first line would truncate the scalar and corrupt the document.
    const first = lines.find(Boolean) ?? '';
    assert.ok(!/^\s/.test(first.slice(2)), `block form used for an indented string: ${value.slice(0, 20)}`);
    assert.ok(!value.endsWith('\n'), 'block form used for a string with a trailing newline');
  }
});

check('numbers stay numbers under YAML 1.1', () => {
  // Bare `1e-7` loads as the *string* '1e-7' in a 1.1 parser; the mantissa needs a
  // decimal point and the exponent needs a sign.
  for (const value of [1e-7, 1e21, 1.5e-10, -2e30]) {
    assert.match(number(value), /^-?\d+\.\d*e[-+]\d+$/, `${value} -> ${number(value)}`);
  }
  for (const value of [0, 1, -3.5, 303.986, 0.0001]) {
    assert.equal(number(value), String(value));
  }
});

check('scalars that could be misread are quoted', () => {
  for (const value of ['yes', 'no', 'on', 'off', 'true', 'null', '~', 'y', 'N']) {
    assert.ok(scalar(value).startsWith('"'), `${value} should be quoted`);
  }
  for (const value of ['12:30', '- dash', '#hash', '*star', '&anchor', 'a: b', 'trailing ']) {
    assert.ok(scalar(value).startsWith('"'), `${value} should be quoted`);
  }
});

check('keys that could be misread are quoted', () => {
  for (const key of ['200', '6813b7039403bc4170a5d68a', 'application/json', 'yes', '']) {
    assert.ok(yamlKey(key).startsWith('"'), `${key} should be quoted`);
  }
  for (const key of ['_id', '__v', 'userId', 'nextCursor']) {
    assert.equal(yamlKey(key), key);
  }
});

/* ------------------------------------------------------------------ *
 * Schema construction                                                 *
 * ------------------------------------------------------------------ */

check('dotted paths rebuild into nested schemas', () => {
  const tree = buildTree({ items: 'array of objects', 'items[].id': 'string', 'items[].n': 'number' });
  assert.deepEqual(renderNode(tree), {
    type: 'object',
    properties: {
      items: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, n: { type: 'number' } } } },
    },
  });
});

check('a leading [] segment makes the response an array', () => {
  const tree = buildTree({ '[].id': 'string' });
  assert.deepEqual(renderNode(tree), { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } } } });
});

check('a [] segment marks its own node, not the response root', () => {
  const tree = buildTree({ 'data.[].id': 'string' });
  assert.equal(renderNode(tree).type, 'object', 'nested [] must not make the whole response an array');
});

check('ObjectId keys collapse into a map, even with one sample', () => {
  const one = renderNode(buildTree({ '6813b7039403bc4170a5d68a': 'number' }));
  assert.equal(one.additionalProperties.type, 'number');
  assert.equal(one.propertyNames.pattern, '^[0-9a-f]{24}$');
  assert.ok(!one.properties, 'a sampled ObjectId must not become a literal property');
});

check('merging object samples is order-independent', () => {
  const a = { type: 'object', properties: { bunker: { type: 'number' } } };
  const b = { type: 'object' };
  assert.deepEqual(mergeSchemas([a, b]).properties, mergeSchemas([b, a]).properties);
  assert.ok(mergeSchemas([b, a]).properties.bunker, 'keys from the later sample must survive');
});

check('the example fills gaps the field list misses', () => {
  const tree = buildTree({ id: 'string' });
  mergeExample(tree, { id: 'x', extra: 7, sometimesNull: null });
  const schema = renderNode(tree);
  assert.equal(schema.properties.extra.type, 'number');
  assert.ok('sometimesNull' in schema.properties);
});

check('documented types win over the example', () => {
  const tree = buildTree({ n: 'string' });
  mergeExample(tree, { n: 12345 });
  assert.equal(renderNode(tree).properties.n.type, 'string');
});

check('a key seen as both a value and null becomes nullable', () => {
  const tree = buildTree({});
  mergeExample(tree, { items: [{ weapon: { code: 'x' } }, { weapon: null }] });
  assert.deepEqual(renderNode(tree).properties.items.items.properties.weapon.type, ['object', 'null']);
});

/* ------------------------------------------------------------------ *
 * The generated document                                              *
 * ------------------------------------------------------------------ */

const document = buildDocument();

check('openapi.yaml on disk matches the generator', () => {
  assert.equal(readFileSync(OUT_FILE, 'utf8'), HEADER + toYaml(document), 'run `node scripts/build-openapi.mjs`');
});

check('generation is deterministic', () => {
  assert.equal(toYaml(buildDocument()), toYaml(document));
});

check('every $ref resolves', () => {
  const refs = [];
  (function walk(node) {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref') refs.push(value);
      else walk(value);
    }
  })(document);
  assert.ok(refs.length > 0, 'expected the document to use $refs');
  for (const ref of refs) {
    const target = ref.replace(/^#\//, '').split('/').reduce((node, part) => node?.[part], document);
    assert.ok(target, `unresolved $ref: ${ref}`);
  }
});

check('every operation is complete', () => {
  for (const [path, item] of Object.entries(document.paths)) {
    const operation = item.get;
    assert.ok(operation.operationId, `${path}: missing operationId`);
    assert.ok(operation.summary, `${path}: missing summary`);
    assert.ok(operation.tags?.length, `${path}: missing tags`);
    assert.ok(operation.responses['200'], `${path}: missing 200`);
    assert.ok(operation.responses['400'], `${path}: missing 400`);
    for (const requirement of operation.security ?? []) {
      for (const scheme of Object.keys(requirement)) {
        assert.ok(document.components.securitySchemes[scheme], `${path}: unknown scheme ${scheme}`);
      }
    }
  }
});

check('operationIds are unique', () => {
  const ids = Object.values(document.paths).map((item) => item.get.operationId);
  assert.equal(new Set(ids).size, ids.length);
});

check('info.version matches the changelog', () => {
  const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  assert.equal(document.info.version, changelog.match(/^## \[(\d+\.\d+\.\d+)\]/m)[1]);
});

/* ------------------------------------------------------------------ *
 * Optional: parse with a real YAML parser                             *
 * ------------------------------------------------------------------ */

let yaml = null;
try {
  // js-yaml 4 exposes named exports from its ESM build and a default from CJS.
  const module = await import('js-yaml');
  yaml = typeof module.load === 'function' ? module : module.default;
  if (typeof yaml?.load !== 'function') throw new Error('js-yaml has no load()');
} catch (error) {
  // Set VERIFY_REQUIRE_YAML=1 (CI does) so this cannot silently pass as skipped.
  if (process.env.VERIFY_REQUIRE_YAML) {
    console.error(`FAIL  js-yaml required but unusable\n      ${error.message}`);
    process.exit(1);
  }
}

if (yaml) {
  check('emitted YAML parses back to the exact document', () => {
    // js-yaml defaults to the YAML 1.1 core schema, the stricter resolver where
    // `yes`/`no`/`on`/`off` and sexagesimals are live hazards.
    assert.deepEqual(yaml.load(toYaml(document)), JSON.parse(JSON.stringify(document)));
  });
  check('emitted YAML preserves key order', () => {
    assert.equal(JSON.stringify(yaml.load(toYaml(document))), JSON.stringify(document));
  });
}

/* ------------------------------------------------------------------ */

const skipped = yaml ? '' : ' (2 skipped — js-yaml not installed)';
console.log(`${passed} passed, ${failures} failed${skipped}`);
process.exit(failures ? 1 : 0);
