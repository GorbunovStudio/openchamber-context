import type { ToolCall } from './breakdown.ts';

const MAX_CHARS = 200;
const TARGET_KEYS = ['filePath', 'file_path', 'path', 'url', 'query', 'name', 'id', 'description'];

/** What a call touched, in a few words: a path, what a command is for, the tools a script reached. */
export function describe({ input, reached }: Pick<ToolCall, 'input' | 'reached'>): string {
  // The same tool often runs several times in a script: each target once.
  const text = reached?.length ? [...new Set(reached.map((call) => `${call.tool} ${target(call.input)}`.trim()))].join(', ') : target(input);
  return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS - 1)}…` : text;
}

function target(input: Record<string, unknown>): string {
  const text = (key: string) => (typeof input[key] === 'string' ? input[key].trim() : '');
  if (text('command')) return firstLine(text('description') || text('command'));
  if (text('code')) return firstLine(text('code'));
  if (text('pattern')) return [text('pattern'), text('path')].filter(Boolean).join(' · ');
  const key = TARGET_KEYS.find(text) ?? Object.keys(input).find(text);
  if (!key) return '';
  // Sections of one file are read apart.
  return typeof input.offset === 'number' ? `${firstLine(text(key))}:${input.offset}` : firstLine(text(key));
}

const firstLine = (text: string) => text.split('\n')[0]!;
