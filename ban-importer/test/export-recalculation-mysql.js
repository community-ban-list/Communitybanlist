import assert from 'assert';

// Run the export recalculation on a real MySQL, which export-recalculation.js, with its stand-in for
// the database, cannot: it checks which players a run takes, not what MySQL makes of the statements
// that claim players, take them off the queue and read what a recalculation went by, nor what
// happens when another transaction changes a player's bans at the same time. This one seeds made-up
// players, bans and export ban lists, runs the importer's own steps on them, and checks who is on
// each list, and who is queued, after each. It then makes changes at random, as the import and the
// bot do, and checks after each run of incremental mode that every list holds exactly the players
// findMembers finds.
//
// It needs an empty MySQL 8.0 database, given in TEST_DATABASE_URI, and TEST_DATABASE_REQUIRED makes
// it fail without one, as for scbl-lib/test/export-membership-mysql.js, which says more. It makes
// the tables there, drops them when it ends, and refuses a database that already has any. Without
// TEST_DATABASE_URI it does nothing and passes.
const TEST_DATABASE_URI = process.env.TEST_DATABASE_URI;
if (!TEST_DATABASE_URI) {
  if (process.env.TEST_DATABASE_REQUIRED) {
    console.error(
      'TEST_DATABASE_REQUIRED is set but TEST_DATABASE_URI is not, so the export recalculation checks on MySQL cannot run.'
    );
    process.exit(1);
  }
  console.log('Skipped the export recalculation checks on MySQL, as TEST_DATABASE_URI is not set.');
  process.exit(0);
}

// The modules read these when they load. The database is the test's own, the API keys are
// placeholders, as the test sends nothing to any API, and logging to Discord is off.
process.env.DATABASE_URI = TEST_DATABASE_URI;
process.env.BATTLEMETRICS_API_KEY = 'not-used-by-this-test';
process.env.STEAM_API_KEY = 'not-used-by-this-test';
process.env.UPDATE_EXPORT_BANS_BATCH_SIZE = '2';
process.env.IMPORTER_EXPORT_RECALCULATION = 'incremental';
process.env.GIT_SHA = 'aaa';
delete process.env.DISCORD_LOG_WEBHOOK;

const { default: sequelize, QueryTypes } = await import('scbl-lib/db/sequelize');
const { Organisation, BanList, SteamUser, Ban, ExportBanList, ExportBanListConfig, ExportBan } =
  await import('scbl-lib/db/models');
const { BanListSuspension, ImporterState } = await import('scbl-lib/db/importer-models');
const { findMembers } = await import('scbl-lib/db/export-membership');
const { Logger } = await import('scbl-lib/utils');
const { default: ExportBanManager } = await import('../src/export-ban-manager.js');
const { default: Core } = await import('../src/core.js');
const { expireBans } = await import('../src/expiry.js');
const { setRunLock } = await import('../src/run-control.js');
setRunLock({ isHeld: async () => true });

// Keep the lines that would be posted, and print none.
const posted = [];
Logger.verbose = (module, level, message) => {
  if (level === 1) posted.push(message);
};

const MODELS = [
  Organisation,
  BanList,
  SteamUser,
  Ban,
  ExportBanList,
  ExportBanListConfig,
  ExportBan,
  ImporterState,
  BanListSuspension
];
const select = (sql, replacements = []) =>
  sequelize.query(sql, { type: QueryTypes.SELECT, replacements });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (sql, replacements = [], transaction = null) =>
  sequelize.query(sql, { replacements, transaction });

// Players A to F.
const ID = Object.fromEntries(
  [...'ABCDEF'].map((letter, index) => [letter, `7656119800000000${index + 1}`])
);
const LETTER = Object.fromEntries(Object.entries(ID).map(([letter, id]) => [id, letter]));
const letters = (rows) =>
  rows
    .map((row) => LETTER[row.id ?? row.steamUser] ?? '?')
    .sort()
    .join('');

let bans = 0;
// Add a ban of a player on a ban list, given its age in days, and queue the player, as the import
// does, in one transaction.
const addBan = (letter, banList, { age = 0, expires = null, transaction = null } = {}) =>
  run(
    `INSERT INTO Bans (id, steamUser, banList, reason, expired, expires, created, createdAt, updatedAt)
     VALUES (?, ?, ?, 'Cheating', 0, ${expires ?? 'NULL'}, UTC_TIMESTAMP() - INTERVAL ? DAY, NOW(), NOW())`,
    [`${banList},${++bans}`, ID[letter], banList, age],
    transaction
  );
