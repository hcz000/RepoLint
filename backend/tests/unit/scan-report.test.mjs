import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { collectScanInput, gitBatchReader, gitScanLimits, remoteReader, scanLimits } from '../../scan/scan-input.mjs';
import { buildReport, sourceLink } from '../../scan/scan-report.mjs';
import { repositoryError } from '../../repository/repository-error.mjs';
import { testFixtures } from '../fixtures/test-fixtures.mjs';
import { displayReport, isScanReport, isSetupContract, retryAfterDeadline, scanFailureMessage } from '../../../frontend/api/scan-response.ts';

const commit = '0123456789abcdef0123456789abcdef01234567';
const repository = 'https://github.com/example/fixture.git';
const options = { repository, commit };
const fixtures = new Map(testFixtures.map(fixture => [fixture.id, fixture]));
const read = async (file, { cap, consume }) => {
  const bytes = file.bytes ?? Buffer.from(file.content ?? '');
  consume(Math.min(bytes.length, cap + 1));
  return bytes.length > cap ? { reason: 'size' } : { bytes };
};
const scan = async (files, limits) => buildReport(files, await collectScanInput(files, read, limits), options);
const codes = result => [...result.findings, ...result.limitations].map(item => item.code);

test('scan failure messages distinguish the local queue from upstream throttling', () => {
  assert.match(scanFailureMessage(429, { code: 'SCAN_IN_PROGRESS' }), /^RepoLint 正忙/);
  assert.match(scanFailureMessage(429, { code: 'REMOTE_RATE_LIMIT' }), /^仓库平台限流/);
  assert.equal(scanFailureMessage(404, { error: '仓库不存在' }), '仓库不存在（HTTP 404）');
  assert.match(scanFailureMessage(429, null), /HTTP 429/);
});

test('scan retry delay accepts seconds and dates without guessing when the header is absent or invalid', () => {
  const now = Date.UTC(2026, 10, 28, 0, 0, 0);
  assert.equal(retryAfterDeadline(' 5 ', now), now + 5000);
  assert.equal(retryAfterDeadline(new Date(now + 12_000).toUTCString(), now), now + 12_000);
  for (const value of [null, '', '0', '-1', '1.5', 'invalid', new Date(now - 1000).toUTCString()]) {
    assert.equal(retryAfterDeadline(value, now), null);
  }
});

test('CSS class and animation identifiers are not credentials, but adjacent credential values still count', async () => {
  const value = ['sk', '0123456789abcdef0123456789abcdef'].join('-');
  const path = 'dist/style.css';
  const result = await scan([{ path, content: [
    ' * <div class="sk-spinner sk-spinner-double-bounce">',
    '.sk-spinner-wave .sk-double-bounce1, .sk-double-bounce2 {',
    '  animation: sk-waveStretchDelay 1s infinite;',
    '}',
    '@keyframes sk-waveStretchDelay {',
    `  from { --api-key: "${value}"; }`,
    '}',
    '.sk-spinner-rotating-plane { content: "sk-spinner-rotating-plane"; }',
    '.sk-spinner-wordpress .sk-inner-circle { transform: scale(1); }',
    '.sk-custom-widget-loader { animation-name: sk-custom-widget-entrance; }',
    '@keyframes sk-custom-widget-entrance { to { opacity: 1; } }',
    `.sk-custom-widget-loader { content: "; animation: ${value};"; }`,
  ].join('\n') }]);
  assert.deepEqual(result.findings.filter(item => item.category === 'secrets').map(item => [item.code, item.location.line, item.location.url]), [
    ['SEC-TOKEN', 6, sourceLink(repository, commit, path, 6)], ['SEC-TOKEN', 8, sourceLink(repository, commit, path, 8)],
    ['SEC-TOKEN', 12, sourceLink(repository, commit, path, 12)],
  ]);
  assert.equal(result.coverage.complete, 1);
  assert.deepEqual(result.riskGroups, [['SEC-TOKEN-1', 'SEC-TOKEN-2', 'SEC-TOKEN-3']]);
  assert.ok(isScanReport(result));
  assert.ok(!JSON.stringify(result).includes(value));
});

test('web route literals are not local paths and adjacent machine paths remain visible', async () => {
  const files = [
    { path: 'demo.html', content: `$.modal.open('Fixture', prefix + "/form");\n$.modal.open('Fixture', prefix + "/form"); copy("/home/local/data");` },
    { path: 'ResourcesConfig.java', content: 'registry.addResourceHandler(Constants.RESOURCE_PREFIX + "/**").addResourceLocations("file:" + Config.getProfile() + "/");' },
    { path: 'seed.sql', content: "insert into sys_menu values('1','menu','2','3','/monitor/logininfor','fa fa-file-image-o');" },
    { path: 'logback.xml', content: '<property name="log.path" value="/home/fixture/logs" />' },
  ];
  const report = await scan(files);
  const findings = report.findings.filter(item => item.category === 'paths');
  assert.deepEqual(findings.map(item => [item.code, item.location.path, item.location.line]), [
    ['PATH-HARDCODED', 'demo.html', 2], ['PATH-HARDCODED', 'logback.xml', 1],
  ]);
});

test('scans tracked CSS regardless of minification or generated directory and keeps original line numbers', async () => {
  const files = [
    { path: 'assets/main.css', content: '.hero { background: url("/assets/hero.svg"); }' },
    { path: 'assets/theme.min.css', content: '.hero{background:url("/Users/fixture/hero.svg")}' },
    { path: 'dist/bundle.CSS', content: `${' '.repeat(scanLimits.lineLength + 1)}\n.hero { background: url("C:/Projects/fixture/hero.svg"); }` },
    { path: 'dist/bundle.min.js', content: 'export {};' },
    { path: 'dist/link.css', mode: '120000', content: '../theme.css' },
  ];
  const report = await scan(files);
  assert.deepEqual(report.coverage.skipped, [
    { path: 'dist/bundle.min.js', reason: 'generated' }, { path: 'dist/link.css', reason: 'symlink' },
    { path: 'dist/bundle.CSS', reason: 'long-line' },
  ]);
  assert.equal(report.coverage.complete, 2);
  assert.equal(report.coverage.partial, 1);
  assert.deepEqual(report.findings.filter(item => item.category === 'paths').map(item => [item.code, item.location.path, item.location.line, item.location.url]), [
    ['PATH-HARDCODED', 'assets/theme.min.css', 1, sourceLink(repository, commit, 'assets/theme.min.css', 1)],
    ['PATH-HARDCODED', 'dist/bundle.CSS', 2, sourceLink(repository, commit, 'dist/bundle.CSS', 2)],
  ]);
});

