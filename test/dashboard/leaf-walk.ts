// The escape and parity walks over a view: every text leaf (and, for parity, every number) replaced, with the paths replaced.
// `keep` names keys whose value stays as it is: discriminants and closed vocabularies the screen translates, or fields it leaves out.

export const hostile = `<script>alert("x")</script> & 'y'`;

type Leaf = { path: string; value: string | number };

function walk(value: unknown, replace: (leaf: Leaf) => unknown, path: string, keep: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map((child, index) => walk(child, replace, `${path}.${index}`, keep));
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, keep.has(key) ? child : walk(child, replace, path ? `${path}.${key}` : key, keep)]),
    );
  return typeof value === 'string' || typeof value === 'number' ? replace({ path, value }) : value;
}

/** The view with every text leaf replaced by the hostile payload. */
export function hostileView<T>(view: T, keep: ReadonlySet<string> = new Set()): T {
  return walk(view, ({ value }) => (typeof value === 'string' ? hostile : value), '', keep) as T;
}

/** The view with every text and number leaf replaced by a unique, URL-safe marker (a number stays a number), and each marker's path. */
export function markedView<T>(view: T, keep: ReadonlySet<string> = new Set()): { view: T; markers: Map<string, string> } {
  const markers = new Map<string, string>();
  const marked = walk(
    view,
    ({ path, value }) => {
      const marker = typeof value === 'string' ? `m${markers.size}q` : 7_000_000 + markers.size;
      markers.set(String(marker), path);
      return marker;
    },
    '',
    keep,
  ) as T;
  return { view: marked, markers };
}
