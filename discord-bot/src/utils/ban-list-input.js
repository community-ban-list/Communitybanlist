import * as admin from 'scbl-lib/admin';

import { STYLE } from './format.js';

export function banListTypeOption(option) {
  return option
    .setName('type')
    .setDescription('Where the bans are fetched from.')
    .addChoices(
      { name: 'Remote (link to a ban list file)', value: 'remote' },
      { name: 'BattleMetrics', value: 'battlemetrics' }
    );
}

export function banListSourceOption(option) {
  return option
    .setName('source')
    .setDescription('Remote: link to the ban list file. BattleMetrics: ID of the ban list.');
}

export function skipCheckOption(option) {
  return option
    .setName('skip_check')
    .setDescription('Save without test fetching the ban list first.');
}

// scbl-lib's checks of a ban list source, with their messages marked up for Discord. The checks of
// whether a source is used already run even with skip_check, which only skips the test fetch.
export const parseBanListSource = (type, input) =>
  admin.parseBanListSource(type, input, { style: STYLE });
export const checkBanListSourceUnused = (type, source, banList = null) =>
  admin.checkBanListSourceUnused(type, source, { banList, style: STYLE });
export const checkBanListSource = (type, source) =>
  admin.checkBanListSource(type, source, { style: STYLE });

// Test fetch the source unless the skip_check option is set, and describe the result.
export async function checkBanListSourceOption(interaction, type, source) {
  if (interaction.options.getBoolean('skip_check')) return 'Skipped checking the source.';
  return checkBanListSource(type, source);
}
