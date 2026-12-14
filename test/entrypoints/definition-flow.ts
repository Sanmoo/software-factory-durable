import type { GitHubScope } from '../../src/contracts/index.js';
import type {
  AccessDependencies,
  AdapterExecutionPorts,
  ConfiguredRepository,
  FactoryDefinitionInForce,
  FactoryDefinitionPort,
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

/** What one Factory definition declares: the executable repositories, the dependency-only ones and the Ticket sources. */
export type DefinitionContent = {
  repositories: readonly ConfiguredRepository[];
  dependencyRepositories?: readonly GitHubScope[];
  sources?: readonly { tracker: 'github'; repository: string; discover: boolean }[];
};

export function definitionFlow(context: { root: string; ports: AdapterExecutionPorts; access: AccessDependencies; content: DefinitionContent }): {
  port: FactoryDefinitionPort;
  commit: () => string;
  publish: (content: DefinitionContent) => void;
} {
  const commitOf = (sequence: number) => String(sequence).repeat(40);
  const composition = (content: DefinitionContent): FactoryDefinitionInForce => ({
    execution: context.ports,
    access: {
      ...context.access,
      repositories: [...content.repositories],
      dependencyRepositories: [...(content.dependencyRepositories ?? [])],
      sources: [...(content.sources ?? [])],
    },
  });
  const textOf = (content: DefinitionContent) =>
    JSON.stringify({
      schemaVersion: 1,
      models: definitionModels,
      repositories: content.repositories.map(({ repository, base, installationId, workflows }) => ({ repository, base, installationId, workflows })),
      dependencyRepositories: (content.dependencyRepositories ?? []).map(({ repository, installationId }) => ({ repository, installationId })),
      ticketSources: (content.sources ?? []).map(({ tracker, repository, discover }) => ({ tracker, repository, discover })),
    });
  let tip = { commit: commitOf(1), content: context.content };
  let sequence = 1;
  const compose: FactoryDefinitionComposer<FactoryDefinitionInForce> = async definition => ({
    status: 'composed',
    composed: composition({
      repositories: definition.repositories,
      dependencyRepositories: definition.dependencyRepositories.map(entry => ({ ...entry, workflows: false })),
      sources: definition.ticketSources.filter(source => source.tracker === 'github'),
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
    commit: () => tip.commit,
    /** Merges another definition into the branch: the next polling cycle reads it and applies it. */
    publish: (content: DefinitionContent) => {
      sequence += 1;
      tip = { commit: commitOf(sequence), content };
    },
  };
}
