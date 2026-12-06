import { asBoolean, asNumber, asRecord, asString } from '../signals.js';

/*
 * The air conditioners (ac-controller): ac-agent polls them every 60 s and publishes ac/<unit>/state; Apple Home
 * asks for a change on ac/<unit>/set (ac-controller docs/DATA.md). The owner approved four controls only: power,
 * mode (heat / cool / auto), the set point and the fan speed.
 */

export type AcProtocol = 'midea' | 'tuya';
export type AcMode = 'heat' | 'cool' | 'auto' | 'dry' | 'fan_only';
export type AcCurrentState = 'inactive' | 'idle' | 'heating' | 'cooling';

export const AC_UNITS: Record<string, { name: string; protocol: AcProtocol }> = {
  living: { name: 'Klimatyzator salon', protocol: 'midea' },
  bedroom: { name: 'Klimatyzator sypialnia', protocol: 'midea' },
  study: { name: 'Klimatyzator gabinet', protocol: 'tuya' },
};

export const AC_MIN_C = 16;
export const AC_MAX_C = 30;
export const REQUEST_SOURCE = 'apple';

/* Named fan speeds as slider positions. Midea's names are points on its own 1-100 scale (msmart-ng FanSpeed); the
 * study's Tuya module has four steps, spread over the slider. */
const FAN_PERCENT: Record<AcProtocol, Record<string, number>> = {
  midea: { silent: 20, low: 40, medium: 60, high: 80, max: 100 },
  tuya: { low: 25, mid: 50, high: 75, strong: 100 },
};
const TUYA_STEPS = [25, 50, 75, 100];
const MODES: readonly AcMode[] = ['heat', 'cool', 'auto', 'dry', 'fan_only'];

export interface AirconView {
  tsMs: number | null;
  power: boolean | null;
  mode: AcMode | null;
  targetC: number | null;
  indoorC: number | null;
  /** The unit picks the fan speed itself. */
  fanAuto: boolean;
  /** The fan as a slider position (1-100); null on auto or when unknown. */
  fanPercent: number | null;
  /** Midea only; null for the study, which does not report it. */
  compressorHz: number | null;
}

/** null when the document is not an ac-agent state document. */
export function airconView(value: unknown, protocol: AcProtocol): AirconView | null {
  const doc = asRecord(value);
  if (!('power' in doc) || !('unit' in doc)) {
    return null;
  }
  const ts = asNumber(doc.ts);
  const mode = asString(doc.mode);
  const fan = asString(doc.fan_speed);
  let fanPercent: number | null = null;
  if (fan !== null && fan !== 'auto') {
    fanPercent = FAN_PERCENT[protocol][fan] ?? (/^\d+$/.test(fan) ? Number(fan) : null);
  }
  return {
    tsMs: ts === null ? null : ts * 1000,
    power: asBoolean(doc.power),
    mode: MODES.includes(mode as AcMode) ? mode as AcMode : null,
    targetC: asNumber(doc.target_c),
    indoorC: asNumber(doc.indoor_c),
    fanAuto: fan === 'auto',
    fanPercent,
    compressorHz: asNumber(doc.compressor_hz),
  };
}

/*
 * What the unit is doing. Midea reports the compressor; the study does not, so it is judged from the room against
 * the set point. Auto heats below the set point and cools above it.
 */
export function currentState(view: AirconView, protocol: AcProtocol): AcCurrentState {
  if (view.power !== true) {
    return 'inactive';
  }
  const room = view.indoorC;
  const target = view.targetC;
  const direction = (): AcCurrentState => {
    if (view.mode === 'heat') {
      return 'heating';
    }
    if (view.mode === 'cool') {
      return 'cooling';
    }
    if (view.mode === 'auto' && room !== null && target !== null) {
      return room < target ? 'heating' : 'cooling';
    }
    return 'idle';
  };
  if (protocol === 'midea') {
    return (view.compressorHz ?? 0) > 0 ? direction() : 'idle';
  }
  if (room === null || target === null) {
    return 'idle';
  }
  const state = direction();
  if ((state === 'heating' && room < target) || (state === 'cooling' && room > target)) {
    return state;
  }
  return 'idle';
}

/** The agent's own rounding, so the value shown while the request is on its way is the one the unit gets. */
export function requestedTarget(celsius: number, protocol: AcProtocol): number {
  const c = Math.min(AC_MAX_C, Math.max(AC_MIN_C, celsius));
  return protocol === 'tuya' ? Math.floor(c + 0.5) : Math.floor(c * 2 + 0.5) / 2;
}

/** A slider position as the unit will take it; 0 is the lowest speed (Off is the tile's own switch). */
export function requestedFan(percent: number, protocol: AcProtocol): number {
  const p = Math.min(100, Math.max(1, Math.round(percent)));
  if (protocol === 'midea') {
    return p;
  }
  return TUYA_STEPS.reduce((best, step) => (Math.abs(step - p) < Math.abs(best - p) ? step : best));
}

export interface AirconRequest {
  power?: boolean;
  mode?: 'heat' | 'cool' | 'auto';
  targetC?: number;
  fanSpeed?: number | 'auto';
}

export function mergeRequests(a: AirconRequest, b: AirconRequest): AirconRequest {
  return { ...a, ...b };
}

export function airconPayload(request: AirconRequest, nowMs: number): string {
  const body: Record<string, unknown> = { ts: Math.floor(nowMs / 1000), source: REQUEST_SOURCE };
  if (request.power !== undefined) {
    body.power = request.power;
  }
  if (request.mode !== undefined) {
    body.mode = request.mode;
  }
  if (request.targetC !== undefined) {
    body.target_c = request.targetC;
  }
  if (request.fanSpeed !== undefined) {
    body.fan_speed = request.fanSpeed;
  }
  return JSON.stringify(body);
}