const queue = (players, transaction = null) =>
  run(
    'UPDATE SteamUsers SET lastRefreshedExport = NULL WHERE id IN (?)',
    [[...players].map((letter) => ID[letter])],
    transaction
  );
const changeBans = (players, change) =>
  sequelize.transaction(async (transaction) => {
    await change(transaction);
    await queue(players, transaction);
  });

const queued = async () =>
  letters(await select('SELECT id FROM SteamUsers WHERE lastRefreshedExport IS NULL'));
const claimed = async () =>
  letters(
    await select(
      "SELECT id FROM SteamUsers WHERE CAST(lastRefreshedExport AS CHAR) = '1000-01-01 00:00:00'"
    )
  );
// The players on an export ban list, as its export bans say.
const onList = async (list) =>
  letters(
    await select(
      "SELECT steamUser FROM ExportBans WHERE exportBanList = ? AND status != 'TO_BE_DELETED'",
      [list]
    )
  );
// Run the step, and give its counts.
let cycle = Date.now();
async function recalculate() {
  posted.length = 0;
  const counts = {};
  await ExportBanManager.updateExportBans(counts, { startedAt: ++cycle });
  return counts;
}
// Check that a run recalculated so many players for this reason.
async function expect(players, reason) {
  const counts = await recalculate();
  assert.deepStrictEqual([counts.players, counts.reason], [players, reason]);
  return counts;
}
// Call hook, once, after the step has read the export bans of a batch with the player.
const { findAll } = ExportBan;
function afterRead(letter, hook) {
  ExportBan.findAll = async function (options) {
    const rows = await findAll.call(this, options);
    const players = Object.getOwnPropertySymbols(options.where.steamUser).flatMap(
      (op) => options.where.steamUser[op]
    );
    if (players.includes(ID[letter])) {
      ExportBan.findAll = findAll;
      await hook();
    }
    return rows;
  };
}

const [{ tables }] = await select(
  'SELECT COUNT(*) AS tables FROM information_schema.tables WHERE table_schema = DATABASE()'
);
assert.strictEqual(tables, 0, 'TEST_DATABASE_URI names a database that already has tables');
// The first run after midnight in UTC recalculates every player, which the checks below do not
// expect, so when it is less than a minute away, they start after it. They take a few seconds.
const [{ seconds }] = await select(
  'SELECT TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), UTC_DATE() + INTERVAL 1 DAY) AS seconds'
);
if (seconds < 60) await wait((seconds + 1) * 1000);

