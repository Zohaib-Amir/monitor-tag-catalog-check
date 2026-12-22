import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.ts';

function run(...args: string[]) {
  const lines: string[] = [];
  const code = main(args, (line) => lines.push(line));
  return { code, out: lines.join('\n') };
}

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-tag-check-test-'));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const catalog = 'metadata:\n  name: example-service\nspec:\n  owner: example-team\n';

// A CloudFormation-style template with one monitor whose Tags list holds the given items.
function template(...tags: string[]): string {
  return [
    'Parameters:',
    '  Service: { Type: String, Default: example_service }',
    '  Name: { Type: String, Default: example-service }',
    "  ServiceTag: { Type: String, Default: 'service:example-service' }",
    '  Unset: { Type: String }',
    'Resources:',
    '  Monitor:',
    '    Type: Datadog::Monitors::Monitor',
    '    Properties:',
    '      Tags:',
    ...tags.map((tag) => `        - ${tag}`),
    '',
  ].join('\n');
}

const checkTags = (...tags: string[]) => run(repo({ 'catalog-info.yaml': catalog, 'monitor.yaml': template(...tags) }));
const good = ['team:example-team', 'service:example-service'];

describe('each rule has a failing and a passing fixture', () => {
  it.each([
    { rule: 'missing-service', fail: ['team:example-team'], pass: good },
    { rule: 'service-mismatch', fail: ['team:example-team', 'service:billing'], pass: good },
    { rule: 'team-mismatch', fail: ['team:old-team-name', 'service:example-service'], pass: good },
    { rule: 'missing-team', fail: ['service:example-service'], pass: good },
    { rule: 'cannot-verify', fail: ['team:example-team', "!Sub 'service:${Unset}'"], pass: ['team:example-team', "!Sub 'service:${Name}'"] },
    { rule: 'cannot-verify', fail: ['team:example-team', "!Sub 'service:${AWS::StackName}'"], pass: ['team:example-team', "!Sub 'service:${Name}'"] },
    { rule: 'cannot-verify', fail: ['team:example-team', '!Ref Unset'], pass: ['team:example-team', '!Ref ServiceTag'] },
  ])('$rule: $fail.1', ({ rule, fail, pass }) => {
    const bad = checkTags(...fail);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain(rule);
    const ok = checkTags(...pass);
    expect(ok.out).not.toContain(rule);
    expect(ok.code).toBe(0);
  });

  it('gives a near-miss hint only when the names differ in case or separators', () => {
    expect(checkTags('team:example-team', "!Sub 'service:${Service}'").out).toContain(
      'near miss: example_service -> example-service',
    );
    expect(checkTags('team:example-team', 'service:billing').out).not.toContain('near miss');
  });

  it('does not also report a missing service tag when the service tag cannot be verified', () => {
    const { out } = checkTags('team:example-team', "!Sub 'service:${Unset}'");
    expect(out).toContain("cannot verify !Sub 'service:${Unset}': parameter Unset has no Default");
    expect(out).not.toContain('missing-service');
  });

  it('checks Datadog monitor JSON', () => {
    const monitor = (tags: string[]) => JSON.stringify({ name: 'm', type: 'query alert', query: 'q', tags }, null, 2);
    const bad = run(repo({ 'catalog-info.yaml': catalog, 'm.json': monitor(['team:example-team']) }));
    expect(bad.code).toBe(1);
    expect(bad.out).toContain('m.json:5  missing-service');
    expect(run(repo({ 'catalog-info.yaml': catalog, 'm.json': monitor(good) })).code).toBe(0);
  });

  it('ignores AWS resource tags, which are Key/Value maps', () => {
    const yaml = 'Resources:\n  Bucket:\n    Properties:\n      Tags:\n        - Key: team\n          Value: other\n';
    expect(run(repo({ 'catalog-info.yaml': catalog, 'b.yaml': yaml })).out).toContain('no findings in 0 tag lists');
  });

  it('reads the owner from a configurable field and accepts group entity refs', () => {
    const dir = repo({
      'catalog-info.yaml': 'metadata:\n  name: example-service\nspec:\n  team: group:default/example-team\n',
      'monitor.yaml': template(...good),
    });
    expect(run(dir).out).toContain('catalog-info.yaml has no spec.owner');
    expect(run(dir, '--owner-field', 'spec.team').code).toBe(0);
  });
});

