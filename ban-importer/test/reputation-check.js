import assert from 'assert';
import { readFile } from 'fs/promises';
import vm from 'vm';

import describeError from '../../scbl-lib/utils/describe-error.js';
import logText from '../../scbl-lib/utils/log-text.js';
import { findMismatched } from '../src/reputation-points.js';

// Check the reputation check without a database: when it is due, from the setting,
// IMPORTER_REPUTATION_CHECK_HOURS, and the ImporterState row it keeps, that it queues exactly the
// players whose stored reputation points are not what their bans give, in batches by ID, with their
// retries, at most 1,000 a run, and what it counts and logs. The database is a stand-in that keeps
// players, bans and the importer's state in memory and answers the statements the check sends as
// MySQL would, working out each player's points by the rule in reputation-points.js, whose test
// checks the statements themselves, and the production-scale run checks them on MySQL. Waits
// between attempts are skipped but recorded. Where the check stops, and that it checks the run lock
// before it writes, is checked in stop-points.js.

// Stand-ins for Sequelize's errors, with MySQL's error number, as Sequelize gives it.
class DatabaseError extends Error {
  constructor(message, errno) {
    super(message);
    this.name = 'SequelizeDatabaseError';
    this.original = { errno };
  }
}
class ForeignKeyConstraintError extends DatabaseError {}
class ValidationError extends Error {}
const deadlock = () =>
  new DatabaseError('Deadlock found when trying to get lock; try restarting transaction', 1213);
const syntaxError = () => new DatabaseError('You have an error in your SQL syntax', 1064);

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.parse('2026-10-23T12:00:00.000Z');

// The database: players by ID, their bans, the importer's state by name, and the time it takes as
// NOW(). A player is { reputationPoints, lastRefreshedReputationPoints,
// lastRefreshedReputationRank, lastRefreshedExport, lastRefreshedInfo }, and a ban { banList,
// steamUser, expires }.
const players = new Map();
let bans = [];
const state = new Map();
let databaseNow = START;
// What the database was sent, in order, and the errors each kind of statement fails with, one each
// time it is sent.
const statements = [];
const failures = new Map();
const delays = [];
const logs = [];

const COUNT_CHECKED =
  'SELECT COUNT(*) AS checked FROM SteamUsers WHERE lastRefreshedReputationPoints IS NOT NULL';
const QUEUE_RECALCULATION =
  'UPDATE SteamUsers SET lastRefreshedExport = NULL, lastRefreshedReputationPoints = NULL, lastRefreshedReputationRank = NULL WHERE id IN (?)';

// A player's points by the rule: on each ban list, 3 if any of their bans there is active, as it
// has no expiry or its expiry is now or later, and 1 for each of their bans there that is not,
// leaving out the bans of the paused lists, whose IDs are in excluded.
function pointsByRule(steamUser, excluded = []) {
  const lists = new Map();
  for (const ban of bans.filter(
    (ban) => ban.steamUser === steamUser && !excluded.includes(ban.banList)
  )) {
    const list = lists.get(ban.banList) ?? { active: 0, expired: 0 };
    if (ban.expires === null || ban.expires >= databaseNow) list.active++;
    else list.expired++;
    lists.set(ban.banList, list);
  }
  return [...lists.values()].reduce(
    (total, { active, expired }) => total + (active > 0 ? 3 : 0) + expired,
    0
  );
}

const fail = (kind, ...errors) => failures.set(kind, errors);
function send(kind, details) {
  statements.push(details === undefined ? [kind] : [kind, details]);
  const error = failures.get(kind)?.shift();
  if (error) throw error;
}

const QueryTypes = { SELECT: 'SELECT' };
const sequelize = {
  async query(sql, { type, replacements } = {}) {
    await new Promise(setImmediate);
    if (sql === COUNT_CHECKED) {
      assert.strictEqual(type, QueryTypes.SELECT);
      send('count');
      const checked = [...players.values()].filter(
        (player) => player.lastRefreshedReputationPoints !== null
      ).length;
      return [{ checked }];
    }
    // The statement leaves out the bans of the lists paused as the run read them, as the
    // statement for them has them, and the find is recorded with them when there are any.
    const excluded = ids(pausedRows);
    if (sql === findMismatched(excluded)) {
      assert.strictEqual(type, QueryTypes.SELECT);
      if (excluded.length === 0) send('find');
      else send('find', excluded);
      // MySQL gives a SUM as a DECIMAL, which mysql2 gives as text.
      return [...players.entries()]
        .filter(([, player]) => player.lastRefreshedReputationPoints !== null)
        .map(([id, { reputationPoints }]) => ({
          id,
          reputationPoints,
          points: pointsByRule(id, excluded)
        }))
        .filter(({ reputationPoints, points }) => reputationPoints !== points)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map(({ id, reputationPoints, points }) => ({
          id,
          reputationPoints,
          points: String(points)
        }));
    }
    if (sql === QUEUE_RECALCULATION) {
      const ids = [...replacements[0]];
      send('queue', ids);
      for (const id of ids)
        if (players.has(id))
          Object.assign(players.get(id), {
            lastRefreshedExport: null,
            lastRefreshedReputationPoints: null,
            lastRefreshedReputationRank: null
          });
      return [{ affectedRows: ids.length }, { affectedRows: ids.length }];
    }
    throw new Error(`Unexpected statement: ${sql}`);
  }
};
const ImporterState = {
  async findByPk(name) {
    send('read state', name);
    return state.has(name) ? { name, value: structuredClone(state.get(name)) } : null;
  },
  async upsert({ name, value }) {
    send('save state', name);
    state.set(name, JSON.parse(JSON.stringify(value)));
  }
};

// The paused ban lists' rows, as the check's run reads them (see paused-lists.js), which tests set.
let pausedRows = [];
const ids = (rows) => rows.map(({ banList }) => banList).sort((a, b) => a - b);

