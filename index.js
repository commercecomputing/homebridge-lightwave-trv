'use strict';

/*
 * homebridge-lightwave-trv
 * Exposes Lightwave (Link Plus) thermostats and radiator valves (TRVs) to
 * Apple HomeKit as Thermostat accessories, using Lightwave's public cloud API.
 */

const fs = require('fs');
const path = require('path');

const PLUGIN_NAME = 'homebridge-lightwave-trv';
const PLATFORM_NAME = 'LightwaveTRV';

const AUTH_URL = 'https://auth.lightwaverf.com/token';
const API_URL = 'https://publicapi.lightwaverf.com/v1/';
const READ_BATCH_SIZE = 150;
const REQUEST_TIMEOUT_MS = 15000;
const REDISCOVER_MS = 60 * 60 * 1000; // re-read the device list hourly
const REMOVE_AFTER_SCANS = 3; // a TRV must be missing from this many checks…
const REMOVE_AFTER_MS = 24 * 60 * 60 * 1000; // …over at least this long before removal

module.exports = (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, LightwaveTRVPlatform);
};

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

const textOf = (v) => {
  if (typeof v === 'string') return v.trim();
  if (v && typeof v === 'object' && typeof v.name === 'string') return v.name.trim();
  return '';
};

// Lightwave's public API doesn't document a room field, so look in the places
// it is most likely to appear: on the feature set, on the device, or in a
// room/group list on the structure that names the device or feature set.
function findRoomName(structure, device, set) {
  const direct = [
    set.roomName, set.room, set.groupName, set.group,
    device.roomName, device.room, device.groupName, device.group, device.locationName,
  ];
  for (const c of direct) {
    const t = textOf(c);
    if (t) return t;
  }
  const lists = [structure.rooms, structure.groups, structure.zones].filter(Array.isArray);
  const ids = new Set([set.featureSetId, device.deviceId].filter(Boolean));
  for (const list of lists) {
    for (const room of list) {
      const members = [
        ...(room.featureSetIds || []), ...(room.featureSets || []),
        ...(room.deviceIds || []), ...(room.devices || []),
      ].map((m) => (m && typeof m === 'object' ? m.featureSetId || m.deviceId || m.id : m));
      if (members.some((m) => ids.has(m)) && textOf(room)) return textOf(room);
    }
  }
  return '';
}

