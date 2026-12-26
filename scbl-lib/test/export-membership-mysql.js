import assert from 'assert';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

// Run the statements that decide who is on an export ban list on a real MySQL, which the other
// export membership test, with its stand-in for Sequelize, cannot: it checks their text, not what
// MySQL makes of it. This one seeds made-up bans, ban lists, export ban lists and configs, with the
// edge cases the rule has, and checks the players each statement finds against the players worked
// out by hand below. Some of the lists score alike, which the importer's statement works out once
// for all of them, and some only look alike. It then checks lists made at random, many of which
// score alike, against findMembers, which works out each list alone, and runs
// scripts/compare-export-membership.js on the rows worked out by hand.
//
// It needs an empty MySQL 8.0 database, given in TEST_DATABASE_URI as
// mysql://<user>:<password>@<host>:3306/<database>, which the pull request checks start for it. It
// makes the tables there, and drops them when it ends. It refuses a database that already has
// tables, so it can never change one that holds anything. Without TEST_DATABASE_URI it does nothing
// and passes, as in the Test job and the image builds, which have no database. The job that starts
// a database for it also sets TEST_DATABASE_REQUIRED, with which a missing TEST_DATABASE_URI fails
// the test instead, so that job can't pass without running the checks.
const TEST_DATABASE_URI = process.env.TEST_DATABASE_URI;
if (!TEST_DATABASE_URI) {
  if (process.env.TEST_DATABASE_REQUIRED) {
    console.error(
      'TEST_DATABASE_REQUIRED is set but TEST_DATABASE_URI is not, so the export membership checks on MySQL cannot run.'
    );
    process.exit(1);
  }
  console.log('Skipped the export membership checks on MySQL, as TEST_DATABASE_URI is not set.');
  process.exit(0);
}

// The modules read these when they load. The database is the test's own, and the API keys are
// placeholders, as the models need one to load and the test sends nothing to any API. Logging to
// Discord is off.
process.env.DATABASE_URI = TEST_DATABASE_URI;
process.env.BATTLEMETRICS_API_KEY = 'not-used-by-this-test';
process.env.STEAM_API_KEY = 'not-used-by-this-test';
delete process.env.DISCORD_LOG_WEBHOOK;

const { default: sequelize, QueryTypes } = await import('../db/sequelize.js');
const { Organisation, BanList, SteamUser, Ban, ExportBanList, ExportBanListConfig, ExportBan } =
  await import('../db/models/index.js');
const { SCORING_FIELDS, countMembers, countPlayersWithBans, findMembers, membershipForPlayers } =
  await import('../db/export-membership.js');

const select = (sql, replacements = []) =>
  sequelize.query(sql, { type: QueryTypes.SELECT, replacements });
const run = (sql, replacements = []) => sequelize.query(sql, { replacements });

// The players, by letter. Each is a SteamID64, which can be on a list: O has the lowest there is,
// and P the highest.
const PLAYERS = {
  ...Object.fromEntries(
    [...'ABCDEFGHIJKLMNQR'].map((letter, index) => [
      letter,
      `765611980000000${String(index + 1).padStart(2, '0')}`
    ])
  ),
  O: '76561197960265729',
  P: '76561202255233023'
};
// Players whose IDs are not SteamID64s, which can never be on a list however many bans they have:
// an EOS ID, the IDs just outside the SteamID64 range, 17 characters that are not all digits, 16
// digits, and 17 digits in the range followed by a line break. MySQL's regular expression takes
// that last one, as its $ also matches before a final line break, so only the length check keeps
// it off.
const NOT_EXPORTABLE = [
  '0123456789abcdef0123456789abcdef',
  '76561197960265728',
  '76561202255233024',
  '7656119800000000a',
  '7656119800000001',
  '76561198000000077\n'
];
// The owner of the export ban lists, who has no bans.
const OWNER = '76561198000000099';
const steamUsers = [...Object.values(PLAYERS), ...NOT_EXPORTABLE];

// The ban lists. Their IDs are ones no export ban list has, so a statement that took a config's ban
// list for its export ban list would find no export ban list for it. Ban list 904 is the one paused
// in the checks that leave out paused ban lists.
const BAN_LISTS = [901, 902, 903, 904];
const PAUSED = 904;

