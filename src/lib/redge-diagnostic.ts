export const REDGE_DIAGNOSTIC_VIDEO = 'cmv1inl46000beh01a2xe4ele';
export const REDGE_DIAGNOSTIC_HEADER = 'x-redge-trace-id';
// Limit the production trace to the supervised legacy preview investigation.
export const REDGE_DIAGNOSTIC_ACTIVE = (now = Date.now()) => now < Date.parse('2026-12-11T00:00:00Z');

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

export function redgeHttpFailure(detail: { code?: unknown; data?: unknown } | null | undefined) {
  const error = detail?.code === 6007 && Array.isArray(detail.data)
    ? detail.data[0] as typeof detail
    : detail;
  const data = error?.code === 1001 && Array.isArray(error.data) ? error.data : [];
  const requestType = data[4];
  return {
    status: redgeResponseMetadata(data[1]).status,
    requestType: typeof requestType === 'number' && Number.isInteger(requestType) &&
      requestType >= 0 && requestType <= 20 ? requestType : null,
  };
}
