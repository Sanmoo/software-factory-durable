import type { ControlStatus } from '../control/index.js';
import type { Envelope } from '../protocol/index.js';
import type { Html } from './html.js';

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
