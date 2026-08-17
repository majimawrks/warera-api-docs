#!/usr/bin/env node
/**
 * Builds openapi.yaml from the per-endpoint spec.json files under specs/.
 *
 * Zero dependencies — run with `node scripts/build-openapi.mjs` from the repo root.
 *
 * Endpoints and schemas come from `specs/`. The document-level prose —
 * `info.description`, `servers`, the shared error examples and the securityScheme
 * descriptions — is authored in this file, so editing that text means editing this
 * script rather than anything under `specs/`.
 *
 * The source specs describe the *unwrapped* tRPC payload (what you get from
 * `result.data`). The real HTTP body wraps it, so responses here are modelled as
 * `{ result: { data: <payload> } }` with the payload lifted into a component schema.
 */

import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SPECS_DIR = join(ROOT, 'specs');
const OUT_FILE = join(ROOT, 'openapi.yaml');

const OPENAPI_VERSION = '3.1.1';
const SERVER_URL = 'https://api2.warera.io/trpc';
const OBJECT_ID = /^[0-9a-f]{24}$/;

/* ------------------------------------------------------------------ *
 * Loading                                                             *
 * ------------------------------------------------------------------ */

const REQUIRED_SPEC_KEYS = ['endpoint', 'namespace', 'method', 'auth', 'description', 'exampleResult'];

function loadSpecs() {
  return readdirSync(SPECS_DIR)
    .filter((name) => statSync(join(SPECS_DIR, name)).isDirectory())
    .sort()
    .map((name) => {
      const file = join(SPECS_DIR, name, 'spec.json');
      const spec = JSON.parse(readFileSync(file, 'utf8'));
      // Without this a malformed spec surfaces as a TypeError deep in the YAML
      // emitter, naming neither the file nor the field that caused it.
      for (const key of REQUIRED_SPEC_KEYS) {
        if (spec[key] === undefined) throw new Error(`${file}: missing "${key}"`);
      }
      return spec;
    });
}

/**
 * Takes `info.version` from the newest released CHANGELOG heading, so the published
 * spec advertises a version that exists and there is no second place to bump at
 * release time. `[Unreleased]` carries no version and is skipped.
 */
function loadApiVersion() {
  const changelog = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
  const match = changelog.match(/^## \[(\d+\.\d+\.\d+)\]/m);
  if (!match) throw new Error('No released version heading found in CHANGELOG.md');
  return match[1];
}

/**
 * Reads the sidebar so OpenAPI tags match the groupings the docs site already
 * uses (battleRanking lives under "Battle", tradingOrder under "Item Trading", …).
 */
function loadTagGroups() {
  const groups = new Map();
  const order = [];
  let current = null;
  for (const line of readFileSync(join(ROOT, '_sidebar.md'), 'utf8').split('\n')) {
    const header = line.match(/^- \*\*(.+?)\*\*\s*$/);
    if (header) {
      current = header[1];
      if (!order.includes(current)) order.push(current);
      continue;
    }
    const entry = line.match(/^\s+- \[(.+?)\]/);
    if (entry && current) groups.set(entry[1], current);
  }
  return { groups, order };
}

/* ------------------------------------------------------------------ *
 * Field-path tree building                                            *
 * ------------------------------------------------------------------ *
 * Source specs flatten output structures into dotted paths:
 *   "items[].stats.likes"  → array of objects, nested object, leaf
 *   "[].taxes.income"      → the response itself is an array
 *   "<objectId>.stats"     → a map keyed by id (see collapseIdMaps)
 */

function newNode() {
  return { type: null, children: new Map(), items: null };
}

function ensureItems(node) {
  if (!node.items) node.items = newNode();
  return node.items;
}

function buildTree(fields) {
  const root = newNode();
  for (const [path, type] of Object.entries(fields)) {
    let cursor = root;
    const segments = path.split('.');
    segments.forEach((segment, index) => {
      const isLast = index === segments.length - 1;
      if (segment === '[]') {
        // A bare `[]` segment marks the node it sits on as an array; descend into
        // its element schema. At position 0 that node is the response body itself.
        if (!cursor.type) cursor.type = 'array of objects';
        cursor = ensureItems(cursor);
        if (isLast) cursor.type = type;
        return;
      }
      const isArray = segment.endsWith('[]');
      const name = isArray ? segment.slice(0, -2) : segment;
      if (!cursor.children.has(name)) cursor.children.set(name, newNode());
      const child = cursor.children.get(name);
      if (isLast && !isArray) child.type = type;
      cursor = isArray ? ensureItems(child) : child;
      if (isLast && isArray && !child.type) child.type = 'array of objects';
    });
  }
  return root;
}

/**
 * Folds the sample response into the tree built from the field list.
 *
 * The two disagree: several field lists omit keys their own example contains
 * (`country.getAllCountries` only documents the first country's keys, so
 * `discordUrl` from the second is missing; `battle.getBattles` omits all of
 * `currentRound`). Documented types always win — the example only fills gaps,
 * which keeps each schema consistent with the example shipped beside it.
 */
function mergeExample(node, value) {
  if (Array.isArray(value)) {
    if (!node.type) node.type = 'array of objects';
    const items = ensureItems(node);
    for (const element of value) mergeExample(items, element);
    return;
  }

  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (!node.children.has(key)) node.children.set(key, newNode());
      mergeExample(node.children.get(key), child);
    }
    if (!node.type) node.type = 'object';
    return;
  }

  // Recorded even when a type is already known: some keys hold a value in one
  // array element and null in the next (`lastHits[].weapon`, `lastHits[].ammo`).
  if (value === null) {
    node.observedNull = true;
    return;
  }
  if (node.type) return;
  node.type = typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : 'string';
}

