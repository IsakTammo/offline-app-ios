/**
 * WHAT HAS OUR ID ON IT, NOW AND THEN. Our prekeys have to be kept up on the
 * relay, and we look at our own entry in the key log. Both say who we are. If
 * that happened when the app starts, the relay would see who has just opened
 * it, and could put that next to what comes from the same gate a moment later.
 * So it is once a day, at any moment while the app is open.
 */
import { ls } from './storage';
import mix from './mix';

const EVERY_MS = 20 * 3600 * 1000, LATE_MS = 2 * 86400 * 1000;
const LOOK_MS = 30000, CHANCE = 1 / 40;  // twenty minutes with the app open, on average
const SOON = 1 / 4;                      // it has waited for days: two minutes

let timer = null;

/** job: resolves true when it is done. now: it cannot wait (we are new, or on a new phone). */
export function startDaily(job, now = false) {
  stopDaily();
  let busy = false;
  const go = async () => {
    if (busy) return;
    busy = true;
    try { if (await job()) ls('dailyAt', Date.now()); } catch (e) {} finally { busy = false; }
  };
  if (now) go();
  timer = setInterval(() => {
    const since = Date.now() - (ls('dailyAt') || 0);
    if (!mix.up || !mix.active || (since > 0 && since < EVERY_MS)) return;
    if (!ls('dailyAt') || Math.random() < (since > EVERY_MS + LATE_MS ? SOON : CHANCE)) go();
  }, LOOK_MS);
}
export function stopDaily() { clearInterval(timer); timer = null; }