// Each player's bans, as [ban list, age, expired, expiry]. The age is in UTC days, as the rule
// counts it: a ban of age 2 was created at noon two days ago. 'null' is a ban with no created
// time, 'day 30 start' one created at midnight 30 days ago, 'day 31 end' one created a second
// before that, and 'future' one created tomorrow. Expired may be NULL, which counts as not
// expired. The expiry is NULL unless it is given: 'passed', an hour ago, or 'to come', in 30 days.
//
// The rule goes by the expired flag alone, so Q's ban counts as active although its expiry has
// passed, as a ban's does until the importer marks it expired, and so does R's, whose expiry is to
// come. C's ban, whose flag is NULL, also counts as active although its expiry has passed. A rule
// that went by the expiry as well would take Q off lists 1, 2, 9, 15, 16, 17, 23 and 25, and put
// it on lists 11 and 12, one that read it the wrong way round would do so to R, and one that went
// by the expiry only when the flag is NULL would do so to C. So a change like these to how expiry
// is decided (EXPIRED in export-membership.js) must change what C, Q and R are expected on.
const BANS = {
  A: [
    [901, 1, false],
    [901, 2, false],
    [902, 3, false]
  ],
  B: [
    [901, 5, true],
    [901, 5, true],
    [901, 5, true]
  ],
  C: [[901, 1, null, 'passed']],
  D: [[902, 'null', false]],
  E: [[901, 'day 30 start', false]],
  F: [[901, 'day 31 end', false]],
  G: [[901, 'future', false]],
  H: [
    [904, 2, false],
    [901, 1, true]
  ],
  I: [[903, 400, false]],
  J: [
    [902, 10, true],
    [903, 10, true]
  ],
  K: [],
  L: [
    [901, 1, false],
    [901, 1, false]
  ],
  M: [
    [901, 1, false],
    [901, 1, true]
  ],
  N: [
    [901, 20, true],
    [902, 20, false],
    [904, 20, false]
  ],
  O: [[901, 1, false]],
  P: [[901, 1, false]],
  Q: [[901, 1, false, 'passed']],
  R: [[901, 1, false, 'to come']]
};

// When a ban of each age was created, in SQL, from the UTC day the bans are seeded on.
function createdSQL(age) {
  if (age === 'null') return 'NULL';
  if (age === 'day 30 start') return 'UTC_DATE() - INTERVAL 30 DAY';
  if (age === 'day 31 end') return 'UTC_DATE() - INTERVAL 30 DAY - INTERVAL 1 SECOND';
  if (age === 'future') return 'UTC_DATE() + INTERVAL 1 DAY + INTERVAL 1 HOUR';
  return `UTC_DATE() - INTERVAL ${Number(age)} DAY + INTERVAL 12 HOUR`;
}

// When a ban expires, in SQL, from the UTC time the bans are seeded at.
function expiresSQL(expiry) {
  if (expiry === 'passed') return 'UTC_TIMESTAMP() - INTERVAL 1 HOUR';
  if (expiry === 'to come') return 'UTC_TIMESTAMP() + INTERVAL 30 DAY';
  assert.strictEqual(expiry, undefined, `Unknown expiry ${expiry}`);
  return 'NULL';
}

