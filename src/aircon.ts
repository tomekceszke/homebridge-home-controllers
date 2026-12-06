import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import {
  AC_MAX_C, AC_MIN_C, currentState, mergeRequests, requestedFan, requestedTarget, type AcProtocol, type AirconRequest,
  type AirconView,
} from './devices/aircon.js';
import type { HomeControllersPlatform } from './platform.js';

/* ac-agent applies a request and polls the unit at once, so a state document confirms it within seconds; after
 * this long the document wins again, as for the thermostat. */
const CONFIRM_MS = 35_000;
/* A slider drag or a scene sends several characteristics at once: they go out as one request. */
const SEND_DELAY_MS = 500;

type Field = keyof AirconRequest;
type ControlMode = NonNullable<AirconRequest['mode']>;

interface Pending<T> {
  value: T;
  until: number;
}

/*
 * One air conditioner as a HomeKit HeaterCooler, with a linked Fanv2 "Nawiew" for the fan speed and a linked switch
 * "Nawiew auto". The Home app shows neither a HeaterCooler's own RotationSpeed nor a fan's auto/manual (both seen
 * 2026-12-07), but it does show the fan's slider and a linked switch. The fan's on/off is the unit's power. Like the
 * thermostat it only
 * asks: every change goes to ac/<unit>/set, and what is shown is ac-agent's state document, except while a request
 * waits for its confirmation.
 */
export class AirconAccessory {
  private readonly service: Service;
  private readonly fan: Service;
  private readonly fanAuto: Service;
  private view: AirconView | null = null;
  private reachable = false;
  private readonly pending: { [F in Field]?: Pending<NonNullable<AirconRequest[F]>> } = {};
  private outgoing: AirconRequest = {};
  private sendTimer?: NodeJS.Timeout;
  private expiry?: NodeJS.Timeout;
  /* HomeKit has no dry or fan-only mode: while the unit is in one, the last mode it can show stays on screen. */
  private lastMode: ControlMode = 'auto';
  private lastFanPercent: number;

  constructor(
    private readonly platform: HomeControllersPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly unit: string,
    private readonly name: string,
    private readonly protocol: AcProtocol,
    serial: string,
  ) {
    const { Service, Characteristic } = this.platform;
    this.lastFanPercent = protocol === 'tuya' ? 50 : 60;

    this.accessory.getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'Tomek Ceszke')
      .setCharacteristic(Characteristic.Model, 'ac-controller')
      .setCharacteristic(Characteristic.SerialNumber, serial);

    this.service = this.accessory.getService(Service.HeaterCooler) ?? this.accessory.addService(Service.HeaterCooler);
    this.service.setCharacteristic(Characteristic.Name, name);
    this.service.setPrimaryService(true);

    /* 1.5.0 had the slider on the HeaterCooler, where the Home app does not show it. */
    if (this.service.testCharacteristic(Characteristic.RotationSpeed)) {
      this.service.removeCharacteristic(this.service.getCharacteristic(Characteristic.RotationSpeed));
    }

    this.fan = this.accessory.getServiceById(Service.Fanv2, 'fan') ?? this.accessory.addService(Service.Fanv2, 'Nawiew', 'fan');
    this.fan.setCharacteristic(Characteristic.Name, 'Nawiew');
    if (!this.service.linkedServices.includes(this.fan)) {
      this.service.addLinkedService(this.fan);
    }
    this.fanAuto = this.accessory.getServiceById(Service.Switch, 'fan-auto')
      ?? this.accessory.addService(Service.Switch, 'Nawiew auto', 'fan-auto');
    this.fanAuto.setCharacteristic(Characteristic.Name, 'Nawiew auto');
    if (!this.service.linkedServices.includes(this.fanAuto)) {
      this.service.addLinkedService(this.fanAuto);
    }

    this.service.getCharacteristic(Characteristic.Active)
      .onGet(() => this.read(() => this.activeValue()))
      .onSet((value) => this.change('power', value === Characteristic.Active.ACTIVE));

    this.service.getCharacteristic(Characteristic.CurrentHeaterCoolerState)
      .onGet(() => this.read(() => this.currentValue()));

    this.service.getCharacteristic(Characteristic.TargetHeaterCoolerState)
      .setProps({ validValues: [
        Characteristic.TargetHeaterCoolerState.AUTO, Characteristic.TargetHeaterCoolerState.HEAT,
        Characteristic.TargetHeaterCoolerState.COOL,
      ] })
      .onGet(() => this.read(() => this.targetModeValue()))
      .onSet((value) => this.change('mode', this.modeFromValue(value)));

    this.service.getCharacteristic(Characteristic.CurrentTemperature)
      .onGet(() => this.read(() => this.view?.indoorC ?? null));

    const step = protocol === 'tuya' ? 1 : 0.5;
    for (const threshold of [Characteristic.HeatingThresholdTemperature, Characteristic.CoolingThresholdTemperature]) {
      /* HAP's defaults (0 and 10 °C) are outside 16-30: move the value in first, or HAP warns on every start. */
      this.service.getCharacteristic(threshold)
        .updateValue(Math.max(AC_MIN_C, Number(this.service.getCharacteristic(threshold).value) || AC_MIN_C))
        .setProps({ minValue: AC_MIN_C, maxValue: AC_MAX_C, minStep: step })
        .onGet(() => this.read(() => this.targetC()))
        .onSet((value) => this.change('targetC', requestedTarget(Number(value), protocol)));
    }

