/**
 * Altimeter log readers. Each one turns a maker's export into a normalized log:
 *
 *   {
 *     device, deviceLabel, formatStatus,      what was read and how sure we are
 *     accel: { t, g, gravityIncluded } | null, axial specific force, g, nose +
 *     baro:  { t, altitudeM, pressurePa } | null, meters and Pa, either may be null
 *     baro.altitudeName, baro.aglDocumented   what settles whether altitudeM is AGL
 *     notes: [...]                            what the reader assumed, for the report
 *   }
 *
 * WHERE THE FORMATS COME FROM. No real export of any of these devices was on hand
 * when this was written. Each reader carries `formatStatus` saying what its
 * column names rest on: the maker's source code, the maker's manual, a
 * third-party parser written against real files, or nothing better than a name
 * pattern. Every reader matches columns BY NAME, never by position, because
 * several makers add columns between firmware versions.
 *
 * WHAT A READER NEVER DOES: guess a unit. An altitude column with no unit in its
 * name and no documented default throws, exactly as cdFromFlight.mjs does, and
 * the caller passes --altitude-unit.
 *
 * NOTE ON IMPORTS. cdFromFlight.mjs imports this module and this module imports
 * constants from it, so nothing at this module's top level may USE one.
 */
import { G0, FT, ATM_PA, ISA_T0, LAPSE, R_AIR } from './cdFromFlight.mjs';

function fail(code, message) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  throw err;
}

// ─────────────────────────────────────────────────────────────────────────────
// Text and table parsing, lenient where real exports are messy
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Decode a log file. mDACS (RRC3) can write UTF-16 with a byte-order mark; a
 * UTF-8 read of that is a string of NULs that matches no column at all.
 */
export function decodeLog(buf) {
  if (typeof buf === 'string') return buf.replace(/^﻿/, '');
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  return buf.toString('utf8').replace(/^﻿/, '');
}

/** Delimiter of a header line: tab, then semicolon, then comma. */
function delimiterOf(line) {
  if (line.includes('\t')) return '\t';
  if (line.includes(';')) return ';';
  return ',';
}

/** A numeric cell, or NaN. `decimalComma` for the European exports (semicolon delimited). */
export function cellNumber(cell, decimalComma = false) {
  let s = String(cell ?? '').trim();
  if (s === '') return NaN;
  if (decimalComma) s = s.replace(',', '.');
  // Strip quotes and a unit glued to a temperature ("76.7F").
  s = s.replace(/^"(.*)"$/, '$1').replace(/(\d)\s*°?[FC]$/i, '$1');
  const v = Number(s);
  return Number.isFinite(v) ? v : NaN;
}

const isNumericCell = (c, dc) => Number.isFinite(cellNumber(c, dc));

/**
 * Find the header line: the first line whose cells are mostly text and whose
 * next non-blank line is mostly numbers. Lines before it are a preamble.
 * Short rows are padded with blanks (FIP and RRC3 leave cells empty where a
 * slower channel has no sample); a padded blank is NaN and never a zero.
 */
export function parseTable(text) {
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length - 1; i++) {
    const raw = lines[i].trim();
    if (raw === '') continue;
    const line = raw.replace(/^#\s*/, '');
    const delim = delimiterOf(line);
    const cells = line.split(delim).map((c) => c.trim());
    if (cells.length < 2) continue;
    const decimalComma = delim === ';';
    if (cells.filter((c) => isNumericCell(c, decimalComma)).length > cells.length / 2) continue;
    let j = i + 1;
    while (j < lines.length && lines[j].trim() === '') j++;
    if (j >= lines.length) break;
    const next = lines[j].split(delim);
    if (next.filter((c) => isNumericCell(c, decimalComma)).length < Math.min(2, next.length)) continue;
    const rows = [];
    for (let k = j; k < lines.length; k++) {
      if (lines[k].trim() === '' || lines[k].trim().startsWith('#')) continue;
      const r = lines[k].split(delim).map((c) => c.trim());
      while (r.length < cells.length) r.push('');
      rows.push(r);
    }
    return { preamble: lines.slice(0, i), header: cells, rows, delimiter: delim, decimalComma };
  }
  fail('F1', 'no header line followed by numeric rows was found. Is this a flight log export?');
  return null;
}

