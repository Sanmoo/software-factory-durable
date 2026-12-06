import type { AdapterExecutionPorts, ExecutionPorts, SandboxAdapterPort } from '../types.js';

/**
 * The execution ports Control runs on (ADR 0011): the installation's Sandbox adapters as an ordered list, and the single-port fields bound
 * to the first adapter of the list. An operation on a recorded Execution goes through `onAdapter` with the Execution's own adapter.
 */
export type AdapterPorts = ExecutionPorts & { sandboxes: readonly SandboxAdapterPort[] };

/** The ordered list of Sandbox adapters, with the single-port fields bound to the first one. */
export function adapterPorts(execution: AdapterExecutionPorts | undefined): AdapterPorts | undefined {
  if (!execution) return undefined;
  const [first] = execution.sandboxes;
  if (!first) throw new Error('SANDBOX_ADAPTERS_EMPTY: the execution ports list no Sandbox adapter');
  return bound(execution, first);
}

const bound = (ports: AdapterExecutionPorts, adapter: SandboxAdapterPort): AdapterPorts => ({
  ...ports,
  sandbox: adapter.sandbox,
  configuration: adapter.configuration,
  capacity: adapter.capacity,
});

/** The names of the installation's Sandbox adapters, in the order of preference (none without execution ports). */
export const adapterNames = (ports: AdapterPorts | undefined) => ports?.sandboxes.map(item => item.adapter) ?? [];
/** The installation's capacity: the sum of the Slots of its Sandbox adapters. */
export const installationCapacity = (ports: AdapterPorts | undefined) => ports?.sandboxes.reduce((sum, item) => sum + item.capacity, 0) ?? 0;

/**
 * The ports bound to the adapter an Execution runs on. An Execution recorded before storage format 5 names none: the first adapter. An
 * adapter that is not configured is refused, never replaced by another one.
 */
export function onAdapter(ports: AdapterPorts, adapter: string | undefined): AdapterPorts {
  if (adapter === undefined) return ports;
  const found = ports.sandboxes.find(item => item.adapter === adapter);
  if (!found) throw new Error(`SANDBOX_ADAPTER_NOT_CONFIGURED: ${adapter}`);
  return bound(ports, found);
}
