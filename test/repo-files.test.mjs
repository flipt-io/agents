import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { layerPrompts, loadLocalGuidance } from '../lib/guidance.ts';
import { listFiles, readInside, readLines, searchFiles } from '../lib/repo-files.ts';

async function fixture(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'repo-files-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, '.git'));
  await mkdir(path.join(root, '.agents/prompts'), { recursive: true });
  await mkdir(path.join(root, '.agents/skills/api'), { recursive: true });
  await mkdir(path.join(base, 'repo-sibling'));
  await writeFile(path.join(base, 'secret.txt'), 'SECRET');
  await writeFile(path.join(base, 'repo-sibling/secret.txt'), 'SECRET');
  await writeFile(path.join(root, '.git/config'), 'SECRET');
  await writeFile(path.join(root, 'src/a.ts'), 'one\nTwo\nthree');
  await writeFile(path.join(root, '.agents/prompts/10-local.md'), 'local prompt');
  await writeFile(path.join(root, '.agents/prompts/README.md'), 'docs');
  await writeFile(path.join(root, '.agents/skills/api/SKILL.md'), 'api skill');
  await symlink(path.join(base, 'secret.txt'), path.join(root, 'src/link.txt'));
  await symlink(base, path.join(root, 'up'));
  await symlink(path.join(root, '.git'), path.join(root, 'gitlink'));
  await symlink(path.join(base, 'secret.txt'), path.join(root, '.agents/prompts/20-evil.md'));
  return { base, root };
}

test('file reads cannot leave the checkout or reach git internals', async (t) => {
  const { base, root } = await fixture(t);
  for (const escape of [
    '../secret.txt',
    '../repo-sibling/secret.txt',
    path.join(base, 'secret.txt'),
    'src/link.txt',
    'up/secret.txt',
    '.git/config',
    'gitlink/config',
  ]) {
    assert.equal(await readInside(root, escape), undefined, escape);
  }
  assert.match(await listFiles(root, 'up'), /not available/);
  assert.match(await listFiles(root, '.git'), /not available/);
  assert.equal(await searchFiles(root, 'SECRET'), 'No matches.');
});

test('file tools return bounded, numbered content', async (t) => {
  const { root } = await fixture(t);
  assert.equal(await readLines(root, 'src/a.ts', 2, 1), '2: Two\n[file has 3 lines]');
  assert.equal(await searchFiles(root, 'two'), 'src/a.ts:2: Two');
  assert.doesNotMatch(await listFiles(root), /\.git\//);
});

test('local guidance is inlined, skipping READMEs and symlinks out of the checkout', async (t) => {
  const { root } = await fixture(t);
  const guidance = await loadLocalGuidance(root, path.join(root, '.agents'));
  assert.deepEqual(guidance, {
    prompts: [{ path: '.agents/prompts/10-local.md', content: 'local prompt' }],
    skills: [{ path: '.agents/skills/api/SKILL.md', content: 'api skill' }],
    personas: [],
  });
});

test('layerPrompts merges in order and only replaces when local prompts exist', () => {
  const central = [{ path: 'c', content: 'c' }];
  const local = [{ path: 'l', content: 'l' }];
  assert.deepEqual(layerPrompts(central, local, 'merge'), [...central, ...local]);
  assert.deepEqual(layerPrompts(central, local, 'replace'), local);
  assert.deepEqual(layerPrompts(central, [], 'replace'), central);
});

test('file tools enforce their limits', { timeout: 5_000 }, async (t) => {
  const { root } = await fixture(t);
  await writeFile(path.join(root, 'huge.txt'), 'x'.repeat(1_000_001));
  await writeFile(path.join(root, 'wide.txt'), 'x'.repeat(60_000));
  await writeFile(path.join(root, 'many.txt'), 'needle\n'.repeat(150));
  execFileSync('mkfifo', [path.join(root, 'pipe')]);

  assert.equal(await readInside(root, 'huge.txt'), undefined);
  assert.equal(await readInside(root, 'pipe'), undefined);
  const wide = await readLines(root, 'wide.txt');
  assert.ok(wide.length < 50_200);
  assert.match(wide, /\[truncated;/);
  const found = await searchFiles(root, 'needle');
  assert.equal(found.split('\n').length, 101);
  assert.match(found, /\[stopped at 100 matches\]/);
});

test('guidance is capped in total, not just per file', async (t) => {
  const { root } = await fixture(t);
  for (const name of ['20-a.md', '30-b.md', '40-c.md']) {
    await rm(path.join(root, '.agents/prompts', name), { force: true });
    await writeFile(path.join(root, '.agents/prompts', name), 'x'.repeat(40_000));
  }
  const { prompts } = await loadLocalGuidance(root, path.join(root, '.agents'));
  assert.ok(prompts.reduce((total, prompt) => total + prompt.content.length, 0) < 60_100);
  assert.match(prompts.at(-1).content, /\[truncated\]$/);
});