const stubs = {
  'scbl-lib/db': { sequelize },
  'scbl-lib/db/importer-models': { ImporterState },
  'scbl-lib/db/sequelize': {
    ForeignKeyConstraintError,
    isDatabaseUnavailable: () => false,
    QueryTypes,
    ValidationError
  },
  'scbl-lib/utils': {
    describeError,
    logText,
    Logger: {
      verbose: (module, level, message) => logs.push({ module, level, message }),
      important: (module, message) => logs.push({ module, level: 1, message, important: true })
    }
  }
};

// The paused lists as a run sees them, read afresh for each check, as each case here is a run of
// its own, though several start at the same time. That a run reads them once is checked in
// paused-lists.js.
const PAUSED = new URL('../src/paused-lists.js', import.meta.url).href;
stubs[PAUSED] = {
  default: async () => ({
    rows: structuredClone(pausedRows),
    suspended: ids(pausedRows.filter(({ resumedAt }) => resumedAt === null)),
    excluded: ids(pausedRows)
  })
};

// Load the check once, with the real modules of the importer it imports, apply-list.js,
// reputation-points.js and run-control.js, a stand-in for paused-lists.js, the real
// excluded-ban-lists.js of scbl-lib, and the stand-ins above for other packages, in a context whose
// waits are skipped and recorded.
const context = vm.createContext({
  process: { env: {} },
  setTimeout: (callback, ms) => {
    delays.push(ms);
    setImmediate(callback);
  }
});
const loaded = new Map();
const REAL = {
  'scbl-lib/db/excluded-ban-lists': new URL(
    '../../scbl-lib/db/excluded-ban-lists.js',
    import.meta.url
  ).href,
  // What the real apply-list.js imports.
  'scbl-lib/player-ids': new URL('../../scbl-lib/player-ids.js', import.meta.url).href
};
function moduleFor(specifier, referencingModule) {
  const key = specifier.startsWith('.')
    ? new URL(specifier, referencingModule.identifier).href
    : (REAL[specifier] ?? specifier);
  const real =
    !Object.hasOwn(stubs, key) && (specifier.startsWith('.') || Object.hasOwn(REAL, specifier));
  if (!loaded.has(key))
    loaded.set(
      key,
      real
        ? readFile(new URL(key), 'utf8').then(
            (source) => new vm.SourceTextModule(source, { context, identifier: key })
          )
        : Promise.resolve().then(() => {
            const exports = stubs[key];
            assert.ok(exports, `Unexpected dependency: ${specifier}`);
            return new vm.SyntheticModule(
              Object.keys(exports),
              function () {
                for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
              },
              { context }
            );
          })
    );
  return loaded.get(key);
}
const check = await moduleFor('../src/reputation-check.js', { identifier: import.meta.url });
await check.link(moduleFor);
await check.evaluate();
const {
  checkReputationPoints,
  DEFAULT_HOURS,
  dueAt,
  MAX_HOURS,
  MAX_QUEUED,
  readCheckHours,
  STATE_ROW
} = check.namespace;
const control = (await moduleFor('../src/run-control.js', { identifier: import.meta.url }))
  .namespace;
// The run holds its locks, which the check makes sure of before it writes.
control.setRunLock({ isHeld: async () => true });

const steamID = (n) => `7656119800${String(n).padStart(7, '0')}`;

// A player, with their stored points, recalculated at the time given, or queued with null.
const player = (reputationPoints, refreshed = START - 3 * DAY) => ({
  reputationPoints,
  lastRefreshedReputationPoints: refreshed,
  lastRefreshedReputationRank: refreshed,
  lastRefreshedExport: refreshed,
  lastRefreshedInfo: refreshed
});

function reset() {
  players.clear();
  bans = [];
  pausedRows = [];
  state.clear();
  databaseNow = START;
  statements.length = 0;
  failures.clear();
  delays.length = 0;
  logs.length = 0;
}

// Run the check as a run that started at startedAt, with the setting given, and resolve with its
// counts, as the run record keeps them.
async function run({ hours, startedAt = START, cadenceSeconds = 600, batchSize, maxQueued } = {}) {
  const counts = {};
  await checkReputationPoints(counts, { hours, startedAt, cadenceSeconds, batchSize, maxQueued });
  return { ...counts };
}
// Recalculate the players queued, as the steps after the check do in the same run: their points are
// what their bans give, and they are no longer queued.
function recalculate() {
  for (const [id, player] of players)
    if (player.lastRefreshedReputationPoints === null)
      Object.assign(player, {
        reputationPoints: pointsByRule(id, ids(pausedRows)),
        lastRefreshedReputationPoints: databaseNow,
        lastRefreshedReputationRank: databaseNow,
        lastRefreshedExport: databaseNow
      });
}
const queued = () => statements.filter(([kind]) => kind === 'queue').map(([, ids]) => ids);
const lines = (level) =>
  logs.filter((line) => line.level === level && line.module === 'Reputation');
const queuedFlags = (id) => {
  const { lastRefreshedReputationPoints, lastRefreshedReputationRank, lastRefreshedExport } =
    players.get(id);
  return [lastRefreshedReputationPoints, lastRefreshedReputationRank, lastRefreshedExport];
};

