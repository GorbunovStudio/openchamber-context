import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { MessageKind, SessionUsage, ToolCall, Turn } from './breakdown.ts';
import { CLAUDE_AGENT_PROVIDER, claudeAgentWindow } from './claude-agent.ts';
import { openCodeCompaction } from './compaction.ts';
import type { Size } from './estimate.ts';
import { catalogLimit, runtimeLimit } from './model-limits.ts';
import { emptyUsedNames, recordCall } from './used-names.ts';

export const DATABASE_PATH = join(homedir(), '.local/share/opencode/opencode.db');

type Database = import('node:sqlite').DatabaseSync;
type MessageTokens = { input?: number; output?: number; cache?: { read?: number; write?: number } };
type ToolState = {
  status?: string;
  input?: unknown;
  content?: { type?: string; text?: string }[];
  error?: { message?: string };
  metadata?: { toolCalls?: { tool?: string; input?: unknown }[] };
};
type Content = { type?: string; text?: string; name?: string; state?: ToolState };
type MessageData = {
  time?: { created?: number; completed?: number };
  model?: { id?: string; providerID?: string };
  tokens?: MessageTokens;
  content?: Content[];
  text?: string;
  /** Skills the user invoked: their text is sent with the message. */
  skills?: { id?: string; name?: string; text?: string }[];
  files?: { mime?: string; data?: string }[];
  status?: string;
  summary?: string;
  /** `keepID` is the first message a compaction keeps beside its summary. */
  metadata?: { keepID?: string };
};
type Message = { id: string; type: string; data: MessageData };
type ModelRef = { providerID: string; modelID: string };

/** A session as the database tells it; the model's limits and the settings come from elsewhere. */
type StoredSession = Omit<SessionUsage, 'catalogLimit' | 'inputLimit' | 'limitSource' | 'limitPending' | 'compaction'> & {
  modelRef: ModelRef | null;
  directory: string | null;
};

/** node:sqlite is missing: Node older than 22.5. */
export class OpenCodeUnavailableError extends Error {}

/** node:sqlite ships with Node 22.5+; an older runtime gets a note instead of a crash. */
export async function openDatabase(): Promise<Database | null> {
  if (!existsSync(DATABASE_PATH)) return null;
  const sqlite = await import('node:sqlite').catch(() => {
    throw new OpenCodeUnavailableError('node:sqlite needs Node 22.5 or newer');
  });
  return new sqlite.DatabaseSync(DATABASE_PATH, { readOnly: true });
}

/** Reads an OpenCode session, read-only. Returns null when the database does not know it. */
export async function readOpenCodeSession(sessionId: string): Promise<SessionUsage | null> {
  const db = await openDatabase();
  if (!db) return null;
  try {
    const stored = readStoredSession(db, sessionId);
    if (!stored) return null;
    const { modelRef, directory, ...session } = stored;
    // Awaited here: the limits are read from the database, which closes below.
    return { ...session, ...(await usageLimits(db, modelRef, directory)), compaction: openCodeCompaction(directory) };
  } finally {
    db.close();
  }
}

/** Only what a session processed, for the subagents: their limits are not shown. */
export async function readOpenCodeTurns(sessionId: string): Promise<Pick<SessionUsage, 'model' | 'turns'> | null> {
  const db = await openDatabase();
  if (!db) return null;
  try {
    return readStoredSession(db, sessionId);
  } finally {
    db.close();
  }
}

/** The current format (`session_message`) first, then the one OpenCode wrote before 2.x (`message` and `part`). */
export function readStoredSession(db: Database, sessionId: string): StoredSession | null {
  return readCurrent(db, sessionId) ?? (hasTable(db, 'message') ? readLegacy(db, sessionId) : null);
}

