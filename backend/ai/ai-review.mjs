import { randomUUID } from 'node:crypto';
import { groupRisks } from '../scan/risk-groups.mjs';

const actions = {
  resolved: '用这条静态引用一致的路径作为接手起点；实际运行效果仍未验证。',
  blocked: '先修复这条路径中已确认的不一致，再尝试接手。',
  unknown: '先人工核对这条路径的文档或入口；不要把证据不足当成可用。',
  ambiguous: '请维护者明确这条路径的适用场景，不要直接假定它是默认路径。',
  alternative: '这条备选路径的静态引用一致；仅在适用时考虑，不把它当默认入口。',
  documentation: '优先补齐或核对这处接手文档。',
  windows: '确认这一步的平台要求，并为其他平台记录替代入口。',
  paths: '把这处机器绑定路径改为仓库相对路径或外部配置。',
  secrets: '请维护者核查疑似凭据风险；如确认泄漏，由持有者轮换。',
};
const timeout = 15_000;
const ttl = 10 * 60_000;
const capacity = 32;
const limit = 32 * 1024;
const bailianHosts = {
  'cn-beijing': 'dashscope.aliyuncs.com', 'ap-southeast-1': 'dashscope-intl.aliyuncs.com',
};

function providerEndpoint(provider, env) {
  if (provider === 'openai') return 'https://api.openai.com/v1/chat/completions';
  if (provider !== 'bailian') return null;
  const region = env.REPOLINT_AI_BAILIAN_REGION?.trim() || 'cn-beijing';
  const workspace = env.REPOLINT_AI_BAILIAN_WORKSPACE?.trim();
  if (!['cn-beijing', 'ap-southeast-1', 'us-east-1', 'ap-northeast-1'].includes(region)) return null;
  if (workspace && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(workspace)) return null;
  const host = workspace ? `${workspace}.${region}.maas.aliyuncs.com` : bailianHosts[region];
  return host ? `https://${host}/compatible-mode/v1/chat/completions` : null;
}

function candidatesFor(report) {
  const candidates = [];
  const publicEvidence = proof => ({ path: proof.path ?? null, line: proof.line ?? null, url: proof.url });
  const add = (facts, proof, key, related = []) => {
    if (!proof?.url || !Object.hasOwn(actions, key)) return;
    candidates.push({ facts: { id: candidates.length + 1, ...facts }, suggestion: {
      id: candidates.length + 1, text: actions[key], evidence: publicEvidence(proof),
      ...(related.length ? { relatedEvidence: related.map(publicEvidence) } : {}),
    } });
  };
  const contract = report.contract;
  for (const [kind, plans] of [['install', contract.installPlans], ['start', contract.startPlans]]) {
    for (const plan of plans.slice(0, 12)) {
      const alternative = plan.role === 'alternative';
      add({ kind, status: plan.status, alternative, windows: plan.platforms.includes('windows') }, plan.evidence[0],
        alternative && plan.status === 'resolved' ? 'alternative' : plan.status);
    }
  }
  for (const group of groupRisks(report.findings, report.limitations).slice(0, 16)) {
    const [item, ...related] = group;
    add({ kind: 'finding', category: item.category, rule: item.code, severity: item.severity, occurrences: group.length },
      item.location ?? item, item.category, related.map(finding => finding.location).filter(proof => proof?.url));
  }
  return candidates;
}

async function readResponse(response) {
  const chunks = [];
  let bytes = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        void reader.cancel().catch(() => {});
        throw new Error();
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  return JSON.parse(result.choices[0].message.content);
}

