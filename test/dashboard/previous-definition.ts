// The one shape the tests read of the main screen's line for the Executions still running under the Factory definition the installation
// replaced. It lives here, not in each test, so a change to the paragraph is a change in one place and no level pins other markup.

/**
 * The markup of the Painel's line of the Executions still running under the previous Factory definition; undefined while the Painel says
 * nothing about a previous definition.
 */
export const previousDefinitionLine = (page: string) => /<p class="note">([\s\S]*?Definição da fábrica anterior[\s\S]*?)<\/p>/.exec(page)?.[1];
