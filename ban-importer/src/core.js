import { sequelize } from 'scbl-lib/db';
import { ExportBan, ExportBanList, SteamUser } from 'scbl-lib/db/models';
import { Op } from 'scbl-lib/db/sequelize';
import {
  createDiscordWebhookMessage,
  DELETED_WEBHOOK_CODES,
  isDiscordWebhookUrl,
  Logger,
  sendDiscordWebhook
} from 'scbl-lib/utils';
import { HOST } from 'scbl-lib/config';

import { retryOperation } from './apply-list.js';
import pausedBanLists from './paused-lists.js';
import { recalculatePoints } from './reputation-points.js';
import { checkRunLock, reportProgress, stopIfRequested } from './run-control.js';

const DISCORD_ALERT_CAP = 50;
// Once this many of a BattleMetrics export ban list's requests in a row have failed, its other
// export bans wait for the next run, as BattleMetrics would most likely refuse them too.
const BATTLEMETRICS_LIST_MAX_FAILURES = 3;
// Once this many BattleMetrics export ban lists in a row have stopped because BattleMetrics did not
// answer or answered with a server error, with no change made since, BattleMetrics is most likely
// down, so the BattleMetrics export bans left wait for the next run rather than each list waiting
// out its own timeouts.
const BATTLEMETRICS_MAX_LISTS_DOWN = 3;

// Webhooks Discord has reported as deleted during this run, so they are not tried again.
const deletedWebhooks = new Set();

// Export ban lists whose webhook was skipped during this run for not being a Discord webhook, so it
// is only reported once.
const invalidWebhookLists = new Set();

// Both are emptied when the export push starts, so they last one run, or in loop mode one cycle,
// rather than growing for as long as the importer service runs.

// A recalculation of reputation points that takes longer than this, its retries included, is
// posted to the log channel, as the statement locks the players' rows while it runs, and other
// writes to them wait for it: one that takes much longer can make a bot command or a sign-in wait
// past MySQL's lock wait. An import that queues many players at once, e.g. a list that moved many
// bans to their new accounts, which queues two players for each, makes it slower.
const SLOW_REPUTATION_POINTS_MS = 12 * 1000;

// The export bans given, as read, the longest waiting first, in turns: one to create and then one
// to delete, each the longest waiting of its kind first, starting with the kind whose first has
// waited longer, so neither kind holds up the other by more than one export ban each.
function inTurns(exportBans) {
  const creations = exportBans.filter(({ status }) => status === 'TO_BE_CREATED');
  const deletions = exportBans.filter(({ status }) => status !== 'TO_BE_CREATED');
  const turns =
    deletions.length > 0 && (creations.length === 0 || exportBans[0] === deletions[0])
      ? [deletions, creations]
      : [creations, deletions];
  const order = [];
  for (let i = 0; i < Math.max(creations.length, deletions.length); i++)
    for (const kind of turns) if (i < kind.length) order.push(kind[i]);
  return order;
}

