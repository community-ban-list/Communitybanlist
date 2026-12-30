import axios from 'axios';

import { BATTLEMETRICS_API_KEY } from '../config.js';
import { BanList, ExportBanList, Organisation } from '../db/models/index.js';
import { Op } from '../db/sequelize.js';
import { parseRemoteFile } from '../player-ids.js';
import { isSameBattlemetricsID, normaliseBattlemetricsID } from '../utils/index.js';

import { plural } from './describe.js';
import { PLAIN_STYLE } from './style.js';
import UserError from './user-error.js';

const CHECK_TIMEOUT = 30 * 1000;

// Requests are made directly, each once, rather than through scbl-lib's BattleMetrics API, which
// retries failed requests and waits out BattleMetrics' rate limits, for minutes, so that a wrong
// ban list ID is reported straight away, and a BattleMetrics that is slow or does not answer holds
// the reply up no longer than the check's time limits.
const battlemetrics = axios.create({
  baseURL: 'https://api.battlemetrics.com/',
  timeout: CHECK_TIMEOUT,
  headers: { Authorization: `Bearer ${BATTLEMETRICS_API_KEY}` }
});

// Describe a failed request without the request config, as that includes the API key.
function describeRequestError(err) {
  if (err.response) return `the server responded with HTTP ${err.response.status}`;
  return err.code || err.message;
}

// Validate a ban list source for the type and normalise it to what the ban importer expects.
export function parseBanListSource(type, input, { style = PLAIN_STYLE } = {}) {
  const source = input.trim();

  if (type === 'remote') {
    if (!URL.canParse(source) || !['http:', 'https:'].includes(new URL(source).protocol))
      throw new UserError(
        `Remote ban list sources must be a link, e.g. ${style.code('https://example.com/bans.txt')}.`
      );
    return source;
  }

  if (type === 'battlemetrics') {
    if (source.includes('accept-invite'))
      throw new UserError(
        "That's a ban list invite. Accept it in BattleMetrics with the CBL organisation first, then use the ID of the ban list."
      );

    // Accept a link to the ban list as well as its ID.
    const match = source.match(/ban-lists\/([\w-]+)/);
    const id = match ? match[1] : source;
    if (!/^[\w-]+$/.test(id))
      throw new UserError(
        'BattleMetrics ban list sources must be the ID of the ban list, or a link to it.'
      );
    return id;
  }

  throw new UserError(`Unsupported ban list type "${type}".`);
}

// CBL's own BattleMetrics export ban lists can be read like a partner's ban list, but importing one
// would feed the players CBL exports back in as new bans, which keeps them on the export ban lists.
// The IDs are compared ignoring case, hyphens and spaces, as the ban importer compares them.
async function checkNotExportBanList(source) {
  const exportBanLists = await ExportBanList.findAll({
    attributes: ['id', 'battlemetricsID'],
    where: { battlemetricsID: { [Op.ne]: null } }
  });
  const exportBanList = exportBanLists.find(({ battlemetricsID }) =>
    isSameBattlemetricsID(battlemetricsID, source)
  );
  if (!exportBanList) return;

  throw new UserError(
    `That source is one of CBL's own export ban lists (#${exportBanList.id}), not a partner's ban list. Importing it would feed the players CBL exports back in as new bans.`
  );
}

// Refuse a source that another ban list already uses, any for a new list, or any but the one being
// changed (banList), or that is one of CBL's own export ban lists. Importing the same source twice
// would count each of its bans twice. These checks are always made, also for a source saved without
// checkBanListSource's test fetch.
export async function checkBanListSourceUnused(
  type,
  source,
  { banList = null, style = PLAIN_STYLE } = {}
) {
  if (type === 'battlemetrics') await checkNotExportBanList(source);

  const where = { type, source };
  if (banList) where.id = { [Op.ne]: banList.id };

  const existing = await BanList.findOne({ where, include: [Organisation] });
  if (!existing) return;

  const usedBy = `${style.bold(existing.Organisation.name)} / ${style.bold(existing.name)}`;
  throw new UserError(`That source is already used by ${usedBy} (#${existing.id}).`);
}

// Fetch the ban list the way the ban importer does and describe what was found.
export async function checkBanListSource(type, source, { style = PLAIN_STYLE } = {}) {
  return type === 'battlemetrics'
    ? checkBattlemetricsSource(source, style)
    : checkRemoteSource(source, style);
}

async function checkRemoteSource(source, style) {
  let data;
  try {
    ({ data } = await axios.get(source, {
      timeout: CHECK_TIMEOUT,
      responseType: 'text',
      transformResponse: (body) => body
    }));
  } catch (err) {
    throw new UserError(`Could not fetch the ban list: ${describeRequestError(err)}.`);
  }

  // The file is read by the ban importer's own rule. A blank file is a list with no bans, which may
  // be meant, so the error suggests saving it without checking it. Any other file with no bans, such
  // as an error page, or one of EOS IDs only, the importer would fail on every cycle, so the check
  // says why in its words, and does not suggest that.
  const { bans, problem } = parseRemoteFile(data);
  if (problem)
    throw new UserError(
      `Fetched the link, but the ban importer would fail to import it: ${problem}`
    );
  if (bans.length === 0)
    throw new UserError(
      `Fetched the link, but the file is empty. Use ${style.skipCheck} if the list is meant to be empty.`
    );

  return `Found ${plural(bans.length, 'ban')}.`;
}

