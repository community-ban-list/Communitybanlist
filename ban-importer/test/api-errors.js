import assert from 'assert';
import { readFile } from 'fs/promises';
import { inspect } from 'util';
import vm from 'vm';

// Exercise how Core handles failed BattleMetrics requests, without a database or network requests.
// steam-profiles.js checks how the Steam step handles failed Steam requests.
const logs = [];
// How far the steps said they had got, for the run's status, as [done, total, unit].
const progress = [];
let exportBans = [];
const dependencies = {
  'scbl-lib/db': { sequelize: {} },
  'scbl-lib/db/models': {
    ExportBan: {
      findAll: async () => exportBans,
      // Reading an export ban again finds it as it is.
      findOne: async ({ where }) => exportBans.find((exportBan) => exportBan.id === where.id)
    },
    ExportBanList: {},
    SteamUser: {}
  },
  'scbl-lib/db/sequelize': { Op: {} },
  'scbl-lib/utils': {
    createDiscordWebhookMessage() {},
    // core.js imports this from here once the change to Discord logging is merged.
    DELETED_WEBHOOK_CODES: [10015, 50027],
    isDiscordWebhookUrl: () => false,
    // The steps no longer post progress bars, as the run's status shows how far they have got, so
    // the logger has none to give them.
    Logger: { verbose: (...args) => logs.push(args) },
    sendDiscordWebhook() {}
  },
  'scbl-lib/config': { HOST: 'https://communitybanlist.example' },
  // The reputation steps' retries are checked in lock-retries.js.
  './apply-list.js': { retryOperation: (operation) => operation() },
  // The reputation points statement is checked in reputation-points.js.
  './paused-lists.js': { default: async () => ({ rows: [], suspended: [], excluded: [] }) },
  './reputation-points.js': { recalculatePoints: () => '' },
  './run-control.js': {
    checkRunLock: async () => {},
    stopIfRequested() {},
    reportProgress: (...args) => progress.push(args)
  }
};

// Waits are skipped.
const context = vm.createContext({
  setTimeout: (callback) => {
    setImmediate(callback);
  }
});
const source = await readFile(new URL('../src/core.js', import.meta.url), 'utf8');
const module = new vm.SourceTextModule(source, { context });
await module.link((specifier) => {
  const exports = dependencies[specifier];
  assert.ok(exports, `Unexpected dependency: ${specifier}`);
  return new vm.SyntheticModule(
    Object.keys(exports),
    function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    },
    { context }
  );
});
await module.evaluate();
const Core = module.namespace.default;

// An error as the API clients throw one: an ApiError, which never holds the request it was for, so
// the key is not in it. scbl-lib/test/battlemetrics.js and steam.js check that it is not.
function apiError(message, { status, ...details } = {}) {
  const err = Object.assign(new Error(message), { name: 'ApiError', status, ...details });
  if (status) err.response = { status, data: { errors: [] } };
  return err;
}

// The lines logged at level 1, which also go to Discord, as the logger shows them: an error passed
// after a message has its message added to it. Only errors are passed after a message, so the
// logger can describe them and print their stack traces. The lines each step starts or finishes
// with are left out.
function errorLines() {
  for (const [, , , ...extras] of logs)
    for (const extra of extras) assert.ok(extra instanceof Error, `Logged ${inspect(extra)}`);
  return logs
    .filter(([, level, message]) => level === 1 && !/^(Exporting|Finished)/.test(message))
    .map(([, , message, err]) => (err ? message + err.message : message));
}

// The arguments of the first line logged with the given start.
const logged = (start) => logs.find(([, , message]) => message.startsWith(start));

// An export ban, on a BattleMetrics list unless another is given, whose BattleMetrics requests
// call request(). They resolve with what the model would: 'created' or 'deleted' unless request()
// gives something else. An export ban an earlier run claimed has the battlemetricsID 'pending'.
const battlemetricsList = {
  id: 1,
  type: 'battlemetrics',
  battlemetricsID: 'bm-1',
  server: 'Server',
  name: 'List'
};
const remoteList = { id: 2, type: 'remote' };
let exportBanCount = 0;
const exportBan = (
  status,
  { list = battlemetricsList, request = () => {}, battlemetricsID = null } = {}
) => ({
  id: `${list.id},${++exportBanCount}`,
  status,
  battlemetricsID,
  ExportBanList: list,
  SteamUser: { id: '76561198000000001' },
  requests: 0,
  async createBattlemetricsBan() {
    this.requests++;
    return (await request()) || 'created';
  },
  async deleteBattlemetricsBan() {
    this.requests++;
    return (await request()) || 'deleted';
  },
  async save() {
    this.saved = true;
  },
  async destroy() {
    this.destroyed = true;
  }
});
// Resolves with what the step counted, copied into this context to compare it.
async function exportExportBans(...bans) {
  logs.length = 0;
  progress.length = 0;
  exportBans = bans;
  const counts = {};
  await Core.exportExportBans(counts);
  return JSON.parse(JSON.stringify(counts));
}