// The export ban lists, each with its settings as [threshold, default active points, default
// expired points, maxBanAge], its configs as [ban list, active points, expired points], and the
// players on it: with every ban counted, and with the bans of ban list 904 left out (paused), where
// that differs. Some settings and configs are ones the website refuses now, such as negative
// points, but the columns can hold them. The players were worked out by hand from the rule in
// export-membership.js, not by running it.
const EXPORT_BAN_LISTS = [
  {
    // Any age, the default points and no configs. A ban whose expired is NULL counts as not
    // expired (C), one with no created time counts at any age (D), and each expired ban scores
    // (B). The players whose IDs are not SteamID64s are on no list.
    settings: [3, 3, 1, 0],
    configs: [],
    members: 'ABCDEFGHILMNOPQR',
    paused: 'ABCDEFGILMNOPQR'
  },
  {
    // Bans up to 30 days old: a ban created at the start of the 30th day back counts (E), one a
    // second older does not (F), nor does one with no created time (D) or one 400 days old (I). A
    // ban created tomorrow counts (G).
    settings: [3, 3, 1, 30],
    configs: [],
    members: 'ABCEGHLMNOPQR',
    paused: 'ABCEGLMNOPQR'
  },
  {
    // Active points count once for each ban list (L has two active bans on one, 3 points), and
    // expired points for each expired ban, also next to an active ban on the same list (M).
    settings: [4, 3, 1, 0],
    configs: [],
    members: 'AHMN',
    paused: 'AMN'
  },
  {
    // Configs: of several for one ban list, the largest active points count and every one's
    // expired points add up, duplicates too (ban list 901: 4 active and 3 expired points). A
    // config whose active points are NULL takes the list's default (ban list 902, which A and N
    // need), and ban list 904 has no config, so it takes the defaults (which N needs). Ban list
    // 903's 0/0 config decides no place here; list 11 has one that does, and a config with NULL
    // expired points.
    settings: [5, 1, 0, 0],
    configs: [
      [901, 2, 1],
      [901, 2, 1],
      [901, 4, 1],
      [902, null, null],
      [903, 0, 0]
    ],
    members: 'ABMN',
    paused: 'ABM'
  },
  {
    // With no threshold, no one qualifies.
    settings: [null, 3, 1, 0],
    configs: [],
    members: ''
  },
  {
    // With no default points, a ban list without a config scores NULL, which counts as nothing next
    // to the points of other ban lists, but alone leaves the player off the list.
    settings: [1, null, null, 0],
    configs: [[902, 5, 5]],
    members: 'ADJN'
  },
  {
    // A threshold of 0, and negative points. Points can add up to less than nothing, which keeps
    // A, B and H off it.
    settings: [0, 3, 1, 0],
    configs: [[901, -5, -5]],
    members: 'DIJN',
    paused: 'DIJ'
  },
  {
    // The largest threshold and points MySQL's INT columns hold.
    settings: [2147483647, 3, 1, 0],
    configs: [[903, 2147483647, 1]],
    members: 'I'
  },
  {
    // Bans up to 1 day old: of A's bans 1, 2 and 3 days old, only the first counts.
    settings: [3, 3, 1, 1],
    configs: [],
    members: 'ACGLMOPQR'
  },
  {
    // With no maxBanAge, no ban counts.
    settings: [1, 3, 1, null],
    configs: [],
    members: ''
  },
  {
    // Configs with NULL and 0 points. Ban list 901's config has active points and NULL expired
    // points, and takes the list's default for those only: 2 active points, which keep C, E, F, G,
    // L, O, P, Q and R off it, and 3 expired points, which B and M need. Ban list 903's 0/0 config
    // scores nothing rather than the defaults, which keeps I off it.
    settings: [3, 3, 3, 0],
    configs: [
      [901, 2, null],
      [903, 0, 0]
    ],
    members: 'ABDHJMN'
  },
  {
    // An expired ban scores 0 active points, which beat negative ones. M has an active and an
    // expired ban on ban list 901, so scores 0 active points there rather than -5, and is on it
    // with the expired ban's 2 points.
    settings: [0, 3, 1, 0],
    configs: [[901, -5, 2]],
    members: 'BDHIJMN'
  },
  {
    // A maxBanAge of -1 counts only bans created on a later day than today (G), not bans of any
    // age, as 0 does.
    settings: [3, 3, 1, -1],
    configs: [],
    members: 'G'
  },
  {
    // A negative threshold, which players whose points add up to less than nothing can reach: C,
    // E, F, G, L, M, O, P, Q and R have -2 points, while B, with -6, is off it. K has no bans, so
    // is on no list whatever its threshold.
    settings: [-3, 3, 1, 0],
    configs: [[901, -2, -2]],
    members: 'ACDEFGHIJLMNOPQR'
  },
  // The lists from here on score as an earlier list does, which the importer's statement works out
  // once for both, or only look as if they do, and must not be worked out together.
  {
    // List 1's settings, and no configs: list 1's players.
    settings: [3, 3, 1, 0],
    configs: [],
    members: 'ABCDEFGHILMNOPQR',
    paused: 'ABCDEFGILMNOPQR'
  },
  {
    // List 1's settings, and a config with its default points: list 1's players.
    settings: [3, 3, 1, 0],
    configs: [[901, 3, 1]],
    members: 'ABCDEFGHILMNOPQR',
    paused: 'ABCDEFGILMNOPQR'
  },
  {
    // List 1's settings, and two configs for ban list 902 that come to its defaults together:
    // NULL points, which are the defaults, and fewer active points with 0 expired points. The
    // largest active points are 3 and the expired points add up to 1, so list 1's players.
    settings: [3, 3, 1, 0],
    configs: [
      [902, null, null],
      [902, 2, 0]
    ],
    members: 'ABCDEFGHILMNOPQR',
    paused: 'ABCDEFGILMNOPQR'
  },
  {
    // List 3's settings, and two configs for ban list 901, each with the default points. Their
    // expired points add up to 2, not 1, which puts B on it with 6 points, where list 3 does not
    // hold B. Each config alone has the defaults, so the configs must be combined before they are
    // compared with them.
    settings: [4, 3, 1, 0],
    configs: [
      [901, 3, 1],
      [901, 3, 1]
    ],
    members: 'ABHMN',
    paused: 'ABMN'
  },
  {
    // A threshold of 0, no default points and no configs. A ban list scores NULL active points
    // where a player has only active bans, and NULL expired points where they have only expired
    // ones, and 0 for the other kind. A player whose points of one kind are NULL on every ban list
    // has a NULL sum, which reaches no threshold. Only H, M and N have both kinds of ban.
    settings: [0, null, null, 0],
    configs: [],
    members: 'HMN',
    paused: 'MN'
  },
  {
    // The same settings with a 0/0 config for ban list 902, whose bans then score 0 of both
    // kinds, which puts A, D and J on it. 0 is not NULL, so the config does not come to the
    // defaults, which a comparison with = rather than <=> would take it to.
    settings: [0, null, null, 0],
    configs: [[902, 0, 0]],
    members: 'ADHJMN',
    paused: 'ADJMN'
  },
  {
    // List 19's settings, NULLs included, and no configs: list 19's players.
    settings: [0, null, null, 0],
    configs: [],
    members: 'HMN',
    paused: 'MN'
  },
  {
    // 2 default active points, and a config with NULL active points, which take the default, and
    // the default expired points. It is the first of the lists with these settings, so its players
    // are worked out for list 24 too.
    settings: [3, 2, 1, 0],
    configs: [[901, null, 1]],
    members: 'ABHMN',
    paused: 'ABMN'
  },
  {
    // List 1's settings but for 0 expired points, which takes B off it.
    settings: [3, 3, 0, 0],
    configs: [],
    members: 'ACDEFGHILMNOPQR',
    paused: 'ACDEFGILMNOPQR'
  },
  {
    // List 22's settings, and no configs: list 22's players.
    settings: [3, 2, 1, 0],
    configs: [],
    members: 'ABHMN',
    paused: 'ABMN'
  },
  {
    // List 23's settings, and two configs for ban list 901 with the default points. With 0 expired
    // points, theirs add up to the default, so list 23's players.
    settings: [3, 3, 0, 0],
    configs: [
      [901, 3, 0],
      [901, 3, 0]
    ],
    members: 'ACDEFGHILMNOPQR',
    paused: 'ACDEFGILMNOPQR'
  },
  {
    // List 3's settings, and two configs for ban list 901 with the default active points, one with
    // NULL expired points, which take the default, and one with the default. Their expired points
    // add up to 2, so list 18's players. Left as NULL, they would add up to the default, 1.
    settings: [4, 3, 1, 0],
    configs: [
      [901, 3, null],
      [901, 3, 1]
    ],
    members: 'ABHMN',
    paused: 'ABMN'
  },
  {
    // List 1's settings, and a config for ban list 901 with fewer active points and the default
    // expired points. 2 active points there take C, E, F, G, L, O, P, Q and R off it.
    settings: [3, 3, 1, 0],
    configs: [[901, 2, 1]],
    members: 'ABDHIMN',
    paused: 'ABDIMN'
  },
  {
    // List 3's settings, and two configs for ban list 901: one with NULL points, which take the
    // defaults, and one with the default points. Their expired points add up to 2, so list 18's
    // players. A grouping that left out a config whose points are both NULL, or combined only
    // configs with the same stored points, would find they come to the defaults, as each does
    // alone, and give it list 3's players.
    settings: [4, 3, 1, 0],
    configs: [
      [901, null, null],
      [901, 3, 1]
    ],
    members: 'ABHMN',
    paused: 'ABMN'
  }
].map((list, index) => ({ id: index + 1, ...list }));

