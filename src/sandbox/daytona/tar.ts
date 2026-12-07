import type { GuestImageFile } from '../lambda/guest-image.js';

const block = 512;
const octal = (header: Buffer, offset: number, length: number, value: number) =>
  header.write(`${value.toString(8).padStart(length - 1, '0')}\0`, offset, length, 'ascii');

/** A path as the ustar `prefix` and `name` fields hold it (at most 155 and 100 bytes, split at a `/`); `null` when it does not fit. */
function ustarPath(path: string): [prefix: string, name: string] | null {
  if (Buffer.byteLength(path) <= 100) return ['', path];
  for (let slash = path.indexOf('/'); slash >= 0; slash = path.indexOf('/', slash + 1))
    if (Buffer.byteLength(path.slice(0, slash)) <= 155 && Buffer.byteLength(path.slice(slash + 1)) <= 100) return [path.slice(0, slash), path.slice(slash + 1)];
  return null;
}

/**
 * The build context of a Daytona image: an uncompressed ustar archive of regular files, written here so the release needs no archive
 * dependency and the same files always give the same bytes (owner 0, mtime 0, the given order). Each file keeps its mode (0644 unless
 * given). Throws when a path does not fit a ustar header.
 */
export function ustarArchive(files: readonly GuestImageFile[]): Uint8Array {
  const parts: Buffer[] = [];
  for (const file of files) {
    const path = ustarPath(file.name);
    if (!path) throw new Error(`the path ${file.name} is too long for the build context`);
    const data = Buffer.from(file.content);
    const header = Buffer.alloc(block);
    header.write(path[1], 0, 100, 'utf8');
    octal(header, 100, 8, file.mode ?? 0o644);
    octal(header, 108, 8, 0);
    octal(header, 116, 8, 0);
    octal(header, 124, 12, data.length);
    octal(header, 136, 12, 0);
    header.write(' '.repeat(8), 148, 8, 'ascii');
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\u000000', 257, 8, 'ascii');
    header.write(path[0], 345, 155, 'utf8');
    octal(
      header,
      148,
      7,
      header.reduce((sum, byte) => sum + byte, 0),
    );
    parts.push(header, data, Buffer.alloc((block - (data.length % block)) % block));
  }
  parts.push(Buffer.alloc(2 * block));
  return Buffer.concat(parts);
}
