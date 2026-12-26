"use strict";

const fs = require("node:fs");
const path = require("node:path");

// doimus-adaptive-water-heater — a small local processor for the water heaters
// you already have. It watches each heater's own states, the hub's outside
// temperature and the heater's available-shower estimate, picks a target that
// fits the weather, and switches the heater between its own heating modes.
// No hardware, no account, no cloud of its own, no polling of the device.

const STATUS_ID = "doimus-adaptive-water-heater";
const TARGET_KEY = "target_temp";
const TEMP_KEY = "temperature";
const WEATHER_ID = "weather-core";
const DEFAULT_MIN_TARGET = 40;
const DEFAULT_MAX_TARGET = 65;
const NIGHT_START_HOUR = 22;
const NIGHT_END_HOUR = 6;
const MODE_DWELL_MS = 10 * 60 * 1000;
const COMMAND_GRACE_MS = 15 * 1000;
const MODE_KEYS = ["boost", "green", "imemory"];

// Only `on` is writable: everything else on the status card is a readout.
const STATUS_UI = {
  sections: [
    {
      rows: [
        { type: "value", key: "status_text", label: "Status" },
        { type: "value", key: "target_temp", label: "Target", format: "celsius" },
        { type: "value", key: "temperature", label: "Water temperature", format: "celsius" },
        { type: "value", key: "mode", label: "Heating mode" },
        { type: "value", key: "outside_temp", label: "Outside", format: "celsius" },
        { type: "value", key: "details", label: "Heaters", format: "long_text" },
      ],
    },
  ],
};

let state = null;
let clockOverride = null; // test seam, applied to the next start as well

function log(level, message) {
  if (state && state.api && typeof state.api.log === "function") {
    state.api.log(level, `[Adaptive Water Heater] ${message}`);
  }
}

function notify(current, body) {
  if (!current || !current.cfg.notify) return;
  if (typeof current.api.notify !== "function") return;
  current.api.notify("Adaptive Water Heater", body, { deviceId: STATUS_ID });
}

function stateFile() {
  const dir = process.env.DOIMUS_DATA || path.join(process.env.HOME || ".", ".doimus");
  return path.join(dir, "doimus-adaptive-water-heater.json");
}

function readEnabled() {
  try {
    const saved = JSON.parse(fs.readFileSync(stateFile(), "utf8"));
    return typeof saved.enabled === "boolean" ? saved.enabled : true;
  } catch {
    return true;
  }
}

function writeEnabled(enabled) {
  const file = stateFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ enabled }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    log("warn", `could not persist the master switch: ${error.message}`);
  }
}

// ── Config ───────────────────────────────────────────────────────────────────

