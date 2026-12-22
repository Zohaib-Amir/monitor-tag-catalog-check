import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { isMap, isNode, isScalar, isSeq, LineCounter, parseAllDocuments, parseDocument, visit } from 'yaml';
import type { Node, Scalar, YAMLSeq } from 'yaml';

export type Rule = 'missing-service' | 'service-mismatch' | 'team-mismatch' | 'missing-team' | 'cannot-verify';

export interface Catalog {
  name: string;
  owner: string;
  ownerField: string;
}

/** A text replacement in the original file, by character offset. */
export interface Edit {
  start: number;
  end: number;
  text: string;
}

export interface Finding {
  file: string;
  line: number;
  rule: Rule;
  message: string;
  hint?: string;
  fix?: Edit;
}

export interface FileResult {
  file: string;
  src: string;
  lists: number;
  findings: Finding[];
  error?: string;
}

interface Ctx {
  src: string;
  file: string;
  json: boolean;
  eol: string;
  catalog: Catalog;
  params: Map<string, string>;
  line: (offset: number) => number;
}

/** One entry of a tag list, resolved to `key:value` text where possible. */
interface Item {
  node: Node;
  start: number;
  raw: string;
  key?: string;
  value?: string;
  reason?: string;
}

export function readCatalog(repoDir: string, ownerField = 'spec.owner'): Catalog {
  const path = join(repoDir, 'catalog-info.yaml');
  if (!existsSync(path)) throw new Error(`no catalog-info.yaml in ${repoDir}`);
  // A catalog file may hold several entities; the first one names the service.
  const [doc] = parseAllDocuments(readFileSync(path, 'utf8'));
  const data: unknown = doc?.toJS();
  const name = dig(data, 'metadata.name');
  const ownerRef = dig(data, ownerField);
  if (typeof name !== 'string') throw new Error('catalog-info.yaml has no metadata.name');
  if (typeof ownerRef !== 'string') throw new Error(`catalog-info.yaml has no ${ownerField} (see --owner-field)`);
  // Backstage-style entity refs such as group:default/example-team end with the team name.
  const owner = ownerRef.replace(/^group:/, '').split('/').pop() ?? ownerRef;
  return { name, owner, ownerField };
}

function dig(data: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>((o, key) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[key] : undefined), data);
}

export function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.name.startsWith('.') || entry.name === 'node_modules') return [];
      if (entry.isDirectory()) return listFiles(path);
      return /\.(ya?ml|json)$/.test(entry.name) && entry.name !== 'catalog-info.yaml' ? [path] : [];
    });
}

export function checkRepo(repoDir: string, catalog: Catalog): FileResult[] {
  return listFiles(repoDir).map((path) =>
    checkFile(readFileSync(path, 'utf8'), relative(repoDir, path).split(sep).join('/'), catalog),
  );
}

/** Finds every `Tags:` / `tags:` list in a YAML or JSON file and checks it against the catalog. */
export function checkFile(src: string, file: string, catalog: Catalog): FileResult {
  const lineCounter = new LineCounter();
  // Unknown tags such as !Sub and !Ref only produce warnings; the scalar keeps its tag.
  const doc = parseDocument(src, { lineCounter });
  if (doc.errors.length) {
    return { file, src, lists: 0, findings: [], error: doc.errors[0].message.split('\n')[0].replace(/:$/, '') };
  }
  const ctx: Ctx = {
    src,
    file,
    json: file.endsWith('.json'),
    eol: src.includes('\r\n') ? '\r\n' : '\n',
    catalog,
    params: parameterDefaults(isMap(doc.contents) ? doc.contents.get('Parameters', true) : undefined),
    line: (offset) => lineCounter.linePos(offset).line,
  };
  const findings: Finding[] = [];
  let lists = 0;
  visit(doc, {
    Pair(_, pair) {
      if (!isScalar(pair.key) || !/^tags$/i.test(String(pair.key.value)) || !isSeq(pair.value)) return;
      // AWS resource tags are Key/Value maps, not Datadog key:value strings.
      if (pair.value.items.some((item) => isMap(item) && !item.tag)) return;
      lists++;
      findings.push(...checkTags(pair.value, ctx, ctx.line(pair.key.range?.[0] ?? 0)));
    },
  });
  return { file, src, lists, findings };
}

