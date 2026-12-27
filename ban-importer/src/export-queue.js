import { sequelize } from 'scbl-lib/db';
import { QueryTypes } from 'scbl-lib/db/sequelize';

import { retryOperation } from './apply-list.js';

// The players queued for a recalculation of their export bans: those whose lastRefreshedExport is
// NULL. Whatever changes a player's bans in a way that can change their export bans queues the
// player in the same transaction, by setting it to NULL: the import (see apply-list.js), the expiry
// step (see expiry.js) and the bot's deletions of ban lists' bans. So do the reputation check and
// the step that clears the points of players left with no bans, for bans removed by hand. A new
// player starts queued.
//
// The export recalculation claims a queued player before it reads which export bans they qualify
// for, by setting lastRefreshedExport to CLAIMED, and once their export bans are saved, releases
// the claim, by setting it to the time, but only while it is still CLAIMED. So a player queued again
// in between, for a change the read may not have seen, stays queued for the next run. As a change
// is committed together with its player's place in the queue, a change the read did not see always
// queues its player after the claim. A player whose claim was never released, e.g. as the run was
// killed, still counts as queued.

// The time that stands for a claim: the earliest a DATETIME column holds, which no player can have
// been recalculated at. It is only ever given to MySQL as text, never as a Date, which Sequelize
// would write out in the time zone of the process in a statement of its own like these.
export const CLAIMED = '1000-01-01 00:00:00';

const QUEUED = `(lastRefreshedExport IS NULL OR lastRefreshedExport = '${CLAIMED}')`;

const READ_QUEUED = `SELECT id FROM SteamUsers WHERE ${QUEUED} ORDER BY id`;
const READ_QUEUED_OF = `SELECT id FROM SteamUsers WHERE id IN (?) AND ${QUEUED}`;
const CLAIM = `UPDATE SteamUsers SET lastRefreshedExport = '${CLAIMED}' WHERE id IN (?) AND ${QUEUED}`;
// The time is the database's, in UTC, as Sequelize sets each connection's time zone.
const RELEASE = `UPDATE SteamUsers SET lastRefreshedExport = NOW() WHERE id IN (?) AND lastRefreshedExport = '${CLAIMED}'`;

// Each statement below runs on its own, outside a transaction. The two reads lock nothing. The two
// writes lock only the rows of the players given, and wait for whatever else is writing those, e.g.
// a bot command deleting their bans, so either can end in a deadlock or a lock wait timeout. They
// are run again then, as the step's other statements are (see retryOperation), which changes
// nothing a first try already did. With no players, nothing is sent, as MySQL refuses an empty list.

async function idsOf(sql, replacements = []) {
  const rows = await retryOperation(() =>
    sequelize.query(sql, { type: QueryTypes.SELECT, replacements })
  );
  return rows.map(({ id }) => id);
}

// The Steam IDs of the players queued now, in order.
export function readQueued() {
  return idsOf(READ_QUEUED);
}

// Which of the players with these Steam IDs are queued now.
export async function readQueuedOf(players) {
  return players.length > 0 ? idsOf(READ_QUEUED_OF, [players]) : [];
}

// Claim the players with these Steam IDs that are queued.
export async function claimQueued(players) {
  if (players.length > 0)
    await retryOperation(() => sequelize.query(CLAIM, { replacements: [players] }));
}

// Take the players with these Steam IDs, which this step claimed, off the queue, but for those
// queued again since.
export async function releaseClaimed(players) {
  if (players.length > 0)
    await retryOperation(() => sequelize.query(RELEASE, { replacements: [players] }));
}
