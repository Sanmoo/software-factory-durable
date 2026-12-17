import type { BootUsageReport } from '../../contracts/index.js';
import type { AdapterExecutionPorts, ExecutionPorts, SandboxAdapterPort, SandboxPort } from '../types.js';

/** The execution ports Control runs on, checked to list at least one Sandbox adapter. */
export function adapterPorts(execution: AdapterExecutionPorts | undefined): AdapterExecutionPorts | undefined {
  if (execution && !execution.sandboxes.length) throw new Error('SANDBOX_ADAPTERS_EMPTY: the execution ports list no Sandbox adapter');
  return execution;
}

/** The names of the installation's Sandbox adapters, in the order of preference (none without execution ports). */
export const adapterNames = (ports: AdapterExecutionPorts | undefined) => ports?.sandboxes.map(item => item.adapter) ?? [];
/** The installation's capacity: the sum of the Slots of its Sandbox adapters. */
export const installationCapacity = (ports: AdapterExecutionPorts | undefined) => ports?.sandboxes.reduce((sum, item) => sum + item.capacity, 0) ?? 0;

/** Why the Sandbox of an Execution cannot be asked: it names no adapter, or the configuration no longer lists the one it names. */
export type SandboxUnreachable = 'SANDBOX_ADAPTER_NOT_RECORDED' | 'SANDBOX_ADAPTER_NOT_CONFIGURED';
/** The Sandbox of the adapter an Execution ran on, or why it cannot be asked. */
export type RecordedSandbox = { sandbox: SandboxPort; unreachable: null } | { sandbox: null; unreachable: SandboxUnreachable };

/** The configured adapter an Execution names, or why there is none: never another adapter in its place. */
const configuredAdapter = (ports: AdapterExecutionPorts, adapter: string | undefined): SandboxAdapterPort | SandboxUnreachable =>
  adapter === undefined ? 'SANDBOX_ADAPTER_NOT_RECORDED' : (ports.sandboxes.find(item => item.adapter === adapter) ?? 'SANDBOX_ADAPTER_NOT_CONFIGURED');

/**
 * The ports bound to the adapter an Execution was admitted on: the only way Control reaches a Sandbox. An adapter that is not configured,
 * or none at all, is refused, never replaced by another one.
 */
export function onAdapter(ports: AdapterExecutionPorts, adapter: string | undefined): ExecutionPorts {
  const found = configuredAdapter(ports, adapter);
  if (typeof found === 'string') throw new Error(found === 'SANDBOX_ADAPTER_NOT_CONFIGURED' ? `${found}: ${adapter}` : found);
  return { ...ports, sandbox: found.sandbox, configuration: found.configuration, capacity: found.capacity };
}

/**
 * The Sandbox of the adapter an Execution ran on, or why it cannot be asked. An Execution recorded before storage format 5 names no
 * adapter, and its adapter is never inferred; an adapter retired from the configuration is never replaced by another one. Either way
 * what a Sandbox would report of that Execution is unknown, never read elsewhere.
 */
export function recordedSandbox(ports: AdapterExecutionPorts, execution: { adapter?: string | undefined } | undefined): RecordedSandbox {
  const found = configuredAdapter(ports, execution?.adapter);
  return typeof found === 'string' ? { sandbox: null, unreachable: found } : { sandbox: found.sandbox, unreachable: null };
}
/** The consumption of an environment whose Sandbox cannot be asked: unavailable, with the reason. */
export const unreachableUsage = (code: SandboxUnreachable): BootUsageReport => ({ status: 'unavailable', code });
/** The consumption of an environment whose Execution names no adapter: unavailable, never read from another adapter. */
export const unrecordedUsage: BootUsageReport = unreachableUsage('SANDBOX_ADAPTER_NOT_RECORDED');
