import { connectHost } from '@openchamber/sdk';
import type { HostClient } from '@openchamber/sdk';
import { applyHostReady, mountEmpty, mountSpinner } from '@openchamber/sdk/ui';

import type { ContextReport } from '../service/breakdown.ts';
import { createSessionLoader } from './session-loader.ts';
import type { HostSession, View } from './session-loader.ts';
import { STYLES, renderReport, setLocale } from './view.ts';
import type { ViewState } from './view.ts';
import type { Messages } from './i18n.ts';

const root = document.querySelector<HTMLElement>('#root')!;
let host: HostClient;
let shownLocale: string | undefined;
let m: Messages = setLocale(undefined);
const state: ViewState = { open: new Set(), sections: new Map() };

function boot() {
  const style = document.createElement('style');
  style.textContent = STYLES;
  document.head.append(style);
  // The host sizes the frame to the content, up to its own maximum.
  let reported = -1;
  new ResizeObserver(() => {
    const height = Math.ceil(root.getBoundingClientRect().height);
    if (height === reported) return;
    reported = height;
    void host.setHeight(height).catch(() => undefined);
  }).observe(root);

  host = connectHost();
  const loader = createSessionLoader(requestReport, show);
  host.onReady((context) => {
    applyHostReady(context, document.documentElement);
    // A language change redraws: the same session would otherwise keep its old words.
    if (context.locale !== shownLocale) {
      shownLocale = context.locale;
      m = setLocale(context.locale);
      document.documentElement.lang = context.locale || 'en';
      loader.invalidate();
    }
    loader.update(context.session);
  });
  host.onSession((session) => loader.update(session));
}

async function requestReport(session: HostSession): Promise<ContextReport> {
  const result = await host.serviceRequest({
    method: 'POST',
    path: '/context',
    body: JSON.stringify({ sessionId: session.id, model: session.model, limit: session.context?.limit }),
  });
  return JSON.parse(result.body) as ContextReport;
}

function show(view: View) {
  if (view.kind === 'no-session') return showEmpty(...m.empty.noSession);
  if (view.kind === 'unreachable') return showEmpty(m.empty.notFound, m.empty.unreachable);
  if (view.kind === 'loading') {
    state.open.clear();
    state.sections.clear();
    root.replaceChildren();
    mountSpinner(root, { size: 'sm', label: m.empty.loading });
    return;
  }
  const { report } = view;
  if (report.status === 'ok') {
    root.replaceChildren();
    renderReport(root, report, state);
  } else if (report.status === 'no-turn') {
    showEmpty(...m.empty.noTurn);
  } else if (report.status === 'compacted') {
    showEmpty(...m.empty.compacted);
  } else {
    showEmpty(m.empty.notFound, m.empty.reasons[report.reason] ?? m.empty.reasons.failed);
  }
}

function showEmpty(title: string, body?: string) {
  root.replaceChildren();
  mountEmpty(root, body ? { title, body } : { title });
}

boot();
