import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { readInside, resolveInside } from './repo-files.ts';

export type GuidanceFile = { path: string; content: string };
export type Guidance = { prompts: GuidanceFile[]; skills: GuidanceFile[]; personas: GuidanceFile[] };

const MAX_GUIDANCE_CHARS = 60_000;

export function capText(text: string, limit = MAX_GUIDANCE_CHARS): string {
  return text.length > limit ? `${text.slice(0, limit)}\n[truncated]` : text;
}

async function names(root: string, directory: string): Promise<string[]> {
  const resolved = await resolveInside(root, directory);
  if (!resolved) return [];
  try {
    return (await readdir(resolved)).sort();
  } catch {
    return [];
  }
}

async function load(root: string, files: string[]): Promise<GuidanceFile[]> {
  const loaded: GuidanceFile[] = [];
  let remaining = MAX_GUIDANCE_CHARS;
  for (const file of files) {
    if (remaining <= 0) {
      console.error(`Guidance limit reached; skipping ${file} and later files.`);
      break;
    }
    const content = await readInside(root, file);
    if (content === undefined) continue;
    loaded.push({ path: file, content: capText(content, remaining) });
    remaining -= content.length;
  }
  return loaded;
}

export async function loadMarkdown(root: string, directory: string): Promise<GuidanceFile[]> {
  const files = (await names(root, directory)).filter((name) => name.endsWith('.md') && name !== 'README.md');
  return load(root, files.map((name) => path.join(directory, name)));
}

// `localConfigDir` comes from the target checkout, so it is read through the
// same containment check as the model's file tools.
export async function loadLocalGuidance(targetDir: string, localConfigDir: string): Promise<Guidance> {
  if (!targetDir || !localConfigDir) return { prompts: [], skills: [], personas: [] };
  const local = path.relative(targetDir, localConfigDir);
  const skillsDir = path.join(local, 'skills');
  return {
    prompts: await loadMarkdown(targetDir, path.join(local, 'prompts')),
    skills: await load(targetDir, (await names(targetDir, skillsDir)).map((name) => path.join(skillsDir, name, 'SKILL.md'))),
    personas: await loadMarkdown(targetDir, path.join(local, 'personas')),
  };
}

export function layerPrompts(central: GuidanceFile[], local: GuidanceFile[], mode: 'merge' | 'replace'): GuidanceFile[] {
  return mode === 'replace' && local.length > 0 ? local : [...central, ...local];
}
