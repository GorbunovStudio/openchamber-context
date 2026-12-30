import { bufferTokens } from './compaction.ts';
import type { CompactionSettings } from './compaction.ts';
import { describe } from './describe.ts';
import { estimateTokens, isClaude, tokenRatio } from './estimate.ts';
import type { Size } from './estimate.ts';
import { contextLimit } from './limits.ts';
import { compactionWindow } from './model-limits.ts';
import { isUsed } from './used-names.ts';
import type { UsedNames } from './used-names.ts';

export type Source = 'opencode' | 'claude-code';

/** One assistant call: what it sent as context, and what it wrote back. */
export type Turn = { context: number; output: number; cacheRead: number };

/**
 * A measured piece of the system prompt. `key` is what a call names it by (a skill id, an MCP server);
 * `fixed` marks text no call can name, such as the introduction of a catalog, and `single` a tool listed on its own.
 */
export type PromptPartId = 'agent' | 'instructions' | 'skills' | 'mcp' | 'codemode' | 'openchamber' | 'environment' | 'other';
export type PromptItem = { label: string; translate?: true; key: string; fixed?: true; single?: true; chars: number };
export type PromptPart = { id: PromptPartId; items: PromptItem[] };

/** What the conversation itself is made of, in characters. */
export type MessageKind = 'user' | 'notices' | 'text' | 'reasoning' | 'toolCalls';

/** One tool call still in the context. `input` is the raw arguments, to see what it touched; `reached` what a script called. */
export type ToolCall = { tool: string; input: Record<string, unknown>; reached?: { tool: string; input: Record<string, unknown> }[]; output: Size };

/** What a source read from disk for one session. */
export type SessionUsage = {
  source: Source;
  model: string | null;
  /** Window size from the source's model catalog, when it has one. */
  catalogLimit: number | null;
  /** What a request may fill of that window, when the source caps it below the window. */
  inputLimit: number | null;
  /** Who gave these limits: OpenCode's server, the Claude provider, or the public catalog, which ignores the user's config. */
  limitSource: 'server' | 'provider' | 'cache' | null;
  /** The server may still be loading its models: the limits can change within seconds. */
  limitPending: boolean;
  turns: Turn[];
  /** A compaction finished after the last counted call: `turns` still ends on the size from before it. */
  compactedSinceLastTurn: boolean;
  /** What the first counted call carried besides the system prompt. */
  firstCallMessages: Size;
  toolCalls: ToolCall[];
  used: UsedNames;
  messageChars: Record<MessageKind, number>;
  /** When the last answer finished, in ms. */
  lastTurnAt: number | null;
  /** How long the provider keeps the prompt cache, when the source says it. */
  cacheTtlMs: number | null;
  /** Free room the harness keeps before compacting, from its settings. */
  compaction: CompactionSettings;
};

export type CategoryId = 'system' | PromptPartId | 'tools' | 'messages' | 'free';
/**
 * `label` is a name to show as is (a skill, a tool), or with `translate` a key the page translates
 * (a message kind, an environment block). `calls` is set where a call can use the item: 0 means
 * it sits in the prompt for nothing.
 */
export type CategoryItem = { label: string; translate?: true; tokens: number; calls?: number };
export type Category = { id: CategoryId; tokens: number; items?: CategoryItem[] };

/** `detail` is what the call touched; empty for a prompt item, which the page names by its category. */
export type Contributor = { label: string; translate?: true; detail: string; category: CategoryId; tokens: number };

/** Why a session could not be read; the page words it. */
export type NotFoundReason = 'bad-request' | 'no-session' | 'no-data' | 'node-too-old' | 'database-unreadable' | 'transcript-unreadable' | 'failed';
export type Subagent = { id: string; title: string; agent: string | null; model: string | null; processed: number; context: number };

