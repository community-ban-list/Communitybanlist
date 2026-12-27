import { membershipForPlayers } from 'scbl-lib/db/export-membership';
import { ExportBan, ExportBanList, SteamUser } from 'scbl-lib/db/models';
import { Op } from 'scbl-lib/db/sequelize';
import { Logger } from 'scbl-lib/utils';

import { retryOperation } from './apply-list.js';
import { unquote } from './ban-list-sync.js';
import {
  changedInputs,
  readInputs,
  readLastFull,
  saveFull,
  savePending,
  unchangedInputs
} from './export-inputs.js';
import { claimQueued, readQueued, readQueuedOf, releaseClaimed } from './export-queue.js';
import pausedBanLists from './paused-lists.js';
import { dueAt } from './reputation-check.js';
import { reportProgress, stopIfRequested } from './run-control.js';

// Changed Below on the 14900k. Will need to monitor to make sure issues do not arise.
// const UPDATE_BATCH_SIZE = process.env.UPDATE_EXPORT_BANS_BATCH_SIZE || 100;
const UPDATE_BATCH_SIZE = process.env.UPDATE_EXPORT_BANS_BATCH_SIZE || 250;

// At most this many export bans are written by one statement. MySQL reads a list of IDs as ranges
// of the primary key while it has the memory for them (range_optimizer_max_mem_size, 8 MB by
// default, which holds about 2,200 IDs), and reads the whole table instead for a longer list.
const MAX_ROWS_PER_WRITE = 1000;

// The battlemetricsID of an export ban whose BattleMetrics ban is being made, or may have been made
// (see scbl-lib/db/models/export-ban.js).
const PENDING = 'pending';

// The statuses CBL gives export bans.
const STATUSES = ['TO_BE_CREATED', 'CREATED', 'TO_BE_DELETED'];

// Which players each run recalculates (IMPORTER_EXPORT_RECALCULATION): every one, or only those
// queued for it, on the runs where that is enough (see updateExportBans).
const MODES = ['full', 'incremental'];
const DEFAULT_MODE = 'full';

// In incremental mode, every player is still recalculated this often, in hours, which corrects, and
// posts, any export bans that changed without their player being queued. Runs start a little before
// or after their time, so one is due a little sooner, as for the reputation check (see dueAt).
const CHECK_HOURS = 1;

// The line about players who had not been queued names this many of them.
const MAX_EXAMPLES = 5;

// The invalid IMPORTER_EXPORT_RECALCULATION that was last posted about.
let warnedMode;

// Read IMPORTER_EXPORT_RECALCULATION, in any case, with spaces or quotes around it. An invalid value
// is taken as the default, which misses no change, with a warning to log.
export function readRecalculation(value) {
  const setting = unquote(value).toLowerCase();
  if (setting === '') return { mode: DEFAULT_MODE };
  if (MODES.includes(setting)) return { mode: setting };
  return {
    mode: DEFAULT_MODE,
    warning: `Warning: IMPORTER_EXPORT_RECALCULATION must be ${MODES.join(' or ')}, not "${value}", so every run recalculates every player's export bans.`
  };
}

