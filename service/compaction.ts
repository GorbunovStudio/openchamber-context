import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** The free room kept before automatic compaction: a share of the window, or a token count. */
export type CompactionRule = { share: number; min: number } | { tokens: number };

/** `auto` is false when only the user compacts: nothing then happens at the threshold. */
export type CompactionSettings = { rule: CompactionRule; auto: boolean };

/** OpenCode's default (https://opencode.ai/docs/compaction/): 15 % of the window, at least 16k. */
const OPENCODE_DEFAULT: CompactionRule = { share: 0.15, min: 16_000 };

/**
 * Claude Code shows a 33k "Autocompact buffer" in /context; the user saw it on a 1M window on
 * 2026-11-09. Not documented, so the page calls it an estimate.
 */
export const CLAUDE_CODE_COMPACTION: CompactionSettings = { rule: { tokens: 33_000 }, auto: true };

export function bufferTokens(rule: CompactionRule, limit: number): number {
  if ('tokens' in rule) return rule.tokens < limit ? rule.tokens : bufferTokens(OPENCODE_DEFAULT, limit);
  return Math.max(Math.round(limit * rule.share), rule.min);
}

/**
 * `compaction.buffer` and `compaction.auto` from OpenCode's config files, the closest one winning: global, then the
 * `opencode.json(c)` of the project and the folders above it, then their `.opencode/` folders. Without one, the default.
 */
export function openCodeCompaction(directory: string | null): CompactionSettings {
  const above = directory ? foldersDownTo(directory) : [];
  const folders = [join(homedir(), '.config/opencode'), ...above, ...above.map((folder) => join(folder, '.opencode'))];
  const settings: CompactionSettings = { rule: OPENCODE_DEFAULT, auto: true };
  for (const folder of folders) {
    for (const name of ['opencode.json', 'opencode.jsonc']) Object.assign(settings, readSettings(join(folder, name)));
  }
  return settings;
}

/** `/a/b` gives `/`, `/a`, `/a/b`. */
function foldersDownTo(directory: string): string[] {
  const parent = dirname(directory);
  return parent === directory ? [directory] : [...foldersDownTo(parent), directory];
}

function readSettings(file: string): Partial<CompactionSettings> {
  if (!existsSync(file)) return {};
  try {
    const { compaction } = parseJsonc(readFileSync(file, 'utf8')) as { compaction?: { auto?: unknown; buffer?: unknown; reserved?: unknown } };
    const rule = toRule(compaction?.buffer ?? compaction?.reserved);
    return { ...(rule ? { rule } : {}), ...(typeof compaction?.auto === 'boolean' ? { auto: compaction.auto } : {}) };
  } catch {
    return {};
  }
}

function toRule(value: unknown): CompactionRule | null {
  if (typeof value === 'number' && value > 0) return { tokens: value };
  if (typeof value === 'string' && /^\d+(\.\d+)?%$/.test(value)) return { share: Number.parseFloat(value) / 100, min: 0 };
  return null;
}

/** Drops comments, then trailing commas; strings are matched first so a URL or a glob in one stays whole. */
function parseJsonc(text: string): unknown {
  const bare = text.replace(/("(?:\\.|[^"\\])*")|\/\/.*|\/\*[\s\S]*?\*\//g, (_, string?: string) => string ?? '');
  return JSON.parse(bare.replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, string?: string) => string ?? '')) as unknown;
}