export type ContextReport =
  | {
      status: 'ok';
      source: Source;
      model: string | null;
      limit: number;
      /** No reliable source gave the window: `limit` is what the model id tells, the default, or a figure still to confirm. */
      limitEstimated: boolean;
      total: number;
      output: number;
      cacheRead: number;
      categories: Category[];
      history: number[];
      /** The limits may change within seconds: worth asking again. */
      limitPending: boolean;
      /**
       * `threshold` is where compaction starts or, with `auto` off, what a request may fill. `inputLimit` is what a
       * request may fill, `buffer` the window left above `threshold`. `near`: the next call may reach it.
       */
      compaction: { auto: boolean; threshold: number; inputLimit: number; buffer: number; growth: number | null; near: boolean };
      cache: { lastTurnAt: number | null; ttlMs: number; ttlKnown: boolean };
      compactionEstimated: boolean;
      /** What the estimated sizes divide by. */
      charsPerToken: number;
      contributors: Contributor[];
      unused: { category: CategoryId; label: string; tokens: number }[];
      subagents: Subagent[];
    }
  | { status: 'no-turn'; source: Source }
  | { status: 'compacted'; source: Source }
  | { status: 'not-found'; reason: NotFoundReason };

const HISTORY_POINTS = 40;
const TOP_CONTRIBUTORS = 5;
/** Growth is averaged over the last calls: the start of a session says little about now. */
const GROWTH_WINDOW = 10;
/** Used when the source does not say how long the provider keeps the prompt cache. */
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
/** Measured on 2026-12-30: 235 of 239 Claude calls made after 5 to 60 idle minutes hit the cache, none of 41 after that. */
const OPENCODE_CLAUDE_CACHE_TTL_MS = 60 * 60_000;

const MESSAGE_KINDS: MessageKind[] = ['user', 'notices', 'text', 'reasoning', 'toolCalls'];

/** Same order as Claude Code's /context: what the prompt carries, then the conversation. */
const PART_ORDER: PromptPartId[] = ['agent', 'instructions', 'skills', 'mcp', 'codemode', 'openchamber', 'environment', 'other'];

/** Parts whose items a call names, so an item no call names is loaded for nothing. */
const USABLE_PARTS: PromptPartId[] = ['skills', 'mcp', 'codemode'];

/** `size` is in any unit, the same for every entry of a list. */
type Entry = { label: string; translate?: true; size: number; calls?: number };

/** What OpenChamber says of the session: its model, and the window of the model that answered last. */
export type HostSession = { model: string | null; limit: number | null };