/** Index of the first column matching any exact name (trimmed, case-insensitive), then any regex. */
export function findCol(header, names = [], patterns = []) {
  const norm = header.map((h) => h.trim().toLowerCase());
  for (const n of names) {
    const i = norm.indexOf(n.toLowerCase());
    if (i >= 0) return i;
  }
  for (const re of patterns) {
    const i = header.findIndex((h) => re.test(h.trim()));
    if (i >= 0) return i;
  }
  return -1;
}

/** (t, value) pairs for one column, skipping rows where either is blank. */
function channel(table, ti, vi, scale = 1, offset = 0) {
  const t = [];
  const v = [];
  for (const r of table.rows) {
    const a = cellNumber(r[ti], table.decimalComma);
    const b = cellNumber(r[vi], table.decimalComma);
    if (Number.isFinite(a) && Number.isFinite(b)) { t.push(a); v.push(b * scale + offset); }
  }
  return { t: Float64Array.from(t), v: Float64Array.from(v) };
}

/** Altitude unit from a column name, or null. */
export function altitudeUnitFromName(name) {
  const s = String(name);
  if (/\((?:feet|foot|ft)\)|_ft\b|\bft\b|feet/i.test(s)) return 'ft';
  if (/\((?:m|meters|metres|meter|metre)\)|_m\b|\bmeters?\b|\bmetres?\b/i.test(s)) return 'm';
  return null;
}

// Built on first use: cdFromFlight.mjs imports this module, so its constants
// are not initialized yet while this module's top level runs.
const pressureUnits = () => [
  { re: /\(atm\)|_atm\b|\batm\b/i, toPa: ATM_PA, label: 'atm' },
  { re: /hpa|mbar|\bmb\b|millibar/i, toPa: 100, label: 'hPa' },
  { re: /kpa/i, toPa: 1000, label: 'kPa' },
  { re: /\(pa\)|_pa\b|\bpa\b/i, toPa: 1, label: 'Pa' },
  { re: /psi/i, toPa: 6894.757, label: 'psi' },
  { re: /inhg/i, toPa: 3386.389, label: 'inHg' },
];

/** Pressure unit from a column name, or null. */
export function pressureUnitFromName(name) {
  return pressureUnits().find((u) => u.re.test(String(name))) ?? null;
}

const accelPerG = (unit) => ({ g: 1, 'm/s2': G0, 'ft/s2': G0 / FT })[unit];

/** Altitude above the first sample from pressure, ISA, for a pressure-only channel. */
function heightFromPressure(p) {
  const p0 = p[0];
  return p.map((x) => (ISA_T0 / LAPSE) * (1 - Math.pow(x / p0, (LAPSE * R_AIR) / G0)));
}

/** Resolve an altitude channel's meters-per-unit, honoring an override. */
function altitudeScale(name, override, fallbackUnit, notes, why) {
  const unit = override ?? altitudeUnitFromName(name) ?? fallbackUnit;
  if (!unit) {
    fail('F2', `the altitude column "${name}" does not say whether it is feet or meters, and they cannot be told `
      + 'apart from the numbers (a wrong guess is a 24 % density error). Pass --altitude-unit ft or m.');
  }
  if (!override && !altitudeUnitFromName(name) && fallbackUnit) {
    notes.push(`altitude read as ${fallbackUnit === 'ft' ? 'feet' : 'meters'}: ${why} Pass --altitude-unit if your unit is set otherwise.`);
  }
  return unit === 'ft' ? FT : 1;
}

// ─────────────────────────────────────────────────────────────────────────────
// The readers
// ─────────────────────────────────────────────────────────────────────────────

