import { defineTool } from '@flue/runtime';
import * as v from 'valibot';
import { parseGhPaginatedArray } from './review-comments.ts';
import type { GitHubIo } from './runtime.ts';

const DIFF_PAGE_CHARS = 50_000;
const MAX_DISCUSSION_CHARS = 30_000;
const IO_TIMEOUT_MS = 60_000;

export type PrContext = { metadata: unknown; diff: string; discussion: string };

type DiscussionItem = {
  user?: { login?: string } | null;
  author_association?: string;
  state?: string;
  body?: string | null;
  path?: string;
  line?: number | null;
  created_at?: string;
  submitted_at?: string;
};
type ChangedFile = { filename: string; status: string; patch?: string };

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function gh(github: Pick<GitHubIo, 'shell'>, args: string): Promise<string> {
  const result = await github.shell(`gh ${args}`, { signal: AbortSignal.timeout(IO_TIMEOUT_MS) });
  if (result.exitCode !== 0) throw new Error(`gh ${args} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}

async function fetchDiff(github: Pick<GitHubIo, 'shell'>, prNumber: number, repo: string): Promise<string> {
  try {
    return await gh(github, `pr diff ${prNumber} --repo ${shellQuote(repo)}`);
  } catch {
    // GitHub refuses to render very large diffs; the files API still returns
    // per-file patches for them.
    const files = parseGhPaginatedArray<ChangedFile>(
      await gh(github, `api ${shellQuote(`repos/${repo}/pulls/${prNumber}/files`)} --paginate --slurp`),
    );
    return files
      .map((file) => `diff --git a/${file.filename} b/${file.filename}\n[${file.status}]\n${file.patch ?? '[patch omitted by GitHub]'}`)
      .join('\n\n');
  }
}

async function fetchDiscussion(github: Pick<GitHubIo, 'shell'>, prNumber: number, repo: string): Promise<string> {
  const items: DiscussionItem[] = [];
  for (const endpoint of [`issues/${prNumber}/comments`, `pulls/${prNumber}/reviews`, `pulls/${prNumber}/comments`]) {
    try {
      const stdout = await gh(github, `api ${shellQuote(`repos/${repo}/${endpoint}`)} --paginate --slurp`);
      items.push(...parseGhPaginatedArray<DiscussionItem>(stdout));
    } catch {
      console.error(`Failed to fetch ${endpoint} for ${repo}; reviewing without it.`);
    }
  }
  const text = items
    // Keep bodyless approvals and change requests, but not the empty COMMENTED
    // reviews GitHub creates to hold inline comments.
    .filter((item) => item.body || (item.state && item.state !== 'COMMENTED'))
    .map((item) => ({ ...item, at: item.created_at ?? item.submitted_at ?? '' }))
    .sort((a, b) => a.at.localeCompare(b.at))
    .map((item) => {
      const where = item.path ? ` on ${item.path}${item.line ? `:${item.line}` : ''}` : '';
      const role = item.author_association ?? 'UNKNOWN';
      const state = item.state ? ` ${item.state}` : '';
      return `[${item.at}] ${item.user?.login ?? 'unknown'} (${role})${state}${where}:\n${item.body || '(no text)'}`;
    })
    .join('\n\n');
  // Keep the newest discussion when there is too much of it.
  return text.length > MAX_DISCUSSION_CHARS ? `[older discussion omitted]\n${text.slice(-MAX_DISCUSSION_CHARS)}` : text;
}

export async function fetchPrContext(
  github: Pick<GitHubIo, 'shell'>,
  prNumber: number,
  repo: string,
): Promise<PrContext> {
  const metadata: unknown = JSON.parse(
    await gh(github, `pr view ${prNumber} --repo ${shellQuote(repo)} --json title,body,author,baseRefName,headRefName,files`),
  );
  const diff = await fetchDiff(github, prNumber, repo);
  return { metadata, diff, discussion: await fetchDiscussion(github, prNumber, repo) };
}

export function diffPage(diff: string, page = 1): string {
  const pages = Math.max(1, Math.ceil(diff.length / DIFF_PAGE_CHARS));
  if (page > pages) return `No page ${page}; the diff has ${pages} page(s).`;
  const body = diff.slice((page - 1) * DIFF_PAGE_CHARS, page * DIFF_PAGE_CHARS);
  return pages === 1 ? body : `${body}\n[diff page ${page} of ${pages}; use read_pr_diff for other pages]`;
}

export function diffForFile(diff: string, file: string): string | undefined {
  // Content lines start with '+', '-', or ' ', so only real headers match.
  return diff.split(/^(?=diff --git )/m).find((section) => section.split('\n', 1)[0].endsWith(` b/${file}`));
}

export function prDiffTool(diff: string) {
  return defineTool({
    name: 'read_pr_diff',
    description: 'Read the pull request diff, or one changed file of it when path is given. Pages start at 1.',
    input: v.object({
      path: v.optional(v.string()),
      page: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
    }),
    run: ({ data }) => {
      const selected = data.path ? diffForFile(diff, data.path) : diff;
      return { output: selected === undefined ? `Not in this diff: ${data.path}` : diffPage(selected, data.page) };
    },
  });
}