const checks = {
  'readme-rst': { lacks: ['DOC-README', 'DOC-START'] },
  'readme-without-instructions': { has: ['DOC-INSTALL', 'DOC-START'] },
  'no-runnable-entry': { has: ['DOC-START'] },
  'ignore-collection': { has: ['DOC-DEPENDENCIES', 'DOC-START'] },
  'multiple-python-manifests': { has: ['DOC-MANIFESTS'] },
  'python-without-lock': { has: ['DOC-LOCK'] },
  'mixed-monorepo': { has: ['DOC-ECOSYSTEMS'], lacks: ['DOC-LOCK'] },
  'large-lockfile': { complete: 1 },
  'npm-script-matches-readme': { lacks: ['DOC-NPM-SCRIPT', 'DOC-START'] },
  'npm-script-missing-from-manifest': { has: ['DOC-NPM-SCRIPT'] },
  'undocumented-makefile': { has: ['DOC-MAKEFILE'] },
  'attributes-eol-rules': { has: ['DOC-EOL'] },
  'no-readme': { has: ['DOC-README'] },
  'bat-with-posix-alternative': { lacks: ['WIN-02'] },
  'cmd-with-shell-alternative': { lacks: ['WIN-02'] },
  'cmd-only-entry': { has: ['WIN-02'] },
  'remote-powershell': { lacks: ['WIN-02', 'WIN-SCRIPT'] },
  'ci-powershell': { lacks: ['WIN-02', 'WIN-SCRIPT'] },
  'powershell-module': { lacks: ['WIN-02', 'WIN-SCRIPT'] },
  'vbscript': { has: ['WIN-SCRIPT'] },
  'vbs-in-php-name': { lacks: ['WIN-02', 'WIN-SCRIPT'] },
  'unicode-cmd-filename': { has: ['WIN-SCRIPT'] },
  'repeated-batch-path-token': { has: ['PATH-BATCH-RELATIVE'], lacks: ['PATH-HARDCODED'] },
  'gbk-batch': { complete: 1 },
  'windows-path-in-tests': { has: ['PATH-TEST'], lacks: ['PATH-HARDCODED'] },
  'windows-path-parsing': { lacks: ['PATH-HARDCODED', 'PATH-TEST'] },
  'profile-environment-read': { lacks: ['PATH-HARDCODED'] },
  'fixed-profile-install-layout': { has: ['PATH-HARDCODED'] },
  'shared-macos-path': { has: ['PATH-HARDCODED'] },
  'sandbox-allowlist-path': { has: ['PATH-CONTEXT'], lacks: ['PATH-HARDCODED'] },
  'overlong-generated-line': { skipped: 'long-line', lacks: ['PATH-HARDCODED'] },
  'hardcoded-unicode-path': { has: ['PATH-HARDCODED'] },
  'detector-rules-not-values': { noSecrets: true },
  'generated-identifier': { skipped: 'generated', noSecrets: true },
  'locale-data': { noSecrets: true },
  'synthetic-token-in-tests': { has: ['SEC-TEST'] },
  'test-certificate-and-key': { has: ['SEC-CERT', 'SEC-TEST'] },
  'connection-string-in-script': { has: ['SEC-EXAMPLE'], lacks: ['PATH-HARDCODED'] },
  'connection-string-in-tests': { has: ['SEC-TEST'], lacks: ['SEC-CONNECTION'] },
  'sdk-credential-fields': { noSecrets: true },
  'github-actions-secret-reference': { noSecrets: true },
  'tracked-dotenv': { has: ['SEC-DOTENV', 'SEC-EXAMPLE'] },
  'synthetic-akid-and-bearer': { has: ['SEC-TEST'] },
  'minified-false-positive': { skipped: 'generated', noSecrets: true },
  'master-default-branch': { complete: 1 },
  'medium-repository': { complete: 1 },
  'submodule-not-expanded': { skipped: 'submodule', complete: 1 },
};

for (const [id, expected] of Object.entries(checks)) {
  test(id, async () => {
    const fixture = fixtures.get(id);
    const result = await scan(fixture.files);
    for (const code of expected.has ?? []) assert.ok(codes(result).includes(code), `missing ${code}`);
    for (const code of expected.lacks ?? []) assert.ok(!codes(result).includes(code), `unexpected ${code}`);
    if (expected.noSecrets) assert.ok(!codes(result).some(code => code.startsWith('SEC-')));
    if (expected.skipped) assert.ok(result.coverage.skipped.some(item => item.reason === expected.skipped));
    if (expected.complete !== undefined) assert.equal(result.coverage.complete, expected.complete);
  });
}

test('complete project, score weights and stable deductions', async () => {
  const files = [
    { path: 'README.md', content: '# Project\n\nNode.js 22\nInstall via npm ci\nRun npm start' },
    { path: 'package.json', content: '{"scripts":{"start":"node app.js"}}' },
    { path: 'package-lock.json', content: '{}' }, { path: 'app.js', content: 'export {};' },
  ];
  const result = await scan(files);
  assert.equal(result.score, 100);
  assert.equal(result.provisional, false);
  assert.deepEqual(result.categories.map(category => category.weight), [40, 15, 15, 30]);
  const findings = (await scan(fixtures.get('cmd-only-entry').files)).findings;
  assert.equal(findings[0].severity, 'high');
  const dotenv = fixtures.get('tracked-dotenv').files;
  const report = await scan(dotenv);
  assert.deepEqual(await scan(dotenv), report);
  assert.deepEqual((await scan([...dotenv].reverse())).categories, report.categories);
  assert.ok(report.categories.every(category => category.score === category.weight - category.deductions.reduce((sum, item) => sum + item.points, 0)));
  assert.ok(report.categories.flatMap(category => category.deductions).every(deduction => [...report.findings, ...report.limitations].some(item => item.id === deduction.findingId)));
});

