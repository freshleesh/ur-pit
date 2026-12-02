import {
  decodeMsg,
  encodeClientMsg,
  parseUrtel,
  PROTOCOL_VERSION,
  type UrtelParseResult,
} from './postcard';
import type { ClientMsg, Msg } from './types';

export { PROTOCOL_VERSION };
export type { UrtelParseResult };

/**
 * Codec boundary for live WS binary frames and dropped `.urtel` recordings.
 * Currently uses the zero-dependency TypeScript `postcard` implementation;
 * can swap to `ur-telemetry-wasm` in this single file if needed.
 */
export function decodeTelemetryFrame(payload: ArrayBuffer | Uint8Array | string): Msg {
  if (typeof payload === 'string') {
    return JSON.parse(payload) as Msg;
  }
  const u8 = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  return decodeMsg(u8);
}

export function encodeTelemetryClientMsg(msg: ClientMsg): Uint8Array {
  return encodeClientMsg(msg);
}

export function decodeUrtelBuffer(buffer: ArrayBuffer): UrtelParseResult {
  return parseUrtel(buffer);
}