describe('--fix', () => {
  it('never adds a team tag', () => {
    const dir = repo({ 'catalog-info.yaml': catalog, 'monitor.yaml': template('service:billing') });
    const result = run('--fix', dir);
    expect(readFileSync(join(dir, 'monitor.yaml'), 'utf8')).toBe(template('service:example-service'));
    expect(result.out).toContain('missing-team');
    expect(result.code).toBe(1);
  });

  it('changes only service tag lines in fixtures/before', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'monitor-tag-check-test-')), 'before');
    cpSync('fixtures/before', dir, { recursive: true });
    const result = run('--fix', dir);
    expect(result.out).toMatchSnapshot();
    expect(result.code).toBe(1);

    for (const file of ['deploy/monitors.yaml', 'monitors/latency.json']) {
      const original = readFileSync(join('fixtures/before', file), 'utf8');
      const fixed = readFileSync(join(dir, file), 'utf8');
      const changed = changedLines(original, fixed);
      expect(changed.length).toBeGreaterThan(0);
      expect(changed.every((line) => line.includes('service:'))).toBe(true);
      // fixtures/after is the fixed copy plus one manual team-tag change.
      const manual = fixed.replace('team:old-team-name', 'team:example-team');
      expect(manual).toBe(readFileSync(join('fixtures/after', file), 'utf8'));
    }
  });

  it('keeps CRLF line endings and the existing quote style', () => {
    const yaml = 'M:\r\n  Tags:\r\n    - team:example-team\r\n    - "service:example_service"\r\n  N:\r\n    Tags:\r\n      - team:example-team\r\n';
    const dir = repo({ 'catalog-info.yaml': catalog, 'm.yaml': yaml });
    expect(run('--fix', dir).code).toBe(0);
    expect(readFileSync(join(dir, 'm.yaml'), 'utf8')).toBe(
      'M:\r\n  Tags:\r\n    - team:example-team\r\n    - "service:example-service"\r\n  N:\r\n    Tags:\r\n      - service:example-service\r\n      - team:example-team\r\n',
    );
  });

  it('leaves fixtures/needs-review unchanged', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'monitor-tag-check-test-')), 'needs-review');
    cpSync('fixtures/needs-review', dir, { recursive: true });
    const result = run('--fix', dir);
    expect(result.out).toContain('nothing to fix automatically');
    expect(readFileSync(join(dir, 'deploy/monitors.yaml'), 'utf8')).toBe(
      readFileSync('fixtures/needs-review/deploy/monitors.yaml', 'utf8'),
    );
  });
});

describe('sample fixtures', () => {
  it('fixtures/before has 3 findings and exits 1', () => {
    const result = run('fixtures/before');
    expect(result.out).toMatchSnapshot();
    expect(result.code).toBe(1);
  });

  it('fixtures/after has no findings and exits 0', () => {
    expect(run('fixtures/after')).toEqual({ code: 0, out: expect.stringContaining('no findings in 2 tag lists') });
  });

  it('fixtures/needs-review reports cannot-verify and missing-team', () => {
    const result = run('fixtures/needs-review');
    expect(result.out).toMatchSnapshot();
    expect(result.code).toBe(1);
  });
});

/** Lines whose number of occurrences differs between two texts. */
function changedLines(a: string, b: string): string[] {
  const count = (text: string) =>
    text.split('\n').reduce((counts, line) => counts.set(line, (counts.get(line) ?? 0) + 1), new Map<string, number>());
  const [ca, cb] = [count(a), count(b)];
  return [...new Set([...ca.keys(), ...cb.keys()])].filter((line) => ca.get(line) !== cb.get(line));
}
