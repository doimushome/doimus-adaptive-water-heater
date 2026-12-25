"use strict";

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../index.js");

let dataDir;
const previousDataDir = process.env.DOIMUS_DATA;
before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "awh-test-"));
  process.env.DOIMUS_DATA = dataDir;
});
after(() => {
  if (previousDataDir === undefined) delete process.env.DOIMUS_DATA;
  else process.env.DOIMUS_DATA = previousDataDir;
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});
beforeEach(() => {
  plugin.stop();
  fs.rmSync(path.join(dataDir, "doimus-adaptive-water-heater.json"), { force: true });
});

const STATUS_ID = "doimus-adaptive-water-heater";
const NOON = new Date(2026, 11, 24, 12, 0, 0).getTime();
const MINUTE = 60 * 1000;

function harness(config = {}, devices = []) {
  const h = {
    now: NOON,
    devices,
    registered: [],
    updates: [],
    commands: [],
    disposed: 0,
    logs: [],
    subscribeCount: 0,
    handlers: { command: null, action: null, snapshot: null, event: null },
  };
  const slot = (name) => (fn) => {
    h.handlers[name] = fn;
    return () => {
      if (h.handlers[name] === fn) {
        h.handlers[name] = null;
        h.disposed++;
      }
    };
  };
  h.api = {
    registerDevice: (device) => h.registered.push(device),
    updateDeviceState: (id, state) => h.updates.push({ id, state }),
    setDeviceValue: (id, key, value) => h.commands.push({ id, key, value }),
    onCommand: slot("command"),
    onAction: slot("action"),
    onDeviceSnapshot: slot("snapshot"),
    onDeviceEvent: slot("event"),
    subscribeDeviceEvents: () => {
      h.subscribeCount++;
      if (h.handlers.snapshot) h.handlers.snapshot(h.devices);
    },
    getConfig: () => config,
    log: (level, message) => h.logs.push({ level, message }),
  };
  h.emit = (ev) => h.handlers.event && h.handlers.event(ev);
  h.command = (...args) => h.handlers.command && h.handlers.command(...args);
  h.action = (...args) => h.handlers.action ? h.handlers.action(...args) : undefined;
  h.status = () => h.updates.filter((u) => u.id === STATUS_ID).pop().state;
  h.card = () => h.registered.filter((d) => d.id === STATUS_ID).pop();
  h.subtitle = () => h.card().metadata.subtitle;
  h.commandsTo = (id) => h.commands.filter((c) => c.id === id);
  h.clearCommands = () => (h.commands.length = 0);
  return h;
}

function start(h, config = {}, devices = []) {
  h.devices = devices;
  plugin.__setNow(() => h.now);
  plugin.start(config, h.api);
  return h;
}

// Ariston Lydos-style heater: exposes Eco (green), Comfort (imemory) and Boost.
function heater(state = {}, overrides = {}) {
  return {
    id: "heater-1",
    name: "Ariston Heater",
    type: "water_heater",
    capabilities: ["power", "target_temp", "heating_state", "mode", "boost", "imemory", "green", "min_target_temp", "max_target_temp"],
    state: {
      power: true,
      temperature: 50,
      target_temp: 53,
      heating_state: 1,
      min_target_temp: 40,
      max_target_temp: 65,
      boost: false,
      imemory: false,
      green: false,
      ...state,
    },
    ...overrides,
  };
}

function weather(temp, id = "weather-core") {
  return {
    id,
    name: "Weather",
    type: "sensor",
    capabilities: ["temperature"],
    state: { temperature: temp },
  };
}

function heaterEvent(state, overrides = {}) {
  return {
    deviceId: "heater-1",
    type: "water_heater",
    name: "Ariston Heater",
    capabilities: ["power", "target_temp", "heating_state", "mode", "boost", "imemory", "green"],
    state,
    ...overrides,
  };
}

