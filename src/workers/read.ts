import { randomUUID } from 'node:crypto';
import type { ReadOperations, ToolDefinition } from '#factory-pi';
import { createReadTool } from '#factory-pi-core/tools/read.js';
import { detectSupportedImageMimeType } from '#factory-pi-mime';
import type { ToolContext, ToolProjection, ReadResult } from '../sandbox/index.js';
import { visualEvidenceDirectory } from '../contracts/index.js';

/** Shared confined native Read adapter (historical reviewerRead name). Owner,
 * not this Worker, authorizes reviewer paths and Builder published copies.
 * Only the native schema is presented to Pi; Q5 calls are private operations. */
/** Ticket 13: what the model sees when it reads a directory; the code prefix lets the Host observer tell it from a failed read. */
export const directoryMessage =
  'READ_IS_DIRECTORY: this path is a directory, not a file. Read the files it holds by their own paths ' +
  "(listed in the handoff index or in that version's sources.json); this is not a failed source read.";
/** Ticket 14: what the model sees for a path that does not exist (file or directory); the code prefix lets the Host observer tell it apart. */
export const notFoundMessage =
  'READ_NOT_FOUND: this path does not exist. Context that instructions name but that does not exist is not a ' +
  'limitation and not a failed source read; only required inputs or existing files that cannot be read are.';
/** What a BUILDER sees when its confined read is denied. Its `read` serves its own skill pack files, the copies of its own
 * Bash output and MCP results, and the Visual evidence it left; a bare code was taken for an inaccessible source (a blocker). Same code
 * prefix; the policy is unchanged. */
export const builderPathDeniedMessage =
  'READ_PATH_DENIED: the Builder read tool reads only your skill pack files, the copies of your own Bash output and MCP results, and the ' +
  `files under the Visual evidence directory (${visualEvidenceDirectory}/). ` +
  'To read a file in /workspace/checkout or elsewhere in /artifacts (for example the instructions or the request you preserved), use bash ' +
  '(cat, sed -n, head). This is not a missing source and not a blocker.';
/** What a BUILDER sees when an evidence image is over the image budget. An ordinary tool error that names the limit, never a
 * lost session; the Reviewer's read keeps its own failure. */
export const builderImageTooLargeMessage = (maxBytes: number) =>
  `READ_IMAGE_TOO_LARGE: this image is larger than ${maxBytes} bytes, the image budget of the Builder read tool. ` +
  'Capture a smaller image (or a smaller format) and read it again. This is not a missing source, not a product defect and not a blocker.';
/** What a BUILDER sees when the bytes could not be delivered as an image (a corrupted or truncated capture). An ordinary tool
 * error, so its own evidence never ends the session; the Reviewer's read keeps its own failure. */
export const builderImageUnavailableMessage =
  'READ_IMAGE_UNAVAILABLE: these bytes could not be read as an image (a corrupted or incomplete capture). Capture the screen again and ' +
  'read the new file; this is not a missing source, not a product defect and not a blocker.';
/**
 * The SDK counts the empty line after a final newline as one more line. For a file that ends with a newline, a window that reached the
 * last line with text has reached the end, so the reviewer and the Host observer see the end in the same window, without the notice.
 */
