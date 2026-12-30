import { isRunLockHeld, sequelize } from '../db/index.js';
import { Ban, BanList } from '../db/models/index.js';
import { Op } from '../db/sequelize.js';

import { markSourceChanged, readQueueSkips } from './ban-list-status.js';
import { deleteBansOfBanLists } from './delete-ban-lists.js';
import { PLAIN_STYLE } from './style.js';
import UserError from './user-error.js';

// Refuse a blank name, and one another of the organisation's ban lists has: any for a new list, or
// any but the one being renamed (banList). Ban lists are shown by name next to their organisation,
// so names must be unique within one.
export async function checkBanListName(
  name,
  organisation,
  { banList = null, style = PLAIN_STYLE } = {}
) {
  if (!name) throw new UserError('The name cannot be blank.');

  const where = { name, organisation: organisation.id };
  if (banList) where.id = { [Op.ne]: banList.id };
  if (await BanList.findOne({ where }))
    throw new UserError(
      `${style.bold(organisation.name)} already has a ban list called "${name}".`
    );
}

// Count the bans on each of the ban lists, keyed by ban list ID.
export async function countBans(banLists) {
  const counts = await Ban.count({
    where: { banList: banLists.map((banList) => banList.id) },
    group: ['banList']
  });
  return Object.fromEntries(counts.map(({ banList, count }) => [banList, count]));
}

// Save a ban list whose name, type or source was changed (see applyChanges), once the admin has
// confirmed it. newSource says that its type or source was, and deleteBans that the list has bans,
// which came from its old source, so they are deleted with the change. Resolves with { outcome }:
// - 'saved': the change was saved.
// - 'importer_running': a ban importer run is under way, so the new type or source was refused, and
//   nothing was changed. A change of the name alone never is.
//
// The importer would replace the old source's bans itself, as it does for a source changed by hand,
// but a list of 10 or more bans would keep them counting until a read confirmed them gone, at least
// 10 minutes after its first read of the new source, so deleting them here makes them stop counting
// at once.
export async function changeBanList(banList, { newSource = false, deleteBans = false } = {}) {
  // A ban importer run may be importing the list from its old source, and would save that source's
  // bans again after they are deleted, so the change is refused while a run is under way. This is
  // checked once the change is confirmed, just before it is saved: a run that starts after that
  // reads the new source.
  if (newSource && (await isRunLockHeld())) return { outcome: 'importer_running' };

  // A paused list's bans count for nothing, so its players are not queued once the importer has
  // settled them (see readQueueSkips), as read once the change is confirmed. A new type or source
  // also marks the list's row of the importer's, so the importer reads the new source in full
  // afresh, also when it had no bans to delete, e.g. as the source is changed back before the
  // importer read the one it was changed to (see markSourceChanged). A rename alone leaves the
  // list's updatedAt as it was, as readStatus takes that for when its type or source was last
  // changed.
  const skips = deleteBans ? await readQueueSkips([banList.id]) : [];
  await sequelize.transaction(async (transaction) => {
    if (deleteBans) await deleteBansOfBanLists([banList.id], transaction, { paused: skips });
    await banList.save({ transaction, silent: !newSource });
    if (newSource) await markSourceChanged(banList.id, transaction);
  });
  return { outcome: 'saved' };
}