const has = (table, ...names) => names.every((n) => findCol(table.header, [n]) >= 0);

/**
 * Featherweight Blue Raven. The high-rate file (500 Hz) carries Accel_Z; the
 * low-rate file (50 Hz) carries the baro channels. cdFromFlight.mjs was built on
 * these files, so the accelerometer path reads them directly; this reader is
 * here for the baro fit and for detection.
 */
const blueRaven = {
  id: 'featherweight-blue-raven',
  label: 'Featherweight Blue Raven',
  formatStatus: 'tested on two real flights (Adamson F10 and G12) in mmrocket-sim',
  native: true,
  detect: (tb) => has(tb, 'Flight_Time_(s)') && (has(tb, 'Accel_Z') || has(tb, 'Baro_Altitude_AGL_(feet)')),
  read(tb, opts) {
    const notes = [];
    const ti = findCol(tb.header, ['Flight_Time_(s)']);
    let baro = null;
    const ai = findCol(tb.header, ['Baro_Altitude_AGL_(feet)', 'Baro_Altitude_AGL_(m)']);
    const pi = findCol(tb.header, [], [/^Baro_Press/i]);
    if (ai >= 0 || pi >= 0) baro = baroFrom(tb, ti, ai, pi, opts, notes, null, '');
    let accel = null;
    const zi = findCol(tb.header, ['Accel_Z']);
    if (zi >= 0) {
      const c = channel(tb, ti, zi);
      accel = { t: c.t, g: c.v, gravityIncluded: true, signFromPad: true };
    }
    return { accel, baro, notes };
  },
};

/** Build a baro channel from optional altitude and pressure columns. */
function baroFrom(tb, ti, ai, pi, opts, notes, fallbackUnit, why) {
  let t = null;
  let altitudeM = null;
  let pressurePa = null;
  if (pi >= 0) {
    const name = tb.header[pi];
    const unit = pressureUnitFromName(name) ?? (opts.pressureUnitFallback ?? null);
    if (!unit) {
      fail('F2', `the pressure column "${name}" carries no unit. atm, hPa and Pa differ by five orders of magnitude; `
        + 'rename the column to carry its unit, e.g. Pressure_(hPa).');
    }
    const c = channel(tb, ti, pi, unit.toPa);
    t = c.t; pressurePa = c.v;
  }
  if (ai >= 0) {
    const k = altitudeScale(tb.header[ai], opts.altitudeUnit, fallbackUnit, notes, why);
    const c = channel(tb, ti, ai, k);
    if (t && c.t.length !== t.length) {
      // Different sample sets: keep the altitude grid and interpolate pressure onto it.
      pressurePa = c.t.map((x) => interpolate(t, pressurePa, x));
    }
    t = c.t; altitudeM = c.v;
  }
  if (!t) return null;
  // `aglDocumented`: the maker's format is height above the pad. readGeneric()
  // clears it, because a column found by name pattern proves nothing.
  return { t, altitudeM, pressurePa, altitudeName: ai >= 0 ? tb.header[ai] : null, aglDocumented: true };
}

function interpolate(xs, ys, x) {
  const n = xs.length;
  if (x <= xs[0]) return ys[0];
  if (x >= xs[n - 1]) return ys[n - 1];
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (xs[m] <= x) lo = m; else hi = m; }
  return ys[lo] + (x - xs[lo]) / (xs[hi] - xs[lo]) * (ys[hi] - ys[lo]);
}