// Work out which of a batch's export bans change, and how, from the export bans its players
// qualify for and the export bans they have. Export bans that stay as they are are left out, so a
// batch with nothing to change has nothing to write. listTypes holds each export ban list's type.
function findChanges(generatedBans, exportBans, listTypes) {
  const changes = {
    // Export bans the players qualify for and do not have yet, which are created.
    add: [],
    // Export bans the players qualify for again, whose deletion is cancelled. Those on
    // BattleMetrics lists with no BattleMetrics ban, or with one that may or may not have been made
    // ('pending'), are created again. Those with a BattleMetrics ban, and those on remote lists,
    // are marked as created.
    createAgain: [],
    markCreated: [],
    markRemoteCreated: [],
    // Export bans the players no longer qualify for. Created ones are queued to be deleted, and so
    // are ones not yet created whose BattleMetrics ban was made, or may have been. The others not
    // yet created are deleted.
    queueDeletion: [],
    queueClaimed: [],
    remove: []
  };
  // The players with an export ban that changes.
  const players = new Set();

  const existing = new Set(exportBans.map((exportBan) => exportBan.id));
  const qualifying = new Set();
  for (const generatedBan of generatedBans) {
    qualifying.add(generatedBan.id);
    if (existing.has(generatedBan.id)) continue;
    changes.add.push(generatedBan);
    players.add(generatedBan.steamUser);
  }

  for (const { id, steamUser, exportBanList, status, battlemetricsID } of exportBans) {
    // Export bans the player qualifies for that are created or still to be created stay as they
    // are, and so do those the player does not that are already queued to be deleted.
    if (qualifying.has(id) === (status !== 'TO_BE_DELETED')) continue;
    // One with no status, or another, which only a change by hand can give it, is left as it is, as
    // each write below is only for export bans with the status it names.
    if (!STATUSES.includes(status)) continue;
    players.add(steamUser);
    if (qualifying.has(id)) {
      if (listTypes.get(exportBanList) !== 'battlemetrics') changes.markRemoteCreated.push(id);
      else if (battlemetricsID === null || battlemetricsID === PENDING)
        changes.createAgain.push(id);
      else changes.markCreated.push(id);
    } else if (status === 'CREATED') {
      changes.queueDeletion.push(id);
    } else if (status === 'TO_BE_CREATED') {
      if (battlemetricsID === null) changes.remove.push(id);
      else changes.queueClaimed.push(id);
    }
  }
  return { changes, players: [...players] };
}

// A batch's writes lock the rows they read or write, and the rows those point to. A bot command
// that deletes ban lists' bans at the same time, e.g. /banlist remove, which does not wait for the
// importer, locks some of the same rows in another order, so MySQL may end a write of the batch in
// a deadlock, which rolls it back, or end one that waited too long for a lock. The write is then
// run again after 5 seconds, up to 5 times in all, as the import's batches are (see
// retryOperation). Each can be run again, as each changes only the export bans that are still as
// the batch read them.
//
// The read of the export bans the players qualify for is one statement outside any transaction, so
// it reads the bans, lists and configs as they were committed when it started, and neither locks
// them nor waits for a lock. A change not yet committed then, e.g. a bot command's deletion of a
// ban list's bans, counts for the batch's players from the next run, as one committed just after
// the read always has. It used to run in a SERIALIZABLE transaction of its own, which locked every
// row it read until the transaction ended, and waited for the rows others were writing. The locks
// did not protect the batch's writes, which came after the transaction ended. The waits made the
// read see changes committed while it waited, which now count from the next run. And the locks
// made website and bot changes to those rows wait for the read, or end in a deadlock with it. The
// read writes nothing, so it can be run again, as the writes are, when the database could not be
// reached, e.g. after a lost connection. So can the step's other reads: of the players, of the
// lists' types, and of each batch's export bans.

// Write the items in statements of at most MAX_ROWS_PER_WRITE, and make none when there are none.
// Each statement runs on its own, and is run again when it ends in a deadlock or a lock wait
// timeout (see above).
async function inStatements(items, write) {
  for (let i = 0; i < items.length; i += MAX_ROWS_PER_WRITE) {
    const someItems = items.slice(i, i + MAX_ROWS_PER_WRITE);
    await retryOperation(() => write(someItems));
  }
}

// Set the status of the export bans with these IDs. Only export bans that still match the
// conditions, which say what the batch read, are changed, so one that something else changed since
// the read is left as it is, for the next run.
async function setStatus(ids, status, conditions, options = {}) {
  await inStatements(ids, (someIDs) =>
    ExportBan.update({ status }, { where: { id: { [Op.in]: someIDs }, ...conditions }, ...options })
  );
}

