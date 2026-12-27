import assert from 'assert';
import { createHash } from 'crypto';
import { readFile } from 'fs/promises';
import vm from 'vm';

// Check which players' export bans a run recalculates, and which it takes off the queue, without a
// database: every player when something changed that can change any player's export bans, and
// otherwise every player or only the queued ones, as IMPORTER_EXPORT_RECALCULATION says. And check
// that a run that recalculates every player finds those whose export bans changed though nothing
// had queued them, and no others. export-ban-manager.js is loaded with the real export-queue.js,
// export-inputs.js and run-control.js. A stand-in for the database answers their statements, each
// known by its whole text, from the tables below. The hourly check goes by the rule of the
// reputation check, whose real file is loaded too. export-ban-manager.js, the test, checks the
// writes to the export bans, and export-recalculation-mysql.js runs all of it on a real MySQL.

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const CLAIMED = '1000-01-01 00:00:00';

// The time, which only moves when a check moves it.
let clock;
// SteamUsers.lastRefreshedExport by player: null while queued, CLAIMED, 'before' or 'now'.
let refreshed;
// The export ban lists each player qualifies for, and the export bans there are, by ID.
let qualifies;
let exportBans;
// The rows the inputs are read from, and the paused ban lists.
let day;
let banLists;
let exportBanLists;
let configs;
let excluded;
// ImporterState, by name.
let state;
// What the step did, in order, and what it logged at level 1.
let events;
let posted;
// Whether the run still holds its locks.
let held;
// Called with a batch's players: once it was worked out which export bans they qualify for, once
// their export bans were read, and as its claims are about to be released.
let whenBansRead;
let whenExportBansRead;
let whenReleased;
// Called as the step looks up whether players whose export bans change were queued since it
// started, and before it adds export bans.
let whenQueueChecked;
let whenAdding;
let control;

const plain = (value) => JSON.parse(JSON.stringify(value));
const queuedNow = (id) => refreshed.get(id) === null || refreshed.get(id) === CLAIMED;
const queuedOf = (ids) => ids.filter((id) => refreshed.has(id) && queuedNow(id));
const QUEUED = `(lastRefreshedExport IS NULL OR lastRefreshedExport = '${CLAIMED}')`;

// The statements the modules send, whole, and what each does.
const STATEMENTS = {
  'SELECT CURDATE() AS day': () => [{ day }],
  'SELECT id FROM BanLists ORDER BY id': () => banLists.map((id) => ({ id })),
  'SELECT id, threshold, maxBanAge, updatedAt FROM ExportBanLists ORDER BY id': () =>
    plain(exportBanLists),
  'SELECT id, exportBanList, banList, activePoints, expiredPoints FROM ExportBanListConfigs ORDER BY id':
    () => plain(configs),
  [`SELECT id FROM SteamUsers WHERE ${QUEUED} ORDER BY id`]: () => {
    events.push('read the queue');
    return queuedOf([...refreshed.keys()].sort()).map((id) => ({ id }));
  },
  [`SELECT id FROM SteamUsers WHERE id IN (?) AND ${QUEUED}`]: (ids) => {
    assert.ok(ids.length > 0, 'an empty list was sent');
    whenQueueChecked();
    return queuedOf(ids).map((id) => ({ id }));
  },
  [`UPDATE SteamUsers SET lastRefreshedExport = '${CLAIMED}' WHERE id IN (?) AND ${QUEUED}`]: (
    ids
  ) => {
    assert.ok(ids.length > 0, 'an empty list was sent');
    events.push(`claim ${ids.join(' ')}`);
    for (const id of queuedOf(ids)) refreshed.set(id, CLAIMED);
  },
  [`UPDATE SteamUsers SET lastRefreshedExport = NOW() WHERE id IN (?) AND lastRefreshedExport = '${CLAIMED}'`]:
    (ids) => {
      assert.ok(ids.length > 0, 'an empty list was sent');
      events.push(`release ${ids.join(' ')}`);
      whenReleased(ids);
      for (const id of ids) if (refreshed.get(id) === CLAIMED) refreshed.set(id, 'now');
    }
};
const sequelize = {
  async query(sql, { type, replacements = [] } = {}) {
    const statement = STATEMENTS[sql];
    assert.ok(statement, `Unexpected statement: ${sql}`);
    assert.strictEqual(type, sql.startsWith('SELECT') ? 'SELECT' : undefined, sql);
    assert.strictEqual(sql.split('?').length - 1, replacements.length, sql);
    return statement(...replacements.map((value) => [...value]));
  }
};