// The players of a production-like case, by ID:
// 1 has 9 points but bans on two lists only, as a third list was deleted by hand: 6 by their bans;
// 2 has 6 points and bans on two lists, as it should;
// 3 has 4 points and no bans left at all;
// 4 has no points and no bans;
// 5 is queued for a recalculation already, e.g. as the import just saved a ban of theirs, so their
//   points are not compared, though they differ;
// 6 has NULL points and an active ban: 3 by their bans;
// 7 has 5 points: an active ban and two expired ones on one list, as it should;
// 8 has 3 points, but their only ban's expiry passed without them being queued: 1 by their bans;
// 9 has 3 points and a ban that expires now, which is still active.
function seed() {
  players.set(steamID(1), player(9));
  bans.push(
    { banList: 1, steamUser: steamID(1), expires: null },
    { banList: 2, steamUser: steamID(1), expires: START + DAY }
  );
  players.set(steamID(2), player(6));
  bans.push(
    { banList: 1, steamUser: steamID(2), expires: null },
    { banList: 3, steamUser: steamID(2), expires: null }
  );
  players.set(steamID(3), player(4));
  players.set(steamID(4), player(0));
  players.set(steamID(5), player(3, null));
  players.set(steamID(6), player(null));
  bans.push({ banList: 2, steamUser: steamID(6), expires: null });
  players.set(steamID(7), player(5));
  bans.push(
    { banList: 1, steamUser: steamID(7), expires: null },
    { banList: 1, steamUser: steamID(7), expires: START - 40 * DAY },
    { banList: 1, steamUser: steamID(7), expires: START - 400 * DAY }
  );
  players.set(steamID(8), player(3));
  bans.push({ banList: 3, steamUser: steamID(8), expires: START - HOUR });
  players.set(steamID(9), player(3));
  bans.push({ banList: 3, steamUser: steamID(9), expires: START });
}
const MISMATCHED = [steamID(1), steamID(3), steamID(6), steamID(8)];

// The first check, with no row yet, as after the version with the check is deployed, runs at once.
// It compares every player not queued already, and queues exactly those whose points are not what
// their bans give, with no bans counting as none, and NULL points as not matching: their
// reputation points, rank and export bans are recalculated, but not their Steam profile. Nobody
// else is changed, and the player queued already stays as they were. It saves when the run
// started, and what it found, posts how many it queued with examples and what that means, and
// prints what it did.
{
  reset();
  seed();
  const before = structuredClone(Object.fromEntries(players));
  const counts = await run();
  assert.deepStrictEqual(counts, { ran: true, checked: 8, mismatched: 4, queued: 4, left: 0 });
  assert.deepStrictEqual(statements, [
    ['read state', STATE_ROW],
    ['count'],
    ['find'],
    ['queue', MISMATCHED],
    ['save state', STATE_ROW]
  ]);
  for (const [id, was] of Object.entries(before)) {
    const now = players.get(id);
    if (MISMATCHED.includes(id)) {
      assert.deepStrictEqual(queuedFlags(id), [null, null, null], id);
      assert.strictEqual(now.lastRefreshedInfo, was.lastRefreshedInfo, id);
      assert.strictEqual(now.reputationPoints, was.reputationPoints, id);
    } else assert.deepStrictEqual(now, was, id);
  }
  const saved = state.get(STATE_ROW);
  assert.deepStrictEqual(
    { ...saved, checkedAt: null },
    {
      startedAt: '2026-10-23T12:00:00.000Z',
      checkedAt: null,
      checked: 8,
      queued: 4,
      excludedBanLists: [],
      pending: false
    }
  );
  assert.ok(Date.parse(saved.checkedAt) >= START);
  assert.strictEqual(STATE_ROW, 'reputationCheck');

  assert.deepStrictEqual(
    lines(1).map(({ message }) => message),
    [
      `Queued 4 players for a recalculation, as their reputation points did not match their bans: ${steamID(1)} (9 points, 6 by their bans), ${steamID(3)} (4 points, 0 by their bans), ${steamID(6)} (no points, 3 by their bans), ${steamID(8)} (3 points, 1 by their bans). This means bans were removed, or changed, without queueing their players, e.g. as a ban list was deleted by hand rather than with /banlist remove.`
    ]
  );
  assert.ok(lines(1).every(({ important }) => !important));
  assert.match(
    lines(2).at(-1).message,
    /^Checked the reputation points of 8 players against their bans, and queued the 4 whose points did not match for a recalculation\. Took \d+\.\d\ds$/
  );
  // No retries were needed.
  assert.deepStrictEqual(delays, []);
}

// A check that finds every player's points matching their bans queues nobody and posts nothing, but
// saves that it ran, so the next run is not due one.
{
  reset();
  players.set(steamID(1), player(3));
  bans.push({ banList: 1, steamUser: steamID(1), expires: null });
  players.set(steamID(2), player(0));
  const counts = await run();
  assert.deepStrictEqual(counts, { ran: true, checked: 2, mismatched: 0, queued: 0, left: 0 });
  assert.deepStrictEqual(statements, [
    ['read state', STATE_ROW],
    ['count'],
    ['find'],
    ['save state', STATE_ROW]
  ]);
  assert.deepStrictEqual(lines(1), []);
  assert.match(
    lines(2).at(-1).message,
    /^Checked the reputation points of 2 players against their bans, and all matched\. Took /
  );
  assert.deepStrictEqual(await run({ startedAt: START + 10 * MINUTE }), {
    ran: false,
    dueAt: '2026-10-24T11:59:00.000Z'
  });
}

// Players are queued in batches of the batch size, each one statement, by ID, in order. The line
// names the first 5 of them, with how many more there were.
{
  reset();
  for (let n = 1; n <= 12; n++) players.set(steamID(n), player(n));
  const counts = await run({ batchSize: 5 });
  assert.deepStrictEqual(counts, { ran: true, checked: 12, mismatched: 12, queued: 12, left: 0 });
  const ids = Array.from({ length: 12 }, (_, index) => steamID(index + 1));
  assert.deepStrictEqual(queued(), [ids.slice(0, 5), ids.slice(5, 10), ids.slice(10)]);
  const [line] = lines(1);
  assert.ok(
    line.message.startsWith(
      `Queued 12 players for a recalculation, as their reputation points did not match their bans: ${steamID(1)} (1 point, 0 by their bans), ${steamID(2)} (2 points, 0 by their bans), ${steamID(3)} (3 points, 0 by their bans), ${steamID(4)} (4 points, 0 by their bans), ${steamID(5)} (5 points, 0 by their bans) and 7 more. This means bans were removed`
    ),
    line.message
  );
  // By default, a batch is 500 players, as the import's are.
  reset();
  for (let n = 1; n <= 1201; n++) players.set(steamID(n), player(3));
  await run({ maxQueued: Infinity });
  assert.deepStrictEqual(
    queued().map((batch) => batch.length),
    [500, 500, 201]
  );
}

