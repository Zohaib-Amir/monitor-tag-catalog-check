// Runs the check on the sample fixtures, offline: before (findings, exit 1), after (clean, exit 0),
// then --fix on a temporary copy of before. Exits non-zero if any exit code is not the expected one.
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.ts';

function run(label: string, args: string[], expected: number): boolean {
  console.log(`\n$ npm run check -- ${label}`);
  const code = main(args);
  console.log(`exit code ${code} (expected ${expected})`);
  return code === expected;
}

const tmp = mkdtempSync(join(tmpdir(), 'monitor-tag-check-'));
const copy = join(tmp, 'before');
cpSync('fixtures/before', copy, { recursive: true });
try {
  const ok = [
    run('fixtures/before', ['fixtures/before'], 1),
    run('fixtures/after', ['fixtures/after'], 0),
    run('--fix <copy of fixtures/before>', ['--fix', copy], 1),
  ].every(Boolean);
  console.log(ok ? '\ndemo: all exit codes as expected' : '\ndemo: unexpected exit code');
  process.exitCode = ok ? 0 : 1;
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
