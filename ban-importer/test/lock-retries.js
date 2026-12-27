import assert from 'assert';
import { createHash } from 'crypto';
import { readFile } from 'fs/promises';
import vm from 'vm';

import * as excludedBanLists from '../../scbl-lib/db/excluded-ban-lists.js';
import * as playerIds from '../../scbl-lib/player-ids.js';
import describeError from '../../scbl-lib/utils/describe-error.js';

// Check that the statements that recalculate players' reputation points, ranks and export bans are
// run again when MySQL ends them in a deadlock or a lock wait timeout, as a bot command that
// deletes ban lists' bans at the same time can make it, each statement on its own as a whole. The
// reads of the export recalculation, of the players, the lists' types, the export bans players
// qualify for and those they have, neither lock rows nor wait for a lock, so what they are run
// again after is the database being out of reach, here a lost connection. The removal of a Discord
// webhook Discord says no longer exists, which can end in a deadlock with a list given to another
// user, is run again too. Other errors are not retried. There is no database: a stand-in records
// each statement and transaction, and fails those a check names, as MySQL would, and the waits
// between attempts are skipped but recorded. core.js and export-ban-manager.js are loaded with the
// real modules they import.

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
const lockWaitTimeout = () =>
  new DatabaseError('Lock wait timeout exceeded; try restarting transaction', 1205);
const syntaxError = () => new DatabaseError('You have an error in your SQL syntax', 1064);
// Sequelize's error for a statement whose connection the server closed: a DatabaseError with
// mysql2's code for it, as Sequelize 6 gives it.
const connectionLost = () =>
  Object.assign(new DatabaseError('Connection lost: The server closed the connection.'), {
    original: { code: 'PROTOCOL_CONNECTION_LOST', fatal: true }
  });
// Sequelize's error for a connection it could not make, and the rule by which the real
// isDatabaseUnavailable (scbl-lib/db/sequelize.js) takes an error for the database being out of
// reach.
class ConnectionError extends Error {}
const DROPPED_CONNECTION_CODES = ['ER_SERVER_SHUTDOWN', 'PROTOCOL_CONNECTION_LOST', 'ECONNRESET'];
const isDatabaseUnavailable = (err) =>
  err instanceof ConnectionError ||
  (err instanceof DatabaseError && DROPPED_CONNECTION_CODES.includes(err.original?.code));

// What the database was sent, in order: each statement, by its kind, with the transaction it was in
// or null, and each transaction's start and end.
const events = [];
const delays = [];
const logs = [];
// The errors each kind of statement fails with, one each time it is sent, in order.
const failures = new Map();
const fail = (kind, ...errors) => failures.set(kind, errors);

// Send a statement. One that fails is rolled back, so it changes nothing. A deadlock rolls back its
// whole transaction, as MySQL does, and a later statement in that transaction would then run on its
// own, outside it, which must never happen, so it fails this check. A lock wait timeout rolls back
// the statement alone, as MySQL does by default.
function send(kind, transaction = null) {
  events.push([kind, transaction?.id ?? null]);
  if (transaction?.rolledBack)
    throw new Error(`A ${kind} statement was sent in a transaction MySQL had rolled back`);
  const error = failures.get(kind)?.shift();
  if (!error) return;
  if (transaction && error.original.errno === 1213) transaction.rolledBack = true;
  throw error;
}