// A batch that ends in a deadlock, e.g. with the bot's /banlist remove queueing the same players,
// or a lock wait timeout, is sent again as a whole 5 seconds later, and each player is queued once.
// A failure that would only fail again fails the step, after it posts the players it did queue,
// and it saves no row, so the next run checks again.
{
  reset();
  for (let n = 1; n <= 4; n++) players.set(steamID(n), player(3));
  fail('queue', deadlock(), new DatabaseError('Lock wait timeout exceeded', 1205));
  assert.deepStrictEqual(await run({ batchSize: 2 }), {
    ran: true,
    checked: 4,
    mismatched: 4,
    queued: 4,
    left: 0
  });
  assert.deepStrictEqual(queued(), [
    [steamID(1), steamID(2)],
    [steamID(1), steamID(2)],
    [steamID(1), steamID(2)],
    [steamID(3), steamID(4)]
  ]);
  assert.deepStrictEqual(delays, [5000, 5000]);
  assert.ok(state.has(STATE_ROW));

  reset();
  for (let n = 1; n <= 4; n++) players.set(steamID(n), player(3));
  failures.set('queue', [undefined, syntaxError()]);
  const counts = {};
  await assert.rejects(
    checkReputationPoints(counts, { startedAt: START, batchSize: 2 }),
    /error in your SQL syntax/
  );
  assert.deepStrictEqual(
    { ...counts },
    { ran: true, checked: 4, mismatched: 4, queued: 2, left: 2 }
  );
  assert.ok(!state.has(STATE_ROW));
  assert.deepStrictEqual(
    lines(1).map(({ message }) => message.match(/^Queued \d+ players?|The check stopped.*$/g)),
    [
      [
        'Queued 2 players',
        'The check stopped before it queued the other 2, which are left for the next runs, as the check is due again until none are left.'
      ]
    ]
  );
  // The next run checks again, and queues the others, as the first two are queued already.
  assert.deepStrictEqual(await run({ startedAt: START + MINUTE }), {
    ran: true,
    checked: 2,
    mismatched: 2,
    queued: 2,
    left: 0
  });
  assert.deepStrictEqual(queued().at(-1), [steamID(3), steamID(4)]);

  // A check that cannot read the players, e.g. as the database is gone, counts nothing, rather
  // than that every player matched, and fails the step.
  reset();
  seed();
  fail('find', syntaxError());
  const failed = {};
  await assert.rejects(checkReputationPoints(failed, { startedAt: START }), /SQL syntax/);
  assert.deepStrictEqual({ ...failed }, {});
  assert.deepStrictEqual(queued(), []);
  assert.ok(!state.has(STATE_ROW));
}

// A run's check queues at most 1,000 players, the first by ID, so the recalculation after it, which
// locks every player until it ends, stays short, e.g. after a large ban list was deleted by hand,
// or on the first check after a deploy. It counts the others as left, says so in its line, and
// saves no row, so the next run checks again, and queues the next ones, once the steps after the
// check have recalculated the first. Once it has queued them all, it saves its row, and the next
// run is not due it.
{
  reset();
  for (let n = 1; n <= 8; n++) players.set(steamID(n), player(n + 10));
  players.set(steamID(9), player(0));
  const ids = Array.from({ length: 8 }, (_, index) => steamID(index + 1));
  const counts = await run({ batchSize: 2, maxQueued: 3 });
  assert.deepStrictEqual(counts, { ran: true, checked: 9, mismatched: 8, queued: 3, left: 5 });
  assert.deepStrictEqual(queued(), [ids.slice(0, 2), ids.slice(2, 3)]);
  assert.deepStrictEqual(
    ids.map((id) => queuedFlags(id)[0]),
    [null, null, null, ...Array(5).fill(START - 3 * DAY)]
  );
  assert.ok(!state.has(STATE_ROW));
  assert.ok(!statements.some(([kind]) => kind === 'save state'));
  assert.deepStrictEqual(
    lines(1).map(({ message }) => message),
    [
      `Queued 3 players for a recalculation, as their reputation points did not match their bans: ${steamID(1)} (11 points, 0 by their bans), ${steamID(2)} (12 points, 0 by their bans), ${steamID(3)} (13 points, 0 by their bans). This means bans were removed, or changed, without queueing their players, e.g. as a ban list was deleted by hand rather than with /banlist remove. It queues at most 3 players a run, so the recalculation after it stays short: the other 5 are left for the next runs, as the check is due again until none are left.`
    ]
  );
  assert.match(
    lines(2).at(-1).message,
    /^Checked the reputation points of 9 players against their bans, and queued 3 of the 8 whose points did not match for a recalculation, as many as it queues a run\. The other 5 are left for the next runs\. Took \d+\.\d\ds$/
  );

  // The next cycle checks again, and queues the next 3, as the first are recalculated, and the one
  // after it the last 2, which saves the row.
  recalculate();
  logs.length = 0;
  assert.deepStrictEqual(
    await run({ startedAt: START + 10 * MINUTE, batchSize: 2, maxQueued: 3 }),
    {
      ran: true,
      checked: 9,
      mismatched: 5,
      queued: 3,
      left: 2
    }
  );
  assert.deepStrictEqual(queued().at(-1), ids.slice(5, 6));
  assert.ok(!state.has(STATE_ROW));
  recalculate();
  assert.deepStrictEqual(
    await run({ startedAt: START + 20 * MINUTE, batchSize: 2, maxQueued: 3 }),
    {
      ran: true,
      checked: 9,
      mismatched: 2,
      queued: 2,
      left: 0
    }
  );
  assert.deepStrictEqual(queued().at(-1), ids.slice(6));
  assert.strictEqual(state.get(STATE_ROW).startedAt, new Date(START + 20 * MINUTE).toISOString());
  assert.deepStrictEqual(
    lines(1).map(({ message }) => message.match(/ It queues at most.*$/)?.[0] ?? null),
    [
      ' It queues at most 3 players a run, so the recalculation after it stays short: the other 2 are left for the next runs, as the check is due again until none are left.',
      null
    ]
  );
  recalculate();
  assert.deepStrictEqual(await run({ startedAt: START + 30 * MINUTE, maxQueued: 3 }), {
    ran: false,
    dueAt: new Date(START + 20 * MINUTE + DAY - MINUTE).toISOString()
  });
  assert.ok(
    [...players.keys()].every((id) => players.get(id).reputationPoints === pointsByRule(id))
  );

  // By default, a run queues at most 1,000, in batches of 500.
  reset();
  for (let n = 1; n <= 2501; n++) players.set(steamID(n), player(3));
  assert.deepStrictEqual(await run(), {
    ran: true,
    checked: 2501,
    mismatched: 2501,
    queued: 1000,
    left: 1501
  });
  assert.deepStrictEqual(
    queued().map((batch) => batch.length),
    [500, 500]
  );
  assert.strictEqual(MAX_QUEUED, 1000);
  assert.match(
    lines(1)[0].message,
    / It queues at most 1,000 players a run, .* the other 1,501 are left /
  );
  assert.ok(!state.has(STATE_ROW));

  // A run asked to stop part-way says so, rather than that it queued as many as it may.
  reset();
  for (let n = 1; n <= 8; n++) players.set(steamID(n), player(3));
  failures.set('queue', [undefined, syntaxError()]);
  const stopped = {};
  await assert.rejects(
    checkReputationPoints(stopped, { startedAt: START, batchSize: 2, maxQueued: 6 }),
    /SQL syntax/
  );
  assert.deepStrictEqual(
    { ...stopped },
    { ran: true, checked: 8, mismatched: 8, queued: 2, left: 6 }
  );
  assert.match(
    lines(1)[0].message,
    / The check stopped before it queued the other 6, which are left for the next runs, as the check is due again until none are left\.$/
  );
}

