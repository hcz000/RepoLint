import { listFiles } from '../scan/repository-scan.mjs';
import { normalizeRepositoryUrl } from '../repository/repository-adapters.mjs';
import { repositoryError } from '../repository/repository-error.mjs';

const usage = 'node backend/cli/setup-cli.mjs scan [--json] <https-url>\n' +
  'node backend/cli/setup-cli.mjs scan [--json] --local <directory> --repository <https-url>\n' +
  'node backend/cli/setup-cli.mjs compare [--json] --local <directory> --repository <https-url> --base <sha> --head <sha>';
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

function parse(args) {
  const [mode, ...options] = args;
  if (!['scan', 'compare'].includes(mode)) return null;
  const parsed = { mode };
  for (let index = 0; index < options.length; index++) {
    const option = options[index];
    if (option === '--json' && !parsed.json) parsed.json = true;
    else if (['--local', '--repository', '--base', '--head'].includes(option)) {
      const key = option.slice(2);
      const value = options[++index];
      if (parsed[key] || !value || value.startsWith('--')) return null;
      parsed[key] = value;
    } else if (!option.startsWith('-') && !parsed.url) parsed.url = option;
    else return null;
  }
  if (parsed.local ? !parsed.repository || parsed.url : !parsed.url || parsed.repository) return null;
  if (mode === 'compare' ? !parsed.local || !sha.test(parsed.base ?? '') || !sha.test(parsed.head ?? '') : parsed.base || parsed.head) return null;
  parsed.repository = normalizeRepositoryUrl(parsed.repository ?? parsed.url)?.repository;
  return parsed.repository ? parsed : null;
}

function review(report) {
  const { contract } = report;
  const issues = new Map([...report.findings, ...report.limitations].map(item => [item.id, item]));
  const blocked = new Map();
  const uncertain = new Set();
  for (const candidates of [contract.installPlans, contract.startPlans]) {
    for (const plan of candidates) {
      if (plan.role === 'alternative') continue;
      if (plan.status === 'unknown' || plan.status === 'ambiguous') uncertain.add(plan.id);
      if (plan.status !== 'blocked') continue;
      const related = plan.issues.map(id => issues.get(id)).filter(Boolean);
      const fingerprint = JSON.stringify([plan.id, [...plan.targets].sort(), [...new Set(related.map(item => item.code))].sort()]);
      blocked.set(fingerprint, { ...plan, reasons: related.map(item => item.reason) });
    }
  }
  const incomplete = !contract.commit || contract.coverage.readme !== 'checked' || uncertain.size > 0 ||
    report.coverage.skipped.some(item => item.reason === 'path-encoding') ||
    [contract.coverage.install, contract.coverage.start].some(status => status === 'unknown' || status === 'ambiguous');
  return { blocked, incomplete, uncertain };
}

function output(result, json) {
  if (json) console.log(JSON.stringify(result, null, 2));
  else if (result.error) console.error(`${result.code}: ${result.error}`);
  else {
    console.log(`RepoLint · ${result.status} · ${result.commit ?? 'no commit'}`);
    if (result.coverage) console.log(`Install: ${result.coverage.install} · Start: ${result.coverage.start}`);
    for (const [label, plans] of [['Blocked', result.blocked], ['New', result.added], ['Existing', result.existing], ['Resolved', result.resolved]]) {
      for (const plan of plans ?? []) {
        console.log(`${label}: ${plan.command ?? 'hidden command'} (${plan.cwd ?? 'unknown directory'})`);
        for (const reason of plan.reasons) console.log(`  ${reason}`);
        for (const { url } of plan.evidence) if (url) console.log(`  ${url}`);
      }
    }
    if (result.incomplete) console.log('Static evidence is incomplete; this does not establish that setup works.');
  }
  process.exitCode = result.exitCode;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return;
  }
  const options = parse(args);
  if (!options) {
    output({ code: 'INVALID_INPUT', error: usage, exitCode: 3 }, args.includes('--json'));
    return;
  }
  const scan = async commit => (await listFiles(options.repository, true, options.local ? { directory: options.local, commit } : null)).report;
  try {
    const base = options.mode === 'compare' ? review(await scan(options.base)) : null;
    const report = await scan(options.head);
    const head = review(report);
    const blocked = [...head.blocked.values()];
    const added = base ? [...head.blocked].filter(([key]) => !base.blocked.has(key)).map(([, plan]) => plan) : [];
    const existing = base ? [...head.blocked].filter(([key]) => base.blocked.has(key)).map(([, plan]) => plan) : [];
    const incomplete = head.incomplete || Boolean(base?.incomplete);
    const blockedIds = new Set(blocked.map(plan => plan.id));
    const resolved = base && !head.incomplete ? [...base.blocked.values()].filter(plan => !blockedIds.has(plan.id))
      .map(plan => ({ id: plan.id, cwd: plan.cwd, command: plan.command, reasons: [], evidence: [] })) : [];
    const exitCode = base ? (added.length && !base.incomplete ? 1 : incomplete ? 2 : 0) : blocked.length ? 1 : incomplete ? 2 : 0;
    const status = ['clear', 'blocked', 'incomplete', 'error'][exitCode];
    output({ schemaVersion: 'setup-ci-preview', status, exitCode, commit: report.commit, coverage: report.contract.coverage, incomplete,
      ...(base ? { base: options.base.toLowerCase(), added: base.incomplete ? [] : added, unconfirmed: base.incomplete ? added : [], existing, resolved } : { blocked }),
      contract: report.contract }, options.json);
  } catch (error) {
    const { body } = repositoryError(error);
    if (options.local && error.gitStage === 'rev-parse' && !['GIT_NOT_INSTALLED', 'READ_TIMEOUT'].includes(body.code)) {
      output({ code: 'LOCAL_COMMIT_UNAVAILABLE', error: 'Cannot read the requested commit. Check the local Git directory and fetch both commits before comparison.', exitCode: 3 }, options.json);
      return;
    }
    output({ ...body, exitCode: 3 }, options.json);
  }
}

await main();
