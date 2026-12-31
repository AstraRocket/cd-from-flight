import { statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Real flight logs cannot be committed, so the real-flight tests find them under
 * CDFF_REFERENCE_ROOT (or mmrocket-sim's MMRSIM_REFERENCE_ROOT), the folder that
 * holds `User files/`. Returns null when neither is set, and those tests skip.
 */
export function referenceFile(folder, ...parts) {
  for (const root of [process.env.CDFF_REFERENCE_ROOT, process.env.MMRSIM_REFERENCE_ROOT]) {
    if (!root) continue;
    try {
      if (statSync(join(root, folder)).isDirectory()) return join(root, folder, ...parts);
    } catch { /* not this root */ }
  }
  return null;
}