/* ------------------------------------------------------------------ *
 * Schema rendering                                                    *
 * ------------------------------------------------------------------ */

const SCALARS = {
  string: { type: 'string' },
  number: { type: 'number' },
  boolean: { type: 'boolean' },
  'string | null': { type: ['string', 'null'] },
};

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Union two object schemas produced from different samples of the same shape. */
function mergeSchemas(schemas, path = 'map value') {
  const [first, ...rest] = schemas;
  if (rest.every((s) => deepEqual(s, first))) return first;

  // Nested id-maps: union what the values look like, keeping the propertyNames rule.
  if (schemas.every((s) => s.type === 'object' && s.additionalProperties)) {
    const values = schemas.map((s) => s.additionalProperties);
    return { ...first, additionalProperties: mergeSchemas(values, `${path}[*]`) };
  }

  // Anything else — mixed scalars, an object against an array — cannot be unioned.
  // Keeping the first sample is a guess, so say so rather than let a wrong schema
  // through silently.
  if (!schemas.every((s) => s.type === 'object' && !s.$ref)) {
    console.warn(`warning: ${path} has ${schemas.length} incompatible shapes; keeping the first`);
    return first;
  }

  // A sample with no observed keys carries no `properties` at all. Treating that as
  // an empty set keeps the union order-independent: `{bunker}` merged with `{}` is
  // `{bunker}` either way round, rather than whichever sample came first.
  const properties = {};
  for (const schema of schemas) {
    for (const [key, value] of Object.entries(schema.properties ?? {})) {
      properties[key] = properties[key] ? mergeSchemas([properties[key], value], `${path}.${key}`) : value;
    }
  }
  // Spread `first` so description/propertyNames/required survive: only `properties`
  // is being unioned here.
  return { ...first, properties };
}

/**
 * Turns `{ "<id1>": {...}, "<id2>": {...} }` into an `additionalProperties` map so
 * the spec documents the shape rather than hardcoding two sampled ObjectIds.
 */
function collapseIdMap(children) {
  // One key is enough evidence when it is a 24-char hex ObjectId — requiring two
  // would let a sample trimmed to a single entry ship that id as a literal property,
  // which is the outcome this function exists to prevent.
  const keys = [...children.keys()];
  if (keys.length === 0 || !keys.every((key) => OBJECT_ID.test(key))) return null;
  return {
    type: 'object',
    description: 'Map keyed by 24-character hexadecimal ObjectId.',
    propertyNames: { pattern: '^[0-9a-f]{24}$' },
    additionalProperties: mergeSchemas(keys.map((key) => renderNode(children.get(key)))),
  };
}