function parameterDefaults(params: unknown): Map<string, string> {
  const defaults = new Map<string, string>();
  if (!isMap(params)) return defaults;
  for (const { key, value } of params.items) {
    const def = isMap(value) ? value.get('Default') : undefined;
    if (isScalar(key) && def != null && typeof def !== 'object') defaults.set(String(key.value), String(def));
  }
  return defaults;
}

function checkTags(seq: YAMLSeq, ctx: Ctx, listLine: number): Finding[] {
  const { catalog, file } = ctx;
  const items = seq.items.filter(isNode).map((node) => describe(node, ctx));
  const findings: Finding[] = [];
  for (const item of items) {
    const at = { file, line: ctx.line(item.start) };
    if (item.reason) {
      if (item.key === undefined || item.key === 'service' || item.key === 'team') {
        findings.push({ ...at, rule: 'cannot-verify', message: `cannot verify ${item.raw}: ${item.reason}` });
      }
    } else if (item.key === 'service' && item.value !== catalog.name) {
      findings.push({
        ...at,
        rule: 'service-mismatch',
        message: `service:${item.value} does not match metadata.name ${catalog.name}`,
        hint: nearMiss(item.value ?? '', catalog.name),
        fix: replaceItem(item, ctx),
      });
    } else if (item.key === 'team' && item.value !== catalog.owner) {
      findings.push({
        ...at,
        rule: 'team-mismatch',
        message: `team:${item.value} does not match ${catalog.ownerField} ${catalog.owner}`,
      });
    }
  }
  // An unresolved item with an unknown key might be the service or team tag, so it counts as present.
  const has = (key: string) => items.some((item) => item.key === key || (item.reason && item.key === undefined));
  if (!has('service')) {
    findings.push({
      file,
      line: listLine,
      rule: 'missing-service',
      message: `no service tag, expected service:${catalog.name}`,
      fix: insertService(seq, ctx),
    });
  }
  if (!has('team')) {
    findings.push({
      file,
      line: listLine,
      rule: 'missing-team',
      message: `no team tag (${catalog.ownerField} is ${catalog.owner}); not added automatically`,
    });
  }
  return findings;
}

function describe(node: Node, ctx: Ctx): Item {
  const start = itemStart(node, ctx.src);
  const item: Item = { node, start, raw: ctx.src.slice(start, node.range?.[1]).replace(/\s+/g, ' ') };
  const { text, reason, template } = resolve(node, ctx.params);
  if (reason) {
    // For `!Sub 'service:${Name}'` the key is still known even though the value is not.
    const key = template?.match(/^([^:$]+):/)?.[1];
    return { ...item, reason, key };
  }
  const colon = text.indexOf(':');
  return colon < 0 ? { ...item, key: text } : { ...item, key: text.slice(0, colon), value: text.slice(colon + 1) };
}

/** Resolves plain strings, `!Ref Param` and `!Sub '...${Param}...'` against parameter defaults. */
function resolve(node: Node, params: Map<string, string>): { text: string; reason?: string; template?: string } {
  if (!isScalar(node)) return { text: '', reason: `${node.tag ?? 'a nested value'} is not evaluated` };
  const value = String(node.value).trim();
  if (!node.tag) return { text: value };
  if (node.tag === '!Ref') {
    const resolved = params.get(value);
    return resolved === undefined ? { text: '', reason: `parameter ${value} has no Default` } : { text: resolved };
  }
  if (node.tag === '!Sub') {
    let reason: string | undefined;
    const text = value.replace(/\$\{(!?)([^}]*)\}/g, (match, literal: string, name: string) => {
      if (literal) return `\${${name}}`;
      const resolved = params.get(name);
      if (resolved !== undefined) return resolved;
      reason ??= name.includes('::') || name.includes('.') ? `\${${name}} is only known at deploy time` : `parameter ${name} has no Default`;
      return match;
    });
    return reason ? { text: '', reason, template: value } : { text };
  }
  return { text: '', reason: `${node.tag} is not evaluated` };
}