// The order a run sends export bans in, given them as read, the longest waiting first, and when
// the run started (startedAt, in milliseconds), if it was given.
// - Export bans claimed by an earlier run go first, so a ban BattleMetrics may have made for one is
//   looked for, and recorded, early in the run. Claiming one changed its time, which would put it
//   behind every export ban queued since, and those could hold it up for more runs.
// - Then those queued since the run started, by its import and recalculation of export bans, and
//   then those left from earlier runs, each in turns (see inTurns). A ban list paused queues at
//   once the deletion of every export ban its bans gave, e.g. 21,921 for a list with 2,128 bans,
//   and one that counts again their creation, which the importer's budget of BattleMetrics
//   requests takes hours to send. In the order they were read, every export ban queued in the runs
//   after, such as those of a new ban or of a ban lifted meanwhile, would wait those hours too. Now
//   they go first in the run that queued them, and in the run that queued the backlog, those of
//   the other kind take turns with it.
// It does not help every export ban past a backlog. One of the same kind queued in the same run
// keeps its place among it, the longest waiting first, and so does one a run queued but did not
// send, e.g. as BattleMetrics did not answer, which counts as left from an earlier run in the
// next. They wait as long as they did before. As a list's export bans queued since go first, a
// few of them refused in a row stop the list before its older ones are tried. And in the service,
// startedAt is when the cycle began, before it waited for the run lock, so those a run by hand
// queued in that wait count as queued since.
// An export ban's time is kept in whole seconds, the column holding no fractions of one, so one
// changed just before the run started can have the same time as one changed just after. Only one
// whose time is after the start, rounded up to a whole second, counts as queued since, which no
// time kept for a change before the start can be, whether cut or rounded to the second. That
// leaves a margin of up to a second or so, which costs nothing: export bans are queued minutes
// into a run, after the import. Without startedAt, e.g. in a test, none counts as queued since.
function exportOrder(exportBans, startedAt) {
  const queuedSince = (exportBan) =>
    Number.isFinite(startedAt) &&
    new Date(exportBan.updatedAt).getTime() > Math.ceil(startedAt / 1000) * 1000;
  const unclaimed = exportBans.filter(({ battlemetricsID }) => battlemetricsID !== 'pending');
  return [
    ...exportBans.filter(({ battlemetricsID }) => battlemetricsID === 'pending'),
    ...inTurns(unclaimed.filter(queuedSince)),
    ...inTurns(unclaimed.filter((exportBan) => !queuedSince(exportBan)))
  ];
}

export default class Core {
  // The statements that recalculate players' reputation points and ranks each run on their own,
  // outside a transaction, and lock the players and bans they read as they go. A bot command that
  // deletes ban lists' bans, such as /banlist remove, which does not wait for the importer, locks
  // the lists' players and then their bans, in another order, so MySQL may end one of the two in a
  // deadlock, or end a statement that waited too long for the other. As each statement is a
  // transaction of its own, MySQL then rolls back that statement alone, and it is run again as a
  // whole after 5 seconds, up to 5 times in all, as the import's batches are (see retryOperation).
  // Each works its values out afresh from the bans, so running it again is safe.

  // Clear the points of the players left with no bans, and queue them for a recalculation of their
  // export bans (see export-queue.js), as the removal of their bans may not have, e.g. one made by
  // hand in phpMyAdmin. As it takes only players who still have points, it queues each once.
  static async clearOrphanedUsers() {
    Logger.verbose('Core', 2, 'Clearing reputation points of orphaned Steam users...');
    const profileStartTime = Date.now();
    const affectedRows = await retryOperation(() =>
      sequelize.query(
        `UPDATE SteamUsers 
      SET 
      reputationPoints = 0, reputationPointsMonthBefore = 0, lastRefreshedReputationPoints = now(), lastRefreshedReputationRank = now(), lastRefreshedExport = NULL 
      WHERE 
      id IN (
        SELECT id FROM (
          SELECT id FROM SteamUsers where id NOT IN (
            SELECT steamUser from Bans
            )
             and reputationPoints > 0 and isSCBLUser is not null
          ) as X
        )`,
        { type: sequelize.QueryTypes.BULKUPDATE }
      )
    );
    Logger.verbose(
      'Core',
      2,
      `Finished Updating reputation points of ${affectedRows} orphaned Steam users. Took ${(
        (Date.now() - profileStartTime) /
        1000
      ).toFixed(2)}s`
    );
  }

