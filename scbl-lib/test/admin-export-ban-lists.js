import assert from 'assert';

import loadAdmin from './helpers/load-admin.js';

// Check the admin operations on export ban lists (scbl-lib/admin) on their own, without a
// database or BattleMetrics: removing one, removing those outside today's limits, and giving one to
// another user, with every outcome each gives as data. The Discord bot's tests check them in its
// commands, and those of ExportBanList the locks, transactions and deletion it gives them, which
// are stand-ins here that record what is done.

let calls;
// The lists there are, by ID, the Steam users CBL knows, and the BattleMetrics ban lists CBL's key
// can see, or the error for asking.
let lists;
let users;
let visible;
// What deleting each list gives, or the error it fails with, by list ID, the lists whose deletion
// lock is held elsewhere, and the errors for checking a list again, taking its deletion lock, and
// reading it once more. Those of the lists in changed have changed since they were checked.
let deletions;
let beingDeleted;
let checkErrors;
let lockErrors;
let changed;
// Runs as a transfer reads the list again, which waits for what it returns, or as it is to be
// written, and an error a transfer's transaction fails with.
let onTransferRead;
let updatedRows;
let transferError;

function reset() {
  calls = [];
  lists = new Map();
  users = new Map();
  visible = new Set();
  deletions = new Map();
  beingDeleted = new Set();
  checkErrors = new Map();
  lockErrors = new Map();
  changed = new Set();
  onTransferRead = null;
  updatedRows = null;
  transferError = null;
}

function addList(id, values = {}) {
  lists.set(id, {
    id,
    name: `List ${id}`,
    type: 'battlemetrics',
    battlemetricsID: `bm-${id}`,
    owner: 'owner',
    problems: ['outside'],
    recountError: null,
    ...values
  });
  return lists.get(id);
}
// A list as a query gives it, an object of its own, which can be deleted while its deletion lock is
// held, and then no longer records its BattleMetrics ban list.
function load(id) {
  if (!lists.has(id)) return null;
  const { problems, recountError, ...columns } = lists.get(id);
  return {
    ...columns,
    async deleteExportBanList(options = {}) {
      calls.push(['delete', id, this.SteamUser?.name ?? null, options]);
      assert.ok(beingDeleted.has(id), 'A list is deleted under its deletion lock.');
      const result = deletions.get(id) ?? (this.battlemetricsID ? 'deleted' : 'none');
      this.battlemetricsID = null;
      if (result instanceof Error) throw result;
      lists.delete(id);
      return result;
    }
  };
}
const check = (id) => {
  const { problems, recountError } = lists.get(id);
  return { exportBanList: load(id), problems, recountError };
};

const ExportBanList = {
  async findAll({ where }) {
    assert.deepStrictEqual(where, { type: 'battlemetrics' });
    calls.push(['find all']);
    return [...lists.values()].filter(({ type }) => type === where.type);
  },
  async findVisibleBattlemetricsBanLists() {
    calls.push(['visible']);
    if (visible instanceof Error) throw visible;
    return visible;
  },
  async checkLimits({ ids: [id], keepRecountErrors }) {
    assert.strictEqual(keepRecountErrors, true);
    calls.push(['check', id]);
    if (checkErrors.has(id)) throw checkErrors.get(id);
    return { lists: lists.has(id) ? [check(id)] : [] };
  },
  async whileDeleting(id, deletion) {
    if (lockErrors.has(id)) throw lockErrors.get(id);
    if (beingDeleted.has(id)) throw Object.assign(new Error('Held'), { beingDeleted: true });
    beingDeleted.add(id);
    try {
      return await deletion();
    } finally {
      beingDeleted.delete(id);
    }
  },
  async changeSince({ exportBanList: { id } }) {
    assert.ok(beingDeleted.has(id), 'A list is read once more under its deletion lock.');
    calls.push(['changed?', id]);
    if (!lists.has(id)) return 'deleted';
    return changed.has(id) ? 'changed' : null;
  },
  async count({ where }) {
    return [...lists.values()].filter(({ owner }) => owner === where.owner).length;
  },
  async inTransaction(work) {
    calls.push(['begin']);
    if (transferError) throw transferError;
    const result = await work({});
    calls.push(['end']);
    return result;
  },
  async lockListsOf(owner, { transaction }) {
    assert.ok(transaction);
    calls.push(['lock lists', owner]);
    return this.count({ where: { owner } });
  },
  async findByPk(id, options) {
    if (options?.lock) {
      calls.push(['lock', id]);
      await onTransferRead?.();
    }
    return load(id);
  },
  async isBeingDeleted(id, { transaction }) {
    assert.ok(transaction);
    return beingDeleted.has(id);
  },
  async update(values, { where, transaction }) {
    assert.ok(transaction);
    calls.push(['update', values, where]);
    if (updatedRows !== null) return [updatedRows];
    Object.assign(lists.get(where.id), values);
    return [1];
  }
};