function num(value, fallback) {
  if (value === "" || value === null || value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function temperature(value) {
  return num(value, null);
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function average(values) {
  const numbers = values.filter((v) => Number.isFinite(v));
  if (!numbers.length) return null;
  return round2(numbers.reduce((total, value) => total + value, 0) / numbers.length);
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const maxTarget = clamp(num(cfg.max_target_c, DEFAULT_MAX_TARGET), 5, 90);
  const greenCap = clamp(num(cfg.green_cap_c, 53), 5, 90);
  return {
    winterTarget: clamp(num(cfg.winter_target_c, 56), 5, 90),
    summerTarget: clamp(num(cfg.summer_target_c, 53), 5, 90),
    winterThreshold: num(cfg.winter_threshold_c, 10),
    deadband: Math.max(0.5, num(cfg.deadband_c, 2)),
    boostGap: Math.max(1, num(cfg.boost_gap_c, 8)),
    greenCap: Math.min(greenCap, maxTarget),
    maxTarget,
    intervalMs: Math.max(10, num(cfg.interval_seconds, 60)) * 1000,
    overrideMs: Math.max(0, num(cfg.override_minutes, 30)) * 60000,
    echoTolerance: Math.max(0, num(cfg.echo_tolerance_c, 0.25)),
    notify: cfg.notify !== false,
  };
}

// ── Mirror ───────────────────────────────────────────────────────────────────

// Snapshot devices carry `id`, live events carry `deviceId`. Both are folded
// into one local map; the algorithm never asks the hub for a device.
function noteMirror(current, device) {
  const id = device && (device.id || device.deviceId);
  if (!id || id === STATUS_ID) return null;
  let entry = current.mirror.get(id);
  if (!entry) {
    entry = { id, name: "", type: "", room: "", capabilities: [], values: {}, virtual: false };
    current.mirror.set(id, entry);
  }
  if (device.name !== undefined) entry.name = String(device.name);
  if (device.type !== undefined) entry.type = String(device.type);
  if (typeof device.room === "string") entry.room = device.room.trim();
  if (device.metadata && device.metadata.virtual !== undefined) {
    entry.virtual = Boolean(device.metadata.virtual);
  }
  if (Array.isArray(device.capabilities)) entry.capabilities = device.capabilities.slice();
  if (device.state && typeof device.state === "object") {
    entry.values = { ...entry.values, ...device.state };
  }
  return entry;
}

function reports(entry, key) {
  return entry.capabilities.includes(key) || entry.values[key] !== undefined;
}

function isWaterHeater(entry) {
  if (!entry || entry.virtual || entry.id === STATUS_ID) return false;
  if (entry.type !== "water_heater") return false;
  return entry.capabilities.includes(TARGET_KEY) && reports(entry, TEMP_KEY);
}

function modeSupport(entry) {
  const has = (key) => entry.capabilities.includes(key);
  return { boost: has("boost"), green: has("green"), imemory: has("imemory") };
}

function truthyOn(value) {
  if (value === true || value === 1 || value === "1" || value === "true") return true;
  if (value === false || value === 0 || value === "0" || value === "false") return false;
  return null;
}

const POWER_KEYS = ["on", "power"];

// A heater plugin exposes its own on/off flag (`on` on Tado and Tuya, `power`
// on Ariston). A switched-off heater cannot heat, so it is left alone.
function isSwitchedOff(device) {
  for (const key of POWER_KEYS) {
    if (!reports(device, key)) continue;
    const value = truthyOn(device.values[key]);
    if (value !== null) return !value;
  }
  return false;
}

function modeStateFor(entry) {
  const values = entry.values || {};
  const on = (key) => truthyOn(values[key]) === true;
  return { isBoost: on("boost"), isGreen: on("green"), isIMemory: on("imemory") };
}

function isOutsideDevice(entry) {
  if (!entry || entry.id === STATUS_ID) return false;
  if (entry.id.startsWith("weather-core-")) return false; // forecast sub-sensors
  if (entry.id === WEATHER_ID) return true;
  if (entry.virtual || entry.type === "water_heater") return false;
  const hay = `${entry.name} ${entry.type}`.toLowerCase();
  return /weather|outdoor|outside|ambient/.test(hay);
}

function outsideTemperature(current) {
  const entries = [...current.mirror.values()];
  const primary = entries.find((entry) => entry.id === WEATHER_ID);
  if (primary) {
    const temp = temperature(primary.values[TEMP_KEY]);
    if (temp !== null) return temp;
  }
  for (const entry of entries) {
    if (!isOutsideDevice(entry)) continue;
    const temp = temperature(entry.values[TEMP_KEY]);
    if (temp !== null) return temp;
  }
  return null;
}

function minTargetFor(device) {
  const low = temperature(device.values.min_target_temp);
  return low === null ? DEFAULT_MIN_TARGET : clamp(low, 5, 90);
}

function labelFor(device) {
  return device.name || device.id;
}

// One bookkeeping entry per water heater. The heater's own capabilities and
// bounds are read live from the mirror (a plugin can re-register with a wider
// capability set after discovery), so only our issued values and overrides
// live here.
function buildGroups(current) {
  const all = [...current.mirror.values()];
  const waterHeaters = all.filter((entry) => entry.type === "water_heater" && !entry.virtual);
  const controllable = waterHeaters.filter(isWaterHeater);
  current.uncontrollable = waterHeaters.length - controllable.length;
  controllable.sort((a, b) => labelFor(a).localeCompare(labelFor(b)));

  return controllable.map((device) => {
    const previous = current.groups.find((group) => group.id === device.id);
    return {
      id: device.id,
      wasWinter: previous ? previous.wasWinter : false,
      overrideUntil: previous ? previous.overrideUntil : 0,
      lastIssuedTarget: previous ? previous.lastIssuedTarget : null,
      lastIssuedMode: previous ? previous.lastIssuedMode : null,
      lastModeCommandAt: previous ? previous.lastModeCommandAt : 0,
      lastModeSwitchAt: previous ? previous.lastModeSwitchAt : 0,
      lastCommandAt: previous ? previous.lastCommandAt : 0,
      info: null,
    };
  });
}

// ── Algorithm ────────────────────────────────────────────────────────────────

// Cold outside => warmer target (more and longer hot water). Warm outside =>
// the lower summer target, which also fits the heater's cheap Eco mode.
// Without an outside reading, the safer cold-weather target is kept.
function decideTarget(current, group, device, outsideTemp) {
  const cfg = current.cfg;
  const winter = outsideTemp === null || outsideTemp === undefined
    ? true
    : outsideTemp < cfg.winterThreshold + (group.wasWinter ? 1 : 0);
  const raw = winter ? cfg.winterTarget : cfg.summerTarget;
  const low = minTargetFor(device);
  const high = winter ? cfg.maxTarget : Math.min(cfg.maxTarget, cfg.greenCap);
  const desired = round2(clamp(raw, low, Math.max(low, high)));
  return { desired, winter };
}

// Cheap first: Eco (heat pump only) whenever the target fits its cap, Comfort
// (hybrid, may use the resistor) for a higher target. Boost (resistor) is a
// daytime emergency for a large deficit with no showers ready, and is held
// until the tank comes within the deadband.
function decideMode(current, modeState, opts) {
  const { gap, isNight, showersLow, canGreen, support } = opts;
  const cfg = current.cfg;
  if (support.boost) {
    if (!isNight) {
      if (gap > cfg.boostGap && showersLow) return "boost";
      if (modeState.isBoost && gap > cfg.deadband) return "boost";
    }
  }
  if (support.green && canGreen) return "green";
  if (support.imemory) return "imemory";
  if (support.boost && modeState.isBoost) return "release";
  if (support.green && modeState.isGreen && !canGreen) return "release";
  return null;
}

// The concrete command that moves the heater from its current mode to `want`.
// Setting a mode's own toggle on switches the heater straight into that mode,
// so two modes never fight each other.
function commandForMode(want, modeState, support) {
  if (want === "boost") {
    return modeState.isBoost ? null : { key: "boost", value: true };
  }
  if (want === "green") {
    if (modeState.isGreen && !modeState.isBoost) return null;
    return { key: "green", value: true };
  }
  if (want === "imemory") {
    if (modeState.isIMemory && !modeState.isBoost) return null;
    return { key: "imemory", value: true };
  }
  if (want === "release") {
    if (modeState.isBoost && support.boost) return { key: "boost", value: false };
    if (modeState.isGreen && support.green) return { key: "green", value: false };
  }
  return null;
}

function modeWord(modeState) {
  if (modeState.isBoost) return "Boost";
  if (modeState.isIMemory) return "Comfort";
  if (modeState.isGreen) return "Eco";
  return "Normal";
}

function formatTemp(value) {
  return Number.isFinite(value) ? String(Math.round(value * 10) / 10) : "—";
}

function summaryFor(current) {
  const now = Number(current.now());
  const outsideTemp = outsideTemperature(current);
  current.outsideTemp = outsideTemp;
  const hour = new Date(now).getHours();
  const isNight = hour >= NIGHT_START_HOUR || hour < NIGHT_END_HOUR;
  const summary = {
    outsideTemp,
    targets: [],
    tankTemps: [],
    details: [],
    waiting: 0,
    overridden: 0,
    switchedOff: 0,
    modes: { boost: 0, green: 0, imemory: 0, none: 0 },
    winter: false,
    below: false,
  };

  for (const group of current.groups) {
    const device = current.mirror.get(group.id);
    if (!device) {
      group.info = null;
      continue;
    }
    const tankTemp = temperature(device.values[TEMP_KEY]);
    const targetNow = temperature(device.values[TARGET_KEY]);
    const available = tankTemp !== null && targetNow !== null;
    const { desired, winter } = decideTarget(current, group, device, outsideTemp);
    group.wasWinter = winter;
    if (winter) summary.winter = true;
    const modeState = modeStateFor(device);
    const support = modeSupport(device);
    const switchedOff = isSwitchedOff(device);
    const showers = temperature(device.values.available_showers);
    const showersLow = showers === null || showers <= 1;
    const gap = tankTemp === null ? null : round2(desired - tankTemp);
    const canGreen = desired <= current.cfg.greenCap;
    const overridden = group.overrideUntil > now;
    const info = {
      desired,
      tankTemp,
      targetNow,
      available,
      overridden,
      switchedOff,
      modeState,
    };
    let modeIssued = false;

    if (current.enabled && !overridden && available && !switchedOff) {
      const want = decideMode(current, modeState, {
        gap,
        isNight,
        showersLow,
        canGreen,
        support,
      });
      const command = commandForMode(want, modeState, support);
      if (command) {
        const pendingSame = group.lastIssuedMode &&
          group.lastIssuedMode.key === command.key &&
          group.lastIssuedMode.value === command.value &&
          now - group.lastModeCommandAt < COMMAND_GRACE_MS;
        const leavingUnreachableGreen = modeState.isGreen && !canGreen && want === "imemory";
        const dwellElapsed = now - group.lastModeSwitchAt > MODE_DWELL_MS;
        if (!pendingSame && (dwellElapsed || leavingUnreachableGreen)) {
          current.api.setDeviceValue(group.id, command.key, command.value);
          group.lastIssuedMode = { key: command.key, value: command.value };
          group.lastModeCommandAt = now;
          group.lastModeSwitchAt = now;
          group.lastCommandAt = now;
          modeIssued = true;
          log("info", `${labelFor(device)}: switching ${command.key} ${command.value ? "on" : "off"} for target ${formatTemp(desired)}°C`);
          const modeName = want === "boost" ? "Boost" : want === "green" ? "Eco" : "Comfort";
          notify(current, `${labelFor(device)}: heating mode ${modeName}`);
        }
      }
      // The setpoint is written on a later round after a mode switch, so the
      // heater's own mode cap is already applied when the new target lands.
      if (!modeIssued) {
        const inEffect = group.lastIssuedTarget !== null &&
          Math.abs(group.lastIssuedTarget - desired) <= current.cfg.echoTolerance;
        const closeEnough = targetNow !== null &&
          Math.abs(targetNow - desired) <= current.cfg.echoTolerance;
        if (!inEffect && !closeEnough) {
          current.api.setDeviceValue(group.id, TARGET_KEY, desired);
          group.lastIssuedTarget = desired;
          group.lastCommandAt = now;
          log("info", `${labelFor(device)}: target → ${formatTemp(desired)}°C`);
        }
      }
    }

    group.info = info;
    summary.targets.push(desired);
    if (tankTemp !== null) {
      summary.tankTemps.push(tankTemp);
      if (tankTemp < desired) summary.below = true;
    }
    if (!available) summary.waiting++;
    if (overridden) summary.overridden++;
    if (switchedOff) summary.switchedOff++;

    const word = modeWord(modeState);
    if (word === "Boost") summary.modes.boost++;
    else if (word === "Eco") summary.modes.green++;
    else if (word === "Comfort") summary.modes.imemory++;
    else summary.modes.none++;

    let detail = `${labelFor(device)}: water ${formatTemp(tankTemp)}°C, set ${formatTemp(targetNow)}°C, target ${formatTemp(desired)}°C, mode ${word}`;
    if (!available) {
      detail += " — waiting for the water temperature";
    } else if (!current.enabled) {
      detail += " — paused from the app";
    } else if (overridden) {
      detail += " — changed by hand, left alone";
    } else if (switchedOff) {
      detail += " — heater is switched off, left alone";
    } else if (winter) {
      detail += " — cold-weather target";
    } else {
      detail += " — warm-weather target";
    }
    summary.details.push(detail);
  }

  if (current.uncontrollable > 0) {
    summary.details.push(
      `${current.uncontrollable} water heater${current.uncontrollable === 1 ? "" : "s"} without a settable target — left alone`,
    );
  }
  return summary;
}

function summaryTarget(summary) {
  return average(summary.targets);
}

function modeWordForSummary(summary) {
  if (summary.modes.boost > 0) return "Boost";
  if (summary.modes.imemory > 0) return "Comfort";
  if (summary.modes.green > 0) return "Eco";
  return "Normal";
}

function statusTextFor(current, summary) {
  if (!current.enabled) return "Paused — water heater left alone";
  if (!current.groups.length) {
    return current.uncontrollable > 0
      ? "Waiting for a controllable water heater"
      : "Waiting for a water heater";
  }
  if (summary.waiting === current.groups.length) return "Waiting for water temperature";
  if (summary.overridden === current.groups.length) return "Set by hand — leaving it alone";
  if (summary.switchedOff === current.groups.length) return "Water heater off — leaving it alone";
  const target = formatTemp(summaryTarget(summary));
  const word = modeWordForSummary(summary);
  const weather = summary.winter ? "cold weather" : "warm weather";
  if (word === "Boost") return `Boost — heating fast to ${target}°C`;
  if (word === "Eco") return `Eco — target ${target}°C (${weather})`;
  if (word === "Comfort") return `Comfort — target ${target}°C (${weather})`;
  return `${summary.below ? "Heating to" : "Holding"} ${target}°C (${weather})`;
}

function subtitleFor(current, summary) {
  if (!current.enabled) return "Paused — water heater left alone";
  if (!current.groups.length) {
    return current.uncontrollable > 0
      ? "No water heater with a settable target — check the heater plugin"
      : "No water heater found — install your water heater plugin";
  }
  if (summary.waiting === current.groups.length) return "Waiting for the water temperature";
  if (summary.overridden === current.groups.length) return "Changed by hand — leaving it alone";
  if (summary.switchedOff === current.groups.length) return "Water heater switched off — leaving it alone";
  const target = formatTemp(summaryTarget(summary));
  const outsideText = summary.outsideTemp === null
    ? "no outside reading, using the cold target"
    : `${formatTemp(summary.outsideTemp)}°C outside`;
  const mode = modeWordForSummary(summary);
  const modePart = mode === "Normal" ? "" : `${mode.toLowerCase()} mode, `;
  const action = `${summary.below ? "heating" : "holding"} to ${target}°C`;
  const manual = summary.overridden > 0 ? `, ${summary.overridden} set by hand` : "";
  const sentence = `${modePart}${action}, ${outsideText}${manual}`;
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

function statusDevice(statePatch, subtitle) {
  return {
    id: STATUS_ID,
    name: "Adaptive Water Heater",
    type: "water_heater",
    capabilities: ["on"],
    state: statePatch,
    metadata: {
      virtual: true,
      kind: "intelligence",
      icon: "water",
      subtitle,
      ui: STATUS_UI,
    },
  };
}

function publish(current) {
  if (!current || current.stopped) return;
  const summary = summaryFor(current);
  const target = summaryTarget(summary);
  const tanks = average(summary.tankTemps);
  const word = modeWordForSummary(summary);
  const patch = {
    on: current.enabled,
    status_text: statusTextFor(current, summary),
    state: !current.enabled ? "paused"
      : !current.groups.length ? "waiting"
      : summary.waiting === current.groups.length ? "waiting"
      : summary.overridden === current.groups.length ? "manual"
      : word.toLowerCase(),
    target_temp: target === null ? "" : target,
    temperature: tanks === null ? "" : tanks,
    outside_temp: summary.outsideTemp === null ? "" : summary.outsideTemp,
    mode: word,
    details: summary.details.join("\n") || "No water heaters detected yet",
  };

  current.api.updateDeviceState(STATUS_ID, patch);

  const subtitle = subtitleFor(current, summary);
  if (subtitle === current.subtitle) return;
  current.subtitle = subtitle;
  // metadata.subtitle is metadata, not state: upsert only when it changes.
  current.api.registerDevice(statusDevice(patch, subtitle));
}

// ── Event handling ───────────────────────────────────────────────────────────

function handleEvent(current, event) {
  if (!current || current.stopped || !event || !event.deviceId) return;
  const id = String(event.deviceId);
  if (id === STATUS_ID) return;
  const before = current.mirror.get(id);
  const group = current.groups.find((entry) => entry.id === id);
  const now = Number(current.now());
  const grace = group && now - group.lastCommandAt < COMMAND_GRACE_MS;
  const label = before ? labelFor(before) : id;

  if (group && event.state && TARGET_KEY in event.state && before) {
    const incoming = temperature(event.state[TARGET_KEY]);
    const previous = temperature(before.values[TARGET_KEY]);
    const issued = group.lastIssuedTarget;
    const echo = issued !== null && incoming !== null &&
      Math.abs(incoming - issued) <= current.cfg.echoTolerance;
    if (incoming !== null && previous !== null && incoming !== previous &&
        !echo && !grace) {
      group.overrideUntil = now + current.cfg.overrideMs;
      group.lastIssuedTarget = null;
      log("info", `${label}: target changed to ${incoming}°C by hand — leaving it alone`);
    }
  }

  if (group && event.state && before) {
    for (const key of MODE_KEYS) {
      if (!(key in event.state)) continue;
      const incoming = truthyOn(event.state[key]);
      const previous = truthyOn(before.values[key]);
      if (incoming === null || previous === null || incoming === previous) continue;
      if (grace) continue;
      const echo = group.lastIssuedMode &&
        group.lastIssuedMode.key === key &&
        group.lastIssuedMode.value === incoming;
      if (echo) continue;
      group.overrideUntil = now + current.cfg.overrideMs;
      group.lastIssuedMode = null;
      log("info", `${label}: ${key} switched ${incoming ? "on" : "off"} by hand — leaving it alone`);
    }
  }

  noteMirror(current, event);
  let relevant = Boolean(group);
  if (!before) {
    const entry = current.mirror.get(id);
    if (entry && (entry.type === "water_heater" || isOutsideDevice(entry))) {
      current.groups = buildGroups(current);
      relevant = true;
    }
  } else if (isOutsideDevice(before)) {
    relevant = true;
  }
  if (relevant) publish(current);
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

function start(config, api) {
  stop();
  const cfg = readConfig(config || (api.getConfig && api.getConfig()));
  state = {
    api,
    cfg,
    mirror: new Map(),
    groups: [],
    uncontrollable: 0,
    outsideTemp: null,
    enabled: readEnabled(),
    subtitle: "Waiting for the hub's device list",
    timer: null,
    disposers: [],
    stopped: false,
    now: clockOverride || (() => Date.now()), // test seam
  };

  api.registerDevice(statusDevice({
    on: state.enabled,
    status_text: "Waiting for water heaters",
    state: "waiting",
    target_temp: "",
    temperature: "",
    outside_temp: "",
    mode: "Normal",
    details: "No water heaters detected yet",
  }, state.subtitle));

  state.disposers.push(
    api.onCommand((id, key, value) => {
      const current = state;
      if (!current || current.stopped || id !== STATUS_ID || key !== "on") return;
      current.enabled = Boolean(value);
      writeEnabled(current.enabled);
      publish(current);
      log("info", current.enabled ? "Enabled from the app" : "Paused from the app");
    }),
  );

  state.disposers.push(
    api.onAction(async (action) => {
      const current = state;
      if (action !== "testConfig") throw new Error(`unknown action: ${action}`);
      if (!current) return { ok: false, message: "Plugin is not running." };
      if (!current.enabled) {
        return { ok: false, message: "Adaptive Water Heater is paused — switch it on first." };
      }
      const ready = current.groups.filter((group) => group.info && group.info.available && !group.info.overridden && !group.info.switchedOff);
      if (!ready.length) {
        const group = current.groups[0];
        const message = !group
          ? current.uncontrollable > 0
            ? `${current.uncontrollable} water heater${current.uncontrollable === 1 ? "" : "s"} without a settable target temperature.`
            : "No water heater found — install your water heater plugin first."
          : group.info && group.info.overridden
            ? "Changed by hand — leaving it alone."
            : group.info && group.info.switchedOff
              ? "Water heater is switched off — leaving it alone."
              : "Waiting for the water temperature.";
        return { ok: false, message };
      }
      const info = ready[0].info;
      const device = current.mirror.get(ready[0].id);
      const outside = current.outsideTemp === null
        ? "no outside reading, cold target"
        : `${formatTemp(current.outsideTemp)}°C outside`;
      return {
        ok: true,
        message: `${labelFor(device)}: water ${formatTemp(info.tankTemp)}°C, set ${formatTemp(info.targetNow)}°C → target ${formatTemp(info.desired)}°C, ${modeWord(info.modeState)} mode — ${outside}.`,
      };
    }),
  );

  state.disposers.push(
    api.onDeviceSnapshot((devices) => {
      const current = state;
      if (!current || current.stopped) return;
      current.mirror.clear();
      for (const device of Array.isArray(devices) ? devices : []) noteMirror(current, device);
      current.groups = buildGroups(current);
      log("info", `Using ${current.groups.length} water heater(s) from the hub device list`);
      publish(current);
    }),
  );

  state.disposers.push(
    api.onDeviceEvent((event) => handleEvent(state, event)),
  );

  api.subscribeDeviceEvents();
  state.timer = setInterval(() => publish(state), cfg.intervalMs);
  state.timer.unref();
}

function setConfig(config) {
  const api = state && state.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (!state) return;
  const current = state;
  current.stopped = true;
  if (current.timer) clearInterval(current.timer);
  current.timer = null;
  while (current.disposers.length) current.disposers.pop()();
  if (state === current) state = null;
}

// Test seams, prefixed as the plugin guide allows. Never used by the hub.
function __tick() {
  publish(state);
}
function __setNow(fn) {
  clockOverride = fn || null;
  if (state) state.now = clockOverride || (() => Date.now());
}
function __status() {
  if (!state) return null;
  return {
    timerActive: Boolean(state.timer),
    disposerCount: state.disposers.length,
    groups: state.groups.length,
    enabled: state.enabled,
    outsideTemp: state.outsideTemp,
  };
}

module.exports = { start, setConfig, stop, __tick, __setNow, __status };