test("warm weather picks the summer target and turns Eco mode on", () => {
  const h = harness();
  try {
    start(h, {}, [weather(18), heater()]);
    assert.deepStrictEqual(h.commandsTo("heater-1"), [{ id: "heater-1", key: "green", value: true }]);
    assert.strictEqual(h.status().on, true);
    assert.strictEqual(h.status().target_temp, 53);
    assert.strictEqual(h.status().outside_temp, 18);
    assert.match(h.status().details, /water 50°C.*target 53°C.*mode Normal/i);

    // The heater confirms the mode; no duplicate command, and the card says Eco.
    h.clearCommands();
    h.emit(heaterEvent({ green: true, imemory: false, boost: false }));
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("heater-1"), []);
    assert.match(h.status().status_text, /Eco/);
    assert.match(h.status().status_text, /warm weather/);
    assert.match(h.subtitle(), /Eco mode, heating to 53°C, 18°C outside/);
    assert.match(h.status().details, /mode Eco/i);
  } finally {
    plugin.stop();
  }
});

test("cold weather raises the target; the setpoint follows after the mode lands", () => {
  const h = harness();
  try {
    start(h, {}, [weather(5), heater({ green: true, target_temp: 53 })]);
    // 56 > green cap: Eco cannot serve it, so Comfort is switched on first and
    // the target waits for the next round (the heater caps per mode).
    assert.deepStrictEqual(h.commandsTo("heater-1"), [{ id: "heater-1", key: "imemory", value: true }]);
    h.emit(heaterEvent({ green: false, imemory: true, target_temp: 53 }));
    assert.deepStrictEqual(h.commandsTo("heater-1"), [
      { id: "heater-1", key: "imemory", value: true },
      { id: "heater-1", key: "target_temp", value: 56 },
    ]);
    assert.match(h.status().status_text, /Comfort/);
    assert.match(h.status().status_text, /cold weather/);
    assert.strictEqual(h.status().target_temp, 56);
  } finally {
    plugin.stop();
  }
});

test("without an outside reading the cold-weather target is kept", () => {
  const h = harness();
  try {
    start(h, {}, [heater({ target_temp: 56, imemory: true })]);
    assert.strictEqual(h.status().target_temp, 56);
    assert.strictEqual(h.status().outside_temp, "");
    assert.deepStrictEqual(h.commandsTo("heater-1"), []);
    assert.match(h.status().status_text, /56/);
  } finally {
    plugin.stop();
  }
});

test("winter hysteresis: once cold, the threshold needs +1 °C to go back to summer", () => {
  const h = harness();
  try {
    start(h, {}, [weather(5), heater({ imemory: true, green: false, target_temp: 56 })]);
    assert.deepStrictEqual(h.commandsTo("heater-1"), []);

    h.now += 11 * MINUTE;
    h.clearCommands();
    h.emit({ deviceId: "weather-core", type: "sensor", name: "Weather", capabilities: ["temperature"], state: { temperature: 10.5 } });
    assert.deepStrictEqual(h.commandsTo("heater-1"), [], "10.5 still counts as winter once winter has started");
    assert.strictEqual(h.status().target_temp, 56);

    h.clearCommands();
    h.emit({ deviceId: "weather-core", type: "sensor", name: "Weather", capabilities: ["temperature"], state: { temperature: 11.5 } });
    assert.deepStrictEqual(h.commandsTo("heater-1"), [{ id: "heater-1", key: "green", value: true }]);
  } finally {
    plugin.stop();
  }
});

test("boost is a daytime-only emergency with low showers, held until the deadband", () => {
  const h = harness();
  try {
    // Cold target 56, tank 45 => gap 11 > 8, no showers info => low showers.
    start(h, {}, [weather(5), heater({ temperature: 45, target_temp: 53, green: true })]);
    assert.deepStrictEqual(h.commandsTo("heater-1"), [{ id: "heater-1", key: "boost", value: true }]);

    // Echo arrives; after the dwell the tank is at 49 (gap 7 > deadband 2) => Boost held.
    h.emit(heaterEvent({ boost: true, green: false, imemory: false }));
    h.now += 11 * MINUTE;
    h.clearCommands();
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("heater-1"), []);

    // Tank at 55 (gap 1 <= deadband) => Boost released for Comfort.
    h.now += 11 * MINUTE;
    h.emit(heaterEvent({ temperature: 55 }));
    assert.deepStrictEqual(h.commandsTo("heater-1"), [{ id: "heater-1", key: "imemory", value: true }]);
  } finally {
    plugin.stop();
  }
});

