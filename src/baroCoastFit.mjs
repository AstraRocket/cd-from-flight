/**
 * Baro-only coast fit: one average Cd from a barometric altitude log.
 *
 * WHY THIS EXISTS. Most hobby altimeters log pressure (or the altitude they
 * computed from it) and nothing else, so the accelerometer inversion in
 * cdFromFlight.mjs cannot run on them. Differentiating altitude twice to get a
 * drag deceleration does not work either: a 0.5 m altitude noise at 20 Hz turns
 * into roughly 490 m/s^2 of acceleration noise (sqrt(6)*sigma/dt^2), against a
 * coast drag deceleration of 10-50 m/s^2.
 *
 * WHAT IT DOES INSTEAD. It simulates the coast and fits it to the measured
 * altitude curve, from shortly after burnout to apogee, with THREE free
 * parameters:
 *
 *     h0  altitude at the start of the fit window
 *     v0  vertical velocity at the start of the fit window
 *     Cd  one constant drag coefficient over the window
 *
 *     dh/dt = v
 *     dv/dt = -g0 - rho(t) . v|v| . Cd . A / (2 m)
 *
 * Fitting v0 is the point. Once the motor is out, the coast depends only on the
 * starting state, Cd.A/m and the air, so the motor's real impulse (which can be
 * several percent off its published curve) never enters the answer. That is the
 * difference between this and tuning Cd until a simulated apogee matches: there
 * one number soaks up motor, mass, altimeter and launch errors at once.
 *
 * WHAT IT CANNOT DO, and the report says so every time:
 *   - It gives ONE average Cd over the coast's Mach range, not a Cd-vs-Mach
 *     curve. A barometric trace does not carry enough information for a curve.
 *   - It assumes vertical flight. A coast tilted gamma from vertical carries
 *     more drag on the vertical axis than the model allows, so the fitted Cd
 *     reads high by about 1/cos(gamma): +3.5 % at 15 degrees, +15 % at 30.
 *   - An altitude-only export carries the altimeter's own pressure-to-altitude
 *     conversion. Most assume standard temperature, so on a hot or cold day the
 *     heights are scaled by roughly T_actual/T_standard. The report re-fits with
 *     that scale to show what it is worth on this flight.
 *
 * Every refusal carries a B-code (B1-B6) in the same spirit as the R-codes in
 * cdFromFlight.mjs: say what is wrong and how to fix it, never guess.
 *
 * NOTE ON IMPORTS. cdFromFlight.mjs imports this module and this module imports
 * constants from it. That cycle is safe only because nothing here USES an
 * imported binding at module top level; keep it that way.
 */
import {
  G0, GAMMA, R_AIR, LAPSE, ISA_T0, ISA_P0, FT, IN, atmosphere, medianDt, apogeeGap,
} from './cdFromFlight.mjs';

// ─────────────────────────────────────────────────────────────────────────────
// Thresholds. These are JUDGMENT CALLS, not measurements: there is no real
// barometric log on hand to calibrate them against yet. Each one says what it
// guards so it can be revisited when real flights are run through it.
// ─────────────────────────────────────────────────────────────────────────────

/** Wait this long after burnout before fitting, so motor tail-off and baro lag settle. */
export const BARO_SETTLE_S = 0.5;

/** Fewer fitted samples than this and three parameters are barely constrained. */
export const MIN_FIT_SAMPLES = 15;

/** A fit window shorter than this cannot separate drag from the starting velocity. */
export const MIN_FIT_WINDOW_S = 1.0;

/** Relative 1-sigma on Cd above which the number is reported as not viable. */
export const SIGMA_NOT_VIABLE = 0.5;
/** ...and above which it is reported as weak. */
export const SIGMA_WEAK = 0.15;

/**
 * Drag signal-to-noise: altitude drag cost over the window (vacuum apogee minus
 * fitted apogee, from the same starting state) divided by the residual RMS.
 */
export const SNR_NOT_VIABLE = 3;
export const SNR_WEAK = 10;

/**
 * |correlation(v0, Cd)| above this means the two trade off almost freely. Every
 * coast fit is strongly correlated (about 0.98 on a clean synthetic flight) and
 * the reported sigma already carries that; this flags only the extreme.
 */
export const CORR_WEAK = 0.995;

/** Above this Mach a static port reads pressure disturbances as altitude. */
export const TRANSONIC_MACH = 0.8;

/** Residual RMS more than this multiple of the pad noise means the model misfits. */
export const MISFIT_RATIO = 3;

/** Combined systematic spread (root-sum-square) above this is reported as weak. */
export const SYSTEMATIC_WEAK = 0.2;

/** Below this log rate the fit is still possible but every warning is louder. */
export const BARO_LOW_RATE_HZ = 10;

/** Perturbations for the systematic error budget. */
const MASS_DELTA_KG = 0.005;
const DIAM_DELTA_IN = 0.03;
/**
 * Pad temperature perturbation: 3 C when the user measured it, 10 C when it is
 * the ISA value for the site. It matters more than it looks: a height-scale
 * error s moves the apparent drag deceleration by (s - 1).g on top of s times
 * itself, so it is amplified by g over the average drag deceleration. On the
 * synthetic sport flight a 10 C error is worth about 12 % on Cd.
 */