test('LFS pointers do not count as scanned payloads', async () => {
  const pointer = ['version https:' + '//git-lfs.github.com/spec/v1', `oid sha256:${'a'.repeat(64)}`, 'size 4096', ''].join('\n');
  const result = await scan([{ path: 'config.yaml', content: pointer }, { path: '.env', content: pointer }]);
  assert.deepEqual(result.coverage.skipped, [{ path: '.env', reason: 'lfs-pointer' }, { path: 'config.yaml', reason: 'lfs-pointer' }]);
  assert.equal(result.coverage.complete, 0);
  assert.equal(result.score, null);
  const lookalike = await scan([{ path: 'config.yaml', content: pointer.replace('size 4096', 'size unknown') }]);
  assert.equal(lookalike.coverage.complete, 1);
});

test('UTF-16 PowerShell preserves evidence lines and applies the byte limit in both byte orders', async () => {
  const path = 'start.ps1';
  const line = '$root = "C:\\Users\\fixture\\app"';
  const limit = 128;
  const bytes = Buffer.from(`\uFEFF# comment\r\n${'x'.repeat(limit / 2)}\r${'y'.repeat(limit / 2 + 1)}\n${line}\n`, 'utf16le');
  for (const encoded of [bytes, Buffer.from(bytes).swap16()]) {
    const input = await collectScanInput([{ path, bytes: encoded }], read, { ...scanLimits, lineLength: limit });
    assert.deepEqual(input.documents.get(path), ['# comment', 'x'.repeat(limit / 2), null, line]);
    assert.deepEqual(input.skipped, [{ path, reason: 'long-line' }]);
    const report = buildReport([{ path }], input, options);
    const finding = report.findings.find(item => item.code === 'PATH-HARDCODED');
    assert.equal(finding.location.line, 4);
    assert.match(finding.location.url, new RegExp(`/blob/${commit}/start\\.ps1#L4$`));
  }
});

test('README launch commands resolve package scripts and entry files in their working directory', async () => {
  const child = 'apps/web';
  const files = [
    { path: 'package.json', content: '{"scripts":{"start":"node root.js"}}' },
    { path: 'root.js', content: 'export {};' },
    { path: `${child}/package.json`, content: '{"scripts":{"dev":"node dev.js"}}' },
    { path: `${child}/dev.js`, content: 'export {};' },
    { path: 'package-lock.json', content: '{}' },
    { path: `${child}/package-lock.json`, content: '{}' },
  ];
  const readme = content => ({ path: 'README.md', content: `Node.js 22\nInstall via npm ci\n${content}` });
  const good = await scan([...files, readme('Run `cd apps/web && npm run dev`\n```sh\ncd "apps/web"\nnpm run dev\nnode dev.js\n```\nRun `npm start`')]);
  assert.equal(good.score, 100);
  const missing = await scan([...files.filter(item => !item.path.endsWith('/dev.js')), { path: 'dev.js', content: 'export {};' }, readme('cd apps/web && npm run dev')]);
  assert.equal(missing.findings.find(item => item.code === 'DOC-NPM-SCRIPT').location.line, 3);
  const unknown = await scan([...files, readme('cd "$APP_DIR" && npm run dev')]);
  assert.ok(codes(unknown).includes('DOC-START-DIRECTORY'));
  assert.ok(!codes(unknown).includes('DOC-NPM-SCRIPT'));
  assert.equal(unknown.categories.find(category => category.id === 'documentation').score, null);
  const unread = await scan([...files.filter(item => item.path !== `${child}/package.json`),
    { path: `${child}/package.json`, bytes: Buffer.from([0]) }, readme('cd apps/web && npm run dev')]);
  assert.ok(!codes(unread).includes('DOC-NPM-SCRIPT'));
  assert.equal(unread.score, null);
});

test('contract preview keeps plan coverage independent of unrelated binaries and pins evidence', async () => {
  const files = [
    { path: 'README.md', content: '```sh\ncd web\nnpm ci\nnpm start\n```' },
    { path: 'web/package.json', content: '{"scripts":{"start":"node app.js"}}' },
    { path: 'web/package-lock.json', content: '{}' }, { path: 'web/app.js', content: 'export {}' },
    { path: 'logo.png' },
  ];
  const { contract, score } = await scan(files);
  assert.equal(score, null);
  assert.equal(contract.schemaVersion, '1-preview');
  assert.equal(contract.coverage.install, 'resolved');
  assert.equal(contract.coverage.start, 'resolved');
  const [plan] = contract.startPlans;
  assert.deepEqual([plan.cwd, plan.command, plan.status, ...plan.targets], ['web', 'npm start', 'resolved', 'web/package.json', 'web/app.js']);
  assert.deepEqual(plan.evidence, [{ path: 'README.md', line: 4, url: `${repository.slice(0, -4)}/blob/${commit}/README.md#L4` }]);
  assert.deepEqual((await scan([...files].reverse())).contract, contract);
  const blocked = (await scan(files.filter(file => file.path !== 'web/app.js'))).contract.startPlans[0];
  assert.equal(blocked.status, 'blocked');
  assert.deepEqual(blocked.issues, ['DOC-NPM-SCRIPT-1']);
  const unknown = (await scan([...files.filter(file => file.path !== 'web/app.js'), { path: 'web/app.js', bytes: Buffer.from([0]) }])).contract.startPlans[0];
  assert.equal(unknown.status, 'unknown');
});