// The list's expired bans count too, as the importer reads them. BattleMetrics' API documentation
// says that GET /bans hides expired bans unless filter[expired] is true, although without the
// filter it gives them too, so the filter is sent, and a list whose bans have all expired is not
// taken for an empty one.
async function checkBattlemetricsSource(source, style) {
  let data;
  try {
    ({ data } = await battlemetrics.get('bans', {
      params: { 'filter[banList]': source, 'filter[expired]': 'true', 'page[size]': 100 }
    }));
  } catch (err) {
    throw new UserError(
      `Could not fetch the BattleMetrics ban list: ${describeRequestError(
        err
      )}. Check the ID and that the CBL BattleMetrics organisation has accepted the list's invite.`
    );
  }

  // The ban importer, with its count check on, as by default, fails a read that gives no count of
  // the list's bans, whether it gives bans or not, as it cannot check that the read got every ban,
  // so a list with no count is refused in the importer's words, without suggesting to save it
  // without checking it. A count that is missing, or not a whole number of 0 or more, is no count,
  // as the importer reads it. BattleMetrics answers a list that CBL may see, but not its bans, with no bans that it still
  // counts. The importer fails such a list as one CBL cannot read, as it has not emptied, so it is
  // refused in its words too. Only a list that gives no bans and counts none is empty.
  const bans = Array.isArray(data?.data) ? data.data : [];
  const total = data?.meta?.total;
  if (!Number.isInteger(total) || total < 0)
    throw new UserError(
      "BattleMetrics gave no count of the list's bans, so it could not be checked that every ban was read, and the ban importer would fail to import it."
    );
  if (bans.length === 0 && total > 0)
    throw new UserError(
      `BattleMetrics counts ${plural(total, 'ban')} on the list but gave none of them, so CBL may not be allowed to see its bans, and the ban importer would fail to import it.`
    );
  if (bans.length === 0)
    throw new UserError(
      `Found no bans on the BattleMetrics ban list. Check the ID and that the CBL BattleMetrics organisation has accepted the list's invite, or use ${style.skipCheck} if the list is meant to be empty.`
    );

  // The list's name helps confirm the right list was used, but is not needed to import it. It is
  // read while BattleMetrics is asked whether it lists the list for CBL.
  const [banList, listed] = await Promise.all([
    battlemetrics.get(`ban-lists/${encodeURIComponent(source)}`).catch(() => null),
    isListedForCBL(source)
  ]);
  const name = banList?.data?.data?.attributes?.name;

  const count = data.links && data.links.next ? `${bans.length}+ bans` : plural(bans.length, 'ban');
  const found = name
    ? `Found ${count} on the BattleMetrics ban list "${name}".`
    : `Found ${count}.`;
  if (listed !== false) return found;
  const unlisted = style.bold(
    'BattleMetrics does not list it among the ban lists the CBL organisation can see'
  );
  return `${found} ${unlisted}, so its new bans are saved, but none are removed while BattleMetrics does not list it.`;
}

// BattleMetrics' list of the ban lists the CBL organisation can see, its own and those it
// subscribes to.
const BAN_LISTS = new URL('https://api.battlemetrics.com/ban-lists');

// Whether BattleMetrics lists the source among the ban lists the CBL organisation can see, as the
// ban importer's access check asks: true or false, or null when BattleMetrics could not be asked.
// The importer saves the new bans of a list that BattleMetrics does not list, but removes none of
// them, so the check warns of that, without refusing the list, and a list that could not be
// checked is saved without a word, as the importer goes without its check then too. The list of
// ban lists is read a page at a time, 100 to a page, as the importer reads it, and fails, as there,
// on a ban list without an ID, and the IDs are compared ignoring case, hyphens and spaces, as the
// importer compares them. Each page is asked for once, and all of them within CHECK_TIMEOUT, so a
// BattleMetrics that is slow or does not answer holds the reply up no longer than that. Only links
// to the next page of the same list are followed, each once, so a wrong link can neither send the
// API key elsewhere nor loop.
async function isListedForCBL(source) {
  const signal = AbortSignal.timeout(CHECK_TIMEOUT);
  const visited = new Set();
  let page = new URL(BAN_LISTS);
  page.searchParams.set('page[size]', 100);
  try {
    while (page) {
      if (
        page.origin !== BAN_LISTS.origin ||
        page.pathname !== BAN_LISTS.pathname ||
        visited.has(page.href)
      )
        return null;
      visited.add(page.href);
      const { data } = await battlemetrics.get('ban-lists', {
        params: Object.fromEntries(page.searchParams),
        signal
      });
      const banLists = Array.isArray(data?.data) ? data.data : null;
      if (!banLists || banLists.some((banList) => normaliseBattlemetricsID(banList?.id) === ''))
        return null;
      if (banLists.some((banList) => isSameBattlemetricsID(banList.id, source))) return true;
      const next = data.links?.next;
      page = next ? new URL(typeof next === 'string' ? next : next.href, BAN_LISTS) : null;
    }
    return false;
  } catch {
    return null;
  }
}