const TEMP_DELTA_MEASURED_K = 3;
const TEMP_DELTA_ISA_K = 10;
const BURNOUT_DELTA_S = 0.2;

/** Integration step ceiling, seconds. RK4 at 10 ms is far below altimeter noise. */
const MAX_STEP_S = 0.01;

function fail(code, message) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  throw err;
}

// ─────────────────────────────────────────────────────────────────────────────
// Small numeric helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Linear interpolation on a sorted grid, clamped at the ends. */
function interp(xs, ys, x) {
  const n = xs.length;
  if (x <= xs[0]) return ys[0];
  if (x >= xs[n - 1]) return ys[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid; else hi = mid;
  }
  const f = (x - xs[lo]) / (xs[hi] - xs[lo] || 1);
  return ys[lo] + f * (ys[hi] - ys[lo]);
}

/** Slope of a least-squares line through (t, y) over indices [a, b]. */
function slope(t, y, a, b) {
  let n = 0, st = 0, sy = 0, stt = 0, sty = 0;
  for (let i = a; i <= b; i++) {
    n++; st += t[i]; sy += y[i]; stt += t[i] * t[i]; sty += t[i] * y[i];
  }
  const d = n * stt - st * st;
  return d === 0 ? NaN : (n * sty - st * sy) / d;
}

/** Solve a small dense linear system by Gaussian elimination with pivoting. */
function solveLinear(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-300) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = c + 1; r < n; r++) {
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r][n];
    for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k];
    x[r] = s / M[r][r];
  }
  return x;
}

function invert3(A) {
  const cols = [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map((e) => solveLinear(A, e));
  if (cols.some((c) => c === null)) return null;
  return [0, 1, 2].map((r) => [0, 1, 2].map((c) => cols[c][r]));
}

// ─────────────────────────────────────────────────────────────────────────────
// The coast model
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Integrate the vertical coast from `tStart` and return altitude and velocity at
 * each of `times` (sorted, all >= tStart). `rhoAt(t)` is the air density along
 * the MEASURED trajectory; using the measured density at time t rather than at
 * the model's own altitude is exact at the fitted solution and costs nothing.
 */
export function simulateCoast({ tStart, h0, v0, cd, kArea, rhoAt, times }) {
  const accel = (t, v) => -G0 - kArea * cd * rhoAt(t) * v * Math.abs(v);
  const h = new Float64Array(times.length);
  const v = new Float64Array(times.length);
  let tc = tStart;
  let hc = h0;
  let vc = v0;
  for (let i = 0; i < times.length; i++) {
    const target = times[i];
    const span = target - tc;
    if (span > 0) {
      const steps = Math.max(1, Math.ceil(span / MAX_STEP_S));
      const dt = span / steps;
      for (let s = 0; s < steps; s++) {
        const k1v = accel(tc, vc);
        const k1h = vc;
        const k2v = accel(tc + dt / 2, vc + k1v * dt / 2);
        const k2h = vc + k1v * dt / 2;
        const k3v = accel(tc + dt / 2, vc + k2v * dt / 2);
        const k3h = vc + k2v * dt / 2;
        const k4v = accel(tc + dt, vc + k3v * dt);
        const k4h = vc + k3v * dt;
        hc += (dt / 6) * (k1h + 2 * k2h + 2 * k3h + k4h);
        vc += (dt / 6) * (k1v + 2 * k2v + 2 * k3v + k4v);
        tc += dt;
      }
      tc = target;
    }
    h[i] = hc;
    v[i] = vc;
  }
  return { h, v };
}

/**
 * Levenberg-Marquardt over (h0, v0, Cd). Central-difference Jacobian; three
 * parameters make anything fancier pointless.
 */
export function fitCoast({ times, heights, tStart, kArea, rhoAt, guess }) {
  const residuals = (p) => {
    const { h } = simulateCoast({ tStart, h0: p[0], v0: p[1], cd: p[2], kArea, rhoAt, times });
    const r = new Float64Array(times.length);
    for (let i = 0; i < r.length; i++) r[i] = h[i] - heights[i];
    return r;
  };
  const ssr = (r) => { let s = 0; for (const x of r) s += x * x; return s; };
  const steps = [0.01, 0.01, 1e-4];
  const jacobian = (p) => {
    const J = Array.from({ length: times.length }, () => [0, 0, 0]);
    for (let k = 0; k < 3; k++) {
      const up = [...p]; up[k] += steps[k];
      const dn = [...p]; dn[k] -= steps[k];
      const ru = residuals(up);
      const rd = residuals(dn);
      for (let i = 0; i < times.length; i++) J[i][k] = (ru[i] - rd[i]) / (2 * steps[k]);
    }
    return J;
  };

  let p = [...guess];
  let r = residuals(p);
  let s = ssr(r);
  let lambda = 1e-3;
  let iterations = 0;
  let converged = false;
  for (; iterations < 200; iterations++) {
    const J = jacobian(p);
    const JtJ = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    const Jtr = [0, 0, 0];
    for (let i = 0; i < J.length; i++) {
      for (let a = 0; a < 3; a++) {
        Jtr[a] += J[i][a] * r[i];
        for (let b = 0; b < 3; b++) JtJ[a][b] += J[i][a] * J[i][b];
      }
    }
    let improved = false;
    for (let tries = 0; tries < 12; tries++) {
      const A = JtJ.map((row, a) => row.map((x, b) => (a === b ? x * (1 + lambda) : x)));
      const delta = solveLinear(A, Jtr.map((x) => -x));
      if (!delta) { lambda *= 10; continue; }
      const q = p.map((x, k) => x + delta[k]);
      const rq = residuals(q);
      const sq = ssr(rq);
      if (Number.isFinite(sq) && sq < s) {
        const rel = (s - sq) / Math.max(s, 1e-300);
        const stepSmall = delta.every((d, k) => Math.abs(d) < 1e-9 * Math.max(1, Math.abs(q[k])));
        p = q; r = rq; s = sq;
        lambda = Math.max(lambda / 10, 1e-12);
        improved = true;
        if (rel < 1e-12 || stepSmall) converged = true;
        break;
      }
      lambda *= 10;
    }
    if (!improved) { converged = true; break; }
    if (converged) break;
  }

  // Covariance from the final Jacobian.
  const J = jacobian(p);
  const JtJ = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (const row of J) for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) JtJ[a][b] += row[a] * row[b];
  const dof = Math.max(1, times.length - 3);
  const sigma2 = s / dof;
  const inv = invert3(JtJ);
  const cov = inv ? inv.map((row) => row.map((x) => x * sigma2)) : null;
  return { params: p, residuals: r, ssr: s, rms: Math.sqrt(s / times.length), cov, iterations, converged };
}

