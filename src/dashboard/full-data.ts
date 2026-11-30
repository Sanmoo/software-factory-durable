import { html, type Html } from './html.js';

/**
 * The "Dados completos" pairs: every leaf of `value` as key path and value, except the paths the screen already placed. A placed path
 * names a field or a whole subtree, with `*` standing for any array index (`works.*.activities.*.tokens`).
 */
export function fullData(value: unknown, placed: ReadonlySet<string>, summary = 'Dados completos'): Html {
  const pairs: Html[] = [];
  const walk = (item: unknown, path: string[]) => {
    if (placed.has(path.map(key => (/^\d+$/.test(key) ? '*' : key)).join('.'))) return;
    const entries = Array.isArray(item)
      ? item.map((child, index) => [String(index), child] as const)
      : item && typeof item === 'object'
        ? Object.entries(item)
        : null;
    if (entries === null || entries.length === 0)
      pairs.push(
        html`<dt>${path.join('.')}</dt>
          <dd>${entries === null ? JSON.stringify(item) : Array.isArray(item) ? '[]' : '{}'}</dd>`,
      );
    else for (const [key, child] of entries) walk(child, [...path, key]);
  };
  walk(value, []);
  return html`<details>
    <summary>${summary}</summary>
    <dl class="kv">${pairs}</dl>
  </details>`;
}