// The players with two or more bans as countPlayersWithBans counts them: one for each ban list
// with a ban that has not expired, and one for each expired ban.
const TWO_BANS = { members: 'ABHJMN', paused: 'ABJMN' };

// The players of a list as Steam IDs, in order, with the bans of paused lists left out or not.
const expected = ({ members, paused = members }, leaveOutPaused) =>
  [...(leaveOutPaused ? paused : members)].map((letter) => PLAYERS[letter]).sort();
const sorted = (steamUserIDs) => [...steamUserIDs].sort();

// The tables the test makes, in the order they are made, and dropped in the reverse order, as the
// later ones have foreign keys to the earlier ones.
const MODELS = [
  Organisation,
  BanList,
  SteamUser,
  Ban,
  ExportBanList,
  ExportBanListConfig,
  ExportBan
];

// Make the tables as the services make them (scbl-lib/db/connect.js), and add the rows.
async function seed() {
  for (const model of MODELS) await model.sync();
  // Configs made before they had to have both points can hold NULLs, as sync() does not change a
  // table it finds, and the rule gives such a config the list's defaults. So the test's table
  // takes NULLs too.
  await run(
    'ALTER TABLE ExportBanListConfigs MODIFY activePoints INT NULL, MODIFY expiredPoints INT NULL'
  );
  // The paused ban lists, which the importer's migration 004 keeps, as the comparison script reads
  // them.
  await run(`
    CREATE TABLE BanListSuspensions (
      banList INTEGER NOT NULL PRIMARY KEY,
      suspendedAt DATETIME(3) NOT NULL,
      suspendedBy VARCHAR(100) NOT NULL,
      reason VARCHAR(500) NULL,
      resumedAt DATETIME(3) NULL,
      FOREIGN KEY (banList) REFERENCES BanLists (id) ON DELETE CASCADE
    )
  `);

  await run(
    "INSERT INTO Organisations (id, name, createdAt, updatedAt) VALUES (1, 'Test organisation', NOW(), NOW())"
  );
  for (const id of BAN_LISTS)
    await run(
      'INSERT INTO BanLists (id, name, type, organisation, createdAt, updatedAt) VALUES (?, ?, ?, 1, NOW(), NOW())',
      [id, `Test ban list ${id}`, 'battlemetrics']
    );
  for (const id of [...steamUsers, OWNER])
    await run('INSERT INTO SteamUsers (id, createdAt, updatedAt) VALUES (?, NOW(), NOW())', [id]);
  await addLists(EXPORT_BAN_LISTS);
}