// The step's counts: how many export bans were queued, and how many were created, deleted and
// failed, in all and on BattleMetrics and remote lists, each given as [created, deleted, failed].
const exportCounts = (queued, [bmCreated, bmDeleted, bmFailed], [created, deleted, failed]) => ({
  queued,
  created: bmCreated + created,
  deleted: bmDeleted + deleted,
  failed: bmFailed + failed,
  remote: { created, deleted, failed },
  battlemetrics: { created: bmCreated, deleted: bmDeleted, failed: bmFailed }
});

// A BattleMetrics export ban that could not be created is logged with its error. When BattleMetrics
// did not answer, as the request timed out or was cut off, it is most likely not answering at all,
// so the list's other export bans wait for the next run, rather than each waiting as long.
const timedOut =
  'BattleMetrics POST bans failed: timed out after 30s, so it may have been carried out';
const timeOut = () => {
  throw apiError(timedOut, { code: 'ECONNABORTED', ambiguous: true });
};
const unsure = exportBan('TO_BE_CREATED', { request: timeOut });
const waiting = exportBan('TO_BE_CREATED');
await exportExportBans(unsure, waiting);
assert.deepStrictEqual(errorLines(), [
  `Failed to create export ban (ID: ${unsure.id}): ${timedOut}`,
  `Stopped exporting bans to BattleMetrics for Server's List "List" (ID: 1) until the next run, as BattleMetrics did not answer a request, which it may have carried out.`
]);
assert.strictEqual(waiting.requests, 0);

// A request BattleMetrics answered with 5xx may have been carried out too, but its export ban stays
// claimed, so its ban is not made twice, and the list's other export bans carry on. So do they
// after a request that timed out for an export ban an earlier run claimed: its request failed
// before, so it may be the request that fails, and as claimed export bans go first, it would hold
// up its list on every run.
const badGateway = 'BattleMetrics POST bans failed: HTTP 502, so it may have been carried out';
for (const unanswered of [
  exportBan('TO_BE_CREATED', {
    request: () => {
      throw apiError(badGateway, { status: 502, ambiguous: true });
    }
  }),
  exportBan('TO_BE_CREATED', { request: timeOut, battlemetricsID: 'pending' })
]) {
  const others = [exportBan('TO_BE_CREATED'), exportBan('TO_BE_DELETED')];
  await exportExportBans(unanswered, ...others);
  assert.deepStrictEqual(
    others.map((ban) => ban.requests),
    [1, 1]
  );
  assert.deepStrictEqual(errorLines(), [
    `Failed to create export ban (ID: ${unanswered.id}): ${unanswered.battlemetricsID ? timedOut : badGateway}`
  ]);
}

// They still count towards the failures in a row, after which the list's other export bans wait.
const gatewayErrors = Array.from({ length: 3 }, () =>
  exportBan('TO_BE_CREATED', {
    request: () => {
      throw apiError(badGateway, { status: 502, ambiguous: true });
    }
  })
);
const afterThree = exportBan('TO_BE_CREATED');
await exportExportBans(...gatewayErrors, afterThree);
assert.strictEqual(afterThree.requests, 0);
assert.strictEqual(
  errorLines().at(-1),
  `Stopped exporting bans to BattleMetrics for Server's List "List" (ID: 1) until the next run, as 3 of its requests in a row failed.`
);

// Any other error is passed to the logger too, so its stack trace is printed, such as one from
// the database once the BattleMetrics ban was made.
const saveError = new TypeError("Cannot read properties of undefined (reading 'update')");
const unsaved = exportBan('TO_BE_CREATED', {
  request: () => {
    throw saveError;
  }
});
await exportExportBans(unsaved);
const [, , failedExport, exportError] = logged('Failed');
assert.strictEqual(failedExport, `Failed to create export ban (ID: ${unsaved.id}): `);
assert.strictEqual(exportError, saveError);

