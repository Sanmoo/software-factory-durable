import type { GitHubScope } from '../../src/contracts/index.js';
import type {
  AccessDependencies,
  AdapterExecutionPorts,
  ConfiguredRepository,
  FactoryDefinitionInForce,
  FactoryDefinitionPort,
  TicketSource,
} from '../../src/control/index.js';
import { liveFactoryDefinition, type FactoryDefinitionComposer } from '../../src/entrypoints/factory-definition.js';

// The definition branch of a repository as the flows drive it: the PRODUCTION port with its tip reader and its composer supplied here, never a
// double of the module. `readTip` answers the text the test last published and the composer derives the composition of the Control from that
// text, so what becomes the definition in force is the document's own repositories and Ticket sources.

/** The models a Factory definition of these flows declares: the schema validates them, the composition of the flow does not use them. */
const definitionModels = {
  builder: { provider: 'synthetic', model: 'definition-model' },
  standards: { provider: 'synthetic', model: 'definition-model' },
  spec: { provider: 'synthetic', model: 'definition-model' },
  triager: { provider: 'synthetic', model: 'definition-model' },
};

/**
 * A Jira Ticket source as the definition declares it: the site and the project, the credential file the document cites and the routes that
 * send each component to an executable repository.
 */
export type JiraSourceContent = {
  tracker: 'jira';
  discover: boolean;
  siteId: string;
  url: string;
  email: string;
  tokenFile: string;
  projectId: string;
  label: string;
  routes: readonly { componentId: string; repository: string }[];
};
/** A Ticket source as the definition declares it. */
export type SourceContent = { tracker: 'github'; repository: string; discover: boolean } | JiraSourceContent;

/** What one Factory definition declares: the executable repositories, the dependency-only ones and the Ticket sources. */
export type DefinitionContent = {
  repositories: readonly ConfiguredRepository[];
  dependencyRepositories?: readonly GitHubScope[];
  sources?: readonly SourceContent[];
};

export function definitionFlow(context: { root: string; ports: AdapterExecutionPorts; access: AccessDependencies; content: DefinitionContent }): {
  port: FactoryDefinitionPort;
  publish: (content: DefinitionContent) => void;
} {
  const commitOf = (sequence: number) => String(sequence).repeat(40);
  /** What the Control gets of a Ticket source: the shape it reads, without the credential file the document cites. */
  const ticketSource = (source: SourceContent): TicketSource =>
    source.tracker === 'github'
      ? { tracker: 'github', repository: source.repository, discover: source.discover }
      : {
          tracker: 'jira',
          siteId: source.siteId,
          url: source.url,
          projectId: source.projectId,
          label: source.label,
          discover: source.discover,
          routes: source.routes.map(route => ({ componentId: route.componentId, repository: route.repository })),
        };
  const composition = (content: DefinitionContent): FactoryDefinitionInForce => ({
    execution: context.ports,
    access: {
      ...context.access,
      repositories: [...content.repositories],
      dependencyRepositories: [...(content.dependencyRepositories ?? [])],
      sources: (content.sources ?? []).map(ticketSource),
    },
  });
  const textOf = (content: DefinitionContent) =>
    JSON.stringify({
      schemaVersion: 1,
      models: definitionModels,
      repositories: content.repositories.map(({ repository, base, installationId, workflows }) => ({ repository, base, installationId, workflows })),
      dependencyRepositories: (content.dependencyRepositories ?? []).map(({ repository, installationId }) => ({ repository, installationId })),
      ticketSources: (content.sources ?? []).map(source =>
        source.tracker === 'github'
          ? { tracker: 'github', repository: source.repository, discover: source.discover }
          : {
              tracker: 'jira',
              discover: source.discover,
              siteId: source.siteId,
              url: source.url,
              email: source.email,
              tokenFile: source.tokenFile,
              projectId: source.projectId,
              label: source.label,
              routes: source.routes.map(route => ({ componentId: route.componentId, repository: route.repository })),
            },
      ),
    });
  let tip = { commit: commitOf(1), content: context.content };
  let sequence = 1;
  const compose: FactoryDefinitionComposer<FactoryDefinitionInForce> = async definition => ({
    status: 'composed',
    composed: composition({
      repositories: definition.repositories,
      dependencyRepositories: definition.dependencyRepositories.map(entry => ({ ...entry, workflows: false })),
      sources: definition.ticketSources.map(source =>
        source.tracker === 'github'
          ? { tracker: 'github', repository: source.repository, discover: source.discover }
          : {
              tracker: 'jira',
              discover: source.discover,
              siteId: source.siteId,
              url: source.url,
              email: source.email,
              tokenFile: source.tokenFile,
              projectId: source.projectId,
              label: source.label,
              routes: source.routes.map(route => ({ componentId: route.componentId, repository: route.repository })),
            },
      ),
    }),
  });
  const port = liveFactoryDefinition(
    context.root,
    { report: { repository: 'acme/factory-definition', branch: 'main', installationId: 7, commit: tip.commit }, composed: composition(tip.content) },
    async () => ({ kind: 'read' as const, commit: tip.commit, text: textOf(tip.content) }),
    compose,
  );
  return {
    port,
    /** Merges another definition into the branch: the next polling cycle reads it and applies it. */
    publish: (content: DefinitionContent) => {
      sequence += 1;
      tip = { commit: commitOf(sequence), content };
    },
  };
}
