const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

// The Workflow host reads the exported metadata and runs the body with injected tools.
const source = fs.readFileSync(path.join(__dirname, '../../workflows/orch-review.workflow.js'), 'utf8');
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const review = new AsyncFunction('args', 'agent', 'parallel', 'log', source.replace(/^export const meta =/, 'const meta ='));

const advisory = {
  title: 'Clarify rounding', severity: 'LOW', file: 'total.js', line: 8,
  evidence: 'return  Math.floor(total);', fix: 'Add a comment'
};
const blocker = {
  title: 'Fractional totals are truncated', severity: 'HIGH', file: 'total.js', line: 9,
  evidence: 'return Math.floor(total);', proof: '1.75 becomes 1', fix: 'Return the unrounded total'
};

async function reviewPair(quality, language) {
  const prompts = [];
  async function agent(prompt, { phase, agentType }) {
    if (phase === 'Verify') {
      prompts.push(prompt);
      return { isReal: true, confidence: 1, reasoning: 'Confirmed in diff' };
    }
    const finding = agentType === 'ecc:code-reviewer' ? quality : language;
    return { verdict: finding.severity === 'LOW' ? 'APPROVE' : 'CHANGES_REQUESTED', findings: [finding] };
  }
  const args = { diff: '+return Math.floor(total);', language: 'javascript' };
  const result = await review(args, agent, tasks => Promise.all(tasks.map(run => run())), () => {});
  return { result, prompts };
}

for (const [quality, language] of [[advisory, blocker], [blocker, advisory]]) {
  test(`orch-review keeps the stronger report when ${quality.severity} is first`, async () => {
    const { result, prompts } = await reviewPair(quality, language);
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0].includes(blocker.proof), 'the verifier needs the blocking proof');
    assert.ok(prompts[0].includes(blocker.title));
    assert.equal(result.verdict, 'CHANGES_REQUESTED');
    assert.equal(result.blocking.length, 1);
    assert.equal(result.advisory.length, 0);
    const { dimensions, dimension, verdict, ...finding } = result.blocking[0];
    assert.deepEqual(finding, blocker);
    assert.equal(verdict.isReal, true);
    assert.equal(dimension, quality === blocker ? 'quality' : 'lang:javascript');
    assert.deepEqual(dimensions, ['quality', 'lang:javascript']);
  });
}

test('orch-review keeps the first report on a severity tie', async () => {
  const { result, prompts } = await reviewPair(blocker, { ...blocker, proof: 'Another example' });
  assert.equal(prompts.length, 1);
  assert.equal(result.blocking[0].proof, blocker.proof);
  assert.deepEqual(result.blocking[0].dimensions, ['quality', 'lang:javascript']);
});

for (const [language, changedFiles, expected] of [
  ['C++', undefined, ['cpp']],
  ['C#', undefined, ['csharp']],
  ['F#', undefined, ['fsharp']],
  ['C++17 (Qt) and Python', undefined, ['cpp', 'python']],
  ['C#12 / F#8', undefined, ['csharp', 'fsharp']],
  ['C# / f#', ['Program.cs'], ['csharp', 'fsharp']],
  ['C, F, abc++, C++foo and C#tag', undefined, []]
]) {
  test(`orch-review selects each language reviewer once for ${language}`, async () => {
    const reviewers = [];
    async function agent(prompt, { agentType }) {
      reviewers.push(agentType);
      return { verdict: 'APPROVE', findings: [] };
    }
    const args = { diff: '+return total;', language, changedFiles };
    await review(args, agent, tasks => Promise.all(tasks.map(run => run())), () => {});
    const wanted = ['ecc:code-reviewer', ...expected.map(key => `ecc:${key}-reviewer`)];
    assert.deepEqual(reviewers.sort(), wanted.sort());
  });
}
