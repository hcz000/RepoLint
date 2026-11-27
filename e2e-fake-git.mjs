import { createHash } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { testFixtures } from './test-fixtures.mjs';

const args = process.argv.slice(2);
const commit = '0123456789abcdef0123456789abcdef01234567';
const files = [
  `100644 blob ${'a'.repeat(40)}\tREADME.md`,
  `100644 blob ${'b'.repeat(40)}\tpackage.json`,
  `100644 blob ${'c'.repeat(40)}\tscripts/start.sh`,
  `160000 commit ${'d'.repeat(40)}\tvendor/fixture`,
].join('\0') + '\0';
const fixtureBlobs = new Map(testFixtures.find(item => item.id === 'tracked-dotenv').files.map(({ path, content }) => {
  const bytes = Buffer.from(content);
  return [createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'), { path, bytes }];
}));

if (args.includes('clone')) {
  const destination = args.at(-1);
  await mkdir(destination, { recursive: true });
  if (args.at(-2).endsWith('/slow.git')) await setTimeout(10_000);
  if (process.env.REPOLINT_TEST_CLONE_DELAY) await setTimeout(Number(process.env.REPOLINT_TEST_CLONE_DELAY));
  if (process.env.REPOLINT_TEST_PACK_IO) {
    await mkdir(join(destination, 'objects'), { recursive: true });
    const file = await open(join(destination, 'objects', 'pack'), 'w');
    await file.close();
  }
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
  let output = files;
  if (process.env.REPOLINT_TEST_REPORT) output = [...fixtureBlobs].map(([oid, { path, bytes }]) =>
    `100644 blob ${oid} ${bytes.length}\t${path}\0`).join('');
  const treeMode = process.env.REPOLINT_TEST_TREE_LIMIT;
  if (treeMode === 'encoding') {
    const header = Buffer.from(`100644 blob ${'a'.repeat(40)} 0\tfixture-`);
    const tail = Buffer.from('.txt\0');
    output = Buffer.concat([header, Buffer.from([0xfe]), tail, header, Buffer.from([0xff]), tail]);
  }
  if (treeMode === '1') output = files.repeat(5_001);
  if (treeMode === 'path') output = `100644 blob ${'a'.repeat(40)}\t${'a'.repeat(8_193)}\0`;
  if (treeMode === 'response') output = Array.from({ length: 2_100 }, (_, index) => `100644 blob ${'a'.repeat(40)}\t${index}${'\x07'.repeat(1_400)}\0`).join('');
  await new Promise(resolve => process.stdout.write(output, resolve));
  process.exit(0);
}
if (args.includes('cat-file') && args.includes('--batch')) {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  const output = input.trim().split('\n').flatMap(oid => {
    const { bytes } = fixtureBlobs.get(oid);
    return [Buffer.from(`${oid} blob ${bytes.length}\n`), bytes, Buffer.from('\n')];
  });
  await new Promise(resolve => process.stdout.write(Buffer.concat(output), resolve));
  process.exit(0);
}
process.stderr.write(`unsupported fake git command: ${basename(args[0] ?? '')}\n`);
process.exit(2);
