/**
 * ASKING FOR THE NEWEST LIST OF GATES (what it is: servers.js). Our gate says
 * its number when we connect, and when there is a new one while we are here.
 * The relay says it too, signed, in its weekly keys: so a gate can't keep a list
 * from us for long. And when somebody has a gate we have not heard of, there is
 * a newer list than ours.
 *
 * A phone that was away for months may know only gates that are no more. When it
 * reaches none (mix.js) it asks here too. So the name of a gate that was taken
 * away has to lead to one that is still there: that one can hand out the list.
 */
import { at, takeList } from './servers';
import { home, newList } from './gates';

const WAIT_MS = 8000;
const FALSE_MS = 10 * 60 * 1000;  // it is not there, or not good: we don't ask again for so long
const DEAD_MS = 20000;            // nobody answers: perhaps we have no network
const OTHERS = 3;                 // other gates that we ask, if ours does not have it

let asking = null, notBefore = 0;

async function from(http) {
  const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), WAIT_MS);
  try {
    const r = await fetch(http + '/gates', { signal: ctrl.signal, headers: { 'Cache-Control': 'no-store' } });
    if (r.status === 200) return await r.json();
    return r.status === 404 ? null : undefined; // it has none
  } catch (e) { return undefined; } finally { clearTimeout(t); }
}

/** Resolves true when there was a newer one, and we go by it now. */
export function learn() {
  if (!asking) {
    if (!at.listKey || Date.now() < notBefore) return Promise.resolve(false);
    asking = (async () => {
      const ours = home(), others = at.gates.filter((g) => g.id !== ours.id).sort(() => Math.random() - 0.5).slice(0, OTHERS);
      let answers = 0;
      for (const g of [ours, ...others]) {
        const l = await from(g.http), before = takeList(l); // eslint-disable-line no-await-in-loop
        if (before) { newList(before); return true; }
        if (l !== undefined) answers += 1;
      }
      notBefore = Date.now() + (answers ? FALSE_MS : DEAD_MS);
      return false;
    })().finally(() => { asking = null; });
  }
  return asking;
}

/** There is a list with this number. */
export function heard(v) { if (v > at.v) learn(); }
