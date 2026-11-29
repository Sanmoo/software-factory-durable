import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { controllerClient, observe } from './controller.js';
import { html, type Html } from './html.js';
import { page } from './page.js';
import { routes } from './routes.js';
import { stylesheet } from './style.js';

export interface DashboardOptions {
  /** `<root>/run/control.sock`. */
  endpoint: string;
  /** The single HTTP Basic user; absent, every route is open. */
  auth?: { username: string; password: string };
  /** One stderr line; never a body, a header, an attempted user or a controller answer. */
  log(entry: Record<string, unknown>): void;
  /** Runs before each query cycle; the composition root ends the process here when the release was replaced. */
  beforeCycle?(): Promise<void>;
}

const securityPolicy = "default-src 'none'; style-src 'self'";
export const maxConnections = 16;

const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest();
function authorized(request: IncomingMessage, expected: Buffer): boolean {
  const [scheme, encoded] = (request.headers.authorization ?? '').split(' ');
  const given = scheme === 'Basic' && encoded ? digest(Buffer.from(encoded, 'base64').toString('utf8')) : digest('');
  // Both sides are digests of the same length, so the comparison takes constant time whatever was sent.
  return timingSafeEqual(given, expected);
}

/** The only way a page leaves the server: the body is `Html`, so it came from the escaping template. */
function send(response: ServerResponse, status: number, body?: Html) {
  const text = body === undefined ? '' : String(body);
  response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) }).end(text);
}

async function answer(request: IncomingMessage, response: ServerResponse, options: DashboardOptions, expected: Buffer | undefined) {
  const [path = '/', search = ''] = (request.url ?? '/').split('?', 2);
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.setHeader('allow', 'GET, HEAD');
    return send(response, 405);
  }
  // Authentication comes before anything reaches the controller.
  if (expected && !authorized(request, expected)) {
    options.log({ event: 'authentication-failed', at: new Date().toISOString(), peer: request.socket.remoteAddress ?? null });
    response.setHeader('www-authenticate', 'Basic realm="Factory", charset="UTF-8"');
    return send(response, 401);
  }
  if (path === '/style.css') {
    response
      .writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(stylesheet) })
      .end(stylesheet);
    return;
  }
  await options.beforeCycle?.();
  await screen(response, path, search, options.endpoint);
}

/** A page load: its route, then `status`, then the screen's own queries with the run id `status` answered with. */
async function screen(response: ServerResponse, path: string, search: string, endpoint: string) {
  const route = routes.map(({ pattern, screen }) => ({ match: path.match(pattern), screen })).find(candidate => candidate.match);
  if (!route?.match)
    return send(
      response,
      404,
      html`<!doctype html><title>Não encontrado · Painel</title>
        <p>Página não encontrada. <a href="/">Painel</a></p>`,
    );
  const client = controllerClient(endpoint);
  const observation = await observe(client, new Date());
  const query = new URLSearchParams(search);
  const content =
    observation.state === 'available'
      ? await route.screen.render({
          match: route.match,
          query,
          status: observation.status,
          inspect: payload => client.inspect(payload, observation.status.controller_run_id),
        })
      : html``;
  const refresh = query.get('refresh') === 'off' ? 'off' : route.screen.refresh;
  send(response, 200, page({ title: route.screen.title, path, refresh, observation, content }));
}

/** The Painel's HTTP server, not yet listening: GET and HEAD only, HTTP Basic when configured, a CSP on every answer. */
export function serveDashboard(options: DashboardOptions): Server {
  const expected = options.auth ? digest(`${options.auth.username}:${options.auth.password}`) : undefined;
  const server = createServer((request, response) => {
    const started = performance.now();
    response.setHeader('content-security-policy', securityPolicy);
    response.once('finish', () =>
      options.log({
        event: 'request',
        method: request.method,
        path: (request.url ?? '/').split('?', 1)[0],
        status: response.statusCode,
        ms: Math.round(performance.now() - started),
      }),
    );
    answer(request, response, options, expected).catch(() => {
      if (!response.headersSent) send(response, 500);
      else response.destroy();
    });
  });
  server.maxConnections = maxConnections;
  return server;
}