// The line shows each player's ID as written, on one line: players saved before SteamIDs were
// checked can have other IDs, e.g. the address of a Steam profile named by its player, and an ID's
// Markdown, or a line break in it, must not change the line.
{
  reset();
  const vanity = 'https://steamcommunity.com/id/__cool_guy__/';
  const odd = 'x*y*\n[Core][1] Fake line ||spoiler||';
  players.set(vanity, player(3));
  players.set(odd, player(6));
  bans.push({ banList: 1, steamUser: odd, expires: null });
  assert.deepStrictEqual(await run(), { ran: true, checked: 2, mismatched: 2, queued: 2, left: 0 });
  assert.deepStrictEqual(queued(), [[vanity, odd]]);
  const [{ message }] = lines(1);
  assert.ok(!message.includes('\n'), message);
  assert.ok(
    message.startsWith(
      'Queued 2 players for a recalculation, as their reputation points did not match their bans: https://steamcommunity.com/id/\\_\\_cool\\_guy\\_\\_/ (3 points, 0 by their bans), x\\*y\\* \\[Core\\]\\[1\\] Fake line \\|\\|spoiler\\|\\| (6 points, 3 by their bans). This means'
    ),
    message
  );
}

// The check is due once every IMPORTER_REPUTATION_CHECK_HOURS, 24 by default, from the start of the
// run that last checked: a run that starts sooner skips it, saying when it is next due, and sends
// nothing to the database but the read of the row. Runs start a little before or after their time,
// so a run is due it from 5 minutes before then, or a tenth of the cadence if that is less.
{
  reset();
  seed();
  await run();
  const checkedOnce = statements.length;
  for (const [startedAt, cadenceSeconds, due] of [
    [START + 10 * MINUTE, 600, false],
    [START + 23 * HOUR, 600, false],
    // A cycle every 10 minutes: a minute of leeway.
    [START + DAY - MINUTE - 1, 600, false],
    [START + DAY - MINUTE, 600, true],
    // Runs every 6 hours: 5 minutes of leeway.
    [START + DAY - 5 * MINUTE - 1, 21600, false],
    [START + DAY - 5 * MINUTE, 21600, true],
    [START + DAY, 21600, true],
    [START + 3 * DAY, 21600, true]
  ]) {
    statements.length = 0;
    state.set(STATE_ROW, { ...state.get(STATE_ROW), startedAt: new Date(START).toISOString() });
    const counts = await run({ startedAt, cadenceSeconds });
    assert.strictEqual(counts.ran, due, `${(startedAt - START) / MINUTE} minutes`);
    if (due) assert.strictEqual(state.get(STATE_ROW).startedAt, new Date(startedAt).toISOString());
    else {
      const leeway = Math.min(5 * MINUTE, (cadenceSeconds * SECOND) / 10);
      assert.deepStrictEqual(counts, {
        ran: false,
        dueAt: new Date(START + DAY - leeway).toISOString()
      });
      assert.deepStrictEqual(statements, [['read state', STATE_ROW]]);
      assert.strictEqual(
        lines(2).at(-1).message,
        `Skipped the reputation check, as it is not due until ${counts.dueAt}: it runs every 24 hours (IMPORTER_REPUTATION_CHECK_HOURS).`
      );
    }
  }
  assert.ok(checkedOnce > 1);
  assert.strictEqual(DEFAULT_HOURS, 24);
}

