type CoverageState = 'checked' | 'partial' | 'insufficient';
type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export interface RepositoryFile { path: string; submodule: boolean }
export interface DebugRepository { name: string; url: string }
export interface ApiError { error?: string }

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
  omittedFindings: { code: string; count: number }[];
}

export interface ScanResponse extends ApiError { commit: string | null; files: RepositoryFile[]; report?: ScanReport }

export function displayReport(report: ScanReport): ScanReport {
  const categories = report.categories.map(category => category.coverage?.state === 'checked' ? category : { ...category, score: null });
  const score = report.provisional || categories.some(category => category.coverage?.state !== 'checked') ? null : report.score;
  return { ...report, score, categories };
}