// A BattleMetrics ban that was already gone when it was deleted still counts as deleted, and is
// reported.
const gone = exportBan('TO_BE_DELETED', { request: () => 'gone' });
const goneCounts = await exportExportBans(gone);
assert.strictEqual(gone.requests, 1);
assert.deepStrictEqual(goneCounts, exportCounts(1, [0, 1, 0], [0, 0, 0]));
assert.deepStrictEqual(errorLines(), [
  `Removed export ban (ID: ${gone.id}) from Lists due to error 404 during deletion.`
]);

// Once 3 of a list's requests in a row have failed, creations or deletions, its other export bans
// wait for the next run, as BattleMetrics would most likely refuse them too. Other lists carry on.
// Creations and deletions take turns (see export-bans.js), so these are sent as they are listed.
const invalid = 'BattleMetrics POST bans failed: HTTP 422 (Invalid ban list)';
const deleteFailed = 'BattleMetrics DELETE bans/42 failed after 3 attempts: HTTP 503';
const rejected = (status = 'TO_BE_CREATED') =>
  exportBan(status, {
    request: () => {
      throw status === 'TO_BE_CREATED'
        ? apiError(invalid, { status: 422 })
        : apiError(deleteFailed, { status: 503 });
    }
  });
const otherList = { ...battlemetricsList, id: 3, battlemetricsID: 'bm-3', name: 'Other' };
const failing = [
  rejected(),
  rejected('TO_BE_DELETED'),
  rejected('TO_BE_DELETED'),
  exportBan('TO_BE_CREATED'),
  exportBan('TO_BE_DELETED')
];
const other = exportBan('TO_BE_CREATED', { list: otherList });
await exportExportBans(failing[0], failing[1], other, ...failing.slice(2));
assert.deepStrictEqual(
  failing.map((ban) => ban.requests),
  [1, 1, 1, 0, 0]
);
assert.strictEqual(other.requests, 1);
assert.deepStrictEqual(errorLines(), [
  `Failed to create export ban (ID: ${failing[0].id}): ${invalid}`,
  `Failed to delete export ban (ID: ${failing[1].id}): ${deleteFailed}`,
  `Failed to delete export ban (ID: ${failing[2].id}): ${deleteFailed}`,
  `Stopped exporting bans to BattleMetrics for Server's List "List" (ID: 1) until the next run, as 3 of its requests in a row failed.`
]);

// Failures with changes made in between do not stop the list, so a few export bans BattleMetrics
// refuses cannot hold up the rest of their list. A deletion made starts the count again, and so
// does a creation made. Creations and deletions take turns, so these are sent as they are listed:
// two failed, a deletion made, two failed, a creation made and two failed. Without either reset,
// three would fail in a row.
const mixed = [
  rejected('TO_BE_DELETED'),
  rejected(),
  exportBan('TO_BE_DELETED'),
  rejected(),
  rejected('TO_BE_DELETED'),
  exportBan('TO_BE_CREATED'),
  rejected('TO_BE_DELETED'),
  rejected()
];
const mixedCounts = await exportExportBans(...mixed);
assert.deepStrictEqual(
  mixed.map((ban) => ban.requests),
  [1, 1, 1, 1, 1, 1, 1, 1]
);
assert.ok(!errorLines().some((line) => line.startsWith('Stopped')));
// The step counts the export bans it created and deleted apart, and those that failed.
assert.deepStrictEqual(mixedCounts, exportCounts(8, [1, 1, 6], [0, 0, 0]));

// It counts them on BattleMetrics and remote lists apart too: those made on BattleMetrics,
// including one whose ban an earlier run made or that was already gone, those only marked for a
// remote list, and those that failed on either, such as a remote list's export ban whose save
// failed. One left for a later run, or that had no BattleMetrics ban, is none of these.
const lostConnection = new Error('Connection lost: The server closed the connection.');
const unsavable = (status) =>
  Object.assign(exportBan(status, { list: remoteList }), {
    async save() {
      throw lostConnection;
    },
    async destroy() {
      throw lostConnection;
    }
  });