// So runs every 6 hours check every 24 hours, the 4th run after the one that last checked, though
// each starts a few seconds early or late, and cycles every 10 minutes check every 144 cycles. A
// check due more often than runs start is due on every run.
for (const [cadenceSeconds, hours, runs, jitter, expected] of [
  [21600, undefined, 13, [0, 3, -2, 1, -4, 2, -3, 0, -5, 4, 1, -1, -3], [0, 4, 8, 12]],
  [600, undefined, 300, [0], [0, 144, 288]],
  [21600, '1', 4, [0, -2, 3, -1], [0, 1, 2, 3]],
  [3600, '12', 49, [0, 2, -3], [0, 12, 24, 36, 48]]
]) {
  reset();
  const checked = [];
  for (let k = 0; k < runs; k++) {
    const startedAt = START + k * cadenceSeconds * SECOND + jitter[k % jitter.length] * SECOND;
    if ((await run({ hours, startedAt, cadenceSeconds })).ran) checked.push(k);
  }
  assert.deepStrictEqual(checked, expected, `every ${cadenceSeconds}s, ${hours ?? 24} hours`);
}

// A row that cannot be read as when a run checked, or one whose time is later than the run's
// start, which no earlier run can have, e.g. one changed by hand, makes the check due at once.
for (const value of [
  { startedAt: 'yesterday' },
  { startedAt: null },
  'not an object',
  { startedAt: new Date(START + HOUR).toISOString() }
]) {
  reset();
  seed();
  state.set(STATE_ROW, value);
  assert.strictEqual((await run()).ran, true, JSON.stringify(value));
}

// IMPORTER_REPUTATION_CHECK_HOURS is a whole number of hours, with spaces or one pair of quotes
// around it, from 0, which turns the check off, to a year. Not set, it is 24. An invalid value is
// taken as 24, with a warning, which is posted the first time and only printed in the console after
// that, as the importer service runs the check every cycle with the same setting.
for (const [value, hours, warning] of [
  [undefined, 24, false],
  ['', 24, false],
  ['  ', 24, false],
  ['12', 12, false],
  [' 48 ', 48, false],
  ['"6"', 6, false],
  ["'72'", 72, false],
  ['0', 0, false],
  ['0024', 24, false],
  [String(MAX_HOURS), MAX_HOURS, false],
  [String(MAX_HOURS + 1), 24, true],
  ['-1', 24, true],
  ['1.5', 24, true],
  ['abc', 24, true],
  ['24 # daily', 24, true]
]) {
  const setting = readCheckHours(value);
  assert.strictEqual(setting.hours, hours, `${JSON.stringify(value)}`);
  assert.strictEqual(Boolean(setting.warning), warning, `${JSON.stringify(value)}`);
  if (warning)
    assert.strictEqual(
      setting.warning,
      `Warning: IMPORTER_REPUTATION_CHECK_HOURS must be a whole number from 0 to 8760, not "${value}", so the reputation check runs every 24 hours.`
    );
}
assert.strictEqual(MAX_HOURS, 8760);
{
  reset();
  seed();
  assert.strictEqual((await run({ hours: 'daily' })).ran, true);
  assert.strictEqual((await run({ hours: 'daily', startedAt: START + HOUR })).ran, false);
  const warnings = logs.filter(({ message }) => message.startsWith('Warning:'));
  assert.deepStrictEqual(
    warnings.map(({ level, important }) => [level, Boolean(important)]),
    [
      [1, true],
      [2, false]
    ]
  );
  assert.match(warnings[0].message, /not "daily", so the reputation check runs every 24 hours\.$/);
  // Another invalid value is posted too.
  await run({ hours: 'weekly', startedAt: START + 2 * HOUR });
  assert.strictEqual(logs.filter(({ important }) => important).length, 2);
}

// With 0 the check is off: it reads its row, to tell whether paused lists changed since it last
// checked (see below), but writes nothing, and says so in its counts, which the run's status
// leaves it out for. It runs again at once once the setting is taken off.
for (const value of ['0', ' "0" ']) {
  reset();
  seed();
  assert.deepStrictEqual(await run({ hours: value }), { ran: false, off: true });
  assert.deepStrictEqual(statements, [['read state', STATE_ROW]]);
  assert.deepStrictEqual(lines(1), []);
  assert.strictEqual(
    lines(2).at(-1).message,
    'Skipped the reputation check, as IMPORTER_REPUTATION_CHECK_HOURS is 0, which turns it off.'
  );
  assert.strictEqual((await run({ startedAt: START + MINUTE })).ran, true);
}

// Paused ban lists. Players whose stored points match their bans, and a row from a check at START,
// as the version before lists could be paused saved it, without excludedBanLists or pending, which
// count as none paused and none left. 11 has bans on lists 1 and 2, 12 an active ban and 13 an
// expired one on list 2 only, and 14 a ban on list 1 only.
function seedPaused() {
  players.set(steamID(11), player(6));
  bans.push(
    { banList: 1, steamUser: steamID(11), expires: null },
    { banList: 2, steamUser: steamID(11), expires: null }
  );
  players.set(steamID(12), player(3));
  bans.push({ banList: 2, steamUser: steamID(12), expires: null });
  players.set(steamID(13), player(1));
  bans.push({ banList: 2, steamUser: steamID(13), expires: START - DAY });
  players.set(steamID(14), player(3));
  bans.push({ banList: 1, steamUser: steamID(14), expires: null });
  const at = new Date(START).toISOString();
  state.set(STATE_ROW, { startedAt: at, checkedAt: at, checked: 4, queued: 0 });
}
const ON_LIST_2 = [steamID(11), steamID(12), steamID(13)];
const matching = () =>
  [...players].every(
    ([id, { reputationPoints }]) => reputationPoints === pointsByRule(id, ids(pausedRows))
  );

// An old row with nothing paused is not due before its time, as before.
reset();
seedPaused();
assert.deepStrictEqual(await run({ startedAt: START + 10 * MINUTE }), {
  ran: false,
  dueAt: '2026-10-24T11:59:00.000Z'
});

