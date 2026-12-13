import type { WireResponseEnvelope } from '../../vendor/harness-spi/types.mts';

interface WireFailure {
  readonly code: string;
  readonly message: string;
  readonly retryable?: boolean;
}
interface ExecMeta {
  readonly provider: string;
  readonly transport: 'exec';
}
type ExecResponse = ExecMeta & (
  | { readonly ok: true; readonly result: object }
  | { readonly ok: false; readonly error: WireFailure }
);

function failure(value: unknown): value is WireFailure {
  return typeof value === 'object' && value !== null && 'code' in value && typeof value.code === 'string' &&
    'message' in value && typeof value.message === 'string' &&
    (!('retryable' in value) || typeof value.retryable === 'boolean');
}

export function decodeResponse(raw: string, id: string, provider: string): ExecResponse {
  const meta: ExecMeta = { provider, transport: 'exec' };
  const invalid: ExecResponse = { ...meta, ok: false, error: { code: 'PROTOCOL', message: 'Invalid SPI response.' } };
  const line = raw.trim();
  if (line.includes('\n')) return invalid;
  let frame: unknown;
  try { frame = JSON.parse(line); } catch { return invalid; }
  if (!frame || typeof frame !== 'object' || !('spi' in frame) || frame.spi !== '0.2' ||
      !('id' in frame) || frame.id !== id || !('provider' in frame) || frame.provider !== provider ||
      !('ok' in frame)) return invalid;
  if (frame.ok === false && 'error' in frame && !('result' in frame) && failure(frame.error)) {
    const { code, message, retryable } = frame.error;
    return { ...meta, ok: false, error: { code, message, ...(retryable === undefined ? {} : { retryable }) } };
  }
  if (frame.ok !== true || 'error' in frame || !('result' in frame) || !frame.result ||
      typeof frame.result !== 'object' || Array.isArray(frame.result)) return invalid;
  const response = { spi: frame.spi, id, provider, ok: true, result: frame.result } satisfies WireResponseEnvelope<object>;
  return { ...meta, ok: response.ok, result: response.result };
}