const {
  checkBattlemetricsAccess,
  checkTransfer,
  MAX_LISTS_PER_USER,
  planOutsideLimitsRemoval,
  removeExportBanList,
  removeExportBanListsOutsideLimits,
  transferExportBanList
} = (
  await loadAdmin({
    axios: { default: { create: () => ({}) } },
    'scbl-lib/config': { BATTLEMETRICS_API_KEY: 'test-key' },
    'scbl-lib/player-ids': { parseRemoteFile() {} },
    'scbl-lib/utils': {
      isSameBattlemetricsID() {},
      logText: (text) => text,
      normaliseBattlemetricsID() {},
      sourceKey() {}
    },
    'scbl-lib/db': {
      sequelize: { models: { SteamUser: { findByPk: async (id) => users.get(id) ?? null } } },
      isRunLockHeld: () => assert.fail('Changes to export ban lists do not wait for the importer.')
    },
    'scbl-lib/db/sequelize': { Op: {}, QueryTypes: {} },
    'scbl-lib/db/models': {
      Ban: {},
      BanList: {},
      ExportBanList,
      ExportBanListConfig: {},
      Organisation: {}
    },
    'scbl-lib/db/importer-models': { BanListSync: {} },
    'scbl-lib/db/ban-list-suspensions': {
      isMissingTable() {},
      readPausedBanLists() {},
      readSettledPausedBanLists() {}
    }
  })
).namespace;

// Which BattleMetrics ban lists CBL's key can see is compared with those the lists given record, or
// all of CBL's lists when none are.
reset();
addList(1);
addList(2);
addList(3, { type: 'remote', battlemetricsID: null });
addList(4, { battlemetricsID: null });
visible = new Set(['bm-2', 'partner']);
assert.deepStrictEqual(await checkBattlemetricsAccess(), { visible, recorded: 2, seen: 1 });
assert.deepStrictEqual(calls, [['find all'], ['visible']]);
assert.deepStrictEqual(await checkBattlemetricsAccess([lists.get(2), lists.get(3)]), {
  visible,
  recorded: 1,
  seen: 1
});
visible = new Error('HTTP 503');
assert.deepStrictEqual(await checkBattlemetricsAccess([]), { error: visible });

// A removal reads the list again, deletes it under its deletion lock, and gives what happened on
// BattleMetrics, with the ban list it recorded before. A ban list BattleMetrics does not know is
// only gone when CBL's key could see it before.
const seen = { visible: new Set(['bm-1']), recorded: 1, seen: 1 };
const unseen = { visible: new Set(), recorded: 1, seen: 0 };
for (const [deletion, access, battlemetrics] of [
  ['deleted', seen, 'deleted'],
  ['deleted', unseen, 'deleted'],
  ['gone', seen, 'gone'],
  ['gone', unseen, 'not_seen'],
  ['gone', { error: new Error('HTTP 503') }, 'not_seen'],
  ['gone', null, 'not_seen']
]) {
  reset();
  const shown = { ...addList(1), SteamUser: { id: 'owner', name: 'Owner' } };
  deletions.set(1, deletion);
  assert.deepStrictEqual(await removeExportBanList(shown, access), {
    outcome: 'removed',
    battlemetrics,
    battlemetricsID: 'bm-1'
  });
  assert.deepStrictEqual(calls, [['delete', 1, 'Owner', {}]]);
}
reset();
assert.deepStrictEqual(
  await removeExportBanList(addList(3, { type: 'remote', battlemetricsID: null }), null),
  { outcome: 'removed', battlemetrics: 'none', battlemetricsID: null }
);

// A list given to someone else since it was shown is not named as its old owner's.
reset();
addList(1);
await removeExportBanList({ id: 1, owner: 'old', SteamUser: { name: 'Old owner' } }, seen);
assert.deepStrictEqual(calls, [['delete', 1, null, {}]]);