// Once a list is paused, the next run is due the check, whenever it is next due by time: its bans
// count for nothing, so it finds and queues exactly the players with bans on it, whose points the
// recalculation then works out without them, and posts why. It saves the lists it left out, and
// the next run is due it by time only. While the list is resuming, it is still left out, so
// nothing changes. Once it counts again, the next run settles the same players back.
{
  reset();
  seedPaused();
  pausedRows = [{ banList: 2, resumedAt: null }];
  const counts = await run({ startedAt: START + 10 * MINUTE });
  assert.deepStrictEqual(counts, { ran: true, checked: 4, mismatched: 3, queued: 3, left: 0 });
  assert.deepStrictEqual(statements, [
    ['read state', STATE_ROW],
    ['count'],
    ['find', [2]],
    ['queue', ON_LIST_2],
    ['save state', STATE_ROW]
  ]);
  assert.deepStrictEqual(
    { ...state.get(STATE_ROW), checkedAt: null },
    {
      startedAt: new Date(START + 10 * MINUTE).toISOString(),
      checkedAt: null,
      checked: 4,
      queued: 3,
      excludedBanLists: [2],
      pending: false
    }
  );
  assert.deepStrictEqual(
    lines(1).map(({ message }) => message),
    [
      `Queued 3 players for a recalculation, as their reputation points did not match their bans: ${steamID(11)} (6 points, 3 by their bans), ${steamID(12)} (3 points, 0 by their bans), ${steamID(13)} (1 point, 0 by their bans). Ban list 2 was paused since the last check: a paused ban list's bans count for nothing.`
    ]
  );
  recalculate();
  assert.ok(matching());
  assert.deepStrictEqual(
    [steamID(11), steamID(12), steamID(13), steamID(14)].map(
      (id) => players.get(id).reputationPoints
    ),
    [3, 0, 0, 3]
  );

  statements.length = 0;
  assert.strictEqual((await run({ startedAt: START + 20 * MINUTE })).ran, false);
  pausedRows = [{ banList: 2, resumedAt: new Date(START + 25 * MINUTE) }];
  assert.strictEqual((await run({ startedAt: START + 30 * MINUTE })).ran, false);
  assert.deepStrictEqual(statements, [
    ['read state', STATE_ROW],
    ['read state', STATE_ROW]
  ]);

  pausedRows = [];
  logs.length = 0;
  assert.deepStrictEqual(await run({ startedAt: START + 40 * MINUTE }), {
    ran: true,
    checked: 4,
    mismatched: 3,
    queued: 3,
    left: 0
  });
  assert.match(lines(1)[0].message, /\. Ban list 2 is no longer paused since the last check: /);
  assert.deepStrictEqual(state.get(STATE_ROW).excludedBanLists, []);
  recalculate();
  assert.ok(matching());
  assert.deepStrictEqual(
    [steamID(11), steamID(12), steamID(13)].map((id) => players.get(id).reputationPoints),
    [6, 3, 1]
  );
}

// A run's check queues at most maxQueued players for a pause too. While players are left, its row
// names the lists the players it queued are recalculated without, that players are left, and which
// lists changed, with the time of the check before, so every later run checks again until none are
// left, though none is due by time, and says that the list was paused, as the first did, not that
// bans were removed by hand. Once none are left, the row is as any other.
// The reason each run's line gives, after the players it names, and its first line's.
const reason = () => lines(1).map(({ message }) => message.split(' by their bans). ')[1]);
const checking = () => lines(2)[0].message;
const PAUSED_2 =
  "Ban list 2 was paused since the last check: a paused ban list's bans count for nothing.";
reset();
seedPaused();
pausedRows = [{ banList: 2, resumedAt: null }];
assert.deepStrictEqual(await run({ startedAt: START + 10 * MINUTE, maxQueued: 1 }), {
  ran: true,
  checked: 4,
  mismatched: 3,
  queued: 1,
  left: 2
});
assert.deepStrictEqual(state.get(STATE_ROW), {
  startedAt: new Date(START).toISOString(),
  checkedAt: new Date(START).toISOString(),
  checked: 4,
  queued: 0,
  excludedBanLists: [2],
  changedBanLists: [2],
  pending: true
});
assert.deepStrictEqual(reason(), [
  `${PAUSED_2} It queues at most 1 player a run, so the recalculation after it stays short: the other 2 are left for the next runs, as the check is due again until none are left.`
]);
recalculate();
statements.length = 0;
logs.length = 0;
assert.deepStrictEqual(await run({ startedAt: START + 20 * MINUTE, maxQueued: 1 }), {
  ran: true,
  checked: 4,
  mismatched: 2,
  queued: 1,
  left: 1
});
// The row already says so, so it is not saved again.
assert.deepStrictEqual(statements, [
  ['read state', STATE_ROW],
  ['count'],
  ['find', [2]],
  ['queue', [steamID(12)]]
]);
assert.deepStrictEqual(reason(), [
  `${PAUSED_2} It queues at most 1 player a run, so the recalculation after it stays short: the other 1 are left for the next runs, as the check is due again until none are left.`
]);
assert.strictEqual(
  checking(),
  "Checking players' reputation points against their bans, as ban list 2 was paused since the last check..."
);
recalculate();
logs.length = 0;
assert.strictEqual((await run({ startedAt: START + 30 * MINUTE, maxQueued: 1 })).queued, 1);
assert.deepStrictEqual(reason(), [PAUSED_2]);
assert.deepStrictEqual(
  { ...state.get(STATE_ROW), checkedAt: null },
  {
    startedAt: new Date(START + 30 * MINUTE).toISOString(),
    checkedAt: null,
    checked: 4,
    queued: 1,
    excludedBanLists: [2],
    pending: false
  }
);
recalculate();
assert.ok(matching());
assert.strictEqual((await run({ startedAt: START + 40 * MINUTE, maxQueued: 1 })).ran, false);

