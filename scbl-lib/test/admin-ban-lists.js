import assert from 'assert';

import * as playerIDs from '../player-ids.js';
import sourceKey from '../utils/ban-list-source-key.js';
import isSameBattlemetricsID, { normaliseBattlemetricsID } from '../utils/battlemetrics-id.js';
import logText from '../utils/log-text.js';
import loadAdmin from './helpers/load-admin.js';

// Check the admin operations on organisations and ban lists (scbl-lib/admin) on their own, without a
// database: their messages in plain text and marked up, creating an organisation with its first
// list, and saving a changed list. The Discord bot's tests check them in its commands. The database
// is a stand-in that records what is sent to it.

const Op = { ne: Symbol('ne') };
const QueryTypes = { SELECT: 'SELECT' };

// What was sent to the database, in order, with the transaction it was in, if any.
let calls;
// The ban lists, organisations and export ban lists there are.
let banLists;
let organisations;
let exportBanLists;
// Whether a ban importer run holds its run lock, the paused lists' rows, and the paused lists whose
// players the importer has settled.
let importerRunning;
let pausedRows;
let settled;
// What a remote list's host answers with, and the error the next ban list created fails with.
let remoteFile;
let createError;

function reset() {
  calls = [];
  banLists = [];
  organisations = [];
  exportBanLists = [];
  importerRunning = false;
  pausedRows = [];
  settled = [];
  remoteFile = '';
  createError = null;
}

// Whether a record matches a where clause, as far as these operations' queries go.
const matches = (record, where) =>
  Object.entries(where).every(([field, condition]) =>
    condition !== null && typeof condition === 'object'
      ? record[field] !== condition[Op.ne]
      : record[field] === condition
  );

let transactions = 0;
const sequelize = {
  async transaction(work) {
    const id = ++transactions;
    calls.push(['begin']);
    try {
      const result = await work({ id });
      calls.push(['commit']);
      return result;
    } catch (error) {
      calls.push(['rollback']);
      throw error;
    }
  },
  async query(sql, { replacements, transaction } = {}) {
    const statement = sql.replace(/\s+/g, ' ').trim();
    if (statement.startsWith('UPDATE SteamUsers')) {
      assert.ok(transaction);
      calls.push(['queue players', [...replacements.banListIDs]]);
      return;
    }
    assert.strictEqual(statement, 'UPDATE BanListSyncs SET replacePending = 1 WHERE banList = ?');
    assert.ok(transaction);
    calls.push(['mark source changed', ...replacements]);
  }
};

const stubs = {
  axios: {
    default: { create: () => ({}), get: async () => ({ data: remoteFile }) }
  },
  'scbl-lib/config': { BATTLEMETRICS_API_KEY: 'test-key' },
  'scbl-lib/player-ids': playerIDs,
  'scbl-lib/utils': { isSameBattlemetricsID, logText, normaliseBattlemetricsID, sourceKey },
  'scbl-lib/db': {
    sequelize,
    async isRunLockHeld() {
      calls.push(['run lock?']);
      return importerRunning;
    }
  },
  'scbl-lib/db/sequelize': { Op, QueryTypes },
  'scbl-lib/db/models': {
    Ban: {
      async destroy({ where, transaction }) {
        assert.ok(transaction);
        calls.push(['delete bans', [...where.banList]]);
      }
    },
    BanList: {
      findOne: async ({ where }) => banLists.find((banList) => matches(banList, where)) ?? null,
      async create(values, { transaction }) {
        assert.ok(transaction);
        calls.push(['create ban list', values]);
        if (createError) throw createError;
        return { id: 9, ...values };
      }
    },
    ExportBanList: {
      findAll: async ({ where }) => exportBanLists.filter((list) => matches(list, where))
    },
    ExportBanListConfig: {},
    Organisation: {
      findOne: async ({ where }) => organisations.find((row) => matches(row, where)) ?? null,
      async create(values, { transaction }) {
        assert.ok(transaction);
        calls.push(['create organisation', values]);
        return { id: 4, ...values };
      }
    }
  },
  'scbl-lib/db/importer-models': { BanListSync: {} },
  'scbl-lib/db/ban-list-suspensions': {
    isMissingTable: (error) => error?.original?.errno === 1146,
    readPausedBanLists: async () => pausedRows,
    readSettledPausedBanLists: async () => settled
  }
};
const {
  applyChanges,
  changeBanList,
  checkBanListName,
  checkBanListSource,
  checkBanListSourceUnused,
  checkOrganisationName,
  createOrganisation,
  parseBanListSource,
  parseDiscordLink,
  UserError
} = (await loadAdmin(stubs)).namespace;

const refusedWith = (message) => (error) => {
  assert.ok(error instanceof UserError, String(error));
  assert.strictEqual(error.message, message);
  return true;
};