  // The statement is built from the rule in reputation-points.js, as the reputation check is, so
  // the check always finds the players whose points this would change. It leaves out the bans of
  // the lists paused as the run saw them (see paused-lists.js), the run that started at startedAt,
  // as the check of the same run did.
  static async updateReputationPoints({ startedAt } = {}) {
    Logger.verbose('Core', 2, 'Updating reputation points of outdated Steam users...');
    const profileStartTime = Date.now();
    const { excluded } = await pausedBanLists({ startedAt });
    const statement = recalculatePoints(excluded);
    const statementStartTime = Date.now();
    const affectedRows = await retryOperation(() =>
      sequelize.query(statement, { type: sequelize.QueryTypes.BULKUPDATE })
    );
    const statementMs = Date.now() - statementStartTime;
    if (statementMs > SLOW_REPUTATION_POINTS_MS)
      Logger.important(
        'Core',
        `Recalculating reputation points took ${(statementMs / 1000).toFixed(1)}s, over ${SLOW_REPUTATION_POINTS_MS / 1000}s, and changed ${affectedRows} Steam users. Other writes to Steam users wait while it runs.`
      );
    Logger.verbose(
      'Core',
      2,
      `Finished Updating reputation points of ${affectedRows} outdated Steam users. Took ${(
        (Date.now() - profileStartTime) /
        1000
      ).toFixed(2)}s`
    );
  }

  static async updateReputationRank() {
    Logger.verbose('Core', 2, 'Updating reputation rank of Steam users...');
    const profileStartTime = Date.now();

    // One statement, so it needs nothing left on a pooled connection by an earlier one and can run
    // again in the same process; NOW() is the same for every row. Only players whose rank changed
    // or who were queued for a refresh are written, so lastRefreshedReputationRank is when a
    // player's rank last changed or was last recalculated after they were queued, e.g. as their
    // bans changed. A change to only a ban's reason, raw reason or note queues nobody (see
    // queuesPlayers in apply-list.js).
    // While it runs, it locks every SteamUsers row and stops new rows being added, so other writes
    // to SteamUsers, a new player's first sign-in included, wait until it finishes: 2 to 2.5
    // seconds with 145,000 players when most of them are re-ranked, as new bans usually make them,
    // and about 0.2 seconds when no rank changed.
    // Leave this at RANK() because that way we can actually count how many ppl were on ranks before this one.
    // DENSE_RANK() fucks counting up when browsing ranks
    const affectedRows = await retryOperation(() =>
      sequelize.query(
        `
      UPDATE SteamUsers su
      JOIN (
        SELECT id, RANK() OVER (ORDER BY reputationPoints DESC) AS reputationRank
        FROM SteamUsers
      ) rr ON su.id = rr.id
      SET su.reputationRank = rr.reputationRank,
          su.lastRefreshedReputationRank = NOW()
      WHERE NOT (su.reputationRank <=> rr.reputationRank) OR su.lastRefreshedReputationRank IS NULL
      `,
        { type: sequelize.QueryTypes.BULKUPDATE }
      )
    );
    Logger.verbose(
      'Core',
      2,
      `Finished Updating reputation rank of ${affectedRows} Steam users. Took ${(
        (Date.now() - profileStartTime) /
        1000
      ).toFixed(2)}s`
    );
  }