test('contract preview exposes rather than resolves competing Python startup candidates', async () => {
  const files = [
    { path: 'README.md', content: '`pip install -r requirements.txt`\n`python app.py`\n`python server.py`' },
    { path: 'requirements.txt', content: 'fixture==1.0' },
    { path: 'app.py', content: 'pass' }, { path: 'server.py', content: 'pass' },
  ];
  const { contract } = await scan(files);
  assert.equal(contract.installPlans[0].command, 'pip install -r requirements.txt');
  assert.equal(contract.coverage.start, 'ambiguous');
  assert.equal(contract.startPlans.length, 2);
  const secret = ['sk', 'FAKE-TEST-REDACT-CONTRACT'].join('-');
  const result = await scan([{ ...files[0], content: `API_KEY=${secret} python app.py` }, ...files.slice(1)]);
  assert.equal(result.contract.startPlans[0].status, 'unknown');
  assert.equal(result.contract.startPlans[0].command, null);
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('linked setup documents provide commit-pinned contract evidence', async () => {
  const files = [
    { path: '.github/README.md', content: '[Quick start](../docs/setup.md#start)\n[Setup](https://elsewhere.invalid/setup.md)' },
    { path: 'docs/setup.md', content: 'Node.js 22\nnpm ci\nnpm start' },
    { path: 'package.json', content: '{"scripts":{"start":"node app.js"}}' },
    { path: 'package-lock.json', content: '{}' }, { path: 'app.js', content: 'export {};' },
  ];
  const report = await scan(files);
  assert.equal(report.contract.coverage.install, 'resolved');
  assert.equal(report.contract.coverage.start, 'resolved');
  assert.deepEqual(report.contract.startPlans[0].evidence, [{ path: 'docs/setup.md', line: 3, url: sourceLink(repository, commit, 'docs/setup.md', 3) }]);
  assert.ok(!['DOC-ENV', 'DOC-INSTALL', 'DOC-START-GUIDE', 'DOC-SETUP-LINK-UNCHECKED'].some(code => codes(report).includes(code)));
  const broken = await scan(files.filter(file => file.path !== 'app.js'));
  assert.equal(broken.findings.find(item => item.code === 'DOC-NPM-SCRIPT').location.url, sourceLink(repository, commit, 'docs/setup.md', 3));
  for (const replacement of [[], [{ path: 'docs/setup.md', bytes: Buffer.from([0]) }]]) {
    const unread = await scan([...files.filter(file => file.path !== 'docs/setup.md'), ...replacement]);
    assert.equal(unread.contract.coverage.start, 'unknown');
    assert.equal(unread.categories.find(item => item.id === 'documentation').score, null);
    const finding = unread.findings.find(item => item.code === 'DOC-SETUP-LINK-UNCHECKED');
    assert.equal(finding.severity, 'info');
    assert.equal(finding.location.url, sourceLink(repository, commit, '.github/README.md', 1));
    assert.ok(!codes(unread).includes('DOC-START-GUIDE'));
  }
});

test('package commands keep supported numeric flags and explicit alternatives', async () => {
  const files = [
    { path: 'package.json', content: '{"scripts":{"start":"node app.js","dev":"vite"},"devDependencies":{"vite":"^8.0.0"}}' },
    { path: 'app.js', content: 'export {};' },
  ];
  const scanReadme = (content, manifest = files[0]) => scan([{ path: 'README.md', content }, manifest, files[1]]);
  const { contract } = await scanReadme('npm start -- --port 8080\nAlternate: npm run dev');
  assert.equal(isSetupContract(contract), true);
  assert.equal(contract.coverage.start, 'resolved');
  assert.deepEqual(contract.startPlans.map(({ command, role, status, targets }) => [command, role, status, targets]), [
    ['npm start -- --port 8080', undefined, 'resolved', ['package.json', 'app.js']],
    ['npm run dev', 'alternative', 'resolved', ['package.json']],
  ]);
  assert.equal((await scanReadme('npm start\nnpm run dev')).contract.coverage.start, 'ambiguous');
  const undeclared = await scanReadme('npm run dev', { ...files[0], content: '{"scripts":{"dev":"vite"}}' });
  assert.equal(undeclared.contract.startPlans[0].status, 'unknown');
  for (const flags of ['-- --port 99999', '-- --port 8080 --extra value']) {
    const guarded = await scanReadme('npm start ' + flags);
    assert.equal(guarded.contract.startPlans[0].status, 'unknown');
    assert.equal(guarded.contract.startPlans[0].command, null);
  }
});

test('contract previews cite runtime and template names without exporting values', async () => {
  const files = [
    { path: 'README.md', content: 'cd apps/web && npm ci' },
    { path: 'package.json', content: '{"workspaces":["apps/*"]}' },
    { path: 'package-lock.json', content: '{}' },
    { path: 'apps/web/package.json', content: '{\n  "engines": { "node": ">=22.12 || ^24" }\n}' },
    { path: 'python/pyproject.toml', content: '[project]\nrequires-python = ">=3.10,<4"' },
    { path: 'apps/web/.env.example', content: 'API_KEY=private_test_value_123\nPORT=3000' },
  ];
  const { contract } = await scan(files);
  assert.equal(isSetupContract(contract), true);
  assert.equal(isSetupContract({ ...contract, startPlans: [null] }), false);
  assert.equal(isSetupContract({ ...contract, coverage: undefined }), false);
  assert.equal(isSetupContract({ ...contract, repository: 'javascript:alert(1)' }), false);
  assert.deepEqual(contract.installPlans.map(({ status, targets }) => [status, targets]), [['resolved', ['apps/web/package.json', 'package-lock.json']]]);
  assert.deepEqual(contract.runtimeRequirements.map(({ name, version, evidence }) => [name, version, evidence.line]), [
    ['node', '>=22.12 || ^24', 2], ['python', '>=3.10,<4', 2],
  ]);
  assert.deepEqual(contract.configurationRequirements.map(({ name, evidence }) => [name, evidence.line]), [['API_KEY', 1], ['PORT', 2]]);
  assert.ok(contract.configurationRequirements.every(({ evidence }) => evidence.url.includes(`/blob/${commit}/`)));
  assert.ok(!JSON.stringify(contract).includes('private_test_value_123'));
  const withoutLock = (await scan(files.filter(file => file.path !== 'package-lock.json'))).contract;
  assert.equal(withoutLock.coverage.install, 'unknown');
  const pnpm = (await scan([...files.filter(file => file.path !== 'README.md' && file.path !== 'package-lock.json'),
    { path: 'README.md', content: 'cd apps/web && pnpm install' },
    { path: 'pnpm-workspace.yaml', content: 'packages:\n  - apps/*' },
    { path: 'pnpm-lock.yaml', content: 'lockfileVersion: 9' },
  ])).contract;
  assert.deepEqual(pnpm.installPlans[0].targets, ['apps/web/package.json', 'pnpm-lock.yaml']);
});

test('frontend keeps findings but does not present scores from legacy responses without category coverage', async () => {
  const current = await scan(fixtures.get('readme-without-instructions').files);
  assert.notEqual(current.score, null);
  assert.deepEqual(displayReport(current), current);
  const legacy = { ...current, categories: current.categories.map(({ coverage, ...category }) => category) };
  assert.equal(isScanReport(current), true);
  assert.equal(isScanReport(legacy), true);
  assert.equal(isScanReport({ ...current, coverage: undefined }), false);
  assert.equal(isScanReport({ ...current, categories: [null] }), false);
  const displayed = displayReport(legacy);
  assert.equal(displayed.score, null);
  assert.ok(displayed.categories.every(category => category.score === null));
  assert.deepEqual(displayed.findings, legacy.findings);
  assert.deepEqual(displayed.categories[0].deductions, legacy.categories[0].deductions);
  assert.notEqual(legacy.categories[0].score, null);
});

test('locations use actual lines, pin the commit and never invent missing evidence', async () => {
  const windows = await scan(fixtures.get('unicode-cmd-filename').files);
  const location = windows.findings.find(item => item.code === 'WIN-SCRIPT').location;
  assert.match(location.url, new RegExp(`/blob/${commit}/`));
  assert.ok(location.url.includes('%26'));
  assert.equal(location.line, 1);
  const missing = await scan(fixtures.get('no-readme').files);
  const missingSource = missing.findings.find(item => item.code === 'DOC-README').location;
  assert.equal(missingSource.path, 'src/main.js');
  assert.equal(missingSource.context, true);
  const empty = await scan([]);
  assert.equal(empty.findings.length, 0);
  assert.ok(empty.limitations.every(item => !item.location));
  assert.equal(empty.limitations[0].url, `${repository.slice(0, -4)}/tree/${commit}`);
  const readme = await scan(fixtures.get('readme-without-instructions').files);
  assert.ok(readme.findings.every(item => item.location.context));
  assert.match(sourceLink('https://gitlab.com/a/b.git', commit, 'README.md', 3), /\/-\/blob\/.*#L3$/);
  assert.match(sourceLink('https://bitbucket.org/a/b.git', commit, 'README.md', 3), /\/src\/.*#lines-3$/);
});

test('credential samples are never present in serialized reports and repeated findings are bounded', async () => {
  for (const fixture of testFixtures.filter(item => item.expected.redacted)) {
    const serialized = JSON.stringify(await scan(fixture.files));
    assert.doesNotMatch(serialized, /FAKE[_-]TEST|AKIDFAKETEST|BEGIN PRIVATE KEY|mysql:\/\//);
  }
  const credentialPath = 'sk-FAKE-TEST-ONLY-MUST-NOT-LEAK.txt';
  const result = await scan([{ path: credentialPath, content: 'password = "fake_value_123456789"' }]);
  assert.ok(!JSON.stringify(result).includes(credentialPath));
  const repeated = fixtures.get('repeated-batch-path-token');
  const report = await scan(repeated.files);
  assert.equal(report.findings.filter(item => item.code === 'PATH-BATCH-RELATIVE').length, repeated.expected.visibleCount);
  assert.deepEqual(report.omittedFindings, [{ code: 'PATH-BATCH-RELATIVE', count: repeated.expected.additionalCount }]);
});

test('credential detection does not trust the data, rule or test directory name', async () => {
  const value = 'sk-' + 'P4U7W9D3Q6H2J8R5V1Z0';
  const result = await scan(['data/config.json', 'tests/fixture.js', 'rules/example.js'].map(path => ({ path, content: `const pattern = "${value}";` })));
  const findings = result.findings.filter(item => item.code === 'SEC-TOKEN');
  assert.equal(findings.length, 3);
  assert.ok(findings.every(item => item.severity === 'high' && item.location.url.endsWith('#L1')));
  assert.ok(!JSON.stringify(result).includes(value));
});

test('unquoted JavaScript environment references do not suppress literal credentials', async () => {
  const lines = [
    'const config = { apiKey: process.env.API_KEY };',
    'const config = { apiKey: "process.env.API_KEY" };',
    'const config = { apiKey: process.env.API_KEY, password: "value_1234567890" };',
  ];
  const result = await scan([{ path: 'app.ts', content: lines.join('\n') }, { path: 'app.yaml', content: 'apiKey: process.env.API_KEY' }]);
  const secrets = result.findings.filter(item => item.code === 'SEC-TOKEN');
  assert.deepEqual(secrets.map(item => [item.location.path, item.location.line]), [['app.ts', 2], ['app.ts', 3], ['app.yaml', 1]]);
  assert.ok(!JSON.stringify(result).includes('value_1234567890'));
});

test('only standalone bounded PEM examples are exempt from private key deductions', async () => {
  const header = '-----BEGIN ' + 'PRIVATE KEY-----';
  const footer = '-----END ' + 'PRIVATE KEY-----';
  for (const sample of ['<your private key>', '...']) {
    const result = await scan([{ path: 'README.md', content: [header, sample, footer].join('\n') }]);
    assert.ok(codes(result).includes('SEC-EXAMPLE'));
    assert.ok(!codes(result).includes('SEC-KEY'));
  }
  for (const lines of [[header, '...'], [header, '...', 'U3ludGhldGljVGVzdE9ubHk=', footer], [`${header} data`, '...', footer]]) {
    const result = await scan([{ path: 'README.md', content: lines.join('\n') }]);
    const key = result.findings.find(item => item.code === 'SEC-KEY');
    assert.equal(key.severity, 'critical');
    assert.equal(key.location.line, 1);
    assert.ok(!JSON.stringify(result).includes('U3ludGhldGljVGVzdE9ubHk='));
  }
});

test('explicit optional Windows steps remain informational unless independently required', async () => {
  const run = { path: 'start.cmd', content: '@echo off' };
  const readme = content => ({ path: 'README.md', content });
  for (const line of ['Optional: run `start.cmd`', '- **可选：**运行 `start.cmd`']) {
    const result = await scan([run, readme(line)]);
    assert.ok(codes(result).includes('WIN-SCRIPT'));
    assert.ok(!codes(result).includes('WIN-02'));
  }
  const repeated = await scan([run, readme('Optional: run `start.cmd`\nRequired: run `start.cmd`')]);
  assert.equal(repeated.findings.find(item => item.code === 'WIN-02').location.line, 2);
  const required = await scan([run, readme('Optional: run `start.cmd`'), { path: 'package.json', content: '{"scripts":{"start":"./start.cmd"}}' }]);
  assert.equal(required.findings.find(item => item.code === 'WIN-02').location.path, 'package.json');
});

test('unrelated POSIX entrypoints do not cover a required Windows startup', async () => {
  const { files } = fixtures.get('cmd-only-entry');
  const unrelated = [...files, { path: 'start.sh', content: '#!/bin/sh' }, { path: 'Makefile', content: 'lint:\n\t@echo fixture' }, { path: 'package.json', content: '{"scripts":{"dev":"vite"}}' }];
  assert.ok(codes(await scan(unrelated)).includes('WIN-02'));
  const { path } = files[1];
  const matching = [...unrelated, { path: path.replace(/\.cmd$/, '.sh'), content: '#!/bin/sh\necho fixture' }];
  assert.ok(!codes(await scan(matching)).includes('WIN-02'));
  const install = [{ path: 'package.json', content: '{"scripts":{"install":"./setup.cmd","dev":"vite"}}' }, { path: 'setup.cmd', content: '@echo off' }, { path: 'setup.sh', content: '#!/bin/sh' }];
  assert.ok(codes(await scan(install)).includes('WIN-02'));
  assert.ok(!codes(await scan([{ path: 'README.md', content: 'Run `pwsh ./start.ps1`' }, { path: 'start.ps1', content: 'Write-Output fixture' }])).includes('WIN-02'));
  assert.ok(codes(await scan([{ path: 'README.md', content: 'Run `pwsh ./start.ps1`' }, { path: 'start.ps1', content: 'reg.exe query HKLM:' }])).includes('WIN-02'));
});

test('README headings and nonexistent local startup targets are not operational instructions', async () => {
  const files = [{ path: 'README.md', content: '# Prerequisites\n# Installation\n# Startup\nRun `node missing.js`.' }];
  const findings = (await scan(files)).findings;
  assert.ok(['DOC-ENV', 'DOC-INSTALL', 'DOC-START', 'DOC-ENTRY-TARGET'].every(code => findings.some(item => item.code === code)));
  assert.equal(findings.find(item => item.code === 'DOC-ENTRY-TARGET').location.line, 4);
  const noDependencies = codes(await scan([{ path: 'README.md', content: 'Python 3\nNo external dependencies\nRun `python main.py`' }, { path: 'main.py', content: 'print("fixture")' }]));
  assert.ok(['DOC-DEPENDENCIES', 'DOC-LOCK', 'DOC-START'].every(code => !noDependencies.includes(code)));
});

test('locks match ecosystem, directory and declared workspace membership', async () => {
  const mixed = [{ path: 'pyproject.toml', content: '[project]\nname = "fixture"' }, { path: 'package-lock.json', content: '{}' }];
  assert.equal((await scan(mixed)).findings.find(item => item.code === 'DOC-LOCK').location.path, 'pyproject.toml');
  const workspace = [{ path: 'package.json', content: '{"workspaces":["apps/*"]}' }, { path: 'package-lock.json', content: '{}' }, { path: 'apps/web/package.json', content: '{"packageManager":"npm@10"}' }];
  assert.ok(!codes(await scan(workspace)).includes('DOC-LOCK'));
  const outside = await scan([...workspace, { path: 'tools/web/package.json', content: '{}' }]);
  assert.deepEqual(outside.findings.filter(item => item.code === 'DOC-LOCK').map(item => item.location.path), ['tools/web/package.json']);
  const mismatch = await scan([...workspace.slice(0, 2), { path: 'apps/web/package.json', content: '{"packageManager":"pnpm@10"}' }]);
  assert.ok(codes(mismatch).includes('DOC-LOCK'));
});

test('workspace lock checks apply matching includes and exclusions to each member', async () => {
  const lockFindings = async files => (await scan(files)).findings.filter(item => item.code === 'DOC-LOCK').map(item => item.location.path).sort();
  const node = ['apps/web', 'services/nested/api', 'services/legacy', 'outside'].map(directory => ({ path: `${directory}/package.json`, content: '{}' }));
  assert.deepEqual(await lockFindings([
    ...node, { path: 'package.json', content: '{"workspaces":["apps/*","services/**","!services/legacy","other/[ab]"]}' },
    { path: 'package-lock.json', content: '{}' },
  ]), ['outside/package.json', 'services/legacy/package.json']);
  assert.deepEqual(await lockFindings([
    ...node, { path: 'pnpm-workspace.yaml', content: 'packages:\n  - apps/*\n  - services/**\n  - "!services/legacy"' },
    { path: 'pnpm-lock.yaml', content: 'lockfileVersion: 9' },
  ]), ['outside/package.json', 'services/legacy/package.json']);
  assert.deepEqual(await lockFindings([
    { path: 'Cargo.toml', content: '[workspace]\nmembers = ["crates/*"]\nexclude = [\n  "crates/experimental", # separate project\n]\n\n[workspace.package]\nedition = "2024"' },
    { path: 'Cargo.lock', content: 'version = 4' },
    ...['app', 'experimental'].map(name => ({ path: `crates/${name}/Cargo.toml`, content: `[package]\nname = "${name}"` })),
  ]), ['crates/experimental/Cargo.toml']);
});

test('regex arguments do not hide unrelated paths and extensionless READMEs are documentation', async () => {
  const content = [
    'const root = "/Users/fixture/app"; new RegExp("x");',
    'const pattern = new RegExp("/Users/fixture/app");',
    'const pattern = new RegExp("/Users/fixture/app"); const root = "/home/fixture/app";',
    'const root = "/usr/bin/tool"; const path = "/home/fixture/app";',
  ].join('\n');
  const result = await scan([{ path: 'README', content: 'cd /Users/fixture/app' }, { path: 'app.js', content }]);
  assert.deepEqual(result.findings.filter(item => item.code === 'PATH-HARDCODED').map(item => item.location.line), [1, 3, 4]);
  assert.deepEqual(result.findings.filter(item => item.code === 'PATH-CONTEXT').map(item => item.location.path), ['README']);
});

test('an exact lowercase users route is not a local user directory', async () => {
  const result = await scan([{ path: 'app.js', content: 'router.get({ path: "/users" });\nconst path = "/Users/fixture/project";' }]);
  const paths = result.findings.filter(item => item.category === 'paths');
  assert.deepEqual(paths.map(item => [item.code, item.severity, item.location.path, item.location.line, item.location.url]), [
    ['PATH-HARDCODED', 'high', 'app.js', 2, `${repository.slice(0, -4)}/blob/${commit}/app.js#L2`],
  ]);
});

test('build and install steps are not startup; ambiguous and Windows commands stay distinct', async () => {
  const inputs = ['node build.js', 'bash install.sh', 'python setup.py install'];
  const docs = content => ({ path: 'README.md', content });
  const report = await scan([docs(inputs.join('\n')), ...['build.js', 'install.sh', 'setup.py'].map(path => ({ path, content: 'fixture' }))]);
  assert.ok(codes(report).includes('DOC-START'));
  assert.ok(!codes(report).includes('DOC-ENTRY-TARGET'));
  const ambiguous = await scan([docs('Run `node tool.js`'), { path: 'tool.js', content: 'export {}' }]);
  assert.ok(!codes(ambiguous).includes('DOC-START'));
  assert.equal(ambiguous.findings.find(item => item.code === 'DOC-START-UNKNOWN').location.line, 1);
  assert.equal(ambiguous.score, null);
  for (const path of ['start.cmd', 'tools/launch.cmd']) {
    const windows = await scan([docs(`Run \`${path}\``), { path, content: '@echo off' }]);
    assert.ok(!codes(windows).includes('DOC-START'));
    const finding = windows.findings.find(item => item.code === 'WIN-02');
    assert.equal(finding.location.url, `${repository.slice(0, -4)}/blob/${commit}/README.md#L1`);
  }
});

test('credential-shaped paths have only commit-tree evidence', async () => {
  const path = ['sk', 'FAKE-TEST-HIDE-PATH.txt'].join('-');
  const report = await scan([{ path, content: 'const path = "/Users/fixture/project";' }]);
  assert.ok(!report.findings.some(item => item.code === 'PATH-HARDCODED'));
  const evidence = report.limitations.find(item => item.code === 'PATH-HARDCODED');
  assert.equal(evidence.url, `${repository.slice(0, -4)}/tree/${commit}`);
  assert.equal(evidence.location, null);
  assert.ok(!JSON.stringify(report).includes(path));
});

test('only path evidence in runtime references incurs the high-risk deduction', async () => {
  const files = [
    { path: 'README.md', content: 'Example: /Users/fixture/app' },
    { path: 'src/config.js', content: '// old root: /Users/fixture/app\nconst chmodPath = "/usr/bin/chmod";\nconst message = "Try /Users/fixture/app";\nconst root = "/Users/fixture/app";' },
  ];
  const result = await scan(files);
  assert.deepEqual(result.findings.filter(item => item.code === 'PATH-HARDCODED').map(item => item.location.line), [4]);
  assert.equal(result.findings.filter(item => item.code === 'PATH-CONTEXT').length, 4);
});

test('size, aggregate budget, count, binary and timeout omissions are provisional', async () => {
  const large = fixtures.get('large-lockfile');
  const result = await scan([...large.files, { path: 'image.png' }, { path: 'src/app.js', content: '1234' }], { ...scanLimits, fileBytes: 20, totalBytes: 21 });
  assert.equal(result.provisional, true);
  assert.equal(result.score, null);
  assert.ok(result.categories.every(category => category.coverage.state !== 'checked' || category.score !== null));
  const reasons = result.coverage.skipped.map(item => item.reason);
  assert.ok(reasons.includes('size') && reasons.includes('binary'));
  assert.equal((await scan(large.files, { ...scanLimits, totalBytes: 20 })).coverage.skipped[0].reason, 'budget');
  assert.equal((await scan(large.files, { ...scanLimits, files: 0 })).coverage.skipped[0].reason, 'count');
  assert.equal((await scan(large.files, { ...scanLimits, milliseconds: 0 })).coverage.skipped[0].reason, 'time');
  assert.equal((await collectScanInput(large.files, async () => { throw new Error('internal details'); })).skipped[0].reason, 'unavailable');
});

test('manifest and dotenv crowds cannot spend the startup or source budgets', async () => {
  const files = [
    ...fixtures.get('npm-script-matches-readme').files,
    ...fixtures.get('cmd-only-entry').files.filter(file => /\.cmd$/.test(file.path)),
    ...fixtures.get('tracked-dotenv').files,
    ...Array.from({ length: 40 }, (_, index) => ({ path: `nested/${index}/.env`, content: 'FIXTURE=synthetic' })),
    ...Array.from({ length: 40 }, (_, index) => ({ path: `nested/${index}/package.json`, content: '{}' })),
  ];
  const input = await collectScanInput(files, read, { ...scanLimits, files: 12, totalBytes: 1_024 });
  assert.ok(['README.md', 'package.json', 'app.js', '.env'].every(path => input.documents.has(path)));
  assert.ok([...input.documents.keys()].some(path => path.endsWith('.cmd')));
  assert.ok(input.skipped.some(item => item.reason === 'count'));
  const result = buildReport(files, input, options);
  assert.equal(result.score, null);
  assert.equal(result.categories.find(item => item.id === 'secrets').coverage.state, 'partial');
  const none = await scan(files, { ...scanLimits, files: 0 });
  assert.equal(none.categories.find(item => item.id === 'secrets').coverage.state, 'insufficient');
});

test('parallel reads keep batch order and reserve bytes before starting each file', async () => {
  const files = Array.from({ length: 6 }, (_, index) => ({ path: `src/${index}.js`, content: '1234' }));
  let pending = 0;
  let peak = 0;
  const input = await collectScanInput(files, async (entry, options) => {
    peak = Math.max(peak, ++pending);
    await setTimeout(entry === files[0] ? 25 : 5);
    pending--;
    return read(entry, options);
  }, { ...scanLimits, fileBytes: 4, totalBytes: 18 });
  assert.equal(peak, 4);
  assert.equal(input.bytes, 18);
  assert.deepEqual([...input.documents.keys()], files.slice(0, 4).map(file => file.path));
  assert.deepEqual(input.skipped, files.slice(4).map(({ path }) => ({ path, reason: 'budget' })));
});

test('Git batches deduplicate object reads and reject content with the wrong hash', async () => {
  const bytes = Buffer.from('line\n');
  const oid = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  const entries = ['src/a.js', 'src/b.js'].map(path => ({ path, oid, size: bytes.length }));
  const fallback = async () => { throw new Error('Unexpected fallback'); };
  const local = gitBatchReader(async batch => {
    assert.equal(batch.length, 1);
    return Buffer.concat([Buffer.from(`${oid} blob ${bytes.length}\n`), bytes, Buffer.from('\n')]);
  }, fallback);
  assert.equal((await collectScanInput(entries, local)).documents.size, 2);
  const corrupt = gitBatchReader(async () => Buffer.from(`${oid} blob ${bytes.length}\nwrong\n`), fallback);
  assert.deepEqual((await collectScanInput(entries, corrupt)).skipped.map(item => item.reason), ['integrity', 'integrity']);
});

test('local Git batches can exceed 600 files without increasing the remote fallback allowance', async () => {
  const bytes = Buffer.from('fixture');
  const oid = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  const local = Array.from({ length: 601 }, (_, index) => ({ path: `src/${String(index).padStart(3, '0')}.js`, oid, size: bytes.length }));
  let batches = 0;
  let remote = 0;
  const createReader = () => gitBatchReader(async () => {
    batches++;
    return Buffer.concat([Buffer.from(`${oid} blob ${bytes.length}\n`), bytes, Buffer.from('\n')]);
  }, async (entry, options) => {
    remote++;
    return read(entry, options);
  });
  const scanned = await collectScanInput(local, createReader(), gitScanLimits);
  assert.equal(gitScanLimits.files, 20_000);
  assert.equal(scanned.documents.size, 601);
  assert.deepEqual(scanned.skipped, []);
  assert.equal(batches, Math.ceil(local.length / gitScanLimits.batchFiles));
  const fallback = await collectScanInput(local.slice(0, 121).map(({ path }) => ({ path })), createReader(), gitScanLimits);
  assert.equal(remote, 120);
  assert.equal(fallback.documents.size, 120);
  assert.deepEqual(fallback.skipped, [{ path: local[120].path, reason: 'remote-count' }]);
});

test('remote fallback has its own byte and time budgets', async () => {
  const files = [{ path: 'src/a.js', content: '1234' }, { path: 'src/b.js', content: '5678' }];
  const noLocal = async () => { throw new Error('Unexpected local batch'); };
  const reader = gitBatchReader(noLocal, read, { remoteBytes: 6 });
  const input = await collectScanInput(files, reader, gitScanLimits);
  assert.equal(input.bytes, 6);
  assert.deepEqual([...input.documents.keys()], ['src/a.js']);
  assert.deepEqual(input.skipped, [{ path: 'src/b.js', reason: 'remote-budget' }]);
  const expired = await collectScanInput(files, gitBatchReader(noLocal, read, { deadline: 0 }), gitScanLimits);
  assert.deepEqual(expired.skipped.map(item => item.reason), ['remote-time', 'remote-time']);
});

test('line limit is measured in bytes and keeps original line positions', async () => {
  const exact = '界'.repeat(21_845) + 'a';
  const path = 'src/example.txt';
  const input = await collectScanInput([{ path, content: exact + '\r\n' + exact + 'b\rshort\n' }], read);
  assert.deepEqual(input.documents.get(path), [exact, null, 'short']);
  assert.deepEqual(input.skipped, [{ path, reason: 'long-line' }]);
});

test('remote adapter reads by commit and verifies the exact Git blob without network', async () => {
  const fixture = fixtures.get('readme-rst').files[0];
  const bytes = Buffer.from(fixture.content);
  const oid = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  for (const [repo, rawHost] of [[repository, 'raw.githubusercontent.com'], ['https://gitlab.com/a/b.git', 'gitlab.com'], ['https://bitbucket.org/a/b.git', 'api.bitbucket.org'], ['https://gitee.com/a/b.git', 'gitee.com']]) {
    const loader = remoteReader(repo, commit, async (url, init) => {
      assert.equal(new URL(url).hostname, rawHost);
      assert.ok(url.includes(commit));
      assert.equal(init.redirect, rawHost === 'gitee.com' ? 'manual' : 'error');
      assert.equal(init.credentials, 'omit');
      return new Response(bytes);
    });
    assert.equal((await collectScanInput([{ ...fixture, oid }], loader)).documents.size, 1);
    assert.equal((await collectScanInput([{ ...fixture, oid: 'a'.repeat(40) }], loader)).skipped[0].reason, 'integrity');
    assert.equal((await collectScanInput([{ ...fixture, oid }], loader, { ...scanLimits, fileBytes: 4 })).skipped[0].reason, 'size');
  }
});

test('oversized and redirected repository fixtures preserve explicit transport errors', () => {
  const oversized = fixtures.get('oversized-repository');
  const moved = fixtures.get('repository-moved');
  assert.ok(oversized.repository.reportedSizeKiB > scanLimits.totalBytes / 1024);
  assert.equal(repositoryError({ gitStage: 'ls-tree', code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', message: 'stdout maxBuffer length exceeded' }).body.code, 'FILE_LIST_TOO_LARGE');
  assert.equal(repositoryError({ gitStage: 'clone', stderr: `fatal: The requested URL returned error: ${moved.repository.httpStatus}` }).body.code, 'REMOTE_REDIRECT');
});
