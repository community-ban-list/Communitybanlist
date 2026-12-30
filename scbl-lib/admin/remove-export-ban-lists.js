import { ExportBanList } from '../db/models/index.js';

// Export ban lists are removed the way the website's Delete button removes them, with
// ExportBanList's deleteExportBanList, and their owners are not told. Like the website, a removal
// holds the list's deletion lock while it deletes the list (ExportBanList.whileDeleting), so the
// two never delete a list at once, and meanwhile the website refuses changes to the list and a
// transfer leaves it as it is. The lists outside today's limits are found with the website's own
// rules and the EXPORT_* settings, through ExportBanList's checkLimits, so the bot needs the same
// settings as the web server.
//
// A removal does not wait for the ban importer, as the website's Delete button does not: what a
// run, or a cycle of the importer service, does meanwhile to the list's export bans it could as
// well have done just before the removal (see discord-bot/README.md). Before each request to
// BattleMetrics for an export ban, the importer reads the export ban and its list again, so it adds
// no ban once the list is gone, or no longer records its BattleMetrics ban list. Until the list is
// gone, it may still delete a ban it recorded, as a deletion needs no ban list: that only takes
// CBL's own ban off the ban list being removed. It never adds an invite or a subscriber, and a
// removal takes those off the ban list before CBL's organisation leaves it, so a ban added
// meanwhile reaches no one once the removal is done. And the export bans the importer works out for
// a list that is gone cannot be saved, as their list must exist.

export const hasBattlemetricsBanList = (exportBanList) =>
  exportBanList.type === 'battlemetrics' && Boolean(exportBanList.battlemetricsID);

// Which BattleMetrics ban lists CBL's BattleMetrics API key can see, compared with those the given
// export ban lists record, or those all of CBL's export ban lists do when none are given. Deleting
// a list treats a ban list BattleMetrics does not know as already gone, so with a key from an
// account outside CBL's organisation, a list would be deleted while its ban list stayed on
// BattleMetrics. Gives { error } when BattleMetrics could not be asked, and otherwise the IDs of
// the ban lists the key can see (visible), how many ban lists the export ban lists record
// (recorded), and how many of those it can see (seen).
export async function checkBattlemetricsAccess(exportBanLists = null) {
  const recording =
    exportBanLists ??
    (await ExportBanList.findAll({
      attributes: ['id', 'type', 'battlemetricsID'],
      where: { type: 'battlemetrics' }
    }));
  const recorded = recording
    .filter(hasBattlemetricsBanList)
    .map((exportBanList) => exportBanList.battlemetricsID);

  let visible;
  try {
    visible = await ExportBanList.findVisibleBattlemetricsBanLists();
  } catch (error) {
    return { error };
  }
  return {
    visible,
    recorded: recorded.length,
    seen: recorded.filter((id) => visible.has(id)).length
  };
}

// Whether CBL's BattleMetrics key could see the BattleMetrics ban list with this ID, as access
// (from checkBattlemetricsAccess) gives it.
export const keySees = (battlemetricsID, access) =>
  Boolean(battlemetricsID && access?.visible?.has(battlemetricsID));

// Remove an export ban list, whoever owns it, once the admin has confirmed it. exportBanList is the
// list as the admin was shown it, with its owner's SteamUser if it was loaded, and access is what
// checkBattlemetricsAccess gave before they confirmed, or null for a list with no BattleMetrics ban
// list. A list can be removed whatever access says, as this is how a list whose ban list
// BattleMetrics really no longer has is removed, so the admin is to be told before they confirm.
//
// The list is deleted under its deletion lock, as the website's Delete button does, so the two
// never delete a list at once, and meanwhile the website refuses changes to it and a transfer
// leaves it as it is. Resolves with { outcome }:
// - 'removed': it was deleted. battlemetrics says what happened on BattleMetrics:
//   - 'deleted': its ban list was deleted;
//   - 'gone': BattleMetrics no longer had its ban list, which CBL's key could see before;
//   - 'not_seen': BattleMetrics did not know its ban list, but CBL's key was not shown to see it
//     before, so it may still be there, with its subscribers, and is to be checked by hand;
//   - 'none': it recorded no ban list.
// - 'failed': it could not be deleted, for error, whose stage and busy say what failed (see
//   ExportBanList.deleteExportBanList). The list is kept, and can be removed again.
// - 'being_deleted': its deletion lock is held already, as its owner is deleting it on the website
//   or another removal is under way, so it was left as it is.
// - 'gone': it no longer exists.
// battlemetricsID, for 'removed' and 'failed', is the ban list it recorded as the removal began,
// which the removal clears from the list. Fails when the deletion lock cannot be taken at all.
export async function removeExportBanList(exportBanList, access) {
  try {
    return await ExportBanList.whileDeleting(exportBanList.id, () =>
      removeConfirmed(exportBanList, access)
    );
  } catch (error) {
    if (error?.beingDeleted !== true) throw error;
    return { outcome: 'being_deleted' };
  }
}

