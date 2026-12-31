/**
 * Synthetic flights for the baro fit and the device readers.
 *
 * A vertical flight is forward-modelled at a KNOWN constant Cd (RK4, 1 ms), then
 * sampled into each maker's export format. The atmosphere is a linear
 * temperature profile from the pad, the same model the fit assumes, so a test
 * that fails is measuring the fit and not a mismatch of atmospheres.
 *
 * None of these files is a real export. They encode what the readers were told
 * the formats are (see devices.mjs), and nothing more.
 */
const G0 = 9.80665;
const R = 287.053;
const L = 0.0065;
const FT = 0.3048;

/** Deterministic PRNG (mulberry32) and a Gaussian from it. */
export function rng(seed = 1) {
  let a = seed >>> 0;
  const u = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { u, gauss: () => Math.sqrt(-2 * Math.log(u() + 1e-12)) * Math.cos(2 * Math.PI * u()) };
}

export const DEFAULT_ROCKET = {
  cd: 0.45,
  diameterM: 0.054,
  liftoffMassKg: 0.6,
  propellantKg: 0.06,
  burnS: 1.6,
  avgThrustN: 50,
  padTempK: 293.15,
  padPressurePa: 95000,
};

/** Thrust: 50 ms ramp up, flat, 150 ms tail-off, scaled to the average. */
function thrust(t, r) {
  if (t < 0 || t > r.burnS) return 0;
  const up = 0.05;
  const down = 0.15;
  const peak = r.avgThrustN * r.burnS / (r.burnS - (up + down) / 2);
  if (t < up) return peak * t / up;
  if (t > r.burnS - down) return peak * (r.burnS - t) / down;
  return peak;
}

function airAt(h, r) {
  const T = r.padTempK - L * h;
  const p = r.padPressurePa * Math.pow(T / r.padTempK, G0 / (L * R));
  return { T, p, rho: p / (R * T) };
}

/**
 * Fly it. Returns a dense truth trace from -padS to past apogee (+descentS),
 * with height, velocity, specific force (g, nose axis) and pressure.
 */
export function flyVertical(overrides = {}) {
  const r = { ...DEFAULT_ROCKET, ...overrides };
  const area = Math.PI * r.diameterM ** 2 / 4;
  const dt = 0.001;
  const padS = overrides.padS ?? 2;
  const out = [];
  for (let t = -padS; t < 0; t += dt) {
    out.push({ t, h: 0, v: 0, sf: 1, p: r.padPressurePa });
  }
  let t = 0, h = 0, v = 0;
  const mass = (x) => r.liftoffMassKg - r.propellantKg * Math.min(1, Math.max(0, x) / r.burnS);
  const acc = (x, hh, vv) => {
    const { rho } = airAt(Math.max(0, hh), r);
    const drag = 0.5 * rho * vv * Math.abs(vv) * r.cd * area;
    return (thrust(x, r) - drag) / mass(x) - G0;
  };
  let apogeeT = null;
  while (true) {
    const a = acc(t, h, v);
    out.push({ t, h, v, sf: (a + G0) / G0, p: airAt(Math.max(0, h), r).p });
    if (apogeeT === null && t > r.burnS && v <= 0) apogeeT = t;
    if (apogeeT !== null && t > apogeeT + (overrides.descentS ?? 2)) break;
    if (t > 120) throw new Error('synthetic flight never reached apogee');
    const k1v = a, k1h = v;
    const k2v = acc(t + dt / 2, h + k1h * dt / 2, v + k1v * dt / 2), k2h = v + k1v * dt / 2;
    const k3v = acc(t + dt / 2, h + k2h * dt / 2, v + k2v * dt / 2), k3h = v + k2v * dt / 2;
    const k4v = acc(t + dt, h + k3h * dt, v + k3v * dt), k4h = v + k3v * dt;
    h += (dt / 6) * (k1h + 2 * k2h + 2 * k3h + k4h);
    v += (dt / 6) * (k1v + 2 * k2v + 2 * k3v + k4v);
    t += dt;
    if (h < 0 && t < r.burnS) { h = 0; v = Math.max(0, v); }
  }
  const burnoutMassKg = r.liftoffMassKg - r.propellantKg;
  return { trace: out, rocket: r, apogeeT, burnoutMassKg };
}

/** Resample the truth at `rateHz` from t0, with optional altitude noise (m). */
export function sample(flight, { rateHz = 20, t0 = null, noiseM = 0, seed = 7, quantumM = 0, start = null } = {}) {
  const g = rng(seed);
  const tr = flight.trace;
  const first = start ?? tr[0].t;
  const out = [];
  let j = 0;
  for (let k = 0; ; k++) {
    const t = Number((first + k / rateHz).toFixed(6));
    if (t > tr[tr.length - 1].t) break;
    while (j + 1 < tr.length && tr[j + 1].t <= t) j++;
    const s = tr[j];
    let h = s.h + noiseM * g.gauss();
    if (quantumM) h = Math.round(h / quantumM) * quantumM;
    out.push({ t: t - (t0 ?? 0), h, trueH: s.h, v: s.v, sf: s.sf, p: s.p, noisyP: s.p });
  }
  return out;
}

/** Pressure consistent with a noisy height, through the same atmosphere. */
export function pressureFor(h, rocket) {
  return airAt(h, rocket).p;
}