  // Send the export bans' changes to their lists, counting in counts how many were queued, and how
  // many were created, deleted and failed, in all and for each type of list (remote and
  // battlemetrics), also when the step stops part-way. startedAt is when the run started, in
  // milliseconds, which says which export bans the run queued (see exportOrder).
  static async exportExportBans(counts = {}, { startedAt } = {}) {
    Logger.verbose('Core', 2, 'Exporting Bans...');
    const profileStartTime = Date.now();
    deletedWebhooks.clear();
    invalidWebhookLists.clear();
    // Get bans that need exporting, the longest waiting first. An export ban BattleMetrics refused
    // was changed when its claim was released, so it goes behind the others of its kind left from
    // earlier runs, and cannot hold up the rest of its list run after run, though while few of its
    // kind are left, it can come up early in a run, in turns with the other kind (see exportOrder).
    const queuedExportBans = await ExportBan.findAll({
      where: { status: { [Op.in]: ['TO_BE_CREATED', 'TO_BE_DELETED'] } },
      include: [ExportBanList, SteamUser],
      order: [['updatedAt', 'ASC']]
    });
    Logger.verbose(
      'Core',
      2,
      `Step Done: Getting Bans that need exporting after ${(
        (Date.now() - profileStartTime) /
        1000
      ).toFixed(2)}s`
    );

    // A BattleMetrics export ban list whose BattleMetrics ban list was never made, e.g. as
    // BattleMetrics failed when the list was created, has nowhere to add bans to. Its bans to be
    // created wait until it has one, rather than being sent to BattleMetrics, and failing, on every
    // run. Its bans to be deleted are still deleted, as that needs no ban list.
    const listsWithoutBanList = {};
    const sendable = queuedExportBans.filter((exportBan) => {
      const { ExportBanList: exportBanList } = exportBan;
      if (
        exportBan.status !== 'TO_BE_CREATED' ||
        exportBanList.type !== 'battlemetrics' ||
        exportBanList.battlemetricsID
      )
        return true;
      listsWithoutBanList[exportBanList.id] ||= { exportBanList, count: 0 };
      listsWithoutBanList[exportBanList.id].count++;
      return false;
    });
    for (const { exportBanList, count } of Object.values(listsWithoutBanList))
      Logger.verbose(
        'Core',
        1,
        `Skipped ${count} bans to add to ${exportBanList.server}'s List "${exportBanList.name}" (ID: ${exportBanList.id}), as it has no BattleMetrics ban list to add them to.`
      );

    // The order the export bans are sent in (see exportOrder).
    const exportBans = exportOrder(sendable, startedAt);

    // Tally the number of changes per ban list.
    const listChangeCount = {};
    for (const exportBan of exportBans) {
      if (exportBan.ExportBanList.id in listChangeCount)
        listChangeCount[exportBan.ExportBanList.id].count++;
      else
        listChangeCount[exportBan.ExportBanList.id] = {
          exportBanList: exportBan.ExportBanList,
          count: 1,
          // How many of the changes were made this run.
          made: 0
        };
    }
    Logger.verbose(
      'Core',
      2,
      `Step Done: Tallying number of Bans after ${((Date.now() - profileStartTime) / 1000).toFixed(
        2
      )}s`
    );

    // Mark whether to do Discord alerts for each ban.
    for (const exportBan of exportBans)
      exportBan.doDiscordAlert =
        listChangeCount[exportBan.ExportBanList.id].count < DISCORD_ALERT_CAP;
    Logger.verbose(
      'Core',
      2,
      `Step Done: Marking Bans for discord alerts after ${(
        (Date.now() - profileStartTime) /
        1000
      ).toFixed(2)}s`
    );

    // Changes reach BattleMetrics from here on, so they must never be made by two runs at once.
    await checkRunLock();

    Object.assign(counts, {
      queued: exportBans.length,
      created: 0,
      deleted: 0,
      failed: 0,
      remote: { created: 0, deleted: 0, failed: 0 },
      battlemetrics: { created: 0, deleted: 0, failed: 0 }
    });

    // Whether BattleMetrics refused the API key, which every BattleMetrics export ban list uses.
    let battlemetricsRefused = false;

    // How many BattleMetrics export ban lists in a row have stopped as BattleMetrics did not answer
    // or failed, since a change was last made, and whether BattleMetrics is taken to be down.
    let listsDown = 0;
    let battlemetricsDown = false;

    // For each BattleMetrics export ban list, how many of its requests in a row have failed, and,
    // once its other export bans wait for the next run, why.
    const listFailures = {};

    // The bans on each BattleMetrics ban list, read at most once a run, the first time a ban that
    // BattleMetrics may or may not have made has to be looked for on it.
    const battlemetricsBans = new Map();

    // Update the export bans. The run's status shows how many have been gone through, including
    // those left for the next run.
    for (const [index, exportBan] of exportBans.entries()) {
      reportProgress(index, exportBans.length, 'export bans');
      // A run that is asked to stop does so between export bans, never between a BattleMetrics
      // request and the database save that records it.
      stopIfRequested();

      // Once BattleMetrics has refused the key, it would refuse every other request too, and once
      // it seems to be down, it would most likely not answer them either, so the BattleMetrics
      // export bans left wait for the next run. Remote lists' export bans carry on.
      const { ExportBanList: exportBanList } = exportBan;
      if ((battlemetricsRefused || battlemetricsDown) && exportBanList.type === 'battlemetrics')
        continue;

      // The same goes for the export bans of a list whose requests are failing.
      const failures =
        exportBanList.type === 'battlemetrics'
          ? (listFailures[exportBanList.id] ||= { count: 0, stopped: null })
          : null;
      if (failures && failures.stopped) continue;

      // A creation marks the export ban as created before saving it, so a failed save is still
      // described as a creation. A list that is not a BattleMetrics list is a remote one, as
      // createExportBan and deleteExportBan take it to be.
      const creating = exportBan.status === 'TO_BE_CREATED';
      const typeCounts =
        counts[exportBanList.type === 'battlemetrics' ? 'battlemetrics' : 'remote'];
      Logger.verbose(
        'Core',
        2,
        `${creating ? 'Creat' : 'Delet'}ing export ban (ID: ${exportBan.id})...`
      );

      try {
        const made = creating
          ? await Core.createExportBan(exportBan, battlemetricsBans)
          : await Core.deleteExportBan(exportBan, battlemetricsBans);
        if (made) {
          listChangeCount[exportBanList.id].made++;
          counts[creating ? 'created' : 'deleted']++;
          typeCounts[creating ? 'created' : 'deleted']++;
          if (failures) {
            failures.count = 0;
            listsDown = 0;
          }
        }
      } catch (err) {
        counts.failed++;
        typeCounts.failed++;
        if (err.auth) {
          battlemetricsRefused = true;
          await Logger.verbose(
            'Core',
            1,
            `Stopped exporting bans to BattleMetrics until the next run, as BattleMetrics refused the API key: ${err.message}`
          );
        } else {
          // The BattleMetrics client throws ApiErrors, which never hold the API key, so the error
          // is logged whole, which keeps the stack trace of any other error, e.g. the database's.
          await Logger.verbose(
            'Core',
            1,
            `Failed to ${creating ? 'create' : 'delete'} export ban (ID: ${exportBan.id}): `,
            err
          );

          // Once a few of a list's requests in a row have failed, its other export bans wait for
          // the next run, rather than each failing in turn. A request BattleMetrics may have
          // carried out, e.g. one answered with 5xx, keeps its export ban claimed, so the ban is
          // not made twice, and only counts towards those. One that went unanswered, as it timed
          // out or was cut off, stops the list at once, as BattleMetrics is then most likely not
          // answering, and every other export ban would wait as long. Not so for an export ban an
          // earlier run claimed: its request failed before, so the request itself may be what
          // fails, and as claimed export bans go first, it would stop its list on every run.
          if (failures) {
            failures.count++;
            if (err.ambiguous && !err.response && exportBan.battlemetricsID !== 'pending')
              failures.stopped =
                'BattleMetrics did not answer a request, which it may have carried out';
            else if (failures.count >= BATTLEMETRICS_LIST_MAX_FAILURES)
              failures.stopped = `${failures.count} of its requests in a row failed`;
            if (failures.stopped) {
              Logger.verbose(
                'Core',
                1,
                `Stopped exporting bans to BattleMetrics for ${exportBanList.server}'s List "${exportBanList.name}" (ID: ${exportBanList.id}) until the next run, as ${failures.stopped}.`
              );

              // A list stopped by BattleMetrics refusing its requests says nothing about the others.
              if (!err.response || err.response.status >= 500) listsDown++;
              if (listsDown >= BATTLEMETRICS_MAX_LISTS_DOWN && !battlemetricsDown) {
                battlemetricsDown = true;
                Logger.verbose(
                  'Core',
                  1,
                  `Stopped exporting bans to BattleMetrics until the next run, as it did not answer or failed for ${listsDown} export ban lists in a row, so it is most likely down.`
                );
              }
            }
          }
        }
      }
    }
    reportProgress(exportBans.length, exportBans.length, 'export bans');
    Logger.verbose(
      'Core',
      2,
      `Step Done: Updating export Bans after ${((Date.now() - profileStartTime) / 1000).toFixed(
        2
      )}s`
    );

    // Do Discord alerts for ban lists exceeding the threshold, if any of their changes were made.
    for (const { exportBanList, count, made } of Object.values(listChangeCount)) {
      if (!exportBanList.discordWebhook || count < DISCORD_ALERT_CAP || made === 0) continue;

      const message = createDiscordWebhookMessage();

      message.setTitle("We've updated your export ban list.");
      message.setDescription(
        `We've made some changes to who's on your export ban list named "${exportBanList.name}".\nSadly, there's too many changes for us to document them individually.`
      );

      await Core.sendExportBanListAlert(exportBanList, message);
    }
    Logger.verbose(
      'Core',
      2,
      `Finished Exporting Bans. Took ${((Date.now() - profileStartTime) / 1000).toFixed(2)}s`
    );
  }