/** Widens a schema to allow null when the sample response contained one. */
function allowNull(schema, node) {
  if (!node.observedNull || typeof schema.type !== 'string') return schema;
  return { ...schema, type: [schema.type, 'null'] };
}

function renderNode(node) {
  return allowNull(renderNodeType(node), node);
}

function renderNodeType(node) {
  const idMap = node.children.size ? collapseIdMap(node.children) : null;
  if (idMap) return idMap;

  const properties = {};
  for (const [name, child] of node.children) properties[name] = renderNode(child);
  const hasProperties = Object.keys(properties).length > 0;

  const type = node.type;

  if (type === 'array of strings') return { type: 'array', items: { type: 'string' } };

  if (type === 'array of objects' || type === 'array' || (!type && node.items)) {
    const items = node.items ? renderNode(node.items) : null;
    if (items && (items.type || items.properties || items.additionalProperties)) {
      return { type: 'array', items };
    }
    return type === 'array of objects'
      ? { type: 'array', items: { type: 'object' } }
      : { type: 'array', description: 'Element type not observed in sample responses.' };
  }

  if (type === 'object' || (!type && hasProperties)) {
    return hasProperties ? { type: 'object', properties } : { type: 'object' };
  }

  if (SCALARS[type]) return { ...SCALARS[type] };

  // Leaf with children but a scalar declared type — keep the observed structure.
  if (hasProperties) return { type: 'object', properties };

  return node.observedNull ? { description: 'Only `null` was observed in sample responses.' } : {};
}

function inputSchema(input) {
  const properties = {};
  const required = [];
  for (const [name, meta] of Object.entries(input)) {
    const schema =
      meta.type === 'array of strings'
        ? { type: 'array', items: { type: 'string' } }
        : { ...(SCALARS[meta.type] ?? { type: 'string' }) };
    if (meta.enum) schema.enum = meta.enum;
    if (meta.description) schema.description = meta.description;
    properties[name] = schema;
    if (meta.required) required.push(name);
  }
  const schema = { type: 'object', properties };
  if (required.length) schema.required = required;
  return schema;
}

/* ------------------------------------------------------------------ *
 * Naming                                                              *
 * ------------------------------------------------------------------ */

const capitalize = (value) => value.charAt(0).toUpperCase() + value.slice(1);
const operationId = (spec) => `${spec.namespace}${capitalize(spec.method)}`;
const schemaName = (spec) => `${capitalize(spec.namespace)}${capitalize(spec.method)}`;

/**
 * Defines each distinct payload shape once and aliases the duplicates.
 *
 * Different endpoints do return identical shapes — `referral.getUserReferrals` and
 * its paginated twin are byte-identical today. Every endpoint keeps its own
 * predictable `<Endpoint>Payload` name; the repeats become `$ref`s to the first
 * one defined, so nothing has to hardcode which endpoints happen to match.
 */
function dedupePayloads(schemas) {
  const canonical = new Map();
  for (const [name, schema] of Object.entries(schemas)) {
    if (!name.endsWith('Payload')) continue;
    const shape = JSON.stringify(schema);
    if (canonical.has(shape)) {
      schemas[name] = { $ref: `#/components/schemas/${canonical.get(shape)}` };
    } else {
      canonical.set(shape, name);
    }
  }
}

/* ------------------------------------------------------------------ *
 * Document assembly                                                   *
 * ------------------------------------------------------------------ */

