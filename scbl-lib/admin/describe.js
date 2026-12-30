import { logText } from '../utils/index.js';

// How the lines in the log channel about an admin's changes name what was changed.

const BAN_LIST_TYPES = {
  remote: 'Remote',
  battlemetrics: 'BattleMetrics'
};

export function plural(count, noun) {
  return `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`;
}

export function formatBanListType(type) {
  return BAN_LIST_TYPES[type] || type;
}

// A name, or other text someone chose, in quotes, as the audit log gives it: kept on one line and
// shown as written (logText), as the website's lines give names, so it cannot start a line that
// looks like another one, or hide part of its line. Only for the log.
export const quote = (text) => `"${logText(text)}"`;

// Describe the organisation for the audit log.
export function describeOrganisation(organisation) {
  return `organisation ${quote(organisation.name)} (ID: ${organisation.id})`;
}

// Describe the ban list for the audit log.
export function describeBanList(banList, organisation) {
  return `ban list ${quote(banList.name)} (ID: ${banList.id}) of ${describeOrganisation(organisation)}`;
}

// Describe a Steam user for the audit log. Steam names are their users' to choose, so they are kept
// on one line and shown as written (see quote), as ExportBanList's and the website's lines are.
export const describeSteamUser = (id, name) =>
  name ? `Steam user ${quote(name)} (ID: ${id})` : `Steam user ${id}`;

// Describe the export ban list for the audit log, with the BattleMetrics ban list it records, or
// the one given. Its name is its owner's to choose, so it is quoted as a Steam name is.
export function describeExportBanList(
  exportBanList,
  battlemetricsID = exportBanList.battlemetricsID
) {
  const battlemetrics = battlemetricsID ? `, BattleMetrics ID: ${battlemetricsID}` : '';
  const owner = describeSteamUser(exportBanList.owner, exportBanList.SteamUser?.name);
  const type = formatBanListType(exportBanList.type);
  return `export ban list ${quote(exportBanList.name)} (ID: ${exportBanList.id}, ${type}${battlemetrics}) of ${owner}`;
}