/**
 * Altus Metrum (TeleMega, EasyMega, TeleMetrum, EasyTimer, EasyMotor, EasyMini,
 * TeleMini), AltosUI "Export data" CSV. Read from AltOS 1.9.16 source,
 * altoslib/AltosCSV.java and AltosFlightSeries.java.
 *
 *   - one header line starting with '#', comma separated, padded values
 *   - `time` is seconds since boost
 *   - `acceleration` is m/s^2 along the airframe WITH GRAVITY REMOVED (AltOS
 *     stores a.value and adds gravity back for its own use), so it reads ~0 on
 *     the pad. This reader adds 1 g back to make specific force.
 *   - `pressure` is Pa in the source (the header comment says mBar), `height`
 *     is meters above the pad, `altitude` is MSL.
 *   - On boards with no accelerometer (EasyMini, TeleMini) the `acceleration`
 *     column is DIFFERENTIATED FROM SPEED. A CSV does not name its board, so an
 *     accelerometer is trusted only where the file proves one: an accel_x
 *     column (TeleMega, EasyMega, EasyTimer), no barometer at all (EasyTimer,
 *     EasyMotor), or a motor_pressure column (EasyMotor). A TeleMetrum has a
 *     real single-axis accelerometer but no such marker: pass
 *     --device altus-telemetrum.
 */
function altusReader(id, label, forceAccel) {
  return {
    id,
    label,
    formatStatus: 'column names from AltOS source (AltosCSV.java); no real export checked',
    detect: (tb) => has(tb, 'version', 'serial', 'flight', 'time', 'state'),
    read(tb, opts) {
      const notes = [];
      const ti = findCol(tb.header, ['time']);
      const acc = findCol(tb.header, ['acceleration']);
      const pi = findCol(tb.header, ['pressure']);
      const hi = findCol(tb.header, ['height']);
      const proof = findCol(tb.header, ['accel_x']) >= 0 || findCol(tb.header, ['motor_pressure']) >= 0 || pi < 0;
      let accel = null;
      if (acc >= 0 && (proof || forceAccel)) {
        const c = channel(tb, ti, acc, 1 / G0, 1);
        accel = { t: c.t, g: c.v, gravityIncluded: true, signFromPad: false, unitKnown: true };
        notes.push('AltOS exports acceleration with gravity removed; 1 g was added back to make specific force.');
      } else if (acc >= 0) {
        notes.push('the acceleration column was NOT used: on an EasyMini or TeleMini AltOS differentiates it from speed, '
          + 'and this file does not prove an accelerometer. For a TeleMetrum pass --device altus-telemetrum.');
      }
      let baro = null;
      if (pi >= 0 || hi >= 0) {
        let ptb = tb;
        let pUnit = { toPa: 1, label: 'Pa' };
        if (pi >= 0) {
          const raw = channel(tb, ti, pi);
          const med = [...raw.v].sort((a, b) => a - b)[raw.v.length >> 1];
          if (med < 2000) { pUnit = { toPa: 100, label: 'mBar' }; notes.push('pressure read as mBar (values below 2000).'); }
        }
        // `height` is meters above the pad and `pressure` has no unit in its name.
        baro = baroFrom(ptb, ti, hi, pi, { ...opts, altitudeUnit: 'm', pressureUnitFallback: pUnit }, notes, 'm', '');
      }
      return { accel, baro, notes };
    },
  };
}

const altusAuto = altusReader('altus-metrum', 'Altus Metrum (AltosUI CSV)', false);
const altusTeleMetrum = { ...altusReader('altus-telemetrum', 'Altus Metrum TeleMetrum (declared)', true), detect: () => false };

/**
 * Eggtimer Proton, "Detail" CSV from the flight summary page. Field names from
 * the Proton guide 2.01C; the guide gives no literal header line.
 *   T (s from start of flight), Alt (raw pressure altitude, ft), Accel (RAW
 *   accelerometer, g), AccelFPSS, FAlt (filtered), event columns.
 * The guide does not say whether Accel includes gravity, so the pad samples
 * decide it, as for the Blue Raven. No pressure in the export.
 */
