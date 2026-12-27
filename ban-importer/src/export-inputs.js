import { createHash } from 'crypto';

import { sequelize } from 'scbl-lib/db';
import { SCORING_FIELDS } from 'scbl-lib/db/export-membership';
import { ImporterState } from 'scbl-lib/db/importer-models';
import { QueryTypes } from 'scbl-lib/db/sequelize';

import { retryOperation } from './apply-list.js';
import { checkRunLock } from './run-control.js';

// What decides who is on the export ban lists besides the players' own bans (see
// scbl-lib/db/export-membership.js). A change to a player's bans queues that player for a
// recalculation (see export-queue.js), but a change to one of these can change any player's export
// bans and queues nobody, so the export recalculation compares them with those of the last time it
// recalculated every player, and recalculates every player again when any differs:
// - gitSha: the commit of the importer's image, as another version may work export bans out
//   differently. An image that does not know its commit ('unknown') always counts as changed.
// - day: the day, in UTC, as a ban stops counting on a list once it is older, in whole days, than
//   the list's maxBanAge, which can only happen at midnight.
// - excludedBanLists: the ban lists whose bans are left out, as they are paused.
// - banLists: the ban lists there are, as a list deleted by hand, e.g. in phpMyAdmin, takes its bans
//   with it without queueing their players.
// - exportBanLists: the export ban lists' settings and configs, as a hash. It covers when each list
//   was last saved and each config's ID, as configs are only ever made and deleted and MySQL never
//   gives an ID again. So a change that is undone again before the next run still differs, as
//   players recalculated in between were given export bans by it. Saving a list without changing
//   who is on it, e.g. its webhook, counts as a change too, which costs only the recalculation.
//
// The step reads the inputs before its first batch and again after its last. Two changes can still
// be missed. One is a config that is made while a step runs and deleted again, as making one does
// not save its list, when it is deleted before that step ends, or before the next run when the step
// did not finish. The other is a list's settings changed and changed back within the second it was
// last saved in, as the column holds whole seconds. The next check of every player corrects the
// players they left wrong (see CHECK_HOURS in export-ban-manager.js).
//
// The run says which of them differ by these names.
const CHANGES = {
  gitSha: 'another version of the importer',
  day: 'a new day in UTC',
  excludedBanLists: 'ban lists paused or counting again',
  banLists: 'ban lists added or removed',
  exportBanLists: 'export ban lists or their configs changed'
};

// The ImporterState row that keeps the last recalculation of every player that finished, as
// { inputs, startedAt }: when the run that made it started, and the inputs as they were read before
// its first batch. An input that had changed once that recalculation was done, or once an
// incremental one after it was, is null instead, so it differs for the next run whatever it is by
// then. While a recalculation of every player that had to be made is under way, as an input had
// changed, the row is { pending: true }. One that stops part-way leaves it so, and the next run
// recalculates every player again, also when the input has changed back since, as the players it
// reached were recalculated with the change.
export const STATE_ROW = 'exportRecalculation';

const READ_DAY = 'SELECT CURDATE() AS day';
const READ_BAN_LISTS = 'SELECT id FROM BanLists ORDER BY id';
const READ_EXPORT_BAN_LISTS = `SELECT id, ${SCORING_FIELDS.join(', ')}, updatedAt FROM ExportBanLists ORDER BY id`;
const READ_CONFIGS =
  'SELECT id, exportBanList, banList, activePoints, expiredPoints FROM ExportBanListConfigs ORDER BY id';

// Read the inputs as they are now, given the IDs of the ban lists the run leaves out, which must be
// the ones it gives the recalculation. The reads lock nothing. They go through Sequelize's pool,
// whose connections are in UTC, as the recalculation's are, so the day is the one bans' ages are
// counted by. Each input read before a batch is at most as new as the one the batch uses, so
// comparing them never misses a change the batch saw.
export async function readInputs(excludedBanLists) {
  const select = (sql) => retryOperation(() => sequelize.query(sql, { type: QueryTypes.SELECT }));
  const [{ day }] = await select(READ_DAY);
  const banLists = await select(READ_BAN_LISTS);
  const exportBanLists = [await select(READ_EXPORT_BAN_LISTS), await select(READ_CONFIGS)];
  return {
    gitSha: process.env.GIT_SHA || 'unknown',
    day: String(day),
    excludedBanLists: [...excludedBanLists].sort((a, b) => a - b),
    banLists: banLists.map(({ id }) => id),
    exportBanLists: createHash('sha256').update(JSON.stringify(exportBanLists)).digest('hex')
  };
}

// Which inputs differ between two reads of them, in words, or [] when none does. An input that
// either lacks, e.g. as the row was changed by hand, differs.
export function changedInputs(before, now) {
  return Object.entries(CHANGES)
    .filter(
      ([name]) =>
        now[name] === 'unknown' || JSON.stringify(before?.[name]) !== JSON.stringify(now[name])
    )
    .map(([, change]) => change);
}

// The inputs that are the same in two reads of them, the others being null, which differs from
// anything readInputs gives.
export function unchangedInputs(before, now) {
  return Object.fromEntries(
    Object.entries(before).map(([name, value]) => [
      name,
      JSON.stringify(value) === JSON.stringify(now[name]) ? value : null
    ])
  );
}

// Read the last recalculation of every player: { inputs, startedAt }, startedAt in milliseconds,
// or { why } when there is none to go by, so every player must be recalculated, saying why.
export async function readLastFull() {
  const row = await retryOperation(() => ImporterState.findByPk(STATE_ROW));
  const { pending, inputs, startedAt } = row?.value ?? {};
  if (pending) return { why: 'the last recalculation of every player did not finish' };
  if (!inputs) return { why: 'no earlier recalculation of every player on record' };
  return { inputs, startedAt: Date.parse(startedAt) };
}

// Save the row, unless the run no longer holds its locks, as another may then have saved its own.
async function save(value) {
  await checkRunLock();
  await retryOperation(() => ImporterState.upsert({ name: STATE_ROW, value }));
}

// Say that a recalculation of every player is under way that had to be made.
export function savePending() {
  return save({ pending: true });
}

// Say that a recalculation of every player finished, given its inputs and when its run started, in
// milliseconds.
export function saveFull({ inputs, startedAt }) {
  return save({ inputs, startedAt: new Date(startedAt).toISOString() });
}
