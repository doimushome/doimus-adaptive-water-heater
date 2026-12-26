# doimus-adaptive-water-heater

A small, local Doimus **processor** for the water heaters you already have.
No hardware, account or cloud of its own: it reads your heater's tank
temperature, the hub's outside temperature and the heater's available-shower
estimate, then sets the target temperature and switching modes back.

It takes over the "smart" optimisation that used to live inside the
`doimus-ariston-heater` plugin, so that plugin is once again only a driver for
its hardware.

## What it does

- **Weather-aware target.** It reads the outside temperature from the hub's
  **Weather** service (`weather-core`), or any outdoor temperature sensor on
  the hub. Below **Cold outside below** it aims for **Cold weather target**
  (56 °C by default); above it, **Warm weather target** (53 °C by default).
  Once in cold weather the threshold has 1 °C of hysteresis, so a reading on
  the line does not flip the target back and forth. Without any outside
  reading it keeps the safer cold-weather target.
- **Cheapest heating mode.** When the heater declares its own mode toggles
  (`green`, `imemory`, `boost`), it picks one:
  - **Eco** (`green`, heat pump only, cheap) whenever the target fits the
    heater's eco cap (`green_cap_c`, 53 °C by default).
  - **Comfort** (`imemory`, may use the resistor) for higher targets, like
    the 56 °C cold-weather target.
  - **Boost** (`boost`, resistor) only as a daytime emergency: more than
    **Boost when this far below target** (8 °C) behind the target **and** at
    most one shower ready. It is held until the tank is within **How close is
    close enough** (2 °C) and never used at night (22:00–06:00).
  - A heater that only exposes Boost (no Eco/Comfort toggles) is switched
    back to its normal program once Boost is no longer needed.
  - Mode changes are spaced at least 10 minutes apart, except leaving Eco
    when the target no longer fits its cap — staying there would be wrong.
- **Manual override.** A target or mode changed by hand (in the app, on the
  heater itself, or from another automation) leaves that water heater alone
  for the override period. Echoes of its own commands do not count.
- **Declared capabilities only.** It writes `target_temp` and the mode keys
  (`green`, `imemory`, `boost`) only on heaters that declare them; anything
  else is skipped. Heater limits are read from the heater itself
  (`min_target_temp`) and `max_target_c`; targets are clamped to them.
- **One virtual card.** A master on/off switch, a plain-language Status row
  (`Eco — target 53°C (warm weather)`), a subtitle
  (`Eco mode, holding to 53°C, 18°C outside`), and a breakdown of each heater
  (water temperature, current setpoint, chosen target, mode, and why it is
  waiting or left alone).

## Setup

1. Install the plugin with `devices:read`, `devices:write`, `devices:virtual`
   and `notifications`. It starts on its own; there is no required config.
2. Make sure your water heater plugin is installed and shows a `water_heater`
   device with `target_temp`, `temperature` and (for mode switching)
   `boost`/`green`/`imemory`.
3. For outside-temperature awareness, enable the hub's **Weather** service
   (API key + coordinates). Without it, the cold-weather target is used.
4. Optionally adjust **Cold weather target** and **Warm weather target**. Save;
   the app runs the check and reports what it found.

Everything else is under Advanced.

### Fine-tuning

- `winter_threshold_c` (default 10): outside temperature separating the two targets.
- `deadband_c` (default 2): how close to the target Boost stops.
- `boost_gap_c` (default 8): how far behind the target Boost starts.
- `green_cap_c` (default 53): the heater's eco-mode temperature ceiling.
- `max_target_c` (default 65): ceiling for every requested target.
- `interval_seconds` (default 60), `override_minutes` (default 30), `echo_tolerance_c` (default 0.25).
- `notify` (default true): push when the heating mode switches.

## Limits

- Only `water_heater` devices that declare `target_temp` and publish
  `temperature` are controlled. A heater without a settable target is counted
  and left alone.
- It does not switch the heater on or off and does not use price tariffs or
  schedules yet. A heater whose own power flag (`on` or `power`) is off is left
  alone — no mode or target writes — until it is switched back on.
- Mode switching relies on the heater plugin exposing its own mode toggles
  (`boost`, `green`, `imemory`); a heater without them still gets the
  weather-aware target.
- Adding or changing a heater needs a plugin restart (or a config save) to
  refresh the device snapshot; live events then keep the known heaters current.
- Manual overrides and the winter hysteresis live in memory: a restart resumes
  from the device mirror and the outside reading. The master switch is
  persisted under `DOIMUS_DATA`, so a restart or config save keeps it paused.

## Development

```bash
npm test                # node:test with a fake hub API
node --check index.js
```

## License

MIT — see [LICENSE.md](LICENSE.md).