// ─────────────────────────────────────────────────────────────────────────────
// Events from altitude alone
// ─────────────────────────────────────────────────────────────────────────────

/** Velocity by local least-squares slope over a centered window. */
export function baroVelocity(t, h, windowS) {
  const n = t.length;
  const v = new Float64Array(n);
  let a = 0;
  let b = 0;
  for (let i = 0; i < n; i++) {
    while (a < i && t[a] < t[i] - windowS / 2) a++;
    if (b < i) b = i;
    while (b + 1 < n && t[b + 1] <= t[i] + windowS / 2) b++;
    v[i] = b > a ? slope(t, h, a, b) : NaN;
  }
  return v;
}

/** Apogee: the highest altitude sample, which must be followed by a descent. */
export function baroApogee(t, h) {
  let peak = -1;
  let best = -Infinity;
  for (let i = 0; i < h.length; i++) if (Number.isFinite(h[i]) && h[i] > best) { best = h[i]; peak = i; }
  if (peak < 0) fail('B2', 'the altitude column has no usable readings.');
  let after = peak + 1;
  while (after < h.length && !(h[after] < best - 1)) after++;
  if (after >= h.length) {
    fail('B2', 'the log ends at or before apogee: there is no reading at least 1 m below the peak after it. '
      + 'The coast fit needs the whole climb to apogee; pass --apogee-s if the peak is known.');
  }
  return { index: peak, t: t[peak], altitudeM: best, confirmedAt: after };
}

/**
 * Burnout from altitude alone: the time of peak climb rate between liftoff and
 * apogee. Net acceleration crosses zero there, which is during motor tail-off,
 * slightly BEFORE true burnout; the settling guard covers the difference.
 */
export function estimateBurnout(t, h, apogeeIndex, rateHz) {
  const windowS = Math.max(0.3, 5 / rateHz);
  const v = baroVelocity(t, h, windowS);
  let best = -Infinity;
  let at = -1;
  for (let i = 0; i < apogeeIndex; i++) {
    if (Number.isFinite(v[i]) && v[i] > best) { best = v[i]; at = i; }
  }
  if (at < 0 || !(best > 0)) fail('B3', 'no climb was found before apogee, so burnout cannot be estimated. Pass --burnout-s.');
  return { t: t[at], peakVelocityMs: best, windowS };
}

// ─────────────────────────────────────────────────────────────────────────────
// The whole fit
// ─────────────────────────────────────────────────────────────────────────────

function checkInputs({ massKg, diameterM }) {
  if (!(Number.isFinite(massKg) && massKg > 0)) {
    fail('B4', '--mass-kg is required and must be a positive number: the BURNOUT mass, because the fit '
      + 'covers the coast. There is no default.');
  }
  if (!(Number.isFinite(diameterM) && diameterM > 0)) {
    fail('B4', '--diameter-m (or --diameter-in) is required and must be a positive number. Cd scales as '
      + '1/d^2. There is no default.');
  }
}

/** Pad temperature in K, following the same rules as the accelerometer path. */
function padTemperature({ padTempC, siteElevationM }) {
  if (padTempC != null && Number.isFinite(padTempC)) return padTempC + 273.15;
  if (siteElevationM != null && Number.isFinite(siteElevationM)) return ISA_T0 - LAPSE * siteElevationM;
  return null;
}

