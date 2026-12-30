import type { SessionUsage } from './breakdown.ts';

const DEFAULT_LIMIT = 200_000;
const ONE_MILLION = 1_000_000;

/**
 * Models with a 1M window whose id does not say so. Taken from the local
 * Claude provider's catalog on 2026-11-15, for when it cannot be read.
 */
const KNOWN_LIMITS: Record<string, number> = {
  'claude-opus-5-5': ONE_MILLION,
  'claude-fable-5-2': ONE_MILLION,
  'claude-fable-5-1': ONE_MILLION,
  'claude-sonnet-5-5': ONE_MILLION,
  'claude-haiku-5-5': ONE_MILLION,
  'claude-sonnet-5': ONE_MILLION,
  'claude-opus-4-8': ONE_MILLION,
  'claude-opus-4-7': ONE_MILLION,
};

/** `estimated` when no source gave the window, or not one that can be relied on. */
export type ContextLimit = { tokens: number; estimated: boolean };

/**
 * `hostLimit` is the window OpenChamber gives for the model that answered last. In an OpenCode session it comes
 * first, and a different window from OpenCode's server means one of them is out of date. A Claude Code
 * session has its provider's own catalog, so there the host only stands in for a missing one.
 */
export function contextLimit(usage: Pick<SessionUsage, 'source' | 'catalogLimit' | 'limitSource' | 'limitPending'>, model: string | null, hostLimit: number | null): ContextLimit {
  const { catalogLimit, limitSource, limitPending } = usage;
  if (hostLimit && (usage.source === 'opencode' || !catalogLimit)) {
    return { tokens: hostLimit, estimated: limitSource === 'server' && catalogLimit !== hostLimit };
  }
  if (catalogLimit) return { tokens: catalogLimit, estimated: limitSource === 'cache' || limitPending };
  return { tokens: fallbackLimit(model), estimated: true };
}

function fallbackLimit(model: string | null): number {
  if (!model) return DEFAULT_LIMIT;
  const id = model.toLowerCase();
  if (id.includes('1m')) return ONE_MILLION;
  const bareId = id.slice(id.lastIndexOf('/') + 1);
  return KNOWN_LIMITS[bareId] ?? DEFAULT_LIMIT;
}
