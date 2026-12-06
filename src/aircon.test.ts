import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as hap from '@homebridge/hap-nodejs';
import type { PlatformAccessory } from 'homebridge';

import { AirconAccessory } from './aircon.js';
import { airconView, type AcProtocol, type AirconRequest } from './devices/aircon.js';
import type { HomeControllersPlatform } from './platform.js';

const { Accessory, Characteristic, HapStatusError, Service, uuid } = hap;
/* HAPStatus is a const enum in the typings; the runtime object is what the accessory reads. */
const HAPStatus = (hap as unknown as { HAPStatus: object }).HAPStatus;

/* AirconAccessory on the real HAP library, with a platform that records the requests instead of publishing. */
function harness(unit: string, protocol: AcProtocol, doc: Record<string, unknown>) {
  const sent: AirconRequest[] = [];
  const platform = {
    Service, Characteristic,
    api: { hap: { HapStatusError, HAPStatus } },
    log: { warn: () => undefined, info: () => undefined, debug: () => undefined },
    publishAirconRequest: async (_unit: string, _name: string, request: AirconRequest) => {
      sent.push(request);
    },
  } as unknown as HomeControllersPlatform;
  const accessory = new Accessory('Klimatyzator', uuid.generate(unit)) as unknown as PlatformAccessory;
  const handler = new AirconAccessory(platform, accessory, unit, 'Klimatyzator', protocol, `ac:${unit}`);
  handler.update(airconView({ ts: 1, unit, ...doc }, protocol)!, true);
  const heaterCooler = (accessory as unknown as InstanceType<typeof Accessory>).getService(Service.HeaterCooler)!;
  const fanAuto = (accessory as unknown as InstanceType<typeof Accessory>).getServiceById(Service.Switch, 'fan-auto')!;
  const set = async (service: InstanceType<typeof Service>, characteristic: Parameters<typeof service.getCharacteristic>[0],
    value: number | boolean) => service.getCharacteristic(characteristic)!.handleSetRequest(value);
  const flush = () => new Promise((resolve) => setTimeout(resolve, 600));
  return { sent, handler, heaterCooler, fanAuto, set, flush };
}

const OFF_FAN_ONLY = { power: false, mode: 'fan_only', target_c: 23, indoor_c: 21.7, fan_speed: 'auto', compressor_hz: 0 };
const DRYING = { power: true, mode: 'dry', target_c: 22, indoor_c: 21, fan_speed: 'medium', compressor_hz: 0 };

test('switching on from fan-only sends the mode the tile shows', async () => {
  const h = harness('living', 'midea', OFF_FAN_ONLY);
  await h.set(h.heaterCooler, Characteristic.Active, Characteristic.Active.ACTIVE);
  await h.flush();
  assert.deepEqual(h.sent, [{ power: true, mode: 'auto' }]);
});

test('switching on from heat sends power alone', async () => {
  const h = harness('study', 'tuya', { ...OFF_FAN_ONLY, mode: 'heat', fan_speed: 'low' });
  await h.set(h.heaterCooler, Characteristic.Active, Characteristic.Active.ACTIVE);
  await h.flush();
  assert.deepEqual(h.sent, [{ power: true }]);
});

test('a temperature tap while drying sends no mode', async () => {
  const h = harness('living', 'midea', DRYING);
  await h.set(h.heaterCooler, Characteristic.TargetHeaterCoolerState, Characteristic.TargetHeaterCoolerState.AUTO);
  await h.set(h.heaterCooler, Characteristic.HeatingThresholdTemperature, 23.5);
  await h.flush();
  assert.deepEqual(h.sent, [{ targetC: 23.5 }]);
});

test('a slider drag goes out as one request with the last value', async () => {
  const h = harness('living', 'midea', DRYING);
  await h.set(h.heaterCooler, Characteristic.RotationSpeed, 30);
  await h.set(h.heaterCooler, Characteristic.RotationSpeed, 47);
  await h.flush();
  assert.deepEqual(h.sent, [{ fanSpeed: 47 }]);
});

test('the auto switch sends auto; the study snaps the slider to its steps', async () => {
  const living = harness('living', 'midea', DRYING);
  await living.set(living.fanAuto, Characteristic.On, true);
  const study = harness('study', 'tuya', { ...DRYING, mode: 'heat', fan_speed: 'low' });
  await study.set(study.heaterCooler, Characteristic.RotationSpeed, 40);
  await living.flush();
  assert.deepEqual(living.sent, [{ fanSpeed: 'auto' }]);
  assert.deepEqual(study.sent, [{ fanSpeed: 50 }]);
});

test('unreachable: no request goes out', async () => {
  const h = harness('study', 'tuya', DRYING);
  h.handler.setReachable(false);
  await assert.rejects(h.set(h.heaterCooler, Characteristic.Active, Characteristic.Active.INACTIVE));
  await h.flush();
  assert.deepEqual(h.sent, []);
});