// A list that is gone, or is being deleted, is left, a deletion that fails gives its error, and a
// deletion lock that cannot be taken fails the removal.
reset();
assert.deepStrictEqual(await removeExportBanList({ id: 1, owner: 'owner' }, seen), {
  outcome: 'gone'
});
beingDeleted.add(1);
assert.deepStrictEqual(await removeExportBanList(addList(1), seen), { outcome: 'being_deleted' });
assert.deepStrictEqual(calls, []);
reset();
const failure = Object.assign(new Error('HTTP 500'), { stage: 'battlemetrics' });
deletions.set(1, failure);
assert.deepStrictEqual(await removeExportBanList(addList(1), seen), {
  outcome: 'failed',
  error: failure,
  battlemetricsID: 'bm-1'
});
lockErrors.set(1, new Error('connect ECONNREFUSED'));
await assert.rejects(removeExportBanList(lists.get(1), seen), /ECONNREFUSED/);

// The lists outside the limits are planned with why each that cannot be removed is left.
// BattleMetrics is only asked when one of them has a ban list there, and the key is compared with
// what all the lists record.
const plan = async () => {
  const { plan: planned, access } = await planOutsideLimitsRemoval([...lists.keys()].map(check));
  return [planned.map(({ check: { exportBanList }, left }) => [exportBanList.id, left]), access];
};
reset();
addList(1);
addList(2);
addList(3, { type: 'remote', battlemetricsID: null });
addList(4, { problems: [] });
visible = new Set(['bm-1', 'bm-4']);
assert.deepStrictEqual(await plan(), [
  [
    [1, null],
    [2, 'not_seen'],
    [3, null]
  ],
  { visible, recorded: 3, seen: 2 }
]);
visible = new Set(['partner']);
assert.deepStrictEqual((await plan())[0], [
  [1, 'sees_none'],
  [2, 'sees_none'],
  [3, null]
]);
visible = new Error('HTTP 503');
assert.deepStrictEqual((await plan())[0], [
  [1, 'access_unknown'],
  [2, 'access_unknown'],
  [3, null]
]);
reset();
addList(3, { type: 'remote', battlemetricsID: null });
addList(4, { problems: [] });
assert.deepStrictEqual(await plan(), [[[3, null]], null]);
assert.deepStrictEqual(calls, []);

// They are removed one at a time, each checked again first, and each result is given before the
// next is started.
const removed = (battlemetrics, battlemetricsID) => ({
  outcome: 'removed',
  battlemetrics,
  battlemetricsID
});
async function removeAll(checks, access, onResult) {
  const results = [];
  for await (const { check: last, ...result } of removeExportBanListsOutsideLimits(
    checks,
    access
  )) {
    results.push([last.exportBanList.id, result]);
    onResult?.();
  }
  return results;
}
const ALL = { visible: new Set(Array.from({ length: 12 }, (_, id) => `bm-${id}`)), seen: 12 };
const important = { important: true };
reset();
addList(1);
addList(2, { type: 'remote', battlemetricsID: null });
const started = [];
assert.deepStrictEqual(
  await removeAll([check(1), check(2)], ALL, () => started.push(calls.length)),
  [
    [1, removed('deleted', 'bm-1')],
    [2, removed('none', null)]
  ]
);
assert.deepStrictEqual(calls, [
  ['check', 1],
  ['changed?', 1],
  ['delete', 1, null, important],
  ['check', 2],
  ['changed?', 2],
  ['delete', 2, null, important]
]);
assert.deepStrictEqual(started, [3, 6]);

// Every way a list can be left or fail is given, and holds up no other list.
reset();
for (let id = 1; id <= 11; id++) addList(id);
const checks = [...lists.keys()].map(check);
const timedOut = new Error('Timed out');
lists.delete(1);
lists.get(2).problems = [];
Object.assign(lists.get(3), { problems: [], recountError: timedOut });
lists.get(4).recountError = timedOut;
lists.get(5).battlemetricsID = 'bm-new';
beingDeleted.add(6);
changed.add(7);
checkErrors.set(8, timedOut);
lockErrors.set(9, timedOut);
deletions.set(10, failure);
assert.deepStrictEqual(await removeAll(checks, ALL), [
  [1, { outcome: 'left', reason: 'gone' }],
  [2, { outcome: 'left', reason: 'within_limits' }],
  [3, { outcome: 'failed', stage: 'check', error: timedOut }],
  [4, removed('deleted', 'bm-4')],
  [5, { outcome: 'left', reason: 'not_seen' }],
  [6, { outcome: 'left', reason: 'being_deleted' }],
  [7, { outcome: 'left', reason: 'changed' }],
  [8, { outcome: 'failed', stage: 'check', error: timedOut }],
  [9, { outcome: 'failed', stage: 'lock', error: timedOut }],
  [10, { outcome: 'failed', stage: 'deletion', error: failure, battlemetricsID: 'bm-10' }],
  [11, removed('deleted', 'bm-11')]
]);
assert.deepStrictEqual(
  calls.filter(([call]) => call === 'delete').map(([, id]) => id),
  [4, 10, 11]
);

