type CoverageState = 'checked' | 'partial' | 'insufficient';
type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export interface RepositoryFile { path: string; submodule: boolean }
export interface DebugRepository { name: string; url: string }
export interface ApiError { error?: string; code?: string }

export function scanFailureMessage(status: number, result: ApiError | null) {
  if (result?.code === 'SCAN_IN_PROGRESS') return 'RepoLint 正忙，扫描队列或当前任务的等待名额已满。';
  if (result?.code === 'REMOTE_RATE_LIMIT') return '仓库平台限流，请稍后重试。';
  return typeof result?.error === 'string' && result.error ? `${result.error}（HTTP ${status}）` : `本地服务返回 HTTP ${status}，没有提供错误说明。`;
}

export function retryAfterDeadline(header: string | null, now = Date.now()) {
  const value = header?.trim() ?? '';
  const deadline = /^\d+$/.test(value) ? now + Number(value) * 1000 :
    /^[A-Za-z]{3},?\s/.test(value) ? Date.parse(value) : NaN;
  return Number.isSafeInteger(deadline) && deadline > now ? deadline : null;
}

interface Coverage { complete: number; partial: number; total: number }
interface Category {
  id: string;
  label: string;
  weight: number;
  score: number | null;
  coverage?: Coverage & { state: CoverageState };
  deductions: { code: string; rulePoints: number; points: number; reason: string; findingId: string }[];
}
interface Finding { id: string; severity: Severity; reason: string; fix: string }
type ContractStatus = 'resolved' | 'blocked' | 'ambiguous' | 'unknown';
interface ContractEvidence { path: string; line: number | null; url: string | null }
interface ContractRequirement { name: string; version?: string; evidence: ContractEvidence }
interface ContractPlan {
  id: string;
  cwd: string | null;
  command: string | null;
  role?: 'alternative';
  status: ContractStatus;
  targets: string[];
  platforms: string[];
  issues: string[];
  evidence: ContractEvidence[];
}

export interface SetupContract {
  schemaVersion: '1-preview';
  repository: string | null;
  commit: string | null;
  installPlans: ContractPlan[];
  startPlans: ContractPlan[];
  runtimeRequirements?: ContractRequirement[];
  configurationRequirements?: ContractRequirement[];
  coverage: { install: ContractStatus; start: ContractStatus; readme: 'checked' | 'unknown' };
}

export interface ScanReport {
  version: string;
  score: number | null;
  maxScore: number;
  provisional?: boolean;
  scoring: string;
  coverage: Coverage & { skipped: { path: string; reason: string }[] };
  categories: Category[];
  findings: (Finding & { location: { path: string; line: number; url: string | null; context: boolean } })[];
  limitations: (Finding & { path: string | null; url: string | null })[];
  riskGroups?: string[][];
  omittedFindings: { code: string; count: number }[];
  contract?: SetupContract;
}

interface AiEvidence { path: string | null; line: number | null; url: string }

export interface AiReview {
  provider: 'openai' | 'bailian';
  commit: string;
  recommendations: { id: number; text: string; evidence: AiEvidence; relatedEvidence?: AiEvidence[] }[];
}

export interface ScanResponse extends ApiError { commit: string | null; files: RepositoryFile[]; report?: ScanReport; aiSnapshot?: string | null }

const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const text = (value: unknown) => typeof value === 'string';
const nullableText = (value: unknown) => value === null || text(value);
const arrayOf = (value: unknown, check: (entry: unknown) => boolean) => Array.isArray(value) && value.every(check);
const status = (value: unknown) => typeof value === 'string' && ['resolved', 'blocked', 'ambiguous', 'unknown'].includes(value);
const httpsLink = (value: unknown) => value === null || typeof value === 'string' && /^https:\/\/(?:github\.com|gitlab\.com|bitbucket\.org|gitee\.com)\//.test(value);
const proof = (value: unknown) => object(value) && text(value.path) && httpsLink(value.url) &&
  (value.line === null || typeof value.line === 'number' && Number.isSafeInteger(value.line) && value.line > 0);
