import type { BootUsageReport } from '../../contracts/index.js';
import type { AdapterExecutionPorts, ExecutionPorts, SandboxPort } from '../types.js';

/** The execution ports Control runs on, checked to list at least one Sandbox adapter. */
export function adapterPorts(execution: AdapterExecutionPorts | undefined): AdapterExecutionPorts | undefined {
  if (execution && !execution.sandboxes.length) throw new Error('SANDBOX_ADAPTERS_EMPTY: the execution ports list no Sandbox adapter');
  return execution;
}

/** The names of the installation's Sandbox adapters, in the order of preference (none without execution ports). */
export const adapterNames = (ports: AdapterExecutionPorts | undefined) => ports?.sandboxes.map(item => item.adapter) ?? [];
/** The installation's capacity: the sum of the Slots of its Sandbox adapters. */
export const installationCapacity = (ports: AdapterExecutionPorts | undefined) => ports?.sandboxes.reduce((sum, item) => sum + item.capacity, 0) ?? 0;

/**
 * The ports bound to the adapter an Execution was admitted on: the only way Control reaches a Sandbox. An adapter that is not configured,
 * or none at all, is refused, never replaced by another one.
 */
export function onAdapter(ports: AdapterExecutionPorts, adapter: string | undefined): ExecutionPorts {
  if (adapter === undefined) throw new Error('SANDBOX_ADAPTER_NOT_RECORDED');
  const found = ports.sandboxes.find(item => item.adapter === adapter);
  if (!found) throw new Error(`SANDBOX_ADAPTER_NOT_CONFIGURED: ${adapter}`);
  return { ...ports, sandbox: found.sandbox, configuration: found.configuration, capacity: found.capacity };
}

/**
 * The Sandbox of the adapter an Execution ran on. An Execution recorded before storage format 5 names no adapter, and its adapter is never
 * inferred: null, so what a Sandbox would report of it is unknown.
 */
export const recordedSandbox = (ports: AdapterExecutionPorts, execution: { adapter?: string | undefined } | undefined): SandboxPort | null =>
  execution?.adapter === undefined ? null : onAdapter(ports, execution.adapter).sandbox;
/** What the adapter an Execution ran on declares; nothing for one that names no adapter. */
export const recordedCapabilities = (ports: AdapterExecutionPorts, execution: { adapter?: string | undefined } | undefined) =>
  recordedSandbox(ports, execution)?.capabilities;
/** The consumption of an environment whose Execution names no adapter: unavailable, never read from another adapter. */
export const unrecordedUsage: BootUsageReport = { status: 'unavailable', code: 'SANDBOX_ADAPTER_NOT_RECORDED' };
