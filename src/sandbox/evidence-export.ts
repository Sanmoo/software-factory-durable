export type EvidenceExport = { status: 'success'; files: number; bytes: number } | { status: 'absent' } | { status: 'failure'; code: string };
