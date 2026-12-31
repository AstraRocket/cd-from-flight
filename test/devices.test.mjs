/**
 * Device readers, end to end through the CLI. Each file is SYNTHETIC, written
 * in the format devices.mjs was told the maker uses; none is a real export.
 * These tests prove the readers do what the documented formats say, not that
 * the documentation is right.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cdFromFlight.mjs';
import { readLog, listDevices, parseTable } from '../src/devices.mjs';
import { isaPressure } from '../src/baroCoastFit.mjs';
import {
  flyVertical, sample, perfectFliteText, quantumText, rrc3Text, altusText, protonText, blueJayText,
  genericBaroText, toUtf16, FT,
} from './synthLogs.mjs';

const SITE_M = 540;
const PAD_K = 288.15 - 0.0065 * SITE_M;
// Flown through the standard atmosphere for the site, so altitude-only logs
// (density from ISA) and pressure logs (density from pressure) agree.
const flight = flyVertical({ padPressurePa: isaPressure(0, SITE_M), padTempK: PAD_K });
const MASS = flight.burnoutMassKg;
const dir = mkdtempSync(join(tmpdir(), 'cdff-devices-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Run the CLI and capture stdout, stderr and the JSON summary. */
function run(name, content, extra = []) {
  const path = join(dir, name);
  writeFileSync(path, content);
  const out = [];
  const err = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...a) => out.push(a.join(' ')));
  const error = vi.spyOn(console, 'error').mockImplementation((...a) => err.push(a.join(' ')));
  try {
    const code = main(['node', 'cdFromFlight.mjs', path, '--mass-kg', String(MASS), '--diameter-m', '0.054',
      '--site-elevation-m', String(SITE_M), '--json', ...extra]);
    const text = out.join('\n');
    return { code, json: code === 0 ? JSON.parse(text) : null, stderr: err.join('\n') };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

const near = (cd, tol = 0.03) => expect(Math.abs(cd / 0.45 - 1)).toBeLessThan(tol);
const baroSamples = (o = {}) => sample(flight, { start: -2, noiseM: 0.2, ...o });

describe('barometer-only devices run the coast fit', () => {
  it('PerfectFlite StratoLogger CF (.pf2, whole feet)', () => {
    const r = run('slcf.pf2', perfectFliteText(baroSamples({ start: 0, quantumM: FT })), ['--burnout-s', '1.6']);
    expect(r.code).toBe(0);
    expect(r.json.mode).toBe('baro');
    expect(r.json.deviceLabel).toBe('PerfectFlite SLCF');
    near(r.json.cd);
  });

  it('PerfectFlite Pnut', () => {
    const r = run('pnut.pf2', perfectFliteText(baroSamples({ start: 0, quantumM: FT }), { model: 'Pnut' }), ['--burnout-s', '1.6']);
    expect(r.code).toBe(0);
    expect(r.json.deviceLabel).toBe('PerfectFlite Pnut');
    near(r.json.cd);
  });

  it('PerfectFlite metric file, unit read from the Apogee line', () => {
    const r = run('slcf-m.pf2', perfectFliteText(baroSamples({ start: 0 }), { metric: true }), ['--burnout-s', '1.6']);
    expect(r.code).toBe(0);
    near(r.json.cd);
    expect(r.json.notes.join(' ')).toMatch(/meters from the preamble/);
  });

  it('Eggtimer Quantum', () => {
    const r = run('quantum.csv', quantumText(baroSamples()), ['--burnout-s', '1.6']);
    expect(r.code).toBe(0);
    expect(r.json.deviceLabel).toBe('Eggtimer Quantum');
    expect(r.json.notes.join(' ')).toMatch(/feet is the default/);
    near(r.json.cd);
  });

  it('Missile Works RRC3, tab-delimited US export with pressure in hPa', () => {
    const r = run('rrc3.csv', rrc3Text(baroSamples()), ['--burnout-s', '1.6']);
    expect(r.code).toBe(0);
    expect(r.json.deviceLabel).toMatch(/RRC3/);
    expect(r.json.altitudeOnly).toBe(false);
    near(r.json.cd);
  });

  it('Missile Works RRC3, UTF-16 semicolon export with decimal commas', () => {
    const r = run('rrc3-eu.csv', toUtf16(rrc3Text(baroSamples(), { flavor: 'eu' })), ['--burnout-s', '1.6']);
    expect(r.code).toBe(0);
    near(r.json.cd);
  });

  it('RRC3: refuses an altitude unit the pressure column contradicts', () => {
    const r = run('rrc3-bad.csv', rrc3Text(baroSamples()), ['--altitude-unit', 'm', '--burnout-s', '1.6']);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/F2:.*altitude unit is wrong/);
  });

  it('a generic time/altitude CSV', () => {
    const r = run('generic.csv', genericBaroText(baroSamples()), ['--burnout-s', '1.6']);
    expect(r.code).toBe(0);
    expect(r.json.mode).toBe('baro');
    near(r.json.cd);
    expect(r.json.verdict).not.toBe('USABLE'); // unpublished format: never better than WEAK
  });

  it.each(['perfectflite-firefly', 'missileworks-rrc2'])('%s: refuses, it records only peak altitude', (id) => {
    const r = run(`${id}.csv`, genericBaroText(baroSamples()), ['--device', id]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/F4:.*only the peak altitude/);
  });
});

