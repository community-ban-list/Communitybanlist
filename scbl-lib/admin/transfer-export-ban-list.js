import { sequelize } from '../db/index.js';
import { ExportBanList } from '../db/models/index.js';

// The most export ban lists a user can have, as the website allows (hasRoomForList in
// web-server/src/graphql-api/mutation/resolver.js). A transfer checks it again just before it is
// made, with the new owner's lists locked, as the website locks them to create a list, so neither
// transfers nor a list the new owner creates on the website at the same moment can take a user
// past it.
export const MAX_LISTS_PER_USER = 4;

// Whether the list can be given to the Steam user with the ID owner, a SteamID64, to tell the admin
// before they confirm it. Resolves with { outcome }:
// - 'possible': newOwner is their Steam user, { id, name, isSCBLUser }, where isSCBLUser is whether
//   they have signed in to the website, and listCount how many export ban lists they have.
// - 'already_theirs': they own the list.
// - 'unknown_user': CBL has no Steam user with that ID.
// - 'no_room': they have MAX_LISTS_PER_USER lists or more. newOwner and listCount are given too.
export async function checkTransfer(exportBanList, owner) {
  if (exportBanList.owner === owner) return { outcome: 'already_theirs' };

  // A list's owner must be one of CBL's Steam users. A player's first sign-in to the website adds
  // them, and so does the ban importer for each player on a ban list, so whether the new owner has
  // signed in is given too. The model is taken from sequelize.models, as checkLimits takes it.
  const newOwner = await sequelize.models.SteamUser.findByPk(owner, {
    attributes: ['id', 'name', 'isSCBLUser']
  });
  if (!newOwner) return { outcome: 'unknown_user' };
  const listCount = await ExportBanList.count({ where: { owner } });
  return {
    outcome: listCount >= MAX_LISTS_PER_USER ? 'no_room' : 'possible',
    newOwner,
    listCount
  };
}

// Give an export ban list to another of CBL's Steam users, by their ID, once the admin has confirmed
// it (see checkTransfer). exportBanList is the list as the admin was shown it, of which its id and
// owner are used. Only its owner changes, and the website reads a list's owner from the database on
// every request, so from then on the new owner sees the list, with its Discord webhook and
// BattleMetrics invite, and can change or delete it, and the old owner no longer can. Neither is
// told. Resolves with { outcome }, and the list was left as it is unless it is 'transferred':
// - 'transferred': the list is the new owner's.
// - 'gone': it no longer exists.
// - 'already_theirs': the new owner owns it already.
// - 'other_owner': someone else than exportBanList says owns it now, whose Steam ID is owner.
// - 'being_deleted': it is being deleted, on the website or by a removal.
// - 'no_room': the new owner has listCount lists by now, MAX_LISTS_PER_USER or more.
// - 'changed': it changed as it was being transferred.
// - 'busy': the database was busy with other changes, which held the rows the transfer needed (see
//   ExportBanList.inTransaction), so it can be tried again in a minute.
//
// A transfer does not wait for the ban importer: nothing the importer or the exports do reads or
// writes a list's owner, so a run goes on the same whoever owns the list.
// Like a list created on the website, the transfer can wait for rows a run has locked, such as the
// new owner's Steam user while the run recalculates every player's reputation, which can take most
// of a minute after a big import, and transfers confirmed meanwhile wait for it in turn. It waits
// for that before it locks any list, so changes to lists on the website are not held up behind it.
// It also waits for a change being saved on the website to the list or the new owner's lists, which
// takes a moment (see transferIfUnchanged).
export async function transferExportBanList(exportBanList, newOwner) {
  try {
    return await afterLastTransfer(() => transferIfUnchanged(exportBanList, newOwner));
  } catch (error) {
    if (error?.busy === true) return { outcome: 'busy' };
    throw error;
  }
}

// The last transfer, which the next waits for. The bot makes one transfer at a time, from reading
// the list and the new owner's lists again to writing the owner, so two confirmed at the same time
// cannot both find that the new owner has room for another list. The bot runs as a single process,
// so this is kept in memory, as the website keeps each user's changes in order (guard-changes.js
// in web-server/src/graphql-api/mutation).
let lastTransfer = Promise.resolve();

// Make a transfer once the last one has finished, whether or not that succeeded.
function afterLastTransfer(makeTransfer) {
  const result = lastTransfer.then(makeTransfer);
  lastTransfer = result.catch(() => {});
  return result;
}

// Give the list to the new owner, as the admin confirmed it, if that can still be done: the list
// and the new owner's lists are read again first, as the list may have been deleted or given to
// someone else meanwhile, or its deletion may have started, on the website or by a removal here,
// and the new owner may have made lists of their own. Gives what transferExportBanList does.
//
// The website changes lists from its own process, so the transfer is one short transaction that
// locks what it reads: the new owner's lists first (ExportBanList.lockListsOf), as a creation on
// the website locks its user's lists, so a list they create on the website meanwhile waits for the
// transfer, or the transfer for it, and is counted, and then the list itself, so a change its owner
// is saving on the website lands before the transfer or not at all. A few of these can still meet
// in a deadlock, such as a list its old owner creates at the same moment, which
// ExportBanList.inTransaction runs again (see there). A list being deleted, on the website or by a
// removal here, which holds its deletion lock, is left as it is, as the deletion goes on.
function transferIfUnchanged(exportBanList, newOwner) {
  return ExportBanList.inTransaction(async (transaction) => {
    const listCount = await ExportBanList.lockListsOf(newOwner, { transaction });
    const current = await ExportBanList.findByPk(exportBanList.id, { lock: true, transaction });
    if (!current) return { outcome: 'gone' };
    if (current.owner === newOwner) return { outcome: 'already_theirs' };
    if (current.owner !== exportBanList.owner)
      return { outcome: 'other_owner', owner: current.owner };
    if (await ExportBanList.isBeingDeleted(exportBanList.id, { transaction }))
      return { outcome: 'being_deleted' };
    if (listCount >= MAX_LISTS_PER_USER) return { outcome: 'no_room', listCount };

    // Only the owner is written, and only while the list still has the owner shown.
    const [updated] = await ExportBanList.update(
      { owner: newOwner },
      { where: { id: exportBanList.id, owner: exportBanList.owner }, transaction }
    );
    return { outcome: updated === 0 ? 'changed' : 'transferred' };
  });
}
