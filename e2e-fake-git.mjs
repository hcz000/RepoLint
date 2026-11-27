import { mkdir, open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const args = process.argv.slice(2);
const commit = '0123456789abcdef0123456789abcdef01234567';
const files = [
  `100644 blob ${'a'.repeat(40)}\tREADME.md`,
  `100644 blob ${'b'.repeat(40)}\tpackage.json`,
  `100644 blob ${'c'.repeat(40)}\tscripts/start.sh`,
  `160000 commit ${'d'.repeat(40)}\tvendor/fixture`,
].join('\0') + '\0';

if (args.includes('clone')) {
  const destination = args.at(-1);
  await mkdir(destination, { recursive: true });
  if (process.env.REPOLINT_TEST_CLONE_DELAY) await setTimeout(Number(process.env.REPOLINT_TEST_CLONE_DELAY));
  if (process.env.REPOLINT_TEST_PACK_LIMIT) {
    const pack = join(destination, 'objects', 'pack');
    await mkdir(pack, { recursive: true });
    const file = await open(join(pack, 'fixture.pack'), 'w');
    await file.truncate(129 * 1024 * 1024);
    await file.close();
  }
  process.exit(0);
}
if (args.includes('rev-parse')) {
  process.stdout.write(`${commit}\n`);
  process.exit(0);
}
if (args.includes('ls-tree')) {
  await new Promise(resolve => process.stdout.write(process.env.REPOLINT_TEST_TREE_LIMIT ? files.repeat(3_001) : files, resolve));
  process.exit(0);
}
process.stderr.write(`unsupported fake git command: ${basename(args[0] ?? '')}\n`);
process.exit(2);