test("boost is never used at night or when showers are already ready", () => {
  const night = harness();
  try {
    night.now = new Date(2026, 11, 24, 23, 0, 0).getTime();
    start(night, {}, [weather(5), heater({ temperature: 45, target_temp: 53, green: true })]);
    assert.deepStrictEqual(night.commandsTo("heater-1"), [{ id: "heater-1", key: "imemory", value: true }]);
  } finally {
    plugin.stop();
  }

  const showers = harness();
  try {
    start(showers, {}, [
      weather(5),
      heater({ temperature: 45, target_temp: 53, green: true, available_showers: 3, max_showers: 4 }),
    ]);
    assert.deepStrictEqual(showers.commandsTo("heater-1"), [{ id: "heater-1", key: "imemory", value: true }]);
  } finally {
    plugin.stop();
  }
});

test("a heater switched off is left alone until it is back on", async () => {
  const h = harness();
  try {
    start(h, {}, [weather(5), heater({ power: false, temperature: 45, target_temp: 53, green: true })]);
    assert.deepStrictEqual(h.commandsTo("heater-1"), [], "switched-off heater gets no boost or target writes");
    assert.match(h.status().status_text, /Water heater off/);
    assert.match(h.subtitle(), /switched off/);
    assert.match(h.status().details, /switched off, left alone/);

    const check = await h.action("testConfig");
    assert.strictEqual(check.ok, false);
    assert.match(check.message, /switched off/);

    h.emit(heaterEvent({ power: true }));
    assert.deepStrictEqual(h.commandsTo("heater-1"), [{ id: "heater-1", key: "boost", value: true }]);
  } finally {
    plugin.stop();
  }
});

test("an `on` power flag also pauses the control when the heater is off", () => {
  const h = harness();
  try {
    const tado = {
      id: "heater-1",
      name: "Tado Heater",
      type: "water_heater",
      capabilities: ["on", "target_temp", "min_target_temp", "max_target_temp"],
      state: { on: false, temperature: 45, target_temp: 53, min_target_temp: 40, max_target_temp: 65 },
    };
    start(h, {}, [weather(5), tado]);
    assert.deepStrictEqual(h.commandsTo("heater-1"), []);
    assert.match(h.status().status_text, /Water heater off/);

    h.emit({
      deviceId: "heater-1",
      type: "water_heater",
      name: "Tado Heater",
      capabilities: ["on", "target_temp", "min_target_temp", "max_target_temp"],
      state: { on: true },
    });
    assert.deepStrictEqual(h.commandsTo("heater-1"), [{ id: "heater-1", key: "target_temp", value: 56 }]);
  } finally {
    plugin.stop();
  }
});

test("a boost-only heater is released back to its normal program", () => {
  const h = harness();
  try {
    const onlyBoost = {
      id: "heater-1",
      name: "Evo Heater",
      type: "water_heater",
      capabilities: ["power", "target_temp", "heating_state", "boost", "min_target_temp", "max_target_temp"],
      state: { temperature: 45, target_temp: 56, min_target_temp: 40, max_target_temp: 65, boost: false },
    };
    start(h, {}, [weather(5), onlyBoost]);
    assert.deepStrictEqual(h.commandsTo("heater-1"), [{ id: "heater-1", key: "boost", value: true }]);

    h.now += 11 * MINUTE;
    h.clearCommands();
    const onlyBoostCaps = ["power", "target_temp", "heating_state", "boost", "min_target_temp", "max_target_temp"];
    h.emit(heaterEvent({ boost: true, temperature: 55 }, { capabilities: onlyBoostCaps }));
    assert.deepStrictEqual(h.commandsTo("heater-1"), [{ id: "heater-1", key: "boost", value: false }]);
  } finally {
    plugin.stop();
  }
});

test("a heater with only a settable target still gets the weather-aware target", () => {
  const h = harness();
  try {
    const plain = {
      id: "heater-1",
      name: "Plain Tank",
      type: "water_heater",
      capabilities: ["target_temp", "min_target_temp", "max_target_temp"],
      state: { temperature: 50, target_temp: 53, min_target_temp: 40, max_target_temp: 65 },
    };
    start(h, {}, [weather(2), plain]);
    assert.deepStrictEqual(h.commandsTo("heater-1"), [{ id: "heater-1", key: "target_temp", value: 56 }]);
  } finally {
    plugin.stop();
  }
});

