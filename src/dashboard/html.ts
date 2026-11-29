/** Markup the Painel trusts: only the `html` template below builds it (an ESLint rule refuses any other construction). */
class Html {
  readonly #text: string;
  constructor(text: string) {
    this.#text = text;
  }
  toString(): string {
    return this.#text;
  }
}
export type { Html };

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (text: string) => text.replace(/[&<>"']/g, character => entities[character]!);

export type Interpolation = Html | string | number | boolean | null | undefined | readonly Interpolation[];
const render = (value: Interpolation): string =>
  value instanceof Html
    ? String(value)
    : Array.isArray(value)
      ? value.map(render).join('')
      : value === null || value === undefined || value === false
        ? ''
        : escape(String(value));

/** Escapes every interpolation except nested `Html`; `null`, `undefined` and `false` render nothing, so a condition can stand inline. */
export function html(strings: TemplateStringsArray, ...values: Interpolation[]): Html {
  return new Html(strings.reduce((text, part, index) => text + render(values[index - 1]!) + part));
}