describe('accelerometer devices run the accel inversion', () => {
  it('Altus Metrum TeleMega (gravity-removed m/s^2, no pad rows, accel_x present)', () => {
    const s = sample(flight, { start: 0, rateHz: 100 });
    const r = run('telemega.csv', altusText(s, { kind: 'telemega' }), ['--pad-temp-c', String(PAD_K - 273.15)]);
    expect(r.code).toBe(0);
    expect(r.json.device).toBe('altus-metrum');
    expect(r.json.scaleNote).toMatch(/declared by the device reader/);
    expect(Math.abs(r.json.band.cd / 0.45 - 1)).toBeLessThan(0.03);
  });

  it('Altus Metrum EasyTimer (no barometer: ISA density from the site elevation)', () => {
    const s = sample(flight, { start: 0, rateHz: 100 });
    const r = run('easytimer.csv', altusText(s, { kind: 'easytimer' }));
    expect(r.code).toBe(0);
    expect(r.json.densitySource).toMatch(/ISA/);
    expect(Math.abs(r.json.band.cd / 0.45 - 1)).toBeLessThan(0.03);
  });

  it('Altus Metrum EasyMini: the derived acceleration column is NOT trusted; baro fit runs', () => {
    const s = sample(flight, { start: 0, rateHz: 100, noiseM: 0.2 });
    const r = run('easymini.csv', altusText(s, { kind: 'easymini' }), ['--pad-temp-c', String(PAD_K - 273.15), '--burnout-s', '1.6']);
    expect(r.code).toBe(0);
    expect(r.json.mode).toBe('baro');
    expect(r.json.notes.join(' ')).toMatch(/acceleration column was NOT used/);
    near(r.json.cd);
  });

  it('Altus Metrum TeleMetrum declared with --device runs the accel path', () => {
    const s = sample(flight, { start: 0, rateHz: 100 });
    const r = run('telemetrum.csv', altusText(s, { kind: 'easymini' }),
      ['--device', 'altus-telemetrum', '--pad-temp-c', String(PAD_K - 273.15)]);
    expect(r.code).toBe(0);
    expect(r.json.mode).toBeUndefined();
    expect(Math.abs(r.json.band.cd / 0.45 - 1)).toBeLessThan(0.03);
  });

  it('Eggtimer Proton with pad samples: unit and sign from the pad', () => {
    const s = sample(flight, { start: -2, rateHz: 100 });
    const r = run('proton.csv', protonText(s));
    expect(r.code).toBe(0);
    expect(r.json.device).toBe('eggtimer-proton');
    expect(r.json.accelUnit).toBe('g');
    expect(Math.abs(r.json.band.cd / 0.45 - 1)).toBeLessThan(0.03);
  });

  it('Eggtimer Proton: --altitude-unit is applied once, for feet and for meters', () => {
    const s = sample(flight, { start: -2, rateHz: 100 });
    const plain = run('proton.csv', protonText(s), ['--mode', 'accel']);
    const feet = run('proton.csv', protonText(s), ['--mode', 'accel', '--altitude-unit', 'ft']);
    const inMeters = protonText(s.map((x) => ({ ...x, h: x.h * FT })));
    const meters = run('proton-m.csv', inMeters, ['--mode', 'accel', '--altitude-unit', 'm']);
    expect(feet.code).toBe(0);
    expect(feet.json.band.cd).toBe(plain.json.band.cd);
    expect(meters.code).toBe(0);
    expect(Math.abs(meters.json.band.cd / plain.json.band.cd - 1)).toBeLessThan(0.001);
  });

  it('Eggtimer Proton with no pad samples: falls back to the baro fit and says why', () => {
    const s = sample(flight, { start: 0, rateHz: 20, noiseM: 0.2 });
    const r = run('proton-nopad.csv', protonText(s), ['--burnout-s', '1.6']);
    expect(r.code).toBe(0);
    expect(r.json.mode).toBe('baro');
    expect(r.stderr).toMatch(/accel mode refused/);
    expect(r.json.notes[0]).toMatch(/fell back to the baro fit/);
  });

  it('Featherweight Blue Jay (pattern-matched columns) runs the baro fit and is never better than WEAK', () => {
    const s = baroSamples({ rateHz: 50 });
    const r = run('bluejay.csv', blueJayText(s), ['--burnout-s', '1.6', '--pad-temp-c', String(PAD_K - 273.15)]);
    expect(r.code).toBe(0);
    expect(r.json.deviceLabel).toBe('Featherweight Blue Jay');
    expect(r.json.altitudeOnly).toBe(false);
    expect(r.json.verdict).not.toBe('USABLE');
    near(r.json.cd);
  });

  it('--mode baro on an accelerometer log runs the fit on its baro channel', () => {
    const s = sample(flight, { start: 0, rateHz: 100, noiseM: 0.2 });
    const r = run('telemega-baro.csv', altusText(s, { kind: 'telemega' }),
      ['--mode', 'baro', '--burnout-s', '1.6', '--pad-temp-c', String(PAD_K - 273.15)]);
    expect(r.code).toBe(0);
    expect(r.json.mode).toBe('baro');
    near(r.json.cd);
  });
});

