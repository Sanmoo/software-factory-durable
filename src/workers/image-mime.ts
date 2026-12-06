/**
 * The image type of a file from its first bytes, as the Pi's own classifier decides it (`detectSupportedImageMimeType` of
 * `@earendil-works/pi-coding-agent` `dist/utils/mime.js`, MIT), for the types the Factory's `read` delivers. The Pi package does not export
 * the byte classifier, only the one that opens a host path; `read` classifies the bytes of the Sandbox.
 */
export function imageMimeType(prefix: Uint8Array): ImageMimeType | null {
  const kind = signatures.find(([, offset, magic]) => startsWith(prefix, offset, magic));
  return kind && kind[3](prefix) ? kind[0] : null;
}

type ImageMimeType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const ascii = (text: string) => [...text].map(char => char.charCodeAt(0));
const always = () => true;
/** Type, offset and bytes of its signature, and what else the Pi requires of the prefix. */
const signatures: [ImageMimeType, number, number[], (prefix: Uint8Array) => boolean][] = [
  ['image/jpeg', 0, [0xff, 0xd8, 0xff], prefix => prefix[3] !== 0xf7],
  ['image/png', 0, pngSignature, prefix => prefix.length >= 16 && uint32(prefix, 8) === 13 && startsWith(prefix, 12, ascii('IHDR')) && !animated(prefix)],
  ['image/gif', 0, ascii('GIF87a'), always],
  ['image/gif', 0, ascii('GIF89a'), always],
  ['image/webp', 8, ascii('WEBP'), prefix => startsWith(prefix, 0, ascii('RIFF'))],
];

const startsWith = (bytes: Uint8Array, offset: number, magic: number[]) => magic.every((byte, index) => bytes[offset + index] === byte);
const uint32 = (bytes: Uint8Array, offset: number) =>
  (bytes[offset] ?? 0) * 0x1000000 + ((bytes[offset + 1] ?? 0) << 16) + ((bytes[offset + 2] ?? 0) << 8) + (bytes[offset + 3] ?? 0);

/** An animated PNG declares `acTL` before its first `IDAT`. */
function animated(png: Uint8Array) {
  for (let offset = pngSignature.length; offset + 8 <= png.length;) {
    if (startsWith(png, offset + 4, ascii('acTL'))) return true;
    if (startsWith(png, offset + 4, ascii('IDAT'))) return false;
    const next = offset + 8 + uint32(png, offset) + 4;
    if (next <= offset || next > png.length) return false;
    offset = next;
  }
  return false;
}