test("leaving an unreachable Eco skips the 10-minute dwell; other switches wait for it", () => {
  const h = harness();
  try {
    start(h, {}, [weather(18), heater({ temperature: 50, target_temp: 53 })]);
    h.emit(heaterEvent({ green: true }));
    assert.deepStrictEqual(h.commandsTo("heater-1"), [{ id: "heater-1", key: "green", value: true }]);

    // One minute later it turns cold: Eco can no longer reach 56 => switch now.
    h.now += MINUTE;
    h.clearCommands();
    h.emit({ deviceId: "weather-core", type: "sensor", name: "Weather", capabilities: ["temperature"], state: { temperature: 5 } });
    assert.deepStrictEqual(h.commandsTo("heater-1"), [{ id: "heater-1", key: "imemory", value: true }]);

    // Going warm again, Comfort -> Eco must wait for the dwell.
    h.emit(heaterEvent({ imemory: true, green: false }));
    h.now += MINUTE;
    h.clearCommands();
    h.emit({ deviceId: "weather-core", type: "sensor", name: "Weather", capabilities: ["temperature"], state: { temperature: 18 } });
    assert.deepStrictEqual(h.commandsTo("heater-1").filter((c) => c.key === "green"), [], "dwell blocks the Eco switch");

    h.now += 11 * MINUTE;
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("heater-1").filter((c) => c.key === "green"), [{ id: "heater-1", key: "green", value: true }]);
  } finally {
    plugin.stop();
  }
});

test("master switch off pauses commands and is persisted across restarts", () => {
  const h = harness();
  try {
    start(h, {}, [weather(5), heater({ green: true, target_temp: 53 })]);
    const firstCommands = h.commands.length;
    assert.ok(firstCommands > 0);

    h.clearCommands();
    h.command(STATUS_ID, "on", false);
    assert.strictEqual(h.status().on, false);
    assert.strictEqual(h.status().state, "paused");
    assert.match(h.subtitle(), /Paused/);

    h.now += 11 * MINUTE;
    h.clearCommands();
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("heater-1"), [], "paused means the heater is left alone");

    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, "doimus-adaptive-water-heater.json"), "utf8"));
    assert.deepStrictEqual(saved, { enabled: false });

    plugin.stop();
    const restarted = harness();
    restarted.now = h.now;
    start(restarted, {}, [weather(5), heater({ green: true, target_temp: 53 })]);
    assert.strictEqual(restarted.status().on, false);
    assert.deepStrictEqual(restarted.commandsTo("heater-1"), []);

    restarted.command(STATUS_ID, "on", true);
    assert.strictEqual(restarted.status().on, true);
    assert.ok(restarted.commandsTo("heater-1").length > 0, "switching it back on resumes the control");
  } finally {
    plugin.stop();
  }
});

test("a hand change pauses only that heater; our echoes are not hand changes", () => {
  const h = harness();
  try {
    start(h, {}, [weather(5), heater({ temperature: 50, target_temp: 53 })]);
    // Snapshot issued Comfort (mode first, target on the next round).
    h.emit(heaterEvent({ imemory: true, green: false }));
    assert.deepStrictEqual(h.commandsTo("heater-1"), [
      { id: "heater-1", key: "imemory", value: true },
      { id: "heater-1", key: "target_temp", value: 56 },
    ]);

    // Echo of our own target write is ignored.
    h.emit(heaterEvent({ target_temp: 56 }));
    h.now += 20_000; // past the command grace window
    plugin.__tick();
    assert.strictEqual(h.status().state, "comfort");
    assert.match(h.status().details, /target 56°C/);

    // A hand target change pauses the heater.
    h.clearCommands();
    h.emit(heaterEvent({ target_temp: 61 }));
    h.now += 1000;
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("heater-1"), []);
    assert.match(h.status().status_text, /Set by hand/);
    assert.match(h.subtitle(), /Changed by hand/);

    // After the override window the intelligence resumes.
    h.now += 31 * MINUTE;
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("heater-1"), [{ id: "heater-1", key: "target_temp", value: 56 }]);
  } finally {
    plugin.stop();
  }
});

