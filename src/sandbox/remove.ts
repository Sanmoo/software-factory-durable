export type ResourceRemoval = { resource: 'disk' | 'workspace' | 'artifacts' | 'runtime'; status: 'removed' | 'absent' | 'refused' | 'failed' };
export type RemoveResult =
  { status: 'success'; resources: ResourceRemoval[] } | { status: 'failure' | 'partial' | 'indeterminate'; code: string; resources: ResourceRemoval[] };
