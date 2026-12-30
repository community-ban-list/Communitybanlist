import { EmbedBuilder, escapeMarkdown, time, TimestampStyles } from 'discord.js';

import { formatBanListType, pauseState, plural } from 'scbl-lib/admin';

// The CBL brand colour used in its Discord webhook messages.
const COLOR = 0xffc40b;

export function bold(text) {
  return `**${escapeMarkdown(text)}**`;
}

export function truncate(text, length) {
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

// How scbl-lib's admin operations mark up their messages for Discord (see scbl-lib/admin/style.js).
export const STYLE = {
  bold,
  code: (text) => `\`${text}\``,
  skipCheck: '`skip_check`'
};

export function formatBanListName(banList, organisation) {
  return `${bold(organisation.name)} / ${bold(banList.name)}`;
}

// What a paused ban list's row says, on a few lines: since when it is suspended or resuming, by
// whom, and why. Who and why are as the admin gave them, so they are escaped.
export function describePause(paused) {
  const state = pauseState(paused);
  if (!state) return 'Not paused: it is imported, and its bans count.';
  const since = time(paused.suspendedAt, TimestampStyles.ShortDateTime);
  const lines = [
    state === 'suspended'
      ? `Suspended since ${since} by ${escapeMarkdown(paused.suspendedBy)}: it is not imported, and its bans count for nothing.`
      : `Resuming since ${time(paused.resumedAt, TimestampStyles.ShortDateTime)}, after being suspended since ${since} by ${escapeMarkdown(paused.suspendedBy)}: it is imported again, and its bans count again once the ban importer has read it in full and confirmed the bans it no longer has.`
  ];
  if (paused.reason) lines.push(`Reason: ${escapeMarkdown(paused.reason)}`);
  return lines.join('\n');
}

export function formatBanListSource(banList) {
  if (banList.type === 'battlemetrics')
    return `[${banList.source}](https://www.battlemetrics.com/rcon/ban-lists/${banList.source})`;
  return banList.source;
}

// The organisation and its ban lists, each with its number of bans, and marked when it is paused,
// by the paused lists' rows, by ban list ID (paused).
export function organisationEmbed(organisation, banLists, banCounts, paused = new Map()) {
  const description = banLists
    .map((banList) => {
      const state = pauseState(paused.get(banList.id));
      return `${bold(banList.name)} (#${banList.id}) · ${formatBanListType(banList.type)} · ${plural(
        banCounts[banList.id] || 0,
        'ban'
      )}${state ? ` · ${state}` : ''}\n${formatBanListSource(banList)}`;
    })
    .join('\n\n');

  return new EmbedBuilder()
    .setColor(COLOR)
    .setTitle(truncate(organisation.name, 256))
    .setDescription(truncate(description || 'No ban lists yet. Add one with `/banlist add`.', 4096))
    .addFields(
      { name: 'ID', value: String(organisation.id), inline: true },
      { name: 'Discord', value: truncate(organisation.discord || 'None', 1024), inline: true },
      {
        name: 'Added',
        value: time(organisation.createdAt, TimestampStyles.ShortDate),
        inline: true
      }
    );
}

// The ban list, with what its paused row says, when it is given and the list is paused.
export function banListEmbed(banList, organisation, paused = null) {
  const embed = new EmbedBuilder()
    .setColor(COLOR)
    .setTitle(truncate(`${organisation.name} / ${banList.name}`, 256))
    .addFields(
      { name: 'ID', value: String(banList.id), inline: true },
      { name: 'Type', value: formatBanListType(banList.type), inline: true },
      { name: 'Source', value: truncate(formatBanListSource(banList), 1024) }
    );
  if (pauseState(paused))
    embed.addFields({ name: 'Paused', value: truncate(describePause(paused), 1024) });
  return embed;
}

// The states of a list's import, as the ban importer keeps them in its BanListSyncs row.
const IMPORT_STATES = {
  ok: 'OK',
  failing: 'Failing',
  held: 'Imported, with removals held until they are confirmed',
  access_lost: 'CBL cannot read it on BattleMetrics',
  self_import: "Not imported, as its source is one of CBL's own export ban lists"
};

// What a list's status says when its type or source was changed and the ban importer has not read
// it since, or not finished switching it to its new source (see readStatus), on its own line and
// in short, for a list of lists.
const SOURCE_CHANGES = {
  unread: {
    line: 'Its type or source was changed, and the ban importer has not read it since.',
    short: 'type or source changed, not read since'
  },
  replacing: {
    line: 'Its type or source was changed, and the ban importer has not finished switching it to the new source yet.',
    short: 'type or source changed, switch not finished yet'
  }
};

// A time, as Discord shows it in each reader's own time zone, relative to now, or never.
const when = (value) => (value ? time(new Date(value), TimestampStyles.RelativeTime) : 'never');
const count = (value) =>
  value === null || value === undefined ? 'unknown' : plural(Number(value), 'ban');

// What a list's status says first, from its BanListSyncs row (sync), when its type or source was
// changed and the ban importer has not read it since, or not finished switching it to its new
// source, or null.
export function describeSourceChange(sync) {
  return SOURCE_CHANGES[sync?.sourceChange]?.line ?? null;
}

// How the ban importer last imported a list, on a few lines, from its BanListSyncs row (sync), or
// that it has not imported it yet, and the bans it holds back from removing (removals: waiting for a
// confirming read, and held for an admin). A list whose type or source was changed says so first
// (see describeSourceChange): with nothing else until the importer has read it since, as nothing in
// the row is of its source until then, and with the rest after that, as all of it is.
export function describeImport(sync, removals = { waiting: 0, held: 0 }) {
  if (!sync) return 'Not imported yet.';
  const changed = describeSourceChange(sync);
  if (sync.sourceChange === 'unread') return changed;
  const lines = [
    `${IMPORT_STATES[sync.state] ?? escapeMarkdown(String(sync.state))} · last imported ${when(sync.lastSuccessAt)} · last read in full ${when(sync.lastFullScanAt)}`,
    `${count(sync.storedCount)} stored${sync.headTotal === null || sync.headTotal === undefined ? '' : ` · ${count(sync.headTotal)} on BattleMetrics`}`
  ];
  if (changed) lines.unshift(changed);
  if (removals.waiting > 0 || removals.held > 0)
    lines.push(
      `Removals: ${plural(removals.waiting, 'ban')} waiting for a confirming read, ${plural(removals.held, 'ban')} held for an admin`
    );
  if (sync.lastError) lines.push(`Last error: ${escapeMarkdown(sync.lastError)}`);
  return lines.join('\n');
}

// How the ban importer last imported a list, on one line, for a list of lists: its state and when,
// and for a list whose type or source was changed, that first, or only that while the importer has
// not read it since (see describeImport).
export function summariseImport(sync) {
  if (!sync) return 'not imported yet';
  const changed = SOURCE_CHANGES[sync.sourceChange]?.short;
  if (sync.sourceChange === 'unread') return changed;
  const imported = `${IMPORT_STATES[sync.state] ?? escapeMarkdown(String(sync.state))} · last imported ${when(sync.lastSuccessAt)}`;
  return changed ? `${changed} · ${imported}` : imported;
}

// A ban list's status: whether it is paused, and how the ban importer last imported it.
export function banListStatusEmbed(
  banList,
  organisation,
  { paused = null, sync = null, removals } = {}
) {
  return banListEmbed(banList, organisation).addFields(
    { name: 'Paused', value: truncate(describePause(paused), 1024) },
    { name: 'Import', value: truncate(describeImport(sync, removals), 1024) }
  );
}

export function listEmbed(title, description, footer) {
  return new EmbedBuilder()
    .setColor(COLOR)
    .setTitle(title)
    .setDescription(description)
    .setFooter(footer ? { text: footer } : null);
}