/** The offset where an item starts in the source, including a leading `!Sub` or `!Ref`. */
function itemStart(node: Node, src: string): number {
  const start = node.range?.[0] ?? 0;
  const tagAt = node.tag?.startsWith('!') ? src.lastIndexOf(node.tag, start) : -1;
  return tagAt >= 0 ? tagAt : start;
}

function nearMiss(actual: string, expected: string): string | undefined {
  const normalise = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  return normalise(actual) === normalise(expected)
    ? `near miss: ${actual} -> ${expected} (differs only in case or separators)`
    : undefined;
}

function quoteFor(ctx: Ctx, node?: Scalar): string {
  if (ctx.json) return '"';
  if (!node || node.tag) return '';
  return node.type === 'QUOTE_DOUBLE' ? '"' : node.type === 'QUOTE_SINGLE' ? "'" : '';
}

function replaceItem(item: Item, ctx: Ctx): Edit {
  const q = quoteFor(ctx, item.node as Scalar);
  return { start: item.start, end: item.node.range?.[1] ?? item.start, text: `${q}service:${ctx.catalog.name}${q}` };
}

function insertService(seq: YAMLSeq, ctx: Ctx): Edit | undefined {
  const q = quoteFor(ctx);
  const tag = `${q}service:${ctx.catalog.name}${q}`;
  const first = seq.items.find(isNode);
  if (seq.flow) {
    const open = (seq.range?.[0] ?? 0) + 1;
    if (!first) return { start: open, end: open, text: tag };
    const start = itemStart(first, ctx.src);
    return { start, end: start, text: `${tag},${ctx.src.slice(open, start) || ' '}` };
  }
  if (!first) return undefined;
  const start = itemStart(first, ctx.src);
  const lineStart = ctx.src.lastIndexOf('\n', start - 1) + 1;
  const prefix = ctx.src.slice(lineStart, start);
  // Copy the first item's indentation and dash; anything more unusual is left to a person.
  if (!/^[ \t]*-[ \t]+$/.test(prefix)) return undefined;
  return { start: lineStart, end: lineStart, text: `${prefix}${tag}${ctx.eol}` };
}

export function applyEdits(src: string, edits: Edit[]): string {
  return [...edits]
    .sort((a, b) => b.start - a.start)
    .reduce((text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end), src);
}

/** Line number and `-`/`+` lines for one edit, without the lines it leaves unchanged. */
export function describeEdit(src: string, edit: Edit): { line: number; diff: string[] } {
  const lineStart = src.lastIndexOf('\n', edit.start - 1) + 1;
  const lineEnd = src.indexOf('\n', edit.end) < 0 ? src.length : src.indexOf('\n', edit.end);
  const split = (text: string) => text.replace(/\r/g, '').split('\n');
  const before = split(src.slice(lineStart, lineEnd));
  const after = split(src.slice(lineStart, edit.start) + edit.text + src.slice(edit.end, lineEnd));
  let line = src.slice(0, lineStart).split('\n').length;
  while (before.length && after.length && before[0] === after[0]) {
    before.shift();
    after.shift();
    line++;
  }
  while (before.length && after.length && before.at(-1) === after.at(-1)) {
    before.pop();
    after.pop();
  }
  return { line, diff: [...before.map((l) => `- ${l}`), ...after.map((l) => `+ ${l}`)] };
}