// Collects every group found anywhere in a Lightwave hierarchy response into
// a map of groupId -> { name, type, parents }.
function collectGroups(node, groups, keyHint) {
  if (Array.isArray(node)) {
    for (const item of node) collectGroups(item, groups);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const id = node.groupId || node.id || keyHint;
  if (typeof id === 'string' && typeof node.name === 'string' && !node.featureSetId && !node.deviceId && !node.featureId) {
    if (!groups.has(id)) {
      groups.set(id, { name: node.name.trim(), type: String(node.type || ''), parents: node.parentGroups || [] });
    }
  }
  for (const [k, v] of Object.entries(node)) {
    collectGroups(v, groups, k.includes('-') ? k : undefined);
  }
}

// Picks the room for a feature set from its parentGroups, preferring a group
// whose type says "room", and walking up a level if the direct parent isn't one.
function roomFromGroups(parentIds, groups) {
  const candidates = [];
  for (const id of parentIds || []) {
    const g = groups.get(id);
    if (!g) continue;
    candidates.push(g);
    for (const pid of g.parents || []) if (groups.has(pid)) candidates.push(groups.get(pid));
  }
  const room = candidates.find((g) => /room/i.test(g.type)) || candidates.find((g) => g.name);
  return room ? room.name : '';
}

// "Bedroom" + "TRV" -> "Bedroom TRV", but "Bedroom TRV" stays as it is.
function displayName(device, config) {
  const room = device.room;
  if (config.includeRoomName === false || !room) return device.name;
  if (device.name.toLowerCase().includes(room.toLowerCase())) return device.name;
  return `${room} ${device.name}`;
}

/* ------------------------------------------------------------------ */
/* Lightwave public API client                                         */
/* ------------------------------------------------------------------ */

class LightwaveClient {
  constructor(log, apiToken, refreshToken, storeFile) {
    this.log = log;
    this.apiToken = String(apiToken).trim();
    this.configRefreshToken = String(refreshToken).trim();
    this.refreshToken = this.configRefreshToken;
    this.storeFile = storeFile;
    this.accessToken = null;
    this.expiresAt = 0;
    this.authPromise = null;
    this.loadStoredToken();
  }

  // Lightwave issues a new refresh token each time one is used, so the latest
  // one is saved to disk. If the token in the config changes, the config wins.
  loadStoredToken() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.storeFile, 'utf8'));
      if (saved.configRefreshToken === this.configRefreshToken && saved.refreshToken) {
        this.refreshToken = saved.refreshToken;
      }
    } catch (_) {
      /* no saved token yet */
    }
  }

  saveToken() {
    try {
      fs.writeFileSync(
        this.storeFile,
        JSON.stringify({ configRefreshToken: this.configRefreshToken, refreshToken: this.refreshToken }),
        { mode: 0o600 },
      );
    } catch (e) {
      this.log.warn(`Could not save the Lightwave refresh token: ${e.message}`);
    }
  }

  authenticate() {
    if (this.authPromise) return this.authPromise;
    this.authPromise = (async () => {
      const res = await fetch(AUTH_URL, {
        method: 'POST',
        headers: { authorization: `basic ${this.apiToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: this.refreshToken }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        const err = new Error(
          `Lightwave sign-in failed (HTTP ${res.status}). Get new tokens in the Lightwave app ` +
          '(Settings > API Integration > Get Token) and update the plugin settings.',
        );
        err.status = res.status;
        throw err;
      }
      const body = await res.json();
      if (!body.access_token) throw new Error('Lightwave sign-in returned no access token.');
      this.accessToken = body.access_token;
      if (body.refresh_token && body.refresh_token !== this.refreshToken) {
        this.refreshToken = body.refresh_token;
        this.saveToken();
      }
      const ttl = Number(body.expires_in) > 0 ? Number(body.expires_in) : 3600;
      this.expiresAt = Date.now() + Math.max(60, ttl - 120) * 1000;
    })().finally(() => {
      this.authPromise = null;
    });
    return this.authPromise;
  }

  async request(method, endpoint, body, retried = false) {
    if (!this.accessToken || Date.now() >= this.expiresAt) await this.authenticate();
    const res = await fetch(API_URL + endpoint, {
      method,
      headers: { authorization: `bearer ${this.accessToken}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 401 && !retried) {
      this.accessToken = null;
      return this.request(method, endpoint, body, true);
    }
    if (!res.ok) {
      const err = new Error(`Lightwave API ${method} ${endpoint} failed (HTTP ${res.status})`);
      err.status = res.status;
      err.retryAfter = res.headers.get('retry-after');
      throw err;
    }
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  }

  // Returns every feature set (one per thermostat / TRV) that has a target temperature.
  async getThermostats(debug = false) {
    const list = await this.request('GET', 'structures');
    const found = [];
    for (const structureId of list.structures || []) {
      const structure = await this.request('GET', `structure/${structureId}`);
      const groups = await this.getGroups(structureId, structure, debug);
      for (const device of structure.devices || []) {
        for (const set of device.featureSets || []) {
          const features = {};
          for (const f of set.features || []) {
            const type = f.type || (f.attributes && f.attributes.type);
            if (type && f.featureId) features[type] = f.featureId;
          }
          if (features.targetTemperature) {
            if (debug) {
              this.log.info(`Lightwave data for "${set.name}": ${JSON.stringify({ ...device, featureSets: undefined, featureSet: { ...set, features: undefined } })}`);
            }
            found.push({
              id: set.featureSetId,
              name: set.name || 'Lightwave TRV',
              room: findRoomName(structure, device, set) ||
                roomFromGroups(set.parentGroups || set.groups || device.parentGroups || device.groups, groups),
              productCode: device.productCode || '',
              deviceId: device.deviceId || set.featureSetId,
              features,
            });
          }
        }
      }
    }
    return found;
  }

  // Room names live in Lightwave "groups". The hierarchy endpoint lists them;
  // if that fails, nothing breaks, the TRVs just keep their own names.
  async getGroups(structureId, structure, debug) {
    const groups = new Map();
    collectGroups({ ...structure, devices: undefined }, groups);
    for (const endpoint of [`hierarchy/${structureId}`, 'hierarchy']) {
      try {
        const res = await this.request('GET', endpoint);
        if (debug) this.log.info(`Lightwave ${endpoint}: ${JSON.stringify(res).slice(0, 3000)}`);
        collectGroups(res, groups);
        if (groups.size) break;
      } catch (e) {
        if (debug) this.log.info(`Lightwave ${endpoint} not available: ${e.message}`);
      }
    }
    // Fallback: look up each TRV's parent group directly.
    const wanted = new Set();
    for (const d of structure.devices || []) {
      for (const s of d.featureSets || []) for (const g of s.parentGroups || []) wanted.add(g);
    }
    for (const id of wanted) {
      if (groups.has(id)) continue;
      try {
        const res = await this.request('GET', `group/${id}`);
        if (debug) this.log.info(`Lightwave group/${id}: ${JSON.stringify(res).slice(0, 1000)}`);
        collectGroups(res, groups, id);
      } catch (e) {
        if (debug) this.log.info(`Lightwave group/${id} not available: ${e.message}`);
        break; // the endpoint doesn't exist; don't try every group
      }
    }
    if (debug) this.log.info(`Lightwave groups found: ${JSON.stringify([...groups.entries()])}`);
    return groups;
  }

  // Returns { featureId: value } for all requested features.
  async readFeatures(featureIds) {
    const values = {};
    for (let i = 0; i < featureIds.length; i += READ_BATCH_SIZE) {
      const chunk = featureIds.slice(i, i + READ_BATCH_SIZE);
      const res = await this.request('POST', 'features/read', {
        features: chunk.map((featureId) => ({ featureId })),
      });
      Object.assign(values, res);
    }
    return values;
  }

  writeFeature(featureId, value) {
    return this.request('POST', `feature/${featureId}`, { value });
  }
}

/* ------------------------------------------------------------------ */
/* Homebridge platform                                                 */
/* ------------------------------------------------------------------ */

class LightwaveTRVPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.cachedAccessories = new Map(); // UUID -> PlatformAccessory
    this.devices = new Map(); // UUID -> ThermostatAccessory

    if (!this.config.apiToken || !this.config.refreshToken) {
      log.info('Not set up yet: add your Lightwave API token and refresh token in the plugin settings, then restart Homebridge.');
      return;
    }

    this.client = new LightwaveClient(
      log,
      this.config.apiToken,
      this.config.refreshToken,
      path.join(api.user.storagePath(), 'lightwave-trv-token.json'),
    );
    this.pollMs = clamp(Number(this.config.pollInterval) || 60, 30, 600) * 1000;

    api.on('didFinishLaunching', () => this.start());
    api.on('shutdown', () => {
      clearTimeout(this.timer);
      clearTimeout(this.rediscoverTimer);
    });
  }

  configureAccessory(accessory) {
    this.cachedAccessories.set(accessory.UUID, accessory);
  }

  async start() {
    try {
      await this.discover();
    } catch (e) {
      this.log.error(`Could not load devices from Lightwave: ${e.message}. Retrying in 5 minutes.`);
      this.timer = setTimeout(() => this.start(), 5 * 60 * 1000);
      return;
    }
    this.poll();
    this.scheduleRediscover();
  }

  // Looks for new, renamed or removed TRVs once an hour, so changes in the
  // Lightwave app show up without restarting Homebridge.
  scheduleRediscover() {
    this.rediscoverTimer = setTimeout(async () => {
      try {
        await this.discover();
      } catch (e) {
        this.log.warn(`Could not refresh the device list from Lightwave: ${e.message}`);
      }
      this.scheduleRediscover();
    }, REDISCOVER_MS);
  }

  async discover() {
    const thermostats = await this.client.getThermostats(Boolean(this.config.debug));
    const exclude = new Set((this.config.exclude || []).map((n) => String(n).trim().toLowerCase()));
    const seen = new Set();
    const excluded = new Set();

    for (const t of thermostats) {
      t.displayName = displayName(t, this.config);
      const uuid = this.api.hap.uuid.generate(`lightwave-trv:${t.id}`);
      if (exclude.has(t.name.toLowerCase()) || exclude.has(t.displayName.toLowerCase())) {
        excluded.add(uuid);
        continue;
      }
      seen.add(uuid);
      if (!this.discoveredOnce) {
        this.log.info(t.room
          ? `"${t.name}" is in room "${t.room}" -> shown as "${t.displayName}".`
          : `"${t.name}": Lightwave sent no room name.`);
      }

      let accessory = this.cachedAccessories.get(uuid);
      if (!accessory) {
        accessory = new this.api.platformAccessory(t.displayName, uuid);
        accessory.context.device = t;
        this.devices.set(uuid, new ThermostatAccessory(this, accessory, t));
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.cachedAccessories.set(uuid, accessory);
        this.log.info(`Added "${t.displayName}".`);
        continue;
      }

      if (accessory.context.missingSince) {
        this.log.info(`"${t.displayName}" is back in Lightwave.`);
        delete accessory.context.missingSince;
        delete accessory.context.missedScans;
      }
      if (accessory.displayName !== t.displayName && typeof accessory.updateDisplayName === 'function') {
        this.log.info(`Renaming "${accessory.displayName}" to "${t.displayName}".`);
        accessory.updateDisplayName(t.displayName);
      }
      const known = this.devices.get(uuid);
      const sameFeatures = known && JSON.stringify(known.features) === JSON.stringify(t.features);
      accessory.context.device = t;
      if (!sameFeatures) this.devices.set(uuid, new ThermostatAccessory(this, accessory, t));
      else known.device = t;
      this.api.updatePlatformAccessories([accessory]);
    }

    // Excluded in settings: the user asked for these to go, so remove them now.
    const toRemove = [...this.cachedAccessories.values()].filter((a) => excluded.has(a.UUID));
    for (const a of toRemove) this.log.info(`Removing "${a.displayName}" (excluded in settings).`);

    // Missing from Lightwave's answer: don't remove straight away, because a
    // short Lightwave outage can return an empty or partial list. Remove only
    // after several hourly checks over at least a day.
    const missing = [...this.cachedAccessories.values()].filter((a) => !seen.has(a.UUID) && !excluded.has(a.UUID));
    if (missing.length && seen.size === 0) {
      this.log.warn(`Lightwave returned no TRVs; keeping all ${missing.length} in HomeKit and checking again later.`);
    } else {
      for (const a of missing) {
        a.context.missingSince = a.context.missingSince || Date.now();
        a.context.missedScans = (a.context.missedScans || 0) + 1;
        const missingFor = Date.now() - a.context.missingSince;
        if (a.context.missedScans >= REMOVE_AFTER_SCANS && missingFor >= REMOVE_AFTER_MS) {
          this.log.info(`Removing "${a.displayName}": not in Lightwave for ${Math.round(missingFor / 3600000)} hours.`);
          toRemove.push(a);
        } else {
          this.log.warn(`"${a.displayName}" wasn't in Lightwave's device list (check ${a.context.missedScans}); keeping it in HomeKit for now.`);
          this.api.updatePlatformAccessories([a]);
          // Keep it working with its last known details in case Lightwave still answers for it.
          if (!this.devices.has(a.UUID) && a.context.device && a.context.device.features) {
            const d = a.context.device;
            d.displayName = d.displayName || a.displayName;
            this.devices.set(a.UUID, new ThermostatAccessory(this, a, d));
          }
        }
      }
    }

    if (toRemove.length) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, toRemove);
      for (const a of toRemove) {
        this.cachedAccessories.delete(a.UUID);
        this.devices.delete(a.UUID);
      }
    }

    if (!this.discoveredOnce) this.log.info(`Found ${seen.size} Lightwave thermostat(s) / TRV(s).`);
    this.discoveredOnce = true;
  }

  async poll() {
    let delay = this.pollMs;
    try {
      const ids = [];
      for (const d of this.devices.values()) ids.push(...d.featureIds());
      if (ids.length) {
        const values = await this.client.readFeatures(ids);
        for (const d of this.devices.values()) d.update(values);
      }
    } catch (e) {
      this.log.warn(`Could not read Lightwave status: ${e.message}`);
      if (e.status === 429) {
        const retry = Number(e.retryAfter);
        delay = clamp((retry > 0 ? retry : 900) * 1000, 60 * 1000, 6 * 3600 * 1000);
        this.log.warn(`Lightwave is rate limiting requests; next check in ${Math.round(delay / 60000)} min.`);
      }
    }
    this.timer = setTimeout(() => this.poll(), delay);
  }
}

