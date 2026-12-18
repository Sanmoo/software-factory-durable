// The shared reading of the Retro texts the Retrospector and the Operator read: one line of text without a path of the Host. Pure, with
// no dependency of its own, so every Retro rule can use it without closing a cycle.

/** An absolute path of the Host, in a text a person wrote (a Reviewer's finding, a Correction's subject): never in the Retro texts. */
const hostPath = /(?<![:\w/])\/(?:[\w.-]+\/?)+/g;

/** The text without the absolute paths it may carry, so a Retro text never names one: a URL and a relative path are kept as they are. */
export const withoutHostPaths = (text: string) => text.replace(hostPath, '<path>');
/** Whether a text names no absolute path of the Host. */
export const hostPathFree = (text: string) => withoutHostPaths(text) === text;

/** One line of text without a path of the Host or a line break: the shared reading of every Retro text the Operator reads. */
export const oneLine = (text: string) =>
  withoutHostPaths(text)
    .replace(/[\r\n]+/g, ' ')
    .trim();
