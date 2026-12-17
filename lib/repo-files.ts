import { defineTool } from '@flue/runtime';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import * as v from 'valibot';

// Read-only, checkout-scoped file access. The model reads untrusted PR text, so
// it never gets a shell: these tools are its entire view of the runner. Paths
// are resolved through symlinks before the containment check, because a PR
// checkout can contain a symlink to e.g. /proc/self/environ.

const MAX_FILE_BYTES = 1_000_000;
const MAX_OUTPUT_CHARS = 50_000;
const MAX_LINE_CHARS = 500;
const MAX_ENTRIES = 500;
const MAX_MATCHES = 100;
const SKIPPED_DIRS = new Set(['.git', 'node_modules']);

// Resolves `relative` inside `root`, or undefined if it is missing, escapes the
// root, or touches git internals (which can hold checkout credentials).
export async function resolveInside(root: string, relative: string): Promise<string | undefined> {
  try {
    const realRoot = await realpath(root);
    const resolved = await realpath(path.resolve(realRoot, relative));
    const inside = path.relative(realRoot, resolved);
    if (inside === '') return resolved;
    if (path.isAbsolute(inside)) return undefined;
    const segments = inside.split(path.sep);
    if (segments[0] === '..' || segments.some((segment) => segment.toLowerCase() === '.git')) return undefined;
    return resolved;
  } catch {
    return undefined;
  }
}

export async function readInside(root: string, relative: string): Promise<string | undefined> {
  const file = await resolveInside(root, relative);
  if (!file) return undefined;
  try {
    // Check before opening: opening a FIFO would block.
    if (!(await lstat(file)).isFile()) return undefined;
    const handle = await open(file, 'r');
    try {
      const { size } = await handle.stat();
      if (size > MAX_FILE_BYTES) return undefined;
      return await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

async function* walk(root: string, start: string): AsyncGenerator<string> {
  const entries = await readdir(start, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(start, entry.name);
    // Symlinks report as neither file nor directory, so they are not followed.
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) yield* walk(root, full);
    } else if (entry.isFile()) {
      yield path.relative(root, full);
    }
  }
}

export async function listFiles(root: string, directory = '.'): Promise<string> {
  const start = await resolveInside(root, directory);
  if (!start || !(await lstat(start)).isDirectory()) return `Directory not available: ${directory}`;
  const entries = (await readdir(start, { withFileTypes: true }))
    .filter((entry) => !SKIPPED_DIRS.has(entry.name))
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    .sort();
  const shown = entries.slice(0, MAX_ENTRIES);
  if (entries.length > shown.length) shown.push(`[${entries.length - shown.length} more entries not shown]`);
  return shown.join('\n') || '(empty directory)';
}

export async function readLines(root: string, file: string, offset = 1, limit = 500): Promise<string> {
  const content = await readInside(root, file);
  if (content === undefined) return `File not available: ${file}`;
  const lines = content.split('\n');
  const text = lines
    .slice(offset - 1, offset - 1 + limit)
    .map((line, index) => `${offset + index}: ${line}`)
    .join('\n');
  if (text.length > MAX_OUTPUT_CHARS) {
    return `${text.slice(0, MAX_OUTPUT_CHARS)}\n[truncated; request fewer lines. File has ${lines.length} lines]`;
  }
  return offset - 1 + limit < lines.length ? `${text}\n[file has ${lines.length} lines]` : text;
}

// Literal matching only: a model-supplied regex could hang the process.
export async function searchFiles(root: string, query: string, directory = '.'): Promise<string> {
  const start = await resolveInside(root, directory);
  if (!start || !(await lstat(start)).isDirectory()) return `Directory not available: ${directory}`;
  const realRoot = await realpath(root);
  const needle = query.toLowerCase();
  const matches: string[] = [];
  for await (const file of walk(realRoot, start)) {
    const content = await readInside(realRoot, file);
    if (content === undefined || content.includes('\0')) continue;
    for (const [index, line] of content.split('\n').entries()) {
      if (!line.toLowerCase().includes(needle)) continue;
      matches.push(`${file}:${index + 1}: ${line.trim().slice(0, MAX_LINE_CHARS)}`);
      if (matches.length >= MAX_MATCHES) return `${matches.join('\n')}\n[stopped at ${MAX_MATCHES} matches]`;
    }
  }
  return matches.join('\n') || 'No matches.';
}

const positiveInteger = v.pipe(v.number(), v.integer(), v.minValue(1));

export function repoFileTools(root: string) {
  return [
    defineTool({
      name: 'read_repo_file',
      description: 'Read a text file from the checked-out repository, with line numbers. Paths are relative to the repository root.',
      input: v.object({ path: v.string(), offset: v.optional(positiveInteger), limit: v.optional(positiveInteger) }),
      run: async ({ data }) => ({ output: await readLines(root, data.path, data.offset, data.limit) }),
    }),
    defineTool({
      name: 'list_repo_files',
      description: 'List one directory of the checked-out repository. Defaults to the repository root.',
      input: v.object({ path: v.optional(v.string()) }),
      run: async ({ data }) => ({ output: await listFiles(root, data.path) }),
    }),
    defineTool({
      name: 'search_repo',
      description: 'Case-insensitive literal text search across the checked-out repository. Not a regex.',
      input: v.object({ query: v.pipe(v.string(), v.minLength(2)), path: v.optional(v.string()) }),
      run: async ({ data }) => ({ output: await searchFiles(root, data.query, data.path) }),
    }),
  ];
}
