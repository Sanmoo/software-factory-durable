import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { GuestAgentSource } from './guest-image.js';

/** The agent of the running release, `<release>/agent/linux-<arch>/factory-agent`; `null` where it is absent (a development checkout). */
export const releaseGuestAgent: GuestAgentSource = async architecture => {
  const target = architecture === 'x86_64' ? 'linux-amd64' : 'linux-arm64';
  try {
    const bytes = await readFile(fileURLToPath(new URL(`../../../../agent/${target}/factory-agent`, import.meta.url)));
    return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  } catch {
    return null;
  }
};
