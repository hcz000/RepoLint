import { mkdir } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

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
  process.exit(0);
}
if (args.includes('rev-parse')) {
  process.stdout.write(`${commit}\n`);
  process.exit(0);
}
if (args.includes('ls-tree')) {
  process.stdout.write(files);
  process.exit(0);
}
process.stderr.write(`unsupported fake git command: ${basename(args[0] ?? '')}\n`);
process.exit(2);