function withoutFinalEmptyLine<T extends { content: { type: string; text?: string }[] }>(result: T): T {
  const [block] = result.content;
  const text = result.content.length === 1 && block?.type === 'text' ? (block.text ?? '') : '';
  const trimmed = text.replace(/\n\n\[1 more lines in file\. Use offset=\d+ to continue\.\]$/, '');
  return trimmed === text ? result : { ...result, content: [{ ...block, text: trimmed }] };
}
export function reviewerRead(
  context: ToolContext,
  sandbox: ToolProjection,
  criticalFailure = () => {
    // A caller without a critical-failure listener has nothing to interrupt.
  },
  imageSourceMaxBytes?: number,
) {
  const definition = createReadTool('/workspace');
  // Fixed host composition: the shared channel admits one tool at a time.
  return {
    ...definition,
    executionMode: 'sequential',
    description:
      definition.description +
      '\nFactory development profile: PNG/JPEG/GIF/WebP require an explicit host source-byte budget. Other binary formats are not qualified.',
    async execute(...args: Parameters<typeof definition.execute>) {
      function failed(code: string): never {
        // Ticket 13: a directory is a clear answer to the model, not a failed source read (the observer does not count it).
        if (code === 'READ_IS_DIRECTORY') throw new Error(directoryMessage);
        if (code === 'READ_NOT_FOUND') throw new Error(notFoundMessage);
        // The Builder's own Visual evidence answers as an ordinary tool error, so it never costs the session; the Reviewer's
        // read keeps the failures it has today.
        if (context.role === 'builder') {
          if (code === 'READ_PATH_DENIED') throw new Error(builderPathDeniedMessage);
          if (code === 'READ_IMAGE_TOO_LARGE' && imageSourceMaxBytes !== undefined) throw new Error(builderImageTooLargeMessage(imageSourceMaxBytes));
          if (code === 'READ_IMAGE_UNAVAILABLE') throw new Error(builderImageUnavailableMessage);
        }
        if (!['GUEST_READ_FAILED', 'READ_PATH_DENIED', 'READ_BINARY_UNSUPPORTED'].includes(code)) criticalFailure();
        throw new Error(code);
      }
      let capture: Extract<ReadResult, { status: 'success' }> | undefined;
      let lastByte: number | undefined;
      async function page(offset: number) {
        if (!capture) return failed('READ_CAPTURE_UNAVAILABLE');
        const result = await sandbox.executeTool(context, {
          name: 'read',
          operation: 'page',
          reference: capture.reference,
          ...(capture.format === 'raw' ? { format: 'raw' as const } : {}),
          offset,
          callId: randomUUID(),
        });
        if (result.status !== 'success') return failed(result.code);
        const data = Buffer.from(result.data, 'base64');
        if (
          result.reference.id !== capture.reference.id ||
          result.reference.workId !== capture.reference.workId ||
          result.format !== capture.format ||
          result.encoding !== 'base64' ||
          result.bytes !== capture.bytes ||
          (result.format === 'raw' && capture.format === 'raw' && result.imageSourceMaxBytes !== capture.imageSourceMaxBytes) ||
          data.length > 24576 ||
          data.toString('base64') !== result.data ||
          !Number.isSafeInteger(result.nextOffset) ||
          result.nextOffset !== offset + data.length ||
          result.nextOffset > capture.bytes ||
          (offset < capture.bytes && data.length === 0)
        )
          return failed('READ_CAPTURE_UNAVAILABLE');
        lastByte = data[data.length - 1];
        return { data, nextOffset: result.nextOffset };
      }
      const operations: ReadOperations = {
        async access(path) {
          const result = await sandbox.executeTool(context, { name: 'read', operation: 'capture', path, callId: randomUUID() });
          if (result.status !== 'success') return failed(result.code);
          if (
            !Number.isSafeInteger(result.bytes) ||
            result.bytes < 0 ||
            result.nextOffset !== 0 ||
            result.data !== '' ||
            result.encoding !== 'base64' ||
            !['text', 'raw'].includes(result.format) ||
            (result.format === 'raw' &&
              (!Number.isSafeInteger(result.imageSourceMaxBytes) || result.imageSourceMaxBytes <= 0 || result.bytes > result.imageSourceMaxBytes))
          )
            return failed('READ_CAPTURE_UNAVAILABLE');
          capture = result;
        },
        async detectImageMimeType() {
          if (capture?.format !== 'raw') return null;
          // Only a bounded prefix of the same completed, literal-byte-filtered capture is classified. No host path probes.
          const mime = detectSupportedImageMimeType((await page(0)).data.subarray(0, 4100));
          return mime ?? failed('READ_IMAGE_UNAVAILABLE');
        },
        async *createReadStream(_path, { signal }) {
          if (capture?.format === 'raw') return failed('READ_IMAGE_UNAVAILABLE');
          let offset = 0;
          while (capture && offset < capture.bytes) {
            if (signal?.aborted) throw new Error('READ_ABORTED');
            const result = await page(offset);
            offset = result.nextOffset;
            yield result.data;
          }
        },
        async readFile() {
          // Raw capture already enforced the independently bound host budget
          // before append. Text unusual-range fallback keeps its legacy cap.
          if (!capture || (capture.format !== 'raw' && capture.bytes > 50000)) throw new Error('READ_BUFFER_LIMIT');
          const chunks: Buffer[] = [];
          let offset = 0;
          while (offset < capture.bytes) {
            const result = await page(offset);
            chunks.push(result.data);
            offset = result.nextOffset;
          }
          return Buffer.concat(chunks, capture.bytes);
        },
      };
      try {
        const result = await createReadTool('/workspace', { operations }).execute(...args);
        // Native omission/non-vision notes are not successful image delivery.
        if (capture?.format === 'raw' && !result.content.some(block => block.type === 'image')) return failed('READ_IMAGE_UNAVAILABLE');
        return context.role === 'builder' || lastByte !== 0x0a ? result : withoutFinalEmptyLine(result);
      } catch (error) {
        if (capture?.format === 'raw' && context.role !== 'builder') criticalFailure();
        throw error;
      }
    },
  } satisfies ToolDefinition;
}