    this.fan.getCharacteristic(Characteristic.Active)
      .onGet(() => this.read(() => this.activeValue()))
      .onSet((value) => this.change('power', value === Characteristic.Active.ACTIVE));

    this.fan.getCharacteristic(Characteristic.RotationSpeed)
      .setProps({ minValue: 0, maxValue: 100, minStep: protocol === 'tuya' ? 25 : 1 })
      .onGet(() => this.read(() => this.fanPercent()))
      .onSet((value) => this.change('fanSpeed', requestedFan(Number(value), protocol)));

    this.fanAuto.getCharacteristic(Characteristic.On)
      .onGet(() => this.read(() => this.fanAutoSwitch()))
      .onSet((value) => this.change('fanSpeed', value === true ? 'auto' : requestedFan(this.fanPercent(), protocol)));

    this.fan.getCharacteristic(Characteristic.TargetFanState)
      .onGet(() => this.read(() => this.fanStateValue()))
      .onSet((value) => this.change('fanSpeed', value === Characteristic.TargetFanState.AUTO
        ? 'auto' : requestedFan(this.fanPercent(), protocol)));

    this.service.getCharacteristic(Characteristic.TemperatureDisplayUnits)
      .onGet(() => Characteristic.TemperatureDisplayUnits.CELSIUS)
      .onSet(() => undefined);
  }

  update(view: AirconView, reachable: boolean): void {
    this.view = view;
    this.reachable = reachable;
    if (view.mode === 'heat' || view.mode === 'cool' || view.mode === 'auto') {
      this.lastMode = view.mode;
    }
    if (view.fanPercent !== null) {
      this.lastFanPercent = view.fanPercent;
    }
    /* The unit's own state confirms a request once it shows it; until then the request stays on screen. */
    const confirmed: { [F in Field]: (value: NonNullable<AirconRequest[F]>) => boolean } = {
      power: (value) => view.power === value,
      mode: (value) => view.mode === value,
      targetC: (value) => view.targetC === value,
      fanSpeed: (value) => (value === 'auto' ? view.fanAuto : !view.fanAuto && view.fanPercent === value),
    };
    for (const field of Object.keys(this.pending) as Field[]) {
      const pending = this.pending[field];
      if (pending !== undefined && (confirmed[field] as (value: unknown) => boolean)(pending.value)) {
        delete this.pending[field];
      }
    }
    this.push();
  }

  setReachable(reachable: boolean): void {
    if (reachable !== this.reachable) {
      this.reachable = reachable;
      this.push();
    }
  }

  private shown<F extends Field>(field: F): NonNullable<AirconRequest[F]> | null {
    const pending = this.pending[field];
    return pending !== undefined && Date.now() < pending.until ? pending.value as NonNullable<AirconRequest[F]> : null;
  }

  private power(): boolean | null {
    return this.shown('power') ?? this.view?.power ?? null;
  }

  private mode(): ControlMode | null {
    if (this.view === null) {
      return null;
    }
    const shown = this.shown('mode');
    if (shown !== null) {
      return shown;
    }
    const mode = this.view.mode;
    return mode === 'heat' || mode === 'cool' || mode === 'auto' ? mode : this.lastMode;
  }

  private targetC(): number | null {
    return this.shown('targetC') ?? this.view?.targetC ?? null;
  }

  private isFanAuto(): boolean | null {
    const shown = this.shown('fanSpeed');
    if (shown !== null) {
      return shown === 'auto';
    }
    return this.view === null ? null : this.view.fanAuto;
  }

  private fanPercent(): number {
    const shown = this.shown('fanSpeed');
    if (typeof shown === 'number') {
      return shown;
    }
    return this.view?.fanPercent ?? this.lastFanPercent;
  }

  /* The Home app calls a whole tile "On" when any of its services is on: with the unit off the switch reads off
   * too, or a stopped unit left on fan auto (the usual state) would show as running. */
  private fanAutoSwitch(): boolean | null {
    const auto = this.isFanAuto();
    return auto === null ? null : auto && this.power() === true;
  }

  private fanStateValue(): number | null {
    const auto = this.isFanAuto();
    const { TargetFanState } = this.platform.Characteristic;
    return auto === null ? null : auto ? TargetFanState.AUTO : TargetFanState.MANUAL;
  }

  private activeValue(): number | null {
    const power = this.power();
    const { Active } = this.platform.Characteristic;
    return power === null ? null : power ? Active.ACTIVE : Active.INACTIVE;
  }

  private currentValue(): number | null {
    if (this.view === null) {
      return null;
    }
    const { CurrentHeaterCoolerState } = this.platform.Characteristic;
    if (this.power() === false) {
      return CurrentHeaterCoolerState.INACTIVE;
    }
    switch (currentState(this.view, this.protocol)) {
      case 'inactive':
        return CurrentHeaterCoolerState.INACTIVE;
      case 'heating':
        return CurrentHeaterCoolerState.HEATING;
      case 'cooling':
        return CurrentHeaterCoolerState.COOLING;
      default:
        return CurrentHeaterCoolerState.IDLE;
    }
  }

  private targetModeValue(): number | null {
    const { TargetHeaterCoolerState } = this.platform.Characteristic;
    switch (this.mode()) {
      case null:
        return null;
      case 'heat':
        return TargetHeaterCoolerState.HEAT;
      case 'cool':
        return TargetHeaterCoolerState.COOL;
      default:
        return TargetHeaterCoolerState.AUTO;
    }
  }

  private modeFromValue(value: CharacteristicValue): ControlMode {
    const { TargetHeaterCoolerState } = this.platform.Characteristic;
    return value === TargetHeaterCoolerState.HEAT ? 'heat' : value === TargetHeaterCoolerState.COOL ? 'cool' : 'auto';
  }

  /*
   * One field changed in Apple Home. The Home app re-sends values it already shows (a mode along with a temperature,
   * Active along with a scene): those go nowhere, so a temperature tap never sends a mode.
   */
  private change<F extends Field>(field: F, value: NonNullable<AirconRequest[F]>): void {
    if (!this.reachable || this.view === null) {
      throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    const current: { [K in Field]: () => unknown } = {
      power: () => this.power(),
      /* In dry or fan-only the last shown mode counts as current: a temperature tap must not end the dry mode. */
      mode: () => this.mode(),
      targetC: () => this.targetC(),
      fanSpeed: () => (this.isFanAuto() ? 'auto' : this.fanPercent()),
    };
    if (current[field]() === value) {
      return;
    }
    this.pending[field] = { value, until: Date.now() + CONFIRM_MS } as typeof this.pending[F];
    this.outgoing = mergeRequests(this.outgoing, { [field]: value });
    /* Switched on from a mode the tile cannot show (a Midea unit keeps fan-only or dry while off): it starts in
     * the mode on screen, not in one the owner cannot see. */
    const hidden = this.view.mode === 'dry' || this.view.mode === 'fan_only';
    if (field === 'power' && value === true && hidden && this.outgoing.mode === undefined) {
      const mode = this.mode()!;
      this.pending.mode = { value: mode, until: Date.now() + CONFIRM_MS };
      this.outgoing = mergeRequests(this.outgoing, { mode });
    }
    if (this.sendTimer === undefined) {
      this.sendTimer = setTimeout(() => this.send(), SEND_DELAY_MS);
    }
    this.scheduleExpiry();
    this.push();
  }

  private send(): void {
    this.sendTimer = undefined;
    const request = this.outgoing;
    this.outgoing = {};
    this.platform.publishAirconRequest(this.unit, this.name, request).catch((error: Error) => {
      this.platform.log.warn(`${this.name}: request not sent (${error.message})`);
      for (const field of Object.keys(request) as Field[]) {
        delete this.pending[field];
      }
      this.push();
    });
  }

  /** When a request was never confirmed, Apple Home goes back to what the unit shows. */
  private scheduleExpiry(): void {
    if (this.expiry) {
      clearTimeout(this.expiry);
    }
    this.expiry = setTimeout(() => {
      this.expiry = undefined;
      const open = Object.keys(this.pending);
      if (open.length > 0) {
        this.platform.log.warn(`${this.name}: request (${open.join(', ')}) not confirmed by the unit within `
          + `${CONFIRM_MS / 1000} s`);
        for (const field of open as Field[]) {
          delete this.pending[field];
        }
        this.push();
      }
    }, CONFIRM_MS + 100);
    this.expiry.unref();
  }

  /* Same rule as the sensors: unknown is "No Response", never a remembered or default value. */
  private read(get: () => CharacteristicValue | null): CharacteristicValue {
    const value = this.reachable ? get() : null;
    if (value === null) {
      throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return value;
  }

  private push(): void {
    const { Characteristic } = this.platform;
    const target = this.targetC();
    const values: [Service, Parameters<Service['updateCharacteristic']>[0], CharacteristicValue | null][] = [
      [this.service, Characteristic.Active, this.activeValue()],
      [this.service, Characteristic.CurrentHeaterCoolerState, this.currentValue()],
      [this.service, Characteristic.TargetHeaterCoolerState, this.targetModeValue()],
      [this.service, Characteristic.CurrentTemperature, this.view?.indoorC ?? null],
      [this.service, Characteristic.HeatingThresholdTemperature, target],
      [this.service, Characteristic.CoolingThresholdTemperature, target],
      [this.fan, Characteristic.Active, this.activeValue()],
      [this.fan, Characteristic.RotationSpeed, this.view === null ? null : this.fanPercent()],
      [this.fan, Characteristic.TargetFanState, this.fanStateValue()],
      [this.fanAuto, Characteristic.On, this.fanAutoSwitch()],
    ];
    for (const [service, characteristic, value] of values) {
      if (value === null || !this.reachable) {
        service.updateCharacteristic(characteristic,
          new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE));
      } else {
        service.updateCharacteristic(characteristic, value);
      }
    }
  }
}
