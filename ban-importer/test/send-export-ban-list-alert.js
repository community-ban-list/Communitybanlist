import assert from 'assert';
import { readFile } from 'fs/promises';
import vm from 'vm';

import isDiscordWebhookUrl from '../../scbl-lib/utils/discord-webhook-url.js';

// Exercise Core.sendExportBanListAlert without a database or network requests.
const logs = [];
const sent = [];
const updates = [];
const Op = { in: Symbol('in') };
// The lists that use a webhook, by ID, as the database holds them.
let using = [];
// How many of them the removal changes, or null for all.
let changed = null;
let sendError;
const dependencies = {
  'scbl-lib/apis': { steam() {} },
  'scbl-lib/db': { sequelize: {} },
  'scbl-lib/db/models': {
    // No export bans wait to be pushed.
    ExportBan: { findAll: async () => [] },
    SteamUser: {},
    ExportBanList: {
      async findAll({ attributes, where, raw }) {
        assert.deepStrictEqual([[...attributes], raw], [['id'], true]);
        assert.strictEqual(where.discordWebhook, webhook);
        return using.map((id) => ({ id }));
      },
      async update(values, options) {
        updates.push({ values, where: options.where });
        return [changed ?? options.where.id[Op.in].length];
      }
    }
  },
  'scbl-lib/db/sequelize': { Op },
  'scbl-lib/utils': {
    createDiscordWebhookMessage() {},
    DELETED_WEBHOOK_CODES: [10015, 50027],
    isDiscordWebhookUrl,
    Logger: { verbose: (...args) => logs.push(args.slice(2).join('')) },
    async sendDiscordWebhook(url, message) {
      sent.push({ url, message });
      if (sendError) throw sendError;
    }
  },
  'scbl-lib/config': { HOST: 'https://communitybanlist.example' },
  // The reputation steps' retries are checked in lock-retries.js.
  './apply-list.js': { retryOperation: (operation) => operation() },
  // The reputation points statement is checked in reputation-points.js.
  './paused-lists.js': { default: async () => ({ rows: [], suspended: [], excluded: [] }) },
  './reputation-points.js': { recalculatePoints: () => '' },
  './run-control.js': { checkRunLock: async () => {}, stopIfRequested() {}, reportProgress() {} }
};

const context = vm.createContext({});
const source = await readFile(new URL('../src/core.js', import.meta.url), 'utf8');
const module = new vm.SourceTextModule(source, { context });
await module.link((specifier) => {
  const exports = dependencies[specifier];
  assert.ok(exports, `Unexpected dependency: ${specifier}`);
  return new vm.SyntheticModule(
    Object.keys(exports),
    function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    },
    { context }
  );
});
await module.evaluate();
const Core = module.namespace.default;

const message = { getJSON: () => ({ embeds: ['embed'] }) };
const list = (id, discordWebhook) => ({ id, name: 'List', server: 'Server', discordWebhook });
const webhook = 'https://discord.com/api/webhooks/1/secret-token';

// Alerts go to Discord webhooks through the checked sender.
await Core.sendExportBanListAlert(list(1, webhook), message);
assert.strictEqual(sent.length, 1);
assert.strictEqual(sent[0].url, webhook);
assert.deepStrictEqual([...sent[0].message.embeds], ['embed']);
assert.strictEqual(logs.length, 0);

// A stored webhook that is not a Discord webhook is never called, and is reported once per run.
const internal = list(2, 'http://10.0.0.5:8080/hook');
await Core.sendExportBanListAlert(internal, message);
await Core.sendExportBanListAlert(internal, message);
assert.strictEqual(sent.length, 1);
assert.strictEqual(logs.length, 1);
assert.match(logs[0], /Skipped the Discord Webhook for Server's List "List" \(ID: 2\)/);
assert.ok(!logs[0].includes('10.0.0.5'));

// Other failures are logged without the webhook's address, and the webhook is kept.
sendError = Object.assign(new Error('Discord answered HTTP 429: You are being rate limited.'), {
  code: 0
});
await Core.sendExportBanListAlert(list(3, webhook), message);
assert.strictEqual(updates.length, 0);
assert.match(logs[1], /Failed to send Discord Webhook for .*rate limited/);

// A deleted webhook is removed from every list using it, by ID, and not tried again this run. The
// removal still matches on the webhook, so a list whose owner sets a new one meanwhile keeps it.
using = [4, 9, 12];
sendError = Object.assign(new Error('Discord answered HTTP 404: Unknown Webhook (code 10015)'), {
  code: 10015
});
await Core.sendExportBanListAlert(list(4, webhook), message);
assert.strictEqual(updates.length, 1);
assert.strictEqual(updates[0].values.discordWebhook, null);
assert.strictEqual(updates[0].where.discordWebhook, webhook);
assert.deepStrictEqual([...updates[0].where.id[Op.in]], [4, 9, 12]);
assert.match(
  logs[2],
  /Removed the Discord Webhook from .* and 2 other export ban lists, .*Unknown Webhook/
);
const attempts = sent.length;
await Core.sendExportBanListAlert(list(5, webhook), message);
assert.strictEqual(sent.length, attempts);
assert.ok(!logs.some((line) => line.includes('secret-token')));

// What a run remembers about webhooks lasts until the next export push starts: in loop mode, each
// cycle of the importer service pushes its own, so nothing builds up from one cycle to the next. A
// deleted webhook that could not be removed from its lists is tried once more, and an invalid one
// reported once more, in each cycle that has an alert for it.
sendError = null;
await Core.exportExportBans({});
await Core.sendExportBanListAlert(list(5, webhook), message);
assert.strictEqual(sent.length, attempts + 1);
const reported = logs.length;
await Core.sendExportBanListAlert(internal, message);
await Core.sendExportBanListAlert(internal, message);
assert.strictEqual(logs.filter((line) => line.startsWith('Skipped the Discord Webhook')).length, 2);
assert.strictEqual(logs.length, reported + 1);

// The line counts the lists that were changed, not those that were read: here the only one, and
// then 2 of 3, as an owner set a new webhook in between.
sendError = Object.assign(new Error('Discord answered HTTP 404: Unknown Webhook (code 10015)'), {
  code: 10015
});
for (const [lists, count, expected] of [
  [[4], 1, '(ID: 4), as Discord says'],
  [[4, 9, 12], 2, '(ID: 4) and 1 other export ban list, as Discord says']
]) {
  using = lists;
  changed = count;
  await Core.exportExportBans({});
  await Core.sendExportBanListAlert(list(4, webhook), message);
  assert.ok(logs.at(-1).includes(expected), logs.at(-1));
}
changed = null;
updates.length = 1;

// Once no list uses a deleted webhook any more, as its owner has set a new one, nothing is changed,
// and nothing says it was.
using = [];
await Core.exportExportBans({});
const logged = logs.length;
await Core.sendExportBanListAlert(list(4, webhook), message);
assert.deepStrictEqual([updates.length, logs.length], [1, logged]);

console.log(
  'Export ban list alert checks passed: sending, invalid and deleted webhooks, and each export push starting afresh.'
);