const INFO_DESCRIPTION = `Community-made OpenAPI description of the [WarEra](https://warera.io) game API.

**Disclaimer:** not affiliated with, endorsed by, or maintained by the WarEra
development team. It was produced by calling the endpoints and observing the
responses, so it may be incomplete or out of date.

## tRPC over HTTP

The backend is a [tRPC](https://trpc.io) server. Every procedure is a \`GET\`
whose path is \`<namespace>.<method>\`, and inputs travel as a single JSON-encoded
\`input\` query parameter:

\`\`\`
GET https://api2.warera.io/trpc/user.getUserLite?input={"userId":"<userId>"}
\`\`\`

## Response envelope

Successful responses wrap the payload in \`result.data\`; failures return an
\`error\` object instead. The per-endpoint schemas below describe the full HTTP
body, so the documented payload sits under \`result.data\`.

## Authentication

Most endpoints are public. Where auth applies, the API accepts a bearer token in
the \`Authorization\` header; the \`referral.*\` endpoints require a JWT session
cookie specifically and reject API keys.

## A note on field types

Types were inferred from observed responses. Fields documented as
\`["string", "null"]\` were only ever seen as \`null\`, so their non-null type is
unconfirmed — some are numeric in practice.

Each schema is the union of the endpoint's documented field list and the keys
present in its sample response; where the two disagree, the documented type wins.`;

function buildDocument() {
  const specs = loadSpecs();
  const { groups, order } = loadTagGroups();

  const schemas = {};
  const paths = {};

  // Payload + input schemas, keyed so responses can $ref them.
  for (const spec of specs) {
    const name = schemaName(spec);
    const tree = buildTree(spec.output?.fields ?? {});
    mergeExample(tree, spec.exampleResult ?? {});
    // No description here: it would repeat the operation summary a third time.
    schemas[`${name}Payload`] = renderNode(tree);
    if (Object.keys(spec.input ?? {}).length) schemas[`${name}Input`] = inputSchema(spec.input);
  }

  dedupePayloads(schemas);

  for (const spec of specs) {
    const name = schemaName(spec);
    const input = spec.input ?? {};
    const hasInput = Object.keys(input).length > 0;
    const inputRequired = Object.values(input).some((meta) => meta.required);

    const operation = {
      operationId: operationId(spec),
      summary: spec.description,
      // Only carry a description when it adds something past the summary.
      ...(spec.notes ? { description: spec.notes } : {}),
      tags: [groups.get(spec.endpoint) ?? capitalize(spec.namespace)],
    };

    if (hasInput) {
      const media = { schema: { $ref: `#/components/schemas/${name}Input` } };
      if (Object.keys(spec.exampleRequest ?? {}).length) media.example = spec.exampleRequest;
      operation.parameters = [
        {
          name: 'input',
          in: 'query',
          required: inputRequired,
          description: 'tRPC input object, JSON-encoded and URL-encoded.',
          content: { 'application/json': media },
        },
      ];
    }

    // Public endpoints carry no `security` key of their own — they inherit the
    // root-level `security: []`. Repeating it per operation would restate the
    // default 17 times; omitting it *and* the root default would leave the spec
    // with no declared security at all, which linters flag.
    if (spec.auth !== 'none') {
      operation.security =
        spec.auth === 'required'
          ? // Scoped to the namespace rather than to `auth: "required"`, because it
            // is referral.* specifically that documents rejecting API keys. Keying
            // it on the auth level would silently deny the bearer scheme to the
            // next authenticated endpoint someone documents.
            spec.namespace === 'referral'
            ? [{ jwtCookie: [] }]
            : [{ bearerAuth: [] }, { jwtCookie: [] }]
          : [{}, { bearerAuth: [] }, { jwtCookie: [] }];
    }

    operation.responses = {
      200: {
        description: 'Successful response.',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                result: {
                  type: 'object',
                  properties: { data: { $ref: `#/components/schemas/${name}Payload` } },
                  required: ['data'],
                },
              },
              required: ['result'],
            },
            example: { result: { data: spec.exampleResult } },
          },
        },
      },
      400: { $ref: '#/components/responses/BadRequest' },
    };
    if (spec.auth !== 'none') {
      operation.responses[401] = { $ref: '#/components/responses/Unauthorized' };
    }

    paths[`/${spec.endpoint}`] = { get: operation };
  }

  // Tag descriptions name the namespaces they cover — several tags span more than
  // one (Battle holds battle + battleRanking, Item Trading holds itemTrading +
  // tradingOrder), which is not obvious from the tag name alone.
  const namespacesByTag = new Map();
  for (const spec of specs) {
    const tag = groups.get(spec.endpoint) ?? capitalize(spec.namespace);
    if (!namespacesByTag.has(tag)) namespacesByTag.set(tag, new Set());
    namespacesByTag.get(tag).add(spec.namespace);
  }

  const tags = order
    .filter((tag) => namespacesByTag.has(tag))
    .map((tag) => {
      const namespaces = [...namespacesByTag.get(tag)].map((ns) => `\`${ns}\``);
      const list =
        namespaces.length > 1
          ? `${namespaces.slice(0, -1).join(', ')} and ${namespaces.at(-1)}`
          : namespaces[0];
      return {
        name: tag,
        description: `Endpoints in the ${list} namespace${namespaces.length > 1 ? 's' : ''}.`,
      };
    });

  schemas.TrpcError = {
    type: 'object',
    description: 'Error envelope returned instead of `result` when a call fails.',
    properties: {
      error: {
        type: 'object',
        properties: {
          message: { type: 'string' },
          code: { type: 'number', description: 'JSON-RPC style error code.' },
          data: {
            type: 'object',
            properties: {
              code: { type: 'string', examples: ['BAD_REQUEST', 'UNAUTHORIZED'] },
              httpStatus: { type: 'number' },
              path: { type: 'string', description: 'The tRPC procedure that failed.' },
            },
          },
        },
        required: ['message', 'code'],
      },
    },
    required: ['error'],
  };

  return {
    openapi: OPENAPI_VERSION,
    info: {
      title: 'WarEra API (Community Documentation)',
      version: loadApiVersion(),
      summary: 'Community-documented endpoints of the WarEra tRPC API.',
      description: INFO_DESCRIPTION,
      license: { name: 'MIT', identifier: 'MIT' },
    },
    servers: [{ url: SERVER_URL, description: 'WarEra production API.' }],
    // Most endpoints are public, so no auth is the default; the ones that accept or
    // demand credentials override this.
    security: [],
    tags,
    paths,
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Session token sent as `Authorization: Bearer <token>`.',
        },
        jwtCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: 'jwt',
          description: 'JWT session cookie. Required by the `referral.*` endpoints.',
        },
      },
      responses: {
        BadRequest: {
          description: 'Invalid or missing `input`.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/TrpcError' },
              example: {
                error: {
                  message: '[\n  {\n    "code": "invalid_type",\n    "message": "Required"\n  }\n]',
                  code: -32600,
                  data: { code: 'BAD_REQUEST', httpStatus: 400, path: 'article.getArticlesPaginated' },
                },
              },
            },
          },
        },
        Unauthorized: {
          description: 'Authentication missing or rejected.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/TrpcError' },
              example: {
                error: {
                  message: 'Unauthorized',
                  code: -32001,
                  data: { code: 'UNAUTHORIZED', httpStatus: 401, path: 'referral.getUserReferrals' },
                },
              },
            },
          },
        },
      },
      schemas,
    },
  };
}