// Add export ban lists, with their settings and configs.
async function addLists(lists) {
  for (const { id, settings } of lists)
    await run(
      `INSERT INTO ExportBanLists (id, name, owner, ${SCORING_FIELDS.join(', ')}, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
      [id, `Test export ban list ${id}`, OWNER, ...settings]
    );
  for (const { id, configs } of lists)
    for (const [banList, activePoints, expiredPoints] of configs)
      await run(
        `INSERT INTO ExportBanListConfigs (exportBanList, banList, activePoints, expiredPoints, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, NOW(), NOW())`,
        [id, banList, activePoints, expiredPoints]
      );
}

// Remove export ban lists, with their configs.
async function removeLists(lists) {
  const ids = lists.map(({ id }) => id);
  await run('DELETE FROM ExportBanListConfigs WHERE exportBanList IN (?)', [ids]);
  await run('DELETE FROM ExportBanLists WHERE id IN (?)', [ids]);
}

// Add the bans, in place of any there are. Their created and expiry times are worked out by MySQL,
// from the UTC time it is then.
async function seedBans() {
  await run('DELETE FROM Bans');
  const bans = [
    ...Object.entries(BANS).flatMap(([letter, bans]) =>
      bans.map((ban) => [PLAYERS[letter], ...ban])
    ),
    // Each player whose ID is not a SteamID64 has an active ban a day old on every ban list,
    // enough for most of the lists, so only their ID keeps them off.
    ...NOT_EXPORTABLE.flatMap((steamUser) =>
      BAN_LISTS.map((banList) => [steamUser, banList, 1, false])
    )
  ];
  let number = 0;
  for (const [steamUser, banList, age, expired, expiry] of bans)
    await run(
      `INSERT INTO Bans (id, created, expires, expired, reason, steamUser, banList, createdAt, updatedAt)
       VALUES (?, ${createdSQL(age)}, ${expiresSQL(expiry)}, ?, 'Made-up ban', ?, ?, NOW(), NOW())`,
      [`test-ban-${++number}`, expired, steamUser, banList]
    );
}

// Check every statement against the players worked out by hand, with every ban counted or with the
// bans of the paused ban list left out.
async function check(leaveOutPaused) {
  const excludedBanLists = leaveOutPaused ? [PAUSED] : [];
  const how = leaveOutPaused ? `with ban list ${PAUSED} paused` : 'with every ban list';

  // The importer's statement, run as the importer runs it: over all the players in batches, here
  // of 4, and in one batch. Each row is a new export ban.
  for (const batchSize of [4, steamUsers.length]) {
    const found = new Map(EXPORT_BAN_LISTS.map(({ id }) => [id, []]));
    for (let i = 0; i < steamUsers.length; i += batchSize) {
      const rows = await membershipForPlayers(steamUsers.slice(i, i + batchSize), {
        transaction: null,
        excludedBanLists
      });
      for (const row of rows) {
        assert.deepStrictEqual(
          { ...row },
          {
            id: `${row.steamUser},${row.exportBanList}`,
            status: 'TO_BE_CREATED',
            steamUser: row.steamUser,
            exportBanList: row.exportBanList
          }
        );
        assert.ok(found.has(row.exportBanList), `No export ban list ${row.exportBanList}`);
        found.get(row.exportBanList).push(row.steamUser);
      }
    }
    for (const list of EXPORT_BAN_LISTS)
      assert.deepStrictEqual(
        sorted(found.get(list.id)),
        expected(list, leaveOutPaused),
        `The importer's statement, in batches of ${batchSize}, for export ban list ${list.id} ${how}`
      );
  }

  // The count, and the players it counts, from each list's settings and configs as they are
  // stored.
  const stored = await select(`SELECT id, ${SCORING_FIELDS.join(', ')} FROM ExportBanLists`);
  const storedConfigs = await select(
    'SELECT exportBanList, banList, activePoints, expiredPoints FROM ExportBanListConfigs ORDER BY id'
  );
  for (const list of EXPORT_BAN_LISTS) {
    const settings = stored.find(({ id }) => id === list.id);
    const configs = storedConfigs.filter(({ exportBanList }) => exportBanList === list.id);
    assert.strictEqual(configs.length, list.configs.length);
    const players = expected(list, leaveOutPaused);
    assert.deepStrictEqual(
      sorted(await findMembers(settings, configs, { excludedBanLists })),
      players,
      `findMembers for export ban list ${list.id} ${how}`
    );
    assert.strictEqual(
      await countMembers(settings, configs, { excludedBanLists }),
      players.length,
      `countMembers for export ban list ${list.id} ${how}`
    );
  }

  assert.strictEqual(
    await countPlayersWithBans(2, { excludedBanLists }),
    expected(TWO_BANS, leaveOutPaused).length,
    `countPlayersWithBans(2) ${how}`
  );
}

