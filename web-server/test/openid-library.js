import assert from 'assert';
import { readFileSync } from 'fs';
import http from 'http';
import { createRequire } from 'module';
import { mock } from 'node:test';

// Checks the OpenID library that passport-steam loads, which checks each Steam sign-in with Steam.
// There is no lockfile, so the root package.json's resolutions pin it to one version (2.0.26 when
// these checks were written): an upstream release changes nothing until the pin is raised by hand.
// Later releases (github.com/havard/node-openid), security fixes included, arrive only then, so
// they need watching, and the pin raising on purpose, with these checks run on the new version.
// They check that:
// - passport-steam loads the pinned version;
// - the library ends each of its requests after 30 seconds, and makes at most two in a row when
//   Steam does not answer. The sign-in routes answer the visitor after their own deadline (see
//   steam-sign-in-guard.js), but the library's requests to Steam carry on in the background, and a
//   request Steam never answers must not stay open;
// - it accepts an answer Steam confirms, only once, and refuses one Steam does not confirm.
// The library's clock is mocked, so nothing here waits that long, and nothing leaves this machine.

const TIME_LIMIT = 30 * 1000;

// The version the root package.json pins, and the library passport-steam loads, found the way
// passport-steam finds it.
const { resolutions } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
);
const pinned = resolutions?.openid;
assert.match(
  String(pinned),
  /^\d+\.\d+\.\d+$/,
  "The root package.json's resolutions pin openid to one version"
);
const fromWebServer = createRequire(import.meta.url);
const fromPassportSteam = createRequire(fromWebServer.resolve('passport-steam'));
const fromPassportOpenID = createRequire(
  fromPassportSteam.resolve('@passport-next/passport-openid')
);
const { version } = fromPassportOpenID('openid/package.json');
assert.strictEqual(
  version,
  pinned,
  `passport-steam loads openid ${version}, not the ${pinned} that the root package.json's ` +
    'resolutions pin. Run yarn install. If Yarn says it is already up to date, node_modules was ' +
    'changed outside Yarn: run yarn install --check-files.'
);

// Mocked before the library loads, so it cannot have kept the real setTimeout. Node's sockets use
// timers of their own, which keep running.
mock.timers.enable({ apis: ['setTimeout'] });
const openid = fromPassportOpenID('openid');

// Wait for something that happens as sockets connect and close, which needs no timer.
async function until(condition, what) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

// Give anything already under way, such as a socket closing, a chance to happen: a number of turns
// of the event loop, which take far less time than any time limit the library could have.
async function letPendingWorkRun(turns = 20) {
  for (let turn = 0; turn < turns; turn++) await new Promise((resolve) => setImmediate(resolve));
}

// A Steam on this machine, which answers only what answer() answers, and leaves the rest open.
const STEAM_ID = '76561198000000001';
const requests = [];
let answer = () => false;
const steam = http.createServer((req, res) => requests.push({ req, answered: answer(req, res) }));
await new Promise((resolve) => steam.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${steam.address().port}/openid`;

// The relying party passport-openid makes for passport-steam: stateless and strict.
const relyingParty = new openid.RelyingParty(
  'http://cbl.test/login',
  'http://cbl.test',
  true,
  true,
  []
);

// Start one of the library's operations, and check that each request it sends that is not answered
// stays open while the clock stands still and after 5 seconds, and that the library closes it as
// soon as the clock reaches the time limit (so not on a clock of its own that the mock leaves
// running). Resolves with what the operation called back with, once it has.
async function checkRequestsEnd(what, start) {
  let result = null;
  let unanswered = 0;
  start((...args) => (result = args));
  for (let next = requests.length; ; next++) {
    await until(() => requests.length > next || result, `${what} to send a request or finish`);
    if (requests.length <= next) return { result, unanswered };
    const { req, answered } = requests[next];
    if (answered) continue;
    unanswered++;
    // When Steam does not answer, a sign-in makes at most two requests in a row.
    assert.ok(unanswered <= 2, `${what} sent more than two requests that were not answered`);
    await letPendingWorkRun();
    assert.ok(!req.socket.destroyed && !result, `${what}: a request ended at once`);
    mock.timers.tick(5 * 1000);
    await letPendingWorkRun();
    assert.ok(!req.socket.destroyed && !result, `${what}: a request ended within 5 seconds`);
    mock.timers.tick(TIME_LIMIT - 5 * 1000);
    await letPendingWorkRun(200);
    assert.ok(req.socket.destroyed, `${what}: the library did not end a request at 30 s`);
  }
}

// Starting a sign-in looks Steam up. With no answer, it also asks for the host's host-meta, and
// then fails.
const start = await checkRequestsEnd('Starting a sign-in', (callback) =>
  relyingParty.authenticate(base, false, callback)
);
assert.ok(start.result[0], 'Starting a sign-in Steam does not answer fails');
assert.deepStrictEqual(
  requests.map(({ req }) => req.url),
  ['/openid', '/.well-known/host-meta'],
  'Starting a sign-in asks for what was expected'
);

// Steam's answer to a sign-in is looked up, and then checked with Steam. When Steam answers the
// lookup but not the check, the check ends at the time limit, and the sign-in fails.
function answerLookup(req, res) {
  if (req.method !== 'GET' || req.url !== `/openid/id/${STEAM_ID}`) return false;
  res.writeHead(200, { 'Content-Type': 'application/xrds+xml' });
  res.end(
    '<?xml version="1.0" encoding="UTF-8"?><xrds:XRDS xmlns:xrds="xri://$xrds" ' +
      'xmlns="xri://$xrd*($v*2.0)"><XRD><Service priority="0">' +
      `<Type>http://specs.openid.net/auth/2.0/signon</Type><URI>${base}/login</URI>` +
      '</Service></XRD></xrds:XRDS>'
  );
  return true;
}
answer = answerLookup;
const timestamp = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const fields = {
  ns: 'http://specs.openid.net/auth/2.0',
  mode: 'id_res',
  op_endpoint: `${base}/login`,
  claimed_id: `${base}/id/${STEAM_ID}`,
  identity: `${base}/id/${STEAM_ID}`,
  return_to: 'http://cbl.test/login',
  response_nonce: `${timestamp}unique`,
  assoc_handle: '1234567890',
  signed: 'signed,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle',
  sig: 'W0u5DRbtHE1GG0ZKXjerUZDUGmc='
};
const returnURL = (answerFields) =>
  `/login?${new URLSearchParams(
    Object.entries(answerFields).map(([name, value]) => [`openid.${name}`, value])
  )}`;