/* ------------------------------------------------------------------ *
 * YAML emitter                                                        *
 * ------------------------------------------------------------------ */

const RESERVED = /^(null|Null|NULL|~|true|True|TRUE|false|False|FALSE|y|Y|n|N|yes|Yes|no|No|on|On|off|Off)$/;
const PLAIN_SAFE = /^[A-Za-z_][A-Za-z0-9 _./+()'’,:-]*$/;

function plainSafe(value) {
  return (
    PLAIN_SAFE.test(value) &&
    !RESERVED.test(value) &&
    !value.includes(': ') &&
    !value.includes(' #') &&
    !value.endsWith(':') &&
    value === value.trim()
  );
}

function scalar(value) {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'number') return number(value);
  return plainSafe(value) ? value : JSON.stringify(value);
}

/**
 * YAML 1.1 parsers only read exponent notation as a float when the mantissa has a
 * decimal point and the exponent carries a sign, so `String(1e-7)` would load back
 * as the string `'1e-7'`. Normalising to `1.0e-7` reads as a number under both 1.1
 * and 1.2.
 */
function number(value) {
  const text = String(value);
  if (!/[eE]/.test(text)) return text;
  const [mantissa, exponent] = text.split(/[eE]/);
  return `${mantissa.includes('.') ? mantissa : `${mantissa}.0`}e${/^[-+]/.test(exponent) ? exponent : `+${exponent}`}`;
}