const eggtimerProton = {
  id: 'eggtimer-proton',
  label: 'Eggtimer Proton',
  formatStatus: 'field names from the Proton guide 2.01C; no real export checked',
  detect: (tb) => has(tb, 'T', 'Alt', 'Accel') && (has(tb, 'AccelFPSS') || has(tb, 'FAlt')),
  read(tb, opts) {
    const notes = [];
    const ti = findCol(tb.header, ['T']);
    const zi = findCol(tb.header, ['Accel']);
    const c = channel(tb, ti, zi);
    const ai = findCol(tb.header, ['Alt']);
    const baro = baroFrom(tb, ti, ai, -1, opts, notes, 'ft', 'Eggtimer files do not say, and the Proton guide gives feet.');
    return { accel: { t: c.t, g: c.v, gravityIncluded: null, signFromPad: true }, baro, notes };
  },
};

/**
 * Eggtimer Quantum, detailed CSV from the Flights page. Columns from a
 * third-party parser's notes (T, Alt, Veloc, event columns); altitude is
 * filtered by the board and in feet unless the board is set to metric, which
 * the file does not record.
 */
const eggtimerQuantum = {
  id: 'eggtimer-quantum',
  label: 'Eggtimer Quantum',
  formatStatus: 'columns from a third-party parser; no real export checked',
  baroOnly: true,
  detect: (tb) => has(tb, 'T', 'Alt', 'Veloc') && !has(tb, 'Accel'),
  read(tb, opts) {
    const notes = ['the Quantum filters its altitude on board; the fit sees the filtered trace.'];
    const ti = findCol(tb.header, ['T']);
    const ai = findCol(tb.header, ['Alt']);
    const unitWhy = tb.decimalComma
      ? 'this is the semicolon (metric) export.'
      : 'Eggtimer files do not say, and feet is the default.';
    const baro = baroFrom(tb, ti, ai, -1, opts, notes, tb.decimalComma ? 'm' : 'ft', unitWhy);
    return { accel: null, baro, notes };
  },
};

/**
 * PerfectFlite StratoLogger CF and Pnut, DataCap .pf2: a "Key: value" preamble,
 * then "Data: (Time, Altitude, Velocity, Temperature (F), Voltage)" and
 * comma-space rows. Read from the head of a real StratoLogger CF log in a
 * third-party parser's test fixtures. Altitude is whole feet AGL unless the
 * preamble's Apogee line is in meters. No pressure in the export.
 */