// The statements Core sends, by their start.
const KINDS = [
  [/^UPDATE SteamUsers\s+SET\s+reputationPoints = 0/, 'orphans'],
  [/^UPDATE SteamUsers SU\s+LEFT JOIN/, 'points'],
  [/^UPDATE SteamUsers su\s+JOIN \(\s+SELECT id, RANK\(\)/, 'ranks'],
  // Those of the export recalculation: the inputs it reads, and the queue.
  [/^SELECT CURDATE\(\)/, 'day'],
  [/^SELECT id FROM BanLists/, 'ban lists'],
  [/^SELECT id, threshold, .* FROM ExportBanLists/, 'lists'],
  [/^SELECT id, exportBanList, .* FROM ExportBanListConfigs/, 'configs'],
  [/^SELECT id FROM SteamUsers WHERE id IN/, 'queued of'],
  [/^SELECT id FROM SteamUsers/, 'queue'],
  [/^UPDATE SteamUsers SET lastRefreshedExport = '1000/, 'claim'],
  [/^UPDATE SteamUsers SET lastRefreshedExport = NOW/, 'release']
];
let transactions = 0;
const sequelize = {
  QueryTypes: { BULKUPDATE: 'BULKUPDATE', SELECT: 'SELECT' },
  async query(sql, { transaction, replacements } = {}) {
    const [, kind] = KINDS.find(([pattern]) => pattern.test(sql.trim())) ?? [null, 'other'];
    // Players left with no bans are queued for a recalculation of their export bans, not marked as
    // recalculated.
    if (kind === 'orphans') assert.match(sql, /, lastRefreshedExport = NULL\s+WHERE/);
    send(kind, transaction);
    if (kind === 'day') return [{ day: '2026-12-28' }];
    if (kind === 'queue') return players.map((id) => ({ id }));
    if (kind === 'release') released.push(...replacements[0]);
    if (sql.startsWith('SELECT')) return [];
    return 7;
  },
  async transaction(options, work) {
    const transaction = { id: ++transactions, isolationLevel: options.isolationLevel, open: true };
    events.push(['begin', transaction.id, transaction.isolationLevel]);
    try {
      const value = await work(transaction);
      events.push(['commit', transaction.id]);
      return value;
    } catch (err) {
      events.push(['rollback', transaction.id]);
      throw err;
    } finally {
      transaction.open = false;
    }
  }
};

// Sequelize's operators, and a where clause as MySQL reads it, for the export bans.
const Op = { in: Symbol('in'), not: Symbol('not'), ne: Symbol('ne'), or: Symbol('or') };
function test(value, condition) {
  if (condition === null) return value === null;
  if (typeof condition !== 'object') return value === condition;
  return Object.getOwnPropertySymbols(condition).every((op) => {
    const operand = condition[op];
    if (op === Op.in) return operand.includes(value);
    if (op === Op.not && operand === null) return value !== null;
    if (op === Op.ne) return value !== null && value !== operand;
    if (op === Op.or) return operand.some((item) => test(value, item));
    throw new Error('Unexpected condition');
  });
}
const matches = (row, where) =>
  Object.entries(where).every(([column, condition]) => test(row[column], condition));

// The ExportBans table, by ID, the players SteamUsers holds, and the export ban lists each player
// qualifies for, which the stand-in for the statement that works them out gives.
const table = new Map();
let players = [];
let qualifies = {};
const released = [];
async function membershipForPlayers(steamUserIDs, { transaction }) {
  assert.strictEqual(transaction, null);
  send('generate', transaction);
  return steamUserIDs.flatMap((steamUser) =>
    (qualifies[steamUser] ?? []).map((list) => ({
      id: `${steamUser},${list}`,
      status: 'TO_BE_CREATED',
      steamUser,
      exportBanList: list
    }))
  );
}
const ExportBan = {
  async findAll({ attributes, where }) {
    send('read');
    return [...table.values()]
      .filter((row) => matches(row, where))
      .map((row) => Object.fromEntries(attributes.map((column) => [column, row[column]])));
  },
  async bulkCreate(rows, { ignoreDuplicates }) {
    assert.strictEqual(ignoreDuplicates, true);
    send('create');
    for (const row of rows)
      if (!table.has(row.id)) table.set(row.id, { ...row, battlemetricsID: null });
  },
  async update(values, { where }) {
    send('update');
    let changed = 0;
    for (const row of table.values())
      if (matches(row, where)) {
        Object.assign(row, values);
        changed++;
      }
    return [changed];
  },
  async destroy({ where }) {
    send('destroy');
    for (const [id, row] of table) if (matches(row, where)) table.delete(id);
  }
};
// The export ban lists that had a webhook removed, by the webhook, as the removal named it.
const removedWebhooks = [];
const ExportBanList = {
  async findAll({ where }) {
    if (where) {
      // The lists that use a webhook: 3 and 5.
      assert.deepStrictEqual(Object.keys(where), ['discordWebhook']);
      send('webhook lists');
      return [{ id: 3 }, { id: 5 }];
    }
    send('types');
    return [
      { id: 1, type: 'battlemetrics' },
      { id: 2, type: 'remote' }
    ];
  },
  async update(values, { where }) {
    assert.deepStrictEqual({ ...values }, { discordWebhook: null });
    // Only the lists read are changed, by ID, and only while they still use the webhook.
    assert.deepStrictEqual([...where.id[Op.in]], [3, 5]);
    send('webhook');
    removedWebhooks.push(where.discordWebhook);
    return [2];
  }
};
const SteamUser = {
  async findAll() {
    send('players');
    return players.map((id) => ({ id }));
  }
};
// The row the export recalculation keeps, which is not there, so every player is recalculated.
const ImporterState = {
  async findByPk() {
    send('row');
    return null;
  },
  async upsert() {
    send('save');
  }
};

const stubs = {
  'scbl-lib/config': { HOST: 'https://communitybanlist.example' },
  'scbl-lib/db': { sequelize },
  // No ban list is paused, as the run reads them with the real paused-lists.js.
  'scbl-lib/db/ban-list-suspensions': {
    readPausedBanLists: async () => [],
    pausedSets: () => ({ suspended: [], excluded: [] })
  },
  'scbl-lib/db/excluded-ban-lists': { ...excludedBanLists },
  'scbl-lib/db/export-membership': { membershipForPlayers, SCORING_FIELDS: ['threshold'] },
  'scbl-lib/db/importer-models': { ImporterState },
  'scbl-lib/db/models': { ExportBan, ExportBanList, SteamUser },
  // What the real apply-list.js, ban-list-sync.js, export-inputs.js and reputation-check.js import.
  crypto: { createHash },
  'scbl-lib/apis': { readBattlemetricsPages() {} },
  'scbl-lib/player-ids': { ...playerIds },
  'scbl-lib/db/sequelize': {
    ForeignKeyConstraintError,
    isDatabaseUnavailable,
    Op,
    QueryTypes: sequelize.QueryTypes,
    ValidationError
  },
  'scbl-lib/utils': {
    createDiscordWebhookMessage() {},
    DELETED_WEBHOOK_CODES: [10015, 50027],
    describeError,
    logText: (text) => text,
    normaliseBattlemetricsID() {},
    isDiscordWebhookUrl: (url) => url.startsWith('https://discord.com/api/webhooks/'),
    Logger: {
      verbose: (module, level, message) => logs.push({ module, level, message }),
      important: (module, message) => logs.push({ module, level: 1, message })
    },
    // Discord says every webhook is deleted.
    async sendDiscordWebhook() {
      throw Object.assign(new Error('Discord answered HTTP 404: Unknown Webhook (code 10015)'), {
        code: 10015
      });
    }
  }
};

// Load the importer's modules once each, the real ones for relative imports and the stand-ins above
// for packages, in a context whose waits are skipped and recorded.
const context = vm.createContext({
  process: { env: {} },
  setTimeout: (callback, ms) => {
    delays.push(ms);
    setImmediate(callback);
  }
});
const loaded = new Map();
function moduleFor(specifier, referencingModule) {
  const key = specifier.startsWith('.')
    ? new URL(specifier, referencingModule.identifier).href
    : specifier;
  if (!loaded.has(key))
    loaded.set(
      key,
      specifier.startsWith('.')
        ? readFile(new URL(key), 'utf8').then(
            (source) => new vm.SourceTextModule(source, { context, identifier: key })
          )
        : Promise.resolve().then(() => {
            const exports = stubs[specifier];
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
async function load(path) {
  const module = await moduleFor(path, { identifier: import.meta.url });
  if (module.status === 'unlinked') await module.link(moduleFor);
  if (module.status === 'linked') await module.evaluate();
  return module.namespace.default;
}
const Core = await load('../src/core.js');
const ExportBanManager = await load('../src/export-ban-manager.js');
// The run holds its locks.
(await loaded.get(new URL('../src/run-control.js', import.meta.url).href)).namespace.setRunLock({
  isHeld: async () => true
});

function reset() {
  events.length = 0;
  delays.length = 0;
  logs.length = 0;
  failures.clear();
  released.length = 0;
  removedWebhooks.length = 0;
  transactions = 0;
}
const retryLines = () =>
  logs.filter(({ message }) => /^Attempt \d failed \(.*\)\. Retrying in 5s\.\.\.$/.test(message));

// Each of Core's statements that recalculate reputation points and ranks is one statement, outside
// any transaction. A deadlock, or a lock wait timeout, rolls it back, and it is sent again as a
// whole, 5 seconds later, until it goes through, and the step then finishes as usual.
for (const [step, kind] of [
  ['clearOrphanedUsers', 'orphans'],
  ['updateReputationPoints', 'points'],
  ['updateReputationRank', 'ranks']
]) {
  reset();
  fail(kind, deadlock(), lockWaitTimeout());
  await Core[step]();
  assert.deepStrictEqual(
    events,
    [
      [kind, null],
      [kind, null],
      [kind, null]
    ],
    step
  );
  assert.deepStrictEqual(delays, [5000, 5000], step);
  assert.deepStrictEqual(
    retryLines().map(({ level, message }) => [
      level,
      /Deadlock found|Lock wait timeout/.exec(message)?.[0]
    ]),
    [
      [2, 'Deadlock found'],
      [2, 'Lock wait timeout']
    ],
    step
  );
  assert.match(logs.at(-1).message, / of 7 /, step);

  // Another error is not retried, and fails the step.
  reset();
  fail(kind, syntaxError());
  await assert.rejects(Core[step](), /error in your SQL syntax/, step);
  assert.deepStrictEqual([events, delays], [[[kind, null]], []], step);

  // Nor is one that lasts: the statement is sent 5 times in all, and the step then fails with it.
  reset();
  fail(kind, ...Array.from({ length: 5 }, deadlock));
  await assert.rejects(Core[step](), /Deadlock found/, step);
  assert.deepStrictEqual([events.length, delays], [5, [5000, 5000, 5000, 5000]], step);
}

// Recalculating export bans: players A, B, C and D, in one batch. A qualifies for lists 1 and 2 and
// has no export bans yet, B qualifies for list 1, whose export ban is queued to be deleted, C
// qualifies for none, but has a created one on list 1, and D for none, but has one on list 2 that
// is still to be created.
function setUpExportBans() {
  table.clear();
  players = ['A', 'B', 'C', 'D'];
  qualifies = { A: [1, 2], B: [1] };
  table.set('B,1', {
    id: 'B,1',
    steamUser: 'B',
    exportBanList: 1,
    status: 'TO_BE_DELETED',
    battlemetricsID: null
  });
  table.set('C,1', {
    id: 'C,1',
    steamUser: 'C',
    exportBanList: 1,
    status: 'CREATED',
    battlemetricsID: '111'
  });
  table.set('D,2', {
    id: 'D,2',
    steamUser: 'D',
    exportBanList: 2,
    status: 'TO_BE_CREATED',
    battlemetricsID: null
  });
}
const tableState = () =>
  [...table.values()].map(({ id, status }) => [id, status]).sort(([a], [b]) => a.localeCompare(b));
const RECALCULATED = [
  ['A,1', 'TO_BE_CREATED'],
  ['A,2', 'TO_BE_CREATED'],
  ['B,1', 'TO_BE_CREATED'],
  ['C,1', 'TO_BE_DELETED']
];

// Without a failure, the step reads what the last recalculation went by, what this one goes by and
// the players, all of them queued, and the batch claims its players, reads which export bans they
// qualify for with one statement outside any transaction, and then reads and writes the export bans
// with one statement for each kind of change, each on its own: A's are created, B's is created
// again, C's is queued to be deleted and D's deleted, and the players are taken off the queue.
const KINDS_SENT = [
  'row',
  'day',
  'ban lists',
  'lists',
  'configs',
  'queue',
  'players',
  'types',
  'save',
  'claim',
  'generate',
  'read',
  'create',
  'update',
  'update',
  'destroy',
  'release',
  // What this one went by is read again, as it is saved only where it has not changed meanwhile.
  'day',
  'ban lists',
  'lists',
  'configs',
  'save'
];
reset();
setUpExportBans();
let counts = {};
await ExportBanManager.updateExportBans(counts);
assert.deepStrictEqual(
  events,
  KINDS_SENT.map((kind) => [kind, null])
);
assert.deepStrictEqual(
  [tableState(), released, counts.players, delays],
  [RECALCULATED, players, 4, []]
);

// A lost connection fails any of them, reads and writes alike, which is then sent again by itself,
// 5 seconds later, still outside any transaction, and the step goes on as usual. So does a deadlock
// or a lock wait timeout a write ends in, which rolls it back on its own. So each change is made
// once.
for (const kind of new Set(KINDS_SENT))
  for (const error of [connectionLost, deadlock, lockWaitTimeout]) {
    reset();
    setUpExportBans();
    fail(kind, error());
    counts = {};
    await ExportBanManager.updateExportBans(counts);
    const at = KINDS_SENT.indexOf(kind);
    assert.deepStrictEqual(
      events,
      KINDS_SENT.toSpliced(at, 0, kind).map((sent) => [sent, null]),
      kind
    );
    assert.deepStrictEqual(
      [tableState(), released, counts.players, delays],
      [RECALCULATED, players, 4, [5000]],
      kind
    );
    assert.strictEqual(retryLines().length, 1, kind);
  }

// Another error is not retried, and fails the step, with the batch's players still on the queue.
reset();
setUpExportBans();
fail('create', syntaxError());
await assert.rejects(ExportBanManager.updateExportBans({}), /error in your SQL syntax/);
assert.deepStrictEqual(
  [events.filter(([kind]) => kind === 'create').length, released, delays],
  [1, [], []]
);

// The removal of a webhook Discord says no longer exists reads the lists using it, and changes them
// with one statement on its own. A deadlock, or a lock wait timeout, rolls that back, and it is made
// again, 5 seconds later, until it goes through, so the webhook is removed in this run.
const message = { getJSON: () => ({ embeds: [] }) };
const list = (id, discordWebhook) => ({ id, name: 'List', server: 'Server', discordWebhook });
const REMOVAL = [
  ['webhook lists', null],
  ['webhook', null]
];
reset();
fail('webhook', deadlock(), lockWaitTimeout());
await Core.sendExportBanListAlert(list(3, 'https://discord.com/api/webhooks/1/a'), message);
assert.deepStrictEqual(events, [...REMOVAL, ...REMOVAL, ...REMOVAL]);
assert.deepStrictEqual(
  [removedWebhooks, delays],
  [['https://discord.com/api/webhooks/1/a'], [5000, 5000]]
);
assert.match(
  logs.at(-1).message,
  /^Removed the Discord Webhook from Server's List "List" \(ID: 3\) and 1 other export ban list,/
);

// Nor is one that lasts: after 5 attempts in all, the webhook is left on its lists for a later run,
// and the run goes on, with the failure logged.
reset();
fail('webhook', ...Array.from({ length: 5 }, deadlock));
await Core.sendExportBanListAlert(list(5, 'https://discord.com/api/webhooks/2/b'), message);
assert.deepStrictEqual(
  [events.length, removedWebhooks, delays],
  [10, [], [5000, 5000, 5000, 5000]]
);
assert.match(
  logs.at(-1).message,
  /^Failed to remove the deleted Discord Webhook from Server's List "List" \(ID: 5\): Deadlock found/
);

console.log(
  'Lock retry checks passed: reputation points, orphans and ranks sent again as whole statements, each statement of the export recalculation sent again by itself, outside any transaction, a deleted webhook removal sent again after a deadlock, and other errors not retried.'
);
