/**
 * What the sound of a call gives away in spite of its encryption.
 *
 * Opus makes a packet larger the more there is to hear, so sizes alone tell
 * who talks and something of what is said. With cbr all are of one size, also
 * when nobody says a thing. And every packet carries how loud it is, outside
 * the encryption, for servers that mix calls. Ours does not, so it goes.
 *
 * This is applied to what the other phone says it wants, before our own takes
 * it in: it holds for all we send, whatever version the other one has.
 */
export function steady(description) {
  const sdp = String(description);
  const opus = new Set([...sdp.matchAll(/^a=rtpmap:(\d+) opus\//gim)].map((m) => m[1])), has = new Set();
  const lines = sdp.split(/\r?\n/).filter((l) => !/^a=extmap:.*audio-level/i.test(l)).map((l) => {
    const m = /^a=fmtp:(\d+) (.*)$/.exec(l);
    if (!m || !opus.has(m[1])) return l;
    has.add(m[1]);
    return `a=fmtp:${m[1]} ` + [...m[2].split(';').map((s) => s.trim()).filter((s) => s && !/^(cbr|usedtx)=/i.test(s)), 'cbr=1'].join(';');
  });
  return lines.flatMap((l) => { const m = /^a=rtpmap:(\d+) opus\//i.exec(l); return m && !has.has(m[1]) ? [l, `a=fmtp:${m[1]} cbr=1`] : [l]; }).join('\r\n');
}