// Post that players' export bans were wrong, and have been put right, although nothing had queued
// the players.
function reportMissed(missed) {
  const count = (number) => number.toLocaleString('en-US');
  const examples = missed.slice(0, MAX_EXAMPLES).join(', ');
  const others =
    missed.length > MAX_EXAMPLES ? ` and ${count(missed.length - MAX_EXAMPLES)} more` : '';
  Logger.verbose(
    'ExportBanManager',
    1,
    `Corrected the export bans of ${count(missed.length)} player${missed.length === 1 ? '' : 's'}, though nothing had queued them for a recalculation: ${examples}${others}. If somebody changed their bans or export bans by hand, e.g. in phpMyAdmin, nothing needs doing. If nobody did, a part of CBL did not queue them as it should: keep IMPORTER_EXPORT_RECALCULATION at full, or set it back to full, until that is fixed.`
  );
}

export default class ExportBanManager {
  // Recalculate players' export bans, counting in counts how many players have been, also when the
  // step stops part-way. The bans of the lists paused as the run saw them, the run that started at
  // startedAt, are left out (see paused-lists.js), in every batch alike.
  //
  // It recalculates every player when something that can change any player's export bans has
  // changed since the last time it did, e.g. an export ban list's settings, or a new day has begun
  // (see export-inputs.js), and otherwise as IMPORTER_EXPORT_RECALCULATION says:
  // - full: every player, on every run;
  // - incremental: only the players queued for it, as their bans changed (see export-queue.js), and
  //   every player once every CHECK_HOURS. cadenceSeconds is how often runs start.
  // Either way, when it recalculates every player though nothing had changed for all of them, only
  // the export bans of queued players should change. Any others are put right, counted (missed) and
  // posted, as an incremental run would have left them wrong. So full runs show whether incremental
  // ones would be right.
  static async updateExportBans(counts = {}, { cadenceSeconds = 0, startedAt } = {}) {
    const profileStartTime = Date.now();
    const setting = readRecalculation(process.env.IMPORTER_EXPORT_RECALCULATION);
    // An invalid setting is posted the first time, and then only printed in the console, as the
    // importer service runs this step every cycle with the same settings.
    if (setting.warning) {
      const posted = warnedMode === process.env.IMPORTER_EXPORT_RECALCULATION;
      warnedMode = process.env.IMPORTER_EXPORT_RECALCULATION;
      Logger.verbose('ExportBanManager', posted ? 2 : 1, setting.warning);
    }

    Logger.verbose('ExportBanManager', 2, 'Fetching Steam users to update...');
    const { excluded: excludedBanLists } = await pausedBanLists({ startedAt });

    // What changed for every player since they were all last recalculated. The inputs are read
    // before the first batch, and saved once the last one is done, so one that changes in between
    // counts as changed for the next run (see the end of the step).
    const last = await readLastFull();
    const inputs = await readInputs(excludedBanLists);
    const reasons = last.why ? [last.why] : changedInputs(last.inputs, inputs);
    const runStartedAt = startedAt ?? profileStartTime;
    const checkDueAt = dueAt({
      last: last.startedAt,
      hours: CHECK_HOURS,
      cadenceSeconds,
      startedAt: runStartedAt
    });
    const everyPlayer = setting.mode === 'full' || reasons.length > 0 || runStartedAt >= checkDueAt;

    // The players queued as the step starts. One queued from now on is left queued for the next
    // run, whether or not this one recalculates them.
    const queued = new Set(await readQueued());
    const users = everyPlayer
      ? (await retryOperation(() => SteamUser.findAll({ attributes: ['id'], raw: true }))).map(
          ({ id }) => id
        )
      : [...queued];
    // While every player is recalculated though nothing had changed for all of them, the players
    // whose export bans change without having been queued.
    let checking = everyPlayer && reasons.length === 0;
    const missed = [];

    // For the run record: why every player is recalculated, or null when only the queued ones are.
    // missed is null when the step does not look for missed players, or stops looking before it
    // found any.
    const why = setting.mode === 'full' ? 'every run does' : 'the hourly check';
    Object.assign(counts, {
      players: 0,
      mode: setting.mode,
      reason: everyPlayer ? reasons.join(', ') || why : null,
      queued: queued.size,
      changed: 0,
      missed: checking ? 0 : null
    });
    Logger.verbose(
      'ExportBanManager',
      2,
      `Fetched ${users.length} Steam users to update, ${
        everyPlayer ? `all of them (${counts.reason}), ${queued.size} queued` : 'only those queued'
      }. Took ${((Date.now() - profileStartTime) / 1000).toFixed(2)}s`
    );
    let currentRunTime = profileStartTime;

    // The type of each export ban list, which says how an export ban's deletion is cancelled. It is
    // read once a run, as a list's type never changes, and a list made during the run has no export
    // bans queued to be deleted.
    const listTypes = new Map(
      (
        await retryOperation(() => ExportBanList.findAll({ attributes: ['id', 'type'], raw: true }))
      ).map(({ id, type }) => [id, type])
    );

    // From here on, a run that stops part-way leaves some players recalculated by the changed
    // inputs and others not, so the next run must recalculate every player again.
    if (reasons.length > 0) await savePending();

    const startingLength = users.length;
    reportProgress(0, startingLength, 'players');
    try {
      while (users.length > 0) {
        // A run that is asked to stop does so between batches.
        stopIfRequested();
        currentRunTime = Date.now();
        const batch = users.splice(0, Math.min(UPDATE_BATCH_SIZE, users.length));
        Logger.verbose(
          'ExportBanManager',
          2,
          `Updating batch of ${batch.length} Steam users' export bans (${
            users.length
          } remaining)... Batch time: ${((Date.now() - currentRunTime) / 1000).toFixed(2)}s`
        );

        // Claim the batch's queued players before their bans are read, so that one queued again from
        // here on stays queued (see export-queue.js).
        const claimed = batch.filter((id) => queued.has(id));
        await claimQueued(claimed);

        // Generate the export bans, by the rule in scbl-lib/db/export-membership.js, with one
        // statement outside any transaction (see the comment above inStatements).
        const generatedBans = await retryOperation(() =>
          membershipForPlayers(batch, { transaction: null, excludedBanLists })
        );

        Logger.verbose(
          'ExportBanManager',
          2,
          `Saving ${generatedBans.length} export bans... Batch time: ${(
            (Date.now() - currentRunTime) /
            1000
          ).toFixed(2)}s`
        );

        // Read the batch's export bans once, by the index on steamUser, and work out which change.
        // Each step below then writes only those, by ID. They used to be found by three statements
        // with id NOT IN (the export bans generated). For a list of up to 1,000 IDs, MySQL weighed
        // up a range on the steamUser index for each player and gap in the list, estimating each by
        // reading the index, and then, unless the list was short, read the whole table anyway: 0.4
        // to 1 second a statement, most of it spent planning.
        const { changes, players: changedPlayers } = findChanges(
          generatedBans,
          await retryOperation(() =>
            ExportBan.findAll({
              attributes: ['id', 'steamUser', 'exportBanList', 'status', 'battlemetricsID'],
              where: {
                steamUser: {
                  [Op.in]: batch
                }
              },
              raw: true
            })
          ),
          listTypes
        );

        // Find the players whose export bans change though nothing had queued them. One queued since
        // the step started is left out, as the change came with their place in the queue. The others
        // were missed, unless an input changed while the step runs, e.g. an owner saved an export ban
        // list, or midnight passed, which the next run would have seen, and recalculated them for.
        // From then on, a change says nothing about the queue, so the step stops looking. This is
        // done before the changes are written, as once they are, no later run can find the players
        // if this one fails.
        if (checking) {
          const others = changedPlayers.filter((id) => !queued.has(id));
          const queuedSince = new Set(await readQueuedOf(others));
          const unqueued = others.filter((id) => !queuedSince.has(id));
          if (unqueued.length > 0) {
            checking = changedInputs(inputs, await readInputs(excludedBanLists)).length === 0;
            if (checking) missed.push(...unqueued);
            counts.missed = checking || missed.length > 0 ? missed.length : null;
          }
        }

        // Create new bans. One created since the read is left as it is.
        await inStatements(changes.add, (someBans) =>
          ExportBan.bulkCreate(someBans, { ignoreDuplicates: true })
        );
        Logger.verbose(
          'ExportBanManager',
          2,
          `Step Create ${generatedBans.length} new bans done. Batch time: ${(
            (Date.now() - currentRunTime) /
            1000
          ).toFixed(2)}s`
        );

        // Cancel deletion of bans that should still be present. Those on BattleMetrics lists with no
        // BattleMetrics ban, or with one that may or may not have been made ('pending'), are created
        // again rather than marked as created, so they are not left off BattleMetrics. They keep
        // their time, which says how long ago a claimed ban may have been made. The others are marked
        // as created, those on BattleMetrics lists only while they still have their ban.
        await setStatus(
          changes.createAgain,
          'TO_BE_CREATED',
          { status: 'TO_BE_DELETED', battlemetricsID: { [Op.or]: [null, PENDING] } },
          { silent: true }
        );
        await setStatus(changes.markCreated, 'CREATED', {
          status: 'TO_BE_DELETED',
          battlemetricsID: { [Op.not]: null, [Op.ne]: PENDING }
        });
        await setStatus(changes.markRemoteCreated, 'CREATED', { status: 'TO_BE_DELETED' });
        Logger.verbose(
          'ExportBanManager',
          2,
          `Step Cancel deletion of bans that should still be present done. Batch time: ${(
            (Date.now() - currentRunTime) /
            1000
          ).toFixed(2)}s`
        );

        // Queue existing bans to be deleted.
        await setStatus(changes.queueDeletion, 'TO_BE_DELETED', { status: 'CREATED' });
        Logger.verbose(
          'ExportBanManager',
          2,
          `Step Queue existing bans to be deleted done. Batch time: ${(
            (Date.now() - currentRunTime) /
            1000
          ).toFixed(2)}s`
        );

        // Delete bans that have not yet been created. Those whose BattleMetrics ban was made, or may
        // have been ('pending'), are queued to be deleted instead, so the ban is found and deleted
        // too. A claim keeps its time, which says how long ago its ban may have been made.
        await setStatus(
          changes.queueClaimed,
          'TO_BE_DELETED',
          { status: 'TO_BE_CREATED', battlemetricsID: { [Op.not]: null } },
          { silent: true }
        );
        await inStatements(changes.remove, (someIDs) =>
          ExportBan.destroy({
            where: {
              id: {
                [Op.in]: someIDs
              },
              status: 'TO_BE_CREATED',
              battlemetricsID: null
            }
          })
        );
        Logger.verbose(
          'ExportBanManager',
          2,
          `Step Delete bans that have not yet been created done. Batch time: ${(
            (Date.now() - currentRunTime) /
            1000
          ).toFixed(2)}s`
        );

        counts.changed += changedPlayers.length;

        // Take the batch's players off the queue, but for those queued again since they were claimed.
        await releaseClaimed(claimed);
        Logger.verbose(
          'ExportBanManager',
          2,
          `Finished Updating batch. (${users.length} remaining) Overall batch time: ${(
            (Date.now() - currentRunTime) /
            1000
          ).toFixed(2)}s`
        );
        counts.players = startingLength - users.length;
        reportProgress(counts.players, startingLength, 'players');
      }
    } finally {
      if (missed.length > 0) reportMissed(missed);
    }
    // An input that changed while the batches ran may be changed back before the next run reads it,
    // e.g. as a config was added to a list and deleted again, though some players were recalculated
    // with the change. So one that differs by now is not saved, and the next run recalculates every
    // player, also when this one recalculated only the queued ones.
    if (everyPlayer || startingLength > 0) {
      const unchanged = unchangedInputs(inputs, await readInputs(excludedBanLists));
      if (everyPlayer) await saveFull({ inputs: unchanged, startedAt: runStartedAt });
      else if (changedInputs(unchanged, inputs).length > 0)
        await saveFull({ inputs: unchanged, startedAt: last.startedAt });
    }
    Logger.verbose(
      'ExportBanManager',
      2,
      `Finished updating ExportBans. Took ${((Date.now() - profileStartTime) / 1000).toFixed(2)}s`
    );
  }
}