// Remove the list the admin confirmed, while its deletion lock is held (see removeExportBanList),
// as it is now, which its owner may have changed or deleted meanwhile.
async function removeConfirmed(exportBanList, access) {
  const current = await ExportBanList.findByPk(exportBanList.id);
  if (!current) return { outcome: 'gone' };

  // The list read again has no Steam user with it, so ExportBanList's lines about the deletion get
  // the owner's Steam name from the list as it was shown, unless someone else owns it now.
  if (current.owner === exportBanList.owner) current.SteamUser = exportBanList.SteamUser;

  // The ban list the removal deletes, which it clears from the list: the list's as it is now, which
  // differs from the one shown only when the list was still being made.
  const { battlemetricsID } = current;
  try {
    const battlemetrics = await current.deleteExportBanList();
    // BattleMetrics not knowing the ban list only shows that it is gone when CBL's key could see it
    // before the removal. Otherwise the key may just not see it, and it may still be there.
    if (battlemetrics === 'gone' && !keySees(battlemetricsID, access))
      return { outcome: 'removed', battlemetrics: 'not_seen', battlemetricsID };
    return { outcome: 'removed', battlemetrics, battlemetricsID };
  } catch (error) {
    return { outcome: 'failed', error, battlemetricsID };
  }
}

// Why a list outside the limits is left as it is, or null when it can be removed.
function whyLeft(exportBanList, access) {
  if (!hasBattlemetricsBanList(exportBanList)) return null;
  if (!access) return 'access_not_checked';
  if (access.error) return 'access_unknown';
  if (access.seen === 0) return 'sees_none';
  if (!keySees(exportBanList.battlemetricsID, access)) return 'not_seen';
  return null;
}

// Of the lists checked, all of CBL's as ExportBanList.checkLimits({ keepRecountErrors: true }) gives
// them, those outside today's limits, which are the ones with problems: a list whose players could
// not be counted by its settings now (recountError) may be over its type's cap or not, so it is only
// one of them when it breaks the points rules. Gives:
// - plan: each as { check, left }, where left is null for a list to remove, or why it is left as it
//   is, as CBL's BattleMetrics key cannot be shown to see its BattleMetrics ban list:
//   - 'access_unknown': BattleMetrics could not be asked;
//   - 'sees_none': the key can see none of the ban lists CBL's lists record, so it may belong to an
//     account outside CBL's organisation;
//   - 'not_seen': the key can see others of them, but not this one;
//   - 'access_not_checked': only from removeExportBanListsOutsideLimits, for a list that had no ban
//     list as the removal was planned, when none of the others had one either.
// - access: what checkBattlemetricsAccess gave, or null when no list outside the limits has a
//   BattleMetrics ban list, as BattleMetrics is only asked when one has.
export async function planOutsideLimitsRemoval(lists) {
  const outside = lists.filter((check) => check.problems.length > 0);
  // The key must see some of the ban lists all of CBL's lists record, and each list's own.
  const access = outside.some(({ exportBanList }) => hasBattlemetricsBanList(exportBanList))
    ? await checkBattlemetricsAccess(lists.map(({ exportBanList }) => exportBanList))
    : null;
  return {
    plan: outside.map((check) => ({ check, left: whyLeft(check.exportBanList, access) })),
    access
  };
}

