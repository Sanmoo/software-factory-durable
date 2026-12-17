import { history } from './history.js';
import { home } from './home.js';
import { logs, reading } from './logs.js';
import { retroDetail, retros } from './retros.js';
import type { Screen } from './screen.js';
import { installationUsage, workUsage } from './usage.js';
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
  { pattern: /^\/retros$/, screen: retros },
  { pattern: /^\/retros\/([^/]+)$/, screen: retroDetail },
];