/**
 * Density along the measured trajectory. With a pressure channel the density is
 * measured; without one it is the standard atmosphere from the site elevation,
 * exactly as cdFromFlight.mjs's ISA fallback does (and for the same reason it
 * never defaults to sea level).
 */
function densitySeries(log, { padTempK, siteElevationM }) {
  const rho = new Float64Array(log.t.length);
  const temp = new Float64Array(log.t.length);
  for (let i = 0; i < log.t.length; i++) {
    const atm = atmosphere({
      altitudeM: Math.max(0, log.altitudeM[i]),
      pressurePa: log.pressurePa ? log.pressurePa[i] : null,
      padTempK,
      siteElevationM,
    });
    rho[i] = atm.densityKgM3;
    temp[i] = atm.temperatureK;
  }
  return { rho, temp };
}

/**
 * One complete fit. Returns the fitted parameters and the diagnostics the
 * viability grading needs. `altitudeScale` and `padTempOffsetK` exist so the
 * error budget can re-run the same fit under a perturbation.
 */
function runFit(log, opts, { altitudeScale = 1, padTempOffsetK = 0, burnoutShiftS = 0, massKg, diameterM }) {
  const { siteElevationM = null } = opts;
  let padTempK = padTemperature(opts);
  if (padTempK != null) padTempK += padTempOffsetK;
  let scaled = altitudeScale === 1 ? log : {
    ...log,
    altitudeM: log.altitudeM.map((x) => x * altitudeScale),
  };
  if (log.pressurePa && padTempK != null) {
    // With pressure logged, the heights are rebuilt from it with the SAME
    // temperature profile the density uses (T = T_pad - L.h), instead of
    // trusting the altimeter's own standard-atmosphere conversion. A pad
    // temperature error then moves heights and density together, and the error
    // budget's temperature line measures both.
    scaled = { ...scaled, altitudeM: heightsFromPressure(log, padTempK, opts.liftoffT) };
  }
  if (!log.pressurePa && (siteElevationM == null || !Number.isFinite(siteElevationM))) {
    fail('B5', 'this log has altitude but no pressure, and no --site-elevation-m was given, so there is no '
      + 'density source. This never defaults to sea level (on a real flight from 8,800 ft that is a 25 % Cd '
      + 'error). Pass --site-elevation-m.');
  }
  if (log.pressurePa && padTempK == null) {
    fail('B5', 'a measured pressure needs a temperature to become a density. Pass --pad-temp-c (free-air, '
      + 'not the board temperature) or --site-elevation-m for an ISA pad temperature.');
  }
  const { rho, temp } = densitySeries(scaled, { padTempK, siteElevationM });
  const rhoAt = (x) => interp(scaled.t, rho, x);

  const tStart = opts.fitStartS ?? (opts.burnoutT + burnoutShiftS + (opts.settleS ?? BARO_SETTLE_S));
  const tEnd = opts.fitEndS ?? opts.apogeeT;
  const idx = [];
  for (let i = 0; i < scaled.t.length; i++) if (scaled.t[i] >= tStart && scaled.t[i] <= tEnd) idx.push(i);
  const times = Float64Array.from(idx, (i) => scaled.t[i]);
  const heights = Float64Array.from(idx, (i) => scaled.altitudeM[i]);
  if (times.length < MIN_FIT_SAMPLES) {
    fail('B6', `only ${times.length} altitude samples between ${tStart.toFixed(2)} s and ${tEnd.toFixed(2)} s `
      + `(need ${MIN_FIT_SAMPLES}). Three parameters cannot be fitted to that. A faster log, a longer coast or `
      + 'an earlier --fit-start-s would help.');
  }
  if (tEnd - tStart < MIN_FIT_WINDOW_S) {
    fail('B6', `the fit window is ${(tEnd - tStart).toFixed(2)} s long (need ${MIN_FIT_WINDOW_S} s). A coast that `
      + 'short cannot separate drag from the starting velocity.');
  }

  const area = Math.PI * diameterM * diameterM / 4;
  const kArea = area / (2 * massKg);
  const nGuess = Math.min(times.length - 1, Math.max(4, idx.findIndex((i) => scaled.t[i] > tStart + 0.5)));
  const v0Guess = slope(times, heights, 0, nGuess) + G0 * (times[nGuess] - times[0]) / 2;
  const fit = fitCoast({ times, heights, tStart, kArea, rhoAt, guess: [heights[0], v0Guess, 0.5] });

  const [h0, v0, cd] = fit.params;
  const model = simulateCoast({ tStart, h0, v0, cd, kArea, rhoAt, times });
  const vacuum = simulateCoast({ tStart, h0, v0, cd: 0, kArea, rhoAt, times: [tStart + Math.max(0, v0) / G0] });
  const fittedApogee = Math.max(...model.h);
  const dragAltitudeM = vacuum.h[0] - fittedApogee;
  const tempStart = interp(scaled.t, temp, tStart);
  const tempEnd = interp(scaled.t, temp, tEnd);
  const machStart = v0 / Math.sqrt(GAMMA * R_AIR * tempStart);
  const vEnd = model.v[model.v.length - 1];
  const machEnd = Math.max(0, vEnd) / Math.sqrt(GAMMA * R_AIR * tempEnd);
  const dragOverG = kArea * cd * rhoAt(tStart) * v0 * v0 / G0;
  return {
    fit, h0, v0, cd, tStart, tEnd, times, heights, model, kArea, area, rhoAt, padTempK,
    dragAltitudeM, fittedApogee, machStart, machEnd, dragOverG,
  };
}

