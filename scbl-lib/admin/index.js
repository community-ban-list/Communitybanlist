import applyChanges from './apply-changes.js';
import {
  checkBanListSource,
  checkBanListSourceUnused,
  parseBanListSource
} from './ban-list-source.js';
import {
  markSourceChanged,
  NO_TABLES,
  pauseState,
  readPause,
  readPaused,
  readQueueSkips,
  readStatus
} from './ban-list-status.js';
import { changeBanList, checkBanListName, countBans } from './ban-lists.js';
import {
  deleteBanLists,
  deleteBansOfBanLists,
  describeBanListDeletion,
  summariseBanListBans,
  summariseBanListDeletion
} from './delete-ban-lists.js';
import {
  describeBanList,
  describeExportBanList,
  describeOrganisation,
  describeSteamUser,
  formatBanListType,
  plural,
  quote
} from './describe.js';
import { checkOrganisationName, createOrganisation, parseDiscordLink } from './organisations.js';
import {
  checkBattlemetricsAccess,
  hasBattlemetricsBanList,
  keySees,
  planOutsideLimitsRemoval,
  removeExportBanList,
  removeExportBanListsOutsideLimits
} from './remove-export-ban-lists.js';
import { PLAIN_STYLE } from './style.js';
import {
  checkTransfer,
  MAX_LISTS_PER_USER,
  transferExportBanList
} from './transfer-export-ban-list.js';
import UserError from './user-error.js';

// The admin operations behind the Discord bot's /org, /banlist and /exportbanlist commands: what an
// admin can do to the partner organisations, their ban lists and users' export ban lists, with the
// checks, locks and transactions each needs, apart from Discord, so they can be read and tested
// without it. The bot's commands decide who may use them, ask them to confirm what cannot be undone,
// post the change to the log channel, and word the outcomes, which come as data. Where a check
// refuses what the admin entered, it throws a UserError, whose message is for them, marked up in the
// style the command gives (see style.js).
export {
  // Errors for the admin, and how messages are marked up.
  UserError,
  PLAIN_STYLE,

  // Organisations: read a Discord link, check a name, and create one with its first ban list.
  parseDiscordLink,
  checkOrganisationName,
  createOrganisation,

  // Ban lists: check a name, read a source and check it, and save a changed list. A new list is
  // saved with BanList.create once it is checked.
  checkBanListName,
  parseBanListSource,
  checkBanListSourceUnused,
  checkBanListSource,
  changeBanList,

  // Set new values on a record, and describe what changed, for the log.
  applyChanges,

  // What the ban importer's tables say of ban lists: which are paused, and how each was imported.
  // Suspending and resuming a list are in scbl-lib/db/ban-list-suspensions.
  NO_TABLES,
  readPaused,
  readPause,
  pauseState,
  readStatus,
  readQueueSkips,
  markSourceChanged,

  // Count and delete ban lists, with their bans and configs, or their bans alone. deleteBanLists
  // also deletes an organisation with its lists.
  countBans,
  summariseBanListBans,
  summariseBanListDeletion,
  describeBanListDeletion,
  deleteBansOfBanLists,
  deleteBanLists,

  // Export ban lists: remove one, or those outside today's limits, after checking which
  // BattleMetrics ban lists CBL's key can see.
  hasBattlemetricsBanList,
  checkBattlemetricsAccess,
  keySees,
  removeExportBanList,
  planOutsideLimitsRemoval,
  removeExportBanListsOutsideLimits,

  // Give an export ban list to another user.
  MAX_LISTS_PER_USER,
  checkTransfer,
  transferExportBanList,

  // How the log names what was changed.
  plural,
  quote,
  formatBanListType,
  describeOrganisation,
  describeBanList,
  describeSteamUser,
  describeExportBanList
};