try {
  for (const model of MODELS) await model.sync();
  await run(
    "INSERT INTO Organisations (id, name, createdAt, updatedAt) VALUES (1, 'Test', NOW(), NOW())"
  );
  await BanList.bulkCreate(
    [901, 902].map((id) => ({
      id,
      name: `Ban list ${id}`,
      type: 'custom',
      source: `${id}`,
      organisation: 1
    }))
  );
  await SteamUser.bulkCreate(Object.entries(ID).map(([letter, id]) => ({ id, name: letter })));
  // List 1 takes any ban, and list 2 only bans of at most 30 days on ban list 901, and expired
  // ones not at all.
  const settings = {
    type: 'remote',
    server: 'Test',
    owner: ID.A,
    defaultActivePoints: 3,
    defaultExpiredPoints: 1
  };
  await ExportBanList.bulkCreate([
    { ...settings, id: 1, name: 'One', threshold: 3, maxBanAge: 0 },
    { ...settings, id: 2, name: 'Two', threshold: 5, maxBanAge: 30 }
  ]);
  await ExportBanListConfig.create({
    exportBanList: 2,
    banList: 901,
    activePoints: 5,
    expiredPoints: 0
  });

  // The first run recalculates every player. New players start queued, and are taken off the queue
  // with the database's time.
  await addBan('A', 901);
  await addBan('B', 901, { age: 40 });
  await addBan('C', 902);
  assert.strictEqual(await queued(), 'ABCDEF');
  const first = await expect(6, 'no earlier recalculation of every player on record');
  assert.deepStrictEqual([first.queued, first.changed, first.missed], [6, 3, null]);
  assert.deepStrictEqual([await onList(1), await onList(2)], ['ABC', 'A']);
  assert.deepStrictEqual([await queued(), await claimed()], ['', '']);
  assert.deepStrictEqual(
    await select(
      'SELECT COUNT(*) AS players FROM SteamUsers WHERE ABS(TIMESTAMPDIFF(SECOND, lastRefreshedExport, UTC_TIMESTAMP())) < 60'
    ),
    [{ players: 6 }]
  );
  const { inputs } = (await ImporterState.findByPk('exportRecalculation')).value;
  assert.deepStrictEqual(
    [inputs.day, inputs.banLists],
    [(await select("SELECT DATE_FORMAT(UTC_DATE(), '%Y-%m-%d') AS day"))[0].day, [901, 902]]
  );

  // Then only the queued ones, and none when none are.
  await expect(0, null);
  await changeBans('D', (transaction) => addBan('D', 901, { transaction }));
  await expect(1, null);
  assert.deepStrictEqual([await onList(1), await onList(2), await queued()], ['ABCD', 'AD', '']);

  // A change made while the step waits to claim its player is seen by the read after the claim, so
  // the player is not queued again. The import holds the player's row until it commits.
  {
    await queue('E');
    let step;
    await changeBans('E', async (transaction) => {
      await queue('E', transaction);
      await addBan('E', 901, { transaction });
      step = recalculate();
      // Its failure is for the check below.
      step.catch(() => {});
      await wait(500);
    });
    assert.strictEqual((await step).players, 1);
    assert.deepStrictEqual([await onList(1), await queued()], ['ABCDE', '']);
  }

  // One committed after the read is not seen, and keeps its player queued, also when the player was
  // queued already, so the next run sees it. A claim is not taken off the queue by it meanwhile.
  await changeBans('EF', (transaction) => addBan('F', 902, { transaction }));
  afterRead('E', async () => {
    assert.strictEqual(await claimed(), 'EF');
    await changeBans('E', (transaction) =>
      run('DELETE FROM Bans WHERE steamUser = ?', [ID.E], transaction)
    );
  });
  await expect(2, null);
  assert.deepStrictEqual([await onList(1), await queued(), await claimed()], ['ABCDEF', 'E', '']);
  await expect(1, null);
  assert.deepStrictEqual([await onList(1), await queued()], ['ABCDF', '']);

  // One still open when the claims are released holds the release up until it commits, and then
  // keeps its player queued too.
  {
    await queue('E');
    let committed;
    afterRead(
      'E',
      () =>
        new Promise((resolve, reject) => {
          committed = changeBans('E', async (transaction) => {
            await addBan('E', 901, { transaction });
            await queue('E', transaction);
            // The step goes on while the transaction stays open.
            resolve();
            await wait(500);
          });
          committed.catch(reject);
        })
    );
    await expect(1, null);
    await committed;
    assert.deepStrictEqual([await onList(1), await queued()], ['ABCDF', 'E']);
    await expect(1, null);
    assert.deepStrictEqual([await onList(1), await queued()], ['ABCDEF', '']);
  }

  // The players of a run that ended before it released its claims are still queued.
  await changeBans('A', (transaction) =>
    run('DELETE FROM Bans WHERE steamUser = ?', [ID.A], transaction)
  );
  afterRead('A', () => {
    throw new Error('killed');
  });
  await assert.rejects(recalculate(), /killed/);
  assert.deepStrictEqual([await claimed(), await onList(1)], ['A', 'ABCDEF']);
  await expect(1, null);
  assert.deepStrictEqual([await claimed(), await onList(1)], ['', 'BCDEF']);

  // Bans deleted by hand, with their players' points left, are followed by the step that clears the
  // points of players left with no bans, which queues them.
  await run('UPDATE SteamUsers SET reputationPoints = 3 WHERE id = ?', [ID.C]);
  await run('DELETE FROM Bans WHERE steamUser = ?', [ID.C]);
  await Core.clearOrphanedUsers();
  assert.strictEqual(await queued(), 'C');
  await expect(1, null);
  assert.strictEqual(await onList(1), 'BDEF');
  // It queues each once.
  await Core.clearOrphanedUsers();
  assert.strictEqual(await queued(), '');

  // The expiry step queues the players of the bans it marks expired.
  await changeBans('A', (transaction) =>
    addBan('A', 902, { expires: 'UTC_TIMESTAMP() - INTERVAL 1 MINUTE', transaction })
  );
  await expect(1, null);
  assert.strictEqual(await onList(1), 'ABDEF');
  await expireBans();
  assert.strictEqual(await queued(), 'A');
  await expect(1, null);
  assert.strictEqual(await onList(1), 'BDEF');

  // Each change that can change any player's export bans has every player recalculated once. A
  // list's updatedAt has whole seconds, so each save of one here is a second or more after the
  // last.
  const LISTS = 'export ban lists or their configs changed';
  const nextSecond = () => wait(1100);
  const one = await ExportBanList.findByPk(1);
  await nextSecond();
  await one.update({ threshold: 6 });
  await expect(6, LISTS);
  assert.strictEqual(await onList(1), '');
  await nextSecond();
  await one.update({ threshold: 7 });
  await one.update({ threshold: 6 });
  await expect(6, LISTS);
  await expect(0, null);
  await nextSecond();
  await one.update({ threshold: 3 });
  await expect(6, LISTS);
  assert.strictEqual(await onList(1), 'BDEF');
  const [config] = await ExportBanListConfig.findAll();
  const { exportBanList, banList, activePoints, expiredPoints } = config;
  await config.destroy();
  await ExportBanListConfig.create({ exportBanList, banList, activePoints, expiredPoints });
  await expect(6, LISTS);
  await ExportBanList.create({ ...settings, id: 3, name: 'Three', threshold: 3, maxBanAge: 0 });
  await expect(6, LISTS);
  assert.strictEqual(await onList(3), 'BDEF');
  await BanListSuspension.create({
    banList: 902,
    suspendedAt: new Date(),
    suspendedBy: 'Test'
  });
  await expect(6, 'ban lists paused or counting again');
  assert.strictEqual(await onList(1), 'BDE');
  await BanListSuspension.destroy({ where: {} });
  await expect(6, 'ban lists paused or counting again');
  assert.strictEqual(await onList(1), 'BDEF');
  await BanList.destroy({ where: { id: 902 } });
  await expect(6, 'ban lists added or removed');
  assert.strictEqual(await onList(1), 'BDE');
  await expect(0, null);

  // So does one that was undone again before the next run, here a config added while a run went on
  // and deleted after it, though that run then reads what the last one did.
  await queue('D');
  let added;
  afterRead('D', async () => {
    added = await ExportBanListConfig.create({
      exportBanList: 3,
      banList: 901,
      activePoints: 0,
      expiredPoints: 0
    });
  });
  await expect(1, null);
  await added.destroy();
  await expect(6, LISTS);
  await expect(0, null);

  // Export bans changed by hand are found by the hourly check, which corrects and posts them, and
  // not by the runs before it.
  await run('DELETE FROM ExportBans WHERE steamUser = ? AND exportBanList = 1', [ID.B]);
  await expect(0, null);
  const state = await ImporterState.findByPk('exportRecalculation');
  await ImporterState.upsert({
    name: 'exportRecalculation',
    value: { ...state.value, startedAt: new Date(cycle - 61 * 60 * 1000).toISOString() }
  });
  assert.strictEqual((await expect(6, 'the hourly check')).missed, 1);
  assert.strictEqual(await onList(1), 'BDE');
  assert.match(
    posted.join('\n'),
    new RegExp(`^Corrected the export bans of 1 player, .*: ${ID.B}\\.`)
  );
  await expect(0, null);

  // Changes made at random, some while the step runs, each queueing its player, keep every list as
  // findMembers finds it once a run finds nobody queued. The numbers come from a fixed seed, so
  // each run of this test makes the same changes.
  let seed = 20261227;
  const random = (count) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * count);
  };
  const randomChange = () => {
    const letter = 'ABCDEF'[random(6)];
    return changeBans(letter, (transaction) =>
      random(2) === 0
        ? addBan(letter, 901, { age: random(2) * 40, transaction })
        : run('DELETE FROM Bans WHERE steamUser = ? LIMIT 1', [ID[letter]], transaction)
    );
  };
  const settled = [];
  for (const list of await ExportBanList.findAll({ raw: true }))
    settled.push({
      list,
      configs: await ExportBanListConfig.findAll({ where: { exportBanList: list.id }, raw: true })
    });
  let changed = 0;
  for (let round = 0; round < 40; round++) {
    for (let changes = random(4); changes > 0; changes--) await randomChange();
    afterRead('ABCDEF'[random(6)], randomChange);
    const counts = await recalculate();
    ExportBan.findAll = findAll;
    assert.strictEqual(counts.reason, null);
    changed += counts.changed;
    if ((await queued()) !== '') await expect((await queued()).length, null);
    for (const { list, configs } of settled) {
      const members = (await findMembers(list, configs)).map((id) => ({ id }));
      assert.strictEqual(
        await onList(list.id),
        letters(members),
        `Round ${round}, list ${list.id}`
      );
    }
  }
  assert.ok(changed > 20, `Only ${changed} players' export bans changed`);
} finally {
  for (const model of [...MODELS].reverse()) await model.drop();
  await sequelize.close();
}

console.log(
  'Export recalculation checks on MySQL passed: players claimed, released and kept queued around changes made at the same time, every player recalculated after each change that can change any, players missed found by the hourly check, and every list right after changes at random.'
);