// The messages are plain text without a style, and marked up in the one given, which names the way
// to save a source without checking it.
const STYLE = {
  bold: (text) => `[${text}]`,
  code: (text) => `{${text}}`,
  skipCheck: 'the other option'
};
for (const [options, name, list, link, skipCheck] of [
  [
    undefined,
    'Org *x*',
    'Main',
    'https://example.com/bans.txt',
    'the option to save without checking'
  ],
  [{ style: STYLE }, '[Org *x*]', '[Main]', '{https://example.com/bans.txt}', 'the other option']
]) {
  reset();
  const Organisation = { id: 2, name: 'Org *x*' };
  const source = 'https://example.com/a';
  banLists = [{ id: 5, name: 'Main', type: 'remote', source, organisation: 2, Organisation }];
  await assert.rejects(
    checkBanListName('Main', Organisation, options),
    refusedWith(`${name} already has a ban list called "Main".`)
  );
  await assert.rejects(
    checkBanListSourceUnused('remote', source, options),
    refusedWith(`That source is already used by ${name} / ${list} (#5).`)
  );
  assert.throws(
    () => parseBanListSource('remote', 'bans.txt', options),
    refusedWith(`Remote ban list sources must be a link, e.g. ${link}.`)
  );
  await assert.rejects(
    checkBanListSource('remote', source, options),
    refusedWith(
      `Fetched the link, but the file is empty. Use ${skipCheck} if the list is meant to be empty.`
    )
  );

  // The list being changed keeps its own name and source.
  await checkBanListName('Main', Organisation, { ...options, banList: banLists[0] });
  await checkBanListSourceUnused('remote', source, { ...options, banList: banLists[0] });
}

// An organisation's name must be its own, and its Discord link a link to a site, which can be left
// out or removed.
reset();
organisations = [{ id: 2, name: 'Org' }];
await assert.rejects(checkOrganisationName(''), refusedWith('The name cannot be blank.'));
await assert.rejects(
  checkOrganisationName('Org'),
  refusedWith('There is already an organisation called "Org".')
);
await checkOrganisationName('Org', organisations[0]);
await checkOrganisationName('Other');
assert.strictEqual(parseDiscordLink(null), undefined);
assert.strictEqual(parseDiscordLink(' None '), null);
assert.strictEqual(parseDiscordLink('discord.gg/abc'), 'https://discord.gg/abc');
assert.throws(() => parseDiscordLink('abc'), refusedWith('"abc" is not a valid link.'));

// An organisation and its first ban list are created in one transaction, so neither is without the
// other when one fails.
const first = { name: 'Main', type: 'remote', source: 'https://example.com/a' };
const creation = [
  ['begin'],
  ['create organisation', { name: 'New', discord: null }],
  ['create ban list', { ...first, organisation: 4 }]
];
reset();
const created = await createOrganisation({ name: 'New', discord: undefined, banList: first });
assert.deepStrictEqual([created.organisation.id, created.banList.id], [4, 9]);
assert.deepStrictEqual(calls, [...creation, ['commit']]);
reset();
createError = new Error('Connection lost');
await assert.rejects(
  createOrganisation({ name: 'New', discord: null, banList: first }),
  (error) => error === createError
);
assert.deepStrictEqual(calls, [...creation, ['rollback']]);

// Only the values that differ are set, and named for the log, a name as it is shown there.
const changed = { name: 'Old', discord: null };
assert.deepStrictEqual(applyChanges(changed, { name: 'New *x*', discord: undefined }), [
  'name "Old" → "New \\*x\\*"'
]);
assert.deepStrictEqual(applyChanges(changed, { name: 'New *x*', discord: 'https://a.b' }), [
  'discord none → "https://a.b"'
]);
assert.deepStrictEqual(changed, { name: 'New *x*', discord: 'https://a.b' });

// A ban list with a new name only is saved whether or not the importer is running, without moving
// its updatedAt.
const banList = {
  id: 5,
  type: 'battlemetrics',
  source: 'list',
  updatedAt: new Date('2026-10-29T11:30:00Z'),
  async save({ transaction, silent }) {
    assert.ok(transaction);
    calls.push(['save', silent ? 'silent' : 'moves updatedAt']);
  }
};
reset();
importerRunning = true;
assert.deepStrictEqual(await changeBanList(banList), { outcome: 'saved' });
assert.deepStrictEqual(calls, [['begin'], ['save', 'silent'], ['commit']]);

// One with a new source is not while the importer runs. Otherwise its bans are deleted and its
// players queued, it is saved, and its importer's row marked, in one transaction, after the check.
const newSource = { newSource: true, deleteBans: true };
reset();
importerRunning = true;
assert.deepStrictEqual(await changeBanList(banList, newSource), { outcome: 'importer_running' });
assert.deepStrictEqual(calls, [['run lock?']]);
const change = (...queued) => [
  ['run lock?'],
  ['begin'],
  ...queued,
  ['delete bans', [5]],
  ['save', 'moves updatedAt'],
  ['mark source changed', 5],
  ['commit']
];
reset();
assert.deepStrictEqual(await changeBanList(banList, newSource), { outcome: 'saved' });
assert.deepStrictEqual(calls, change(['queue players', [5]]));
// The players of a paused list are queued unless the importer has settled them without its bans.
reset();
pausedRows = [{ banList: 5, resumedAt: null }];
await changeBanList(banList, newSource);
assert.deepStrictEqual(calls, change(['queue players', [5]]));
reset();
pausedRows = [{ banList: 5, resumedAt: null }];
settled = [5];
await changeBanList(banList, newSource);
assert.deepStrictEqual(calls, change());
// A list with no bans to delete is marked all the same.
reset();
await changeBanList(banList, { newSource: true });
assert.deepStrictEqual(calls, [
  ['run lock?'],
  ['begin'],
  ['save', 'moves updatedAt'],
  ['mark source changed', 5],
  ['commit']
]);

console.log(
  'Admin operations on ban lists passed: messages plain and marked up, organisations created with their list, and a changed list saved, or not while the importer runs.'
);
