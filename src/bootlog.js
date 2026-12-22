/**
 * Offline boot log.
 *
 * Lightweight in-memory ring buffer + console mirror used during early app
 * boot (before the UI/log viewer is mounted) and by the crypto/transport
 * layers. Kept dependency-free so it is safe to import from anywhere,
 * including modules that run before React mounts.
 *
 * API (as used across the app):
 *   blog(...args)       -> info line
 *   blogError(err)      -> error line (accepts Error or string)
 *   getBootLog()        -> string[]  (newest last)
 *   clearBootLog()
 *
 * NOTE: reconstructed from usage in crypto.js / App.jsx (import
 * `{ blog, blogError }`). Behaviour inferred, not recovered verbatim.
 */

const MAX_LINES = 500;
const _lines = [];

function _push(level, text) {
  const line = `[${new Date().toISOString()}] ${level} ${text}`;
  _lines.push(line);
  if (_lines.length > MAX_LINES) _lines.shift();
  return line;
}

function _stringify(args) {
  return args
    .map((a) => {
      if (a instanceof Error) return a.stack || `${a.name}: ${a.message}`;
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch (e) { return String(a); }
    })
    .join(' ');
}

export function blog(...args) {
  const line = _push('INFO', _stringify(args));
  // eslint-disable-next-line no-console
  if (typeof console !== 'undefined' && console.log) console.log(line);
  return line;
}

export function blogError(...args) {
  const line = _push('ERROR', _stringify(args));
  // eslint-disable-next-line no-console
  if (typeof console !== 'undefined' && console.error) console.error(line);
  return line;
}

export function getBootLog() {
  return _lines.slice();
}

export function clearBootLog() {
  _lines.length = 0;
}

export default { blog, blogError, getBootLog, clearBootLog };
