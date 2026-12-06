import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  AC_UNITS, airconPayload, airconView, currentState, mergeRequests, requestedFan, requestedTarget,
} from './aircon.js';

const midea = {
  ts: 1796597629, unit: 'living', power: true, mode: 'heat', target_c: 22.0, indoor_c: 20.5, fan_speed: 'medium',
  compressor_hz: 48, error_code: 0,
};
const study = {
  ts: 1796597639, unit: 'study', power: true, mode: 'heat', target_c: 22.0, indoor_c: 20.5, fan_speed: 'low',
  compressor_hz: null, error_code: 0, raw: { 1: true },
};

test('the three units and their names', () => {
  assert.deepEqual(AC_UNITS.living, { name: 'Klimatyzator salon', protocol: 'midea' });
  assert.deepEqual(AC_UNITS.bedroom, { name: 'Klimatyzator sypialnia', protocol: 'midea' });
  assert.deepEqual(AC_UNITS.study, { name: 'Klimatyzator gabinet', protocol: 'tuya' });
});

test('a Midea state document', () => {
  assert.deepEqual(airconView(midea, 'midea'), {
    tsMs: 1796597629000, power: true, mode: 'heat', targetC: 22, indoorC: 20.5, fanAuto: false, fanPercent: 60,
    compressorHz: 48,
  });
});

test('fan names and custom speeds', () => {
  const fan = (fan_speed: unknown, protocol: 'midea' | 'tuya') => {
    const view = airconView({ ...midea, fan_speed }, protocol);
    return [view?.fanAuto, view?.fanPercent];
  };
  assert.deepEqual(fan('silent', 'midea'), [false, 20]);
  assert.deepEqual(fan('low', 'midea'), [false, 40]);
  assert.deepEqual(fan('high', 'midea'), [false, 80]);
  assert.deepEqual(fan('max', 'midea'), [false, 100]);
  assert.deepEqual(fan('47', 'midea'), [false, 47]);
  assert.deepEqual(fan('auto', 'midea'), [true, null]);
  assert.deepEqual(fan('low', 'tuya'), [false, 25]);
  assert.deepEqual(fan('mid', 'tuya'), [false, 50]);
  assert.deepEqual(fan('high', 'tuya'), [false, 75]);
  assert.deepEqual(fan('strong', 'tuya'), [false, 100]);
  assert.deepEqual(fan(null, 'tuya'), [false, null]);
});

test('something else is not a state document', () => {
  assert.equal(airconView(null, 'midea'), null);
  assert.equal(airconView('online', 'midea'), null);
  assert.equal(airconView({ temperature_c: 21 }, 'midea'), null);
});

test('current state', () => {
  const view = (doc: object, protocol: 'midea' | 'tuya') => airconView({ ...midea, ...doc }, protocol)!;
  assert.equal(currentState(view({ power: false }, 'midea'), 'midea'), 'inactive');
  assert.equal(currentState(view({}, 'midea'), 'midea'), 'heating');
  assert.equal(currentState(view({ compressor_hz: 0 }, 'midea'), 'midea'), 'idle');
  assert.equal(currentState(view({ mode: 'cool' }, 'midea'), 'midea'), 'cooling');
  assert.equal(currentState(view({ mode: 'dry' }, 'midea'), 'midea'), 'idle');
  assert.equal(currentState(view({ mode: 'auto', indoor_c: 24 }, 'midea'), 'midea'), 'cooling');
  assert.equal(currentState(airconView(study, 'tuya')!, 'tuya'), 'heating');
  assert.equal(currentState(airconView({ ...study, indoor_c: 22.5 }, 'tuya')!, 'tuya'), 'idle');
  assert.equal(currentState(airconView({ ...study, mode: 'cool', indoor_c: 23 }, 'tuya')!, 'tuya'), 'cooling');
});

test('set points: 0.5 °C on Midea, whole degrees on the study, 16-30', () => {
  assert.equal(requestedTarget(21.3, 'midea'), 21.5);
  assert.equal(requestedTarget(21.2, 'midea'), 21);
  assert.equal(requestedTarget(35, 'midea'), 30);
  assert.equal(requestedTarget(21.5, 'tuya'), 22);
  assert.equal(requestedTarget(21.4, 'tuya'), 21);
  assert.equal(requestedTarget(10, 'tuya'), 16);
});

test('fan requests: smooth on Midea, steps on the study, 0 never switches off', () => {
  assert.equal(requestedFan(47, 'midea'), 47);
  assert.equal(requestedFan(47.6, 'midea'), 48);
  assert.equal(requestedFan(0, 'midea'), 1);
  assert.equal(requestedFan(0, 'tuya'), 25);
  assert.equal(requestedFan(37, 'tuya'), 25);
  assert.equal(requestedFan(38, 'tuya'), 50);
  assert.equal(requestedFan(88, 'tuya'), 100);
});

test('merged requests keep the latest value per field', () => {
  assert.deepEqual(mergeRequests({ fanSpeed: 30, targetC: 21 }, { fanSpeed: 45 }), { fanSpeed: 45, targetC: 21 });
});

test('payloads carry only the fields asked for', () => {
  assert.deepEqual(JSON.parse(airconPayload({ targetC: 21.5 }, 1796600000999)),
    { ts: 1796600000, source: 'apple', target_c: 21.5 });
  assert.deepEqual(JSON.parse(airconPayload({ power: true, mode: 'cool', fanSpeed: 'auto' }, 1796600000000)),
    { ts: 1796600000, source: 'apple', power: true, mode: 'cool', fan_speed: 'auto' });
});
