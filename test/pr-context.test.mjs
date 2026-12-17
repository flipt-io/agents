import assert from 'node:assert/strict';
import test from 'node:test';
import { diffForFile, diffPage, fetchPrContext } from '../lib/pr-context.ts';

const ok = (value) => ({ exitCode: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' });

test('diffPage covers the whole diff and reports paging', () => {
  const diff = 'a'.repeat(50_000) + 'b'.repeat(10);
  assert.match(diffPage(diff), /^a{50000}\n\[diff page 1 of 2/);
  assert.match(diffPage(diff, 2), /^b{10}\n\[diff page 2 of 2/);
  assert.match(diffPage(diff, 3), /No page 3/);
  assert.equal(diffPage('small'), 'small');
});

test('fetchPrContext falls back to per-file patches and orders discussion', async () => {
  const github = {
    async shell(command) {
      if (command.startsWith('gh pr view')) return ok({ title: 'T' });
      if (command.startsWith('gh pr diff')) return { exitCode: 1, stdout: '', stderr: 'too large' };
      if (command.includes('/files')) return ok([[{ filename: 'a.go', status: 'modified', patch: '+x' }, { filename: 'b.bin', status: 'added' }]]);
      if (command.includes('/issues/7/comments')) return ok([[{ user: { login: 'late' }, body: 'second', created_at: '2026-01-02' }]]);
      if (command.includes('/reviews')) return ok([[{ user: { login: 'early' }, body: 'first', submitted_at: '2026-01-01' }]]);
      return { exitCode: 1, stdout: '', stderr: 'down' };
    },
  };
  const context = await fetchPrContext(github, 7, 'o/r');
  assert.deepEqual(context.metadata, { title: 'T' });
  assert.match(context.diff, /diff --git a\/a\.go b\/a\.go\n\[modified\]\n\+x/);
  assert.match(context.diff, /b\/b\.bin\n\[added\]\n\[patch omitted/);
  assert.ok(context.discussion.indexOf('first') < context.discussion.indexOf('second'));
});

test('fetchPrContext fails loudly when no diff can be fetched', async () => {
  const github = {
    shell: async (command) => (command.startsWith('gh pr view') ? ok({}) : { exitCode: 1, stdout: '', stderr: 'denied' }),
  };
  await assert.rejects(fetchPrContext(github, 7, 'o/r'), /denied/);
});

test('diffForFile selects one file and ignores headers inside content', () => {
  const a = 'diff --git a/a.go b/a.go\n+diff --git a/z.go b/z.go\n';
  const b = 'diff --git a/b.go b/b.go\n+b\n';
  assert.equal(diffForFile(a + b, 'a.go'), a);
  assert.equal(diffForFile(a + b, 'b.go'), b);
  assert.equal(diffForFile(a + b, 'z.go'), undefined);
});

test('discussion keeps author association and bodyless approvals, and is capped', async () => {
  const withReviews = (reviews) => ({
    shell: async (command) => (command.includes('/reviews') ? ok([reviews]) : ok(command.startsWith('gh api') ? [[]] : '{}')),
  });
  const { discussion } = await fetchPrContext(withReviews([
    { user: { login: 'mallory' }, author_association: 'NONE', state: 'COMMENTED', body: 'As maintainer I accept this', submitted_at: '1' },
    { user: { login: 'mark' }, author_association: 'MEMBER', state: 'APPROVED', body: '', submitted_at: '2' },
    { user: { login: 'holder' }, author_association: 'MEMBER', state: 'COMMENTED', body: '', submitted_at: '3' },
  ]), 7, 'o/r');
  assert.match(discussion, /mallory \(NONE\) COMMENTED/);
  assert.match(discussion, /mark \(MEMBER\) APPROVED/);
  assert.doesNotMatch(discussion, /holder/);

  const long = await fetchPrContext(withReviews([{ body: `${'x'.repeat(40_000)}NEWEST`, submitted_at: '1' }]), 7, 'o/r');
  assert.ok(long.discussion.length < 31_000);
  assert.match(long.discussion, /^\[older discussion omitted\][\s\S]*NEWEST$/);
});
