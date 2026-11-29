// The escape and parity walks over a view: every text leaf (and, for parity, every number) replaced, with the paths replaced.

export const hostile = `<script>alert("x")</script> & 'y'`;

type Leaf = { path: string; value: string | number };

function walk(value: unknown, replace: (leaf: Leaf) => unknown, path: string): unknown {
  if (Array.isArray(value)) return value.map((child, index) => walk(child, replace, `${path}.${index}`));
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, walk(child, replace, path ? `${path}.${key}` : key)]));
  return typeof value === 'string' || typeof value === 'number' ? replace({ path, value }) : value;
}

/** The view with every text leaf replaced by the hostile payload. */
export function hostileView<T>(view: T): T {
  return walk(view, ({ value }) => (typeof value === 'string' ? hostile : value), '') as T;
}

/** The view with every text and number leaf replaced by a unique marker (a number stays a number), and each marker's path. */
export function markedView<T>(view: T): { view: T; markers: Map<string, string> } {
  const markers = new Map<string, string>();
  const marked = walk(
    view,
    ({ path, value }) => {
      const marker = typeof value === 'string' ? `@${markers.size}@` : 7_000_000 + markers.size;
      markers.set(String(marker), path);
      return marker;
    },
    '',
  ) as T;
  return { view: marked, markers };
}
