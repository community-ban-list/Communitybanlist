import { sequelize } from '../db/index.js';
import { BanList, Organisation } from '../db/models/index.js';
import { Op } from '../db/sequelize.js';

import UserError from './user-error.js';

// Parse the Discord link of an organisation: undefined if it was not given (null), or null to
// remove the link ("none").
export function parseDiscordLink(value) {
  if (value === null) return undefined;

  const link = value.trim();
  if (link.toLowerCase() === 'none') return null;

  const url = /^https?:\/\//i.test(link) ? link : `https://${link}`;
  if (!URL.canParse(url) || !new URL(url).hostname.includes('.'))
    throw new UserError(`"${link}" is not a valid link.`);
  return url;
}

// Refuse a blank name, and one another organisation has: any for a new organisation, or any but the
// one being renamed.
export async function checkOrganisationName(name, organisation = null) {
  if (!name) throw new UserError('The name cannot be blank.');

  const where = { name };
  if (organisation) where.id = { [Op.ne]: organisation.id };
  if (await Organisation.findOne({ where }))
    throw new UserError(`There is already an organisation called "${name}".`);
}

// Create an organisation with its first ban list, { name, type, source }. The names and the source
// are to be checked first (see checkOrganisationName, checkBanListSourceUnused and
// checkBanListSource). Resolves with { organisation, banList }.
export async function createOrganisation({ name, discord, banList }) {
  // Create both or neither, so an organisation is never added without its ban list.
  return sequelize.transaction(async (transaction) => {
    const newOrganisation = await Organisation.create(
      { name, discord: discord || null },
      { transaction }
    );
    const newBanList = await BanList.create(
      { ...banList, organisation: newOrganisation.id },
      { transaction }
    );
    return { organisation: newOrganisation, banList: newBanList };
  });
}