/* ------------------------------------------------------------------ */
/* One thermostat / TRV                                                */
/* ------------------------------------------------------------------ */

class ThermostatAccessory {
  constructor(platform, accessory, device) {
    const { Service, Characteristic } = platform.api.hap;
    this.platform = platform;
    this.log = platform.log;
    this.accessory = accessory;
    this.device = device;
    this.features = device.features;
    this.C = Characteristic;

    const cfg = platform.config;
    this.minTemp = Number.isFinite(cfg.minTemperature) ? cfg.minTemperature : 5;
    this.maxTemp = Number.isFinite(cfg.maxTemperature) ? cfg.maxTemperature : 30;
    this.offTemp = Number.isFinite(cfg.offTemperature) ? cfg.offTemperature : this.minTemp;
    this.defaultOnTemp = Number.isFinite(cfg.defaultTemperature) ? cfg.defaultTemperature : 20;

    this.state = {
      current: null,
      target: accessory.context.lastTarget ?? this.defaultOnTemp,
      heating: false,
      battery: null,
    };

    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'Lightwave')
      .setCharacteristic(Characteristic.Model, device.productCode || 'Thermostat')
      .setCharacteristic(Characteristic.SerialNumber, String(device.deviceId).slice(0, 64));

    const svc = accessory.getService(Service.Thermostat) || accessory.addService(Service.Thermostat, device.displayName);
    svc.setCharacteristic(Characteristic.Name, device.displayName);
    this.svc = svc;

