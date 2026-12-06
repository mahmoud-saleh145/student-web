export const REDGE_DIAGNOSTIC_VIDEO = 'cmwl06vfd00ciev01t4yyk7dv';
export const REDGE_DIAGNOSTIC_HEADER = 'x-redge-trace-id';
export const REDGE_DIAGNOSTIC_ACTIVE = () => Date.now() < Date.parse('2026-12-08T00:00:00Z');

export function redgeDiagnosticId(value: string | null | undefined): string | undefined {
  return value && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
    ? value : undefined;
}

export function redgeResponseMetadata(status?: number, contentType?: string, bytes?: number) {
  return {
    status: typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
    contentType: /^application\/json(?:\s*;|$)/i.test(contentType ?? '') ? 'json' : 'other',
    bytes: typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= 1_048_576 ? bytes : null,
  };
}