export function buildReport(usage: SessionUsage, promptParts: PromptPart[], subagents: Subagent[], host: HostSession): ContextReport {
  if (usage.compactedSinceLastTurn) {
    return { status: 'compacted', source: usage.source };
  }
  const [first] = usage.turns;
  const last = usage.turns.at(-1);
  if (!first || !last) {
    return { status: 'no-turn', source: usage.source };
  }

  const model = usage.model ?? host.model;
  const claude = usage.source === 'claude-code' || isClaude(model);
  const ratio = tokenRatio(claude);
  const { tokens: limit, estimated: limitEstimated } = contextLimit(usage, model, host.limit);
  const total = last.context;
  // The first call carries the whole system prompt and the first messages, nothing else.
  const systemUsed = clamp(first.context - estimateTokens(usage.firstCallMessages, ratio), total);
  const charsToTokens = (chars: number) => estimateTokens({ chars, images: 0 }, ratio);
  // Estimates can add up to more than was measured: all of them then shrink alike, so none hides another.
  const promptChars = promptParts.flatMap((part) => part.items).reduce((chars, item) => chars + item.chars, 0);
  const promptScale = fit(charsToTokens(promptChars), systemUsed);
  let prompt = systemUsed;

  const parts: Category[] = [];
  for (const id of PART_ORDER) {
    const part = promptParts.find((candidate) => candidate.id === id);
    if (!part) continue;
    const entries: Entry[] = part.items.map(({ label, translate, key, fixed, single, chars }) => ({
      label,
      ...(translate ? { translate } : {}),
      size: chars,
      ...(USABLE_PARTS.includes(id) && !fixed ? { calls: isUsed(id, { key, single }, usage.used) ? 1 : 0 } : {}),
    }));
    const tokens = clamp(Math.round(charsToTokens(sum(entries)) * promptScale), prompt);
    if (tokens === 0) continue;
    parts.push({ id, tokens, items: split(tokens, entries, USABLE_PARTS.includes(id)) });
    prompt -= tokens;
  }

  const toolsByName = new Map<string, number>();
  for (const call of usage.toolCalls) toolsByName.set(call.tool, (toolsByName.get(call.tool) ?? 0) + estimateTokens(call.output, ratio));
  const toolEntries = [...toolsByName].map(([label, size]) => ({ label, size }));
  const messageEntries: Entry[] = MESSAGE_KINDS.map((kind) => ({ label: kind, translate: true, size: usage.messageChars[kind] }));
  const conversation = total - systemUsed;
  const toolScale = fit(sum(toolEntries) + charsToTokens(sum(messageEntries)), conversation);
  const tools = clamp(Math.round(sum(toolEntries) * toolScale), conversation);
  const messages = conversation - tools;

  const unused = parts.flatMap((part) =>
    (part.items ?? []).filter((item) => item.calls === 0).map((item) => ({ category: part.id, label: item.label, tokens: item.tokens })),
  );

  // The largest single things in the context: one tool output, one prompt item.
  const contributors: Contributor[] = [
    ...usage.toolCalls.map((call) => ({ label: call.tool, detail: describe(call), category: 'tools' as const, tokens: Math.round(estimateTokens(call.output, ratio) * toolScale) })),
    ...parts.flatMap((part) =>
      (part.items ?? []).map((item) => ({ label: item.label, ...(item.translate ? { translate: item.translate } : {}), detail: '', category: part.id, tokens: item.tokens })),
    ),
  ]
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, TOP_CONTRIBUTORS);

  const window = compactionWindow({ context: limit, input: usage.inputLimit }) ?? limit;
  const { rule, auto } = usage.compaction;
  const threshold = auto ? window - bufferTokens(rule, window) : window;
  const growth = averageGrowth(usage.turns);
  // OpenCode counts the reply and what follows it too, so compaction can come before the last measured total reaches the threshold.
  const near = auto && total + Math.max(last.output, growth ?? 0) >= threshold;
  const limitsGiven = usage.limitSource === 'server' || usage.limitSource === 'provider';

  return {
    status: 'ok',
    source: usage.source,
    model,
    limit,
    limitEstimated,
    limitPending: usage.limitPending,
    total,
    output: last.output,
    cacheRead: last.cacheRead,
    categories: [
      // What is left of the first call once the measured parts are out: the harness's own prompt and tool schemas.
      { id: 'system', tokens: prompt },
      ...parts,
      { id: 'tools', tokens: tools, items: split(tools, toolEntries) },
      { id: 'messages', tokens: messages, items: split(messages, messageEntries) },
      { id: 'free', tokens: Math.max(0, threshold - total) },
    ],
    history: usage.turns.slice(-HISTORY_POINTS).map((turn) => turn.context),
    compaction: { auto, threshold, inputLimit: window, buffer: limit - threshold, growth, near },
    cache: { lastTurnAt: usage.lastTurnAt, ttlMs: usage.cacheTtlMs ?? (claude && usage.source === 'opencode' ? OPENCODE_CLAUDE_CACHE_TTL_MS : DEFAULT_CACHE_TTL_MS), ttlKnown: usage.cacheTtlMs !== null },
    compactionEstimated: usage.source === 'claude-code' || limitEstimated || usage.limitPending || !limitsGiven,
    charsPerToken: ratio.charsPerToken,
    contributors,
    unused,
    subagents,
  };
}

/** Mean growth per model call over the last calls, ignoring the drops a compaction makes. */
function averageGrowth(turns: Turn[]): number | null {
  const recent = turns.slice(-(GROWTH_WINDOW + 1));
  const deltas = recent.slice(1).map((turn, index) => turn.context - recent[index]!.context).filter((delta) => delta > 0);
  if (deltas.length === 0) return null;
  return Math.round(deltas.reduce((total, delta) => total + delta, 0) / deltas.length);
}

const sum = (entries: Entry[]) => entries.reduce((total, entry) => total + entry.size, 0);

/** Shares a category's tokens among its items by their size, largest first. */
function split(tokens: number, entries: Entry[], keepSingle = false): CategoryItem[] {
  const whole = sum(entries);
  if (whole === 0 || (entries.length < 2 && !keepSingle)) return [];
  return entries
    .map(({ label, translate, size, calls }) => ({
      label,
      ...(translate ? { translate } : {}),
      tokens: Math.round((tokens * size) / whole),
      ...(calls === undefined ? {} : { calls }),
    }))
    .filter((item) => item.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);
}

/** What to multiply an estimate by so that it stays within what was measured. */
const fit = (estimate: number, measured: number) => (estimate > measured ? measured / estimate : 1);
const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max));