describe('the altitude datum', () => {
  const PAD_TEMP = ['--pad-temp-c', String(PAD_K - 273.15)];
  /** A Raven-style log whose altitude heading does not say AGL. */
  const ravenText = (offsetM) => ['Flight Time (s),Axial Accel (g),Altitude (m)',
    ...sample(flight, { start: -2, rateHz: 100 }).map((s) => `${s.t.toFixed(3)},${s.sf},${(s.h + offsetM).toFixed(3)}`)].join('\n');
  const mslText = () => ['time_s,altitude_m', ...baroSamples().map((s) => `${s.t.toFixed(3)},${s.h + SITE_M}`)].join('\n');

  it('accel mode refuses an unmarked altitude in the log itself, and converts MSL', () => {
    const args = ['--device', 'featherweight-raven', '--mode', 'accel', ...PAD_TEMP];
    const refused = run('raven.csv', ravenText(0), args);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toMatch(/R9:.*--altitude-datum/);
    const agl = run('raven.csv', ravenText(0), [...args, '--altitude-datum', 'agl']);
    const msl = run('raven-msl.csv', ravenText(SITE_M), [...args, '--altitude-datum', 'msl']);
    expect(agl.code).toBe(0);
    expect(msl.code).toBe(0);
    expect(msl.json.band.cd).toBeCloseTo(agl.json.band.cd, 6);
    expect(Math.abs(agl.json.band.cd / 0.45 - 1)).toBeLessThan(0.03);
  });

  it('baro mode converts MSL, and otherwise says it assumed AGL', () => {
    const msl = run('msl.csv', mslText(), ['--burnout-s', '1.6', '--altitude-datum', 'msl']);
    expect(msl.code).toBe(0);
    near(msl.json.cd);
    const agl = run('generic.csv', genericBaroText(baroSamples()), ['--burnout-s', '1.6']);
    expect(agl.json.notes.join(' ')).toMatch(/read as height above the pad.*--altitude-datum msl/);
    expect(msl.json.cd).toBeCloseTo(agl.json.cd, 3);
  });

  it('auto mode does not fall back to the baro fit across a gap at apogee', () => {
    const s = sample(flight, { start: -2, rateHz: 100 });
    const peak = s.reduce((a, b) => (b.h > a.h ? b : a)).t;
    const accel = ['Flight_Time_(s),Accel_Z', ...s.map((x) => `${x.t.toFixed(3)},${x.sf}`)].join('\n');
    const companion = join(dir, 'gap-low.csv');
    writeFileSync(companion, ['Flight_Time_(s),Baro_Altitude_AGL_(m)',
      ...s.filter((x) => x.t <= peak || x.t > peak + 0.5).map((x) => `${x.t.toFixed(3)},${x.h}`)].join('\n'));
    const r = run('gap-high.csv', accel, ['--baro', companion]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/R6:.*around apogee.*--apogee-s/);
  });

  it('refuses msl against an AGL heading, and an unknown datum', () => {
    const jay = run('jay.csv', blueJayText(baroSamples({ rateHz: 50 })), ['--mode', 'baro', '--altitude-datum', 'msl']);
    expect(jay.stderr).toMatch(/R9:.*conflicts with the AGL heading/);
    expect(run('msl.csv', mslText(), ['--altitude-datum', 'pad']).stderr).toMatch(/R9:.*must be agl or msl/);
  });
});

describe('the reader layer', () => {
  it('lists devices alphabetically by label', () => {
    const labels = listDevices().map((d) => d.label);
    expect(labels).toEqual([...labels].sort((a, b) => a.localeCompare(b)));
  });

  it('skips a preamble and finds the header', () => {
    const tb = parseTable('Flight log\nSerial: 12\n\ntime_s,altitude_ft\n0,0\n0.05,1\n');
    expect(tb.header).toEqual(['time_s', 'altitude_ft']);
    expect(tb.rows.length).toBe(2);
  });

  it('refuses an altitude column with no unit and no documented default', () => {
    expect(() => readLog('time_s,altitude\n0,0\n0.05,1\n', {})).toThrow(/F2:.*feet or meters/);
  });

  it('reads an unknown --device as an error, not a guess', () => {
    expect(() => readLog('time_s,altitude_ft\n0,0\n', { device: 'nope' })).toThrow(/F4:.*unknown --device/);
  });
});
