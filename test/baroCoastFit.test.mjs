/**
 * Tests for the baro-only coast fit. Every flight here is synthetic: flown at a
 * known Cd of 0.45 and handed back to the fit as an altimeter would log it.
 */
import { describe, expect, it } from 'vitest';
import {
  analyseBaro, simulateCoast, heightsFromPressure, isaPressure, formatBaroReport, baroSeriesToCsv,
  estimateBurnout, baroApogee,
} from '../src/baroCoastFit.mjs';
import { flyVertical, sample, baroLog, FT } from './synthLogs.mjs';

const TRUE_CD = 0.45;
const SITE_M = 540;
const ISA_PAD_K = 288.15 - 0.0065 * SITE_M;

const sport = flyVertical();
const opts = { massKg: sport.burnoutMassKg, diameterM: 0.054, padTempC: 20 };

/** A flight flown through the standard atmosphere, for altitude-only logs. */
const isaSport = flyVertical({ padPressurePa: isaPressure(0, SITE_M), padTempK: ISA_PAD_K });
const isaOpts = { massKg: isaSport.burnoutMassKg, diameterM: 0.054, siteElevationM: SITE_M };

describe('the coast model', () => {
  it('reproduces a drag-free ballistic arc exactly', () => {
    const times = [1, 2, 3];
    const { h, v } = simulateCoast({ tStart: 0, h0: 10, v0: 50, cd: 0, kArea: 1, rhoAt: () => 1.2, times });
    for (let i = 0; i < 3; i++) {
      expect(h[i]).toBeCloseTo(10 + 50 * times[i] - 0.5 * 9.80665 * times[i] ** 2, 9);
      expect(v[i]).toBeCloseTo(50 - 9.80665 * times[i], 9);
    }
  });

  it('rebuilds heights from pressure with the pad temperature profile', () => {
    const p0 = 95000;
    const T0 = 293.15;
    const h = 800;
    const p = p0 * Math.pow((T0 - 0.0065 * h) / T0, 9.80665 / (0.0065 * 287.053));
    const out = heightsFromPressure({ t: [-1, 5], pressurePa: [p0, p] }, T0, 0);
    expect(out[0]).toBeCloseTo(0, 9);
    expect(out[1]).toBeCloseTo(h, 6);
  });
});

describe('recovering a known Cd', () => {
  it('recovers Cd from a clean 20 Hz pressure log with burnout given', () => {
    const s = analyseBaro(baroLog(sample(sport)), { ...opts, burnoutS: 1.6 });
    expect(s.cd).toBeCloseTo(TRUE_CD, 2);
    expect(Math.abs(s.cd / TRUE_CD - 1)).toBeLessThan(0.005);
    expect(s.verdict).toBe('USABLE');
  });

  it('recovers Cd within its own 3-sigma from a noisy log, burnout estimated', () => {
    const s = analyseBaro(baroLog(sample(sport, { noiseM: 0.5 })), opts);
    expect(Math.abs(s.cd - TRUE_CD)).toBeLessThan(3 * s.sigmaCd + 0.002);
    expect(s.burnoutSource).toMatch(/estimated/);
    expect(s.weak.join(' ')).toMatch(/burnout was estimated/);
    expect(s.verdict).toBe('WEAK');
  });

  it('recovers Cd from an altitude-only log in whole feet, density from the site elevation', () => {
    const s = analyseBaro(baroLog(sample(isaSport, { noiseM: 0.3, quantumM: FT }), { withPressure: false }),
      { ...isaOpts, burnoutS: 1.6 });
    expect(Math.abs(s.cd / TRUE_CD - 1)).toBeLessThan(0.02);
    expect(s.altitudeOnly).toBe(true);
    expect(s.caveats.join(' ')).toMatch(/altitude, not pressure/);
    expect(s.systematics.map((e) => e.label).join(' ')).toMatch(/altitude scale/);
  });

  it('reports the Mach range of the coast and a single-Cd caveat', () => {
    const s = analyseBaro(baroLog(sample(sport)), { ...opts, burnoutS: 1.6 });
    expect(s.machStart).toBeGreaterThan(0.25);
    expect(s.machStart).toBeLessThan(0.4);
    expect(s.caveats[0]).toMatch(/ONE average Cd/);
    expect(s.caveats.join(' ')).toMatch(/vertical flight/);
  });
});

