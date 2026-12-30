// service/main.ts
import http from "node:http";

// service/compaction.ts
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
var OPENCODE_DEFAULT = { share: 0.15, min: 16000 };
var CLAUDE_CODE_COMPACTION = { rule: { tokens: 33000 }, auto: true };
function bufferTokens(rule, limit) {
  if ("tokens" in rule)
    return rule.tokens < limit ? rule.tokens : bufferTokens(OPENCODE_DEFAULT, limit);
  return Math.max(Math.round(limit * rule.share), rule.min);
}
function openCodeCompaction(directory) {
  const above = directory ? foldersDownTo(directory) : [];
  const folders = [join(homedir(), ".config/opencode"), ...above, ...above.map((folder) => join(folder, ".opencode"))];
  const settings = { rule: OPENCODE_DEFAULT, auto: true };
  for (const folder of folders) {
    for (const name of ["opencode.json", "opencode.jsonc"])
      Object.assign(settings, readSettings(join(folder, name)));
  }
  return settings;
}
function foldersDownTo(directory) {
  const parent = dirname(directory);
  return parent === directory ? [directory] : [...foldersDownTo(parent), directory];
}
function readSettings(file) {
  if (!existsSync(file))
    return {};
  try {
    const { compaction } = parseJsonc(readFileSync(file, "utf8"));
    const rule = toRule(compaction?.buffer ?? compaction?.reserved);
    return { ...rule ? { rule } : {}, ...typeof compaction?.auto === "boolean" ? { auto: compaction.auto } : {} };
  } catch {
    return {};
  }
}
function toRule(value) {
  if (typeof value === "number" && value > 0)
    return { tokens: value };
  if (typeof value === "string" && /^\d+(\.\d+)?%$/.test(value))
    return { share: Number.parseFloat(value) / 100, min: 0 };
  return null;
}
function parseJsonc(text) {
  const bare = text.replace(/("(?:\\.|[^"\\])*")|\/\/.*|\/\*[\s\S]*?\*\//g, (_, string) => string ?? "");
  return JSON.parse(bare.replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, string) => string ?? ""));
}