function yamlKey(key) {
  // Digit-leading keys stay quoted so they don't parse as numbers.
  return /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key) && !RESERVED.test(key) ? key : JSON.stringify(key);
}

/**
 * Renders a value at `indent`.
 *
 * Returns `head` — text that belongs on the parent's `key:` line (a scalar, `{}`,
 * `[]`, or the `|-` block-scalar marker) — plus any `lines` that follow. `head` is
 * null when the value opens a block that starts on the next line.
 */
function emitValue(value, indent) {
  const pad = '  '.repeat(indent);

  if (typeof value === 'string' && value.includes('\n')) {
    const lines = value.split('\n');
    // A block scalar takes its indentation from the first non-empty line, so an
    // indented first line (a markdown code block, say) silently produces
    // unparseable YAML. Trailing whitespace and a trailing newline are likewise
    // lost to stripping and `-` chomping. Fall back to the quoted form — the same
    // path every other awkward string already takes — rather than emit either.
    const blockSafe =
      !/^\s/.test(lines.find(Boolean) ?? '') &&
      !value.endsWith('\n') &&
      lines.every((line) => line === line.replace(/\s+$/, ''));
    if (!blockSafe) return { head: JSON.stringify(value), lines: [] };
    return { head: '|-', lines: lines.map((line) => (line ? pad + line : '')) };
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return { head: '[]', lines: [] };
    const lines = [];
    for (const item of value) {
      const rendered = emitValue(item, indent + 1);
      if (rendered.head !== null) {
        lines.push(`${pad}- ${rendered.head}`, ...rendered.lines);
      } else {
        const [first, ...rest] = rendered.lines;
        lines.push(`${pad}- ${first.slice((indent + 1) * 2)}`, ...rest);
      }
    }
    return { head: null, lines };
  }

  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 0) return { head: '{}', lines: [] };
    const lines = [];
    for (const [key, child] of entries) {
      const rendered = emitValue(child, indent + 1);
      lines.push(rendered.head !== null ? `${pad}${yamlKey(key)}: ${rendered.head}` : `${pad}${yamlKey(key)}:`);
      lines.push(...rendered.lines);
    }
    return { head: null, lines };
  }

  return { head: scalar(value), lines: [] };
}

function toYaml(document) {
  const { head, lines } = emitValue(document, 0);
  return `${head !== null ? head : lines.join('\n')}\n`;
}

/* ------------------------------------------------------------------ *
 * Entry point                                                         *
 * ------------------------------------------------------------------ */

const HEADER =
  '# Generated by scripts/build-openapi.mjs — do not edit by hand.\n' +
  '# Endpoints and schemas come from specs/<namespace>.<method>/spec.json;\n' +
  '# the document-level prose lives in the generator.\n';

function main() {
  const document = buildDocument();
  writeFileSync(OUT_FILE, HEADER + toYaml(document));

  if (process.env.OPENAPI_JSON_OUT) {
    writeFileSync(process.env.OPENAPI_JSON_OUT, JSON.stringify(document, null, 2));
  }

  const endpoints = Object.keys(document.paths).length;
  const schemas = Object.keys(document.components.schemas).length;
  console.log(`Wrote openapi.yaml — ${endpoints} endpoints, ${schemas} schemas.`);
}

// Exported so scripts/verify-openapi.mjs can exercise the pieces directly. The
// YAML escaping in particular encodes subtleties that are not obvious from
// reading it, and is the part most likely to break silently when edited.
export {
  main,
  buildDocument,
  toYaml,
  emitValue,
  scalar,
  number,
  plainSafe,
  yamlKey,
  buildTree,
  mergeExample,
  renderNode,
  inputSchema,
  mergeSchemas,
  dedupePayloads,
  HEADER,
  OUT_FILE,
};

// Only write files when run directly, so importing the module is side-effect free.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
