# cd-from-flight

Recover a drag coefficient from a rocket altimeter's flight log.

Copied from `mmrocket-sim/packages/app/scripts/cdFromFlight.mjs`, which stays where it is. This copy adds a barometer-only mode and readers for more altimeters.

## Two modes

**accel**: Cd vs Mach from an axial accelerometer trace. The script integrates velocity from liftoff and inverts drag during coast with `Cd = 2D / (rho v^2 A)`. This is Adrian Adamson's method, and the comments in `src/cdFromFlight.mjs` explain it step by step.

**baro**: one average Cd from a barometric altitude log. It simulates the coast from shortly after burnout to apogee and fits three numbers to the measured altitude curve: the starting altitude, the starting velocity and Cd. Fitting the starting velocity keeps the motor's real impulse out of the answer. Every run ends with a verdict:

| Verdict | Meaning |
|---|---|
| USABLE | No warnings. |
| WEAK | A number came out, with warnings that say what limits it. |
| NOT VIABLE | The trace cannot separate drag from noise, or the fit is not physical. |

The baro report always states what this mode cannot do:

- It gives one Cd over the coast's Mach range, not a curve.
- It assumes vertical flight. A coast tilted 15 degrees reads about 3.5% high, and 30 degrees about 15% high.
- An altitude-only export carries the altimeter's own pressure-to-altitude conversion.

Each report also prints a systematic error budget, re-fitted on that flight. Pad temperature matters more than it looks. A height-scale error is amplified by gravity over the average drag deceleration, so on a typical sport flight a 10 C error moves Cd about 12%. Give `--pad-temp-c` whenever you have it.

`--mode auto`, the default, uses accel when the log has a usable accelerometer and baro otherwise. If the accel mode refuses a trace (for example, it has no pad segment to calibrate from), auto falls back to baro and says why.

## Usage

```
node src/cdFromFlight.mjs <log> --mass-kg 0.54 --diameter-in 2.13 --site-elevation-m 540 [--pad-temp-c 18] [--burn-time-s 1.6]
node src/cdFromFlight.mjs --list-devices
node src/cdFromFlight.mjs --help
```

`--mass-kg` is the burnout mass. There is no default for mass, diameter or the density source, and nothing ever assumes sea level.

Heights must be measured from the pad (AGL). When the altitude heading does not say AGL and the maker's format does not settle it, accel mode requires `--altitude-datum agl` or `--altitude-datum msl`. Baro mode assumes AGL and says so in the notes. With `msl`, `--site-elevation-m` converts the heights to AGL.

Both modes refuse a log with missing readings around apogee, because the highest sample may not be the real peak. Pass `--apogee-s` if you know the time.

Both modes also refuse missing readings during the coast. In baro mode, `--fit-start-s` or `--fit-end-s` can limit the fit to one side of the gap.

## Supported altimeters

No real export from any of these devices was available when the readers were written. Each reader states what its format rests on, and `--list-devices` prints it. Tests use synthetic files written in those formats.

| Device | Mode | Format source |
|---|---|---|
| Altus Metrum EasyMega, EasyMotor, EasyTimer, TeleMega | accel | AltOS source (`AltosCSV.java`) |
| Altus Metrum EasyMini, TeleMini | baro | AltOS source |
| Altus Metrum TeleMetrum | accel with `--device altus-telemetrum`, otherwise baro | AltOS source |
| Eggtimer Proton | accel if the log has pad samples, otherwise baro | Proton guide 2.01C |
| Eggtimer Quantum | baro | third-party parser |
| Featherweight Blue Jay | baro (accelerometer columns not documented) | name patterns only |
| Featherweight Blue Raven | accel (high-rate file), baro (low-rate file) | tested on two real flights in mmrocket-sim |
| Featherweight Raven (FIP export) | accel | name patterns only |
| Jolly Logic AltimeterThree | accel | name patterns only |
| Missile Works RRC2+ | refused: records peak altitude only | product documentation |
| Missile Works RRC3 (mDACS) | baro | third-party parser |
| PerfectFlite Firefly | refused: records peak altitude only | product documentation |
| PerfectFlite Pnut, StratoLogger CF (DataCap .pf2) | baro | head of a real StratoLogger CF log in a third-party parser |

Notes on specific formats:

- **Altus Metrum** exports acceleration with gravity removed, so the reader adds 1 g back. On an EasyMini or TeleMini, AltOS calculates that column from speed. A CSV does not name its board, so the reader trusts the accelerometer only when the file proves one exists: an `accel_x` column, a `motor_pressure` column, or no barometer at all. A TeleMetrum has a real accelerometer but no such marker, so declare it with `--device altus-telemetrum`.
- **Name-pattern readers** (Blue Jay, Raven, AltimeterThree) print the channels they picked. A baro fit on one of these logs is never graded better than WEAK. Use `--time-column`, `--accel-column`, `--altitude-column` and `--pressure-column` if a pattern picks the wrong channel.
- **Firefly and RRC2+ do not work as requested.** They were asked for in baro mode, but their published documentation shows they record only the peak altitude, with no time and altitude curve. A coast fit needs the curve, so both readers refuse with code F4 and say why. If one of them does export a time and altitude curve, run it with `--device generic-baro` and name the columns with `--time-column` and `--altitude-column`.
- **Eggtimer and RRC3 files** do not state their altitude unit. Eggtimer is read as feet, its documented default; pass `--altitude-unit m` if your board is set to metric. The RRC3 unit is checked against its pressure column, and a contradiction is refused.

## Tests

```
npm install
npm test
```

The real-flight tests in `test/cdFromFlight.test.mjs` use Adrian Adamson's Blue Raven logs, which cannot be committed. Point `CDFF_REFERENCE_ROOT` (or mmrocket-sim's `MMRSIM_REFERENCE_ROOT`) at the folder that holds `User files/` to run them. Without it they skip. The engine-constants check reads `../../mmrocket-sim/packages/engine/src/index.ts` and skips if that file is missing.

## Credits

- **Adrian Adamson** published the accelerometer method on The Rocketry Forum (TRF), in the thread "Taking a shot at the G record", post 2504860.
- **mmrocket-sim**: original `cdFromFlight.mjs` and tests.

