// A complete config.yaml of schema 4, shared by the configuration read in process and the doctor that reports it. The AWS profile name
// cannot exist, so a doctor process that runs the `aws` CLI never reaches a real account.
export const lambdaEntry = '{adapter: lambda, concurrency: 1, schemaVersion: 1, awsProfile: factory-test-no-such-profile, installation: acme}';
export const configuration = `schemaVersion: 4
models:
  builder: {provider: example, model: builder-model}
  standards: {provider: example, model: standards-model}
  spec: {provider: example, model: spec-model}
  triager: {provider: example, model: triager-model}
githubApp: {appId: 123, privateKeyFile: credentials/app.pem}
sandboxes:
  - ${lambdaEntry}
ticketSources:
  - {tracker: github, repository: owner/project, discover: true}
repositories:
  - repository: owner/project
    base: main
    installationId: 456
    workflows: false
`;
