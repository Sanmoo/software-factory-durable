/** The most characters the `detail` of a failure holds: the cause behind its stable code, on one line. */
export const failureDetailLimit = 256;
/** The cause of a failure as its `detail`: one line (whitespace and control characters collapsed), cut at `failureDetailLimit`. */
export const failureDetail = (text: string) =>
  text
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim()
    .slice(0, failureDetailLimit);
/** Whether a text received from elsewhere already is a `detail`: one line of at most `failureDetailLimit` characters, never cut here. */
export const isFailureDetail = (text: string) => text.length > 0 && text.length <= failureDetailLimit && !/\p{Cc}/u.test(text);
