import type { PromptItem, PromptPartId } from './breakdown.ts';

/** What the whole session called, compactions included: a summary drops the outputs, not the fact that they were used. */
export type UsedNames = {
  skills: Set<string>;
  tools: Set<string>;
  /** First segment of every tool a Code Mode script reached. */
  namespaces: Set<string>;
};

export const emptyUsedNames = (): UsedNames => ({ skills: new Set(), tools: new Set(), namespaces: new Set() });

/** `tools.slack`, `tools?.slack`, `tools["exa-ai"]`, `tools?.['exa-ai']`. */
export const SCRIPT_REACH = /\btools\s*(?:\??\.\s*([A-Za-z_$][\w$]*)|(?:\?\.)?\s*\[\s*(["'`])(.+?)\2\s*\])/g;

/**
 * `scriptCalls` are the tool paths OpenCode recorded for a finished Code Mode script (`slack.slack_read_thread`).
 * Without a record, the names the script's text mentions stand in.
 */
export function recordCall(used: UsedNames, tool: string, input: Record<string, unknown>, scriptCalls?: string[]) {
  used.tools.add(tool);
  if (tool.toLowerCase() === 'skill') {
    for (const key of ['id', 'name', 'skill']) if (typeof input[key] === 'string') used.skills.add(input[key]);
  }
  if (scriptCalls) {
    for (const path of scriptCalls) used.namespaces.add(path.split('.')[0]!);
  } else if (typeof input.code === 'string') {
    for (const match of input.code.matchAll(SCRIPT_REACH)) used.namespaces.add((match[1] ?? match[3])!);
  }
}

/** How tool names spell a server: `acme-crm.io` is called as `acme-crm_io`. */
const callName = (server: string) => server.replace(/[^a-zA-Z0-9_-]/g, '_');

/** `single` is a tool of its own, so a direct tool whose name starts the same is another one. */
export function isUsed(part: PromptPartId, { key, single }: Pick<PromptItem, 'key' | 'single'>, used: UsedNames): boolean {
  if (part === 'skills') return used.skills.has(key);
  const name = callName(key);
  if (used.namespaces.has(key) || used.namespaces.has(name)) return true;
  if (single) return used.tools.has(name);
  // OpenCode names an MCP tool `<server>_<tool>`, Claude Code `mcp__<server>__<tool>`.
  return [...used.tools].some((tool) => tool === name || tool.startsWith(`${name}_`) || tool.startsWith(`mcp__${name}__`));
}