// ─────────────────────────────────────────────────────────────────────────────
// Writers, one per format as devices.mjs understands it
// ─────────────────────────────────────────────────────────────────────────────

export function perfectFliteText(samples, { model = 'SLCF', metric = false } = {}) {
  const k = metric ? 1 : 1 / FT;
  const apogee = Math.max(...samples.map((s) => s.h)) * k;
  const lines = [
    `PerfectFlite ${model}`,
    'Firmware: 1.0',
    'Software: 1.1',
    'Serial Number: 2154',
    `Apogee: ${Math.round(apogee)}${metric ? ' m' : "'"} AGL`,
    "Ground Elevation: 2672' MSL",
    `NumSamps: ${samples.length}`,
    'Flight Number: 9',
    'Comments:',
    '',
    'Data: (Time, Altitude, Velocity, Temperature (F), Voltage)',
  ];
  for (const s of samples) {
    lines.push(`${s.t.toFixed(2)}, ${Math.round(s.h * k)}, ${Math.round(s.v / FT)}, 76.41, 8.20`);
  }
  return `${lines.join('\r\n')}\r\n`;
}

export function quantumText(samples) {
  const lines = ['T,Alt,Veloc,Apogee,Drogue,Main,N-O'];
  for (const s of samples) lines.push(`${s.t.toFixed(2)},${(s.h / FT).toFixed(1)},${(s.v / FT).toFixed(1)},0,0,0,0`);
  return `${lines.join('\n')}\n`;
}

export function rrc3Text(samples, { flavor = 'us' } = {}) {
  const us = flavor === 'us';
  const d = us ? '\t' : ';';
  const num = (x, n) => (us ? x.toFixed(n) : x.toFixed(n).replace('.', ','));
  const lines = [['Time', 'Altitude', 'Pressure', 'Velocity', 'Temperature', 'Events', 'Voltages'].join(d)];
  for (const s of samples) {
    const alt = us ? s.h / FT : s.h;
    lines.push([num(s.t, 2), num(alt, 1), num(s.p / 100, 2), num(us ? s.v / FT : s.v, 1), us ? '70' : '21', '', '9,0'.replace(',', us ? '.' : ',')].join(d));
  }
  return `${lines.join('\r\n')}\r\n`;
}

/** AltosUI CSV. `kind`: 'telemega' (accel_x, pressure), 'easymini' (pressure only), 'easytimer' (no baro). */
export function altusText(samples, { kind = 'telemega' } = {}) {
  const cols = ['version', 'serial', 'flight', 'call', 'time', 'rssi', 'lqi', 'state', 'state_name', 'acceleration'];
  if (kind !== 'easytimer') cols.push('pressure', 'altitude');
  cols.push('height', 'speed');
  if (kind !== 'easytimer') cols.push('temperature');
  cols.push('battery_voltage');
  if (kind !== 'easymini') cols.push('accel_x', 'accel_y', 'accel_z');
  const lines = [`#${cols.join(',')}`];
  for (const s of samples) {
    const row = ['6', '  1234', '   5', 'N0CALL', s.t.toFixed(2).padStart(8), '0', '0', '3', 'boost',
      ((s.sf - 1) * G0).toFixed(3).padStart(8)];
    if (kind !== 'easytimer') row.push(s.p.toFixed(2).padStart(10), (s.h + 1500).toFixed(1));
    row.push(s.h.toFixed(1), s.v.toFixed(1));
    if (kind !== 'easytimer') row.push('  21.0');
    row.push('3.90');
    if (kind !== 'easymini') row.push((s.sf * G0).toFixed(3), '0.000', '0.000');
    lines.push(row.join(', '));
  }
  return `${lines.join('\n')}\n`;
}

export function protonText(samples) {
  const lines = ['T,Alt,Veloc,Accel,AccelFPSS,VelocAcc,AltAcc,FAlt,FVeloc,LDA,Apogee'];
  for (const s of samples) {
    lines.push([s.t.toFixed(3), (s.h / FT).toFixed(1), (s.v / FT).toFixed(1), s.sf.toFixed(4),
      (s.sf * G0 / FT).toFixed(2), '0', '0', (s.h / FT).toFixed(1), '0', '0', '0'].join(','));
  }
  return `${lines.join('\n')}\n`;
}

export function blueJayText(samples) {
  const lines = ['Year,Month,Day,Time,Flight Time (s),Baro AGL (ft),Pressure (atm),Temperature (F)'];
  for (const s of samples) {
    lines.push(['2026', '12', '27', '12:00:00', s.t.toFixed(3), (s.h / FT).toFixed(2), (s.p / 101325).toFixed(6), '70.0'].join(','));
  }
  return `${lines.join('\n')}\n`;
}

export function genericBaroText(samples) {
  const lines = ['time_s,altitude_ft'];
  for (const s of samples) lines.push(`${s.t.toFixed(3)},${(s.h / FT).toFixed(2)}`);
  return `${lines.join('\n')}\n`;
}

export function toUtf16(text) {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
}

/** Normalised log for analyseBaro straight from samples. */
export function baroLog(samples, { withPressure = true, rocket = DEFAULT_ROCKET } = {}) {
  return {
    t: Float64Array.from(samples, (s) => s.t),
    altitudeM: Float64Array.from(samples, (s) => s.h),
    pressurePa: withPressure ? Float64Array.from(samples, (s) => pressureFor(s.h, rocket)) : null,
    label: 'synthetic',
  };
}

export { FT, G0 };