// Remove the lists outside today's limits, one after another, once the admin has confirmed them:
// checks and access are those planOutsideLimitsRemoval gave, without the lists it leaves. Removing
// a BattleMetrics list takes several requests within the bot's BattleMetrics budget, so this can
// take many minutes. Each list's result is given as it is done, and the next is started once the
// command asks for it: { check, outcome }, where check is the list as it was last checked, and
// outcome is:
// - 'removed': battlemetrics is 'deleted', 'gone' or 'none', as for removeExportBanList.
// - 'failed': for error, at a stage: 'check', as it could not be checked again, 'lock', as its
//   deletion lock could not be taken, or 'deletion', as for removeExportBanList.
// - 'left': for a reason: 'gone', as it no longer exists, 'within_limits', as it is now within
//   today's limits, 'changed', as it changed while it was being checked, 'being_deleted', as its
//   deletion lock was held already, or one of planOutsideLimitsRemoval's.
// battlemetricsID is given with 'removed' and a failed 'deletion', as for removeExportBanList.
//
// It stops after a list whose battlemetrics is 'gone'. BattleMetrics listed the list's ban list when
// the removal was planned, so its being gone now means the ban list was deleted meanwhile, or CBL's
// key lost its access to CBL's ban lists. Then every list after it would be deleted while its ban
// list stayed on BattleMetrics, so the removal stops for the admin to look.
export async function* removeExportBanListsOutsideLimits(checks, access) {
  for (const check of checks) {
    const result = await removeOne(check, access);
    yield result;
    if (result.battlemetrics === 'gone') return;
  }
}

// A list that could not be checked again just before its removal, which is left, as failed.
const notCheckedAgain = (check, error) => ({ check, outcome: 'failed', stage: 'check', error });

// Remove one list outside the limits, as it is now: it is read and checked again first, as its
// owner may have changed or deleted it since the preview.
async function removeOne(check, access) {
  let current;
  try {
    ({
      lists: [current]
    } = await ExportBanList.checkLimits({
      ids: [check.exportBanList.id],
      keepRecountErrors: true
    }));
  } catch (error) {
    // Reading it failed, so it is left.
    return notCheckedAgain(check, error);
  }
  if (!current) return { check, outcome: 'left', reason: 'gone' };
  if (current.problems.length === 0) {
    // Its players could not be counted by its settings now, and it is within the points rules, so
    // whether it is still over its type's cap is not known, and it is left. One that breaks the
    // points rules, which need no count, is removed all the same.
    if (current.recountError) return notCheckedAgain(current, current.recountError);
    // It is within the limits now, as its owner has changed it, or with no change to it, e.g. as
    // the importer has updated its export bans since a ban list was paused, which leaves that ban
    // list's bans out of them.
    return { check: current, outcome: 'left', reason: 'within_limits' };
  }
  const left = whyLeft(current.exportBanList, access);
  if (left) return { check: current, outcome: 'left', reason: left };

  // From here until the list is gone, its deletion lock is held, as the website's Delete button
  // holds it, so the two never delete a list at once, and meanwhile the website refuses changes to
  // it and a transfer leaves it as it is. A list whose deletion lock is held already, as its owner
  // is deleting it on the website or another removal is under way, is left as it is. The lock is
  // taken once the list has been checked, so the website is not held up while its players are
  // counted again. A lock that cannot be taken, e.g. as its connection cannot be opened, leaves the
  // list as it is, as failed: it is the only thing that can fail here, as removeUnchanged gives its
  // own errors in its result.
  try {
    return await ExportBanList.whileDeleting(current.exportBanList.id, () =>
      removeUnchanged(current)
    );
  } catch (error) {
    if (error?.beingDeleted === true)
      return { check: current, outcome: 'left', reason: 'being_deleted' };
    return { check: current, outcome: 'failed', stage: 'lock', error };
  }
}

// Remove a list outside the limits that was just checked again, as current gives it, while its
// deletion lock is held (see removeOne), unless it has changed since. Checking the list takes a
// moment, longer when its players are counted again, and its owner may have changed it on the
// website meanwhile, so it is read once more, with its row locked, which waits for a change the
// website is saving, and left if it has changed since it was checked. From then on the website
// refuses changes to it, as its deletion lock is held.
async function removeUnchanged(current) {
  let change;
  try {
    change = await ExportBanList.changeSince(current);
  } catch (error) {
    return notCheckedAgain(current, error);
  }
  if (change === 'deleted') return { check: current, outcome: 'left', reason: 'gone' };
  if (change) return { check: current, outcome: 'left', reason: 'changed' };

  const { battlemetricsID } = current.exportBanList;
  try {
    // ExportBanList's lines are important, as the command's own are, so they reach the log
    // channel in order with them, never after a summary of the removal.
    const battlemetrics = await current.exportBanList.deleteExportBanList({ important: true });
    return { check: current, outcome: 'removed', battlemetrics, battlemetricsID };
  } catch (error) {
    return { check: current, outcome: 'failed', stage: 'deletion', error, battlemetricsID };
  }
}