const hasTable = (db: Database, name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

function readCurrent(db: Database, sessionId: string): StoredSession | null {
  const messages = readMessages(db, sessionId);
  if (messages.length === 0) return null;

  const turns: Turn[] = [];
  const used = emptyUsedNames();
  let firstCall = -1;
  let lastCall = -1;
  let compaction = -1;
  for (const [index, { type, data }] of messages.entries()) {
    if (type === 'compaction' && data.status === 'completed') compaction = index;
    for (const skill of data.skills ?? []) for (const name of [skill.id, skill.name]) if (name) used.skills.add(name);
    if (type !== 'assistant') continue;
    for (const { type: kind, name, state } of data.content ?? []) {
      if (kind !== 'tool') continue;
      recordCall(used, name ?? 'tool', toInput(state?.input), scriptCalls(state)?.map(({ tool }) => tool));
    }
    const turn = data.tokens ? toTurn(data.tokens) : null;
    if (!turn || turn.context === 0) continue;
    turns.push(turn);
    if (firstCall < 0) firstCall = index;
    lastCall = index;
  }

  // What the last call was sent: everything before it, from the last compaction on.
  const sent = emptyContents();
  const start = messages.findLastIndex(({ type, data }, index) => index < lastCall && type === 'compaction' && data.status === 'completed');
  if (start >= 0) {
    const { summary, metadata } = messages[start]!.data;
    sent.messageChars.text += summary?.length ?? 0;
    const kept = messages.findIndex(({ id }) => id === metadata?.keepID);
    if (kept >= 0) for (const message of messages.slice(kept, start)) addMessage(sent, message, true);
  }
  for (const message of messages.slice(start + 1, Math.max(0, lastCall))) addMessage(sent, message, false);

  const beforeFirstCall = emptyContents();
  for (const message of messages.slice(0, Math.max(0, firstCall))) addMessage(beforeFirstCall, message, false);

  const last = messages[lastCall]?.data;
  const modelRef = last?.model?.id && last.model.providerID ? { providerID: last.model.providerID, modelID: last.model.id } : null;
  return {
    source: 'opencode',
    model: modelRef ? `${modelRef.providerID}/${modelRef.modelID}` : null,
    modelRef,
    directory: sessionDirectory(db, sessionId),
    turns,
    compactedSinceLastTurn: compaction > lastCall,
    firstCallMessages: sizeOf(beforeFirstCall),
    toolCalls: sent.toolCalls,
    used,
    messageChars: sent.messageChars,
    lastTurnAt: last?.time?.completed ?? last?.time?.created ?? null,
    cacheTtlMs: null,
  };
}

/** Messages in order, each with its content: stored apart in `session_part`, or inline before OpenCode split it. */
function readMessages(db: Database, sessionId: string): Message[] {
  const parts = new Map<string, Content[]>();
  if (hasTable(db, 'session_part')) {
    const rows = db
      .prepare('SELECT message_id, type, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal')
      .all(sessionId) as { message_id: string; type: string; data: string }[];
    for (const row of rows) {
      const list = parts.get(row.message_id) ?? [];
      list.push({ ...(JSON.parse(row.data) as Content), type: row.type });
      parts.set(row.message_id, list);
    }
  }
  const rows = db.prepare('SELECT id, type, data FROM session_message WHERE session_id = ? ORDER BY seq').all(sessionId) as {
    id: string;
    type: string;
    data: string;
  }[];
  return rows.map(({ id, type, data: raw }) => {
    const data = JSON.parse(raw) as MessageData;
    // A message can have both: OpenCode reads its parts, then what is still inline.
    return { id, type, data: { ...data, content: [...(parts.get(id) ?? []), ...(data.content ?? [])] } };
  });
}

type Contents = { toolCalls: ToolCall[]; messageChars: Record<MessageKind, number>; userImages: number };

const emptyContents = (): Contents => ({ toolCalls: [], messageChars: emptyMessageChars(), userImages: 0 });

/** OpenCode cuts the tool outputs it keeps beside a summary to this many characters. */
const KEPT_OUTPUT_CHARS = 1250;

/**
 * Adds what a message puts in the context. `kept` is for the ones OpenCode keeps beside a summary, rewritten as
 * text: outputs cut, files named only, reasoning and instruction updates left out.
 */
function addMessage(contents: Contents, { type, data }: Message, kept: boolean) {
  const { toolCalls, messageChars } = contents;
  if (type === 'user') {
    messageChars.user += (data.text?.length ?? 0) + textChars(data.skills);
    if (kept) return;
    for (const { mime, data: base64 } of data.files ?? []) {
      if (mime === 'text/plain' || mime === 'application/x-directory') messageChars.user += Math.floor(((base64?.length ?? 0) * 3) / 4);
      else contents.userImages += 1;
    }
  } else if (type === 'synthetic' || (type === 'system' && !kept)) {
    messageChars.notices += data.text?.length ?? 0;
  } else if (type === 'assistant') {
    for (const part of data.content ?? []) {
      if (part.type === 'text') messageChars.text += part.text?.length ?? 0;
      else if (part.type === 'reasoning' && !kept) messageChars.reasoning += part.text?.length ?? 0;
      else if (part.type === 'tool') {
        const input = toInput(part.state?.input);
        messageChars.toolCalls += JSON.stringify(input).length;
        const output = part.state?.content ?? [];
        const chars = textChars(output) + (part.state?.error?.message?.length ?? 0);
        const reached = scriptCalls(part.state);
        toolCalls.push({
          tool: part.name ?? 'tool',
          input,
          ...(reached ? { reached } : {}),
          output: kept ? { chars: Math.min(chars, KEPT_OUTPUT_CHARS), images: 0 } : { chars, images: output.filter((item) => item.type === 'file').length },
        });
      }
    }
  }
}

/** What a Code Mode script called, once it finished: until then the record is partial. */
function scriptCalls(state: ToolState | undefined): ToolCall['reached'] {
  if (state?.status !== 'completed' && state?.status !== 'error') return undefined;
  return state.metadata?.toolCalls?.map(({ tool, input }) => ({ tool: tool ?? 'tool', input: toInput(input) }));
}

const textChars = (items: { text?: string }[] | undefined) => (items ?? []).reduce((total, { text }) => total + (text?.length ?? 0), 0);

function sizeOf({ toolCalls, messageChars, userImages }: Contents): Size {
  return {
    chars: [...Object.values(messageChars), ...toolCalls.map(({ output }) => output.chars)].reduce((total, chars) => total + chars, 0),
    images: toolCalls.reduce((total, { output }) => total + output.images, userImages),
  };
}

const toInput = (input: unknown): Record<string, unknown> => (input && typeof input === 'object' ? (input as Record<string, unknown>) : {});

type LegacyRow = { id: string; role: string | null; tokens: string | null; modelID: string | null; providerID: string | null; completed: number | null };

function readLegacy(db: Database, sessionId: string): StoredSession | null {
  const rows = db
    .prepare(
      `SELECT id,
              json_extract(data, '$.role') AS role,
              json_extract(data, '$.tokens') AS tokens,
              json_extract(data, '$.modelID') AS modelID,
              json_extract(data, '$.providerID') AS providerID,
              json_extract(data, '$.time.completed') AS completed
         FROM message WHERE session_id = ? ORDER BY time_created, id`,
    )
    .all(sessionId) as LegacyRow[];
  if (rows.length === 0) return null;

  const turns: Turn[] = [];
  let last: LegacyRow | null = null;
  for (const row of rows) {
    if (row.role !== 'assistant' || !row.tokens) continue;
    const turn = toTurn(JSON.parse(row.tokens) as MessageTokens);
    if (turn.context === 0) continue;
    turns.push(turn);
    last = row;
  }

  const firstUser = rows.find((row) => row.role === 'user');
  const firstCallChars = firstUser
    ? ((db
        .prepare(`SELECT coalesce(sum(length(json_extract(data, '$.text'))), 0) AS chars
                    FROM part WHERE message_id = ? AND json_extract(data, '$.type') = 'text'`)
        .get(firstUser.id) as { chars: number } | undefined)?.chars ?? 0)
    : 0;

  const toolRows = db
    .prepare(
      `SELECT json_extract(data, '$.tool') AS tool, json_extract(data, '$.state.input') AS input,
              coalesce(length(json_extract(data, '$.state.output')), 0) AS chars,
              json_extract(data, '$.state.time.compacted') AS compacted
         FROM part WHERE session_id = ? AND json_extract(data, '$.type') = 'tool'`,
    )
    .all(sessionId) as { tool: string | null; input: string | null; chars: number; compacted: number | null }[];
  const toolCalls: ToolCall[] = [];
  const used = emptyUsedNames();
  for (const row of toolRows) {
    const tool = row.tool ?? 'tool';
    const input = parseInput(row.input);
    recordCall(used, tool, input);
    // Outputs OpenCode pruned from the context carry a `compacted` time.
    if (row.compacted === null) toolCalls.push({ tool, input, output: { chars: row.chars, images: 0 } });
  }

  const kindRows = db
    .prepare(
      `SELECT json_extract(m.data, '$.role') AS role, json_extract(p.data, '$.type') AS type,
              coalesce(sum(CASE json_extract(p.data, '$.type')
                             WHEN 'tool' THEN length(json_extract(p.data, '$.state.input'))
                             ELSE length(json_extract(p.data, '$.text')) END), 0) AS chars
         FROM part p JOIN message m ON m.id = p.message_id
        WHERE p.session_id = ? AND json_extract(p.data, '$.type') IN ('text', 'reasoning', 'tool')
        GROUP BY role, type`,
    )
    .all(sessionId) as { role: string | null; type: string; chars: number }[];
  const messageChars = emptyMessageChars();
  for (const row of kindRows) {
    if (row.type === 'tool') messageChars.toolCalls += row.chars;
    else if (row.type === 'reasoning') messageChars.reasoning += row.chars;
    else messageChars[row.role === 'user' ? 'user' : 'text'] += row.chars;
  }

  return {
    source: 'opencode',
    model: last?.modelID ? `${last.providerID}/${last.modelID}` : null,
    modelRef: last?.modelID && last.providerID ? { providerID: last.providerID, modelID: last.modelID } : null,
    directory: sessionDirectory(db, sessionId),
    turns,
    compactedSinceLastTurn: false,
    firstCallMessages: { chars: firstCallChars, images: 0 },
    toolCalls,
    used,
    messageChars,
    lastTurnAt: last?.completed ?? null,
    cacheTtlMs: null,
  };
}

export const emptyMessageChars = (): Record<MessageKind, number> => ({ user: 0, notices: 0, text: 0, reasoning: 0, toolCalls: 0 });

function sessionDirectory(db: Database, sessionId: string): string | null {
  const row = db.prepare('SELECT directory FROM session_v2 WHERE id = ?').get(sessionId) as { directory: string | null } | undefined;
  return row?.directory ?? null;
}

function parseInput(raw: string | null): Record<string, unknown> {
  try {
    return toInput(raw ? JSON.parse(raw) : {});
  } catch {
    return {};
  }
}

function toTurn(tokens: MessageTokens): Turn {
  const cacheRead = tokens.cache?.read ?? 0;
  return {
    context: (tokens.input ?? 0) + cacheRead + (tokens.cache?.write ?? 0),
    output: tokens.output ?? 0,
    cacheRead,
  };
}

/**
 * The model's limits from the first source that knows it: the Claude provider's own catalog, the
 * running server, then the models.dev cache.
 */
async function usageLimits(
  db: Database,
  model: ModelRef | null,
  directory: string | null,
): Promise<Pick<SessionUsage, 'catalogLimit' | 'inputLimit' | 'limitSource' | 'limitPending'>> {
  if (!model) return { catalogLimit: null, inputLimit: null, limitSource: null, limitPending: false };
  const { providerID, modelID } = model;
  if (providerID === CLAUDE_AGENT_PROVIDER) {
    const window = claudeAgentWindow(db, modelID);
    return { catalogLimit: window, inputLimit: null, limitSource: window ? 'provider' : null, limitPending: false };
  }
  const { limit: served, pending } = await runtimeLimit(providerID, modelID, directory);
  const limit = served ?? catalogLimit(providerID, modelID);
  return {
    catalogLimit: limit?.context ?? limit?.input ?? null,
    inputLimit: limit?.input ?? null,
    limitSource: served ? 'server' : limit ? 'cache' : null,
    limitPending: pending,
  };
}
