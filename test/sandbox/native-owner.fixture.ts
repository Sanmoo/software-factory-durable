import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRecords } from '../../src/records/index.js';
import { connectReadTools, serveReadTools, type GuestOwner, type ToolContext, type ReadBinding } from '../../src/sandbox/read-tools.js';

/** Sandbox-owned fixture: real owner transport and Records, external VM only substituted. */
export async function nativeOwner(
  context: ToolContext,
  vm: GuestOwner,
  options: Pick<
    ReadBinding,
    | 'imageSourceMaxBytes'
    | 'editSourceMaxBytes'
    | 'copyOutput'
    | 'reviewerBash'
    | 'profileOrigin'
    | 'selectedOutputCopies'
    | 'skillPackFiles'
    | 'environmentEnded'
  > = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'nr-'));
  const recordsRoot = join(root, 'records');
  await mkdir(recordsRoot, { mode: 0o700 });
  const records = await createRecords({ root: recordsRoot });
  records.registerSecret('synthetic-secret');
  const authority = new AbortController();
  const owner = await serveReadTools({ endpoint: join(root, 'read.sock'), context, signal: authority.signal, records, vm, ...options });
  return {
    root,
    authority,
    records,
    owner,
    connect: () => connectReadTools(owner.endpoint, context),
    async close() {
      await owner.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * A guest disk of files for the fixed programs of a copy: the stream program creates a file from its stdin (`failStream`: it exits 1
 * having written nothing), the read program prints one (exit 4 when absent). Every other program runs nothing.
 */
export function fileGuest({ failStream = false } = {}) {
  const files = new Map<string, Buffer>();
  const vm: GuestOwner = {
    exec(argv, options) {
      if (argv.includes('stream')) {
        const path = argv.at(-1)!;
        return {
          async *output() {
            const chunks: Buffer[] = [];
            for await (const chunk of options.stdin as AsyncIterable<Buffer>) chunks.push(Buffer.from(chunk));
            const bytes = Buffer.concat(chunks);
            if (failStream) return;
            files.set(path, bytes);
            yield {
              stream: 'stdout' as const,
              data: Buffer.from(JSON.stringify({ bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })),
            };
          },
          result: Promise.resolve({ exitCode: failStream ? 1 : 0 }),
        };
      }
      const file = argv[0] === '/usr/bin/python3' ? files.get(argv[5]!) : undefined;
      return {
        async *output() {
          if (file) yield { stream: 'stdout' as const, data: file };
        },
        result: Promise.resolve({ exitCode: argv[0] !== '/usr/bin/python3' ? 0 : file ? 0 : 4 }),
      };
    },
  };
  return { files, vm };
}