// Another list paused before all the players of the first were settled: the players left are those
// of either, so the run names both, and so does the next, with nothing changed since, from its row.
reset();
seedPaused();
pausedRows = [{ banList: 2, resumedAt: null }];
assert.strictEqual((await run({ startedAt: START + 10 * MINUTE, maxQueued: 1 })).queued, 1);
recalculate();
pausedRows = [
  { banList: 1, resumedAt: null },
  { banList: 2, resumedAt: null }
];
logs.length = 0;
assert.deepStrictEqual(await run({ startedAt: START + 20 * MINUTE, maxQueued: 1 }), {
  ran: true,
  checked: 4,
  mismatched: 4,
  queued: 1,
  left: 3
});
const PAUSED_1_AND_2 =
  "Ban lists 1 and 2 were paused since the last check: a paused ban list's bans count for nothing.";
assert.match(reason()[0], new RegExp(`^${PAUSED_1_AND_2} It queues `));
assert.deepStrictEqual(state.get(STATE_ROW).excludedBanLists, [1, 2]);
assert.deepStrictEqual(state.get(STATE_ROW).changedBanLists, [1, 2]);
recalculate();
logs.length = 0;
assert.strictEqual((await run({ startedAt: START + 30 * MINUTE, maxQueued: 1 })).queued, 1);
assert.match(reason()[0], new RegExp(`^${PAUSED_1_AND_2} It queues `));
assert.strictEqual(
  checking(),
  "Checking players' reputation points against their bans, as ban lists 1 and 2 were paused since the last check..."
);

// A row that the version before this one saved while players were left does not say which lists
// changed: the run cannot name them, but still says the paused lists changed, not that bans were
// removed by hand.
reset();
seedPaused();
pausedRows = [{ banList: 2, resumedAt: null }];
state.set(STATE_ROW, { ...state.get(STATE_ROW), excludedBanLists: [2], pending: true });
assert.deepStrictEqual(await run({ startedAt: START + 10 * MINUTE }), {
  ran: true,
  checked: 4,
  mismatched: 3,
  queued: 3,
  left: 0
});
assert.deepStrictEqual(reason(), [
  "The paused ban lists changed since the last check, and these players were left for this run: a paused ban list's bans count for nothing."
]);
assert.strictEqual(
  checking(),
  "Checking players' reputation points against their bans, as players found since the paused ban lists changed are left..."
);
assert.strictEqual(state.get(STATE_ROW).pending, false);
assert.ok(!('changedBanLists' in state.get(STATE_ROW)));

// A list resumed before all its players were settled. The players already recalculated without its
// bans are found again, as the row still names it, and nobody else is touched: without the row,
// they would keep the points of a pause that ended until the daily check.
reset();
seedPaused();
pausedRows = [{ banList: 2, resumedAt: null }];
assert.strictEqual((await run({ startedAt: START + 10 * MINUTE, maxQueued: 1 })).queued, 1);
recalculate();
assert.strictEqual(players.get(steamID(11)).reputationPoints, 3);
pausedRows = [];
statements.length = 0;
logs.length = 0;
assert.deepStrictEqual(await run({ startedAt: START + 20 * MINUTE, maxQueued: 1 }), {
  ran: true,
  checked: 4,
  mismatched: 1,
  queued: 1,
  left: 0
});
assert.deepStrictEqual(statements, [
  ['read state', STATE_ROW],
  ['count'],
  ['find'],
  ['queue', [steamID(11)]],
  ['save state', STATE_ROW]
]);
assert.deepStrictEqual(reason(), [
  "Ban list 2 is no longer paused since the last check: a paused ban list's bans count for nothing."
]);
assert.deepStrictEqual(state.get(STATE_ROW).excludedBanLists, []);
recalculate();
assert.ok(matching());

// A list paused and resumed again between two runs changed nobody's points, so the next run finds
// the lists it left out unchanged, and is not due.
reset();
seedPaused();
pausedRows = [{ banList: 2, resumedAt: null }];
pausedRows = [];
assert.strictEqual((await run({ startedAt: START + 10 * MINUTE })).ran, false);

// IMPORTER_REPUTATION_CHECK_HOURS=0 turns off only the daily check: paused lists are still settled,
// and with nothing to settle the check is off again.
{
  reset();
  seedPaused();
  pausedRows = [
    { banList: 2, resumedAt: null },
    { banList: 9, resumedAt: null }
  ];
  const counts = await run({ hours: '0', startedAt: START + 10 * MINUTE });
  assert.deepStrictEqual(counts, { ran: true, checked: 4, mismatched: 3, queued: 3, left: 0 });
  assert.match(lines(1)[0].message, /\. Ban lists 2 and 9 were paused since the last check: /);
  assert.deepStrictEqual(state.get(STATE_ROW).excludedBanLists, [2, 9]);
  recalculate();
  assert.deepStrictEqual(await run({ hours: '0', startedAt: START + 20 * MINUTE }), {
    ran: false,
    off: true
  });
}

// When it is due, a run with no last check is due at once, and one is next due the setting's hours
// after the last, less the leeway.
assert.strictEqual(dueAt({ last: null, hours: 24, cadenceSeconds: 600, startedAt: START }), START);
assert.strictEqual(
  dueAt({ last: START, hours: 24, cadenceSeconds: 21600, startedAt: START + HOUR }),
  START + DAY - 5 * MINUTE
);

console.log(
  'Reputation check checks passed: exactly the players whose points do not match their bans queued, in batches with their retries, at most 1,000 a run with the others left for the next runs, its schedule from the row it keeps, IMPORTER_REPUTATION_CHECK_HOURS, what it counts and posts, with IDs shown as written, and the players of paused lists settled, also when a pause ends before they all are.'
);