// Lists made at random, to check that the importer's statement gives every list the players it
// would have alone. RANDOM_PLAYERS players with bans drawn at random are added first, next to the
// players above. Each round then adds RANDOM_LISTS lists, drawn so that many score alike and many
// only nearly do (see randomLists), checks the players the importer's statement finds on every
// list against those findMembers finds for it alone, with every ban list and with ban list 904
// paused, and removes the lists. The players and their bans are removed at the end. Everything is
// drawn the same way each time, from fixed seeds.
const RANDOM_ROUNDS = 40;
const RANDOM_LISTS = 30;
const FIRST_RANDOM_LIST = 101;
const RANDOM_PLAYERS = 150;

// Numbers from 0 to 1, drawn from a seed (mulberry32), and a value drawn from a list.
function randomNumbers(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const draw = (next, values) => values[Math.floor(next() * values.length)];

// The random players, with SteamID64s no hand-made player has, and their bans, as [ban list, age,
// expired] as in BANS, of the ages and flags that matter to the rule.
const randomPlayers = Array.from({ length: RANDOM_PLAYERS }, (_, index) =>
  String(76561198100000000n + BigInt(index))
);
function randomBans() {
  const next = randomNumbers(0);
  return randomPlayers.flatMap((steamUser) =>
    Array.from({ length: draw(next, [0, 1, 1, 2, 2, 3, 4]) }, () => [
      steamUser,
      draw(next, BAN_LISTS),
      draw(next, [1, 2, 5, 29, 'day 30 start', 'day 31 end', 400, 'null', 'future']),
      draw(next, [false, false, true, true, null])
    ])
  );
}

// A round's lists. Their settings are drawn from a few sets, and from sets that differ from one of
// those only by NULL in place of 0 in one field. Their configs are none, or drawn at random from
// points that often are the list's defaults or NULL, for ban lists that often repeat, or are one or
// two configs for one ban list, made to come to the defaults or to miss them only in a way that a
// grouping which combined them wrongly would take for the defaults:
// - the default active points and more, with expired points that add up to the default, which
//   would pass for the defaults if the least active points were taken rather than the largest;
// - active points of 1 and of the default less 1, which add up to the default, and whose largest
//   is not the default unless the default is 1, which would pass if they were added up;
// - the default active points twice, NULL expired points and the default expired points less
//   the default active points, which would pass if a NULL took the default active points;
// - NULL points, and one less active point than the default with no expired points, which come
//   to the defaults;
// - and the defaults themselves.
function randomLists(round) {
  const next = randomNumbers(round);
  const settings = Array.from({ length: 4 }, () => [
    draw(next, [null, -1, 0, 1, 3, 4, 6]),
    draw(next, [null, -2, 0, 1, 3]),
    draw(next, [null, 0, 1, 2]),
    draw(next, [null, -1, 0, 1, 30])
  ]);
  for (const listSettings of [...settings]) {
    const field = Math.floor(next() * listSettings.length);
    listSettings[field] = 0;
    settings.push(listSettings.map((value, index) => (index === field ? null : value)));
  }
  return Array.from({ length: RANDOM_LISTS }, (_, index) => {
    const listSettings = draw(next, settings);
    const [, active, expired] = listSettings;
    const banList = draw(next, BAN_LISTS);
    const part = draw(next, [0, 1, expired ?? 0]);
    const kind = draw(next, ['none', 'random', 'random', 'made', 'made', 'made']);
    let configs = [];
    if (kind === 'random' || (kind === 'made' && (active === null || expired === null)))
      configs = Array.from({ length: draw(next, [1, 1, 2, 3]) }, () => [
        draw(next, [901, 901, 902, 903, 904]),
        draw(next, [null, active, active, 0, 2, -1]),
        draw(next, [null, expired, expired, 0, 1])
      ]);
    else if (kind === 'made')
      configs = draw(next, [
        [
          [banList, active, part],
          [banList, active + 2, expired - part]
        ],
        [
          [banList, 1, part],
          [banList, active - 1, expired - part]
        ],
        [
          [banList, active, null],
          [banList, active, expired - active]
        ],
        [
          [banList, null, null],
          [banList, active - 1, 0]
        ],
        [[banList, active, expired]]
      ]);
    return { id: FIRST_RANDOM_LIST + index, settings: listSettings, configs };
  });
}

// Whether a list's configs for each ban list come to its defaults, worked out here as the rule
// combines them, with MySQL's NULLs: only to count the random lists the statement can work out
// together, so the check is known to cover them.
function comesToDefaults({ settings: [, defaultActivePoints, defaultExpiredPoints], configs }) {
  const byBanList = new Map();
  for (const [banList, activePoints, expiredPoints] of configs)
    byBanList.set(banList, [
      ...(byBanList.get(banList) ?? []),
      [activePoints ?? defaultActivePoints, expiredPoints ?? defaultExpiredPoints]
    ]);
  return [...byBanList.values()].every((points) => {
    const active = points.map(([value]) => value).filter((value) => value !== null);
    const expired = points.map(([, value]) => value).filter((value) => value !== null);
    const combinedActive = active.length > 0 ? Math.max(...active) : null;
    const combinedExpired = expired.length > 0 ? expired.reduce((a, b) => a + b, 0) : null;
    return combinedActive === defaultActivePoints && combinedExpired === defaultExpiredPoints;
  });
}

// Check the random lists, round by round. Returns how many of them had configs and shared a group
// with another list, and how many had configs that kept them apart.
async function checkRandomLists() {
  let groupedWithConfigs = 0;
  let keptApart = 0;
  const players = [...steamUsers, ...randomPlayers];
  for (const id of randomPlayers)
    await run('INSERT INTO SteamUsers (id, createdAt, updatedAt) VALUES (?, NOW(), NOW())', [id]);
  let number = 0;
  for (const [steamUser, banList, age, expired] of randomBans())
    await run(
      `INSERT INTO Bans (id, created, expires, expired, reason, steamUser, banList, createdAt, updatedAt)
       VALUES (?, ${createdSQL(age)}, NULL, ?, 'Made-up ban', ?, ?, NOW(), NOW())`,
      [`test-random-ban-${++number}`, expired, steamUser, banList]
    );
  try {
    for (let round = 1; round <= RANDOM_ROUNDS; round++) {
      const random = randomLists(round);
      const lists = [...EXPORT_BAN_LISTS, ...random];
      const groupOf = (list) =>
        comesToDefaults(list) ? JSON.stringify(list.settings) : `list ${list.id}`;
      for (const list of random) {
        if (list.configs.length === 0) continue;
        if (!comesToDefaults(list)) keptApart++;
        else if (lists.some((other) => other !== list && groupOf(other) === groupOf(list)))
          groupedWithConfigs++;
      }
      await addLists(random);
      try {
        for (const excludedBanLists of [[], [PAUSED]]) {
          const found = new Map(lists.map(({ id }) => [id, []]));
          for (const row of await membershipForPlayers(players, {
            transaction: null,
            excludedBanLists
          })) {
            assert.ok(found.has(row.exportBanList), `No export ban list ${row.exportBanList}`);
            found.get(row.exportBanList).push(row.steamUser);
          }
          for (const list of lists) {
            const settings = Object.fromEntries(
              SCORING_FIELDS.map((field, index) => [field, list.settings[index]])
            );
            const configs = list.configs.map(([banList, activePoints, expiredPoints]) => ({
              banList,
              activePoints,
              expiredPoints
            }));
            assert.deepStrictEqual(
              sorted(found.get(list.id)),
              sorted(await findMembers(settings, configs, { excludedBanLists })),
              `Random round ${round}, export ban list ${list.id} with settings ${JSON.stringify(
                list.settings
              )} and configs ${JSON.stringify(list.configs)}, ${
                excludedBanLists.length > 0
                  ? `with ban list ${PAUSED} paused`
                  : 'with every ban list'
              }`
            );
          }
        }
      } finally {
        await removeLists(random);
      }
    }
  } finally {
    await run('DELETE FROM Bans WHERE steamUser IN (?)', [randomPlayers]);
    await run('DELETE FROM SteamUsers WHERE id IN (?)', [randomPlayers]);
  }
  return { groupedWithConfigs, keptApart };
}

// How MySQL runs the importer's statement, which membershipForPlayers sends, caught on its way to
// MySQL. The checks above check its rows; this checks that MySQL reads the configs once and joins
// them in a hash table, as its hints ask (see CONFIG_JOIN_HINTS in export-membership.js), rather
// than looking them up for each ban and list, also with the server's block_nested_loop switch off.
// The switch is set for the session of one connection, which the transaction holds, and set back
// to the server's default before it is given back.
async function checkPlan() {
  const query = sequelize.query;
  let caught = null;
  sequelize.query = function (sql, options) {
    caught ??= { sql, options };
    return query.call(this, sql, options);
  };
  try {
    await membershipForPlayers(steamUsers, { transaction: null, excludedBanLists: [PAUSED] });
  } finally {
    sequelize.query = query;
  }
  await sequelize.transaction(async (transaction) => {
    try {
      for (const nestedLoops of ['on', 'off']) {
        await sequelize.query(`SET SESSION optimizer_switch = 'block_nested_loop=${nestedLoops}'`, {
          transaction
        });
        const [{ EXPLAIN: plan }] = await sequelize.query(`EXPLAIN FORMAT=TREE ${caught.sql}`, {
          type: QueryTypes.SELECT,
          transaction,
          replacements: caught.options.replacements
        });
        const how = `with block_nested_loop=${nestedLoops}:\n${plan}`;
        assert.match(
          plan,
          /hash join \(EBLC\.banList = B\.banList\), \(EBLC\.exportBanList = EBL\.id\)/,
          how
        );
        assert.match(plan, /Table scan on EBLC/, how);
        assert.doesNotMatch(plan, /lookup on EBLC/, how);
      }
    } finally {
      await sequelize.query("SET SESSION optimizer_switch = 'block_nested_loop=default'", {
        transaction
      });
    }
  });
}

// The comparison script, on the same rows, which must find that every list agrees.
const compare = () =>
  spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../../scripts/compare-export-membership.js', import.meta.url))],
    {
      env: { ...process.env, DATABASE_URI: TEST_DATABASE_URI },
      encoding: 'utf8',
      timeout: 60 * 1000
    }
  );