const Op = {
  in: Symbol('in'),
  not: Symbol('not'),
  ne: Symbol('ne'),
  or: Symbol('or')
};
const packages = {
  'scbl-lib/db': { sequelize },
  'scbl-lib/db/export-membership': {
    SCORING_FIELDS: ['threshold', 'maxBanAge'],
    async membershipForPlayers(players, { excludedBanLists }) {
      assert.deepStrictEqual([...excludedBanLists], excluded.given);
      events.push(`recalculate ${players.join(' ')}`);
      const generated = [...players].flatMap((steamUser) =>
        (qualifies[steamUser] ?? []).map((list) => ({
          id: `${steamUser},${list}`,
          status: 'TO_BE_CREATED',
          steamUser,
          exportBanList: list
        }))
      );
      whenBansRead([...players]);
      return generated;
    }
  },
  'scbl-lib/db/importer-models': {
    ImporterState: {
      findByPk: async (name) => (state.has(name) ? { name, value: plain(state.get(name)) } : null),
      async upsert({ name, value }) {
        events.push(value.pending ? 'save pending' : 'save');
        state.set(name, plain(value));
      }
    }
  },
  'scbl-lib/db/models': {
    ExportBan: {
      async findAll({ attributes, where }) {
        const players = [...where.steamUser[Op.in]];
        const rows = [...exportBans.values()]
          .filter(({ steamUser }) => players.includes(steamUser))
          .map((row) => Object.fromEntries(attributes.map((name) => [name, row[name]])));
        whenExportBansRead(players);
        return rows;
      },
      async bulkCreate(rows) {
        whenAdding();
        for (const row of rows)
          if (!exportBans.has(row.id)) exportBans.set(row.id, { ...row, battlemetricsID: null });
      },
      async update({ status }, { where }) {
        for (const id of where.id[Op.in]) exportBans.get(id).status = status;
      },
      async destroy({ where }) {
        for (const id of where.id[Op.in]) exportBans.delete(id);
      }
    },
    ExportBanList: {
      findAll: async () => exportBanLists.map(({ id }) => ({ id, type: 'remote' }))
    },
    SteamUser: {
      async findAll() {
        events.push('read every player');
        return [...refreshed.keys()].map((id) => ({ id }));
      }
    }
  },
  'scbl-lib/db/sequelize': { Op, QueryTypes: { SELECT: 'SELECT' } },
  'scbl-lib/utils': {
    logText: (text) => text,
    Logger: {
      verbose(module, level, message) {
        assert.strictEqual(module, 'ExportBanManager');
        if (level === 1) posted.push(message);
      }
    }
  },
  // Of the importer's own modules, those checked elsewhere.
  './apply-list.js': {
    BATCH_SIZE: 500,
    retryOperation: (operation) => operation(),
    timeOf() {}
  },
  './ban-list-sync.js': {
    unquote: (value) =>
      String(value ?? '')
        .trim()
        .replace(/^(['"])(.*)\1$/s, '$2')
        .trim()
  },
  './paused-lists.js': { default: async () => ({ excluded: excluded.given }) },
  './reputation-points.js': { findMismatched() {} }
};
const REAL = [
  './export-queue.js',
  './export-inputs.js',
  './reputation-check.js',
  './run-control.js'
];

// Load the manager afresh, as a process does when it starts, with the environment given. Batches
// are of 2 players.
async function load(env = {}) {
  const context = vm.createContext({
    process: { env: { UPDATE_EXPORT_BANS_BATCH_SIZE: '2', GIT_SHA: 'aaa', ...env } }
  });
  // The context's own Date, with the checks' clock.
  context.clock = () => clock;
  vm.runInContext('Date.now = () => clock();', context);
  // Each module once, also when two others ask for it at the same time.
  const loaded = new Map();
  async function loadModule(specifier) {
    if (specifier === './export-ban-manager.js' || REAL.includes(specifier))
      return new vm.SourceTextModule(
        await readFile(new URL(`../src/${specifier}`, import.meta.url), 'utf8'),
        { context, identifier: specifier }
      );
    const exports = specifier === 'crypto' ? { createHash } : packages[specifier];
    assert.ok(exports, `Unexpected dependency: ${specifier}`);
    return new vm.SyntheticModule(
      Object.keys(exports),
      function () {
        for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
      },
      { context }
    );
  }
  function moduleFor(specifier) {
    if (!loaded.has(specifier)) loaded.set(specifier, loadModule(specifier));
    return loaded.get(specifier);
  }
  const manager = await moduleFor('./export-ban-manager.js');
  await manager.link(moduleFor);
  await manager.evaluate();
  control = (await loaded.get('./run-control.js')).namespace;
  control.setRunLock({ isHeld: async () => held });
  return {
    ...manager.namespace,
    process: context.process,
    // Run the step, and give its counts.
    async run(counts = {}, settings = {}) {
      events = [];
      posted = [];
      await manager.namespace.default.updateExportBans(counts, { startedAt: clock, ...settings });
      return { ...counts };
    },
    // Run the step when it is to fail, or to be stopped, and give the error too.
    async fail() {
      const counts = {};
      const error = await this.run(counts).then(
        () => assert.fail('it finished'),
        (err) => err
      );
      control.clearStop();
      return { error, ...counts };
    }
  };
}

// Set the tables up: players A to E, of whom none is queued, two export ban lists, and one config.
// A and B are on list 1, as they qualify for it.
function setUp() {
  clock = Date.UTC(2026, 11, 28, 12);
  refreshed = new Map(['A', 'B', 'C', 'D', 'E'].map((id) => [id, 'before']));
  qualifies = { A: [1], B: [1] };
  exportBans = new Map(
    ['A', 'B'].map((steamUser) => [
      `${steamUser},1`,
      {
        id: `${steamUser},1`,
        steamUser,
        exportBanList: 1,
        status: 'CREATED',
        battlemetricsID: null
      }
    ])
  );
  day = '2026-12-28';
  banLists = [1, 2, 10];
  exportBanLists = [
    { id: 1, threshold: 3, maxBanAge: 0, updatedAt: new Date(Date.UTC(2026, 10, 1)) },
    { id: 2, threshold: 5, maxBanAge: 30, updatedAt: new Date(Date.UTC(2026, 10, 2)) }
  ];
  configs = [{ id: 7, exportBanList: 2, banList: 10, activePoints: 5, expiredPoints: 0 }];
  excluded = { given: [] };
  state = new Map();
  held = true;
  whenBansRead = () => {};
  whenExportBansRead = () => {};
  whenReleased = () => {};
  whenQueueChecked = () => {};
  whenAdding = () => {};
}
const row = () => state.get('exportRecalculation');
const recalculated = () => events.filter((event) => event.startsWith('recalculate '));
const EVERYONE = ['recalculate A B', 'recalculate C D', 'recalculate E'];
const incremental = { IMPORTER_EXPORT_RECALCULATION: 'incremental' };

// Set the tables up and load a manager in incremental mode that has recalculated every player a
// minute ago.
async function settled(env = incremental) {
  setUp();
  const manager = await load(env);
  await manager.run();
  clock += MINUTE;
  return manager;
}

// The first run recalculates every player, as none before it is on record, in either mode. It says
// so before its first batch, and saves what it went by once it is done.
for (const env of [{}, incremental]) {
  setUp();
  const counts = await (await load(env)).run();
  assert.deepStrictEqual(counts, {
    players: 5,
    mode: env === incremental ? 'incremental' : 'full',
    reason: 'no earlier recalculation of every player on record',
    queued: 0,
    changed: 0,
    missed: null
  });
  assert.deepStrictEqual(events, [
    'read the queue',
    'read every player',
    'save pending',
    ...EVERYONE,
    'save'
  ]);
  const { inputs, startedAt } = row();
  assert.strictEqual(startedAt, new Date(clock).toISOString());
  assert.match(inputs.exportBanLists, /^[0-9a-f]{64}$/);
  assert.deepStrictEqual(
    { ...inputs, exportBanLists: null },
    { gitSha: 'aaa', day, excludedBanLists: [], banLists: [1, 2, 10], exportBanLists: null }
  );
}

// In incremental mode, the next runs recalculate only the queued players, and none when there are
// none, and leave the row as it is.
{
  const manager = await settled();
  const saved = plain(row());
  assert.deepStrictEqual(await manager.run(), {
    players: 0,
    mode: 'incremental',
    reason: null,
    queued: 0,
    changed: 0,
    missed: null
  });
  assert.deepStrictEqual(events, ['read the queue']);

  // C now qualifies for list 1, and B no longer does, and both were queued with the change. E, who
  // was queued too, stays as they are. D's place in the queue was claimed by a run that was killed.
  qualifies = { A: [1], C: [1] };
  for (const id of ['B', 'C', 'E']) refreshed.set(id, null);
  refreshed.set('D', CLAIMED);
  assert.deepStrictEqual(await manager.run(), {
    players: 4,
    mode: 'incremental',
    reason: null,
    queued: 4,
    changed: 2,
    missed: null
  });
  // Each batch's players are claimed before their bans are read, and released after.
  assert.deepStrictEqual(events, [
    'read the queue',
    'claim B C',
    'recalculate B C',
    'release B C',
    'claim D E',
    'recalculate D E',
    'release D E'
  ]);
  assert.deepStrictEqual(Object.fromEntries(refreshed), {
    A: 'before',
    B: 'now',
    C: 'now',
    D: 'now',
    E: 'now'
  });
  assert.deepStrictEqual(
    [exportBans.get('B,1').status, exportBans.get('C,1').status],
    ['TO_BE_DELETED', 'TO_BE_CREATED']
  );
  assert.deepStrictEqual([row(), posted], [saved, []]);

  // An hour after the last time, every player is recalculated once more, as a check.
  clock = Date.parse(saved.startedAt) + HOUR - 1;
  assert.strictEqual((await manager.run()).players, 0);
  clock++;
  assert.deepStrictEqual(await manager.run(), {
    players: 5,
    mode: 'incremental',
    reason: 'the hourly check',
    queued: 0,
    changed: 0,
    missed: 0
  });
  assert.deepStrictEqual(events, ['read the queue', 'read every player', ...EVERYONE, 'save']);
  assert.strictEqual(row().startedAt, new Date(clock).toISOString());
  assert.strictEqual((await manager.run()).players, 0);
  // Runs that start a little early are due it all the same: a tenth of how often they start, and 5
  // minutes at most.
  for (const [cadenceSeconds, leeway] of [
    [600, MINUTE],
    [3600, 5 * MINUTE],
    [21600, 5 * MINUTE]
  ]) {
    clock = Date.parse(row().startedAt) + HOUR - leeway - 1;
    assert.strictEqual((await manager.run({}, { cadenceSeconds })).players, 0);
    clock++;
    assert.strictEqual((await manager.run({}, { cadenceSeconds })).reason, 'the hourly check');
  }
  // So it is when the clock was set back since, or the row's time cannot be read.
  clock -= 2 * MINUTE;
  assert.strictEqual((await manager.run()).reason, 'the hourly check');
  state.set('exportRecalculation', { ...row(), startedAt: 'yesterday' });
  assert.strictEqual((await manager.run()).reason, 'the hourly check');
  assert.strictEqual((await manager.run()).players, 0);
  // It goes by when the runs start, not when they reach this step, which the import before it holds
  // up for longer in some runs than in others.
  const startedAt = clock + 2 * HOUR;
  clock = startedAt + 8 * MINUTE;
  assert.strictEqual((await manager.run({}, { startedAt })).reason, 'the hourly check');
  assert.strictEqual(row().startedAt, new Date(startedAt).toISOString());
  clock = startedAt + HOUR + MINUTE;
  assert.strictEqual(
    (await manager.run({}, { startedAt: startedAt + HOUR })).reason,
    'the hourly check'
  );
  clock = startedAt + 2 * HOUR + MINUTE;
  assert.strictEqual((await manager.run({}, { startedAt: startedAt + 2 * HOUR - 1 })).players, 0);
}

// A player queued again after their batch's bans were read stays queued, as the read may not have
// seen the change, whether that is before or after their export bans are saved, and the next run
// recalculates them. So does a player the run stopped before, or while, it recalculated.
{
  const manager = await settled();
  for (const id of ['A', 'B', 'C']) refreshed.set(id, null);
  whenBansRead = (players) => players.includes('A') && refreshed.set('A', null);
  whenReleased = (players) => players.includes('B') && refreshed.set('B', null);
  await manager.run();
  assert.deepStrictEqual(
    [refreshed.get('A'), refreshed.get('B'), refreshed.get('C')],
    [null, null, 'now']
  );
  whenBansRead = whenReleased = () => {};
  assert.strictEqual((await manager.run()).players, 2);
  assert.deepStrictEqual(recalculated(), ['recalculate A B']);

  for (const id of ['A', 'B', 'C']) refreshed.set(id, null);
  whenBansRead = () => {
    throw new Error('killed');
  };
  assert.strictEqual((await manager.fail()).error.message, 'killed');
  assert.deepStrictEqual(
    [refreshed.get('A'), refreshed.get('B'), refreshed.get('C')],
    [CLAIMED, CLAIMED, null]
  );
  whenBansRead = () => {};
  assert.strictEqual((await manager.run()).queued, 3);
  assert.deepStrictEqual(recalculated(), ['recalculate A B', 'recalculate C']);
  assert.strictEqual((await manager.run()).queued, 0);
}

// Each change that can change any player's export bans has every player recalculated, and is named.
const newList = { id: 3, threshold: 3, maxBanAge: 0, updatedAt: new Date(Date.UTC(2026, 11, 1)) };
const LISTS = 'export ban lists or their configs changed';
const CHANGES = [
  ['a new day in UTC', () => (day = '2026-12-29')],
  ['ban lists paused or counting again', () => (excluded.given = [10])],
  ['ban lists added or removed', () => banLists.pop()],
  ['ban lists added or removed', () => banLists.push(11)],
  [LISTS, () => exportBanLists.push(newList)],
  [LISTS, () => exportBanLists.pop()],
  [LISTS, () => (exportBanLists[0].threshold = 6)],
  [LISTS, () => (exportBanLists[1].maxBanAge = 31)],
  // Saved again with the same settings, as a change that was undone is.
  [LISTS, () => (exportBanLists[0].updatedAt = new Date(clock))],
  [LISTS, () => configs.pop()],
  [LISTS, () => configs.push({ ...configs[0], id: 8, banList: 1 })],
  // Deleted and made again alike, as the website saves a list's configs.
  [LISTS, () => (configs[0].id = 8)],
  [LISTS, () => (configs[0].activePoints = 6)],
  [LISTS, () => (configs[0].expiredPoints = 1)]
];
for (const [reason, change] of CHANGES) {
  const manager = await settled();
  change();
  const counts = await manager.run();
  assert.deepStrictEqual([counts.reason, counts.players, counts.missed], [reason, 5, null]);
  assert.deepStrictEqual(recalculated(), EVERYONE);
  assert.strictEqual((await manager.run()).players, 0, `${reason} lasted`);
}
{
  // Another version of the importer, and every version that does not know its commit.
  await settled();
  const upgraded = await load({ ...incremental, GIT_SHA: 'bbb' });
  assert.strictEqual((await upgraded.run()).reason, 'another version of the importer');
  assert.strictEqual((await upgraded.run()).players, 0);
  for (const GIT_SHA of ['', 'unknown']) {
    const unknown = await load({ ...incremental, GIT_SHA });
    await unknown.run();
    assert.strictEqual((await unknown.run()).reason, 'another version of the importer');
  }
  // Several at once. The order the paused lists are given in is no change.
  const manager = await settled();
  excluded.given = [10, 2];
  day = '2026-12-29';
  assert.strictEqual(
    (await manager.run()).reason,
    'a new day in UTC, ban lists paused or counting again'
  );
  excluded.given = [2, 10];
  assert.strictEqual((await manager.run()).players, 0);
}

// A recalculation for a change that stops part-way is made again in full by the next run, also when
// the change was undone since, as the players it reached were recalculated with it.
{
  const manager = await settled();
  excluded.given = [10];
  whenBansRead = (players) => players.includes('C') && control.requestStop('it received SIGTERM');
  const stopped = await manager.fail();
  assert.deepStrictEqual([stopped.error.name, stopped.players], ['RunStopped', 4]);
  assert.deepStrictEqual(row(), { pending: true });
  whenBansRead = () => {};
  excluded.given = [];
  const counts = await manager.run();
  assert.deepStrictEqual(
    [counts.reason, counts.players, counts.missed],
    ['the last recalculation of every player did not finish', 5, null]
  );
  assert.strictEqual((await manager.run()).players, 0);

  // One that was only the check leaves the row as it was, as nothing had changed, and so stays due.
  clock += HOUR;
  const before = plain(row());
  whenBansRead = (players) => players.includes('C') && control.requestStop('it received SIGTERM');
  assert.strictEqual((await manager.fail()).error.name, 'RunStopped');
  assert.deepStrictEqual(row(), before);
  whenBansRead = () => {};
  assert.strictEqual((await manager.run()).reason, 'the hourly check');
}

// A change made while every player is recalculated counts as one for the next run, as what is saved
// is what was read before the first batch.
{
  const manager = await settled();
  clock += HOUR;
  whenBansRead = (players) => players.includes('C') && (exportBanLists[0].threshold = 6);
  assert.strictEqual((await manager.run()).reason, 'the hourly check');
  whenBansRead = () => {};
  assert.strictEqual((await manager.run()).reason, LISTS);
  assert.strictEqual((await manager.run()).players, 0);
}

// So does one that is undone again before the next run, as when a config is added to a list and
// deleted, though that run then reads what the last one did: some players were recalculated with
// it. That holds also when only the queued players were recalculated.
for (const env of [{}, incremental]) {
  const manager = await settled(env);
  const saved = plain(row());
  const config = { ...configs[0], id: 8, banList: 1 };
  refreshed.set('A', null);
  whenBansRead = () => configs.length === 1 && configs.push(config);
  const reason = env === incremental ? null : 'every run does';
  assert.strictEqual((await manager.run()).reason, reason);
  assert.strictEqual(row().inputs.exportBanLists, null);
  assert.deepStrictEqual(
    { ...row().inputs, exportBanLists: null },
    { ...saved.inputs, exportBanLists: null }
  );
  // An incremental run leaves the time of the last recalculation of every player as it was.
  assert.strictEqual(
    row().startedAt,
    env === incremental ? saved.startedAt : new Date(clock).toISOString()
  );
  configs.pop();
  whenBansRead = () => {};
  const counts = await manager.run();
  assert.deepStrictEqual([counts.reason, counts.players, counts.missed], [LISTS, 5, null]);
  assert.strictEqual((await manager.run()).reason, reason);
}

// A run that lost its locks saves nothing, as another may be running.
{
  const manager = await settled();
  day = '2026-12-29';
  const before = plain(row());
  held = false;
  assert.strictEqual((await manager.fail()).error.reason, control.LOCK_LOST);
  assert.deepStrictEqual([row(), recalculated()], [before, []]);
  // Nor when it loses them later on, so the next run recalculates every player again.
  held = true;
  whenBansRead = () => (held = false);
  assert.strictEqual((await manager.fail()).error.reason, control.LOCK_LOST);
  assert.deepStrictEqual([row(), recalculated()], [{ pending: true }, EVERYONE]);
}

// Rows it cannot use, e.g. as they were changed by hand, have every player recalculated.
for (const value of [null, {}, [], 'x', 5, { inputs: null }, { inputs: 'x' }, { inputs: {} }]) {
  const manager = await settled();
  state.set('exportRecalculation', value);
  assert.strictEqual((await manager.run()).players, 5, JSON.stringify(value));
  assert.strictEqual((await manager.run()).players, 0);
}

// In full mode every run recalculates every player, and only queued players are claimed. While
// nothing has changed for every player, the export bans of players nothing had queued should not
// change. Those that do are corrected, counted and posted, in one line.
const line = (players, examples) =>
  `Corrected the export bans of ${players}, though nothing had queued them for a recalculation: ${examples}. If somebody changed their bans or export bans by hand, e.g. in phpMyAdmin, nothing needs doing. If nobody did, a part of CBL did not queue them as it should: keep IMPORTER_EXPORT_RECALCULATION at full, or set it back to full, until that is fixed.`;
{
  const manager = await settled({});
  qualifies = { A: [1], C: [1], E: [1] };
  refreshed.set('C', null);
  assert.deepStrictEqual(await manager.run(), {
    players: 5,
    mode: 'full',
    reason: 'every run does',
    queued: 1,
    changed: 3,
    missed: 2
  });
  assert.deepStrictEqual(events, [
    'read the queue',
    'read every player',
    'recalculate A B',
    'claim C',
    'recalculate C D',
    'release C',
    'recalculate E',
    'save'
  ]);
  assert.deepStrictEqual(posted, [line('2 players', 'B, E')]);
  assert.deepStrictEqual(
    ['B,1', 'C,1', 'E,1'].map((id) => exportBans.get(id).status),
    ['TO_BE_DELETED', 'TO_BE_CREATED', 'TO_BE_CREATED']
  );
  // Once corrected, they match, so the next run posts nothing.
  const { changed, missed } = await manager.run();
  assert.deepStrictEqual([changed, missed, posted], [0, 0, []]);
}

// In incremental mode the hourly check finds them.
{
  const manager = await settled();
  qualifies = { A: [1] };
  assert.deepStrictEqual([(await manager.run()).changed, posted], [0, []]);
  clock += HOUR;
  assert.strictEqual((await manager.run()).missed, 1);
  assert.deepStrictEqual(posted, [line('1 player', 'B')]);
}

// They are found before their export bans are corrected, as no later run could find them then: when
// that lookup fails, the next run finds them, and when a write fails, they are posted at once.
{
  const manager = await settled({});
  qualifies = { A: [1], C: [1], D: [1] };
  whenQueueChecked = () => {
    throw new Error('the database is gone');
  };
  assert.strictEqual((await manager.fail()).error.message, 'the database is gone');
  assert.deepStrictEqual([exportBans.get('B,1').status, posted], ['CREATED', []]);
  whenQueueChecked = () => {};
  whenAdding = () => {
    throw new Error('the database is gone again');
  };
  const { error, missed } = await manager.fail();
  assert.deepStrictEqual([error.message, missed], ['the database is gone again', 3]);
  assert.deepStrictEqual(posted, [line('3 players', 'B, C, D')]);
}

// A paused ban list hides none of them.
{
  setUp();
  excluded.given = [10];
  const manager = await load({});
  await manager.run();
  qualifies = { A: [1] };
  const { reason, missed } = await manager.run();
  assert.deepStrictEqual([reason, missed, posted], ['every run does', 1, [line('1 player', 'B')]]);
}

// An export ban with no status, as only a change by hand can leave it, is never written, so its
// player is not taken for one whose export bans changed, whether or not they qualify for it.
{
  const manager = await settled({});
  for (const id of ['A,1', 'B,1']) exportBans.get(id).status = null;
  qualifies = { A: [1] };
  const { changed, missed } = await manager.run();
  assert.deepStrictEqual([changed, missed, posted], [0, 0, []]);
}

// The line names 5 players at most, and those found are posted also when the run stops part-way.
{
  const manager = await settled({});
  const many = Array.from({ length: 1206 }, (_, index) => `P${index}`);
  for (const id of many) {
    refreshed.set(id, 'before');
    qualifies[id] = [2];
  }
  whenBansRead = (players) =>
    players.includes('P1204') && control.requestStop('it received SIGTERM');
  const { error, missed } = await manager.fail();
  assert.deepStrictEqual([error.name, missed], ['RunStopped', 1205]);
  assert.deepStrictEqual(posted, [line('1,205 players', 'P0, P1, P2, P3, P4 and 1,200 more')]);
}

{
  const manager = await settled({});
  qualifies = { C: [1], D: [1], E: [1] };
  await manager.run();
  assert.deepStrictEqual(posted, [line('5 players', 'A, B, C, D, E')]);
}

// A player whose export bans changed is not missed when something queued them after the step
// started, though others of the same batch are.
{
  const manager = await settled({});
  whenExportBansRead = (players) => players.includes('B') && refreshed.set('B', null);
  qualifies = {};
  const { changed, missed } = await manager.run();
  assert.deepStrictEqual([changed, missed, posted], [2, 1, [line('1 player', 'A')]]);
}
{
  const manager = await settled({});
  whenExportBansRead = (players) => players.includes('B') && refreshed.set('B', null);
  qualifies = { A: [1] };
  const { changed, missed } = await manager.run();
  assert.deepStrictEqual([changed, missed, posted], [1, 0, []]);
  // They stay queued for the next run.
  assert.strictEqual(refreshed.get('B'), null);
}

// Nor is one when something that can change any player's export bans changed while the step ran, or
// midnight passed: neither that player nor any after them, as the next run recalculates every
// player for it. Those found before stay counted.
for (const change of [
  () => (day = '2026-12-29'),
  () => (exportBanLists[0].updatedAt = new Date(clock)),
  () => banLists.pop()
]) {
  const manager = await settled({});
  qualifies = { C: [1], E: [1] };
  whenBansRead = (players) => players.includes('A') && change();
  // It then says that it did not look, rather than that none was missed.
  assert.strictEqual((await manager.run()).missed, null);
  assert.deepStrictEqual(posted, []);

  const again = await settled({});
  qualifies = { B: [1], C: [1], E: [1] };
  whenBansRead = (players) => players.includes('C') && change();
  assert.strictEqual((await again.run()).missed, 1);
  assert.deepStrictEqual(posted, [line('1 player', 'A')]);
}

// Nor are any when every player had to be recalculated.
{
  const manager = await settled({});
  exportBanLists[0].threshold = 6;
  qualifies = {};
  const { changed, missed } = await manager.run();
  assert.deepStrictEqual([changed, missed, posted], [2, null, []]);
}

// The setting is read in any case, with spaces or quotes around it. An invalid one counts as full,
// with a warning, posted the first time and printed after that.
{
  const { readRecalculation } = await load();
  for (const value of [undefined, '', ' ', '""', 'full', ' FULL ', "'full'"])
    assert.deepStrictEqual({ ...readRecalculation(value) }, { mode: 'full' }, String(value));
  for (const value of ['incremental', ' Incremental ', '"incremental"', "' incremental '"])
    assert.deepStrictEqual({ ...readRecalculation(value) }, { mode: 'incremental' }, value);

  const manager = await settled({ IMPORTER_EXPORT_RECALCULATION: 'on' });
  const warning =
    'Warning: IMPORTER_EXPORT_RECALCULATION must be full or incremental, not "on", so every run recalculates every player\'s export bans.';
  assert.deepStrictEqual([(await manager.run()).mode, posted], ['full', []]);
  setUp();
  const fresh = await load({ IMPORTER_EXPORT_RECALCULATION: 'on' });
  assert.deepStrictEqual([(await fresh.run()).players, posted], [5, [warning]]);
  assert.deepStrictEqual([(await fresh.run()).players, posted], [5, []]);
  fresh.process.env.IMPORTER_EXPORT_RECALCULATION = 'off';
  await fresh.run();
  assert.deepStrictEqual(posted, [warning.replace('"on"', '"off"')]);
}

console.log(
  'Export recalculation checks passed: every player after each change that can change any, once an hour and in full mode, only the queued ones otherwise, players queued meanwhile kept queued, a stopped recalculation made again, and players changed without being queued found, and no others.'
);
