import { createRequire } from 'module';

/** The version in Manki's `package.json`, or `unknown` when it cannot be read. */
export const MANKI_VERSION: string = (() => {
  try {
    return (createRequire(__filename)('../package.json') as { version: string }).version || 'unknown';
  } catch {
    return 'unknown';
  }
})();