    svc.getCharacteristic(Characteristic.CurrentHeatingCoolingState)
      .setProps({ validValues: [Characteristic.CurrentHeatingCoolingState.OFF, Characteristic.CurrentHeatingCoolingState.HEAT] })
      .onGet(() => this.currentMode());

    svc.getCharacteristic(Characteristic.TargetHeatingCoolingState)
      .setProps({ validValues: [Characteristic.TargetHeatingCoolingState.OFF, Characteristic.TargetHeatingCoolingState.HEAT] })
      .onGet(() => this.targetMode())
      .onSet((v) => this.setMode(v));

    svc.getCharacteristic(Characteristic.TargetTemperature)
      .setProps({ minValue: this.minTemp, maxValue: this.maxTemp, minStep: 0.5 })
      .onGet(() => this.state.target)
      .onSet((v) => this.setTarget(v));

    svc.getCharacteristic(Characteristic.CurrentTemperature)
      .setProps({ minValue: -20, maxValue: 60, minStep: 0.1 })
      .onGet(() => this.state.current ?? this.state.target);

    svc.getCharacteristic(Characteristic.TemperatureDisplayUnits)
      .onGet(() => Characteristic.TemperatureDisplayUnits.CELSIUS)
      .onSet(() => { /* the Home app chooses its own units */ });

