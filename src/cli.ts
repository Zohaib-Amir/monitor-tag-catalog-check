import { writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { applyEdits, checkRepo, describeEdit, readCatalog } from './check.ts';
import type { Catalog, Finding } from './check.ts';

type Print = (line: string) => void;

const usage = 'usage: npm run check -- <repo-dir> [--fix] [--owner-field spec.owner] [--github]';

/**
 * Checks the monitor tags in one repository against its catalog-info.yaml.
 * Returns the exit code: 0 no findings, 1 findings, 2 usage or catalog error.
 */
export function main(argv: string[], print: Print = console.log): number {
  let args;
  try {
    args = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        fix: { type: 'boolean', default: false },
        github: { type: 'boolean', default: false },
        'owner-field': { type: 'string', default: 'spec.owner' },
      },
    });
  } catch (error) {
    print(`${(error as Error).message}\n${usage}`);
    return 2;
  }
  const [repo, ...extra] = args.positionals;
  if (!repo || extra.length) {
    print(usage);
    return 2;
  }

  let catalog: Catalog;
  try {
    catalog = readCatalog(repo, args.values['owner-field']);
  } catch (error) {
    print(`error: ${(error as Error).message}`);
    return 2;
  }
  print(`catalog: service ${catalog.name}, owner ${catalog.owner} (${catalog.ownerField})`);
  if (args.values.fix) fix(repo, catalog, print);

  const results = checkRepo(repo, catalog);
  const findings = results.flatMap((result) => result.findings).sort(byLocation);
  for (const finding of findings) {
    print(`${finding.file}:${finding.line}  ${finding.rule.padEnd(16)}  ${finding.message}`);
    if (finding.hint) print(`    ${finding.hint}`);
    if (args.values.github) print(annotation(repo, finding));
  }
  for (const result of results) if (result.error) print(`skipped ${result.file}: ${result.error}`);

  const lists = results.reduce((sum, result) => sum + result.lists, 0);
  const fixable = findings.filter((finding) => finding.fix).length;
  print(
    findings.length
      ? `${plural(findings.length, 'finding')} in ${plural(lists, 'tag list')}, ${fixable} fixable with --fix`
      : `no findings in ${plural(lists, 'tag list')}`,
  );
  return findings.length ? 1 : 0;
}

/** Rewrites or adds service tags only, and prints each change as a small diff. */
function fix(repo: string, catalog: Catalog, print: Print): void {
  let fixed = 0;
  for (const result of checkRepo(repo, catalog)) {
    const edits = result.findings.flatMap((finding) => (finding.fix ? [finding.fix] : []));
    if (!edits.length) continue;
    for (const edit of edits.sort((a, b) => a.start - b.start)) {
      const { line, diff } = describeEdit(result.src, edit);
      print(`fixed ${result.file}:${line}`);
      for (const text of diff) print(`  ${text}`);
    }
    writeFileSync(join(repo, result.file), applyEdits(result.src, edits));
    fixed += edits.length;
  }
  if (!fixed) print('nothing to fix automatically');
}

function annotation(repo: string, finding: Finding): string {
  const file = relative(process.cwd(), join(repo, finding.file)).split(sep).join('/');
  const hint = finding.hint ? `; ${finding.hint}` : '';
  return `::error file=${file},line=${finding.line},title=${finding.rule}::${finding.message}${hint}`;
}

function byLocation(a: Finding, b: Finding): number {
  return a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}
