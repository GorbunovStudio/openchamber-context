import type { PromptPartId } from './breakdown.ts';

/** What the whole session called, compactions included: a summary drops the outputs, not the fact that they were used. */
export type UsedNames = {
  skills: Set<string>;
  tools: Set<string>;
  /** First segment of every tool a Code Mode script reached. */
  namespaces: Set<string>;
};

export const emptyUsedNames = (): UsedNames => ({ skills: new Set(), tools: new Set(), namespaces: new Set() });

/** `tools.slack`, `tools?.slack`, `tools["exa-ai"]`, `tools?.['exa-ai']`. */
const SCRIPT_REACH = /\btools\s*(?:\??\.\s*([A-Za-z_$][\w$]*)|(?:\?\.)?\s*\[\s*(["'`])(.+?)\2\s*\])/g;

/** `scriptCalls` are the tool paths OpenCode recorded for a Code Mode script (`slack.slack_read_thread`). */
export function recordCall(used: UsedNames, tool: string, input: Record<string, unknown>, scriptCalls: string[] = []) {
  used.tools.add(tool);
  if (tool.toLowerCase() === 'skill') {
    for (const key of ['id', 'name', 'skill']) if (typeof input[key] === 'string') used.skills.add(input[key]);
  }
  for (const path of scriptCalls) used.namespaces.add(path.split('.')[0]!);
  // The record is missing while a script runs, so its text counts too.
  if (typeof input.code === 'string') {
    for (const match of input.code.matchAll(SCRIPT_REACH)) used.namespaces.add((match[1] ?? match[3])!);
  }
}

/** How tool names spell a server: `acme-crm.io` is called as `acme-crm_io`. */
const callName = (server: string) => server.replace(/[^a-zA-Z0-9_-]/g, '_');

export function isUsed(part: PromptPartId, key: string, used: UsedNames): boolean {
  if (part === 'skills') return used.skills.has(key);
  const name = callName(key);
  if (used.namespaces.has(key) || used.namespaces.has(name)) return true;
  // OpenCode names an MCP tool `<server>_<tool>`, Claude Code `mcp__<server>__<tool>`.
  return [...used.tools].some((tool) => tool === name || tool.startsWith(`${name}_`) || tool.startsWith(`mcp__${name}__`));
}