/**
 * Geometric height above the pad from pressure, for a linear temperature
 * profile from the pad: h = (T0/L) . (1 - (p/p0)^(L.R/g0)). p0 is the mean pad
 * pressure before liftoff (or the first sample when the log has no pad segment).
 */
export function heightsFromPressure(log, padTempK, liftoffT = null) {
  const pad = [];
  for (let i = 0; i < log.t.length; i++) if (liftoffT != null && log.t[i] < liftoffT - 0.2) pad.push(log.pressurePa[i]);
  const p0 = pad.length ? pad.reduce((a, b) => a + b, 0) / pad.length : log.pressurePa[0];
  const e = (LAPSE * R_AIR) / G0;
  return log.pressurePa.map((p) => (padTempK / LAPSE) * (1 - Math.pow(p / p0, e)));
}

/**
 * Refuse a fit window with missing readings, by accel mode's rule: five nominal
 * intervals allow jitter and isolated dropped rows. The wait from the window's
 * start to its first sample counts too. The end does not: a given --apogee-s
 * may fall inside a gap.
 */
function refuseCoastGap({ tStart, times }) {
  const limit = 5 * medianDt(times) + 1e-9;
  let last = tStart;
  for (const x of times) {
    if (x - last > limit) {
      fail('B6', `the coast has a gap from ${last.toFixed(3)} to ${x.toFixed(3)} s; Cd cannot be inferred across `
        + 'missing readings. Use --fit-start-s or --fit-end-s to fit only one side of it.');
    }
    last = x;
  }
}

/** Lag-1 autocorrelation of the residuals, for the effective sample count. */
function lag1(r) {
  let m = 0; for (const x of r) m += x; m /= r.length;
  let num = 0, den = 0;
  for (let i = 0; i < r.length; i++) {
    den += (r[i] - m) ** 2;
    if (i > 0) num += (r[i] - m) * (r[i - 1] - m);
  }
  return den > 0 ? num / den : 0;
}

/** Standard deviation of pad altitude readings (before liftoff), or null. */
function padNoise(log, liftoffT) {
  const vals = [];
  for (let i = 0; i < log.t.length; i++) if (log.t[i] < liftoffT - 0.2) vals.push(log.altitudeM[i]);
  if (vals.length < 10) return null;
  const m = vals.reduce((a, b) => a + b, 0) / vals.length;
  return Math.sqrt(vals.reduce((a, b) => a + (b - m) ** 2, 0) / vals.length);
}

/** Liftoff from altitude: the last sample within 2 m of the pad before the climb passes 10 m. */
function baroLiftoff(t, h) {
  let up = h.findIndex((x) => x > 10);
  if (up < 0) up = 0;
  let i = up;
  while (i > 0 && h[i] > 2) i--;
  return t[i];
}

/**
 * The baro coast fit, end to end.
 *
 * `log` is a normalized flight log: { t, altitudeM (AGL, meters), pressurePa
 * (Pa or null), label, deviceLabel, altitudeOnly }.
 */