export function createAiReview(env = process.env, fetcher = fetch) {
  const provider = env.REPOLINT_AI_PROVIDER?.trim();
  const url = providerEndpoint(provider, env);
  const model = env.REPOLINT_AI_MODEL?.trim();
  const apiKey = env.REPOLINT_AI_API_KEY?.trim();
  const configured = Boolean(provider || model || apiKey || env.REPOLINT_AI_URL);
  const ready = Boolean(url && model && apiKey && !env.REPOLINT_AI_URL);
  const snapshots = new Map();
  let active = false;
  const failure = (status, code, error) => ({ status, body: { code, error } });
  const throttled = (code, error) => ({ ...failure(429, code, error), retryAfter: '5' });

  function remember(report) {
    if (!ready || !report?.contract?.commit) return null;
    const candidates = candidatesFor(report);
    if (!candidates.length) return null;
    if (snapshots.size >= capacity) snapshots.delete(snapshots.keys().next().value);
    const token = randomUUID();
    const { install, start, readme } = report.contract.coverage;
    snapshots.set(token, { candidates, commit: report.commit, coverage: { install, start, readme }, expires: Date.now() + ttl });
    return token;
  }

  async function review(token) {
    if (!configured) return failure(503, 'AI_NOT_CONFIGURED', '尚未配置 AI 服务；静态报告仍可使用。');
    if (!ready) return failure(503, 'AI_CONFIGURATION_INVALID', '只支持 OpenAI 或阿里云百炼，请检查服务商、模型、API Key 和百炼地域配置。');
    if (typeof token !== 'string' || !/^[a-f0-9-]{36}$/.test(token)) return failure(400, 'AI_SNAPSHOT_REQUIRED', '请先扫描有可定位证据的仓库。');
    const snapshot = snapshots.get(token);
    if (!snapshot || snapshot.expires <= Date.now()) return failure(410, 'AI_SNAPSHOT_EXPIRED', '扫描结果已过期，请重新扫描后再获取 AI 建议。');
    if (snapshot.result) return snapshot.result;
    if (active) return throttled('AI_BUSY', '已有 AI 复核正在进行，请稍后重试。');
    active = true;
    const signal = AbortSignal.timeout(timeout);
    try {
      const response = await fetcher(url, {
        method: 'POST', signal, redirect: 'error', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, ...(provider === 'openai' ? { max_completion_tokens: 512, store: false } : { max_tokens: 512 }), response_format: { type: 'json_object' }, messages: [
          { role: 'system', content: '你是 RepoLint 接手顾问。按接手价值排序，优先明确的主路径阻断，再补未确认项；unknown 不是通过，不推荐将备选当默认。只返回 JSON 对象 {"ids":[1,2]}，最多五个不重复的输入 ID；没有建议时返回空数组。不得输出文字建议、命令或新证据。' },
          { role: 'user', content: JSON.stringify({ coverage: snapshot.coverage, candidates: snapshot.candidates.map(item => item.facts) }) },
        ] }),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        if (response.status === 401 || response.status === 403) return failure(502, 'AI_AUTH_FAILED', 'AI 服务拒绝授权，请检查 API Key、模型权限和地域。');
        return response.status === 429 ? throttled('AI_RATE_LIMITED', 'AI 服务限流，请稍后重试。') :
          failure(502, 'AI_UPSTREAM_ERROR', `AI 服务返回 HTTP ${response.status}。`);
      }
      let ids;
      try { ({ ids } = await readResponse(response)); } catch (error) { if (signal.aborted) throw error; }
      if (!Array.isArray(ids) || ids.length > 5 || new Set(ids).size !== ids.length || ids.some(id => !Number.isInteger(id) || id < 1 || id > snapshot.candidates.length)) {
        return failure(502, 'AI_INVALID_RESPONSE', 'AI 返回的证据编号无效，未采用该建议。');
      }
      snapshot.result = { status: 200, body: { aiReview: { provider, commit: snapshot.commit, recommendations: ids.map(id => snapshot.candidates[id - 1].suggestion) } } };
      return snapshot.result;
    } catch {
      return signal.aborted ? failure(504, 'AI_TIMEOUT', 'AI 复核超时；静态报告仍可使用。') :
        failure(502, 'AI_CONNECTION_FAILED', '无法连接 AI 服务；静态报告仍可使用。');
    } finally { active = false; }
  }

  return { remember, review };
}