describe('viability', () => {
  it('calls a heavy, slow, low-drag flight NOT VIABLE and says why', () => {
    const heavy = flyVertical({ liftoffMassKg: 3.06, propellantKg: 0.06, diameterM: 0.025, avgThrustN: 120, burnS: 1.2 });
    const s = analyseBaro(baroLog(sample(heavy, { noiseM: 0.8 }), { rocket: heavy.rocket }),
      { massKg: heavy.burnoutMassKg, diameterM: 0.025, padTempC: 20, burnoutS: 1.2 });
    expect(s.verdict).toBe('NOT VIABLE');
    expect(s.fatal.join(' ')).toMatch(/cannot tell drag from noise/);
  });

  it('flags a fit window starting above M 0.8', () => {
    const fast = flyVertical({ avgThrustN: 400, burnS: 1.2, propellantKg: 0.2, liftoffMassKg: 0.9 });
    const s = analyseBaro(baroLog(sample(fast), { rocket: fast.rocket }),
      { massKg: fast.burnoutMassKg, diameterM: 0.054, padTempC: 20, burnoutS: 1.2 });
    expect(s.machStart).toBeGreaterThan(0.8);
    expect(s.weak.join(' ')).toMatch(/static port/);
  });

  it('flags a residual far above the pad noise as a model misfit', () => {
    const samples = sample(sport, { noiseM: 0.1 });
    // A tilted coast: heights grow 10 % slower after burnout than the vertical model allows.
    for (const x of samples) if (x.t > 1.6) x.h = x.h - 0.1 * (x.h - 120) * Math.max(0, Math.sin(x.t));
    const s = analyseBaro(baroLog(samples), { ...opts, burnoutS: 1.6 });
    expect(s.weak.join(' ')).toMatch(/model is missing something/);
  });

  it('prints the verdict, the Cd and every warning in the report', () => {
    const s = analyseBaro(baroLog(sample(sport, { noiseM: 0.5 })), opts);
    const text = formatBaroReport(s);
    expect(text).toContain('[WEAK]');
    expect(text).toMatch(/Cd = 0\.4\d\d \+- 0\.0\d\d/);
    expect(text).toContain('burnout was estimated');
    expect(text).toContain('ONE average Cd');
    expect(baroSeriesToCsv(s).split('\n')[0]).toBe('t_s,altitude_m,fit_altitude_m,residual_m,fit_velocity_ms,density_kg_m3');
  });
});

describe('events from altitude', () => {
  it('finds apogee and a burnout near the end of the burn', () => {
    const samples = sample(sport);
    const t = Float64Array.from(samples, (x) => x.t);
    const h = Float64Array.from(samples, (x) => x.h);
    const ap = baroApogee(t, h);
    expect(ap.t).toBeCloseTo(sport.apogeeT, 0);
    const bo = estimateBurnout(t, h, ap.index, 20);
    expect(Math.abs(bo.t - 1.6)).toBeLessThan(0.25);
  });
});

