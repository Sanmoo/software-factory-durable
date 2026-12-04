/** `{ [key]: value }` when the value is present and nothing otherwise: an optional policy field that is absent stays absent, never `undefined`. */
export const present = <Key extends string, Value>(key: Key, value: Value | undefined): { [Name in Key]?: Value } =>
  (value === undefined ? {} : { [key]: value }) as { [Name in Key]?: Value };