const [{ tables }] = await select(
  'SELECT COUNT(*) AS tables FROM information_schema.tables WHERE table_schema = DATABASE()'
);
if (Number(tables) !== 0) {
  console.error(
    `The database in TEST_DATABASE_URI has ${tables} tables. The test only runs on an empty database, as it makes and drops its own.`
  );
  await sequelize.close();
  process.exit(1);
}

try {
  await seed();
  // The bans' ages are UTC days, so the checks are made on the day the bans were seeded. If the day
  // changed meanwhile, which a failed check may be down to, they are seeded and checked again.
  const today = async () => String((await select('SELECT UTC_DATE() AS day'))[0].day);
  let randomLists = null;
  for (let attempt = 1; ; attempt++) {
    const day = await today();
    await seedBans();
    let failure = null;
    try {
      await check(false);
      await check(true);
      randomLists = await checkRandomLists();
    } catch (err) {
      failure = err;
    }
    if ((await today()) === day) {
      if (failure) throw failure;
      break;
    }
    assert.ok(attempt < 2, 'The UTC day changed during both attempts.');
  }
  // The random lists covered lists whose configs come to their defaults and that the statement
  // works out with another list, and lists whose configs keep them apart.
  assert.ok(randomLists.groupedWithConfigs >= 100, JSON.stringify(randomLists));
  assert.ok(randomLists.keptApart >= 100, JSON.stringify(randomLists));
  console.log(
    `Random lists: ${randomLists.groupedWithConfigs} with configs that come to their defaults worked out with another list, ${randomLists.keptApart} kept apart by their configs.`
  );
  await checkPlan();

  // The script reads the paused ban lists itself, so with none it counts every ban, and with ban
  // list 904 paused it leaves out its bans.
  for (const paused of [false, true]) {
    if (paused)
      await run(
        "INSERT INTO BanListSuspensions (banList, suspendedAt, suspendedBy) VALUES (?, UTC_TIMESTAMP(3), 'Test')",
        [PAUSED]
      );
    const result = compare();
    assert.strictEqual(
      result.status,
      0,
      `The comparison script failed:\n${result.stdout}${result.stderr}`
    );
    assert.match(
      result.stdout,
      new RegExp(`Compared ${EXPORT_BAN_LISTS.length} export ban lists, .*: every list agrees\\.`)
    );
    assert.strictEqual(
      result.stdout.includes(`Leaving out the bans of paused ban lists ${PAUSED}.`),
      paused
    );
  }
} finally {
  await run('DROP TABLE IF EXISTS BanListSuspensions');
  for (const model of [...MODELS].reverse()) await model.drop();
  await sequelize.close();
}

console.log(
  "Export membership checks on MySQL passed: every statement finds the players worked out by hand on every list, with and without a paused ban list, lists that score alike included, the importer's statement finds the players findMembers does on every random list, it hash-joins the configs, also with block_nested_loop off, and the comparison script finds that every list agrees."
);
