/**
 * Identity of a Factory skill pack: `factory-skills-<12 hex>`, derived by the build from the content of the pack's source
 * (scripts/skill-pack/materialize.ts, docs/adr/0030-skill-pack-id-from-content.md). The release carries one pack; the Workers, the
 * Worker bootstrap and the read tool accept an id by this format, never from a list.
 */
export const skillPackIdPattern = /^factory-skills-[0-9a-f]{12}$/;

/** Prefix of the artifact seed name of a pack (`factory/skill-pack/<id>`). */
export const skillPackSeedPrefix = 'factory/skill-pack/';

/** Guest directory where the pack of `id` is seeded. */
export const skillPackGuestDirectory = (id: string) => `/artifacts/factory/skill-pack/${id}`;

/** Exact guest path of a file of a pack: its guest directory and a relative path of plain segments. */
export const skillPackGuestPathPattern = new RegExp(
  `^${skillPackGuestDirectory(skillPackIdPattern.source.slice(1, -1)).replaceAll('/', '\\/')}\\/[A-Za-z0-9._-]+(?:\\/[A-Za-z0-9._-]+)*$`,
);