describe('refusals', () => {
  const log = baroLog(sample(sport));

  it('B4: no mass', () => {
    expect(() => analyseBaro(log, { ...opts, massKg: null })).toThrow(/^B4:.*BURNOUT mass/);
  });

  it('B5: altitude-only with no site elevation never defaults to sea level', () => {
    expect(() => analyseBaro({ ...log, pressurePa: null }, { ...opts, burnoutS: 1.6 })).toThrow(/^B5:.*never defaults to sea level/);
  });

  it('B5: pressure with no temperature source', () => {
    expect(() => analyseBaro(log, { ...opts, padTempC: null, burnoutS: 1.6 })).toThrow(/^B5:.*temperature/);
  });

  it('B2: a gap on either side of apogee, unless --apogee-s is given', () => {
    const s = sample(sport);
    const peak = s.reduce((a, b) => (b.h > a.h ? b : a)).t;
    const after = baroLog(s.filter((x) => x.t <= peak || x.t > peak + 1));
    const before = baroLog(s.filter((x) => x.t <= peak - 1.5 || x.t > peak + 0.5));
    expect(() => analyseBaro(after, opts)).toThrow(/^B2:.*gap around apogee.*--apogee-s/);
    expect(() => analyseBaro(before, opts)).toThrow(/^B2:.*gap around apogee.*--apogee-s/);
    expect(Math.abs(analyseBaro(after, { ...opts, burnoutS: 1.6, apogeeS: peak }).cd / TRUE_CD - 1)).toBeLessThan(0.01);
  });

  it('B6: a gap in the coast, unless the fit window avoids it', () => {
    const s = sample(sport);
    const gap = (from, to) => baroLog(s.filter((x) => x.t <= from || x.t >= to));
    const o = { ...opts, burnoutS: 1.6 };
    expect(() => analyseBaro(gap(4, 5), o)).toThrow(/^B6:.*gap from 4\.000 to 5\.000 s.*--fit-start-s/);
    expect(() => analyseBaro(gap(1.8, 3), o)).toThrow(/^B6:.*gap/); // across the start of the window
    expect(() => analyseBaro(gap(4, 4.2), o)).not.toThrow(); // a few dropped rows
    expect(Math.abs(analyseBaro(gap(4, 5), { ...o, fitStartS: 5 }).cd / TRUE_CD - 1)).toBeLessThan(0.02);
  });

  it('accepts an altimeter that logs more slowly after apogee', () => {
    const s = sample(flyVertical({ descentS: 10 }));
    const peak = s.reduce((a, b) => (b.h > a.h ? b : a)).t;
    const slow = s.filter((x) => x.t <= peak || Math.round((x.t - peak) * 20) % 10 === 0);
    expect(() => analyseBaro(baroLog(slow), opts)).not.toThrow();
  });

  it('B2: a log that ends before apogee', () => {
    const cut = sample(sport).filter((x) => x.t < sport.apogeeT - 1);
    expect(() => analyseBaro(baroLog(cut), opts)).toThrow(/^B2:/);
  });

  it('B6: too few samples in the window', () => {
    expect(() => analyseBaro(baroLog(sample(sport, { rateHz: 1 })), { ...opts, burnoutS: 1.6 })).toThrow(/^B6:/);
  });

  it('B1: time going backwards', () => {
    const t = Float64Array.from(log.t);
    [t[50], t[51]] = [t[51], t[50]];
    expect(() => analyseBaro({ ...log, t }, opts)).toThrow(/^B1:.*backwards/);
  });
});

describe('--burn-time-s', () => {
  it('puts burnout at the detected liftoff plus the burn time', () => {
    const s = analyseBaro(baroLog(sample(sport, { noiseM: 0.3 })), { ...opts, burnTimeS: 1.6 });
    expect(s.burnoutT).toBeCloseTo(s.liftoffT + 1.6, 9);
    expect(s.burnoutSource).toMatch(/burn time 1\.6 s/);
    expect(s.weak.join(' ')).not.toMatch(/burnout was estimated/);
    expect(Math.abs(s.cd - TRUE_CD)).toBeLessThan(3 * s.sigmaCd + 0.003);
  });

  it('refuses both burnout options at once', () => {
    expect(() => analyseBaro(baroLog(sample(sport)), { ...opts, burnTimeS: 1.6, burnoutS: 1.6 })).toThrow(/^B4:.*not both/);
  });
});