const byType = [
  exportBan('TO_BE_CREATED'),
  exportBan('TO_BE_CREATED', { request: () => 'found' }),
  exportBan('TO_BE_CREATED', { request: () => 'waiting' }),
  exportBan('TO_BE_DELETED'),
  exportBan('TO_BE_DELETED', { request: () => 'gone' }),
  exportBan('TO_BE_DELETED', { request: () => 'cleared' }),
  rejected(),
  exportBan('TO_BE_CREATED'),
  rejected('TO_BE_DELETED'),
  exportBan('TO_BE_CREATED', { list: remoteList }),
  exportBan('TO_BE_DELETED', { list: remoteList }),
  exportBan('TO_BE_DELETED', { list: remoteList }),
  unsavable('TO_BE_CREATED'),
  unsavable('TO_BE_DELETED'),
  unsavable('TO_BE_DELETED')
];
assert.deepStrictEqual(await exportExportBans(...byType), exportCounts(15, [3, 2, 2], [1, 2, 3]));
assert.deepStrictEqual(
  errorLines().filter((line) => line.endsWith(lostConnection.message)),
  [
    `Failed to create export ban (ID: ${byType[12].id}): ${lostConnection.message}`,
    `Failed to delete export ban (ID: ${byType[13].id}): ${lostConnection.message}`,
    `Failed to delete export ban (ID: ${byType[14].id}): ${lostConnection.message}`
  ]
);

// Once BattleMetrics refuses the key, the BattleMetrics export bans left wait for the next run, as
// it would refuse them too. Remote lists' export bans are still updated.
const unauthorized = 'BattleMetrics POST bans failed: HTTP 401 (Unauthorized)';
const refuse = () => {
  throw apiError(unauthorized, { status: 401, auth: true });
};
const bans = [
  exportBan('TO_BE_CREATED', { request: refuse }),
  exportBan('TO_BE_CREATED', { request: refuse }),
  exportBan('TO_BE_CREATED', { list: remoteList }),
  exportBan('TO_BE_DELETED', { request: refuse })
];
const refusedCounts = await exportExportBans(...bans);
// The step goes through every export ban, those left for the next run included, and says so for
// the run's status. It counts how many were queued, and how many were created, deleted and failed.
assert.deepStrictEqual(
  progress,
  [0, 1, 2, 3, 4].map((done) => [done, 4, 'export bans'])
);
assert.deepStrictEqual(refusedCounts, exportCounts(4, [0, 0, 1], [1, 0, 0]));
assert.deepStrictEqual(
  bans.map((ban) => ban.requests),
  [1, 0, 0, 0]
);
assert.deepStrictEqual(
  bans.map((ban) => [ban.status, Boolean(ban.saved), Boolean(ban.destroyed)]),
  [
    ['TO_BE_CREATED', false, false],
    ['TO_BE_CREATED', false, false],
    ['CREATED', true, false],
    ['TO_BE_DELETED', false, false]
  ]
);
assert.deepStrictEqual(errorLines(), [
  `Stopped exporting bans to BattleMetrics until the next run, as BattleMetrics refused the API key: ${unauthorized}`
]);

// Once 3 BattleMetrics export ban lists in a row have stopped because BattleMetrics did not answer
// or answered with a server error, BattleMetrics is most likely down, so the BattleMetrics export
// bans left wait for the next run instead of each list waiting out its own timeouts. Remote lists'
// export bans are still updated, and do not count as changes made on BattleMetrics. The export bans
// are listed in the order they are sent: creations and deletions in turns.
const listNumbered = (id) => ({
  ...battlemetricsList,
  id,
  battlemetricsID: `bm-${id}`,
  name: `List ${id}`
});
const listStopped = (id, why) =>
  `Stopped exporting bans to BattleMetrics for Server's List "List ${id}" (ID: ${id}) until the next run, as ${why}.`;