// service/used-names.ts
var emptyUsedNames = () => ({ skills: new Set, tools: new Set, namespaces: new Set });
var SCRIPT_REACH = /\btools\s*(?:\??\.\s*([A-Za-z_$][\w$]*)|(?:\?\.)?\s*\[\s*(["'`])(.+?)\2\s*\])/g;
function recordCall(used, tool, input, scriptCalls) {
  used.tools.add(tool);
  if (tool.toLowerCase() === "skill") {
    for (const key of ["id", "name", "skill"])
      if (typeof input[key] === "string")
        used.skills.add(input[key]);
  }
  if (scriptCalls) {
    for (const path of scriptCalls)
      used.namespaces.add(path.split(".")[0]);
  } else if (typeof input.code === "string") {
    for (const match of input.code.matchAll(SCRIPT_REACH))
      used.namespaces.add(match[1] ?? match[3]);
  }
}
var callName = (server) => server.replace(/[^a-zA-Z0-9_-]/g, "_");
function isUsed(part, { key, single }, used) {
  if (part === "skills")
    return used.skills.has(key);
  const name = callName(key);
  if (used.namespaces.has(key) || used.namespaces.has(name))
    return true;
  if (single)
    return used.tools.has(name);
  return [...used.tools].some((tool) => tool === name || tool.startsWith(`${name}_`) || tool.startsWith(`mcp__${name}__`));
}

// service/describe.ts
var MAX_CHARS = 200;
var TARGET_KEYS = ["filePath", "file_path", "path", "url", "query", "name", "id", "description"];
var SETUP_LINE = /^(?:#|(?:cd|set|export)\s|\w+=\S*$)/;
var LEADING_CD = /^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&]+)\s*(?:&&|;)\s*/;
function describe({ input, reached }) {
  const text = reached?.length ? [...new Set(reached.map((call) => `${call.tool} ${target(call.input)}`.trim()))].join(", ") : target(input);
  return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS - 1)}…` : text;
}
function target(input) {
  const text = (key) => typeof input[key] === "string" ? input[key].trim() : "";
  if (text("command"))
    return firstLine(text("description")) || commandLine(text("command"));
  if (text("code"))
    return scriptLine(text("code"));
  if (text("pattern"))
    return [text("pattern"), text("path")].filter(Boolean).join(" · ");
  const key = TARGET_KEYS.find(text) ?? Object.keys(input).find(text);
  if (!key)
    return "";
  return typeof input.offset === "number" ? `${firstLine(text(key))}:${input.offset}` : firstLine(text(key));
}
var firstLine = (text) => text.split(`
`)[0];
var linesOf = (text) => text.split(`
`).map((line) => line.trim()).filter(Boolean);
function commandLine(command) {
  const lines = linesOf(command).map((line) => line.replace(LEADING_CD, ""));
  return lines.find((line) => !SETUP_LINE.test(line)) ?? lines[0];
}
function scriptLine(code) {
  const lines = linesOf(code);
  return lines.find((line) => line.search(SCRIPT_REACH) >= 0) ?? lines[0];
}

// service/estimate.ts
var CLAUDE_RATIO = { charsPerToken: 2.5, tokensPerImage: 1500 };
var DEFAULT_RATIO = { charsPerToken: 4, tokensPerImage: 750 };
var isClaude = (model) => /claude/i.test(model ?? "");
var tokenRatio = (claude) => claude ? CLAUDE_RATIO : DEFAULT_RATIO;
var estimateTokens = ({ chars, images }, ratio) => Math.ceil(chars / ratio.charsPerToken) + images * ratio.tokensPerImage;

// service/limits.ts
var DEFAULT_LIMIT = 200000;
var ONE_MILLION = 1e6;
var KNOWN_LIMITS = {
  "claude-opus-5-5": ONE_MILLION,
  "claude-fable-5-2": ONE_MILLION,
  "claude-fable-5-1": ONE_MILLION,
  "claude-sonnet-5-5": ONE_MILLION,
  "claude-haiku-5-5": ONE_MILLION,
  "claude-sonnet-5": ONE_MILLION,
  "claude-opus-4-8": ONE_MILLION,
  "claude-opus-4-7": ONE_MILLION
};
function contextLimit(usage, model, hostLimit) {
  const { catalogLimit, limitSource, limitPending } = usage;
  if (hostLimit && (usage.source === "opencode" || !catalogLimit)) {
    return { tokens: hostLimit, estimated: limitSource === "server" && catalogLimit !== hostLimit };
  }
  if (catalogLimit)
    return { tokens: catalogLimit, estimated: limitSource === "cache" || limitPending };
  return { tokens: fallbackLimit(model), estimated: true };
}
function fallbackLimit(model) {
  if (!model)
    return DEFAULT_LIMIT;
  const id = model.toLowerCase();
  if (id.includes("1m"))
    return ONE_MILLION;
  const bareId = id.slice(id.lastIndexOf("/") + 1);
  return KNOWN_LIMITS[bareId] ?? DEFAULT_LIMIT;
}

// service/model-limits.ts
import { readFileSync as readFileSync2 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join as join2 } from "node:path";
var SERVICE_PATH = join2(homedir2(), ".local/state/opencode/service.json");
var MODELS_CATALOG_PATH = join2(homedir2(), ".cache/opencode/models.json");
var SERVICE_USER = "opencode";
var REQUEST_TIMEOUT_MS = 2000;
var MODELS_TTL_MS = 60000;
var FAILURE_TTL_MS = 1e4;
var MISS_TTL_MS = 1e4;
var SETTLE_MS = 4000;
var DEFAULT_ACCESS = { servicePath: SERVICE_PATH, fetch: (...args) => fetch(...args), now: Date.now };
var positive = (value) => typeof value === "number" && value > 0 ? value : null;
function toModelLimit(raw) {
  const limit = { context: positive(raw?.context), input: positive(raw?.input) };
  return limit.context === null && limit.input === null ? null : limit;
}
function compactionWindow(limit) {
  const context = positive(limit.context);
  const input = positive(limit.input);
  if (context !== null && input !== null)
    return Math.min(input, context);
  return input ?? context;
}
function findModelLimit(response, providerID, modelID) {
  const models = response?.data;
  if (!Array.isArray(models))
    return null;
  const model = models.find((entry) => entry?.providerID === providerID && entry.id === modelID);
  return toModelLimit(model?.limit);
}
var runtimeReads = new Map;
var runtimeFailures = new Map;
async function runtimeLimit(providerID, modelID, directory, access = DEFAULT_ACCESS) {
  const key = JSON.stringify([directory, providerID, modelID]);
  const now = access.now();
  const known = runtimeReads.get(key);
  const recent = known && now - known.readAt < (known.limit ? MODELS_TTL_MS : MISS_TTL_MS) ? known : undefined;
  if (recent?.settled)
    return { limit: recent.limit, pending: false };
  const failedAt = runtimeFailures.get(key);
  if (failedAt !== undefined && now - failedAt < FAILURE_TTL_MS)
    return { limit: null, pending: false };
  try {
    const limit = findModelLimit(await fetchRuntimeModels(directory, access), providerID, modelID);
    const since = recent?.since ?? now;
    const settled = now - since >= SETTLE_MS || known?.settled === true && sameLimit(known.limit, limit);
    runtimeReads.set(key, { limit, since, readAt: now, settled });
    runtimeFailures.delete(key);
    return { limit, pending: !settled };
  } catch {
    runtimeFailures.set(key, now);
    return { limit: null, pending: false };
  }
}
var sameLimit = (a, b) => a?.context === b?.context && a?.input === b?.input;
async function fetchRuntimeModels(directory, access) {
  const service = JSON.parse(readFileSync2(access.servicePath, "utf8"));
  if (typeof service.url !== "string" || typeof service.password !== "string")
    throw new Error("incomplete service file");
  const query = directory ? `?location[directory]=${encodeURIComponent(directory)}` : "";
  const answer = await access.fetch(`${service.url}/api/model${query}`, {
    headers: { Authorization: `Basic ${Buffer.from(`${SERVICE_USER}:${service.password}`).toString("base64")}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (!answer.ok)
    throw new Error(`model list answered ${answer.status}`);
  return await answer.json();
}
var catalog = null;
function catalogLimit(providerID, modelID) {
  try {
    catalog ??= JSON.parse(readFileSync2(MODELS_CATALOG_PATH, "utf8"));
  } catch {
    return null;
  }
  return toModelLimit(catalog[providerID]?.models?.[modelID]?.limit);
}

// service/breakdown.ts
var HISTORY_POINTS = 40;
var TOP_CONTRIBUTORS = 5;
var GROWTH_WINDOW = 10;
var DEFAULT_CACHE_TTL_MS = 5 * 60000;
var OPENCODE_CLAUDE_CACHE_TTL_MS = 60 * 60000;
var MESSAGE_KINDS = ["user", "notices", "text", "reasoning", "toolCalls"];
var PART_ORDER = ["agent", "instructions", "skills", "mcp", "codemode", "openchamber", "environment", "other"];
var USABLE_PARTS = ["skills", "mcp", "codemode"];
function buildReport(usage, promptParts, subagents, host) {
  if (usage.compactedSinceLastTurn) {
    return { status: "compacted", source: usage.source };
  }
  const [first] = usage.turns;
  const last = usage.turns.at(-1);
  if (!first || !last) {
    return { status: "no-turn", source: usage.source };
  }
  const model = usage.model ?? host.model;
  const claude = usage.source === "claude-code" || isClaude(model);
  const ratio = tokenRatio(claude);
  const { tokens: limit, estimated: limitEstimated } = contextLimit(usage, model, host.limit);
  const total = last.context;
  const systemUsed = clamp(first.context - estimateTokens(usage.firstCallMessages, ratio), total);
  const charsToTokens = (chars) => estimateTokens({ chars, images: 0 }, ratio);
  const promptChars = promptParts.flatMap((part) => part.items).reduce((chars, item) => chars + item.chars, 0);
  const promptScale = fit(charsToTokens(promptChars), systemUsed);
  let prompt = systemUsed;
  const parts = [];
  for (const id of PART_ORDER) {
    const part = promptParts.find((candidate) => candidate.id === id);
    if (!part)
      continue;
    const entries = part.items.map(({ label, translate, key, fixed, single, chars }) => ({
      label,
      ...translate ? { translate } : {},
      size: chars,
      ...USABLE_PARTS.includes(id) && !fixed ? { calls: isUsed(id, { key, single }, usage.used) ? 1 : 0 } : {}
    }));
    const tokens = clamp(Math.round(charsToTokens(sum(entries)) * promptScale), prompt);
    if (tokens === 0)
      continue;
    parts.push({ id, tokens, items: split(tokens, entries, USABLE_PARTS.includes(id)) });
    prompt -= tokens;
  }
  const toolsByName = new Map;
  for (const call of usage.toolCalls)
    toolsByName.set(call.tool, (toolsByName.get(call.tool) ?? 0) + estimateTokens(call.output, ratio));
  const toolEntries = [...toolsByName].map(([label, size]) => ({ label, size }));
  const messageEntries = MESSAGE_KINDS.map((kind) => ({ label: kind, translate: true, size: usage.messageChars[kind] }));
  const conversation = total - systemUsed;
  const toolScale = fit(sum(toolEntries) + charsToTokens(sum(messageEntries)), conversation);
  const tools = clamp(Math.round(sum(toolEntries) * toolScale), conversation);
  const messages = conversation - tools;
  const unused = parts.flatMap((part) => (part.items ?? []).filter((item) => item.calls === 0).map((item) => ({ category: part.id, label: item.label, tokens: item.tokens })));
  const contributors = [
    ...usage.toolCalls.map((call) => ({ label: call.tool, detail: describe(call), category: "tools", tokens: Math.round(estimateTokens(call.output, ratio) * toolScale) })),
    ...parts.flatMap((part) => (part.items ?? []).map((item) => ({ label: item.label, ...item.translate ? { translate: item.translate } : {}, detail: "", category: part.id, tokens: item.tokens })))
  ].sort((a, b) => b.tokens - a.tokens).slice(0, TOP_CONTRIBUTORS);
  const window = compactionWindow({ context: limit, input: usage.inputLimit }) ?? limit;
  const { rule, auto } = usage.compaction;
  const threshold = auto ? window - bufferTokens(rule, window) : window;
  const growth = averageGrowth(usage.turns);
  const near = auto && total + Math.max(last.output, growth ?? 0) >= threshold;
  const limitsGiven = usage.limitSource === "server" || usage.limitSource === "provider";
  return {
    status: "ok",
    source: usage.source,
    model,
    limit,
    limitEstimated,
    limitPending: usage.limitPending,
    total,
    output: last.output,
    cacheRead: last.cacheRead,
    categories: [
      { id: "system", tokens: prompt },
      ...parts,
      { id: "tools", tokens: tools, items: split(tools, toolEntries) },
      { id: "messages", tokens: messages, items: split(messages, messageEntries) },
      { id: "free", tokens: Math.max(0, threshold - total) }
    ],
    history: usage.turns.slice(-HISTORY_POINTS).map((turn) => turn.context),
    compaction: { auto, threshold, inputLimit: window, buffer: limit - threshold, growth, near },
    cache: { lastTurnAt: usage.lastTurnAt, ttlMs: usage.cacheTtlMs ?? (claude && usage.source === "opencode" ? OPENCODE_CLAUDE_CACHE_TTL_MS : DEFAULT_CACHE_TTL_MS), ttlKnown: usage.cacheTtlMs !== null },
    compactionEstimated: usage.source === "claude-code" || limitEstimated || usage.limitPending || !limitsGiven,
    charsPerToken: ratio.charsPerToken,
    contributors,
    unused,
    subagents
  };
}
function averageGrowth(turns) {
  const recent = turns.slice(-(GROWTH_WINDOW + 1));
  const deltas = recent.slice(1).map((turn, index) => turn.context - recent[index].context).filter((delta) => delta > 0);
  if (deltas.length === 0)
    return null;
  return Math.round(deltas.reduce((total, delta) => total + delta, 0) / deltas.length);
}
var sum = (entries) => entries.reduce((total, entry) => total + entry.size, 0);
function split(tokens, entries, keepSingle = false) {
  const whole = sum(entries);
  if (whole === 0 || entries.length < 2 && !keepSingle)
    return [];
  return entries.map(({ label, translate, size, calls }) => ({
    label,
    ...translate ? { translate } : {},
    tokens: Math.round(tokens * size / whole),
    ...calls === undefined ? {} : { calls }
  })).filter((item) => item.tokens > 0).sort((a, b) => b.tokens - a.tokens);
}
var fit = (estimate, measured) => estimate > measured ? measured / estimate : 1;
var clamp = (value, max) => Math.max(0, Math.min(value, max));

// service/claude-code.ts
import { existsSync as existsSync3, readdirSync, readFileSync as readFileSync3 } from "node:fs";
import { homedir as homedir4 } from "node:os";
import { join as join4 } from "node:path";

// service/claude-agent.ts
var CLAUDE_AGENT_PROVIDER = "claude-agent";
var KEY_PREFIX = `plugin:${[..."opencode.provider.claude-agent"].map((char) => char.charCodeAt(0).toString(16).padStart(4, "0")).join("")}:`;
function readValue(db, key) {
  try {
    const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(KEY_PREFIX + key);
    return row ? JSON.parse(row.value) : null;
  } catch {
    return null;
  }
}
function claudeAgentTranscriptId(db, sessionId) {
  return readValue(db, `sessions/${sessionId}`)?.claudeSessionID ?? null;
}
function claudeAgentWindow(db, model) {
  const models = readValue(db, "models")?.models ?? [];
  return models.find((entry) => entry.id === model || entry.resolvedModel === model)?.contextWindow ?? null;
}

// service/opencode.ts
import { existsSync as existsSync2 } from "node:fs";
import { homedir as homedir3 } from "node:os";
import { join as join3 } from "node:path";
var DATABASE_PATH = join3(homedir3(), ".local/share/opencode/opencode.db");

class OpenCodeUnavailableError extends Error {
}
async function openDatabase() {
  if (!existsSync2(DATABASE_PATH))
    return null;
  const sqlite = await import("node:sqlite").catch(() => {
    throw new OpenCodeUnavailableError("node:sqlite needs Node 22.5 or newer");
  });
  return new sqlite.DatabaseSync(DATABASE_PATH, { readOnly: true });
}
async function readOpenCodeSession(sessionId) {
  const db = await openDatabase();
  if (!db)
    return null;
  try {
    const stored = readStoredSession(db, sessionId);
    if (!stored)
      return null;
    const { modelRef, directory, ...session } = stored;
    return { ...session, ...await usageLimits(db, modelRef, directory), compaction: openCodeCompaction(directory) };
  } finally {
    db.close();
  }
}
async function readOpenCodeTurns(sessionId) {
  const db = await openDatabase();
  if (!db)
    return null;
  try {
    return readStoredSession(db, sessionId);
  } finally {
    db.close();
  }
}
function readStoredSession(db, sessionId) {
  return readCurrent(db, sessionId) ?? (hasTable(db, "message") ? readLegacy(db, sessionId) : null);
}
var hasTable = (db, name) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
function readCurrent(db, sessionId) {
  const messages = readMessages(db, sessionId);
  if (messages.length === 0)
    return null;
  const turns = [];
  const used = emptyUsedNames();
  let firstCall = -1;
  let lastCall = -1;
  let compaction = -1;
  for (const [index, { type, data }] of messages.entries()) {
    if (type === "compaction" && data.status === "completed")
      compaction = index;
    for (const skill of data.skills ?? [])
      for (const name of [skill.id, skill.name])
        if (name)
          used.skills.add(name);
    if (type !== "assistant")
      continue;
    for (const { type: kind, name, state } of data.content ?? []) {
      if (kind !== "tool")
        continue;
      recordCall(used, name ?? "tool", toInput(state?.input), scriptCalls(state)?.map(({ tool }) => tool));
    }
    const turn = data.tokens ? toTurn(data.tokens) : null;
    if (!turn || turn.context === 0)
      continue;
    turns.push(turn);
    if (firstCall < 0)
      firstCall = index;
    lastCall = index;
  }
  const sent = emptyContents();
  const start = messages.findLastIndex(({ type, data }, index) => index < lastCall && type === "compaction" && data.status === "completed");
  if (start >= 0) {
    const { summary, metadata } = messages[start].data;
    sent.messageChars.text += summary?.length ?? 0;
    const kept = messages.findIndex(({ id }) => id === metadata?.keepID);
    if (kept >= 0)
      for (const message of messages.slice(kept, start))
        addMessage(sent, message, true);
  }
  for (const message of messages.slice(start + 1, Math.max(0, lastCall)))
    addMessage(sent, message, false);
  const beforeFirstCall = emptyContents();
  for (const message of messages.slice(0, Math.max(0, firstCall)))
    addMessage(beforeFirstCall, message, false);
  const last = messages[lastCall]?.data;
  const modelRef = last?.model?.id && last.model.providerID ? { providerID: last.model.providerID, modelID: last.model.id } : null;
  return {
    source: "opencode",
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
    cacheTtlMs: null
  };
}
function readMessages(db, sessionId) {
  const parts = new Map;
  if (hasTable(db, "session_part")) {
    const rows = db.prepare("SELECT message_id, type, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal").all(sessionId);
    for (const row of rows) {
      const list = parts.get(row.message_id) ?? [];
      list.push({ ...JSON.parse(row.data), type: row.type });
      parts.set(row.message_id, list);
    }
  }
  const rows = db.prepare("SELECT id, type, data FROM session_message WHERE session_id = ? ORDER BY seq").all(sessionId);
  return rows.map(({ id, type, data: raw }) => {
    const data = JSON.parse(raw);
    return { id, type, data: { ...data, content: [...parts.get(id) ?? [], ...data.content ?? []] } };
  });
}
var emptyContents = () => ({ toolCalls: [], messageChars: emptyMessageChars(), userImages: 0 });
var KEPT_OUTPUT_CHARS = 1250;
function addMessage(contents, { type, data }, kept) {
  const { toolCalls, messageChars } = contents;
  if (type === "user") {
    messageChars.user += (data.text?.length ?? 0) + textChars(data.skills);
    if (kept)
      return;
    for (const { mime, data: base64 } of data.files ?? []) {
      if (mime === "text/plain" || mime === "application/x-directory")
        messageChars.user += Math.floor((base64?.length ?? 0) * 3 / 4);
      else
        contents.userImages += 1;
    }
  } else if (type === "synthetic" || type === "system" && !kept) {
    messageChars.notices += data.text?.length ?? 0;
  } else if (type === "assistant") {
    for (const part of data.content ?? []) {
      if (part.type === "text")
        messageChars.text += part.text?.length ?? 0;
      else if (part.type === "reasoning" && !kept)
        messageChars.reasoning += part.text?.length ?? 0;
      else if (part.type === "tool") {
        const input = toInput(part.state?.input);
        messageChars.toolCalls += JSON.stringify(input).length;
        const output = part.state?.content ?? [];
        const chars = textChars(output) + (part.state?.error?.message?.length ?? 0);
        const reached = scriptCalls(part.state);
        toolCalls.push({
          tool: part.name ?? "tool",
          input,
          ...reached ? { reached } : {},
          output: kept ? { chars: Math.min(chars, KEPT_OUTPUT_CHARS), images: 0 } : { chars, images: output.filter((item) => item.type === "file").length }
        });
      }
    }
  }
}
function scriptCalls(state) {
  if (state?.status !== "completed" && state?.status !== "error")
    return;
  return state.metadata?.toolCalls?.map(({ tool, input }) => ({ tool: tool ?? "tool", input: toInput(input) }));
}
var textChars = (items) => (items ?? []).reduce((total, { text }) => total + (text?.length ?? 0), 0);
function sizeOf({ toolCalls, messageChars, userImages }) {
  return {
    chars: [...Object.values(messageChars), ...toolCalls.map(({ output }) => output.chars)].reduce((total, chars) => total + chars, 0),
    images: toolCalls.reduce((total, { output }) => total + output.images, userImages)
  };
}
var toInput = (input) => input && typeof input === "object" ? input : {};
function readLegacy(db, sessionId) {
  const rows = db.prepare(`SELECT id,
              json_extract(data, '$.role') AS role,
              json_extract(data, '$.tokens') AS tokens,
              json_extract(data, '$.modelID') AS modelID,
              json_extract(data, '$.providerID') AS providerID,
              json_extract(data, '$.time.completed') AS completed
         FROM message WHERE session_id = ? ORDER BY time_created, id`).all(sessionId);
  if (rows.length === 0)
    return null;
  const turns = [];
  let last = null;
  for (const row of rows) {
    if (row.role !== "assistant" || !row.tokens)
      continue;
    const turn = toTurn(JSON.parse(row.tokens));
    if (turn.context === 0)
      continue;
    turns.push(turn);
    last = row;
  }
  const firstUser = rows.find((row) => row.role === "user");
  const firstCallChars = firstUser ? db.prepare(`SELECT coalesce(sum(length(json_extract(data, '$.text'))), 0) AS chars
                    FROM part WHERE message_id = ? AND json_extract(data, '$.type') = 'text'`).get(firstUser.id)?.chars ?? 0 : 0;
  const toolRows = db.prepare(`SELECT json_extract(data, '$.tool') AS tool, json_extract(data, '$.state.input') AS input,
              coalesce(length(json_extract(data, '$.state.output')), 0) AS chars,
              json_extract(data, '$.state.time.compacted') AS compacted
         FROM part WHERE session_id = ? AND json_extract(data, '$.type') = 'tool'`).all(sessionId);
  const toolCalls = [];
  const used = emptyUsedNames();
  for (const row of toolRows) {
    const tool = row.tool ?? "tool";
    const input = parseInput(row.input);
    recordCall(used, tool, input);
    if (row.compacted === null)
      toolCalls.push({ tool, input, output: { chars: row.chars, images: 0 } });
  }
  const kindRows = db.prepare(`SELECT json_extract(m.data, '$.role') AS role, json_extract(p.data, '$.type') AS type,
              coalesce(sum(CASE json_extract(p.data, '$.type')
                             WHEN 'tool' THEN length(json_extract(p.data, '$.state.input'))
                             ELSE length(json_extract(p.data, '$.text')) END), 0) AS chars
         FROM part p JOIN message m ON m.id = p.message_id
        WHERE p.session_id = ? AND json_extract(p.data, '$.type') IN ('text', 'reasoning', 'tool')
        GROUP BY role, type`).all(sessionId);
  const messageChars = emptyMessageChars();
  for (const row of kindRows) {
    if (row.type === "tool")
      messageChars.toolCalls += row.chars;
    else if (row.type === "reasoning")
      messageChars.reasoning += row.chars;
    else
      messageChars[row.role === "user" ? "user" : "text"] += row.chars;
  }
  return {
    source: "opencode",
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
    cacheTtlMs: null
  };
}
var emptyMessageChars = () => ({ user: 0, notices: 0, text: 0, reasoning: 0, toolCalls: 0 });
function sessionDirectory(db, sessionId) {
  const row = db.prepare("SELECT directory FROM session_v2 WHERE id = ?").get(sessionId);
  return row?.directory ?? null;
}
function parseInput(raw) {
  try {
    return toInput(raw ? JSON.parse(raw) : {});
  } catch {
    return {};
  }
}
function toTurn(tokens) {
  const cacheRead = tokens.cache?.read ?? 0;
  return {
    context: (tokens.input ?? 0) + cacheRead + (tokens.cache?.write ?? 0),
    output: tokens.output ?? 0,
    cacheRead
  };
}
async function usageLimits(db, model, directory) {
  if (!model)
    return { catalogLimit: null, inputLimit: null, limitSource: null, limitPending: false };
  const { providerID, modelID } = model;
  if (providerID === CLAUDE_AGENT_PROVIDER) {
    const window = claudeAgentWindow(db, modelID);
    return { catalogLimit: window, inputLimit: null, limitSource: window ? "provider" : null, limitPending: false };
  }
  const { limit: served, pending } = await runtimeLimit(providerID, modelID, directory);
  const limit = served ?? catalogLimit(providerID, modelID);
  return {
    catalogLimit: limit?.context ?? limit?.input ?? null,
    inputLimit: limit?.input ?? null,
    limitSource: served ? "server" : limit ? "cache" : null,
    limitPending: pending
  };
}

// service/claude-code.ts
var PROJECTS_PATH = join4(homedir4(), ".claude/projects");
var SESSIONS_MAP_PATH = join4(homedir4(), ".local/share/opencode-claude/sessions.json");
var MODELS_CATALOG_PATH2 = join4(homedir4(), ".local/share/opencode-claude/models.json");
var SYNTHETIC_MODEL = "<synthetic>";
async function readClaudeCodeSession(sessionId) {
  const db = await openDatabase().catch(() => null);
  try {
    return readTranscript(sessionId, db);
  } finally {
    db?.close();
  }
}
function readTranscript(sessionId, db) {
  const link = readSessionLink(sessionId);
  const transcriptId = link?.foreignSessionId ?? (db && claudeAgentTranscriptId(db, sessionId));
  const transcript = findTranscript(transcriptId ?? sessionId, link?.cwd);
  if (!transcript)
    return null;
  const turnsByMessage = new Map;
  let model = null;
  let firstUserMessageChars = null;
  let toolCalls = [];
  const used = emptyUsedNames();
  let compactedSinceLastTurn = false;
  let messageChars = emptyMessageChars();
  const callsById = new Map;
  let lastTurnAt = null;
  let cacheTtlMs = null;
  for (const raw of readFileSync3(transcript, "utf8").split(`
`)) {
    const line = parseLine(raw);
    if (!line || line.isSidechain)
      continue;
    if (line.type === "system" && line.subtype === "compact_boundary") {
      toolCalls = [];
      messageChars = emptyMessageChars();
      compactedSinceLastTurn = true;
    }
    const message = line.message;
    if (!message)
      continue;
    if (line.type === "assistant" && message.usage && message.id && message.model !== SYNTHETIC_MODEL) {
      turnsByMessage.set(message.id, toTurn2(message.usage));
      model = message.model ?? model;
      compactedSinceLastTurn = false;
      if (line.timestamp)
        lastTurnAt = Date.parse(line.timestamp) || lastTurnAt;
      const written = message.usage.cache_creation;
      if (written?.ephemeral_1h_input_tokens)
        cacheTtlMs = 60 * 60000;
      else if (written?.ephemeral_5m_input_tokens)
        cacheTtlMs = 5 * 60000;
      for (const block of typeof message.content === "string" ? [] : message.content ?? []) {
        if (block.type === "text")
          messageChars.text += block.text?.length ?? 0;
        else if (block.type === "thinking")
          messageChars.reasoning += block.thinking?.length ?? 0;
        else if (block.type === "tool_use") {
          messageChars.toolCalls += JSON.stringify(block.input ?? {}).length;
          const input = block.input && typeof block.input === "object" ? block.input : {};
          const call = { tool: (block.name ?? "tool").replace(/^mcp__openchamber__/, ""), input, output: { chars: 0, images: 0 } };
          if (block.id && !callsById.has(block.id)) {
            callsById.set(block.id, call);
            toolCalls.push(call);
            recordCall(used, call.tool, input);
          }
        }
      }
    } else if (line.type === "user" && !line.isMeta) {
      const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content ?? [];
      const toolResults = blocks.filter((block) => block.type === "tool_result");
      for (const block of toolResults) {
        const call = block.tool_use_id ? callsById.get(block.tool_use_id) : undefined;
        const output = { chars: contentChars(block.content), images: imageCount(block.content) };
        if (!call)
          toolCalls.push({ tool: "tool", input: {}, output });
        else
          call.output = { chars: call.output.chars + output.chars, images: call.output.images + output.images };
      }
      if (toolResults.length === 0) {
        const chars = contentChars(blocks);
        messageChars.user += chars;
        for (const block of blocks) {
          const command = block.text?.match(/<command-name>\/([^<]+)<\/command-name>/)?.[1];
          if (command)
            used.skills.add(command);
        }
        if (firstUserMessageChars === null)
          firstUserMessageChars = chars;
      }
    }
  }
  const fullModel = link?.modelId ?? model;
  const window = catalogLimit2(fullModel) ?? (fullModel && db ? claudeAgentWindow(db, fullModel) : null);
  return {
    source: "claude-code",
    model: fullModel,
    catalogLimit: window,
    inputLimit: null,
    limitSource: window ? "provider" : null,
    limitPending: false,
    turns: [...turnsByMessage.values()].filter((turn) => turn.context > 0),
    compactedSinceLastTurn,
    firstCallMessages: { chars: firstUserMessageChars ?? 0, images: 0 },
    toolCalls,
    used,
    messageChars,
    lastTurnAt,
    cacheTtlMs,
    compaction: CLAUDE_CODE_COMPACTION
  };
}
function readSessionLink(sessionId) {
  try {
    const links = JSON.parse(readFileSync3(SESSIONS_MAP_PATH, "utf8"));
    return links[sessionId] ?? null;
  } catch {
    return null;
  }
}
var projectFolder = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, "-");
function findTranscript(transcriptId, cwd) {
  if (!/^[\w-]+$/.test(transcriptId) || !existsSync3(PROJECTS_PATH))
    return null;
  const fileName = `${transcriptId}.jsonl`;
  if (cwd) {
    const direct = join4(PROJECTS_PATH, projectFolder(cwd), fileName);
    if (existsSync3(direct))
      return direct;
  }
  for (const folder of readdirSync(PROJECTS_PATH)) {
    const candidate = join4(PROJECTS_PATH, folder, fileName);
    if (existsSync3(candidate))
      return candidate;
  }
  return null;
}
function parseLine(raw) {
  if (!raw)
    return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
function toTurn2(usage) {
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  return {
    context: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + cacheRead,
    output: usage.output_tokens ?? 0,
    cacheRead
  };
}
function contentChars(content) {
  if (!content)
    return 0;
  if (typeof content === "string")
    return content.length;
  return content.reduce((sum, block) => sum + (block.text?.length ?? 0) + contentChars(block.content), 0);
}
function imageCount(content) {
  return typeof content === "object" ? content.filter((block) => block.type === "image").length : 0;
}
function catalogLimit2(model) {
  if (!model)
    return null;
  try {
    const models = JSON.parse(readFileSync3(MODELS_CATALOG_PATH2, "utf8"));
    return models.find((entry) => entry.id === model)?.contextWindow ?? null;
  } catch {
    return null;
  }
}

// service/prompt-parts.ts
import { existsSync as existsSync4, readFileSync as readFileSync4 } from "node:fs";
import { homedir as homedir5 } from "node:os";
import { join as join5 } from "node:path";
var DATABASE_PATH2 = join5(homedir5(), ".local/share/opencode/opencode.db");
var GLOBAL_AGENT_FOLDERS = ["agents", "agent"].map((folder) => join5(homedir5(), ".config/opencode", folder));
function partOf(key) {
  if (key === "core/skill-guidance")
    return "skills";
  if (key === "core/instructions")
    return "instructions";
  if (key === "core/mcp-guidance")
    return "mcp";
  if (key === "core/codemode")
    return "codemode";
  if (key === "core/environment" || key === "core/date")
    return "environment";
  if (key.startsWith("api/"))
    return "openchamber";
  return "other";
}
async function readPromptParts(sessionId) {
  if (!existsSync4(DATABASE_PATH2))
    return [];
  const sqlite = await import("node:sqlite").catch(() => null);
  if (!sqlite)
    return [];
  const db = new sqlite.DatabaseSync(DATABASE_PATH2, { readOnly: true });
  try {
    const parts = new Map;
    const add = (id, { label, key, chars, ...rest }) => {
      const items = parts.get(id) ?? new Map;
      const known = items.get(key);
      items.set(key, { ...known ?? { label, key, ...rest }, chars: (known?.chars ?? 0) + chars });
      parts.set(id, items);
    };
    const state = db.prepare("SELECT current_values FROM instruction_state WHERE session_id = ?").get(sessionId);
    const hashes = state ? JSON.parse(state.current_values) : {};
    const blob = db.prepare("SELECT value FROM instruction_blob WHERE hash = ?");
    for (const [key, hash] of Object.entries(hashes)) {
      const row = blob.get(hash);
      if (row?.value)
        for (const item of blockItems(key, row.value))
          add(partOf(key), item);
    }
    const session = db.prepare("SELECT agent, directory FROM session_v2 WHERE id = ?").get(sessionId);
    if (session?.agent)
      add("agent", { label: session.agent, key: session.agent, chars: agentPromptChars(session.agent, session.directory) });
    return [...parts].map(([id, items]) => ({
      id,
      items: [...items.values()].filter((item) => item.chars > 0)
    })).filter((part) => part.items.length > 0);
  } catch {
    return [];
  } finally {
    db.close();
  }
}
var BLOCK_KEYS = { "core/environment": "environment", "core/date": "date" };
function blockItems(key, value) {
  const whole = (chars) => [
    BLOCK_KEYS[key] ? { label: BLOCK_KEYS[key], translate: true, key, chars } : { label: blockLabel(key), key, fixed: true, chars }
  ];
  let data;
  try {
    data = JSON.parse(value);
  } catch {
    return whole(value.length);
  }
  if (key === "core/codemode" && Array.isArray(data?.blocks))
    return catalogItems(data);
  const list = Array.isArray(data) ? data : key === "core/codemode" ? data.namespaces : null;
  if (!Array.isArray(list))
    return whole(stringChars(data));
  return list.map((item, index) => {
    const label = itemLabel(item) ?? `${blockLabel(key)} ${index + 1}`;
    return { label, key: itemKey(item) ?? label, chars: stringChars(item) };
  });
}
function catalogItems({ header, blocks }) {
  const namespaces = new Map;
  let introduction = stringChars(header);
  for (const { _tag, path, text } of blocks) {
    const name = path?.[0];
    if (!name) {
      introduction += stringChars(text);
      continue;
    }
    const item = namespaces.get(name) ?? { label: name, key: name, ...path.length === 1 && _tag !== "namespace" ? { single: true } : {}, chars: 0 };
    namespaces.set(name, { ...item, chars: item.chars + stringChars(text) });
  }
  return [
    { label: "introduction", translate: true, key: "core/codemode", fixed: true, chars: introduction },
    ...namespaces.values()
  ];
}
function itemKey(item) {
  if (!item || typeof item !== "object")
    return null;
  const { id, server, name } = item;
  const key = [id, server, name].find((candidate) => typeof candidate === "string");
  return typeof key === "string" ? key : null;
}
function blockLabel(key) {
  return key.replace(/^(api|core)\//, "");
}
function itemLabel(item) {
  if (!item || typeof item !== "object")
    return null;
  const { name, server, path, id } = item;
  const label = [name, server, path, id].find((candidate) => typeof candidate === "string");
  return typeof label === "string" ? label.replace(homedir5(), "~") : null;
}
function stringChars(value) {
  if (typeof value === "string")
    return value.length;
  if (Array.isArray(value))
    return value.reduce((sum, item) => sum + stringChars(item), 0);
  if (value && typeof value === "object")
    return Object.values(value).reduce((sum, item) => sum + stringChars(item), 0);
  return 0;
}
function agentPromptChars(agent, directory) {
  if (!/^[\w.-]+$/.test(agent))
    return 0;
  const folders = [
    ...directory ? ["agents", "agent"].map((folder) => join5(directory, ".opencode", folder)) : [],
    ...GLOBAL_AGENT_FOLDERS
  ];
  for (const folder of folders) {
    const file = join5(folder, `${agent}.md`);
    if (!existsSync4(file))
      continue;
    const text = readFileSync4(file, "utf8");
    return text.replace(/^---\n[\s\S]*?\n---\n/, "").trim().length;
  }
  return 0;
}

// service/subagents.ts
var MAX_SUBAGENTS = 20;
async function readSubagents(sessionId, readTurns) {
  const db = await openDatabase().catch(() => null);
  if (!db)
    return [];
  let children;
  try {
    children = db.prepare(`SELECT id, title, agent, model FROM session_v2 WHERE parent_id = ? ORDER BY time_created DESC LIMIT ${MAX_SUBAGENTS}`).all(sessionId);
  } catch {
    return [];
  } finally {
    db.close();
  }
  const subagents = [];
  for (const child of children) {
    const usage = await readTurns(child.id).catch(() => null);
    const turns = usage?.turns ?? [];
    subagents.push({
      id: child.id,
      title: child.title || child.id,
      agent: child.agent,
      model: usage?.model ?? modelOf(child.model),
      processed: turns.reduce((total, turn) => total + turn.context + turn.output, 0),
      context: turns.at(-1)?.context ?? 0
    });
  }
  return subagents.sort((a, b) => b.processed - a.processed);
}
function modelOf(raw) {
  try {
    const model = raw ? JSON.parse(raw) : null;
    return model?.id ? `${model.providerID}/${model.id}` : null;
  } catch {
    return null;
  }
}

// service/main.ts
var token = process.env.OPENCHAMBER_SERVICE_TOKEN;
var CONTEXT_PATH = "/context";
var notFound = (reason) => ({ status: "not-found", reason });

class ReadError extends Error {
  reason;
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}
async function readContext(body) {
  let request;
  try {
    request = JSON.parse(body || "{}");
  } catch {
    return notFound("bad-request");
  }
  if (typeof request.sessionId !== "string" || request.sessionId === "") {
    return notFound("no-session");
  }
  const host = {
    model: typeof request.model === "string" ? request.model : null,
    limit: typeof request.limit === "number" && request.limit > 0 ? request.limit : null
  };
  const sessionId = request.sessionId;
  let usage;
  try {
    usage = await readUsage(sessionId, readOpenCodeSession);
  } catch (error) {
    return notFound(error instanceof ReadError ? error.reason : "failed");
  }
  if (!usage) {
    return notFound("no-data");
  }
  const [parts, subagents] = await Promise.all([readPromptParts(sessionId), readSubagents(sessionId, (id) => readUsage(id, readOpenCodeTurns))]);
  return buildReport(usage, parts, subagents, host);
}
async function readUsage(sessionId, readOpenCode) {
  let claudeCode;
  try {
    claudeCode = await readClaudeCodeSession(sessionId);
  } catch {
    throw new ReadError("transcript-unreadable");
  }
  if (claudeCode && claudeCode.turns.length > 0)
    return claudeCode;
  try {
    return await readOpenCode(sessionId) ?? claudeCode;
  } catch (error) {
    if (claudeCode)
      return claudeCode;
    throw new ReadError(error instanceof OpenCodeUnavailableError ? "node-too-old" : "database-unreadable");
  }
}
http.createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) {
    res.writeHead(401).end();
    return;
  }
  const path = new URL(req.url ?? "/", "http://x").pathname;
  if (path === "/health") {
    res.writeHead(200).end("{}");
    return;
  }
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => {
    if (path !== CONTEXT_PATH || req.method !== "POST") {
      res.writeHead(404, { "Content-Type": "application/json" }).end("{}");
      return;
    }
    readContext(body).catch(() => notFound("failed")).then((report) => {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(report));
    });
  });
}).listen(Number(process.env.OPENCHAMBER_SERVICE_PORT), "127.0.0.1");