export function analyseBaro(log, options) {
  const {
    massKg, diameterM, burnoutS = null, burnTimeS = null, apogeeS = null, fitStartS = null, fitEndS = null,
    settleS = BARO_SETTLE_S, padTempC = null, siteElevationM = null,
  } = options;
  checkInputs({ massKg, diameterM });
  log = { ...log, altitudeOnly: !log.pressurePa };
  if (!(Number.isFinite(settleS) && settleS >= 0)) fail('B4', '--settle-s must be a non-negative number.');

  const { t, altitudeM } = log;
  if (t.length < 2) fail('B1', 'the log has fewer than two samples.');
  for (let i = 0; i < t.length; i++) {
    if (!Number.isFinite(t[i]) || !Number.isFinite(altitudeM[i])) {
      fail('B1', `data row ${i + 1} has a missing time or altitude. Supply a complete log.`);
    }
    if (i > 0 && t[i] < t[i - 1]) fail('B1', `time goes backwards at data row ${i + 1}.`);
  }
  if (log.pressurePa) {
    for (let i = 0; i < t.length; i++) {
      if (!(log.pressurePa[i] > 0)) fail('B1', `data row ${i + 1} has a missing or non-positive pressure.`);
    }
  }

  const apogee = apogeeS != null
    ? { t: apogeeS, index: t.findIndex((x) => x >= apogeeS), source: 'given (--apogee-s)' }
    : { ...baroApogee(t, altitudeM), source: 'highest altitude sample' };
  const coastTimes = t.filter((x) => x <= apogee.t);
  const dt = medianDt(coastTimes.length > 1 ? coastTimes : t);
  const rateHz = 1 / dt;
  if (apogeeS == null) {
    // Start one sample before the peak: the real apogee can hide in a gap on either side.
    const gap = apogeeGap(t, Math.max(0, apogee.index - 1), apogee.confirmedAt, dt);
    if (gap) {
      fail('B2', `the log has a gap around apogee, from ${gap[0].toFixed(3)} to ${gap[1].toFixed(3)} s, so the highest `
        + 'sample may not be the real peak. Pass --apogee-s with a known time.');
    }
  }
  const liftoffT = baroLiftoff(t, altitudeM);

  let burnout;
  if (burnoutS != null && burnTimeS != null) fail('B4', 'give --burnout-s or --burn-time-s, not both.');
  if (burnTimeS != null) {
    if (!(Number.isFinite(burnTimeS) && burnTimeS > 0)) fail('B4', '--burn-time-s must be a positive number of seconds.');
    burnout = { t: liftoffT + burnTimeS, source: `liftoff ${liftoffT.toFixed(2)} s + burn time ${burnTimeS} s (--burn-time-s)`, estimated: false };
  } else if (burnoutS != null) {
    burnout = { t: burnoutS, source: 'given (--burnout-s)', estimated: false };
  } else {
    const est = estimateBurnout(t, altitudeM, apogee.index, rateHz);
    burnout = { t: est.t, source: `estimated from the peak climb rate (${est.peakVelocityMs.toFixed(1)} m/s)`, estimated: true };
  }
  if (!(burnout.t < apogee.t)) fail('B3', `burnout (${burnout.t.toFixed(2)} s) is not before apogee (${apogee.t.toFixed(2)} s).`);

  const base = { ...options, burnoutT: burnout.t, apogeeT: apogee.t, liftoffT, fitStartS, fitEndS, settleS, padTempC, siteElevationM };
  const main = runFit(log, base, { massKg, diameterM });
  refuseCoastGap(main);

  // ── statistics ────────────────────────────────────────────────────────
  const cov = main.fit.cov;
  const sigmaStat = cov ? Math.sqrt(Math.max(0, cov[2][2])) : NaN;
  const corr = cov ? cov[1][2] / Math.sqrt(cov[1][1] * cov[2][2]) : NaN;
  // Baro samples are not independent (sensor and firmware filtering), so the
  // formal sigma is too small. Inflate it by the lag-1 effective sample count.
  const rho1 = Math.max(0, Math.min(0.99, lag1(main.fit.residuals)));
  const inflation = Math.sqrt((1 + rho1) / (1 - rho1));
  const sigmaCd = sigmaStat * inflation;
  const relSigma = Math.abs(sigmaCd / main.cd);
  const snr = main.fit.rms > 0 ? main.dragAltitudeM / main.fit.rms : Infinity;
  const noise = padNoise(log, liftoffT);

  // ── systematic error budget, re-fitted on THIS flight ────────────────────
  const systematics = [];
  const pct = (cd) => 100 * (cd / main.cd - 1);
  systematics.push({ label: `burnout mass +${(MASS_DELTA_KG * 1000).toFixed(0)} g`, pct: 100 * MASS_DELTA_KG / massKg });
  const dBig = diameterM + DIAM_DELTA_IN * IN;
  systematics.push({ label: `diameter +${DIAM_DELTA_IN.toFixed(2)} in`, pct: 100 * ((diameterM / dBig) ** 2 - 1) });
  const TEMP_DELTA_K = padTempC != null && Number.isFinite(padTempC) ? TEMP_DELTA_MEASURED_K : TEMP_DELTA_ISA_K;
  const tryFit = (label, perturb) => {
    try {
      systematics.push({ label, pct: pct(runFit(log, base, { massKg, diameterM, ...perturb }).cd) });
    } catch {
      systematics.push({ label, pct: null });
    }
  };
  if (log.pressurePa) {
    tryFit(`pad temperature +${TEMP_DELTA_K} C (heights and density)`, { padTempOffsetK: TEMP_DELTA_K });
  } else {
    // An altimeter that assumed standard temperature reports heights scaled by
    // T_standard/T_actual. A 10 C error is about 3.5 % at the pad.
    const tStd = ISA_T0 - LAPSE * (siteElevationM ?? 0);
    tryFit(`altitude scale x${((tStd + TEMP_DELTA_K) / tStd).toFixed(3)} (altimeter assumed air ${TEMP_DELTA_K} C too cold)`,
      { altitudeScale: (tStd + TEMP_DELTA_K) / tStd });
  }
  if (burnout.estimated && fitStartS == null) {
    tryFit(`burnout +${BURNOUT_DELTA_S} s`, { burnoutShiftS: BURNOUT_DELTA_S });
  }
  const systematicRss = Math.sqrt(systematics.reduce((a, s) => a + (s.pct == null ? 0 : s.pct * s.pct), 0)) / 100;

  // ── viability ───────────────────────────────────────────────────────────
  const fatal = [];
  const weak = [];
  const caveats = [];
  if (!(main.cd > 0)) fatal.push(`the fitted Cd is ${main.cd.toFixed(3)}, which is not physical.`);
  if (!main.fit.converged) fatal.push('the fit did not converge.');
  if (!(relSigma <= SIGMA_NOT_VIABLE)) {
    fatal.push(`the 1-sigma uncertainty on Cd is ${(100 * relSigma).toFixed(0)} % of the value `
      + `(limit ${(100 * SIGMA_NOT_VIABLE).toFixed(0)} %).`);
  } else if (relSigma > SIGMA_WEAK) {
    weak.push(`the 1-sigma uncertainty on Cd is ${(100 * relSigma).toFixed(0)} % of the value.`);
  }
  if (snr < SNR_NOT_VIABLE) {
    fatal.push(`drag costs this coast only ${main.dragAltitudeM.toFixed(1)} m of altitude, ${snr.toFixed(1)}x the `
      + `${main.fit.rms.toFixed(2)} m residual noise (limit ${SNR_NOT_VIABLE}x). The trace cannot tell drag from noise.`);
  } else if (snr < SNR_WEAK) {
    weak.push(`drag costs this coast ${main.dragAltitudeM.toFixed(1)} m of altitude, only ${snr.toFixed(1)}x the residual noise.`);
  }
  if (Math.abs(corr) > CORR_WEAK) {
    weak.push(`the starting velocity and Cd are ${(100 * Math.abs(corr)).toFixed(1)} % correlated: the fit can trade one for `
      + 'the other almost freely. A known burnout velocity (GPS, accelerometer) would pin it.');
  }
  if (rateHz < BARO_LOW_RATE_HZ) weak.push(`the log is ${rateHz.toFixed(1)} Hz; fewer samples means a looser fit.`);
  if (burnout.estimated && fitStartS == null) {
    weak.push('burnout was estimated from the altitude trace. Pass --burn-time-s (the motor\'s burn time) or '
      + '--burnout-s (burnout on the log\'s clock) if you know it.');
  }
  if (main.machStart > TRANSONIC_MACH) {
    weak.push(`the fit starts at M ${main.machStart.toFixed(2)}. Above M ${TRANSONIC_MACH} a static port reads shock and `
      + 'pressure disturbances as altitude, and Cd is changing fast. Consider a later --fit-start-s.');
  }
  if (noise != null && noise > 0 && main.fit.rms > MISFIT_RATIO * noise) {
    weak.push(`the fit residual (${main.fit.rms.toFixed(2)} m RMS) is ${(main.fit.rms / noise).toFixed(1)}x the pad noise `
      + `(${noise.toFixed(2)} m). The model is missing something: tilted flight, wind gusts, an early ejection, or baro lag.`);
  }
  if (systematicRss > SYSTEMATIC_WEAK) {
    weak.push(`the systematic error budget adds up to ${(100 * systematicRss).toFixed(0)} % (root-sum-square).`);
  }
  caveats.push(`This is ONE average Cd over M ${Math.min(main.machStart, main.machEnd).toFixed(2)}-`
    + `${Math.max(main.machStart, main.machEnd).toFixed(2)}, not a Cd-vs-Mach curve.`);
  caveats.push('It assumes vertical flight. A coast tilted 15 degrees from vertical reads about 3.5 % high, 30 degrees about 15 % high.');
  if (log.altitudeOnly) {
    caveats.push('This export has altitude, not pressure: the heights carry the altimeter\'s own '
      + 'pressure-to-altitude conversion, and the density is the standard atmosphere from the site elevation.');
  }
  caveats.push('Treat the number as informational: it is a fit to one flight.');

  const verdict = fatal.length ? 'NOT VIABLE' : weak.length ? 'WEAK' : 'USABLE';

  return {
    mode: 'baro',
    label: log.label,
    deviceLabel: log.deviceLabel ?? null,
    rows: t.length,
    rateHz,
    dt,
    altitudeOnly: !!log.altitudeOnly,
    densitySource: log.pressurePa
      ? 'measured barometric pressure (heights rebuilt from it with the pad temperature)'
      : `ISA from ${siteElevationM} m site elevation`,
    padTempK: main.padTempK,
    padTempMeasured: padTempC != null && Number.isFinite(padTempC),
    massKg,
    diameterM,
    areaM2: main.area,
    liftoffT,
    burnoutT: burnout.t,
    burnoutSource: burnout.source,
    apogeeT: apogee.t,
    apogeeSource: apogee.source,
    apogeeAltitudeM: altitudeM[apogee.index] ?? NaN,
    fitStartT: main.tStart,
    fitEndT: main.tEnd,
    fitSamples: main.times.length,
    cd: main.cd,
    sigmaCd,
    sigmaStat,
    sigmaInflation: inflation,
    relSigma,
    correlationV0Cd: corr,
    h0: main.h0,
    v0: main.v0,
    machStart: main.machStart,
    machEnd: main.machEnd,
    dragOverG: main.dragOverG,
    dragAltitudeM: main.dragAltitudeM,
    residualRmsM: main.fit.rms,
    padNoiseM: noise,
    snr,
    iterations: main.fit.iterations,
    converged: main.fit.converged,
    systematics,
    systematicRss,
    verdict,
    fatal,
    weak,
    caveats,
    series: Array.from(main.times, (x, i) => ({
      t: x,
      altitudeM: main.heights[i],
      fitAltitudeM: main.model.h[i],
      residualM: main.fit.residuals[i],
      fitVelocityMs: main.model.v[i],
      densityKgM3: main.rhoAt(x),
    })),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Report
// ─────────────────────────────────────────────────────────────────────────────

const f = (x, d = 3) => (Number.isFinite(x) ? x.toFixed(d) : '-');

export function formatBaroReport(s) {
  const L = [];
  L.push('Cd from flight data: baro-only coast fit');
  L.push(`[${s.verdict}]`);
  L.push('='.repeat(72));
  L.push(`log             ${s.label}${s.deviceLabel ? ` (${s.deviceLabel})` : ''}, ${s.rows} rows, ${f(s.rateHz, 1)} Hz`);
  L.push(`channel         ${s.altitudeOnly ? 'altitude only (no pressure in the export)' : 'barometric pressure'}`);
  L.push(`density source  ${s.densitySource}`);
  if (s.padTempK != null) {
    L.push(`pad temperature ${f(s.padTempK - 273.15, 1)} C${s.padTempMeasured ? ' (given)' : ' (ISA at the site elevation; pass --pad-temp-c for the real one)'}`);
  }
  L.push(`burnout mass    ${f(s.massKg, 4)} kg`);
  L.push(`diameter        ${f(s.diameterM, 4)} m (${f(s.diameterM / IN, 3)} in)`);
  L.push('');
  L.push(`liftoff         ${f(s.liftoffT, 2)} s (altitude leaves the pad)`);
  L.push(`burnout         ${f(s.burnoutT, 2)} s (${s.burnoutSource})`);
  L.push(`apogee          ${f(s.apogeeT, 2)} s, ${f(s.apogeeAltitudeM, 1)} m AGL (${s.apogeeSource})`);
  L.push(`fit window      ${f(s.fitStartT, 2)} - ${f(s.fitEndT, 2)} s, ${s.fitSamples} samples`);
  L.push(`fitted start    ${f(s.h0, 1)} m, ${f(s.v0, 1)} m/s (${f(s.v0 / FT, 0)} ft/s), M ${f(s.machStart, 3)}`);
  L.push('');
  L.push(`  Cd = ${f(s.cd, 3)} +- ${f(s.sigmaCd, 3)} (1 sigma, ${f(100 * s.relSigma, 1)} %)`);
  L.push(`       over M ${f(Math.min(s.machStart, s.machEnd), 2)} - ${f(Math.max(s.machStart, s.machEnd), 2)}`);
  L.push('');
  L.push('Fit quality');
  L.push(`  residual RMS ........................ ${f(s.residualRmsM, 2)} m${s.padNoiseM != null ? ` (pad noise ${f(s.padNoiseM, 2)} m)` : ''}`);
  L.push(`  altitude drag cost over the window .. ${f(s.dragAltitudeM, 1)} m (${f(s.snr, 1)}x the residual)`);
  L.push(`  drag / gravity at the window start .. ${f(s.dragOverG, 2)}`);
  L.push(`  correlation of v0 and Cd ............ ${f(s.correlationV0Cd, 3)}`);
  L.push(`  sigma inflation for correlated noise  x${f(s.sigmaInflation, 2)}`);
  L.push('');
  L.push('Systematic error budget, one at a time, re-fitted on THIS flight');
  for (const e of s.systematics) {
    L.push(`  ${e.label.padEnd(60, '.')} ${e.pct == null ? 'fit failed' : `${e.pct >= 0 ? '+' : ''}${f(e.pct, 1)} %`}`);
  }
  L.push(`  root-sum-square ${'.'.repeat(44)} ${f(100 * s.systematicRss, 1)} %`);
  L.push('');
  if (s.fatal.length) {
    L.push('NOT VIABLE because');
    for (const w of s.fatal) L.push(`  - ${w}`);
  }
  if (s.weak.length) {
    L.push('Warnings');
    for (const w of s.weak) L.push(`  - ${w}`);
  }
  L.push('Always true of a baro-only fit');
  for (const c of s.caveats) L.push(`  - ${c}`);
  return L.join('\n');
}

export function baroSeriesToCsv(s) {
  const lines = ['t_s,altitude_m,fit_altitude_m,residual_m,fit_velocity_ms,density_kg_m3'];
  for (const r of s.series) {
    lines.push([r.t.toFixed(4), r.altitudeM.toFixed(3), r.fitAltitudeM.toFixed(3), r.residualM.toFixed(4),
      r.fitVelocityMs.toFixed(4), r.densityKgM3.toFixed(6)].join(','));
  }
  return `${lines.join('\n')}\n`;
}

/** ISA pressure at a height above a site, for building synthetic logs and tests. */
export function isaPressure(altitudeM, siteElevationM = 0) {
  const T = ISA_T0 - LAPSE * (altitudeM + siteElevationM);
  return ISA_P0 * Math.pow(T / ISA_T0, G0 / (LAPSE * R_AIR));
}