// It stops once BattleMetrics no longer knows a ban list it listed as the removal was planned, as
// CBL's key may have lost its access, so the lists after it are kept.
reset();
for (const id of [1, 2, 3]) addList(id);
deletions.set(2, 'gone');
assert.deepStrictEqual(await removeAll([1, 2, 3].map(check), ALL), [
  [1, removed('deleted', 'bm-1')],
  [2, removed('gone', 'bm-2')]
]);
assert.deepStrictEqual([...lists.keys()], [3]);

// Whether a list can be given to a user is told before the transfer.
reset();
addList(1);
addList(2, { owner: 'new' });
users.set('new', { id: 'new', name: 'New', isSCBLUser: true });
assert.deepStrictEqual(await checkTransfer(lists.get(1), 'owner'), { outcome: 'already_theirs' });
assert.deepStrictEqual(await checkTransfer(lists.get(1), 'nobody'), { outcome: 'unknown_user' });
const newOwner = users.get('new');
assert.deepStrictEqual(await checkTransfer(lists.get(1), 'new'), {
  outcome: 'possible',
  newOwner,
  listCount: 1
});
assert.strictEqual(MAX_LISTS_PER_USER, 4);
for (const id of [3, 4, 5]) addList(id, { owner: 'new' });
assert.deepStrictEqual(await checkTransfer(lists.get(1), 'new'), {
  outcome: 'no_room',
  newOwner,
  listCount: 4
});

// A transfer locks the new owner's lists, then the list, and writes only its owner, while the list
// still has the owner shown.
const shown = { id: 1, owner: 'owner' };
reset();
addList(1);
assert.deepStrictEqual(await transferExportBanList(shown, 'new'), { outcome: 'transferred' });
assert.deepStrictEqual(calls, [
  ['begin'],
  ['lock lists', 'new'],
  ['lock', 1],
  ['update', { owner: 'new' }, { id: 1, owner: 'owner' }],
  ['end']
]);
assert.strictEqual(lists.get(1).owner, 'new');

// Otherwise the list is left as it is, and the outcome says why.
for (const [prepare, expected] of [
  [() => lists.delete(1), { outcome: 'gone' }],
  [() => Object.assign(lists.get(1), { owner: 'new' }), { outcome: 'already_theirs' }],
  [
    () => Object.assign(lists.get(1), { owner: 'third' }),
    { outcome: 'other_owner', owner: 'third' }
  ],
  [() => beingDeleted.add(1), { outcome: 'being_deleted' }],
  [
    () => [2, 3, 4, 5].forEach((id) => addList(id, { owner: 'new' })),
    { outcome: 'no_room', listCount: 4 }
  ]
]) {
  reset();
  addList(1);
  prepare();
  assert.deepStrictEqual(await transferExportBanList(shown, 'new'), expected);
  assert.ok(!calls.some(([call]) => call === 'update'), expected.outcome);
}
reset();
addList(1);
updatedRows = 0;
assert.deepStrictEqual(await transferExportBanList(shown, 'new'), { outcome: 'changed' });
transferError = Object.assign(new Error('Lock wait timeout exceeded'), { busy: true });
assert.deepStrictEqual(await transferExportBanList(shown, 'new'), { outcome: 'busy' });
transferError = new Error('Connection lost');
await assert.rejects(transferExportBanList(shown, 'new'), (error) => error === transferError);

// Transfers are made one at a time, also after one that failed: the second is only started once the
// first has ended, so together they cannot give a user more lists than they may have.
reset();
for (const id of [2, 3, 4]) addList(id, { owner: 'new' });
addList(1);
addList(5);
let release;
onTransferRead = () =>
  new Promise((resolve) => {
    release = resolve;
  });
const both = [
  transferExportBanList(shown, 'new'),
  transferExportBanList({ id: 5, owner: 'owner' }, 'new')
];
await new Promise(setImmediate);
assert.deepStrictEqual(calls, [['begin'], ['lock lists', 'new'], ['lock', 1]]);
onTransferRead = null;
release();
assert.deepStrictEqual(await Promise.all(both), [
  { outcome: 'transferred' },
  { outcome: 'no_room', listCount: 4 }
]);

console.log(
  "Admin operations on export ban lists passed: what CBL's key can see, removing one, removing those outside the limits until a ban list is gone, and transfers, one at a time, with every outcome."
);