  // Send an alert to an export ban list's Discord webhook. If Discord says the webhook no longer
  // exists, remove it from every export ban list using it so later runs stop trying it.
  static async sendExportBanListAlert(exportBanList, message) {
    const { discordWebhook } = exportBanList;
    if (deletedWebhooks.has(discordWebhook)) return;

    // Name the list rather than the webhook, as anyone with its URL can post to the channel.
    const list = `${exportBanList.server}'s List "${exportBanList.name}" (ID: ${exportBanList.id})`;

    // Webhooks saved before the web server checked them could point anywhere, so only send to
    // Discord webhooks.
    if (!isDiscordWebhookUrl(discordWebhook)) {
      if (!invalidWebhookLists.has(exportBanList.id)) {
        invalidWebhookLists.add(exportBanList.id);
        Logger.verbose(
          'Core',
          1,
          `Skipped the Discord Webhook for ${list}, as it is not a Discord webhook address.`
        );
      }
      return;
    }

    let reason;
    try {
      await sendDiscordWebhook(discordWebhook, { embeds: message.getJSON().embeds });
      return;
    } catch (err) {
      if (!DELETED_WEBHOOK_CODES.includes(err.code)) {
        Logger.verbose('Core', 1, `Failed to send Discord Webhook for ${list}: ${err.message}`);
        return;
      }
      reason = err.message;
    }

    deletedWebhooks.add(discordWebhook);

    try {
      // The lists using the webhook are read first, which locks nothing, and then changed by ID. No
      // index holds the webhook, so an update that looked for it itself would lock every export ban
      // list, and keep them locked while it waited for one that something else is changing. The
      // update matches on the webhook too, which leaves lists alone whose owners have set a new one
      // since. One that ends in a deadlock, e.g. with a list given to another user, or a lock wait
      // timeout, is made again after 5 seconds, with the read, up to 5 times in all, as the
      // import's batches are (see retryOperation).
      const count = await retryOperation(async () => {
        const lists = await ExportBanList.findAll({
          attributes: ['id'],
          where: { discordWebhook },
          raw: true
        });
        if (lists.length === 0) return 0;
        const [changed] = await ExportBanList.update(
          { discordWebhook: null },
          { where: { id: { [Op.in]: lists.map(({ id }) => id) }, discordWebhook } }
        );
        return changed;
      });
      // An owner may have set a new webhook meanwhile, so there is none left to remove.
      if (count === 0) return;
      const others =
        count > 1 ? ` and ${count - 1} other export ban list${count > 2 ? 's' : ''}` : '';
      Logger.verbose(
        'Core',
        1,
        `Removed the Discord Webhook from ${list}${others}, as Discord says it no longer exists (${reason}).`
      );
    } catch (err) {
      Logger.verbose(
        'Core',
        1,
        `Failed to remove the deleted Discord Webhook from ${list}: ${err.message}`
      );
    }
  }

