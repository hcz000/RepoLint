import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAiReview } from '../../ai/ai-review.mjs';

const commit = 'a'.repeat(40);
const evidence = { path: 'fixture-doc.md', line: 7, url: `https://github.com/example/fixture/blob/${commit}/fixture-doc.md#L7` };
const report = { commit, contract: { commit, coverage: { install: 'unknown', start: 'resolved', readme: 'checked' }, installPlans: [],
  startPlans: [{ status: 'resolved', platforms: [], command: 'private-fixture-command', evidence: [evidence] }] },
findings: [], limitations: [] };
const envFor = provider => ({ REPOLINT_AI_PROVIDER: provider, REPOLINT_AI_MODEL: 'fixture-model', REPOLINT_AI_API_KEY: 'fixture-key' });
const completion = value => Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] });

test('only OpenAI and Bailian send fixed facts and restore local evidence', async () => {
  for (const [provider, host, env, tokenField] of [
    ['openai', 'api.openai.com', {}, 'max_completion_tokens'],
    ['bailian', 'dashscope.aliyuncs.com', {}, 'max_tokens'],
    ['bailian', 'llm-fixture.ap-southeast-1.maas.aliyuncs.com', { REPOLINT_AI_BAILIAN_REGION: 'ap-southeast-1', REPOLINT_AI_BAILIAN_WORKSPACE: 'llm-fixture' }, 'max_tokens'],
  ]) {
    let calls = 0;
    const ai = createAiReview({ ...envFor(provider), ...env }, async (url, request) => {
      calls++;
      assert.equal(new URL(url).hostname, host);
      assert.equal(request.redirect, 'error');
      assert.equal(request.headers.Authorization, 'Bearer fixture-key');
      const body = JSON.parse(request.body);
      assert.equal(body[tokenField], 512);
      assert.deepEqual(JSON.parse(body.messages[1].content), { coverage: report.contract.coverage,
        candidates: [{ id: 1, kind: 'start', status: 'resolved', alternative: false, windows: false }] });
      return completion({ ids: [1], ignored: 'provider-only text' });
    });
    const token = ai.remember(report);
    const result = await ai.review(token);
    assert.equal(result.status, 200);
    assert.equal(result.body.aiReview.provider, provider);
    assert.equal(result.body.aiReview.commit, commit);
    assert.deepEqual(result.body.aiReview.recommendations[0].evidence, evidence);
    assert.equal(JSON.stringify(result).includes('provider-only text'), false);
    assert.deepEqual(await ai.review(token), result);
    assert.equal(calls, 1);
  }
});

test('groups same-file same-rule findings before limiting AI candidates and restores each local link', async () => {
  const sameFile = Array.from({ length: 17 }, (_, index) => ({ code: 'SEC-TOKEN', category: 'secrets', severity: 'high',
    location: { ...evidence, line: index + 1, url: evidence.url.replace('#L7', `#L${index + 1}`) } }));
  const otherRule = { ...sameFile[0], category: 'paths', code: 'PATH-HARDCODED' };
  const otherFile = { ...sameFile[0], location: { ...evidence, path: 'other.md', url: evidence.url.replace(evidence.path, 'other.md') } };
  const ai = createAiReview(envFor('openai'), async (url, request) => {
    const facts = JSON.parse(JSON.parse(request.body).messages[1].content);
    assert.equal(facts.candidates.length, 4);
    assert.deepEqual(facts.candidates.slice(1).map(item => [item.rule, item.occurrences]), [['SEC-TOKEN', 17], ['PATH-HARDCODED', 1], ['SEC-TOKEN', 1]]);
    assert.ok(!request.body.includes(evidence.path));
    assert.ok(!request.body.includes(otherFile.location.path));
    return completion({ ids: [2] });
  });
  const response = await ai.review(ai.remember({ ...report, findings: [...sameFile, otherRule, otherFile] }));
  assert.equal(response.status, 200);
  const [suggestion] = response.body.aiReview.recommendations;
  assert.deepEqual([suggestion.evidence, ...suggestion.relatedEvidence], sameFile.map(item => item.location));
});

test('rejects invalid configuration, remote IDs and oversized responses without leaking details', async () => {
  const unexpected = () => assert.fail('upstream should not be called');
  assert.equal((await createAiReview({}, unexpected).review(null)).body.code, 'AI_NOT_CONFIGURED');
  for (const env of [envFor('other'), { ...envFor('openai'), REPOLINT_AI_URL: 'https://example.invalid' },
    { ...envFor('bailian'), REPOLINT_AI_BAILIAN_WORKSPACE: 'invalid.example' }]) {
    const ai = createAiReview(env, unexpected);
    assert.equal(ai.remember(report), null);
    assert.equal((await ai.review(null)).body.code, 'AI_CONFIGURATION_INVALID');
  }
  for (const [response, code] of [
    [completion({ ids: [2] }), 'AI_INVALID_RESPONSE'], [completion({ ids: [1, 1] }), 'AI_INVALID_RESPONSE'],
    [new Response('x'.repeat(32 * 1024 + 1)), 'AI_INVALID_RESPONSE'],
    [new Response('provider-only text', { status: 401 }), 'AI_AUTH_FAILED'],
    [new Response('provider-only text', { status: 429 }), 'AI_RATE_LIMITED'],
  ]) {
    const ai = createAiReview(envFor('openai'), async () => response);
    assert.equal((await ai.review('a'.repeat(36))).body.code, 'AI_SNAPSHOT_EXPIRED');
    const result = await ai.review(ai.remember(report));
    assert.equal(result.body.code, code);
    assert.equal(result.retryAfter, code === 'AI_RATE_LIMITED' ? '5' : undefined);
    assert.equal(JSON.stringify(result).includes('provider-only text'), false);
  }
});

test('tells users when to retry a busy AI review without making another upstream call', async () => {
  const upstream = Promise.withResolvers();
  let calls = 0;
  const ai = createAiReview(envFor('bailian'), () => {
    calls++;
    return upstream.promise;
  });
  const token = ai.remember(report);
  const pending = ai.review(token);
  const busy = await ai.review(token);
  upstream.resolve(completion({ ids: [1] }));
  assert.equal(busy.status, 429);
  assert.equal(busy.body.code, 'AI_BUSY');
  assert.equal(busy.retryAfter, '5');
  assert.equal((await pending).status, 200);
  assert.equal(calls, 1);
});