const before = requests.length;
const signIn = await checkRequestsEnd("Checking Steam's answer", (callback) =>
  relyingParty.verifyAssertion(returnURL(fields), callback)
);
assert.ok(signIn.result[0], 'A sign-in whose check Steam does not answer fails');
assert.deepStrictEqual(
  requests.slice(before).map(({ req }) => `${req.method} ${req.url}`),
  [`GET /openid/id/${STEAM_ID}`, 'POST /openid/login'],
  "Checking Steam's answer looks it up and then asks Steam"
);

// When Steam confirms its answer, the sign-in succeeds, for the identifier passport-steam goes on
// to check. Like Steam, this one confirms only an answer passed back to it unchanged.
const confirmed = { ...fields, response_nonce: `${timestamp}confirmed` };
answer = (req, res) => {
  if (answerLookup(req, res)) return true;
  if (req.method !== 'POST' || req.url !== '/openid/login') return false;
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    const asked = new URLSearchParams(body);
    const valid =
      asked.get('openid.mode') === 'check_authentication' &&
      Object.entries(confirmed).every(
        ([name, value]) => name === 'mode' || asked.get(`openid.${name}`) === value
      );
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`ns:http://specs.openid.net/auth/2.0\nis_valid:${valid}\n`);
  });
  return true;
};

// Check an answer with the library, as passport-openid does on the return route. Resolves with what
// the library called back with, and the requests it sent.
async function verify(answerFields, what) {
  const before = requests.length;
  let outcome = null;
  relyingParty.verifyAssertion(returnURL(answerFields), (...args) => (outcome = args));
  await until(() => outcome, what);
  const sent = requests.slice(before).map(({ req }) => `${req.method} ${req.url}`);
  return { error: outcome[0], result: outcome[1], sent };
}

const genuine = await verify(confirmed, 'a sign-in Steam confirms to finish');
assert.ifError(genuine.error);
assert.strictEqual(genuine.result.authenticated, true, 'A sign-in Steam confirms succeeds');
assert.strictEqual(genuine.result.claimedIdentifier, confirmed.claimed_id);
assert.ok(genuine.sent.includes('POST /openid/login'), 'A sign-in Steam confirms is checked');

// An answer is accepted only once: sent again, it is refused, even when Steam confirms it again.
const replayed = await verify(confirmed, 'a replayed sign-in to finish');
assert.ok(replayed.error, 'A replayed sign-in fails');

// An answer Steam does not confirm, here as its signature is not Steam's, is refused once Steam has
// said so.
const forged = await verify(
  { ...fields, response_nonce: `${timestamp}forged`, sig: 'forged0000000000000000000000=' },
  'a sign-in Steam refuses to finish'
);
assert.ok(forged.error, 'A sign-in Steam refuses fails');
assert.ok(forged.sent.includes('POST /openid/login'), 'A sign-in Steam refuses is checked');

mock.timers.reset();
steam.closeAllConnections();
await new Promise((resolve) => steam.close(resolve));

console.log(
  `OpenID library checks passed: passport-steam loads openid ${version}, which ends each request ` +
    'Steam does not answer after 30 seconds, as a sign-in starts and as it is checked, and ' +
    'accepts an answer Steam confirms, only once, and refuses one Steam does not.'
);
