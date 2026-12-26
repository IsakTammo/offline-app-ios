/**
 * Who is talking in a group video call. The floating window on the Home
 * Screen shows that member's video.
 *
 * Works the way Signal does it: the one who spoke last stays until someone
 * else takes over, steady noise around a person does not count as talking,
 * and one short sound does not move the picture. It is worked out on this
 * phone from the sound it receives. Nothing about it is sent anywhere.
 */
const TALK = 0.012; // quieter than this (0..1) is breathing or line hiss
const OVER_NOISE = 3; // talking is this many times louder than the noise there
const MAX_NOISE = 0.02;
const NOISE_MS = 15000; // how often the steady noise is measured anew
const PAUSE_MS = 900; // a pause between words is still talking
const START_MS = 500; // shorter than this is a cough
const LOUDER = 2; // talking over someone: this many times louder…
const LOUDER_MS = 2000; // …for this long takes over
const STAY_MS = 1500; // the picture stays at least this long

export class SpeakerPicker {
  constructor() { this.reset(); }

  reset() {
    this.current = null;
    this.changedAt = 0;
    this.voices = {}; // peerId -> { level, since, last, over, noise, low, lowAt }
  }

  /** levels: { peerId: loudness 0..1 } since the last time, `took` ms ago. */
  hear(levels, now, took) {
    for (const id of Object.keys(levels)) {
      const raw = Math.max(0, Number(levels[id]) || 0);
      const v = this.voices[id] || (this.voices[id] = { level: 0, since: 0, last: 0, over: 0, noise: 0, low: null, lowAt: now });
      v.level = v.level * 0.4 + raw * 0.6;
      if (raw > 0.0005) { // 0 = microphone off, says nothing about the noise
        v.low = v.low == null ? raw : Math.min(v.low, raw);
        if (raw < v.noise) v.noise = raw;
        if (now - v.lowAt >= NOISE_MS) { v.noise = Math.min(MAX_NOISE, v.low); v.low = raw; v.lowAt = now; }
      }
      if (raw > Math.max(TALK, v.noise * OVER_NOISE)) {
        if (!v.last || now - v.last > PAUSE_MS + took) v.since = now - took;
        v.last = now;
      }
    }
  }

  /** Who to show, out of `ids` (the members whose camera is on). */
  pick(ids, now) {
    if (!ids.length) { this.current = null; return null; }
    const spoke = (id) => (this.voices[id] ? this.voices[id].last : 0);
    if (!ids.includes(this.current)) {
      // First time, or they left or switched their camera off: the one who
      // spoke last of the others.
      this.current = ids.reduce((best, id) => (spoke(id) > spoke(best) ? id : best), ids[0]);
      this.changedAt = now;
      return this.current;
    }
    const talking = (id) => spoke(id) > 0 && now - spoke(id) <= PAUSE_MS;
    const mine = this.voices[this.current];
    const quiet = !talking(this.current);
    let next = null;
    for (const id of ids) {
      if (id === this.current) continue;
      const v = this.voices[id];
      if (!v) continue;
      if (!talking(id)) { v.over = 0; continue; }
      const louder = !mine || v.level > mine.level * LOUDER;
      v.over = louder ? v.over || now : 0;
      const takesOver = quiet ? now - v.since >= START_MS : !!v.over && now - v.over >= LOUDER_MS;
      if (takesOver && (!next || v.level > this.voices[next].level)) next = id;
    }
    if (next && now - this.changedAt >= STAY_MS) {
      this.current = next;
      this.changedAt = now;
      for (const id of ids) if (this.voices[id]) this.voices[id].over = 0;
    }
    return this.current;
  }
}
