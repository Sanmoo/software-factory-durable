// The fixed resend request the Factory sends back to the same session when a role's result is outside the format: it names the error and
// asks for only the whole result again, never to redo the work nor to repeat the refused text. Pure: the caller passes the words each role
// uses for its result and its work.

export type ResubmissionWords = {
  /** What is refused: the Opinion or the result. */
  result: string;
  /** What the agent was doing: the review or the investigation. */
  work: string;
  /** How the agent sends the whole result again, in the sentence that asks for it. */
  again: string;
  /** What the request calls the refused output: the message or the result. */
  refused: string;
};

/** The fixed resend request of a refused result: the error in `head`, and then only the whole result again in the format the agent has. */
export function resubmissionRequestText(head: string, words: ResubmissionWords): string {
  return (
    `${head} Send ONLY the whole ${words.result} again, ${words.again}: do not redo the ${words.work}, do not read the inputs ` +
    `again, and do not repeat, quote or repair the refused ${words.refused}. Your tools stay available if one detail is needed, and the ` +
    `${words.work} you already did is what the new ${words.result} states.`
  );
}
