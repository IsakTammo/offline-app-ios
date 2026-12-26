// The public keys of our servers, for the app to carry with it.
//
// The app only believes a relay that signs with the key in pins.json, a key log
// that the witnesses in it have signed, and it locks what its gate has to know
// to the gate's key that stands there. No server can change what an app out
// there trusts, not even with a new certificate.
//
//   node scripts/pins.mjs          before a build: takes the list of gates that
//                                  the phones have too. Its owner has signed it
//                                  with a key that is on no server (sign.html),
//                                  and the public half of that key stands in
//                                  scripts/list-key.txt. Then looks whether every
//                                  gate really has the keys that stand in the list.
//
//   node scripts/pins.mjs test     for a test build: fills in the test servers
//                                  that scripts/stage.sh has started, by what
//                                  stands in scripts/test-server.txt.
//
// Never commit what it writes. Stops the build if something is not as it should be.
//
// The app gets newer lists by itself (src/services/servers.js). So a new gate
// needs no new build: scripts/gates.sh in the server's repository.
import fs from 'node:fs';
import crypto from 'node:crypto';

const RELAY = process.env.PINS_RELAY || 'https://offlineapp.org';

const FILE = new URL('../src/services/pins.json', import.meta.url);
const NAME = new URL('./test-server.txt', import.meta.url), KEY = new URL('./list-key.txt', import.meta.url);
const text = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim() : '');
const stop = (why) => { console.error('\n[pins] STOPPED: ' + why + '\n'); process.exit(1); };
const isKey = (s, n = 32) => typeof s === 'string' && Buffer.from(s, 'base64').length === n && Buffer.from(s, 'base64').toString('base64') === s;
const signed = (list, key) => crypto.verify(null, Buffer.from('offline-gates-v1\n' + list.body), crypto.createPublicKey({ format: 'der', type: 'spki', key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(key, 'base64')]) }), Buffer.from(list.sig, 'base64'));

async function ask(url, what) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20000), redirect: 'error' });
      if (r.status !== 200) throw new Error('answer ' + r.status);
      return await r.json();
    } catch (e) {
      if (i === 2) stop(what + ' (' + new URL(url).host + ') does not answer as it should: ' + e.message);
      await new Promise((ok) => setTimeout(ok, 3000));
    }
  }
}

/** What a gate says about itself, and the witness that runs there. */
async function gate({ id, host, turn }, missing) {
  const [card, wit] = await Promise.all([ask('https://' + host + '/gate', missing), ask('https://' + host + '/witness', missing)]);
  if (card.id !== id) stop(host + ' is gate ' + card.id + ', not ' + id);
  const { key } = card;
  if (!key || !Number.isInteger(key.id) || !isKey(key.x25519) || !isKey(key.mlkem768, 1184)) stop(host + ' gives no key');
  if (!isKey(wit.witness) || !isKey(wit.relay)) stop('the witness at ' + host + ' gives no key');
  if (!wit.ok) stop('the witness at ' + host + ' has stopped signing the key log: ' + wit.why);
  return { gate: { id, host, turn, key: { id: key.id, x25519: key.x25519, mlkem768: key.mlkem768 } }, witness: wit.witness, relay: wit.relay };
}
const write = (x) => fs.writeFileSync(FILE, JSON.stringify(x, null, 2) + '\n');

const have = { relay: '', gates: [], witnesses: [], ...JSON.parse(fs.readFileSync(FILE, 'utf8')) };

if (process.argv[2] === 'test') {
  // What scripts/stage.sh start prints: its name, and the key that its lists are signed with.
  const [host = '', list = ''] = (process.env.PINS_TEST_HOST || text(NAME)).split(/\s+/);
  if (!/^[a-z0-9.-]+\.[a-z]+$/.test(host) || (list && !isKey(list))) stop('scripts/test-server.txt has to hold the line that scripts/stage.sh start prints on the test server.');
  // The ports that scripts/stage.sh gives them.
  const all = await Promise.all([443, 8443, 9443, 10443].map((port, i) => gate({ id: i + 1, host: host + (port === 443 ? '' : ':' + port), turn: [host, 3478 + i, 5349 + i].join(':') }, 'The test server is not there. Run scripts/stage.sh start. It')));
  const { relay } = all[0];
  if (all.some((x) => x.relay !== relay)) stop('the gates do not have the same relay');
  if (relay === have.relay || all.some((x) => have.witnesses.includes(x.witness))) stop('those are the keys of the real servers');
  write({ host, v: 0, relay, list, needed: 1, witnesses: all.map((x) => x.witness), gates: all.map((x) => x.gate) });
  console.log('[pins] TEST BUILD: it talks only to ' + host);
  process.exit(0);
}
if (have.host) stop('pins.json is for the test servers (' + have.host + '). This build is not a test build.');
const list = text(KEY);
if (!isKey(list)) stop('scripts/list-key.txt is empty. Make a key with scripts/sign.html, put its public half there, and on the main server:  bash scripts/gates.sh key KEY');

const old = 'The main server is not updated yet, or there is no signed list. Run scripts/update_server.sh and scripts/gates.sh. It';
const [log, file] = await Promise.all([ask(RELAY + '/log/key', old), ask(RELAY + '/log/gates', old)]);
if (!isKey(log.relay)) stop('the main server gives no key');
if (typeof file.body !== 'string' || !isKey(file.sig, 64) || !signed(file, list)) stop('the list of gates is NOT signed with the key in scripts/list-key.txt. If nobody changed that on purpose, someone has broken in.');
const l = JSON.parse(file.body);
if (l.relay !== log.relay) stop('the signed list is for another main server than the one that answers');
if (have.relay && have.relay !== l.relay) stop('the main server has ANOTHER key than the one in pins.json. If nobody changed it on purpose, someone has broken in.');

const all = await Promise.all(l.gates.filter((g) => !g.closing).map((g) => gate(g, 'Gate ' + g.id + ' does not answer as it should. Look at  bash scripts/gates.sh  on the main server. It')));
for (const x of all) {
  const g = l.gates.find((q) => q.id === x.gate.id);
  if (JSON.stringify([g.key.id, g.key.x25519, g.key.mlkem768]) !== JSON.stringify([x.gate.key.id, x.gate.key.x25519, x.gate.key.mlkem768])) stop(g.host + ' has ANOTHER key than the one in the signed list. If it was not installed again, someone has broken in.');
  if (x.relay !== l.relay) stop(g.host + ' knows another main server');
  if (!l.witnesses.includes(x.witness)) stop('the witness at ' + g.host + ' does not stand in the signed list');
}
write({ v: l.v, relay: l.relay, list, needed: l.needed, witnesses: l.witnesses, gates: l.gates });
console.log(`[pins] list ${l.v}: ${all.length} gate${all.length === 1 ? '' : 's'} (${all.map((x) => x.gate.host).join(', ')}), ${l.needed} of ${l.witnesses.length} witnesses have to sign`);
if (all.length < 4) console.log(`[pins] NOTE with ${all.length === 1 ? 'one gate it' : 'so few gates each of them'} can work out a good part of who writes to whom (docs/traffic.md in the server's repository). More can be added at any time, without a new build.`);