const unanswered = 'BattleMetrics did not answer a request, which it may have carried out';
const down = [
  exportBan('TO_BE_CREATED', { list: listNumbered(11), request: timeOut }),
  exportBan('TO_BE_DELETED', { list: remoteList }),
  exportBan('TO_BE_CREATED', { list: listNumbered(12), request: timeOut }),
  exportBan('TO_BE_DELETED', { list: remoteList }),
  exportBan('TO_BE_CREATED', { list: listNumbered(13), request: timeOut }),
  exportBan('TO_BE_DELETED', { list: listNumbered(15) }),
  exportBan('TO_BE_CREATED', { list: listNumbered(14) }),
  exportBan('TO_BE_CREATED', { list: remoteList })
];
await exportExportBans(...down);
assert.deepStrictEqual(
  down.map((ban) => ban.requests),
  [1, 0, 1, 0, 1, 0, 0, 0]
);
assert.deepStrictEqual(
  down.map((ban) => [ban.status, Boolean(ban.destroyed)]),
  [
    ['TO_BE_CREATED', false],
    ['TO_BE_DELETED', true],
    ['TO_BE_CREATED', false],
    ['TO_BE_DELETED', true],
    ['TO_BE_CREATED', false],
    ['TO_BE_DELETED', false],
    ['TO_BE_CREATED', false],
    ['CREATED', false]
  ]
);
assert.deepStrictEqual(errorLines(), [
  `Failed to create export ban (ID: ${down[0].id}): ${timedOut}`,
  listStopped(11, unanswered),
  `Failed to create export ban (ID: ${down[2].id}): ${timedOut}`,
  listStopped(12, unanswered),
  `Failed to create export ban (ID: ${down[4].id}): ${timedOut}`,
  listStopped(13, unanswered),
  'Stopped exporting bans to BattleMetrics until the next run, as it did not answer or failed for 3 export ban lists in a row, so it is most likely down.'
]);

// A list stopped by server errors counts too, but a change made on any BattleMetrics list starts
// the count again, and a list stopped because BattleMetrics refused its requests does not count, as
// BattleMetrics is answering. So these lists are each tried, and BattleMetrics is not taken to be
// down.
const serverError = 'BattleMetrics POST bans failed: HTTP 502 (Bad Gateway)';
const failWith502 = () => {
  throw apiError(serverError, { status: 502, ambiguous: true });
};
const refuseWith422 = () => {
  throw apiError(invalid, { status: 422 });
};
const counted = [
  exportBan('TO_BE_CREATED', { list: listNumbered(21), request: timeOut }),
  ...[1, 2, 3].map(() =>
    exportBan('TO_BE_CREATED', { list: listNumbered(22), request: failWith502 })
  ),
  exportBan('TO_BE_CREATED', { list: listNumbered(23) }),
  ...[1, 2, 3].map(() =>
    exportBan('TO_BE_CREATED', { list: listNumbered(24), request: refuseWith422 })
  ),
  exportBan('TO_BE_CREATED', { list: listNumbered(25), request: timeOut }),
  exportBan('TO_BE_CREATED', { list: listNumbered(26), request: timeOut }),
  exportBan('TO_BE_CREATED', { list: listNumbered(27) })
];
await exportExportBans(...counted);
assert.deepStrictEqual(
  counted.map((ban) => ban.requests),
  [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]
);
assert.deepStrictEqual(
  errorLines().filter((line) => line.startsWith('Stopped')),
  [
    listStopped(21, unanswered),
    listStopped(22, '3 of its requests in a row failed'),
    listStopped(24, '3 of its requests in a row failed'),
    listStopped(25, unanswered),
    listStopped(26, unanswered)
  ]
);

// Lists stopped by server errors, BattleMetrics answering 5xx for each of their requests, count
// towards it being down just as lists whose requests went unanswered do.
const failingServer = [
  ...[31, 32].flatMap((id) =>
    [1, 2, 3].map(() =>
      exportBan('TO_BE_CREATED', { list: listNumbered(id), request: failWith502 })
    )
  ),
  exportBan('TO_BE_CREATED', { list: listNumbered(33), request: timeOut }),
  exportBan('TO_BE_CREATED', { list: listNumbered(34) })
];
await exportExportBans(...failingServer);
assert.deepStrictEqual(
  failingServer.map((ban) => ban.requests),
  [1, 1, 1, 1, 1, 1, 1, 0]
);
assert.deepStrictEqual(
  errorLines().filter((line) => line.startsWith('Stopped')),
  [
    listStopped(31, '3 of its requests in a row failed'),
    listStopped(32, '3 of its requests in a row failed'),
    listStopped(33, unanswered),
    'Stopped exporting bans to BattleMetrics until the next run, as it did not answer or failed for 3 export ban lists in a row, so it is most likely down.'
  ]
);

console.log(
  'API error checks passed: failures are logged with their errors, and BattleMetrics exports stop when retrying cannot help, or BattleMetrics is down.'
);
