import type { SessionSnapshot } from '@openchamber/sdk';

import type { ContextReport } from '../service/breakdown.ts';

/**
 * Newer hosts add the measured context of the last reply and the window of the model that wrote it: null before
 * a reply and after a compaction. Older ones leave it out.
 */
export type HostSession = Pick<SessionSnapshot, 'id' | 'busy' | 'model'> & { context?: { tokens: number; limit: number | null } | null };

export type View = { kind: 'no-session' } | { kind: 'loading' } | { kind: 'unreachable' } | { kind: 'report'; report: ContextReport };

/** The limits of a project OpenCode has just opened settle within seconds. */
const LIMITS_RETRY_MS = 1500;

/** Loads the report of the open session whenever the host says its numbers moved, and shows only the latest one. */
export function createSessionLoader(request: (session: HostSession) => Promise<ContextReport>, show: (view: View) => void) {
  // Only the latest load may paint: an answer for a session left behind is dropped.
  let latest = 0;
  let shownKey: string | null = null;
  let shownId: string | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;

  async function load(session: HostSession, turn: number) {
    let view: View;
    try {
      view = { kind: 'report', report: await request(session) };
    } catch {
      view = { kind: 'unreachable' };
    }
    if (turn !== latest) return;
    show(view);
    if (view.kind === 'report' && view.report.status === 'ok' && view.report.limitPending) {
      retry = setTimeout(() => void load(session, turn), LIMITS_RETRY_MS);
    }
  }

  return {
    update(session: HostSession | null) {
      // The numbers move when a turn ends (`busy`) and, on hosts that tell it, at each measured reply and at a compaction.
      const key = JSON.stringify(session && [session.id, session.busy, session.context]);
      if (key === shownKey) return;
      shownKey = key;
      latest += 1;
      clearTimeout(retry);
      const sessionChanged = session?.id !== shownId;
      shownId = session?.id ?? null;
      if (!session) {
        show({ kind: 'no-session' });
        return;
      }
      // A new session starts on a spinner; the same session keeps its numbers until the new ones arrive.
      if (sessionChanged) show({ kind: 'loading' });
      void load(session, latest);
    },
    /** Loads again at the next update, even if nothing moved. */
    invalidate() {
      shownKey = null;
    },
  };
}
