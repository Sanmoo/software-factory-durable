import type { DaytonaV2Client } from '@daytona/sdk';
import type { DaytonaServiceFailure, DaytonaServiceFactory, DaytonaServiceResult } from './service.js';

/** The SDK is loaded on the first call: an installation without a Daytona entry never loads it. */
async function client(apiKey: string): Promise<DaytonaV2Client> {
  const { Daytona } = await import('@daytona/sdk');
  return new Daytona({ apiKey }).v2;
}

/** Daytona's answer, classified once; the detail is one bounded line and never carries the key. */
function failure(error: unknown, apiKey: string): DaytonaServiceFailure {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  const name = error instanceof Error ? error.name : '';
  const detail = (error instanceof Error ? error.message : String(error)).split('\n')[0]!.replaceAll(apiKey, '[key]').slice(0, 200);
  const kind =
    status === 401 || status === 403
      ? 'unauthorized'
      : status === 404
        ? 'not-found'
        : status === 409
          ? 'conflict'
          : status === undefined && /Connection|Timeout|fetch/i.test(`${name} ${detail}`)
            ? 'unreachable'
            : 'unknown';
  return { kind, detail };
}

const sandboxOf = (sandbox: {
  id: string;
  state: string;
  labels?: Readonly<Record<string, string>> | undefined;
  region?: string | undefined;
  createdAt?: string | undefined;
}) => ({
  id: sandbox.id,
  state: sandbox.state,
  labels: { ...sandbox.labels },
  ...(sandbox.region === undefined ? {} : { region: sandbox.region }),
  ...(sandbox.createdAt === undefined ? {} : { createdAt: sandbox.createdAt }),
});
const imageOf = (image: { id: string; name?: string | undefined; status: string; region: string; error?: string | undefined }) => ({
  id: image.id,
  name: image.name ?? '',
  status: image.status,
  region: image.region,
  ...(image.error === undefined ? {} : { error: image.error }),
});

/**
 * The `DaytonaService` of production: the Daytona SDK with the Operator's API key. The CPU catalog has no SDK call: it is read from the
 * API the SDK selects (`DAYTONA_V2_API_URL`, else Daytona Cloud) with the same bearer key.
 */
export const createDaytonaSdkService: DaytonaServiceFactory = ({ apiKey }) => {
  let pending: Promise<DaytonaV2Client> | undefined;
  const call = async <T>(operation: (daytona: DaytonaV2Client) => Promise<T>): Promise<DaytonaServiceResult<T>> => {
    try {
      return { ok: true, value: await operation(await (pending ??= client(apiKey))) };
    } catch (error) {
      return { ok: false, failure: failure(error, apiKey) };
    }
  };
  return {
    apiKey: () => call(async daytona => ({ name: (await daytona.currentApiKey()).name })),
    cpuCatalog: () =>
      call(async () => {
        const { DEFAULT_V2_API_URL } = await import('@daytona/sdk');
        const base = process.env['DAYTONA_V2_API_URL']?.trim().replace(/\/+$/, '') || DEFAULT_V2_API_URL;
        const response = await fetch(`${base}/cpu-catalog`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(60_000) });
        if (!response.ok) throw Object.assign(new Error(`cpu-catalog answered ${response.status}`), { statusCode: response.status });
        const body = (await response.json()) as { regions: { id: string; default_arch: string }[]; arches: { id: string; region_ids: string[] }[] };
        return {
          regions: body.regions.map(region => ({ id: region.id, defaultArch: region.default_arch })),
          arches: body.arches.map(arch => ({ id: arch.id, regionIds: arch.region_ids })),
        };
      }),
    buildImage: request =>
      call(async daytona =>
        imageOf(
          await daytona.images.buildFromContext(request.context, {
            name: request.name,
            region: request.region,
            dockerfile: request.dockerfile,
            cpuArch: 'amd64',
          }),
        ),
      ),
    image: id => call(async daytona => imageOf(await daytona.images.get(id))),
    images: prefix =>
      call(async daytona => {
        const images = [];
        for await (const image of daytona.images.iter()) if (image.name?.startsWith(prefix)) images.push(imageOf(image));
        return images;
      }),
    buildLogs: id =>
      call(async daytona => {
        let text = '';
        await daytona.images.followBuildLogs(id, { onLogs: chunk => void (text += chunk) });
        return text;
      }),
    deleteImage: id => call(async daytona => (await daytona.images.delete(id), null)),
    createSandbox: request =>
      call(async daytona =>
        sandboxOf(
          await daytona.create(request.image, {
            region: request.region,
            cpuArch: 'amd64',
            persistent: false,
            // Daytona counts CPU in cores of two vCPUs and boots with the limits (`*Max`), not the requests: each limit equals its request
            // so the Sandbox has exactly the profile's size.
            resources: {
              cpu: request.cpu / 2,
              cpuMax: request.cpu / 2,
              memory: request.memoryGiB,
              memoryMax: request.memoryGiB,
              disk: request.diskGiB,
              diskMax: request.diskGiB,
            },
            labels: request.labels,
            env: request.env,
            lifecyclePolicy: { timeoutSeconds: request.deleteAfterSeconds, onTimeout: 'delete', idleExpirySeconds: -1 },
            waitSeconds: 0,
          }),
        ),
      ),
    sandbox: id => call(async daytona => sandboxOf(await daytona.get(id))),
    searchSandboxes: labels =>
      call(async daytona => {
        const found = [];
        let cursor: string | undefined;
        do {
          const page = await daytona.search({ labels, ...(cursor === undefined ? {} : { cursor }) });
          found.push(...page.items.map(sandboxOf));
          cursor = page.nextCursor;
        } while (cursor);
        return found;
      }),
    deleteSandbox: id => call(async daytona => (await daytona.delete(id), null)),
    previewLink: (id, port) =>
      call(async daytona => {
        const link = await (await daytona.get(id)).ports.previewLink(port);
        return { url: link.url, token: link.token, ...(link.expiresAt === undefined ? {} : { expiresAt: link.expiresAt }) };
      }),
    run: (id, argv) =>
      call(async daytona => {
        const result = await (await daytona.get(id)).process.run({ argv });
        return { exitCode: result.exitCode ?? null, output: result.output };
      }),
  };
};