  // Create an export ban: add it to its list's BattleMetrics ban list, for a BattleMetrics export
  // ban list, and mark it as created. Resolves with whether it was created, as one for BattleMetrics
  // may be left for a later run.
  static async createExportBan(exportBan, battlemetricsBans) {
    let { ExportBanList: exportBanList } = exportBan;

    if (exportBanList.type === 'battlemetrics') {
      // Add to BattleMetrics, which also marks the export ban as created. The export ban and its
      // list are read again first, as the run may have started hours ago, and either may have
      // been deleted or changed since.
      const current = await ExportBan.findOne({
        where: { id: exportBan.id },
        include: [ExportBanList]
      });
      if (!current || current.status !== 'TO_BE_CREATED' || !current.ExportBanList) return false;
      const result = await current.createBattlemetricsBan(battlemetricsBans);
      if (result !== 'created' && result !== 'found') return false;
      exportBanList = current.ExportBanList;
    } else {
      // Update the record to indicate it has been created.
      exportBan.status = 'CREATED';
      await exportBan.save();
    }

    // Send Discord alert.
    if (!exportBanList.discordWebhook || !exportBan.doDiscordAlert) return true;

    const message = createDiscordWebhookMessage({ color: '#00ff00' });

    message.setTitle(`${exportBan.SteamUser.name} has been added to your export ban list.`);
    message.setDescription(
      `[${exportBan.SteamUser.name}](${HOST}/search/${exportBan.SteamUser.id}) has reached the threshold required to be added to your export ban list named "${exportBanList.name}".\n\n* [BM RCON Link](https://www.battlemetrics.com/rcon/players?filter[search]=${exportBan.SteamUser.id}&method=quick&redirect=1)\n* [SteamID.uk Profile](https://steamid.uk/profile/${exportBan.SteamUser.id})`
    );
    message.setThumbnail(exportBan.SteamUser.avatarMedium);

    await Core.sendExportBanListAlert(exportBanList, message);
    return true;
  }

