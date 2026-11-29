import type { ControlStatus } from '../control/index.js';
import type { Envelope } from '../protocol/index.js';
import { history } from './history.js';
import type { Html } from './html.js';
import { home } from './home.js';
import { installationUsage, workUsage } from './usage.js';
import { logs, reading } from './logs.js';

export interface ScreenRequest {
  /** The groups of the route pattern (a Work id, a capture). */
  match: RegExpMatchArray;
  query: URLSearchParams;
  status: ControlStatus;
  /** A further `inspect` of this page load, carrying the run id `status` answered with. */
  inspect(query: Envelope['payload']): Promise<Envelope>;
}
export interface Screen {
  title: string;
  /** Whether the page refreshes itself by default; `?refresh=off` pauses it. */
  refresh: 'on' | 'off';
  render(request: ScreenRequest): Promise<Html>;
}

import { workDetail } from './work.js';

/** The Painel's routes, matched against the path without its query string; `/style.css` is served apart. */
export const routes: { pattern: RegExp; screen: Screen }[] = [
  { pattern: /^\/$/, screen: home },
  { pattern: /^\/works\/([^/]+)$/, screen: workDetail },
  { pattern: /^\/works\/([^/]+)\/history$/, screen: history },
  { pattern: /^\/works\/([^/]+)\/logs$/, screen: logs },
  { pattern: /^\/works\/([^/]+)\/logs\/([^/]+)$/, screen: reading },
  { pattern: /^\/works\/([^/]+)\/usage$/, screen: workUsage },
  { pattern: /^\/usage$/, screen: installationUsage },
];