    if (this.features.batteryLevel) {
      const BatteryService = Service.Battery || Service.BatteryService;
      this.battery = accessory.getService(BatteryService) || accessory.addService(BatteryService);
      this.battery.getCharacteristic(Characteristic.BatteryLevel).onGet(() => this.state.battery ?? 100);
      this.battery.getCharacteristic(Characteristic.StatusLowBattery).onGet(() => this.lowBattery());
    }
  }

  featureIds() {
    return ['temperature', 'targetTemperature', 'heatState', 'batteryLevel']
      .map((k) => this.features[k])
      .filter(Boolean);
  }

  readValue(values, key) {
    const id = this.features[key];
    if (!id || !(id in values)) return undefined;
    let v = values[id];
    if (v && typeof v === 'object' && 'value' in v) v = v.value;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }

  update(values) {
    const C = this.C;

    // Lightwave reports temperatures in tenths of a degree.
    const current = this.readValue(values, 'temperature');
    if (current !== undefined) {
      this.state.current = current / 10;
      this.svc.updateCharacteristic(C.CurrentTemperature, this.state.current);
    }

    const target = this.readValue(values, 'targetTemperature');
    if (target !== undefined) {
      this.rememberTarget(clamp(target / 10, this.minTemp, this.maxTemp));
      this.svc.updateCharacteristic(C.TargetTemperature, this.state.target);
      this.svc.updateCharacteristic(C.TargetHeatingCoolingState, this.targetMode());
    }

    const heat = this.readValue(values, 'heatState');
    if (heat !== undefined) this.state.heating = heat > 0;
    this.svc.updateCharacteristic(C.CurrentHeatingCoolingState, this.currentMode());

    const battery = this.readValue(values, 'batteryLevel');
    if (battery !== undefined && this.battery) {
      this.state.battery = clamp(Math.round(battery), 0, 100);
      this.battery.updateCharacteristic(C.BatteryLevel, this.state.battery);
      this.battery.updateCharacteristic(C.StatusLowBattery, this.lowBattery());
    }
  }

  isOff() {
    return this.state.target <= this.offTemp;
  }

  targetMode() {
    const S = this.C.TargetHeatingCoolingState;
    return this.isOff() ? S.OFF : S.HEAT;
  }

  currentMode() {
    const S = this.C.CurrentHeatingCoolingState;
    if (this.isOff()) return S.OFF;
    // If the device doesn't report heatState, estimate it from the temperatures.
    if (!this.features.heatState && this.state.current !== null) {
      return this.state.current < this.state.target ? S.HEAT : S.OFF;
    }
    return this.state.heating ? S.HEAT : S.OFF;
  }

  lowBattery() {
    const S = this.C.StatusLowBattery;
    return this.state.battery !== null && this.state.battery <= 20 ? S.BATTERY_LEVEL_LOW : S.BATTERY_LEVEL_NORMAL;
  }

  rememberTarget(t) {
    this.state.target = t;
    this.accessory.context.lastTarget = t;
    if (t > this.offTemp) this.accessory.context.lastOnTarget = t;
  }

  async writeTarget(temp) {
    try {
      await this.platform.client.writeFeature(this.features.targetTemperature, Math.round(temp * 10));
    } catch (e) {
      this.log.error(`"${this.device.displayName}": could not set temperature: ${e.message}`);
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
    this.rememberTarget(temp);
    this.log.info(`"${this.device.displayName}" set to ${temp}°C.`);
    this.svc.updateCharacteristic(this.C.TargetTemperature, temp);
    this.svc.updateCharacteristic(this.C.TargetHeatingCoolingState, this.targetMode());
    this.svc.updateCharacteristic(this.C.CurrentHeatingCoolingState, this.currentMode());
  }

  async setTarget(value) {
    await this.writeTarget(clamp(Number(value), this.minTemp, this.maxTemp));
  }

  async setMode(value) {
    if (value === this.C.TargetHeatingCoolingState.OFF) {
      if (!this.isOff()) await this.writeTarget(this.offTemp);
      return;
    }
    if (this.isOff()) {
      const last = this.accessory.context.lastOnTarget;
      await this.writeTarget(last > this.offTemp ? last : Math.max(this.defaultOnTemp, this.offTemp + 0.5));
    }
  }
}