  // Delete an export ban: remove it from its list's BattleMetrics ban list, for a BattleMetrics
  // export ban list, and delete the record. Resolves with whether it was removed from the list, as
  // one for BattleMetrics may be left for a later run, or have had no BattleMetrics ban.
  static async deleteExportBan(exportBan, battlemetricsBans) {
    let { ExportBanList: exportBanList } = exportBan;

    if (exportBanList.type === 'battlemetrics') {
      // Delete from BattleMetrics, which also deletes the record. As for a creation, the export
      // ban and its list are read again first.
      const current = await ExportBan.findOne({
        where: { id: exportBan.id },
        include: [ExportBanList]
      });
      if (!current || current.status !== 'TO_BE_DELETED' || !current.ExportBanList) return false;
      const result = await current.deleteBattlemetricsBan(battlemetricsBans);
      if (result === 'gone')
        Logger.verbose(
          'Core',
          1,
          `Removed export ban (ID: ${exportBan.id}) from Lists due to error 404 during deletion.`
        );
      // Nothing was removed from the list for an export ban that had no BattleMetrics ban, so its
      // owner is not told otherwise.
      if (result === 'cleared')
        Logger.verbose(
          'Core',
          2,
          `Deleted export ban (ID: ${exportBan.id}), which had no Battlemetrics ban.`
        );
      if (result !== 'deleted' && result !== 'gone') return false;
      exportBanList = current.ExportBanList;
    } else {
      // Delete the record.
      await exportBan.destroy();
    }

    // Send Discord alert.
    if (!exportBanList.discordWebhook || !exportBan.doDiscordAlert) return true;

    const message = createDiscordWebhookMessage({ color: '#ff0000' });

    message.setTitle(`${exportBan.SteamUser.name} has been removed from your export ban list.`);
    message.setDescription(
      `[${exportBan.SteamUser.name}](${HOST}/search/${exportBan.SteamUser.id}) no longer meets the threshold required to be on your export ban list named "${exportBanList.name}" so has been removed.\n\n* [BM RCON Link](https://www.battlemetrics.com/rcon/players?filter[search]=${exportBan.SteamUser.id}&method=quick&redirect=1)\n* [SteamID.uk Profile](https://steamid.uk/profile/${exportBan.SteamUser.id})`
    );
    message.setThumbnail(exportBan.SteamUser.avatarMedium);

    await Core.sendExportBanListAlert(exportBanList, message);
    return true;
  }
}