test("a hand mode change is respected as an override too", () => {
  const h = harness();
  try {
    start(h, {}, [weather(18), heater({ temperature: 50, target_temp: 53 })]);
    h.emit(heaterEvent({ green: true }));
    h.now += 20_000;
    plugin.__tick();
    assert.strictEqual(h.status().mode, "Eco");

    h.clearCommands();
    // Someone switches Comfort on by hand from the app.
    h.emit(heaterEvent({ green: false, imemory: true }));
    h.now += 1000;
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("heater-1"), []);
    assert.match(h.status().status_text, /Set by hand/);
  } finally {
    plugin.stop();
  }
});

test("non-heaters, virtual devices and a heater without a target are left alone", () => {
  const h = harness();
  try {
    const devices = [
      weather(5),
      heater({ temperature: 50, target_temp: 53 }),
      { id: "fake-heater", name: "Virtual", type: "water_heater", metadata: { virtual: true }, capabilities: ["target_temp", "temperature"], state: { temperature: 50, target_temp: 53 } },
      { id: "sensor-1", name: "Sensor", type: "sensor", capabilities: ["temperature"], state: { temperature: 20 } },
      { id: "broken-heater", name: "Old Tank", type: "water_heater", capabilities: ["temperature"], state: { temperature: 50 } },
    ];
    start(h, {}, devices);
    assert.deepStrictEqual(h.commands.filter((c) => c.id !== "heater-1"), []);
    assert.match(h.status().details, /1 water heater without a settable target — left alone/);
  } finally {
    plugin.stop();
  }
});

test("status card follows the intelligence contract and testConfig explains it", async () => {
  const h = harness();
  try {
    start(h, {}, [weather(18), heater({ temperature: 50, target_temp: 53 })]);
    h.emit(heaterEvent({ green: true }));
    const card = h.card();
    assert.strictEqual(card.id, STATUS_ID);
    assert.strictEqual(card.metadata.virtual, true);
    assert.strictEqual(card.metadata.kind, "intelligence");
    assert.strictEqual(card.metadata.icon, "water");
    assert.ok(card.metadata.subtitle.length > 0);
    assert.deepStrictEqual(card.capabilities, ["on"]);
    const keys = card.metadata.ui.sections[0].rows.map((row) => row.key);
    assert.deepStrictEqual(keys, ["status_text", "target_temp", "temperature", "mode", "outside_temp", "details"]);

    const result = await h.action("testConfig");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /water 50°C/);
    assert.match(result.message, /target 53°C/);
    assert.match(result.message, /Eco/);

    await assert.rejects(() => h.action("nope"), /unknown action/);

    h.command(STATUS_ID, "on", false);
    const paused = await h.action("testConfig");
    assert.strictEqual(paused.ok, false);
    assert.match(paused.message, /paused/);
  } finally {
    plugin.stop();
  }
});

test("an empty hub reports waiting and never commands anything", async () => {
  const h = harness();
  try {
    start(h, {}, []);
    assert.deepStrictEqual(h.commands, []);
    assert.match(h.status().status_text, /Waiting for a water heater/);
    assert.match(h.subtitle(), /No water heater found/);
    const result = await h.action("testConfig");
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /No water heater found/);
  } finally {
    plugin.stop();
  }
});

test("unrelated device events do not republish the status card", () => {
  const h = harness();
  try {
    start(h, {}, [weather(18), heater()]);
    const before = h.updates.length;
    h.emit({ deviceId: "sensor-9", type: "sensor", name: "Room sensor", capabilities: ["temperature"], state: { temperature: 22 } });
    assert.strictEqual(h.updates.length, before);
  } finally {
    plugin.stop();
  }
});

test("stop tears down every handler and the interval timer", () => {
  const h = harness();
  start(h, {}, [weather(5), heater()]);
  const status = plugin.__status();
  assert.strictEqual(status.timerActive, true);
  assert.strictEqual(status.groups, 1);
  plugin.stop();
  assert.strictEqual(h.disposed, 4);
  assert.strictEqual(plugin.__status(), null);
});