const plan = (value: unknown) => object(value) && text(value.id) && nullableText(value.command) && nullableText(value.cwd) &&
  (value.role === undefined || value.role === 'alternative') &&
  status(value.status) && arrayOf(value.targets, text) && arrayOf(value.platforms, text) && arrayOf(value.issues, text) && arrayOf(value.evidence, proof);
const requirement = (value: unknown) => object(value) && text(value.name) && (value.version === undefined || text(value.version)) && proof(value.evidence);
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const coverageCounts = (value: unknown) => object(value) && count(value.total) && count(value.complete) && count(value.partial);

const aiEvidence = (value: unknown) => object(value) && nullableText(value.path) && (value.line === null || count(value.line)) &&
  typeof value.url === 'string' && httpsLink(value.url);

export function isAiReview(value: unknown): value is AiReview {
  return object(value) && (value.provider === 'openai' || value.provider === 'bailian') &&
    typeof value.commit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.commit) &&
    arrayOf(value.recommendations, item => object(item) && count(item.id) && text(item.text) && aiEvidence(item.evidence) &&
      (item.relatedEvidence === undefined || arrayOf(item.relatedEvidence, aiEvidence)));
}
const finding = (value: Record<string, unknown>) => text(value.id) && text(value.reason) && text(value.fix) &&
  typeof value.severity === 'string' && ['critical', 'high', 'medium', 'low', 'info'].includes(value.severity);

export function isScanReport(value: unknown): value is ScanReport {
  return object(value) && text(value.version) && text(value.scoring) && count(value.maxScore) && (value.score === null || count(value.score)) &&
    object(value.coverage) && coverageCounts(value.coverage) && arrayOf(value.coverage.skipped, item => object(item) && text(item.path) && text(item.reason)) &&
    arrayOf(value.categories, item => object(item) && text(item.id) && text(item.label) && count(item.weight) && item.weight !== 0 &&
      (item.score === null || count(item.score)) && (item.coverage === undefined || object(item.coverage) && coverageCounts(item.coverage) &&
        typeof item.coverage.state === 'string' && ['checked', 'partial', 'insufficient'].includes(item.coverage.state)) &&
      arrayOf(item.deductions, deduction => object(deduction) && text(deduction.code) && text(deduction.reason) && text(deduction.findingId) && count(deduction.rulePoints) && count(deduction.points))) &&
    arrayOf(value.findings, item => object(item) && finding(item) && object(item.location) && proof(item.location) && count(item.location.line) && typeof item.location.context === 'boolean') &&
    arrayOf(value.limitations, item => object(item) && finding(item) && nullableText(item.path) && httpsLink(item.url)) &&
    (value.riskGroups === undefined || arrayOf(value.riskGroups, group => arrayOf(group, text))) &&
    arrayOf(value.omittedFindings, item => object(item) && text(item.code) && count(item.count));
}

export function isSetupContract(value: unknown): value is SetupContract {
  return object(value) && value.schemaVersion === '1-preview' && httpsLink(value.repository) && nullableText(value.commit) &&
    object(value.coverage) && status(value.coverage.install) && status(value.coverage.start) &&
    (value.coverage.readme === 'checked' || value.coverage.readme === 'unknown') && arrayOf(value.installPlans, plan) && arrayOf(value.startPlans, plan) &&
    (value.runtimeRequirements === undefined || arrayOf(value.runtimeRequirements, requirement)) &&
    (value.configurationRequirements === undefined || arrayOf(value.configurationRequirements, requirement));
}

export function displayReport(report: ScanReport): ScanReport {
  const categories = report.categories.map(category => category.coverage?.state === 'checked' ? category : { ...category, score: null });
  const score = report.provisional || categories.some(category => category.coverage?.state !== 'checked') ? null : report.score;
  return { ...report, score, categories };
}
