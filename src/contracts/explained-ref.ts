// The vocabulary of the refs a read leaves out because a record of the Factory already explains them: the port of one remote read shares it
// with Control, so the read that skips a ref and the rule that decides the ref compare the same shape the same way.

/** A ref a record of the Factory explains, with the tips that explain it (`null`: the ref is gone). */
export type ExplainedRef = { ref: string; tips: readonly (string | null)[] };

/** Whether `ref`, at `tip` (`null`: gone), is one of the refs `explained` explains: this is the tip its record names. */
export const explainsRef = (explained: readonly ExplainedRef[], ref: string, tip: string | null): boolean =>
  explained.some(item => item.ref === ref && item.tips.includes(tip));