const perfectFlite = {
  id: 'perfectflite',
  label: 'PerfectFlite StratoLogger CF / Pnut (DataCap)',
  formatStatus: 'layout from the head of a real StratoLogger CF .pf2 in a third-party parser; Pnut from that parser\'s fixture',
  baroOnly: true,
  detectText: (text) => /^PerfectFlite/m.test(text) && /^Data:\s*\(/m.test(text),
  read(text, opts) {
    const notes = ['the export has altitude in whole feet (1 ft steps), not pressure.'];
    const lines = text.split(/\r?\n/);
    const model = (lines.find((l) => /^PerfectFlite/.test(l)) ?? '').trim();
    const apogeeLine = lines.find((l) => /^Apogee:/i.test(l)) ?? '';
    const dataAt = lines.findIndex((l) => /^Data:\s*\(/.test(l));
    const cols = lines[dataAt].replace(/^Data:\s*\(/, '').replace(/\)\s*$/, '').split(',').map((s) => s.trim());
    const ti = findCol(cols, ['Time']);
    const ai = findCol(cols, ['Altitude']);
    if (ti < 0 || ai < 0) fail('F1', 'the DataCap Data: line has no Time or Altitude column.');
    const metric = /\d\s*m\b/i.test(apogeeLine);
    const unit = opts.altitudeUnit ?? (metric ? 'm' : 'ft');
    if (!opts.altitudeUnit) notes.push(`altitude read as ${unit === 'ft' ? 'feet' : 'meters'} from the preamble's Apogee line ("${apogeeLine.trim()}").`);
    const k = unit === 'ft' ? FT : 1;
    const t = [];
    const h = [];
    for (let i = dataAt + 1; i < lines.length; i++) {
      const cells = lines[i].split(',').map((s) => s.trim());
      const a = cellNumber(cells[ti]);
      const b = cellNumber(cells[ai]);
      if (Number.isFinite(a) && Number.isFinite(b)) { t.push(a); h.push(b * k); }
    }
    return {
      accel: null,
      baro: { t: Float64Array.from(t), altitudeM: Float64Array.from(h), pressurePa: null,
        altitudeName: cols[ai], aglDocumented: true },
      notes,
      deviceLabel: model ? `PerfectFlite ${model.replace(/^PerfectFlite\s*/, '')}` : undefined,
    };
  },
};

/** The headered-CSV StratoLogger variant some tools write: time_s, altitude_ft, ... */
const genericBaroCsv = {
  id: 'generic-baro',
  label: 'Barometric CSV (time and altitude/pressure columns)',
  formatStatus: 'generic: columns found by name',
  baroOnly: true,
  detect: () => false,
  read(tb, opts) {
    return readGeneric(tb, opts, { wantAccel: false });
  },
};

/**
 * Missile Works RRC3, mDACS "Flight Data Export". Header
 * "Time, Altitude, Pressure, Velocity, Temperature, Events, Voltages" with no
 * units; tab-delimited US flavor (feet) or semicolon European flavor
 * (metric, decimal comma); sometimes UTF-16. From a third-party parser's code;
 * no real file seen. Pressure is hPa. Because the altitude unit is not written,
 * it is CHECKED against the pressure column: the ISA height change between the
 * pad and peak pressure must agree with the altitude column within 15 %.
 */
const rrc3 = {
  id: 'missileworks-rrc3',
  label: 'Missile Works RRC3 (mDACS export)',
  formatStatus: 'columns from a third-party parser; no real export checked',
  baroOnly: true,
  detect: (tb) => has(tb, 'Time', 'Altitude', 'Pressure', 'Velocity') && (has(tb, 'Events') || has(tb, 'Voltages')),
  read(tb, opts) {
    const notes = [];
    const ti = findCol(tb.header, ['Time']);
    const ai = findCol(tb.header, ['Altitude']);
    const pi = findCol(tb.header, ['Pressure']);
    const fallback = tb.delimiter === ';' ? 'm' : 'ft';
    const baro = baroFrom(tb, ti, ai, pi, { ...opts, pressureUnitFallback: { toPa: 100, label: 'hPa' } }, notes,
      fallback, tb.delimiter === ';' ? 'this is the semicolon (metric) export.' : 'this is the tab-delimited (US) export.');
    notes.push('pressure read as hPa (mDACS writes no unit).');
    if (baro && baro.pressurePa && baro.altitudeM) {
      const ph = heightFromPressure(baro.pressurePa);
      const peakP = Math.max(...ph);
      const peakA = Math.max(...baro.altitudeM) - baro.altitudeM[0];
      const ratio = peakA / peakP;
      if (peakP > 30 && Math.abs(ratio - 1) > 0.15) {
        fail('F2', `the altitude column peaks at ${peakA.toFixed(0)} m as read, but the pressure column implies `
          + `${peakP.toFixed(0)} m (a factor of ${ratio.toFixed(2)}). The altitude unit is wrong: pass --altitude-unit `
          + `${ratio > 2 ? 'm' : 'ft'}.`);
      }
      notes.push(`altitude unit checked against the pressure column (ratio ${ratio.toFixed(3)}).`);
    }
    return { accel: null, baro, notes };
  },
};

/**
 * Featherweight Blue Jay, Featherweight Raven (FIP export) and Jolly Logic
 * AltimeterThree. Their column names are NOT published anywhere that could be
 * found; these readers find columns by pattern and say so in every report.
 *   - Blue Jay: 50 Hz log with flight time, "Baro AGL", pressure and
 *     temperature; axial and lateral acceleration added in app v1.021
 *     (2025-08-25), names undocumented.
 *   - Raven: FIP .csv, 400 Hz axial accelerometer in g and 20 Hz baro in one
 *     file with blanks in the slower columns.
 *   - AltimeterThree: CSV from FlightLab, 20 Hz altitude and 200 Hz 3-axis
 *     acceleration up to 24 g.
 * Use --time-column, --accel-column, --altitude-column and --pressure-column to
 * point at the right channels if the patterns pick the wrong ones.
 */
function patternReader(id, label, detect) {
  return {
    id,
    label,
    formatStatus: 'column names NOT published; channels found by name pattern. Check the report\'s channel names.',
    detect,
    read: (tb, opts) => readGeneric(tb, opts, { wantAccel: true }),
  };
}

const blueJay = patternReader('featherweight-blue-jay', 'Featherweight Blue Jay',
  (tb) => tb.header.some((h) => /baro\s*agl/i.test(h)) && tb.header.some((h) => /flight\s*time/i.test(h)));
const raven = patternReader('featherweight-raven', 'Featherweight Raven (FIP export)',
  (tb) => tb.preamble.some((l) => /featherweight|raven/i.test(l)) || tb.header.some((h) => /^axial/i.test(h)));
const altimeterThree = patternReader('jollylogic-altimeterthree', 'Jolly Logic AltimeterThree',
  (tb) => tb.preamble.some((l) => /jolly\s*logic|altimeter\s*three|altimeterthree/i.test(l)));

/** Peak-only altimeters: named so the refusal can say why. */
const peakOnly = [
  { id: 'perfectflite-firefly', label: 'PerfectFlite Firefly' },
  { id: 'missileworks-rrc2', label: 'Missile Works RRC2+' },
];

const TIME_NAMES = ['Flight_Time_(s)', 'time_s', 'Time (s)', 'Time_(s)', 'Time', 'T', 'time'];

/**
 * Pattern-matched columns, for undocumented formats and the generic fallback.
 * Explicit --*-column options always win.
 */
function readGeneric(tb, opts, { wantAccel }) {
  const notes = [];
  const pick = (explicit, names, patterns, role) => {
    if (explicit) {
      const i = findCol(tb.header, [explicit]);
      if (i < 0) fail('F3', `no column named "${explicit}" for the ${role}. Columns are: ${tb.header.join(', ')}.`);
      return i;
    }
    return findCol(tb.header, names, patterns);
  };
  // A flight clock beats a bare "Time": Blue Jay logs a wall-clock Time
  // (12:00:00) beside its flight time, and reading that one gives no samples.
  let ti = opts.timeColumn ? pick(opts.timeColumn, [], [], 'time') : findCol(tb.header, [], [/flight.?time/i]);
  if (ti < 0) ti = pick(null, TIME_NAMES, [/time/i], 'time');
  if (ti < 0) fail('F3', `no time column. Pass --time-column. Columns are: ${tb.header.join(', ')}.`);
  const numericTimes = tb.rows.filter((r) => Number.isFinite(cellNumber(r[ti], tb.decimalComma))).length;
  if (numericTimes < 2) {
    fail('F3', `the time column "${tb.header[ti]}" has no numeric values (is it a clock time?). Pass --time-column `
      + `with the flight time in seconds. Columns are: ${tb.header.join(', ')}.`);
  }
  if (/\bms\b|millis/i.test(tb.header[ti])) fail('F3', `the time column "${tb.header[ti]}" is in milliseconds; this reader expects seconds.`);
  const ai = pick(opts.altitudeColumn, ['Baro_Altitude_AGL_(feet)', 'Baro_Altitude_AGL_(m)', 'altitude_ft', 'altitude_m'],
    [/baro.*agl/i, /agl/i, /^height/i, /^alt/i], 'altitude');
  const pi = pick(opts.pressureColumn, [], [/press/i], 'pressure');
  const baro = (ai >= 0 || pi >= 0) ? baroFrom(tb, ti, ai, pi, opts, notes, null, '') : null;
  if (baro) baro.aglDocumented = false;
  if (ai >= 0) notes.push(`altitude channel "${tb.header[ai]}".`);
  if (pi >= 0) notes.push(`pressure channel "${tb.header[pi]}".`);
  let accel = null;
  if (wantAccel) {
    const zi = pick(opts.accelColumn, ['Accel_Z', 'Axial_Accel', 'Accel_Axial', 'axial_g'],
      [/axial.*acc|acc.*axial/i, /^accel(eration)?\s*(\(|_|$)/i], 'axial acceleration');
    if (zi >= 0) {
      const name = tb.header[zi];
      const unit = /m\/s|m\/sec|mps/i.test(name) ? 'm/s2' : /ft\/s|fps/i.test(name) ? 'ft/s2' : null;
      const c = channel(tb, ti, zi, unit ? 1 / accelPerG(unit) : 1);
      accel = { t: c.t, g: c.v, gravityIncluded: null, signFromPad: true, unitFromPad: !unit };
      notes.push(`axial acceleration channel "${name}"${unit ? ` (${unit})` : ', unit from the pad reading'}.`);
    }
  }
  notes.push(`time channel "${tb.header[ti]}".`);
  return { accel, baro, notes };
}

export const READERS = [blueRaven, altusAuto, altusTeleMetrum, eggtimerProton, eggtimerQuantum, perfectFlite,
  rrc3, blueJay, raven, altimeterThree, genericBaroCsv];

/** Devices for --list-devices, alphabetical by label. */
export function listDevices() {
  return [...READERS.map((r) => ({ id: r.id, label: r.label, status: r.formatStatus, baroOnly: !!r.baroOnly })),
    ...peakOnly.map((p) => ({ id: p.id, label: p.label, status: 'records peak altitude only; no curve to fit', baroOnly: true }))]
    .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * Read a log. `device` forces a reader by id; otherwise the first reader whose
 * detect() matches wins, then the generic reader.
 */
export function readLog(input, opts = {}) {
  const text = decodeLog(input);
  const { device = null } = opts;
  if (device) {
    const p = peakOnly.find((x) => x.id === device);
    if (p) {
      fail('F4', `${p.label} records only the peak altitude, as far as its published documentation shows, so there is `
        + 'no altitude curve to fit. If your unit does export a time and altitude curve, run it with --device generic-baro.');
    }
  }
  const forced = device ? READERS.find((r) => r.id === device) : null;
  if (device && !forced) {
    fail('F4', `unknown --device "${device}". Run --list-devices for the supported ids.`);
  }
  let reader = forced;
  if (!reader && perfectFlite.detectText(text)) reader = perfectFlite;
  if (reader === perfectFlite) {
    const out = perfectFlite.read(text, opts);
    return finish(perfectFlite, out);
  }
  const tb = parseTable(text);
  if (!reader) reader = READERS.find((r) => r.detect && r.detect(tb)) ?? null;
  if (!reader) {
    const out = readGeneric(tb, opts, { wantAccel: true });
    return finish({ id: 'generic', label: 'Unrecognized CSV (generic reader)', formatStatus: 'generic: columns found by name' }, out, tb);
  }
  return finish(reader, reader.read(tb, opts), tb);
}

function finish(reader, out, tb = null) {
  if (out.baro && out.baro.altitudeM == null && out.baro.pressurePa) {
    out.baro.altitudeM = heightFromPressure(out.baro.pressurePa);
    out.notes.push('altitude computed from pressure (ISA, relative to the first sample).');
  }
  return {
    device: reader.id,
    deviceLabel: out.deviceLabel ?? reader.label,
    formatStatus: reader.formatStatus,
    native: !!reader.native,
    baroOnly: !!reader.baroOnly,
    accel: out.accel,
    baro: out.baro,
    notes: out.notes,
    header: tb ? tb.header : null,
  };
}

/** Exported for tests. */
export const _internal = { heightFromPressure };
