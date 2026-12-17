import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createWorkflowModuleServer } from '../scripts/module-server.mjs';

// Runs the real workflows with a fake `gh` and a fake model endpoint, then
// checks what the model was actually offered. A shell here would let PR or
// issue text reach the GitHub token and provider credentials on the runner.
const FAKE_GH = `#!/bin/sh
echo "$*" >> "$(dirname "$0")/calls.log"
case "$*" in
  "pr view"*additions*) echo '{"additions":1,"deletions":0,"changedFiles":1}' ;;
  "pr view"*) echo '{"title":"PR_TITLE"}' ;;
  "pr diff"*) echo 'DIFF_BODY' ;;
  "issue view"*) echo '{"number":7,"title":"ISSUE_TITLE","body":"b","author":{"login":"a"},"labels":[],"url":"u","state":"OPEN","createdAt":"c","updatedAt":"d"}' ;;
  "label list"*) echo 'bug' ;;
  "api "*) echo '[[]]' ;;
esac
`;

function sse(chunks) {
  const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function toolCall(name, args) {
  const base = { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm' };
  return sse([
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  ]);
}

function textReply(content) {
  const base = { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm' };
  return sse([
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ]);
}

async function runWorkflow(t, name, payload, result, steps = []) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'isolation-'));
  await mkdir(path.join(dir, 'repo/.agents/prompts'), { recursive: true });
  await writeFile(path.join(dir, 'repo/.agents/prompts/local.md'), 'LOCAL_PROMPT');
  await writeFile(path.join(dir, 'repo/AGENTS.md'), 'REPO_INSTRUCTIONS');
  await writeFile(path.join(dir, 'gh'), FAKE_GH);
  await chmod(path.join(dir, 'gh'), 0o755);

  const savedFetch = globalThis.fetch;
  const savedEnv = { ...process.env };
  const requests = [];
  const replies = [...steps, ['submit_result', result]];
  globalThis.fetch = async (input, init) => {
    const body = init?.body ?? (input instanceof Request ? await input.text() : '');
    requests.push(JSON.parse(String(body)));
    const reply = replies.shift();
    if (!reply) throw new Error('unexpected extra model request');
    return typeof reply === 'string' ? textReply(reply) : toolCall(...reply);
  };
  // The built-in provider reads its credentials from process.env, as in CI.
  Object.assign(process.env, {
    PATH: `${dir}${path.delimiter}${savedEnv.PATH}`,
    GH_TOKEN: 'gh-secret',
    CLOUDFLARE_API_KEY: 'cf-secret',
    CLOUDFLARE_ACCOUNT_ID: 'account',
  });
  const server = await createWorkflowModuleServer();
  t.after(async () => {
    globalThis.fetch = savedFetch;
    process.env = savedEnv;
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const model = 'cloudflare-workers-ai/@cf/moonshotai/kimi-k2.6';
  const { run } = await server.ssrLoadModule(`/workflows/${name}.ts`);
  const output = await run({
    payload,
    env: {
      ...process.env,
      REVIEW_MODEL: model,
      REVIEW_DOCS_MCP_URL: '',
      REVIEW_TARGET_DIR: path.join(dir, 'repo'),
      ISSUE_HEALTH_MODEL: model,
      ISSUE_HEALTH_TARGET_DIR: path.join(dir, 'repo'),
    },
  });
  const toolSets = requests.map((request) => request.tools.map((tool) => tool.function.name).sort());
  return { output, toolSets, requests, transcript: JSON.stringify(requests), ghCalls: await readFile(path.join(dir, 'calls.log'), 'utf8') };
}

const READ_ONLY = ['list_repo_files', 'read_pr_diff', 'read_repo_file', 'search_repo'];

test('pr-review and its subagents get only read-only tools', { timeout: 30_000 }, async (t) => {
  const result = { verdict: 'approve', summary: 'Fine.', findings: [] };
  const { output, toolSets, requests, transcript, ghCalls } = await runWorkflow(t, 'pr-review', { prNumber: 7, repo: 'o/r' }, result, [
    ['read_repo_file', { path: '../gh' }],
    ['task', { description: 'check', prompt: 'CHILD_TASK', agent: 'security' }],
    ['read_pr_diff', {}],
    'child done',
  ]);

  // Requests: parent, parent, child, child, parent.
  assert.equal(requests.length, 5);
  assert.deepEqual(toolSets[2].filter((tool) => tool !== 'task'), READ_ONLY);
  assert.match(JSON.stringify(requests[3].messages), /DIFF_BODY/);
  assert.deepEqual(toolSets[0], ['activate_skill', ...READ_ONLY, 'submit_result', 'task'].sort());
  for (const tools of toolSets) {
    for (const tool of tools) assert.ok(['activate_skill', ...READ_ONLY, 'submit_result', 'task'].includes(tool), tool);
  }
  for (const expected of ['PR_TITLE', 'DIFF_BODY', 'LOCAL_PROMPT', 'REPO_INSTRUCTIONS', 'Review priorities']) {
    assert.ok(JSON.stringify(requests[0]).includes(expected), expected);
  }
  assert.match(transcript, /File not available: \.\.\/gh/);
  assert.doesNotMatch(transcript, /gh-secret|cf-secret/);
  assert.equal(output.posted, true);
  assert.match(ghCalls, /pr review 7 .*--comment/);
  assert.doesNotMatch(ghCalls, /--approve/);
});

test('issue-health gets no file or shell tools', { timeout: 30_000 }, async (t) => {
  const result = { issueType: 'bug', verdict: 'well_scoped', score: 90, summary: 'ok', missingInfo: [], suggestedLabels: ['bug'], redactionWarning: null };
  const { output, toolSets, transcript } = await runWorkflow(t, 'issue-health', { issueNumber: 7, repo: 'o/r' }, result);

  assert.deepEqual(toolSets, [['activate_skill', 'submit_result', 'task']]);
  assert.match(transcript, /ISSUE_TITLE/);
  assert.match(transcript, /LOCAL_PROMPT/);
  assert.doesNotMatch(transcript, /gh-secret|cf-secret/);
  assert.deepEqual(output.labelsApplied, ['bug']);
  assert.equal(output.commentPosted, true);
});

test('only MCP tools explicitly marked read-only are mounted', async () => {
  const { readOnlyMcpTools } = await import('../lib/runtime.ts');
  const tools = [
    { name: 'search', annotations: { readOnlyHint: true } },
    { name: 'submit_feedback', annotations: { readOnlyHint: false } },
    { name: 'unmarked' },
  ];
  assert.deepEqual(readOnlyMcpTools(tools).map((tool) => tool.name), ['search']);
});
