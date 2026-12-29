import assert from 'assert';
import { EventEmitter } from 'events';
import { readFile } from 'fs/promises';
import { format } from 'util';
import vm from 'vm';

import { IMPORTER_FEATURES, IMPORTER_GAMES, KNOWN_FEATURES } from '../../scbl-lib/floors.js';
import { accountKind } from '../../scbl-lib/player-ids.js';
import describeError from '../../scbl-lib/utils/describe-error.js';
import isNewerMessage, { newerMessage } from '../../scbl-lib/utils/message-id.js';
import floorsTable from './helpers/floors-table.js';

// Exercise the importer service, the importer in loop mode, without a database, Discord, a real
// health server or real signals: its cycles, their stop points, records and JSON lines, its time
// limits, its health and what it posts to the log channel in each IMPORTER_LOOP_DISCORD mode. The
// steps and migrations are stand-ins, and the run machinery is the real one (run.js, the run
// record, run-control.js and the drawings), on a clock that only moves when the test moves it.

const START = Date.parse('2026-10-22T14:07:00.000Z');
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const MB = 1024 * 1024;
const emptyQueue = { RECEIVED: 0, QUEUED: 0, RUNNING: 0, EXECUTING: 0 };

// How long after its own embed or summary is in the log channel the service moves its status
// message below it, and what an old copy of the message that could not be deleted is changed to.
const REPORT_MOVE = 3 * SECOND;
const MOVED = "The CBL importer service's status has moved to the bottom of the channel.";

function deferred() {
  let resolve;
  const promise = new Promise((_resolve) => {
    resolve = _resolve;
  });
  return { promise, resolve };
}

// Let promise callbacks run.
const settle = () => new Promise(setImmediate);

// The database is unavailable, e.g. while it restarts.
const unavailable = () => Object.assign(new Error('connect ECONNREFUSED'), { unavailable: true });

// A logged line as the log channel would show it.
const describeLine = (message, extras) => `${message}${extras.map(describeError).join('')}`;

// Values made in the service's context are copied into this one to compare them.
const copy = (value) => JSON.parse(JSON.stringify(value));

// A stand-in for the ImporterState and ImporterSchemaMigrations tables, holding JSON text as the
// database would. A transaction's writes are kept once it commits. Once control.hang is set,
// transactions and writes never end, once control.down is set, transactions fail as they do while
// the database is unavailable, and while control.delay is set, each transaction takes that long,
// on the test's clock (control.sleep). With missing, the tables do not exist until control.missing
// is cleared, as the migrations do.
function fakeState(events, { rows = {}, tablesMadeAt = null, missing = false } = {}) {
  const state = new Map(Object.entries(rows).map(([name, value]) => [name, JSON.stringify(value)]));
  const read = (name) => (state.has(name) ? JSON.parse(state.get(name)) : undefined);
  const control = { hang: false, down: false, delay: 0, sleep: null, missing, upsertDelays: [] };
  const never = () => new Promise(() => {});
  // MySQL's error for a table that does not exist.
  const noTable = () => {
    if (control.missing)
      throw Object.assign(new Error("Table 'cbl.ImporterState' doesn't exist"), {
        original: { errno: 1146 }
      });
  };

  const ImporterState = {
    async findAll({ where: { name } }) {
      events.push('read state');
      noTable();
      return [...name]
        .filter((key) => state.has(key))
        .map((key) => ({ name: key, value: read(key) }));
    },
    async findByPk(name) {
      noTable();
      return state.has(name) ? { name, value: read(name) } : null;
    },
    // A write outside a transaction is kept at once, or after the next of control.upsertDelays.
    async upsert({ name, value }, { transaction } = {}) {
      noTable();
      if (transaction) transaction.writes.push([name, JSON.stringify(value)]);
      else {
        if (control.hang) return never();
        const delay = control.upsertDelays.shift();
        if (delay) await control.sleep(delay);
        events.push(`save ${name}`);
        state.set(name, JSON.stringify(value));
      }
    }
  };
  const ImporterSchemaMigration = { min: async () => tablesMadeAt };
  const transaction = async (work) => {
    events.push('transaction');
    if (control.hang) return never();
    if (control.down) throw unavailable();
    if (control.delay > 0) await control.sleep(control.delay);
    const current = { LOCK: { UPDATE: 'UPDATE' }, writes: [] };
    const result = await work(current);
    for (const [name, value] of current.writes) state.set(name, value);
    events.push('commit');
    return result;
  };
  return { state, read, control, ImporterState, ImporterSchemaMigration, transaction };
}

// A stand-in for the log channel, for the tests of the status message kept at the bottom of it:
// each message posted to it, a line, an embed or a status message, by the service or by the test
// as the web server or the bot, is given an ID that grows, as Discord's do, and kept in order, so
// the test can see which is at the bottom. Deletes go as deleteAnswers says, in turn, and are
// 'deleted' once it says nothing more, each taking as long as deleteDelays says, in turn, and edits
// as editAnswers says, 'edited' once it says nothing. With slowLines set, a line the service logs is still being sent, as the logger's queue
// sends it, until the clock next moves on, or the next message is posted, which waits for it, so
// until then the service does not know its ID (see loadLoop). landed(id) is told the ID of each
// such line once it is posted.
function fakeChannel() {
  let next = 1430000000000000000n;
  const add = (what, by) => {
    const id = String(++next);
    channel.messages.push({ id, what, by, deleted: false });
    return id;
  };
  const channel = {
    messages: [],
    deleteAnswers: [],
    deleteDelays: [],
    editAnswers: [],
    deletes: [],
    edits: [],
    slowLines: false,
    sending: [],
    landed: null,
    post(what, by = 'importer') {
      channel.land();
      return add(what, by);
    },
    // Post the lines still being sent, in turn.
    land() {
      for (const what of channel.sending.splice(0)) channel.landed?.(add(what, 'importer'));
    },
    find: (id) => channel.messages.find((message) => message.id === id),
    // What the messages still in the channel show, oldest first.
    shown: () => channel.messages.filter(({ deleted }) => !deleted).map(({ what }) => what),
    // The messages still in the channel, as [id, what], oldest first.
    left: () => channel.messages.filter(({ deleted }) => !deleted).map(({ id, what }) => [id, what])
  };
  return channel;
}

// A stand-in for the logger's status message, which records the options it was made with, how
// often it was updated, and its final payload, and draws its latest payload when the test asks.
// Its final edit is sent at once, unless the test sets finalEdit, e.g. to a function that finds
// the message deleted and posts it again, which sent() then waits for. With a channel, it is
// posted there, or edited there when it is given a message posted earlier, unless it is to be
// posted again at once (repost), and its repost() posts it again below the others, telling
// onPosted as the logger does, after it was posted, with the ID of the message it replaces.
function fakeStatus(events, payload, options, channel, Logger) {
  const title = (shown) => (typeof shown === 'function' ? shown() : shown).embeds[0].title;
  const status = {
    stopped: false,
    options,
    latest: payload,
    updates: 0,
    reposts: 0,
    final: null,
    finalEdit: null,
    id: options.messageID,
    sending: Promise.resolve(),
    update(next) {
      if (status.final) return;
      status.updates++;
      status.latest = next;
    },
    finish(next) {
      events.push('status finish');
      status.final = next;
      if (channel && status.id) channel.find(status.id).what = title(next);
      if (status.finalEdit) status.sending = status.finalEdit(options);
    },
    sent() {
      events.push('status sent');
      return status.sending;
    },
    // Post the message, with what it shows now, below the others, replacing replaced.
    post(replaced) {
      status.id = channel.post(title(status.latest));
      Logger.newestMessageID = status.id;
      const { id } = status;
      Promise.resolve().then(() => options.onPosted?.(id, replaced));
    },
    repost(next) {
      if (status.stopped || status.final || !status.id) return false;
      events.push('status repost');
      status.reposts++;
      status.latest = next;
      status.post(status.id);
      return true;
    },
    // The embed the message shows now: its final one, or else its latest payload, drawn.
    embed() {
      const shown = status.final ?? status.latest;
      return copy((typeof shown === 'function' ? shown() : shown).embeds[0]);
    }
  };
  // The logger draws a status message's first payload when it is made: this is its embed.
  status.first = copy((typeof payload === 'function' ? payload() : payload).embeds[0]);
  events.push(`status post${options.messageID ? ` ${options.messageID}` : ''}`);
  if (channel) {
    if (!options.messageID) status.post();
    else if (options.repost) status.post(options.messageID);
    else channel.find(options.messageID).what = status.first.title;
  }
  return status;
}

// Load loop.js, with the real run.js, run record, run-control.js and drawings, and stand-ins for
// the database, the importer's locks, the migrations, the logger, the BattleMetrics client's count
// of its requests, the health server's http and the process. lockAnswers are what each attempt to
// take the service lock finds, in turn, the last one again and again: 'free', 'busy', 'hang', when
// MySQL never answers, or an error it fails with, and runLockAnswers what each cycle's attempts to
// take the run lock find: 'free' or 'busy'. With discordLog, Discord logging is on. Once
// logQueue.stuck is set, the log queue never empties, as when Discord does not answer. With
// channel, what the logger posts goes to a stand-in for the log channel (see fakeChannel).
// recorded.id is the newest message CBL's services wrote to the database, which the service reads
// (recorded.reads counts the reads, recorded.delay makes each take that long, and recorded.error,
// when set, fails them), recorded.flushes counts the writes of the newest message the service
// posted that it asked for, which never end once recorded.flushHangs is set, recorded.written is
// the newest message the logger had posted at the last of them, and the events have each of those
// writes, as 'record newest', and the end of the recording, as 'stop recording'. The lines still
// being sent with channel.slowLines are waiting in the log queue (see fakeChannel). The statements
// on the floors' rows are the real ones, on a stand-in for those rows, which starts with floorRows
// (see floorsTable): given, the events have those statements too.
async function loadLoop({
  env = {},
  authenticate = async () => {},
  lockAnswers = ['free'],
  runLockAnswers = ['free'],
  migrations = { applied: [], unknown: [] },
  state: stateOptions = {},
  discordLog = true,
  channel = null,
  floorRows = null
} = {}) {
  const events = [];
  const output = [];
  const discord = [];
  const posts = [];
  const statuses = [];
  const revisions = [];
  const recorded = {
    id: null,
    reads: 0,
    flushes: 0,
    written: null,
    error: null,
    delay: 0,
    flushHangs: false
  };
  const timers = new Set();
  const bm = { requests: 0 };
  let now = START;
  const state = fakeState(events, stateOptions);
  const floors = floorsTable({ rows: floorRows ?? {}, events: floorRows ? events : null });
  const floorNames = { IMPORTER_FEATURES, IMPORTER_GAMES, KNOWN_FEATURES };
  const answers = [...lockAnswers];
  const runAnswers = [...runLockAnswers];
  const logQueue = { stuck: false };

  class FakeDate extends Date {
    static now() {
      return now;
    }
  }

  // The Sequelize pool, as far as the service sees it: the hooks it adds, which are told of each
  // connection the pool opens and closes. connect(threadId) opens one, as a statement makes the
  // pool do, and resolves with it, or with null if a hook refused it. disconnect() closes every
  // open connection but those in stuck, whose statements have not ended.
  const pool = {
    hooks: { afterConnect: [], afterDisconnect: [] },
    open: new Set(),
    stuck: new Set(),
    refused: [],
    async connect(threadId) {
      const connection = {
        threadId,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        }
      };
      try {
        for (const hook of pool.hooks.afterConnect) await hook(connection);
      } catch (err) {
        pool.refused.push({ connection, error: err.message });
        return null;
      }
      pool.open.add(connection);
      return connection;
    },
    async close(connection) {
      pool.open.delete(connection);
      for (const hook of pool.hooks.afterDisconnect) await hook(connection);
    }
  };

  // The importer's locks, once taken: the service lock, held until they are released, and the run
  // lock, which each cycle takes with beginCycle() and frees with endCycle() (runHeld). runTakes
  // and runFrees count them, and held set to false makes MySQL say they are no longer held.
  // killConnections() notes the connections it is asked to kill, and how long it may take, and
  // kills them, but for those in cannotKill.
  const lock = {
    held: true,
    runHeld: false,
    runTakes: 0,
    runFrees: 0,
    released: false,
    destroyed: false,
    onLost: null,
    kills: [],
    cannotKill: new Set(),
    async killConnections(ids, ms) {
      events.push(`kill ${ids.join(', ')}`);
      this.kills.push({ ids: [...ids], ms, at: now });
      return ids.filter((id) => this.cannotKill.has(id));
    },
    async isHeld() {
      return this.held;
    },
    async beginCycle() {
      if (this.released || this.destroyed) return false;
      if (this.runHeld) return true;
      events.push('begin cycle');
      const answer = runAnswers.length > 1 ? runAnswers.shift() : runAnswers[0];
      if (answer === 'busy') return false;
      this.runHeld = true;
      this.runTakes++;
      return true;
    },
    async endCycle() {
      if (!this.runHeld) return;
      events.push('end cycle');
      this.runHeld = false;
      this.runFrees++;
    },
    async release() {
      events.push('release');
      this.released = true;
      this.releasedAt = now;
      this.runHeld = false;
    },
    destroy() {
      events.push('destroy');
      this.destroyed = true;
      this.runHeld = false;
    }
  };

  const fakeProcess = new EventEmitter();
  fakeProcess.env = env;
  fakeProcess.exitCode = undefined;
  fakeProcess.exits = [];
  fakeProcess.exit = (code) => {
    events.push(`exit ${code}`);
    fakeProcess.exits.push(code);
  };
  fakeProcess.memoryUsage = () => ({
    rss: 150 * MB,
    heapTotal: 80 * MB,
    heapUsed: 52.5 * MB,
    external: 3 * MB
  });

  // The health server's http: the test asks it as Docker's health check would.
  const server = {
    handler: null,
    address: null,
    closed: false,
    on: () => server,
    listen(port, host) {
      server.address = { port, host };
      return server;
    },
    close() {
      server.closed = true;
    }
  };

  // A line or an embed the logger posts to the channel, if there is one, as the newest message
  // the logger posted, as the logger keeps it. With channel.slowLines, a line is still being sent
  // until the clock next moves on, or the next message is posted (see fakeChannel).
  const toChannel = (what, { line = false } = {}) => {
    if (!channel || !discordLog) return null;
    if (line && channel.slowLines) {
      channel.sending.push(what);
      return null;
    }
    const id = channel.post(what);
    Logger.newestMessageID = newerMessage(id, Logger.newestMessageID);
    return id;
  };
  if (channel)
    channel.landed = (id) => {
      Logger.newestMessageID = newerMessage(id, Logger.newestMessageID);
    };
  const Logger = {
    discordWebhook: discordLog ? 'https://discord.com/api/webhooks/1/secret-token' : null,
    channelLines: 0,
    newestMessageID: null,
    verbose(module, verboseness, message, ...extras) {
      const text = describeLine(message, extras);
      events.push(`verbose ${text}`);
      if (verboseness === 1) {
        this.channelLines++;
        discord.push(text);
        toChannel(text, { line: true });
      }
    },
    important(module, message, ...extras) {
      const text = describeLine(message, extras);
      events.push(`important ${text}`);
      this.channelLines++;
      discord.push(text);
      toChannel(text, { line: true });
    },
    flush: () => events.push('flush'),
    getLogQueue: () =>
      logQueue.stuck || channel?.sending.length
        ? { ...emptyQueue, QUEUED: Math.max(1, channel?.sending.length ?? 0) }
        : emptyQueue,
    statusMessage(payload, options) {
      if (!discordLog)
        return { stopped: true, posted: Promise.resolve(null), update() {}, finish() {} };
      const status = fakeStatus(events, payload, options, channel, Logger);
      statuses.push(status);
      return status;
    },
    // It resolves with the message's ID once it is in the channel, if there is one.
    post(payload) {
      if (!discordLog) return Promise.resolve(null);
      events.push(`post ${payload.embeds[0].title}`);
      posts.push({ at: now, embed: copy(payload.embeds[0]) });
      return Promise.resolve(toChannel(payload.embeds[0].title));
    },
    // A message that is 'gone' was deleted by someone else.
    async deleteMessage(id) {
      events.push(`delete ${id}`);
      const answer = channel?.deleteAnswers.shift() ?? 'deleted';
      channel?.deletes.push(id);
      const delay = channel?.deleteDelays.shift();
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (['deleted', 'gone'].includes(answer) && channel?.find(id))
        channel.find(id).deleted = true;
      return answer;
    },
    editMessage(id, payload) {
      events.push(`edit ${id}`);
      const answer = channel?.editAnswers.shift() ?? 'edited';
      channel?.edits.push([id, payload.content]);
      if (answer === 'edited' && channel?.find(id)) channel.find(id).what = payload.content;
      if (answer === 'gone' && channel?.find(id)) channel.find(id).deleted = true;
      return Promise.resolve(answer);
    },
    reviseMessage(messageID, revise) {
      events.push(`revise ${messageID}`);
      revisions.push({ messageID, revise });
    }
  };

  const dependencies = {
    http: { default: { createServer: (handler) => Object.assign(server, { handler }) } },
    'scbl-lib/apis': { battlemetricsRequestCount: () => bm.requests },
    'scbl-lib/db': {
      connect: async () => events.push('connect'),
      readLogMessage: async () => {
        recorded.reads++;
        if (recorded.delay) await new Promise((resolve) => setTimeout(resolve, recorded.delay));
        if (recorded.error) throw recorded.error;
        return recorded.id;
      },
      flushLogMessages: async () => {
        events.push('record newest');
        recorded.flushes++;
        recorded.written = Logger.newestMessageID;
        if (recorded.flushHangs) await new Promise(() => {});
      },
      stopRecordingLogMessages: () => events.push('stop recording'),
      // Closing the pool closes its connections, but for those whose statements have not ended.
      disconnect: async () => {
        events.push('disconnect');
        pool.disconnectedAt = now;
        for (const connection of [...pool.open])
          if (!pool.stuck.has(connection)) await pool.close(connection);
      },
      sequelize: {
        authenticate: async () => {
          events.push('authenticate');
          return authenticate(now);
        },
        transaction: state.transaction,
        addHook(type, hook) {
          assert.ok(type in pool.hooks, `Unexpected hook: ${type}`);
          pool.hooks[type].push(hook);
        },
        removeHook(type, hook) {
          pool.hooks[type] = pool.hooks[type].filter((added) => added !== hook);
        }
      },
      // run.js takes both locks for a run in once mode, which the service never does.
      takeRunLock: async () => assert.fail('The service took the locks of a run in once mode'),
      takeServiceLock: async ({ onLost }) => {
        events.push('takeServiceLock');
        const answer = answers.length > 1 ? answers.shift() : answers[0];
        if (answer instanceof Error) throw answer;
        if (answer === 'busy') return { busy: 'service' };
        if (answer === 'hang') return new Promise(() => {});
        lock.onLost = onLost;
        return lock;
      }
    },
    'scbl-lib/db/importer-models': {
      ImporterSchemaMigration: state.ImporterSchemaMigration,
      ImporterState: state.ImporterState
    },
    'scbl-lib/db/sequelize': {
      isDatabaseUnavailable: (err) => err.unavailable === true,
      // What the real apply-list.js, whose retryOperation run.js uses, imports too.
      ForeignKeyConstraintError: class ForeignKeyConstraintError extends Error {},
      ValidationError: class ValidationError extends Error {},
      QueryTypes: { SELECT: 'SELECT' }
    },
    'scbl-lib/floors': floorNames,
    // What the real apply-list.js imports too.
    'scbl-lib/player-ids': { accountKind },
    // What the real scbl-lib/db/floors.js imports.
    '../floors.js': floorNames,
    './sequelize.js': { default: floors, QueryTypes: { SELECT: 'SELECT' } },
    'scbl-lib/utils': { describeError, isNewerMessage, Logger, newerMessage },
    './schema/migrate.js': {
      default: async (options) => {
        events.push('migrate');
        // The migrations make the importer's tables, if they were not there.
        state.control.missing = false;
        if (typeof migrations === 'function') return migrations(options);
        for (const id of migrations.applied) options.onApplied(id);
        return migrations;
      }
    }
  };

  const setTimeout = (callback, ms) => {
    const timer = { at: now + ms, ms, callback, unrefed: false };
    timer.unref = () => Object.assign(timer, { unrefed: true });
    timers.add(timer);
    return timer;
  };
  state.control.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const context = vm.createContext({
    console: {
      log: (...args) => output.push(format(...args)),
      warn: (...args) => output.push(format(...args)),
      error: (...args) => output.push(format(...args))
    },
    process: fakeProcess,
    Date: FakeDate,
    setTimeout,
    clearTimeout: (timer) => timers.delete(timer)
  });

  // The service's own modules, each loaded once, as several import the same ones. Each is kept as
  // it starts loading, before its file is read, as linking asks for the modules a module imports
  // all at once: two that import the same one share it, whichever read ends first, rather than
  // each getting a copy with its own state, e.g. a stop asked for in one copy of run-control.js
  // that the other never sees.
  const OWN = [
    './apply-list.js',
    './loop.js',
    './health-check-server.js',
    './run.js',
    './run-control.js',
    './run-record.js',
    './run-status.js',
    './service-status.js'
  ];
  const modules = new Map();
  const load = (specifier) => {
    if (!modules.has(specifier)) {
      const url = new URL(`../src/${specifier.slice(2)}`, import.meta.url);
      modules.set(
        specifier,
        readFile(url, 'utf8').then(
          (source) => new vm.SourceTextModule(source, { context, identifier: url.href })
        )
      );
    }
    return modules.get(specifier);
  };
  const module = await load('./loop.js');
  await module.link(async (specifier) => {
    const exports = dependencies[specifier];
    if (exports)
      return new vm.SyntheticModule(
        Object.keys(exports),
        function () {
          for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
        },
        { context }
      );
    if (specifier === 'scbl-lib/db/floors') {
      const statements = new URL('../../scbl-lib/db/floors.js', import.meta.url);
      return new vm.SourceTextModule(await readFile(statements, 'utf8'), {
        context,
        identifier: statements.href
      });
    }
    assert.ok(OWN.includes(specifier), `Unexpected dependency: ${specifier}`);
    return load(specifier);
  });
  await module.evaluate();

  const isRecord = (line) => line.startsWith('{"event":"cbl-importer-run"');
  const service = {
    runLoop: module.namespace.default,
    readMode: module.namespace.readMode,
    readDiscordMode: module.namespace.readDiscordMode,
    readStatusAtBottom: module.namespace.readStatusAtBottom,
    memoryOf: module.namespace.memoryOf,
    run: (await load('./run.js')).namespace,
    control: (await load('./run-control.js')).namespace,
    lock,
    pool,
    events,
    output,
    discord,
    posts,
    statuses,
    revisions,
    recorded,
    channel,
    state,
    floors,
    timers,
    server,
    bm,
    logQueue,
    process: fakeProcess,
    Logger,
    now: () => now,
    // The JSON lines with the cycles' records.
    records: () => output.filter(isRecord).map((line) => JSON.parse(line)),
    // The console's lines other than the records'.
    printed: () => output.filter((line) => !isRecord(line)),
    // The lines logged as important.
    important: () =>
      events.filter((event) => event.startsWith('important ')).map((event) => event.slice(10)),
    // Ask the health server, as the Docker health check does.
    health() {
      const res = {
        writeHead(status, headers) {
          Object.assign(res, { status, headers });
        },
        end(body) {
          res.body = body;
        }
      };
      server.handler({}, res);
      return { status: res.status, ...JSON.parse(res.body) };
    },
    // Wait ms milliseconds on the clock, for a step.
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    // Move the clock on, running the timers that fall due, in order. The lines still being sent
    // are posted first (see fakeChannel).
    advance(ms) {
      channel?.land();
      const end = now + ms;
      for (;;) {
        const [next] = [...timers].filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at);
        if (!next) break;
        timers.delete(next);
        now = next.at;
        next.callback();
      }
      now = end;
    },
    // Let the service get on, moving the clock on to each timer it waits for in turn, until the
    // condition holds, and no later than until.
    async runUntil(condition, what, until = Infinity) {
      for (let turn = 0; ; turn++) {
        for (let i = 0; i < 3; i++) await settle();
        if (condition()) return;
        assert.ok(turn < 20000, `Timed out waiting for ${what}`);
        const [next] = [...timers].sort((a, b) => a.at - b.at);
        assert.ok(next, `Nothing is left to wait for, waiting for ${what}`);
        if (next.at > until) {
          this.advance(until - now);
          for (let i = 0; i < 3; i++) await settle();
          return;
        }
        this.advance(next.at - now);
      }
    },
    // Move the clock on to the time given, letting the service get on as it goes.
    runTo(at) {
      return this.runUntil(() => now >= at, `the clock to reach ${at}`, at);
    },
    // Start the service with the steps, and note how it ended.
    start(steps, options) {
      service.result = null;
      const running = service.runLoop(steps, options);
      running.then((code) => {
        service.result = code;
      });
      return running;
    },
    // Let the service run until it has ended, and resolve with its exit code.
    async finish(running) {
      let ended = false;
      running.then(() => (ended = true));
      await service.runUntil(() => ended, 'the service to end');
      return running;
    }
  };
  return service;
}

// A step of a cycle, as index.js gives them.
const step = (name, run, counts) => ({ name, run, counts });

// The import's counts, as BanImporter.report() gives them, with what is given.
const importCounts = (counts = {}) => ({
  lists: 2,
  imported: 2,
  fetched: 200,
  new: 0,
  updated: 0,
  removed: 0,
  held: 0,
  pending: 0,
  moves: 0,
  failedLists: 0,
  headPolls: 2,
  fullReads: 0,
  requests: { head: 2, follow: 0, full: 0 },
  banLists: [
    { id: 1, fetched: 100, new: 0, updated: 0, removed: 0, held: 0, read: 'head' },
    { id: 2, fetched: 100, new: 0, updated: 0, removed: 0, held: 0, read: 'head' }
  ],
  ...counts
});

// Cycles start a cycle apart, from the start of one to the start of the next: every
// IMPORTER_CYCLE_SECONDS, here 10 minutes, however long each takes. Each runs every step, given
// the cadence, which is the cycle unless IMPORTER_CADENCE_SECONDS is set, and the cycle, which the
// import plans its full reads by, and prints its record as
// a JSON line, with its number and the process's memory, which is saved as a run's is. The service
// takes the service lock once, and keeps it. Each cycle takes the run lock as it starts and frees
// it once its record is saved, so between cycles the service holds only the service lock, and the
// bot's commands that must not overlap a run work. Only the first cycle connects and applies the
// migrations. SIGTERM between cycles ends the service at once, with exit code 0: it shows that it
// stopped in its status message, closes the database connections, sends its log messages and
// releases the locks. Its signal handlers, timers and health server are gone once it has ended.
// Each step is also given when its cycle started.
{
  const service = await loadLoop({
    env: { GIT_SHA: 'abc1234', IMPORTER_CYCLE_SECONDS: '600' }
  });
  const starts = [];
  const given = [];
  const runLockHeld = [];
  const running = service.start([
    step('importBans', async (settings) => {
      starts.push((service.now() - START) / SECOND);
      given.push({ ...settings });
      runLockHeld.push(service.lock.runHeld);
      await service.wait(30 * SECOND);
    }),
    step('exportExportBans', () => service.wait(10 * SECOND))
  ]);
  await service.runUntil(() => service.records().length === 3, 'three cycles');
  assert.deepStrictEqual(starts, [0, 600, 1200]);
  assert.deepStrictEqual(runLockHeld, [true, true, true]);
  await service.runTo(service.now() + MINUTE);
  assert.deepStrictEqual(
    [service.lock.runTakes, service.lock.runFrees, service.lock.runHeld],
    [3, 3, false]
  );
  assert.deepStrictEqual(given, [
    { cadenceSeconds: 600, cycleSeconds: 600, startedAt: START },
    { cadenceSeconds: 600, cycleSeconds: 600, startedAt: START + 600 * SECOND },
    { cadenceSeconds: 600, cycleSeconds: 600, startedAt: START + 1200 * SECOND }
  ]);
  const records = service.records();
  assert.deepStrictEqual(
    records.map(({ cycle, outcome, exitCode, seconds }) => [cycle, outcome, exitCode, seconds]),
    [
      [1, 'finished', 0, 40],
      [2, 'finished', 0, 40],
      [3, 'finished', 0, 40]
    ]
  );
  assert.deepStrictEqual(Object.keys(records[0].phases), [
    'waitForDatabase',
    'takeRunLock',
    'connect',
    'migrate',
    'importBans',
    'exportExportBans'
  ]);
  assert.deepStrictEqual(Object.keys(records[1].phases), [
    'waitForDatabase',
    'takeRunLock',
    'importBans',
    'exportExportBans'
  ]);
  assert.deepStrictEqual(records[2], {
    event: 'cbl-importer-run',
    outcome: 'finished',
    exitCode: 0,
    startedAt: '2026-10-22T14:27:00.000Z',
    endedAt: '2026-10-22T14:27:40.000Z',
    seconds: 40,
    gitSha: 'abc1234',
    cycle: 3,
    phases: { waitForDatabase: 0, takeRunLock: 0, importBans: 30, exportExportBans: 10 },
    counts: {},
    memory: { rssMB: 150, heapUsedMB: 52.5, heapTotalMB: 80, externalMB: 3 }
  });
  // Each cycle's record is saved as a run's is.
  assert.deepStrictEqual(service.state.read('lastRun'), records[2]);
  assert.deepStrictEqual(
    service.state.read('recentRuns').map(({ cycle }) => cycle),
    [1, 2, 3]
  );
  assert.strictEqual(service.state.read('lastSuccessAt'), records[2].startedAt);
  for (const once of ['takeServiceLock', 'connect', 'migrate'])
    assert.strictEqual(service.events.filter((event) => event === once).length, 1, once);
  assert.strictEqual(service.events.filter((event) => event === 'authenticate').length, 3);
  assert.ok(service.printed().includes('Finished CBL update cycle 2 in 40.00s.'));
  assert.ok(
    service.events.includes(
      'verbose Starting CBL update cycle 1 (commit abc1234, time limit 900s, cadence 600s)...'
    )
  );
  // While it goes, it keeps its signal handlers once, however many cycles it runs.
  assert.strictEqual(service.process.listenerCount('SIGTERM'), 1);
  assert.strictEqual(service.process.listenerCount('SIGINT'), 1);
  assert.deepStrictEqual(service.server.address, { port: 3001, host: '127.0.0.1' });

  // SIGTERM while it waits for the next cycle.
  await service.runTo(START + 25 * MINUTE);
  const stoppedAt = service.now();
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
  assert.strictEqual(service.now(), stoppedAt);
  assert.strictEqual(service.records().length, 3);
  // The newest message it posted, the line that says it is stopping, is written to the database,
  // once the lines waiting have been sent, and then no more, before the connections are closed.
  assert.deepStrictEqual(service.events.slice(-9), [
    'status finish',
    'save importerService',
    'status sent',
    'flush',
    'record newest',
    'stop recording',
    'disconnect',
    'flush',
    'release'
  ]);
  assert.deepStrictEqual(service.important(), [
    'Received SIGTERM, so the importer service will stop at its next safe point. Send it again to stop at once.'
  ]);
  const final = service.statuses[0].embed();
  assert.strictEqual(final.title, 'CBL importer service stopped');
  assert.match(final.description, /\*\*Stopped\*\* <t:\d+:f>, as it received SIGTERM\.$/);
  assert.deepStrictEqual(service.state.read('importerService'), {
    messageId: null,
    startedAt: '2026-10-22T14:07:00.000Z',
    endedAt: new Date(stoppedAt).toISOString(),
    outcome: 'stopped'
  });
  assert.ok(service.lock.released);
  assert.ok(service.server.closed);
  assert.strictEqual(service.process.listenerCount('SIGTERM'), 0);
  assert.strictEqual(service.process.listenerCount('SIGINT'), 0);
  assert.strictEqual(service.timers.size, 0);
  assert.strictEqual(service.control.waitingForStop(), 0);
  assert.deepStrictEqual(service.process.exits, []);
}

// A cycle that takes longer than the cycle is followed by the next one at once, and the one after
// that starts a cycle after it: with a cycle of 60 seconds, cycles of 90, 10 and 10 seconds start
// at 0, 90 and 150 seconds. IMPORTER_CADENCE_SECONDS, when set, is the cadence the steps are given,
// and they are still given the cycle, which the import plans its full reads by, so a cadence left
// over from the hourly script does not change them.
{
  const service = await loadLoop({
    env: {
      IMPORTER_CYCLE_SECONDS: '60',
      IMPORTER_MAX_CYCLE_SECONDS: '300',
      IMPORTER_CADENCE_SECONDS: '3600'
    }
  });
  const durations = [90, 10, 10];
  const starts = [];
  const given = [];
  const running = service.start([
    step('importBans', async (settings) => {
      starts.push((service.now() - START) / SECOND);
      given.push([settings.cadenceSeconds, settings.cycleSeconds]);
      await service.wait((durations[starts.length - 1] ?? 10) * SECOND);
    })
  ]);
  await service.runUntil(() => service.records().length === 3, 'three cycles');
  assert.deepStrictEqual(starts, [0, 90, 150]);
  assert.deepStrictEqual(given, [
    [3600, 60],
    [3600, 60],
    [3600, 60]
  ]);
  service.process.emit('SIGINT', 'SIGINT');
  assert.strictEqual(await service.finish(running), 0);
}

// A cycle that takes longer than IMPORTER_MAX_CYCLE_SECONDS stops at its next safe point, as a run
// stops at its time limit, and the next cycle starts at once, as the one that stopped took longer
// than a cycle, and runs as usual: the time limit stopped only its own cycle. The time limit counts
// from when the database answered.
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '60', IMPORTER_MAX_CYCLE_SECONDS: '120' }
  });
  let cycles = 0;
  const running = service.start([
    step('importBans', async () => {
      cycles++;
      for (let item = 0; item < (cycles === 1 ? 30 : 2); item++) {
        service.control.stopIfRequested();
        await service.wait(10 * SECOND);
      }
    }),
    step('exportExportBans', async () => {})
  ]);
  await service.runUntil(() => service.records().length === 2, 'two cycles');
  const [first, second] = service.records();
  assert.deepStrictEqual(
    [first.outcome, first.exitCode, first.phase, first.reason, first.seconds],
    ['interrupted', 3, 'importBans', 'Stopped, as it took longer than 120s', 120]
  );
  assert.deepStrictEqual(
    [second.outcome, second.startedAt, second.seconds],
    ['finished', '2026-10-22T14:09:00.000Z', 20]
  );
  assert.deepStrictEqual(service.important(), [
    'Cycle 1 has taken longer than 120s (IMPORTER_MAX_CYCLE_SECONDS), so it will stop at its next safe point.',
    'The CBL update cycle 1 stopped before it finished, as it took longer than 120s.'
  ]);
  // It stopped in time, so the service does not exit, however long it then runs.
  await service.runTo(START + 10 * MINUTE);
  assert.deepStrictEqual(service.process.exits, []);
  assert.ok(service.records().length > 5);
  assert.ok(
    service
      .records()
      .slice(1)
      .every(({ outcome }) => outcome === 'finished')
  );
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// A cycle that has not stopped 60 seconds after its time limit, e.g. as a step is stuck, ends the
// service: its JSON line is printed as failed, the failure is posted and shown in the status
// message, and the process exits 1 once the log messages are sent, closing the lock's connection,
// for Docker to start the service again. Docker never restarts a container that is only unhealthy.
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '60', IMPORTER_MAX_CYCLE_SECONDS: '120' }
  });
  const stuck = deferred();
  const running = service.start([step('importBans', () => stuck.promise)]);
  await service.runTo(START + 120 * SECOND);
  assert.strictEqual(service.control.isStopping(), true);
  await service.runTo(START + 179 * SECOND);
  assert.deepStrictEqual(service.process.exits, []);
  await service.runUntil(() => service.process.exits.length > 0, 'the service to exit');
  assert.strictEqual(service.now(), START + 180 * SECOND);
  assert.deepStrictEqual(service.process.exits, [1]);
  assert.ok(service.lock.destroyed);
  // The log messages, the row, the status message's final edit and the newest message's write are
  // waited for together, and then nothing more is written before the locks' connection closes.
  assert.deepStrictEqual(service.events.slice(-9), [
    'status finish',
    'flush',
    'status sent',
    'flush',
    'record newest',
    'save importerService',
    'stop recording',
    'destroy',
    'exit 1'
  ]);
  assert.deepStrictEqual(
    [service.state.read('importerService').outcome, service.state.read('importerService').endedAt],
    ['failed', '2026-10-22T14:10:00.000Z']
  );
  const [record] = service.records();
  assert.deepStrictEqual(
    [record.outcome, record.exitCode, record.reason],
    ['failed', 1, 'Cycle 1 did not stop within 60s of its time limit, so the importer exited']
  );
  assert.strictEqual(
    service.important().at(-1),
    'Cycle 1 did not stop within 60s of its time limit, so the importer service is exiting, for Docker to start it again.'
  );
  const final = service.statuses[0].embed();
  assert.strictEqual(final.title, 'CBL importer service failed');
  assert.match(
    final.description,
    /as cycle 1 did not stop at its time limit\. Docker restarts it\.$/
  );

  // The test's process.exit() returns, so let the stuck step end. Nothing more is printed or run.
  stuck.resolve();
  assert.strictEqual(await service.finish(running), 1);
  assert.strictEqual(service.records().length, 1);
  assert.deepStrictEqual(service.process.exits, [1]);
}

// SIGTERM during a cycle stops it at its next safe point: the step under way finishes, the next one
// never starts, and the cycle's record says it was interrupted. The service then ends with exit
// code 0, as it was asked to stop. A database that does not answer cannot hold up the end: once it
// is asked, the service releases the lock within 55 seconds, inside docker stop's 60.
{
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '60' } });
  const gate = deferred();
  const running = service.start([
    step('importBans', async () => {
      await gate.promise;
      await service.wait(20 * SECOND);
    }),
    step('exportExportBans', async () => service.events.push('export'))
  ]);
  await service.runUntil(() => service.statuses.length === 1, 'the first cycle to start');
  const askedAt = service.now();
  service.process.emit('SIGTERM', 'SIGTERM');
  gate.resolve();
  assert.strictEqual(await service.finish(running), 0);
  assert.ok(!service.events.includes('export'));
  const [record] = service.records();
  assert.deepStrictEqual(
    [record.outcome, record.exitCode, record.phase, record.reason],
    ['interrupted', 3, 'importBans', 'Stopped, as it received SIGTERM']
  );
  assert.deepStrictEqual(service.important(), [
    'Received SIGTERM, so the importer service will stop at its next safe point. Send it again to stop at once.',
    'The CBL update cycle 1 stopped before it finished, as it received SIGTERM.'
  ]);
  // It was saved, and the end followed it in order. The run lock is freed with the service lock.
  const end = service.events.slice(service.events.indexOf('transaction'));
  assert.deepStrictEqual(end, [
    'transaction',
    'commit',
    'status finish',
    'save importerService',
    'status sent',
    'flush',
    'record newest',
    'stop recording',
    'disconnect',
    'flush',
    'release'
  ]);
  assert.strictEqual(service.now() - askedAt, 20 * SECOND);
  assert.deepStrictEqual([service.lock.runFrees, service.lock.runHeld], [0, false]);
}
{
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '60' } });
  const running = service.start([
    step('importBans', () => service.wait(20 * SECOND)),
    step('exportExportBans', async () => {})
  ]);
  await service.runUntil(() => service.statuses.length === 1, 'the first cycle to start');
  // From here on, the database takes every save and never answers.
  const askedAt = service.now();
  service.process.emit('SIGTERM', 'SIGTERM');
  service.state.control.hang = true;
  assert.strictEqual(await service.finish(running), 0);
  assert.ok(service.lock.released);
  assert.ok(service.now() - askedAt <= 55 * SECOND, `${service.now() - askedAt}ms`);
}
// A cycle that reaches its safe point late, here 40 seconds after SIGTERM, leaves its end only the
// time to 55 seconds after the signal, rather than the 45 seconds an end may take, so the locks are
// still released inside docker stop's 60 seconds: against a database that never answers, and
// against Discord not answering, when the log messages are waited for only until then. Before
// it writes the newest message the service posted and closes the database connections, the end
// waits at most 2 seconds for the lines still to be sent.
for (const what of ['database', 'discord']) {
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '60' } });
  const running = service.start([
    step('importBans', () => service.wait(60 * SECOND)),
    step('exportExportBans', async () => {})
  ]);
  await service.runUntil(() => service.statuses.length === 1, 'the first cycle to start');
  await service.runTo(service.now() + 20 * SECOND);
  const askedAt = service.now();
  service.process.emit('SIGTERM', 'SIGTERM');
  if (what === 'database') service.state.control.hang = true;
  else service.logQueue.stuck = true;
  assert.strictEqual(await service.finish(running), 0, what);
  assert.ok(service.lock.released, what);
  const releasedAfter = service.lock.releasedAt - askedAt;
  assert.ok(releasedAfter <= 55 * SECOND, `${what}: released ${releasedAfter}ms after SIGTERM`);
  // The end began 40 seconds after the signal, and left the last 5 seconds to release the locks.
  assert.strictEqual(releasedAfter, 50 * SECOND, what);
  if (what === 'discord') assert.strictEqual(service.pool.disconnectedAt - askedAt, 42 * SECOND);
  assert.strictEqual(service.records()[0].seconds, 60, what);
}

// A cycle that has not reached a safe point 45 seconds after SIGTERM, e.g. as a BattleMetrics
// request waits out a pause the API asked for, or is tried again, is ended there, so docker stop
// never has to kill the service: its JSON line says it was interrupted, and why, and in at most 5
// more seconds its record is saved, its status message shows that the service stopped, the
// service's row says so, and the log messages are sent. Then the locks' connection is closed, and
// the service exits 0, as it was asked to stop. Nothing more is saved or posted if the step ends
// after all.
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '60', IMPORTER_MAX_CYCLE_SECONDS: '120' }
  });
  const running = service.start([
    step('importBans', () => service.wait(150 * SECOND)),
    step('exportExportBans', async () => service.events.push('export'))
  ]);
  await service.runTo(START + 20 * SECOND);
  service.process.emit('SIGTERM', 'SIGTERM');
  await service.runTo(START + 64 * SECOND);
  assert.deepStrictEqual(service.process.exits, []);
  await service.runUntil(() => service.process.exits.length > 0, 'the service to exit');
  assert.deepStrictEqual([service.process.exits, service.now()], [[0], START + 65 * SECOND]);
  assert.ok(service.lock.destroyed);
  const why = 'Cycle 1 did not reach a safe point within 45s of SIGTERM';
  assert.deepStrictEqual(service.important(), [
    'Received SIGTERM, so the importer service will stop at its next safe point. Send it again to stop at once.',
    `${why}, so the importer service is ending it there, and stopping now.`
  ]);
  const [record] = service.records();
  assert.deepStrictEqual(
    [record.outcome, record.exitCode, record.phase, record.reason, record.seconds],
    ['interrupted', 3, 'importBans', `${why}, so it ended there`, 65]
  );
  assert.deepStrictEqual(service.state.read('lastRun'), record);
  assert.deepStrictEqual(service.state.read('importerService'), {
    messageId: null,
    startedAt: '2026-10-22T14:07:00.000Z',
    endedAt: new Date(START + 65 * SECOND).toISOString(),
    outcome: 'stopped'
  });
  const final = service.statuses[0].embed();
  assert.strictEqual(final.title, 'CBL importer service stopped');
  assert.match(final.description, /\*\*Stopped\*\* <t:\d+:f>, as it received SIGTERM\.$/);
  const saved = service.events.length;
  // The test's process.exit() returns: the step ends after all, but nothing more is saved.
  assert.strictEqual(await service.finish(running), 0);
  assert.deepStrictEqual(
    service.events.slice(saved).filter((event) => /^(save |transaction|post )/.test(event)),
    []
  );
  assert.strictEqual(service.records().length, 1);
  assert.ok(!service.events.includes('export'));
}
// A time limit that comes first does not change that: the cycle is ended 45 seconds after SIGTERM,
// before the time limit's hard exit, and the service stopped.
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '60', IMPORTER_MAX_CYCLE_SECONDS: '120' }
  });
  const stuck = deferred();
  const running = service.start([step('importBans', () => stuck.promise)]);
  await service.runTo(START + 130 * SECOND);
  assert.strictEqual(service.control.isStopping(), true);
  service.process.emit('SIGTERM', 'SIGTERM');
  await service.runUntil(() => service.process.exits.length > 0, 'the service to exit');
  assert.deepStrictEqual([service.process.exits, service.now()], [[0], START + 175 * SECOND]);
  assert.strictEqual(service.state.read('importerService').outcome, 'stopped');
  // The hard exit that was due at 180 seconds does nothing more.
  service.advance(START + 200 * SECOND - service.now());
  for (let i = 0; i < 3; i++) await settle();
  assert.deepStrictEqual(service.process.exits, [0]);
  stuck.resolve();
  assert.strictEqual(await service.finish(running), 0);
}
// A cycle whose time limit's hard exit comes before that, as SIGTERM came 30 seconds after the time
// limit, failed: its status message, its row, its record and its exit code all say so. It is not
// said that Docker starts it again, as Docker does not start again a service that docker stop
// stopped.
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '60', IMPORTER_MAX_CYCLE_SECONDS: '120' }
  });
  const stuck = deferred();
  const running = service.start([step('importBans', () => stuck.promise)]);
  await service.runTo(START + 150 * SECOND);
  service.process.emit('SIGTERM', 'SIGTERM');
  await service.runUntil(() => service.process.exits.length > 0, 'the service to exit');
  assert.deepStrictEqual([service.process.exits, service.now()], [[1], START + 180 * SECOND]);
  assert.strictEqual(
    service.important().at(-1),
    'Cycle 1 did not stop within 60s of its time limit, so the importer service is exiting.'
  );
  const final = service.statuses[0].embed();
  assert.strictEqual(final.title, 'CBL importer service failed');
  assert.match(
    final.description,
    /\*\*Failed\*\* <t:\d+:f>, as cycle 1 did not stop at its time limit\.$/
  );
  assert.strictEqual(service.state.read('importerService').outcome, 'failed');
  const [record] = service.records();
  assert.deepStrictEqual(
    [record.outcome, record.exitCode, record.reason],
    ['failed', 1, 'Cycle 1 did not stop within 60s of its time limit, so the importer exited']
  );
  // The stop's deadline, due at 195 seconds, does nothing more.
  service.advance(START + 200 * SECOND - service.now());
  for (let i = 0; i < 3; i++) await settle();
  assert.deepStrictEqual(service.process.exits, [1]);
  stuck.resolve();
  await service.finish(running);
}
// A service that is not yet holding the service lock, as MySQL does not answer it, exits 45 seconds
// after SIGTERM too.
{
  const service = await loadLoop({ lockAnswers: ['hang'] });
  service.start([step('importBans', () => service.events.push('import'))]);
  for (let i = 0; i < 3; i++) await settle();
  service.advance(10 * SECOND);
  service.process.emit('SIGTERM', 'SIGTERM');
  await service.runTo(START + 54 * SECOND);
  assert.deepStrictEqual(service.process.exits, []);
  await service.runTo(START + 55 * SECOND);
  assert.deepStrictEqual(service.process.exits, [0]);
  assert.strictEqual(
    service.printed().at(-1),
    'The importer service stopped before it took the service lock, as it received SIGTERM.'
  );
  assert.ok(!service.events.includes('import'));
}
// The stop deadline's end is the service's end, which the service waits for: a step that reaches
// its safe point a second into it does not cut it short, here while Discord does not answer and
// each save takes 3 seconds. The cycle's record and the service's row are saved, the status
// message shows that the service stopped, and the log messages are waited for until 50 seconds
// after the signal. Only then does the service exit 0, and runLoop resolve, after which index.js
// exits at once. The deadline's line said why the cycle ended, so how its step ended after all is
// only printed, and nothing more is saved.
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '60', IMPORTER_MAX_CYCLE_SECONDS: '120' }
  });
  const running = service.start([
    step('importBans', () => service.wait(66 * SECOND)),
    step('exportExportBans', async () => service.events.push('export'))
  ]);
  await service.runTo(START + 20 * SECOND);
  service.process.emit('SIGTERM', 'SIGTERM');
  service.logQueue.stuck = true;
  service.state.control.delay = 3 * SECOND;
  let resolved = null;
  running.then((code) => {
    resolved = {
      code,
      at: service.now(),
      exits: [...service.process.exits],
      lastRun: service.state.read('lastRun'),
      row: service.state.read('importerService')
    };
  });
  await service.runUntil(() => resolved !== null, 'the service to end');
  assert.deepStrictEqual(
    [resolved.code, resolved.at, resolved.exits],
    [0, START + 70 * SECOND, [0]]
  );
  const [record] = service.records();
  assert.deepStrictEqual(
    [record.outcome, record.reason, record.seconds],
    [
      'interrupted',
      'Cycle 1 did not reach a safe point within 45s of SIGTERM, so it ended there',
      65
    ]
  );
  assert.deepStrictEqual(resolved.lastRun, record);
  assert.deepStrictEqual(resolved.row, {
    messageId: null,
    startedAt: '2026-10-22T14:07:00.000Z',
    endedAt: new Date(START + 65 * SECOND).toISOString(),
    outcome: 'stopped'
  });
  assert.strictEqual(service.statuses[0].embed().title, 'CBL importer service stopped');
  assert.deepStrictEqual(service.important(), [
    'Received SIGTERM, so the importer service will stop at its next safe point. Send it again to stop at once.',
    'Cycle 1 did not reach a safe point within 45s of SIGTERM, so the importer service is ending it there, and stopping now.'
  ]);
  assert.ok(
    service
      .printed()
      .includes('The CBL update cycle 1 stopped before it finished, as it received SIGTERM.')
  );
  assert.strictEqual(service.records().length, 1);
  assert.ok(!service.events.includes('export'));
}
// The same goes for the time limit's hard exit: a step that comes back a second into it, while
// Discord does not answer, does not cut it short, and the service exits 1 when its 5 seconds are
// up, with its row saved as failed, before runLoop resolves.
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '60', IMPORTER_MAX_CYCLE_SECONDS: '120' }
  });
  const running = service.start([
    step('importBans', () => service.wait(181 * SECOND)),
    step('exportExportBans', async () => service.events.push('export'))
  ]);
  await service.runTo(START + 179 * SECOND);
  service.logQueue.stuck = true;
  let resolved = null;
  running.then((code) => {
    resolved = {
      code,
      at: service.now(),
      exits: [...service.process.exits],
      row: service.state.read('importerService')
    };
  });
  await service.runUntil(() => resolved !== null, 'the service to end');
  assert.deepStrictEqual(
    [resolved.code, resolved.at, resolved.exits],
    [1, START + 185 * SECOND, [1]]
  );
  assert.deepStrictEqual(
    [resolved.row.outcome, resolved.row.endedAt],
    ['failed', new Date(START + 180 * SECOND).toISOString()]
  );
  assert.strictEqual(
    service.important().at(-1),
    'Cycle 1 did not stop within 60s of its time limit, so the importer service is exiting, for Docker to start it again.'
  );
  assert.ok(!service.events.includes('export'));
}

// The record that the stop deadline ends keeps what the step under way had done by then: its
// counts so far and its time so far, which its JSON line prints, and the record saved is the same,
// though the step carries on, counts one more and ends while the record is being saved, here as
// each save takes 3 seconds. The status message's final edit shows the cycle as the last one, with
// what it did, and counts it in the totals, and the cycle's embed is posted, as for any cycle that
// stopped. A cycle ended in a phase that is not a step, e.g. as it waited for the database, keeps
// that phase's time so far.
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '60', IMPORTER_MAX_CYCLE_SECONDS: '120' }
  });
  const counts = {};
  service.start([
    step('importBans', async () => {}),
    step(
      'exportExportBans',
      async () => {
        Object.assign(counts, { queued: 10, created: 7, deleted: 0, failed: 0 });
        await service.wait(66 * SECOND);
        counts.created++;
      },
      () => counts
    )
  ]);
  await service.runTo(START + 20 * SECOND);
  service.process.emit('SIGTERM', 'SIGTERM');
  service.state.control.delay = 3 * SECOND;
  await service.runUntil(() => service.process.exits.length > 0, 'the service to exit');
  assert.strictEqual(service.now(), START + 68 * SECOND);
  // The step ended at 66 seconds, while the record was being saved.
  assert.strictEqual(counts.created, 8);
  const [record] = service.records();
  assert.deepStrictEqual(
    [record.outcome, record.phase, record.seconds],
    ['interrupted', 'exportExportBans', 65]
  );
  assert.deepStrictEqual(record.phases, {
    waitForDatabase: 0,
    takeRunLock: 0,
    connect: 0,
    migrate: 0,
    importBans: 0,
    exportExportBans: 65
  });
  assert.deepStrictEqual(record.counts, {
    exportExportBans: { queued: 10, created: 7, deleted: 0, failed: 0 }
  });
  assert.deepStrictEqual(service.state.read('lastRun'), record);
  assert.deepStrictEqual(
    service.state.read('recentRuns').map(({ counts: saved }) => saved),
    [record.counts]
  );
  const final = service.statuses[0].embed();
  assert.strictEqual(final.title, 'CBL importer service stopped');
  assert.match(final.description, /\*\*Cycle 1\*\* stopped after \*\*1m 05s\*\*/);
  assert.match(final.description, /> 7 export bans created/);
  assert.match(final.description, /· 1 cycle \(1 stopped\) · .* export bans 7 created, 0 deleted/);
  assert.deepStrictEqual(
    service.posts.map(({ embed }) => embed.title),
    ['CBL update cycle 1 stopped']
  );
}
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '60' },
    authenticate: () => new Promise(() => {})
  });
  service.start([step('importBans', async () => service.events.push('import'))]);
  for (let i = 0; i < 3; i++) await settle();
  service.advance(5 * SECOND);
  service.process.emit('SIGTERM', 'SIGTERM');
  await service.runUntil(() => service.process.exits.length > 0, 'the service to exit');
  const [record] = service.records();
  assert.deepStrictEqual(
    [record.phase, record.phases, record.seconds],
    ['waitForDatabase', { waitForDatabase: 50 }, 50]
  );
  assert.ok(!service.events.includes('import'));
}

// Before it frees the locks, the stop deadline's end stops the statements its cycle's step still
// has running, e.g. one that waits for a row lock, which MySQL would otherwise carry out once
// another importer may hold the locks: once the record and the row are saved, the locks'
// connection kills each connection the Sequelize pool still has open, within 2 seconds, and only
// then is it closed. A connection that was closed is left alone, and from then on the pool opens
// no other, so no statement can start after them. A connection that could not be killed is
// warned about. The newest message the service posted is written to the database before, and
// nothing after, as no connection is left for it.
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '60', IMPORTER_MAX_CYCLE_SECONDS: '120' }
  });
  service.start([
    step('updateExportBans', async () => {
      // The step's statements open two connections, and one is closed again, as the pool closes
      // connections left idle, and the other's statement waits for a row lock.
      const idle = await service.pool.connect(41);
      await service.pool.connect(42);
      await service.pool.connect(44);
      await service.pool.close(idle);
      await service.wait(150 * SECOND);
    })
  ]);
  await service.runTo(START + 20 * SECOND);
  service.lock.cannotKill.add(44);
  service.process.emit('SIGTERM', 'SIGTERM');
  await service.runUntil(() => service.process.exits.length > 0, 'the service to exit');
  assert.deepStrictEqual(service.lock.kills, [
    { ids: [42, 44], ms: 2 * SECOND, at: START + 65 * SECOND }
  ]);
  const killed = service.events.indexOf('kill 42, 44');
  assert.deepStrictEqual(service.events.slice(killed - 1), [
    'stop recording',
    'kill 42, 44',
    'destroy',
    'exit 0'
  ]);
  assert.ok(service.events.lastIndexOf('record newest') < killed);
  assert.ok(service.events.lastIndexOf('commit') < killed);
  assert.ok(service.events.lastIndexOf('save importerService') < killed);
  assert.ok(
    service
      .printed()
      .includes(
        'Warning: could not stop the statements of database connections 44, which may still change the database once the locks are free.'
      )
  );
  assert.strictEqual(await service.pool.connect(43), null);
  assert.deepStrictEqual(
    service.pool.refused.map(({ connection, error }) => [
      connection.threadId,
      connection.destroyed,
      error
    ]),
    [[43, true, 'The importer service is ending, so it opens no more database connections.']]
  );
}
// A normal end closes the pool's connections before it frees the locks, and kills none. One that
// has not closed in time, as its statement still runs, is killed, as at the stop's deadline, before
// the log messages are sent and the locks released. A service that ends at the time limit's hard
// exit kills the pool's connections as at the stop's deadline.
for (const stuck of [false, true]) {
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '600' } });
  let connection = null;
  const running = service.start([
    step('importBans', async () => {
      connection ??= await service.pool.connect(51);
    })
  ]);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  if (stuck) service.pool.stuck.add(connection);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
  assert.deepStrictEqual(
    service.events.slice(-5),
    stuck
      ? ['stop recording', 'disconnect', 'kill 51', 'flush', 'release']
      : ['record newest', 'stop recording', 'disconnect', 'flush', 'release']
  );
  assert.deepStrictEqual(
    service.lock.kills.map(({ ids, ms }) => [ids, ms]),
    stuck ? [[[51], 2 * SECOND]] : []
  );
}
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '60', IMPORTER_MAX_CYCLE_SECONDS: '120' }
  });
  service.start([
    step('importBans', async () => {
      await service.pool.connect(61);
      await new Promise(() => {});
    })
  ]);
  await service.runUntil(() => service.process.exits.length > 0, 'the service to exit');
  assert.deepStrictEqual(service.process.exits, [1]);
  assert.deepStrictEqual(service.events.slice(-3), ['kill 61', 'destroy', 'exit 1']);
}

// The 55 seconds count from the signal: a service that stops for another reason, as it lost its
// locks, gives its end its usual time, which nothing cuts short, also when its cycle reaches its
// safe point a minute later. Here each save takes a second.
{
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '600' } });
  const running = service.start([
    step('importBans', () => service.wait(90 * SECOND)),
    step('exportExportBans', async () => service.events.push('export'))
  ]);
  await service.runTo(START + 20 * SECOND);
  service.state.control.delay = SECOND;
  service.lock.onLost('Connection lost');
  assert.strictEqual(await service.finish(running), 1);
  const [record] = service.records();
  assert.deepStrictEqual(
    [record.outcome, record.reason, record.seconds],
    ['failed', 'Stopped, as it lost its locks', 90]
  );
  assert.deepStrictEqual(service.state.read('lastRun'), record);
  assert.ok(!service.printed().some((line) => line.startsWith('Warning: could not save')));
  assert.deepStrictEqual(service.process.exits, []);
}

// A second signal ends the service at once, closing the lock's connection: the cycle under way
// prints its record, as the only one, with exit code 3, but there is no time to save it.
{
  const service = await loadLoop();
  const gate = deferred();
  const running = service.start([step('importBans', () => gate.promise)]);
  await service.runUntil(() => service.statuses.length === 1, 'the first cycle to start');
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.deepStrictEqual(service.process.exits, []);
  service.process.emit('SIGINT', 'SIGINT');
  assert.deepStrictEqual(service.process.exits, [3]);
  assert.ok(service.lock.destroyed);
  assert.match(
    service.printed().at(-1),
    /^Received SIGINT again, so the importer service is ending now/
  );
  const [record] = service.records();
  assert.deepStrictEqual(
    [record.outcome, record.exitCode, record.reason],
    ['interrupted', 3, 'Received SIGINT again, so it ended at once']
  );
  gate.resolve();
  await service.finish(running);
  assert.strictEqual(service.records().length, 1);
}

// A service that loses its locks, e.g. as MySQL restarted, stops at its next safe point and exits
// 1, as another run may have taken them, for Docker to start it again: during a cycle, which fails,
// between cycles, at once, without another cycle, and when a cycle finds at its start that it no
// longer holds them, or that their connection is gone as it takes the run lock. Between cycles it
// holds only the service lock, so it says it lost its locks, not the run lock.
{
  const service = await loadLoop();
  const gate = deferred();
  const running = service.start([
    step('importBans', () => gate.promise),
    step('exportExportBans', async () => service.events.push('export'))
  ]);
  await service.runUntil(() => service.statuses.length === 1, 'the first cycle to start');
  service.lock.onLost('Connection lost: The server closed the connection.');
  gate.resolve();
  assert.strictEqual(await service.finish(running), 1);
  assert.ok(!service.events.includes('export'));
  const [record] = service.records();
  assert.deepStrictEqual(
    [record.outcome, record.exitCode, record.reason],
    ['failed', 1, 'Stopped, as it lost its locks']
  );
  assert.deepStrictEqual(service.important(), [
    'The importer service lost its locks (Connection lost: The server closed the connection.), so it will stop at its next safe point and exit, for Docker to start it again.',
    'The CBL update cycle 1 stopped before it finished, as it lost its locks.'
  ]);
  const final = service.statuses[0].embed();
  assert.strictEqual(final.title, 'CBL importer service failed');
  assert.match(final.description, /as it lost its locks\. Docker restarts it\.$/);
  assert.strictEqual(service.state.read('importerService').outcome, 'failed');
}
{
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '600' } });
  const running = service.start([step('importBans', () => service.wait(30 * SECOND))]);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  await service.runTo(START + 5 * MINUTE);
  assert.strictEqual(service.lock.runHeld, false);
  service.lock.onLost('Connection lost');
  assert.strictEqual(await service.finish(running), 1);
  assert.strictEqual(service.now(), START + 5 * MINUTE);
  assert.strictEqual(service.records().length, 1);
  assert.strictEqual(
    service.important().at(-1),
    'The importer service lost its locks (Connection lost), so it will stop at its next safe point and exit, for Docker to start it again.'
  );
  assert.match(service.statuses[0].embed().description, /as it lost its locks\. Docker restarts/);
}
{
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '60' } });
  const running = service.start([step('importBans', () => service.events.push('import'))]);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  service.lock.held = false;
  assert.strictEqual(await service.finish(running), 1);
  const second = service.records()[1];
  assert.deepStrictEqual(
    [second.outcome, second.phase, second.reason],
    ['failed', 'takeRunLock', 'Stopped, as it lost its locks']
  );
  assert.strictEqual(service.events.filter((event) => event === 'import').length, 1);
}
{
  // The connection went while the service waited between cycles, which the next cycle finds as it
  // takes the run lock.
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '60' } });
  const running = service.start([step('importBans', () => service.events.push('import'))]);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  service.lock.beginCycle = async () => {
    service.lock.onLost('Error: The client was disconnected by the server because of inactivity.');
    return false;
  };
  assert.strictEqual(await service.finish(running), 1);
  const second = service.records()[1];
  assert.deepStrictEqual(
    [second.outcome, second.phase, second.reason],
    ['failed', 'takeRunLock', 'Stopped, as it lost its locks']
  );
  assert.match(
    service.important().at(-2),
    /^The importer service lost its locks \(Error: The client/
  );
}

// The database being unavailable between cycles does not end the service: the next cycle waits
// for it, trying again after 5, 10, 20 and 40 seconds and then every minute, for as long as it
// takes, and runs once it answers. Its record shows how long it waited. While it waits, it is
// healthy for 10 minutes, or for as long as the last cycle ended within two cycles and the time
// limit.
{
  let downFrom = Infinity;
  let downUntil = Infinity;
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '60', IMPORTER_MAX_CYCLE_SECONDS: '60' },
    authenticate: async (at) => {
      if (at >= downFrom && at < downUntil) throw unavailable();
    }
  });
  const running = service.start([step('importBans', () => service.wait(5 * SECOND))]);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  assert.deepStrictEqual(
    [service.health().status, service.health().healthy, service.health().reason],
    [200, true, 'cycle 1 ended 0 minutes ago']
  );
  downFrom = START + 60 * SECOND;
  downUntil = START + 12 * MINUTE;
  // At first the last cycle, which ended within 3 minutes, keeps it healthy, then its wait.
  await service.runTo(START + 3 * MINUTE);
  let health = service.health();
  assert.deepStrictEqual(
    [health.status, health.waitingFor, health.reason],
    [200, 'database', 'cycle 1 ended 2 minutes ago']
  );
  await service.runTo(START + 4 * MINUTE);
  health = service.health();
  assert.deepStrictEqual(
    [health.status, health.waitingFor, health.reason],
    [200, 'database', 'it has been waiting for the database for 3 minutes']
  );
  assert.strictEqual(health.waitingSince, '2026-10-22T14:08:00.000Z');
  await service.runTo(START + 11 * MINUTE);
  health = service.health();
  assert.deepStrictEqual(
    [health.status, health.healthy, health.reason],
    [
      503,
      false,
      'no cycle has ended for 10 minutes, more than the 3 minutes allowed, and it has been waiting for the database for 10 minutes'
    ]
  );
  assert.deepStrictEqual(service.process.exits, []);
  assert.strictEqual(service.records().length, 1);
  await service.runUntil(() => service.records().length === 2, 'the second cycle');
  // It tried at 1, 1:05, 1:15, 1:35, 2:15 and then every minute, until 12:15.
  const second = service.records()[1];
  assert.deepStrictEqual([second.outcome, second.phases.waitForDatabase], ['finished', 675]);
  assert.deepStrictEqual(
    service
      .printed()
      .filter((line) => line.startsWith('The database is not available'))
      .slice(0, 6),
    [5, 10, 20, 40, 60, 60].map(
      (delay, index) =>
        `The database is not available (Error: connect ECONNREFUSED). Trying again in ${delay}s (retry ${index + 1}).`
    )
  );
  assert.strictEqual(service.health().status, 200);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}
{
  // SIGTERM while a cycle waits for the database stops it there.
  const service = await loadLoop({
    authenticate: async () => {
      throw unavailable();
    }
  });
  const running = service.start([step('importBans', () => service.events.push('import'))]);
  await service.runTo(START + 30 * SECOND);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
  const [record] = service.records();
  assert.deepStrictEqual(
    [record.outcome, record.phase, record.reason],
    ['interrupted', 'waitForDatabase', 'Stopped, as it received SIGTERM']
  );
  assert.ok(!service.events.includes('import'));
}

// While another run holds the service lock, e.g. one started by hand, the service stands by, trying
// again every 15 seconds, and says so in the console. It posts nothing meanwhile, but checks once a
// cadence whether the importer is stale, as a skipped start does, and it is healthy for its first
// 10 minutes of waiting. Once it takes the lock, it starts its first cycle.
{
  const rows = {
    lastSuccessAt: new Date(START - 2 * HOUR).toISOString(),
    lastRun: { endedAt: '2026-10-22T12:10:00.000Z', exitCode: 1, reason: 'Error: Lost' }
  };
  const busy = Array.from({ length: 50 }, () => 'busy');
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '600' },
    lockAnswers: [...busy, 'free'],
    state: { rows }
  });
  const running = service.start([step('importBans', () => service.events.push('import'))]);
  await service.runTo(START + 9 * MINUTE);
  let health = service.health();
  assert.deepStrictEqual(
    [health.status, health.holdsLock, health.waitingFor, health.reason],
    [200, false, 'lock', 'it has been waiting for another run to end for 9 minutes']
  );
  assert.deepStrictEqual(service.discord, [
    'The CBL update is stale: no run has succeeded for 2.0 hours, since the one that started at 2026-10-22T12:07:00.000Z. The importer service starts a cycle every 10 minutes (IMPORTER_CADENCE_SECONDS, or else IMPORTER_CYCLE_SECONDS), so 3 or more in a row have not succeeded. The last run ended at 2026-10-22T12:10:00.000Z with exit code 1 (Error: Lost). The importer service is standing by, as another run holds the service lock.'
  ]);
  assert.deepStrictEqual(service.printed(), [
    'Another run holds the service lock, so the importer service stands by, trying again every 15s.',
    'Another run holds the service lock, so the importer service stands by, trying again every 15s.'
  ]);
  assert.deepStrictEqual(service.statuses, []);
  await service.runTo(START + 11 * MINUTE);
  health = service.health();
  assert.deepStrictEqual(
    [health.status, health.reason],
    [
      503,
      'it has been waiting for another run to end for 11 minutes, more than the 10 minutes allowed'
    ]
  );
  // The stale alert is posted at most once a cadence.
  assert.strictEqual(service.discord.length, 2);
  await service.runUntil(() => service.events.includes('import'), 'the first cycle');
  assert.strictEqual(service.events.filter((event) => event === 'takeServiceLock').length, 51);
  assert.strictEqual(service.now(), START + 50 * 15 * SECOND);
  assert.strictEqual(service.health().status, 200);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}
{
  // SIGTERM while it stands by ends it at once, with exit code 0, without trying again or posting.
  const service = await loadLoop({ lockAnswers: ['busy'] });
  const running = service.start([step('importBans', () => service.events.push('import'))]);
  await service.runTo(START + 40 * SECOND);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
  assert.strictEqual(service.events.filter((event) => event === 'takeServiceLock').length, 3);
  assert.deepStrictEqual(service.discord, []);
  assert.deepStrictEqual(service.records(), []);
  assert.ok(!service.events.includes('release'));
  assert.match(
    service.printed().at(-1),
    /stopped before it took the service lock, as it received SIGTERM/
  );
}
{
  // A database that cannot be reached to take the lock is waited for in the same way.
  const unreachable = () =>
    new Error(
      'Could not connect to the database to take the service lock: Error: connect ECONNREFUSED'
    );
  const service = await loadLoop({ lockAnswers: [unreachable(), unreachable(), 'free'] });
  const running = service.start([step('importBans', () => service.events.push('import'))]);
  await service.runTo(START + 20 * SECOND);
  assert.deepStrictEqual([service.health().waitingFor, service.health().status], ['database', 200]);
  await service.runUntil(() => service.events.includes('import'), 'the first cycle');
  assert.strictEqual(service.now(), START + 30 * SECOND);
  assert.match(
    service.printed()[0],
    /^The importer service could not take the service lock \(Error: Could not connect/
  );
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// The health server says whether the service is healthy, as JSON: while it holds the service lock,
// as long as a cycle ended within two cycles and the time limit, here 2 × 10 + 15 = 35 minutes, or,
// before its first cycle ends, it took the lock within that time. It gives what the service posts
// to Discord, or off when it posts nothing, and the process's memory too.
{
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '600' } });
  const stuck = deferred();
  let cycles = 0;
  const running = service.start([
    step('importBans', async () => {
      cycles++;
      if (cycles === 2) await stuck.promise;
    })
  ]);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  const health = service.health();
  assert.deepStrictEqual(health, {
    status: 200,
    healthy: true,
    reason: 'cycle 1 ended 0 minutes ago',
    holdsLock: true,
    cycles: 1,
    cycle: null,
    lastCycle: { cycle: 1, outcome: 'finished', endedAt: '2026-10-22T14:07:00.000Z', seconds: 0 },
    waitingFor: null,
    waitingSince: null,
    discord: 'both',
    memory: { rssMB: 150, heapUsedMB: 52.5, heapTotalMB: 80, externalMB: 3 }
  });
  // Cycle 2 is stuck, as nothing in it reaches a safe point, and the service is healthy while it
  // goes, until its time limit's hard exit ends the service, which is then stopping.
  await service.runTo(START + 10 * MINUTE + SECOND);
  assert.deepStrictEqual([service.health().status, service.health().cycle], [200, 2]);
  await service.runUntil(() => service.process.exits.length > 0, 'the hard exit');
  assert.deepStrictEqual([service.process.exits, service.now()], [[1], START + 26 * MINUTE]);
  assert.deepStrictEqual(
    [service.health().status, service.health().reason],
    [503, 'the importer service is stopping']
  );
  stuck.resolve();
  await service.finish(running);
}

// IMPORTER_LOOP_DISCORD=changes: the embed of a cycle, as a run's is drawn, is posted once the
// cycle has ended, but only for a cycle that changed something or had a problem. A quiet cycle posts
// nothing at all. There is no status message or hourly summary. Alerts, such as a failure, are
// posted in every mode.
async function discordCycles(mode, { hours = 0 } = {}) {
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '600', IMPORTER_LOOP_DISCORD: mode, GIT_SHA: 'abc1234' }
  });
  // What each cycle does: cycle 1 adds bans, 2 is quiet, 3 posts a warning, 4 fails, 5 marks bans
  // expired, 6 pushes export bans, and every cycle after is quiet.
  let cycle = 0;
  let imports = importCounts();
  let expired = { due: 0, expired: 0, players: 0 };
  let pushed = { queued: 0, created: 0, deleted: 0, failed: 0 };
  const steps = [
    step(
      'importBans',
      async () => {
        cycle++;
        service.bm.requests += 2;
        imports = importCounts(cycle === 1 ? { new: 3, updated: 1 } : {});
        if (cycle === 3) service.Logger.important('BanImporter', 'Warning: something to look at.');
        await service.wait(30 * SECOND);
      },
      () => imports
    ),
    step(
      'expireBans',
      async () => {
        expired =
          cycle === 5 ? { due: 2, expired: 2, players: 2 } : { due: 0, expired: 0, players: 0 };
        if (cycle === 4) throw new Error('Deadlock found');
      },
      () => expired
    ),
    step(
      'exportExportBans',
      async () => {
        pushed =
          cycle === 6
            ? { queued: 5, created: 4, deleted: 1, failed: 0 }
            : { queued: 0, created: 0, deleted: 0, failed: 0 };
      },
      () => pushed
    )
  ];
  const running = service.start(steps);
  await service.runUntil(() => service.records().length === 8 + hours * 6, 'the cycles');
  return { service, running };
}
{
  const { service, running } = await discordCycles('changes');
  assert.deepStrictEqual(
    service.posts.map(({ embed }) => embed.title),
    [
      'CBL update cycle 1 finished',
      'CBL update cycle 3 finished',
      'CBL update cycle 4 failed',
      'CBL update cycle 5 finished',
      'CBL update cycle 6 finished'
    ]
  );
  // Each is posted as its cycle ends.
  assert.deepStrictEqual(
    service.posts.map(({ at }) => (at - START) / MINUTE),
    [0.5, 20.5, 30.5, 40.5, 50.5]
  );
  const [first] = service.posts;
  assert.match(first.embed.description, /> 2 ban lists: 200 bans fetched, 3 new, 1 updated/);
  assert.deepStrictEqual(service.statuses, []);
  // The alerts are posted as lines of their own.
  assert.deepStrictEqual(service.discord, [
    'Warning: something to look at.',
    'The CBL update cycle 4 failed: Error: Deadlock found'
  ]);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
  // It stopped between cycles, so its stop posted no embed.
  assert.strictEqual(service.posts.length, 5);
}

// IMPORTER_LOOP_DISCORD=status: no cycle's embed, but one status message for the service, edited
// at most once a minute, that shows when it started, the cycle under way and its step, the last
// cycle and when the next starts, and the totals since the last hourly summary; and an hourly
// summary on each whole hour, from the first at least half an hour after the start. The message's
// ID is kept in ImporterState, so the next process edits it rather than posting another.
{
  const { service, running } = await discordCycles('status', { hours: 1 });
  assert.deepStrictEqual(
    service.posts.map(({ embed, at }) => [embed.title, new Date(at).toISOString()]),
    [
      ['CBL importer service: hourly summary', '2026-10-22T15:00:00.000Z'],
      ['CBL importer service: hourly summary', '2026-10-22T16:00:00.000Z']
    ]
  );
  // The first summary covers the cycles that ended from the start to 15:00: cycles 1 to 6.
  assert.deepStrictEqual(service.posts[0].embed.description.split('\n'), [
    '<t:1792678020:f> to <t:1792681200:t>',
    '**Cycles** 6 run · 1 failed · 0 stopped',
    '**Bans** 3 added · 1 updated · 0 removed · 2 expired',
    '**Export bans** 4 created · 1 deleted',
    '**BattleMetrics** 12 requests',
    '**Steam** 0 profiles updated',
    '**Slowest cycle** 30s, cycle 1, started <t:1792678020:t>'
  ]);
  assert.strictEqual(service.posts[0].embed.color, 0xed4245);
  assert.deepStrictEqual(service.posts[1].embed.description.split('\n').slice(1, 3), [
    '**Cycles** 6 run · 0 failed · 0 stopped',
    '**Bans** 0 added · 0 updated · 0 removed · 0 expired'
  ]);
  assert.strictEqual(service.posts[1].embed.color, 0x57f287);

  const [status] = service.statuses;
  assert.strictEqual(service.statuses.length, 1);
  assert.deepStrictEqual(
    {
      messageID: status.options.messageID,
      editInterval: status.options.editInterval,
      repostIfDeleted: status.options.repostIfDeleted
    },
    { messageID: null, editInterval: 60000, repostIfDeleted: true }
  );
  // It is first drawn in cycle 1, once the migrations are applied.
  assert.strictEqual(status.first.title, 'CBL importer service running');
  assert.deepStrictEqual(status.first.description.split('\n'), [
    'Running since <t:1792678020:f> (<t:1792678020:R>) · commit `abc1234`',
    'A cycle every **10m 00s**, time limit **15m 00s**',
    '',
    '🔄 **Cycle 1** · started <t:1792678020:R> · **Migrations**',
    '',
    '**Since <t:1792678020:t>** · 0 cycles · bans 0 added, 0 updated, 0 removed, 0 expired · export bans 0 created, 0 deleted · 0 BattleMetrics requests · 0 Steam profiles updated'
  ]);
  // Between cycles, it says when the next starts, after the last cycle and the totals.
  const between = status.embed();
  assert.deepStrictEqual(between.description.split('\n').slice(3), [
    `💤 Next cycle <t:${(START + 140 * MINUTE) / 1000}:t> (<t:${(START + 140 * MINUTE) / 1000}:R>)`,
    `✅ **Cycle 14** finished in **30s**, <t:${(START + 130.5 * MINUTE) / 1000}:R>`,
    '> no changes',
    '',
    '**Since <t:1792684800:t>** · 2 cycles · bans 0 added, 0 updated, 0 removed, 0 expired · export bans 0 created, 0 deleted · 4 BattleMetrics requests · 0 Steam profiles updated · slowest 30s'
  ]);
  // Once posted, its ID is saved for the next process. A message that was deleted, and posted
  // again, is saved in its place.
  status.options.onPosted('777');
  await settle();
  assert.strictEqual(service.state.read('importerService').messageId, '777');
  status.options.onPosted('778');
  await settle();
  assert.strictEqual(service.state.read('importerService').messageId, '778');
  // Alerts are posted in this mode too.
  assert.deepStrictEqual(service.discord, [
    'Warning: something to look at.',
    'The CBL update cycle 4 failed: Error: Deadlock found'
  ]);

  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
  assert.deepStrictEqual(service.state.read('importerService'), {
    messageId: '778',
    startedAt: '2026-10-22T14:07:00.000Z',
    endedAt: new Date(service.now()).toISOString(),
    outcome: 'stopped'
  });
  // The summary's timer is gone once the service has ended.
  assert.strictEqual(service.timers.size, 0);
}

// IMPORTER_LOOP_DISCORD=both, the default, posts the cycles' embeds as changes does, and keeps the
// status message and hourly summary as status does. An invalid value is taken as both, with a
// warning.
for (const mode of ['both', '', 'everything']) {
  const { service, running } = await discordCycles(mode);
  assert.deepStrictEqual(
    service.posts.map(({ embed }) => embed.title),
    [
      'CBL update cycle 1 finished',
      'CBL update cycle 3 finished',
      'CBL update cycle 4 failed',
      'CBL update cycle 5 finished',
      'CBL update cycle 6 finished',
      'CBL importer service: hourly summary'
    ]
  );
  assert.strictEqual(service.statuses.length, 1);
  assert.deepStrictEqual(
    service.discord,
    [
      ...(mode === 'everything'
        ? [
            'Warning: IMPORTER_LOOP_DISCORD must be changes, status or both, not "everything", so the importer service posts both.'
          ]
        : []),
      'Warning: something to look at.',
      'The CBL update cycle 4 failed: Error: Deadlock found'
    ],
    mode
  );
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// A cycle that does not succeed checks whether the importer is stale once its record is saved, as a
// run does, in every IMPORTER_LOOP_DISCORD mode: once no cycle has succeeded for 3 cadences, the
// stale alert is posted, and again once a cadence while it stays stale, however many cycles fail
// meanwhile. Here cycles start every minute and the cadence is 10 minutes, and the last success
// was 31 minutes before the service started. A cycle that exits 0 but imports none of its lists,
// as during a BattleMetrics outage, does not succeed, and nor does one that fails. One that
// succeeds does not check, and the next stale alert is then 3 cadences away.
const STALE =
  /^The CBL update is stale: no run has succeeded for (\d+) minutes, since the one that started at (\S+)\. The importer service starts a cycle every 10 minutes \(IMPORTER_CADENCE_SECONDS, or else IMPORTER_CYCLE_SECONDS\), so 3 or more in a row have not succeeded\. The last run ended at (\S+) with exit code (\d)(.*)\.$/;
const staleRows = { lastSuccessAt: new Date(START - 31 * MINUTE).toISOString() };
// Every list failed, as during a BattleMetrics outage.
const outage = () =>
  importCounts({
    failedLists: 2,
    banLists: [
      { id: 1, fetched: 0, error: 'Error: Request failed with status code 503' },
      { id: 2, fetched: 0, error: 'Error: Request failed with status code 503' }
    ]
  });
for (const mode of ['changes', 'status', 'both']) {
  const service = await loadLoop({
    env: {
      IMPORTER_CYCLE_SECONDS: '60',
      IMPORTER_CADENCE_SECONDS: '600',
      IMPORTER_LOOP_DISCORD: mode
    },
    state: { rows: staleRows }
  });
  let cycles = 0;
  const running = service.start([
    step(
      'importBans',
      async () => {
        cycles++;
        if (cycles === 5) throw new Error('Deadlock found');
      },
      () => (cycles === 13 ? importCounts() : outage())
    )
  ]);
  const stale = () => service.discord.filter((line) => STALE.test(line));
  await service.runUntil(() => service.records().length === 12, 'twelve cycles');
  await service.runTo(service.now() + 30 * SECOND);
  // Posted by cycle 1, and again by cycle 10, a cadence later, but by none in between, cycle 5's
  // failure included.
  assert.deepStrictEqual(
    stale().map((line) => {
      const [, minutes, since, endedAt, exitCode, how] = STALE.exec(line);
      return [Number(minutes), since, endedAt, Number(exitCode), how];
    }),
    [
      [
        31,
        '2026-10-22T13:36:00.000Z',
        '2026-10-22T14:07:00.000Z',
        0,
        ', but imported none of its 2 ban lists'
      ],
      [
        40,
        '2026-10-22T13:36:00.000Z',
        '2026-10-22T14:16:00.000Z',
        0,
        ', but imported none of its 2 ban lists'
      ]
    ],
    mode
  );
  assert.ok(service.discord.includes('The CBL update cycle 5 failed: Error: Deadlock found'), mode);
  assert.strictEqual(service.state.read('lastStaleAlertAt'), '2026-10-22T14:16:00.000Z', mode);
  // Cycle 13 succeeds, and checks nothing: the check reads the state first. The cycles after it
  // fail again, but the importer is stale again only 3 cadences after cycle 13.
  const beforeSuccess = service.events.length;
  await service.runUntil(() => service.records().length === 13, 'cycle 13');
  await service.runTo(service.now() + 30 * SECOND);
  assert.strictEqual(service.state.read('lastSuccessAt'), '2026-10-22T14:19:00.000Z', mode);
  assert.ok(!service.events.slice(beforeSuccess).includes('read state'), mode);
  await service.runTo(START + 40 * MINUTE);
  assert.strictEqual(stale().length, 2, mode);
  await service.runTo(START + 49 * MINUTE);
  assert.strictEqual(stale().length, 3, mode);
  assert.deepStrictEqual(
    STALE.exec(stale()[2]).slice(1, 4),
    ['29', '2026-10-22T14:19:00.000Z', '2026-10-22T14:48:00.000Z'],
    mode
  );
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0, mode);
}
// Cycles that import their lists and are then stopped by their time limit, as their export push gets
// through a backlog, e.g. once a large ban list is resumed, count as successes, so however many of
// them there are, no stale alert is posted, though each still posts that it reached its time limit.
// Once the push gets nowhere, the alert comes with the first cycle that starts 3 cadences or more
// after the last one that counted. Here each cycle is stopped after 20 minutes, the cadence is 10,
// and the last success was 10 minutes before the service started.
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '600', IMPORTER_MAX_CYCLE_SECONDS: '1200' },
    state: { rows: { lastSuccessAt: new Date(START - 10 * MINUTE).toISOString() } }
  });
  let pushing = true;
  let counts;
  const running = service.start([
    step('importBans', () => service.wait(4 * MINUTE), importCounts),
    step(
      'exportExportBans',
      async () => {
        counts = { queued: 1000, created: 0, deleted: 0, failed: 0 };
        for (;;) {
          service.control.stopIfRequested();
          await service.wait(30 * SECOND);
          if (pushing) counts.created++;
        }
      },
      () => counts
    )
  ]);
  // Every stale alert, also one whose time is in hours, as it is from 2 hours on.
  const stale = () => service.discord.filter((line) => line.startsWith('The CBL update is stale'));
  await service.runUntil(() => service.records().length === 7, 'seven cycles');
  await service.runTo(service.now() + 30 * SECOND);
  const records = service.records();
  assert.deepStrictEqual(
    records.map(({ outcome, phase, seconds }) => [outcome, phase, seconds]),
    Array.from({ length: 7 }, () => ['interrupted', 'exportExportBans', 1200])
  );
  assert.ok(records.every((record) => record.counts.exportExportBans.created > 0));
  assert.deepStrictEqual(stale(), []);
  assert.strictEqual(
    service.discord.filter((line) => / has taken longer than 1200s /.test(line)).length,
    7
  );
  assert.strictEqual(service.state.read('lastSuccessAt'), records[6].startedAt);

  pushing = false;
  await service.runUntil(() => service.records().length === 9, 'nine cycles');
  await service.runTo(service.now() + 30 * SECOND);
  // Cycle 8 starts 2 cadences after cycle 7, the last that counts, and cycle 9 starts 4 after it.
  const [eighth, ninth] = service.records().slice(7);
  assert.deepStrictEqual(
    [eighth, ninth].map((record) => record.counts.exportExportBans.created),
    [0, 0]
  );
  assert.strictEqual(service.state.read('lastSuccessAt'), records[6].startedAt);
  assert.strictEqual(stale().length, 1);
  assert.deepStrictEqual(STALE.exec(stale()[0]).slice(2), [
    records[6].startedAt,
    ninth.endedAt,
    '3',
    ' (Stopped, as it took longer than 1200s)'
  ]);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}
// A cycle that ends once the service is stopping does not check, which leaves the time for the
// service's last messages, and nor does one whose record could not be saved as the database is
// unavailable, as the check could not read it either. The check reads the state first, which
// neither does once its record is saved, or fails to be.
for (const why of ['SIGTERM', 'database']) {
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '60', IMPORTER_CADENCE_SECONDS: '600' },
    state: { rows: staleRows }
  });
  const running = service.start([step('importBans', () => service.wait(30 * SECOND), outage)]);
  await service.runUntil(() => service.statuses.length === 1, 'the first cycle to start');
  if (why === 'SIGTERM') {
    service.process.emit('SIGTERM', 'SIGTERM');
    assert.strictEqual(await service.finish(running), 0, why);
  } else {
    service.state.control.down = true;
    await service.runTo(START + 55 * SECOND);
    assert.ok(
      service
        .printed()
        .includes('Warning: could not save the run record: Error: connect ECONNREFUSED'),
      why
    );
  }
  assert.strictEqual(service.records().length, 1, why);
  const saved = service.events.indexOf('transaction');
  assert.ok(saved > 0, why);
  assert.ok(!service.events.slice(saved).includes('read state'), why);
  assert.deepStrictEqual(
    service.discord.filter((line) => STALE.test(line)),
    [],
    why
  );
  if (why === 'database') {
    service.state.control.down = false;
    service.process.emit('SIGTERM', 'SIGTERM');
    assert.strictEqual(await service.finish(running), 0, why);
  }
}

// After a restart, the service edits the status message the process before it kept up to date,
// rather than posting another. A process that ended without saying so, e.g. as it was killed or
// ran out of memory, is posted about, once.
for (const [row, said] of [
  [
    {
      messageId: '555',
      startedAt: '2026-10-22T10:00:00.000Z',
      endedAt: '2026-10-22T14:06:00.000Z',
      outcome: 'stopped'
    },
    []
  ],
  [
    { messageId: '555', startedAt: '2026-10-22T10:00:00.000Z' },
    [
      "The importer service's last process, which started at 2026-10-22T10:00:00.000Z, ended without saying how, e.g. as it was killed, ran out of memory, was ended at once by a second signal, or could not reach the database as it ended."
    ]
  ],
  [
    {
      messageId: 'not-an-id',
      startedAt: '2026-10-22T10:00:00.000Z',
      endedAt: '2026-10-22T11:00:00.000Z'
    },
    []
  ]
]) {
  const service = await loadLoop({ state: { rows: { importerService: row } } });
  const running = service.start([step('importBans', async () => {})]);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  const [status] = service.statuses;
  assert.strictEqual(status.options.messageID, row.messageId === '555' ? '555' : null);
  assert.deepStrictEqual(service.discord, said);
  assert.deepStrictEqual(service.state.read('importerService'), {
    messageId: row.messageId === '555' ? '555' : null,
    startedAt: '2026-10-22T14:07:00.000Z'
  });
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// A status message that its final edit finds deleted, as someone deleted it while the service
// waited between cycles, is posted again, and the end saves the new message's ID with how the
// service ended, once that edit has been sent, so the next process edits the message that says how
// this one ended rather than posting a third. It is saved with the old ID first, should the edit
// take too long. A service whose cycle did not stop at its time limit does the same in the 5
// seconds it has.
for (const how of ['stopped', 'failed']) {
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '600', IMPORTER_MAX_CYCLE_SECONDS: '120' },
    state: {
      rows: {
        importerService: {
          messageId: '555',
          startedAt: '2026-10-22T10:00:00.000Z',
          endedAt: '2026-10-22T14:06:00.000Z',
          outcome: 'stopped'
        }
      }
    }
  });
  let cycles = 0;
  const stuck = deferred();
  const running = service.start([
    step('importBans', async () => {
      cycles++;
      if (cycles === 2 && how === 'failed') await stuck.promise;
    })
  ]);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  const [status] = service.statuses;
  assert.strictEqual(status.options.messageID, '555', how);
  status.finalEdit = (options) => service.wait(2 * SECOND).then(() => options.onPosted('999'));
  if (how === 'stopped') {
    await service.runTo(START + 5 * MINUTE);
    service.process.emit('SIGTERM', 'SIGTERM');
    assert.strictEqual(await service.finish(running), 0, how);
  } else await service.runUntil(() => service.process.exits.length > 0, 'the hard exit');
  const endedAt = how === 'stopped' ? START + 5 * MINUTE : START + 13 * MINUTE;
  assert.deepStrictEqual(
    service.state.read('importerService'),
    {
      messageId: '999',
      startedAt: '2026-10-22T14:07:00.000Z',
      endedAt: new Date(endedAt).toISOString(),
      outcome: how
    },
    how
  );
  assert.strictEqual(
    service.events.filter((event) => event === 'save importerService').length,
    3,
    how
  );
  stuck.resolve();
  if (how === 'failed') await service.finish(running);
}
// The end waits for that edit for as long as it can, keeping 5 seconds to save the row again, so a
// slow Discord, which posts the message again 20 seconds after SIGTERM, still has its new ID saved.
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '600' },
    state: {
      rows: {
        importerService: {
          messageId: '111',
          startedAt: '2026-10-22T13:00:00.000Z',
          endedAt: '2026-10-22T13:59:00.000Z',
          outcome: 'stopped'
        }
      }
    }
  });
  const running = service.start([step('importBans', () => service.wait(5 * SECOND))]);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  await service.runTo(service.now() + 10 * SECOND);
  const [status] = service.statuses;
  status.finalEdit = (options) => service.wait(20 * SECOND).then(() => options.onPosted('222'));
  const askedAt = service.now();
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
  assert.deepStrictEqual(service.state.read('importerService'), {
    messageId: '222',
    startedAt: '2026-10-22T14:07:00.000Z',
    endedAt: new Date(askedAt).toISOString(),
    outcome: 'stopped'
  });
  assert.strictEqual(service.lock.releasedAt - askedAt, 20 * SECOND);
  assert.ok(!service.printed().some((line) => /final edit took longer/.test(line)));
}

// A second signal ends the service at once, closing the locks' connection, but nothing is cut
// short between cycles, nor once the service is ending, so it exits with the code it was stopping
// with: 0 after a signal, or 1 after it lost its locks. Here the database stops answering, so the
// end waits for it when the second signal comes.
{
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '600' } });
  const running = service.start([step('importBans', async () => {})]);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  await service.runTo(START + MINUTE);
  service.process.emit('SIGTERM', 'SIGTERM');
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.deepStrictEqual(service.process.exits, [0]);
  assert.ok(service.lock.destroyed);
  assert.strictEqual(service.records().length, 1);
  await service.finish(running);
}
for (const [cause, code] of [
  ['SIGTERM', 0],
  ['lost', 1]
]) {
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '600' } });
  const running = service.start([step('importBans', async () => {})]);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  await service.runTo(START + MINUTE);
  service.state.control.hang = true;
  if (cause === 'lost') service.lock.onLost('Connection lost');
  service.process.emit('SIGTERM', 'SIGTERM');
  await service.runTo(service.now() + 5 * SECOND);
  assert.deepStrictEqual(service.process.exits, [], cause);
  service.process.emit('SIGINT', 'SIGINT');
  assert.deepStrictEqual(service.process.exits, [code], cause);
  assert.match(
    service.printed().at(-1),
    /^Received SIGINT again, so the importer service is ending now/,
    cause
  );
  assert.ok(service.lock.destroyed, cause);
  assert.strictEqual(service.records().length, 1, cause);
  await service.finish(running);
}

// A cycle that finds the run lock held waits for it, trying again every 15 seconds: e.g. while a
// run that an importer from before the importer service started by hand, which takes only the run
// lock, is under way. It posts that it waits, once, the health check and the status message say
// so, and the service checks once a cadence whether the importer is stale, as standing by does.
// The cycle's time limit starts once it holds the run lock, so a long wait is not cut short, and
// the cycle then runs as usual.
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '60', IMPORTER_MAX_CYCLE_SECONDS: '60' },
    runLockAnswers: ['free', ...Array(20).fill('busy'), 'free']
  });
  const running = service.start([step('importBans', () => service.wait(10 * SECOND))]);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  await service.runTo(START + 3 * MINUTE + 30 * SECOND);
  const waiting =
    'Another run holds the run lock, e.g. one started by hand with an importer from before the importer service, so cycle 2 waits for it, trying again every 15s.';
  assert.deepStrictEqual(service.discord.slice(0, 1), [waiting]);
  const health = service.health();
  assert.deepStrictEqual(
    [health.status, health.waitingFor, health.waitingSince, health.reason],
    [
      200,
      'lock',
      '2026-10-22T14:08:00.000Z',
      'it has been waiting for another run to end for 2 minutes'
    ]
  );
  assert.strictEqual(
    service.statuses[0].embed().description.split('\n')[3],
    `⏳ **Cycle 2** · started <t:${(START + MINUTE) / 1000}:R> · waiting for another run to end since <t:${(START + MINUTE) / 1000}:R>`
  );
  assert.deepStrictEqual(service.lock.runHeld, false);
  await service.runUntil(() => service.records().length === 2, 'the second cycle');
  const second = service.records()[1];
  assert.deepStrictEqual(
    [second.outcome, second.phases.takeRunLock, second.seconds, second.startedAt],
    ['finished', 300, 310, '2026-10-22T14:08:00.000Z']
  );
  // Posted once, however long it waited, and stale once a cadence from 3 cadences after the last
  // success, the first cycle, at 14:07.
  assert.deepStrictEqual(
    service.discord.map((line) => (line.startsWith('The CBL update is stale') ? 'stale' : line)),
    [waiting, 'stale', 'stale', 'stale']
  );
  assert.ok(
    service.discord
      .filter((line) => line.startsWith('The CBL update is stale'))
      .every((line) =>
        line.endsWith('The importer service is standing by, as another run holds the run lock.')
      )
  );
  assert.ok(!service.events.some((event) => /has taken longer than/.test(event)));
  assert.deepStrictEqual(service.process.exits, []);
  assert.strictEqual(service.health().status, 200);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}
// The service's first cycle shows that it waits for the run lock in the status message too, as the
// switch from the script's runs to the service may find a run of an earlier importer under way: it
// reads the service's row and posts the status message, or edits the last process's, as it starts
// to wait, before the migrations, which still wait for the run lock. A service stopped while it
// waits saves how it ended in its row, so the next process does not say it ended without saying
// how.
for (const stop of [false, true]) {
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '60' },
    runLockAnswers: ['busy', 'busy', 'free'],
    state: {
      rows: {
        importerService: {
          messageId: '555',
          startedAt: '2026-10-22T10:00:00.000Z',
          endedAt: '2026-10-22T14:06:00.000Z',
          outcome: 'stopped'
        }
      }
    }
  });
  const running = service.start([step('importBans', async () => {})]);
  await service.runTo(START + 10 * SECOND);
  assert.strictEqual(service.statuses.length, 1, `${stop}`);
  const [status] = service.statuses;
  assert.strictEqual(status.options.messageID, '555');
  assert.strictEqual(
    status.first.description.split('\n')[3],
    `⏳ **Cycle 1** · started <t:${START / 1000}:R> · waiting for another run to end since <t:${START / 1000}:R>`
  );
  assert.ok(!service.events.includes('migrate'));
  assert.deepStrictEqual(service.state.read('importerService'), {
    messageId: '555',
    startedAt: '2026-10-22T14:07:00.000Z'
  });
  if (stop) {
    service.process.emit('SIGTERM', 'SIGTERM');
    assert.strictEqual(await service.finish(running), 0);
    assert.deepStrictEqual(service.state.read('importerService'), {
      messageId: '555',
      startedAt: '2026-10-22T14:07:00.000Z',
      endedAt: new Date(START + 10 * SECOND).toISOString(),
      outcome: 'stopped'
    });
    assert.strictEqual(service.events.filter((event) => event === 'migrate').length, 0);
    continue;
  }
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  assert.deepStrictEqual(
    [service.records()[0].outcome, service.records()[0].phases.takeRunLock],
    ['finished', 30]
  );
  assert.deepStrictEqual(service.statuses, [status]);
  assert.strictEqual(service.events.filter((event) => event === 'migrate').length, 1);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}
// Before the importer's tables exist, there is no row to read, nor to keep the message's ID in, so
// the status message waits for the migrations, as it does when nothing waits.
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '60' },
    runLockAnswers: ['busy', 'busy', 'free'],
    state: { missing: true }
  });
  const running = service.start([step('importBans', async () => {})]);
  await service.runTo(START + 10 * SECOND);
  assert.deepStrictEqual(service.statuses, []);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  assert.strictEqual(service.statuses.length, 1);
  assert.deepStrictEqual(service.state.read('importerService'), {
    messageId: null,
    startedAt: '2026-10-22T14:07:00.000Z'
  });
  assert.ok(!service.printed().some((line) => line.includes('could not read the importer')));
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// A cycle asked to stop while it waits for the run lock stops at once, and one whose locks are lost
// meanwhile ends the service with exit code 1.
for (const [stop, code, reason] of [
  [(service) => service.process.emit('SIGTERM', 'SIGTERM'), 0, 'Stopped, as it received SIGTERM'],
  [(service) => service.lock.onLost('Connection lost'), 1, 'Stopped, as it lost its locks']
]) {
  const service = await loadLoop({ runLockAnswers: ['busy'] });
  const running = service.start([step('importBans', () => service.events.push('import'))]);
  await service.runTo(START + 40 * SECOND);
  const askedAt = service.now();
  stop(service);
  assert.strictEqual(await service.finish(running), code, reason);
  assert.strictEqual(service.now(), askedAt, reason);
  const [record] = service.records();
  assert.deepStrictEqual(
    [record.outcome, record.phase, record.reason],
    [code === 0 ? 'interrupted' : 'failed', 'takeRunLock', reason]
  );
  assert.ok(!service.events.includes('import'), reason);
  assert.ok(service.lock.released, reason);
}

// The status message shows the cycle under way, with its step and how far it has got, as the
// steps report it, and, while the cycle waits for the database, since when.
{
  let down = false;
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '60' },
    authenticate: async () => {
      if (down) throw unavailable();
    }
  });
  const gate = deferred();
  let cycles = 0;
  const running = service.start([
    step('importBans', async () => {
      cycles++;
      if (cycles > 1) return;
      service.control.reportProgress(7, 20, 'ban lists');
      await gate.promise;
    })
  ]);
  await service.runUntil(() => service.statuses.length === 1, 'the first cycle to start');
  const [status] = service.statuses;
  assert.strictEqual(
    status.embed().description.split('\n')[3],
    '🔄 **Cycle 1** · started <t:1792678020:R> · **Import** 7 / 20 ban lists'
  );
  gate.resolve();
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  down = true;
  await service.runTo(START + 2 * MINUTE);
  assert.strictEqual(
    status.embed().description.split('\n')[3],
    `⏳ **Cycle 2** · started <t:${(START + MINUTE) / 1000}:R> · waiting for the database since <t:${(START + MINUTE) / 1000}:R>`
  );
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// Without Discord logging, nothing is posted, in any mode, and the service runs as usual. It says
// so when it starts, and the health check says it posts nothing to Discord. Nothing is read from
// the database for a status message it does not post, also when its row has one.
{
  const service = await loadLoop({
    discordLog: false,
    state: {
      rows: { importerService: { messageId: '555', startedAt: '2026-10-22T10:00:00.000Z' } }
    }
  });
  const running = service.start([
    step(
      'importBans',
      async () => {},
      () => importCounts({ new: 1 })
    )
  ]);
  await service.runUntil(() => service.records().length === 2, 'two cycles');
  assert.deepStrictEqual([service.posts, service.revisions], [[], []]);
  assert.ok(
    service
      .printed()
      .includes(
        'Started the CBL importer service (commit unknown): a cycle every 600s, time limit 900s, cadence 600s, posting nothing to Discord, not even alerts, as Discord logging is off.'
      )
  );
  assert.strictEqual(service.health().discord, 'off');
  assert.strictEqual(service.recorded.reads, 0);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// The first cycle corrects the status message of the run before the service if it still says that
// run is in progress, as a run does. It saves no run message of its own, as each cycle's embed is
// posted once the cycle has ended.
{
  const service = await loadLoop({
    state: {
      rows: { lastRunMessage: { messageId: '321', startedAt: '2026-10-22T13:00:00.000Z' } }
    }
  });
  const running = service.start([step('importBans', async () => {})]);
  await service.runUntil(() => service.records().length === 2, 'two cycles');
  assert.deepStrictEqual(
    service.revisions.map(({ messageID }) => messageID),
    ['321']
  );
  assert.deepStrictEqual(service.state.read('lastRunMessage'), {
    messageId: '321',
    startedAt: '2026-10-22T13:00:00.000Z'
  });
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// Migrations that fail make the first cycle fail, and the next cycle tries them again, so the
// service goes on. Its status message is posted once the migrations are applied.
{
  let attempts = 0;
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '60' },
    migrations: (options) => {
      attempts++;
      if (attempts === 1) throw new Error('MigrationError: Lock wait timeout exceeded');
      options.onApplied('001-importer-state');
      return { applied: ['001-importer-state'], unknown: [] };
    }
  });
  const running = service.start([step('importBans', async () => service.events.push('import'))]);
  await service.runUntil(() => service.records().length === 3, 'three cycles');
  const [first, second, third] = service.records();
  assert.deepStrictEqual(
    [first.outcome, first.phase, second.outcome, second.migrations, third.migrations],
    ['failed', 'migrate', 'finished', ['001-importer-state'], undefined]
  );
  assert.strictEqual(service.events.filter((event) => event === 'migrate').length, 2);
  assert.strictEqual(service.events.filter((event) => event === 'import').length, 2);
  assert.strictEqual(service.statuses.length, 1);
  assert.ok(
    service.discord.includes(
      'The CBL update cycle 1 failed: Error: MigrationError: Lock wait timeout exceeded'
    )
  );
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// A promise that fails with nothing to handle it fails the cycle in which it failed, as it fails a
// run, but not the cycles after it.
{
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '60' } });
  let cycles = 0;
  const running = service.start([
    step('importBans', async () => {
      cycles++;
      if (cycles === 2) service.process.exitCode = 1;
    })
  ]);
  await service.runUntil(() => service.records().length === 3, 'three cycles');
  assert.deepStrictEqual(
    service.records().map(({ outcome, reason }) => [outcome, reason]),
    [
      ['finished', undefined],
      ['failed', 'A promise failed with nothing to handle it'],
      ['finished', undefined]
    ]
  );
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// A service left waiting for something that can never happen, which index.js says through
// run.js's leftWaiting(), fails: the cycle under way prints its record as failed, and the service
// ends with exit code 1, releasing the lock.
{
  const service = await loadLoop();
  // The step never ends, so neither does the service's loop: index.js exits instead.
  service.start([step('importBans', () => new Promise(() => {}))]);
  await service.runUntil(() => service.statuses.length === 1, 'the first cycle to start');
  const exitCode = await service.run.leftWaiting();
  assert.strictEqual(exitCode, 1);
  const [record] = service.records();
  assert.deepStrictEqual(
    [record.outcome, record.reason],
    ['failed', 'The run was left waiting for something that can never happen']
  );
  assert.ok(service.lock.released);
  assert.ok(
    service.discord.includes(
      'The importer service failed, as it was left waiting for something that can never happen.'
    )
  );
}

// IMPORTER_STATUS_AT_BOTTOM, on by default, keeps the status message below every other message
// CBL's services post to the log channel. Within seconds of a cycle's embed being in the channel,
// the status message is posted again below it, the new message's ID is saved in the service's row,
// with the old one's, and only then is the old one deleted, so the channel is never without one. A
// quiet cycle, which posts nothing, moves nothing. The end only edits it, so the line that says the
// service is stopping stays below it.
{
  const channel = fakeChannel();
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '600' }, channel });
  let cycle = 0;
  const running = service.start([
    step(
      'importBans',
      async () => {
        cycle++;
        await service.wait(30 * SECOND);
      },
      () => importCounts(cycle === 2 ? { new: 2 } : {})
    )
  ]);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  const [status] = service.statuses;
  const first = status.id;
  assert.deepStrictEqual(channel.shown(), ['CBL importer service running']);
  assert.strictEqual(service.state.read('importerService').messageId, first);
  await service.runUntil(() => service.records().length === 2, 'the second cycle');
  const postedAt = service.now();
  assert.deepStrictEqual(channel.shown(), [
    'CBL importer service running',
    'CBL update cycle 2 finished'
  ]);
  await service.runTo(postedAt + REPORT_MOVE - 1);
  assert.strictEqual(status.reposts, 0);
  await service.runTo(postedAt + REPORT_MOVE);
  await settle();
  assert.strictEqual(status.reposts, 1);
  assert.notStrictEqual(status.id, first);
  assert.deepStrictEqual(channel.shown(), [
    'CBL update cycle 2 finished',
    'CBL importer service running'
  ]);
  assert.deepStrictEqual(service.state.read('importerService'), {
    messageId: status.id,
    startedAt: '2026-10-22T14:07:00.000Z',
    oldMessageIds: [first]
  });
  const moved = service.events.indexOf('status repost');
  const saved = service.events.lastIndexOf('save importerService');
  assert.ok(moved < saved && saved < service.events.indexOf(`delete ${first}`));
  assert.ok(service.printed().includes(`Deleted the old copy of the status message, ${first}.`));
  // Cycle 3 is quiet.
  await service.runUntil(() => service.records().length === 3, 'the third cycle');
  await service.runTo(service.now() + 2 * MINUTE);
  assert.strictEqual(status.reposts, 1);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
  assert.strictEqual(status.reposts, 1);
  assert.deepStrictEqual(channel.shown(), [
    'CBL update cycle 2 finished',
    'CBL importer service stopped',
    'Received SIGTERM, so the importer service will stop at its next safe point. Send it again to stop at once.'
  ]);
  // The end saved the row with how the service ended, with no old copies left.
  assert.deepStrictEqual(service.state.read('importerService'), {
    messageId: status.id,
    startedAt: '2026-10-22T14:07:00.000Z',
    endedAt: new Date(service.now()).toISOString(),
    outcome: 'stopped'
  });
  assert.strictEqual(service.timers.size, 0);
}

// Lines that the web server and the bot post to the log channel, which they write to the
// database, are found by the check once a minute, from the last check or move: the status message
// is then posted again below them, at most once a minute. A check that finds nothing newer moves
// nothing, and one that cannot read the database moves only below the service's own messages.
{
  const channel = fakeChannel();
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '600' }, channel });
  const running = service.start([step('importBans', () => service.wait(30 * SECOND))]);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  const [status] = service.statuses;
  const line = (what, by) => {
    service.recorded.id = channel.post(what, by);
  };
  await service.runTo(START + 40 * SECOND);
  line('[ExportBanList][1] Creating Battlemetrics ban list...', 'web');
  assert.strictEqual(service.recorded.reads, 0);
  await service.runTo(START + MINUTE - 1);
  assert.strictEqual(status.reposts, 0);
  await service.runTo(START + MINUTE);
  await settle();
  assert.strictEqual(service.recorded.reads, 1);
  assert.strictEqual(status.reposts, 1);
  assert.deepStrictEqual(channel.shown(), [
    '[ExportBanList][1] Creating Battlemetrics ban list...',
    'CBL importer service running'
  ]);
  // A line a second after the move waits for the next check, a minute after the move.
  await service.runTo(START + MINUTE + SECOND);
  line('[DiscordBot][1] An admin removed a ban list.', 'bot');
  await service.runTo(START + 2 * MINUTE - 1);
  assert.strictEqual(status.reposts, 1);
  assert.deepStrictEqual(channel.shown().at(-1), '[DiscordBot][1] An admin removed a ban list.');
  await service.runTo(START + 2 * MINUTE);
  await settle();
  assert.strictEqual(status.reposts, 2);
  assert.deepStrictEqual(channel.shown(), [
    '[ExportBanList][1] Creating Battlemetrics ban list...',
    '[DiscordBot][1] An admin removed a ban list.',
    'CBL importer service running'
  ]);
  // Nothing newer: nothing moves, though the check reads the database.
  await service.runTo(START + 3 * MINUTE);
  assert.deepStrictEqual([service.recorded.reads, status.reposts], [3, 2]);
  // While the database cannot be read, the check warns and moves nothing for the web server's
  // line, which it cannot know of, and moves once it can read it again.
  service.recorded.error = Object.assign(new Error('connect ECONNREFUSED'), { unavailable: true });
  line('[ExportBanList][1] Deleting Battlemetrics ban list...', 'web');
  await service.runTo(START + 4 * MINUTE);
  await settle();
  assert.strictEqual(status.reposts, 2);
  assert.ok(
    service
      .printed()
      .includes(
        'Warning: could not read the newest message in the log channel: Error: connect ECONNREFUSED'
      )
  );
  service.recorded.error = null;
  await service.runTo(START + 5 * MINUTE);
  await settle();
  assert.strictEqual(status.reposts, 3);
  assert.strictEqual(channel.shown().at(-1), 'CBL importer service running');
  // Every old copy was deleted, each once its successor's ID was saved.
  assert.strictEqual(channel.shown().filter((what) => what.startsWith('CBL importer')).length, 1);
  assert.strictEqual(channel.deletes.length, 3);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// The hourly summary is followed within seconds too, once it is in the channel, rather than at the
// next check. Here the database answers the first cycle 5 seconds late, so the checks come 5
// seconds after each whole minute.
{
  const channel = fakeChannel();
  let answered = false;
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '600', IMPORTER_LOOP_DISCORD: 'status' },
    channel,
    authenticate: async () => {
      if (answered) return;
      answered = true;
      throw unavailable();
    }
  });
  const running = service.start([step('importBans', () => service.wait(30 * SECOND))]);
  const summaryAt = Date.parse('2026-10-22T15:00:00.000Z');
  await service.runTo(summaryAt - SECOND);
  const [status] = service.statuses;
  assert.deepStrictEqual([channel.shown(), status.reposts], [['CBL importer service running'], 0]);
  await service.runTo(summaryAt + REPORT_MOVE - 1);
  assert.deepStrictEqual(channel.shown(), [
    'CBL importer service running',
    'CBL importer service: hourly summary'
  ]);
  await service.runTo(summaryAt + REPORT_MOVE);
  await settle();
  assert.strictEqual(status.reposts, 1);
  assert.deepStrictEqual(channel.shown(), [
    'CBL importer service: hourly summary',
    'CBL importer service running'
  ]);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// A check still reading the database when a cycle's embed moves the status message, e.g. as the
// database is slow, does not move it again as it ends, for a line it read that is newer than the
// message moved meanwhile: the status message moves at most once a minute but for its own embeds
// and summaries, so that line is followed by the check a minute after the move.
{
  const channel = fakeChannel();
  let cycle = 0;
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '600' }, channel });
  const running = service.start([
    step(
      'importBans',
      async () => {
        cycle++;
        if (cycle === 1) await service.wait(62 * SECOND);
      },
      () => importCounts(cycle === 1 ? { new: 1 } : {})
    )
  ]);
  service.recorded.delay = 10 * SECOND;
  // The check at 60 s reads until 70 s; the embed is posted at 62 s and the move made at 65 s.
  await service.runTo(START + 66 * SECOND);
  await settle();
  const [status] = service.statuses;
  assert.strictEqual(status.reposts, 1);
  service.recorded.id = channel.post(
    '[ExportBanList][1] Creating Battlemetrics ban list...',
    'web'
  );
  await service.runTo(START + 70 * SECOND);
  await settle();
  assert.strictEqual(service.recorded.reads, 1);
  assert.strictEqual(status.reposts, 1);
  await service.runTo(START + 65 * SECOND + MINUTE + 10 * SECOND);
  await settle();
  assert.strictEqual(status.reposts, 2);
  assert.strictEqual(channel.shown().at(-1), 'CBL importer service running');
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// An old copy that cannot be deleted, e.g. as Discord is failing, is changed to say the status
// moved, so it no longer looks like the current one, and its delete is tried again with each check,
// once a minute, until it works. One Discord refuses to delete, as it would again, is changed the
// same way and left. The old copies still to be deleted stay in the service's row, for the next
// process, also once the service has ended.
{
  const channel = fakeChannel();
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '600' }, channel });
  const running = service.start([
    step(
      'importBans',
      async () => {},
      () => importCounts({ new: 1 })
    )
  ]);
  channel.deleteAnswers.push('failed', 'failed');
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  const [status] = service.statuses;
  const first = status.id;
  await service.runTo(START + REPORT_MOVE);
  await settle();
  assert.strictEqual(status.reposts, 1);
  assert.deepStrictEqual(
    channel
      .left()
      .map(([id, what]) => [id === first ? 'first' : id === status.id ? 'new' : id, what]),
    [
      ['first', MOVED],
      [channel.left()[1][0], 'CBL update cycle 1 finished'],
      ['new', 'CBL importer service running']
    ]
  );
  assert.deepStrictEqual(service.state.read('importerService').oldMessageIds, [first]);
  // The next check tries again, and fails, and the one after deletes it. It is changed only once.
  await service.runTo(START + REPORT_MOVE + MINUTE);
  await settle();
  assert.deepStrictEqual(channel.deletes, [first, first]);
  assert.strictEqual(channel.find(first).deleted, false);
  await service.runTo(START + REPORT_MOVE + 2 * MINUTE);
  await settle();
  assert.deepStrictEqual(channel.deletes, [first, first, first]);
  assert.strictEqual(channel.find(first).deleted, true);
  assert.deepStrictEqual(channel.edits, [[first, MOVED]]);
  // Cycle 2's move: the old copy is refused, so it is changed and left, and never tried again.
  channel.deleteAnswers.push('refused');
  await service.runUntil(() => service.records().length === 2, 'the second cycle');
  const second = status.id;
  await service.runTo(START + 10 * MINUTE + REPORT_MOVE);
  await settle();
  assert.strictEqual(status.reposts, 2);
  assert.strictEqual(channel.find(second).what, MOVED);
  await service.runTo(START + 13 * MINUTE);
  assert.deepStrictEqual(
    channel.deletes.filter((id) => id === second),
    [second]
  );
  // Cycle 3's move: its delete fails and the service stops before the next check, so its row
  // keeps the old copy for the next process to delete.
  channel.deleteAnswers.push('failed');
  await service.runUntil(() => service.records().length === 3, 'the third cycle');
  const third = status.id;
  await service.runTo(START + 20 * MINUTE + REPORT_MOVE);
  await settle();
  assert.strictEqual(channel.find(third).what, MOVED);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
  assert.deepStrictEqual(service.state.read('importerService').oldMessageIds, [third]);
  assert.strictEqual(service.state.read('importerService').outcome, 'stopped');
}

// A copy that Discord refuses to delete, as it would again, is changed to say the status moved,
// and left once it is. While that change fails, e.g. as Discord is failing then, the copy still
// looks current, so it is kept, and only the change is tried again, until it works, and the
// service's row keeps it meanwhile, for the next process to try too. A copy that Discord refuses to
// change as well is left as it is, as nothing more can be done, and one whose change finds it
// deleted is forgotten. One that Discord refuses to change, but whose delete only failed, is not
// changed again, and its delete is tried again until it works. Once the service is ending, no copy
// is tried again, though the end takes 12 seconds to save the row here.
for (const [name, deletes, edits, until, expected] of [
  [
    'refused, then changed at the third try',
    ['refused'],
    ['failed', 'failed'],
    2 * MINUTE,
    {
      deletes: 1,
      edits: 3,
      shows: MOVED,
      kept: false,
      said: 'Discord refused to delete the old copy of the status message, %s, so it is left, saying that the status moved.'
    }
  ],
  [
    'refused, and stopped before it is changed',
    ['refused'],
    ['failed', 'failed'],
    10 * SECOND,
    { deletes: 1, edits: 2, shows: 'CBL importer service running', kept: true, said: null }
  ],
  [
    'refused, and its change refused',
    ['refused'],
    ['refused'],
    2 * MINUTE,
    {
      deletes: 1,
      edits: 1,
      shows: 'CBL importer service running',
      kept: false,
      said: 'Warning: Discord refused to delete the old copy of the status message, %s, and to change it, so it is left as it is.'
    }
  ],
  [
    'failed, and found deleted by its change',
    ['failed'],
    ['gone'],
    2 * MINUTE,
    {
      deletes: 1,
      edits: 1,
      shows: null,
      kept: false,
      said: 'The old copy of the status message, %s, was deleted already.'
    }
  ],
  [
    'failed twice, and its change refused',
    ['failed', 'failed'],
    ['refused'],
    25 * SECOND,
    {
      deletes: 3,
      edits: 1,
      shows: null,
      kept: false,
      said: 'Deleted the old copy of the status message, %s.'
    }
  ]
]) {
  const channel = fakeChannel();
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '600' }, channel });
  const running = service.start([
    step(
      'importBans',
      async () => {},
      () => importCounts({ new: 1 })
    )
  ]);
  channel.deleteAnswers.push(...deletes);
  channel.editAnswers.push(...edits);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  const [status] = service.statuses;
  const first = status.id;
  await service.runTo(START + REPORT_MOVE + until);
  await settle();
  assert.strictEqual(status.reposts, 1, name);
  service.state.control.upsertDelays.push(12 * SECOND);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0, name);
  assert.strictEqual(service.timers.size, 0, name);
  const copy = channel.find(first);
  assert.deepStrictEqual(
    {
      deletes: channel.deletes.filter((id) => id === first).length,
      edits: channel.edits.filter(([id]) => id === first).length,
      shows: copy.deleted ? null : copy.what,
      kept: (service.state.read('importerService').oldMessageIds ?? []).includes(first),
      said: expected.said && service.printed().includes(format(expected.said, first))
    },
    { ...expected, said: expected.said && true },
    name
  );
}

// An old copy that still looks current, as Discord failed both its delete and its change to say
// the status moved, is tried again 5, 15 and then 30 seconds after each try, rather than only at
// the next check, and then with each check. Meanwhile the status message is not moved again, also
// not below a newer line, as that would leave a second such copy: here the check a minute after
// the move finds a line of the web server's below it, but waits. The check after that deletes the
// copy at last, and then moves it.
{
  const channel = fakeChannel();
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '600' }, channel });
  const running = service.start([
    step(
      'importBans',
      async () => {},
      () => importCounts({ new: 1 })
    )
  ]);
  channel.deleteAnswers.push(...Array(5).fill('failed'));
  channel.editAnswers.push(...Array(5).fill('failed'));
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  const [status] = service.statuses;
  const first = status.id;
  const tries = () => [
    channel.deletes.filter((id) => id === first).length,
    channel.edits.filter(([id]) => id === first).length
  ];
  await service.runTo(START + REPORT_MOVE);
  await settle();
  assert.strictEqual(status.reposts, 1);
  assert.deepStrictEqual(tries(), [1, 1]);
  assert.strictEqual(channel.find(first).what, 'CBL importer service running');
  for (const [seconds, count] of [
    [7, 1],
    [8, 2],
    [22, 2],
    [23, 3],
    [52, 3],
    [53, 4],
    [62, 4]
  ]) {
    await service.runTo(START + seconds * SECOND);
    await settle();
    assert.deepStrictEqual(tries(), [count, count], `${seconds}s`);
    if (seconds === 23)
      service.recorded.id = channel.post(
        '[ExportBanList][1] Creating Battlemetrics ban list...',
        'web'
      );
  }
  // The check a minute after the move tries it again, and fails, so it does not move. After the
  // three quick tries, only the checks try it.
  await service.runTo(START + REPORT_MOVE + MINUTE);
  await settle();
  assert.deepStrictEqual([tries(), status.reposts], [[5, 5], 1]);
  assert.strictEqual(
    channel.shown().at(-1),
    '[ExportBanList][1] Creating Battlemetrics ban list...'
  );
  await service.runTo(START + REPORT_MOVE + 2 * MINUTE - 1);
  await settle();
  assert.deepStrictEqual(tries(), [5, 5]);
  // The next check deletes it, and then moves the status message below the line.
  await service.runTo(START + REPORT_MOVE + 2 * MINUTE);
  await settle();
  assert.deepStrictEqual([tries(), status.reposts], [[6, 5], 2]);
  assert.strictEqual(channel.find(first).deleted, true);
  assert.deepStrictEqual(channel.shown().slice(-2), [
    '[ExportBanList][1] Creating Battlemetrics ban list...',
    'CBL importer service running'
  ]);
  assert.strictEqual(channel.shown().filter((what) => what.startsWith('CBL importer')).length, 1);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
  assert.strictEqual(service.timers.size, 0);
}

// A move first waits for the tries of the old copies, so a copy that looked current, and is
// deleted at last by the try the move makes, holds it up no longer: here the move after cycle 2's
// embed finds the copy deleted, 2 seconds later, and moves then, rather than at the next check.
{
  const channel = fakeChannel();
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '60' }, channel });
  let cycle = 0;
  const running = service.start([
    step(
      'importBans',
      async () => {
        cycle++;
        if (cycle === 2) await service.wait(10 * SECOND);
      },
      () => importCounts({ new: 1 })
    )
  ]);
  // The move after cycle 1's embed, the three quick tries and the check at 63 seconds fail.
  channel.deleteAnswers.push(...Array(5).fill('failed'));
  channel.editAnswers.push(...Array(5).fill('failed'));
  channel.deleteDelays.push(0, 0, 0, 0, 0, 2 * SECOND);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  const [status] = service.statuses;
  const first = status.id;
  await service.runTo(START + 70 * SECOND);
  await settle();
  assert.deepStrictEqual([channel.deletes.length, status.reposts], [5, 1]);
  assert.strictEqual(channel.shown().at(-1), 'CBL update cycle 2 finished');
  await service.runTo(START + 75 * SECOND - 1);
  await settle();
  assert.strictEqual(status.reposts, 1);
  await service.runTo(START + 75 * SECOND);
  await settle();
  assert.strictEqual(channel.find(first).deleted, true);
  assert.strictEqual(status.reposts, 2);
  assert.deepStrictEqual(channel.shown().slice(-2), [
    'CBL update cycle 2 finished',
    'CBL importer service running'
  ]);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// After a restart, the status message the last process kept up to date is edited where it is only
// when it is known to be the newest message in the log channel. A process that says how it ended
// posts a line below it as it stops, which the database then has, so it is usually posted again at
// once, below the others, its new ID saved and the old one deleted, as a move does. So it is when
// the database has no newest message, as before any service wrote one, or cannot be read. The old
// copies the last process could not delete are deleted first.
for (const [name, newest, moves] of [
  ['a newer line recorded', 'line', true],
  ['the message newest', 'status', false],
  ['nothing recorded', null, true],
  ['the database unreadable', 'error', true]
]) {
  const channel = fakeChannel();
  const old = channel.post(MOVED);
  const saved = channel.post('CBL importer service stopped');
  const stopLine = channel.post(
    'Received SIGTERM, so the importer service will stop at its next safe point. Send it again to stop at once.'
  );
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '600' },
    channel,
    state: {
      rows: {
        importerService: {
          messageId: saved,
          startedAt: '2026-10-22T10:00:00.000Z',
          endedAt: '2026-10-22T14:06:00.000Z',
          outcome: 'stopped',
          oldMessageIds: [old]
        }
      }
    }
  });
  if (newest === 'line') service.recorded.id = stopLine;
  if (newest === 'status') {
    // The stop line was not posted, e.g. as Discord was down then.
    channel.find(stopLine).deleted = true;
    service.recorded.id = saved;
  }
  if (newest === 'error') service.recorded.error = new Error('Lock wait timeout exceeded');
  const running = service.start([step('importBans', async () => {})]);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  await settle();
  const [status] = service.statuses;
  assert.deepStrictEqual([status.options.messageID, status.options.repost], [saved, moves], name);
  assert.strictEqual(channel.find(old).deleted, true, name);
  if (moves) {
    assert.deepStrictEqual(
      channel.shown(),
      [channel.find(stopLine).what, 'CBL importer service running'],
      name
    );
    assert.notStrictEqual(status.id, saved, name);
    assert.strictEqual(channel.find(saved).deleted, true, name);
  } else {
    assert.deepStrictEqual(channel.shown(), ['CBL importer service running'], name);
    assert.strictEqual(status.id, saved, name);
  }
  assert.strictEqual(service.state.read('importerService').messageId, status.id, name);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0, name);
}

// A process that ended without saying how, e.g. as it was killed, posted no line below its status
// message, so the database may well say that message is the newest. The next process then posts a
// line saying so, below it, so it posts the status message again at once, below that line, and
// deletes the old one, rather than edit it where it is, without waiting for the logger to say the
// line is posted: here the logger is still sending it as the status message is made.
{
  const channel = fakeChannel();
  const saved = channel.post('CBL importer service running');
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '600' },
    channel,
    state: {
      rows: { importerService: { messageId: saved, startedAt: '2026-10-22T10:00:00.000Z' } }
    }
  });
  service.recorded.id = saved;
  channel.slowLines = true;
  const running = service.start([step('importBans', () => service.wait(30 * SECOND))]);
  await service.runUntil(() => service.statuses.length === 1, 'the status message');
  const [status] = service.statuses;
  assert.deepStrictEqual([status.options.messageID, status.options.repost], [saved, true]);
  await service.runTo(START + 10 * SECOND);
  await settle();
  assert.deepStrictEqual(channel.shown(), [
    "The importer service's last process, which started at 2026-10-22T10:00:00.000Z, ended without saying how, e.g. as it was killed, ran out of memory, was ended at once by a second signal, or could not reach the database as it ended.",
    'CBL importer service running'
  ]);
  assert.strictEqual(channel.find(saved).deleted, true);
  assert.strictEqual(service.state.read('importerService').messageId, status.id);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// With IMPORTER_STATUS_AT_BOTTOM=0 the status message is edited where it is, as before: not posted
// again after a restart, nor after a cycle's embed, nor below the web server's lines, which are
// never read from the database. Old copies a process left are still deleted. An invalid value is
// taken as on, with a warning. In changes mode there is no status message, so nothing is read or
// moved.
for (const value of ['0', ' off ', 'sometimes']) {
  const on = value === 'sometimes';
  const channel = fakeChannel();
  const old = channel.post(MOVED);
  const saved = channel.post('CBL importer service stopped');
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '600', IMPORTER_STATUS_AT_BOTTOM: value },
    channel,
    state: {
      rows: {
        importerService: {
          messageId: saved,
          startedAt: '2026-10-22T10:00:00.000Z',
          endedAt: '2026-10-22T14:06:00.000Z',
          outcome: 'stopped',
          oldMessageIds: [old]
        }
      }
    }
  });
  service.recorded.id = channel.post(
    '[ExportBanList][1] Creating Battlemetrics ban list...',
    'web'
  );
  const running = service.start([
    step(
      'importBans',
      async () => {},
      () => importCounts({ new: 1 })
    )
  ]);
  await service.runUntil(() => service.records().length === 2, 'two cycles');
  await service.runTo(service.now() + 5 * MINUTE);
  const [status] = service.statuses;
  assert.strictEqual(status.options.repost, on, value);
  assert.strictEqual(channel.find(old).deleted, true, value);
  if (on) {
    assert.strictEqual(channel.shown().at(-1), 'CBL importer service running', value);
    assert.ok(service.recorded.reads > 0);
    assert.deepStrictEqual(service.discord.slice(0, 1), [
      'Warning: IMPORTER_STATUS_AT_BOTTOM must be 1 or 0, not "sometimes", so the importer service keeps its status message at the bottom of the log channel.'
    ]);
  } else {
    assert.deepStrictEqual(
      [status.id, status.reposts, service.recorded.reads],
      [saved, 0, 0],
      value
    );
    // Between cycles, only the wait for the next cycle and the hourly summary's timer: no check.
    assert.strictEqual(service.timers.size, 2, value);
    assert.deepStrictEqual(
      channel.shown(),
      [
        'CBL importer service running',
        '[ExportBanList][1] Creating Battlemetrics ban list...',
        'CBL update cycle 1 finished',
        'CBL update cycle 2 finished'
      ],
      value
    );
    assert.ok(
      service
        .printed()
        .some((line) =>
          line.endsWith('posting both to Discord, its status message edited where it is.')
        ),
      value
    );
  }
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0, value);
}
{
  const channel = fakeChannel();
  const service = await loadLoop({ env: { IMPORTER_LOOP_DISCORD: 'changes' }, channel });
  service.recorded.id = channel.post('[DiscordBot][1] An admin added a ban list.', 'bot');
  const running = service.start([
    step(
      'importBans',
      async () => {},
      () => importCounts({ new: 1 })
    )
  ]);
  await service.runUntil(() => service.records().length === 2, 'two cycles');
  await service.runTo(service.now() + 5 * MINUTE);
  assert.deepStrictEqual([service.statuses, service.recorded.reads, channel.deletes], [[], 0, []]);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
  assert.strictEqual(service.recorded.flushes, 0);
}

// The end only edits the status message: once a signal asks the service to stop, nothing moves
// it, not the move due after a cycle's embed, nor the next check, so its final edit says how the
// service ended, where it is. The newest message the service posted, such as the line saying it is
// stopping, is written to the database before the locks are released, so the next process knows
// its status message is not the newest. The end takes no longer for it.
for (const when of ['before the move after the embed', 'during a cycle, at a check']) {
  const channel = fakeChannel();
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '600' }, channel });
  const gate = deferred();
  let cycle = 0;
  const running = service.start([
    step(
      'importBans',
      async () => {
        cycle++;
        if (cycle === 2) await gate.promise;
      },
      () => importCounts({ new: 1 })
    )
  ]);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  const [status] = service.statuses;
  if (when === 'during a cycle, at a check') {
    await service.runTo(START + 10 * MINUTE + SECOND);
    assert.strictEqual(status.reposts, 1);
    service.recorded.id = channel.post(
      '[ExportBanList][1] Creating Battlemetrics ban list...',
      'web'
    );
  }
  const id = status.id;
  const askedAt = service.now();
  service.process.emit('SIGTERM', 'SIGTERM');
  if (when === 'during a cycle, at a check') {
    // The cycle reaches its safe point 40 seconds later, after a check was due.
    await service.runTo(askedAt + 40 * SECOND);
    gate.resolve();
  }
  assert.strictEqual(await service.finish(running), 0, when);
  assert.strictEqual(status.id, id, when);
  assert.strictEqual(channel.find(id).what, 'CBL importer service stopped', when);
  assert.ok(
    !service.events.slice(service.events.indexOf('status finish')).includes('status repost'),
    when
  );
  assert.strictEqual(service.recorded.flushes, 1, when);
  assert.ok(service.lock.releasedAt - askedAt <= 55 * SECOND, when);
  assert.strictEqual(service.timers.size, 0, when);
}

// The line that says the service is stopping may still be waiting to be sent as the end writes the
// newest message the service posted, as the status message's final edit goes ahead of lines: here
// it is, as SIGTERM comes between cycles while a request is under way. The end gives the lines
// waiting up to 2 seconds to be sent first, so the newest message written is that line, below the
// status message, and the next process knows its status message is not the newest.
{
  const channel = fakeChannel();
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '600' }, channel });
  const running = service.start([step('importBans', async () => {})]);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  await service.runTo(START + MINUTE + SECOND);
  const [status] = service.statuses;
  channel.slowLines = true;
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
  const stopLine = channel.messages.at(-1);
  assert.strictEqual(
    stopLine.what,
    'Received SIGTERM, so the importer service will stop at its next safe point. Send it again to stop at once.'
  );
  assert.strictEqual(service.recorded.written, stopLine.id);
  assert.ok(isNewerMessage(stopLine.id, status.id));
  const recordedAt = service.events.indexOf('record newest');
  assert.ok(service.events.lastIndexOf('status sent', recordedAt) < recordedAt);
  assert.ok(service.lock.releasedAt - (START + MINUTE + SECOND) <= 2 * SECOND);
}

// The service's row is saved one save at a time, in turn, so a save that is slow, here that of a
// move just before SIGTERM, which takes 3 seconds, never lands after a later one, such as the end's,
// which says how the service ended: the end's waits for it.
{
  const channel = fakeChannel();
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '600' }, channel });
  const running = service.start([
    step(
      'importBans',
      async () => {},
      () => importCounts({ new: 1 })
    )
  ]);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  const [status] = service.statuses;
  service.state.control.upsertDelays.push(3 * SECOND);
  await service.runTo(START + REPORT_MOVE + SECOND);
  assert.strictEqual(status.reposts, 1);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
  // The end's save waited for the move's, which ended 3 seconds after the move.
  assert.strictEqual(service.lock.releasedAt, START + 2 * REPORT_MOVE);
  // Nothing saved later changes the row.
  service.advance(10 * SECOND);
  for (let i = 0; i < 5; i++) await settle();
  const row = service.state.read('importerService');
  assert.deepStrictEqual(
    [row.messageId, row.endedAt, row.outcome],
    [status.id, new Date(START + REPORT_MOVE + SECOND).toISOString(), 'stopped']
  );
}

// A database that does not answer the end's write of the newest message the service posted holds
// the end up for at most 2 seconds, so the end still has the time for its log messages.
{
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '600' } });
  const running = service.start([step('importBans', async () => {})]);
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  await service.runTo(START + MINUTE);
  service.recorded.flushHangs = true;
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
  assert.strictEqual(service.lock.releasedAt - (START + MINUTE), 2 * SECOND);
  assert.ok(
    service
      .printed()
      .includes(
        'Warning: could not record the newest message in the log channel as the service ended: Error: Writing it to the database took longer than 2s'
      )
  );
}

// Nothing grows from one cycle to the next: after 30 cycles, the service still has one status
// message, one handler for each signal, no waits listening for a stop during a cycle and one
// between cycles, its own few timers, and the status message's totals since the last hourly
// summary only.
{
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '600' } });
  const during = [];
  const running = service.start([
    step('importBans', async () => {
      during.push({
        listening: service.control.waitingForStop(),
        timers: service.timers.size,
        sigterm: service.process.listenerCount('SIGTERM')
      });
      await service.wait(10 * SECOND);
    })
  ]);
  await service.runUntil(() => service.records().length === 30, 'thirty cycles');
  await service.runTo(service.now() + MINUTE);
  assert.strictEqual(service.statuses.length, 1);
  // The run lock was taken once a cycle, and freed again each time.
  assert.deepStrictEqual(
    [service.lock.runTakes, service.lock.runFrees, service.lock.runHeld],
    [30, 30, false]
  );
  // During a cycle: no wait for a stop, and the timers of the cycle's time limit, the hourly
  // summary and the check that the status message is at the bottom of the log channel. Between
  // cycles: the wait for the next cycle, and those of the summary and the check.
  assert.ok(during.every(({ listening }) => listening === 0));
  assert.ok(
    during.every(({ timers }) => timers <= 3),
    JSON.stringify(during)
  );
  assert.ok(during.every(({ sigterm }) => sigterm === 1));
  assert.strictEqual(service.control.waitingForStop(), 1);
  assert.ok(service.timers.size <= 3);
  const totals = service.statuses[0].embed().description.split('\n').at(-1);
  assert.match(totals, /^\*\*Since <t:\d+:t>\*\* · [1-6] cycles? /);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
  assert.strictEqual(service.control.waitingForStop(), 0);
}

// IMPORTER_MODE is once, the default, or loop, in any case and with spaces or quotes around it.
// Anything else starts nothing, as either could be the wrong one. IMPORTER_LOOP_DISCORD is changes,
// status or both, the default, and an invalid value is taken as both, with a warning.
// IMPORTER_STATUS_AT_BOTTOM is on unless it is 0, false, off or no, and an invalid value is taken
// as on, the default, with a warning.
{
  const service = await loadLoop();
  for (const [value, loop] of [
    [undefined, false],
    ['', false],
    ['once', false],
    [' Once ', false],
    ['loop', true],
    ['"LOOP"', true]
  ])
    assert.deepStrictEqual(copy(service.readMode(value)), { loop }, `${value}`);
  for (const value of ['loops', 'service', '1'])
    assert.deepStrictEqual(copy(service.readMode(value)), {
      error: `IMPORTER_MODE must be once or loop, not "${value}", so the importer did not start.`
    });
  for (const [value, mode] of [
    [undefined, 'both'],
    ['changes', 'changes'],
    [" 'Status' ", 'status'],
    ['BOTH', 'both']
  ])
    assert.deepStrictEqual(copy(service.readDiscordMode(value)), { mode }, `${value}`);
  assert.deepStrictEqual(copy(service.readDiscordMode('all')), {
    mode: 'both',
    warning:
      'Warning: IMPORTER_LOOP_DISCORD must be changes, status or both, not "all", so the importer service posts both.'
  });
  for (const [value, on] of [
    [undefined, true],
    ['', true],
    ['1', true],
    [' Yes ', true],
    ['"on"', true],
    ['0', false],
    ['FALSE', false],
    [" 'off' ", false],
    ['no', false]
  ])
    assert.deepStrictEqual(copy(service.readStatusAtBottom(value)), { on }, `${value}`);
  assert.deepStrictEqual(copy(service.readStatusAtBottom('2')), {
    on: true,
    warning:
      'Warning: IMPORTER_STATUS_AT_BOTTOM must be 1 or 0, not "2", so the importer service keeps its status message at the bottom of the log channel.'
  });
  assert.deepStrictEqual(
    copy(
      service.memoryOf({ rss: 157286400, heapUsed: 55050240, heapTotal: 83886080, external: 0 })
    ),
    { rssMB: 150, heapUsedMB: 52.5, heapTotalMB: 80, externalMB: 0 }
  );
}

// The steps that matter to the floors, as index.js gives them, each noting that it ran, and during
// holds what a step does as it runs, by its name: the export recalculation and the export push
// each name the feature they must not run without, and the import imported its lists.
const FLOOR_STEPS = ['importBans', 'updateExportBans', 'exportExportBans'];
function floorSteps(service, during = {}) {
  const ran = (name) => async () => {
    service.events.push(name);
    await service.wait(5 * SECOND);
    await during[name]?.();
  };
  return [
    step('importBans', ran('importBans'), () => importCounts()),
    {
      ...step('updateExportBans', ran('updateExportBans'), () => ({ players: 5 })),
      needs: 'game-rule'
    },
    {
      ...step('exportExportBans', ran('exportExportBans'), () => ({
        queued: 0,
        created: 0,
        deleted: 0
      })),
      needs: 'native-false'
    }
  ];
}
const stepsRun = (service) => service.events.filter((event) => FLOOR_STEPS.includes(event));
const LACKS_GAME_RULE =
  "This importer image lacks game-rule, which the data needs, so it skips updateExportBans. Exports stay as they are, and bans lifted meanwhile keep applying, until the importer runs a newer image. On latest, a deploy brings one, unless master was reverted to code that lacks it too: then a merge that brings it back ends this, or, once no data that needs it is left, lowering the floor by hand does (see Floors in the importer's README). If IMPORTER_TAG pins an older image, set it to a newer one, or remove it and update the stack with its images pulled again. A run by hand needs a newer image too.";
const floorRow = (...importer) => ({ floors: { importer, raised: [] } });
const cycleEmbeds = (service) =>
  service.posts.map(({ embed }) => embed.title).filter((title) => title.startsWith('CBL update'));
const staleLines = (service) => service.discord.filter((line) => line.includes('is stale'));

// With no floors, cycles go as they always did: every step runs, each cycle exits 0 and is healthy.
// Each cycle says what this image can do as its steps begin, after the migrations in the first, and
// reads the floors before each step. The heartbeat keeps coming, as it goes stale in 30 minutes.
// The floors row is created by the first cycle, which did not find it, and only looked for by the
// cycles after it, with a read that takes no lock, so they ask for no lock that a raise that has
// not ended would hold.
{
  const service = await loadLoop({
    env: { GIT_SHA: 'abc1234', IMPORTER_CYCLE_SECONDS: '600' },
    floorRows: {}
  });
  const running = service.start(floorSteps(service));
  await service.runUntil(() => service.records().length === 3, 'three cycles');
  const floorEvents = [
    'migrate',
    'heartbeat',
    'find floors',
    'create floors',
    'read floors',
    ...FLOOR_STEPS
  ];
  const round = [
    'read floors',
    'importBans',
    'read floors',
    'updateExportBans',
    'read floors',
    'exportExportBans'
  ];
  assert.deepStrictEqual(
    service.events.filter((event) => floorEvents.includes(event)),
    [
      'migrate',
      'heartbeat',
      'find floors',
      'create floors',
      ...round,
      'heartbeat',
      'find floors',
      ...round,
      'heartbeat',
      'find floors',
      ...round
    ]
  );
  assert.deepStrictEqual(
    service.records().map(({ outcome, exitCode }) => [outcome, exitCode]),
    [
      ['finished', 0],
      ['finished', 0],
      ['finished', 0]
    ]
  );
  assert.ok(service.records().every((record) => !('belowFloor' in record)));
  assert.deepStrictEqual(copy(service.floors.rows.get('features:importer')), {
    features: ['native-false', 'eos-import'],
    games: ['squad'],
    gitSha: 'abc1234'
  });
  assert.deepStrictEqual(copy(service.floors.rows.get('floors')), { importer: [], raised: [] });
  const health = service.health();
  assert.strictEqual(health.status, 200);
  assert.ok(!('belowFloor' in health));
  assert.deepStrictEqual(service.important(), []);
  await service.runTo(service.now() + MINUTE);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// Below its floor, each cycle skips the step that needs what this image lacks, and runs the others,
// and its record says so, with exit code 4. It is not a failure: the next cycle starts as usual,
// and the service's own exit code stays as it was. The alert is posted at once, and hourly after
// that, and only a cycle that posts it gets an embed of its own, as a quiet cycle below its floor
// is still quiet. As the cycles import, they count as successes, so no stale alert comes on top.
// The status message shows how the last cycle ended, and the health check is unhealthy, saying what
// is missing, which stops or restarts nothing: the cycles go on all the same.
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '600' },
    floorRows: floorRow('game-rule')
  });
  const running = service.start(floorSteps(service));
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  assert.strictEqual(service.health().status, 503);
  await service.runUntil(() => service.records().length === 8, 'eight cycles');

  const records = service.records();
  assert.ok(records.every(({ outcome, exitCode }) => outcome === 'belowFloor' && exitCode === 4));
  assert.deepStrictEqual(records[0].belowFloor, {
    missing: ['game-rule'],
    skipped: ['updateExportBans']
  });
  assert.strictEqual(
    records[0].reason,
    'This importer image lacks game-rule, which the data needs, so it skipped updateExportBans.'
  );
  assert.ok(!('phase' in records[0]));
  assert.deepStrictEqual(records[0].counts.updateExportBans, {
    ran: false,
    belowFloor: true,
    needs: 'game-rule'
  });
  assert.deepStrictEqual(stepsRun(service).slice(0, 2), ['importBans', 'exportExportBans']);
  assert.strictEqual(stepsRun(service).filter((name) => name === 'updateExportBans').length, 0);
  assert.strictEqual(stepsRun(service).filter((name) => name === 'importBans').length, 8);

  // Cycles 1 and 7, an hour apart, post the alert, and they alone an embed.
  assert.deepStrictEqual(
    service.important().filter((line) => line === LACKS_GAME_RULE),
    [LACKS_GAME_RULE, LACKS_GAME_RULE]
  );
  assert.deepStrictEqual(service.state.read('lastFloorAlertAt'), {
    at: new Date(START + HOUR).toISOString(),
    missing: ['game-rule']
  });
  assert.deepStrictEqual(cycleEmbeds(service), [
    'CBL update cycle 1 finished below its floor',
    'CBL update cycle 7 finished below its floor'
  ]);
  const [embed] = service.posts
    .map(({ embed }) => embed)
    .filter(({ title }) => title.includes('cycle'));
  assert.strictEqual(embed.color, 0xf1c40f);
  assert.ok(
    embed.description
      .split('\n')
      .includes('⛔ Export recalculation · skipped below the floor, as it needs game-rule')
  );

  // 8 cycles at 10 minutes is well past 3 cadences, but each counted as a success.
  assert.deepStrictEqual(staleLines(service), []);
  assert.strictEqual(service.state.read('lastSuccessAt'), records[7].startedAt);

  // The status message shows it, and counts no cycle as failed or stopped.
  const status = service.statuses[0].embed();
  assert.match(
    status.description,
    /⛔ \*\*Cycle 8\*\* finished below its floor in \*\*10s\*\*, <t:\d+:R>: This importer image lacks game-rule, which the data needs, so it skipped updateExportBans\./
  );
  assert.match(status.description, /\*\* · 2 cycles · bans 0 added/);

  // Unhealthy, for as long as the latest check found it below its floor, but still running.
  const health = service.health();
  assert.strictEqual(health.status, 503);
  assert.strictEqual(health.healthy, false);
  assert.strictEqual(health.reason, 'its image is below its floor, as it lacks game-rule');
  assert.deepStrictEqual(health.belowFloor, { missing: ['game-rule'], unreadable: false });
  assert.strictEqual(health.lastCycle.outcome, 'belowFloor');
  assert.deepStrictEqual(service.process.exits, []);

  // It stops as it was asked to, with its own exit code, 0, and its status says that it stopped.
  await service.runTo(service.now() + MINUTE);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
  assert.strictEqual(service.statuses[0].embed().title, 'CBL importer service stopped');
}

// The alert's time is kept across processes: a service that starts within the hour of the last one
// says nothing until the hour is up, and one started later, or lacking something else, says it at
// once.
{
  const saved = (minutesAgo, ...missing) => ({
    lastFloorAlertAt: { at: new Date(START - minutesAgo * MINUTE).toISOString(), missing }
  });
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '600' },
    floorRows: floorRow('game-rule'),
    state: { rows: saved(30, 'game-rule') }
  });
  const running = service.start(floorSteps(service));
  await service.runUntil(() => service.records().length === 3, 'three cycles');
  assert.deepStrictEqual(service.important(), []);
  assert.deepStrictEqual(cycleEmbeds(service), []);
  await service.runUntil(() => service.records().length === 4, 'the fourth cycle');
  assert.deepStrictEqual(service.important(), [LACKS_GAME_RULE]);
  assert.deepStrictEqual(cycleEmbeds(service), ['CBL update cycle 4 finished below its floor']);
  service.process.emit('SIGTERM', 'SIGTERM');
  await service.finish(running);

  for (const rows of [saved(60, 'game-rule'), saved(1, 'native-false')]) {
    const again = await loadLoop({
      env: { IMPORTER_CYCLE_SECONDS: '600' },
      floorRows: floorRow('game-rule'),
      state: { rows }
    });
    const going = again.start(floorSteps(again));
    await again.runUntil(() => again.records().length === 1, 'the first cycle');
    assert.deepStrictEqual(again.important(), [LACKS_GAME_RULE]);
    again.process.emit('SIGTERM', 'SIGTERM');
    await again.finish(going);
  }
}

// Once a cycle found the image at its floor, a cycle that finds it below the same floor again posts
// that at once, with an embed of its own, though the last alert was within the hour: the first
// cycle at its floor notes it in the alert's row, once, and the cycles after it only read the row.
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '600' },
    floorRows: floorRow('game-rule')
  });
  const running = service.start(floorSteps(service));
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  assert.deepStrictEqual(service.important(), [LACKS_GAME_RULE]);

  service.floors.rows.set('floors', { importer: [], raised: [] });
  await service.runUntil(() => service.records().length === 3, 'two cycles at the floor');
  assert.deepStrictEqual(
    service.records().map(({ outcome }) => outcome),
    ['belowFloor', 'finished', 'finished']
  );
  assert.deepStrictEqual(service.state.read('lastFloorAlertAt'), {
    at: new Date(START).toISOString(),
    missing: []
  });
  assert.strictEqual(service.events.filter((event) => event === 'save lastFloorAlertAt').length, 1);
  assert.strictEqual(service.health().status, 200);

  // 30 minutes after the first alert, the floor is raised again.
  service.floors.rows.set('floors', { importer: ['game-rule'], raised: [] });
  await service.runUntil(() => service.records().length === 4, 'the fourth cycle');
  const fourth = service.records()[3];
  assert.strictEqual(fourth.outcome, 'belowFloor');
  assert.strictEqual(Date.parse(fourth.startedAt) - START, 30 * MINUTE);
  assert.deepStrictEqual(service.important(), [LACKS_GAME_RULE, LACKS_GAME_RULE]);
  assert.deepStrictEqual(cycleEmbeds(service), [
    'CBL update cycle 1 finished below its floor',
    'CBL update cycle 4 finished below its floor'
  ]);
  assert.deepStrictEqual(service.state.read('lastFloorAlertAt'), {
    at: fourth.startedAt,
    missing: ['game-rule']
  });
  assert.strictEqual(service.health().status, 503);
  await service.runTo(service.now() + MINUTE);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// A floor raised during a cycle stops the steps that have not started, and the health check says so
// from the check that found it on, before the cycle has ended. The cycles after it stay below it.
// One lowered by hand then lets the next cycle run in full, finished as usual, and health clears.
{
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '600' }, floorRows: {} });
  let after = null;
  const running = service.start(
    floorSteps(service, {
      importBans: () => {
        if (service.records().length > 0) return;
        assert.strictEqual(service.health().status, 200);
        service.floors.rows.set('floors', { importer: ['game-rule'], raised: [] });
      },
      exportExportBans: () => {
        after ??= service.health();
      }
    })
  );
  await service.runUntil(() => service.records().length === 2, 'two cycles');
  const records = service.records();
  assert.deepStrictEqual(
    records.map(({ outcome }) => outcome),
    ['belowFloor', 'belowFloor']
  );
  assert.deepStrictEqual(after.belowFloor, { missing: ['game-rule'], unreadable: false });
  assert.strictEqual(after.status, 503);
  assert.deepStrictEqual(stepsRun(service).slice(0, 2), ['importBans', 'exportExportBans']);
  assert.strictEqual(service.important().filter((line) => line === LACKS_GAME_RULE).length, 1);
  assert.strictEqual(service.health().status, 503);

  service.floors.rows.set('floors', { importer: [], raised: [] });
  await service.runUntil(() => service.records().length === 3, 'the third cycle');
  const last = service.records()[2];
  assert.strictEqual(last.outcome, 'finished');
  assert.strictEqual(last.exitCode, 0);
  assert.ok(!('belowFloor' in last));
  assert.deepStrictEqual(stepsRun(service).slice(-3), FLOOR_STEPS);
  const health = service.health();
  assert.strictEqual(health.status, 200);
  assert.ok(!('belowFloor' in health));
  assert.match(health.reason, /^cycle 3 ended/);
  await service.runTo(service.now() + MINUTE);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// A name that no step of this image names, and a row that cannot be read, stop every step of every
// cycle, the import too, so the cycles count as no success, and the stale alert comes as well, in
// its own time. The health check says why, and the service goes on. Health clears once the row is
// fixed, by hand.
for (const [row, reason, belowFloor, firstLine] of [
  [
    { importer: ['a-later-feature'], raised: [] },
    'its image is below its floor, as it lacks a-later-feature',
    { missing: ['a-later-feature'], unreadable: false },
    /^This importer image lacks a-later-feature, which the data needs, and it cannot know what that guards, so it runs no step\./
  ],
  [
    { importer: 'game-rule' },
    'the floors row cannot be read, so it runs no step',
    { missing: [], unreadable: true },
    /^The floors row in ImporterState cannot be read, .*SELECT value FROM ImporterState WHERE name = 'floors';/
  ]
]) {
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '600' },
    floorRows: { floors: row },
    state: { rows: { lastSuccessAt: new Date(START - 10 * MINUTE).toISOString() } }
  });
  const running = service.start(floorSteps(service));
  await service.runUntil(() => service.records().length === 3, 'three cycles');
  assert.deepStrictEqual(stepsRun(service), []);
  assert.ok(
    service.records().every(({ outcome, exitCode }) => outcome === 'belowFloor' && exitCode === 4)
  );
  assert.deepStrictEqual(service.records()[0].belowFloor.skipped, FLOOR_STEPS);
  const [first] = service.important();
  assert.match(first, firstLine);
  assert.strictEqual(service.important().filter((line) => line === first).length, 1);
  assert.strictEqual(staleLines(service).length, 1);
  const health = service.health();
  assert.strictEqual(health.status, 503);
  assert.strictEqual(health.reason, reason);
  assert.deepStrictEqual(health.belowFloor, belowFloor);

  service.floors.rows.set('floors', { importer: [], raised: [] });
  await service.runUntil(() => service.records().length === 4, 'the fourth cycle');
  assert.strictEqual(service.records()[3].outcome, 'finished');
  assert.deepStrictEqual(stepsRun(service), FLOOR_STEPS);
  assert.strictEqual(service.health().status, 200);
  await service.runTo(service.now() + MINUTE);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// In a dry run, the service reads and writes nothing of the floors, and stays healthy whatever the
// row says, as its one step writes nothing, and it must not claim features the service lacks.
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '600' },
    floorRows: floorRow('a-later-feature')
  });
  const running = service.start(
    [step('importBans', async () => service.events.push('importBans'))],
    { checkFloors: false }
  );
  await service.runUntil(() => service.records().length === 2, 'two cycles');
  assert.deepStrictEqual(service.floors.sent, []);
  assert.ok(!service.floors.rows.has('features:importer'));
  assert.deepStrictEqual(
    service.records().map(({ outcome }) => outcome),
    ['finished', 'finished']
  );
  assert.ok(!service.state.state.has('lastFloorAlertAt'));
  assert.deepStrictEqual(service.important(), []);
  assert.strictEqual(service.health().status, 200);
  await service.runTo(service.now() + MINUTE);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// The heartbeat failing only warns, and the cycle goes on. A read of the floors that fails with a
// database error fails the cycle, as any database error does, with no step run without knowing, and
// the next cycle starts as usual. Its reason says it was the floors that could not be read. It
// leaves the health check as the last check that worked found it: a service below its floor stays
// unhealthy, saying what its image lacks, until a check finds the floor lowered.
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '600' },
    floorRows: floorRow('game-rule')
  });
  service.floors.errors.heartbeat = new Error('Connection lost');
  const running = service.start(floorSteps(service));
  await service.runUntil(() => service.records().length === 1, 'the first cycle');
  assert.strictEqual(service.records()[0].outcome, 'belowFloor');
  assert.deepStrictEqual(stepsRun(service), ['importBans', 'exportExportBans']);
  assert.ok(
    service
      .printed()
      .includes("Warning: could not write the importer's heartbeat: Error: Connection lost")
  );
  assert.deepStrictEqual(service.important(), [LACKS_GAME_RULE]);
  delete service.floors.errors.heartbeat;
  assert.ok(!service.floors.rows.has('features:importer'));
  const belowFloor = { missing: ['game-rule'], unreadable: false };
  let health = service.health();
  assert.strictEqual(health.status, 503);
  assert.deepStrictEqual(health.belowFloor, belowFloor);

  service.floors.errors['read floors'] = new Error('Connection lost');
  await service.runUntil(() => service.records().length === 2, 'the second cycle');
  const failed = service.records()[1];
  assert.strictEqual(failed.outcome, 'failed');
  assert.strictEqual(failed.exitCode, 1);
  assert.strictEqual(failed.reason, "Error: Could not read the importer's floors: Connection lost");
  assert.deepStrictEqual(stepsRun(service), ['importBans', 'exportExportBans']);
  assert.ok(
    service
      .important()
      .includes(
        "The CBL update cycle 2 failed: Error: Could not read the importer's floors: Connection lost"
      )
  );
  assert.ok(service.floors.rows.has('features:importer'));
  health = service.health();
  assert.strictEqual(health.status, 503);
  assert.strictEqual(health.reason, 'its image is below its floor, as it lacks game-rule');
  assert.deepStrictEqual(health.belowFloor, belowFloor);
  assert.strictEqual(health.lastCycle.outcome, 'failed');

  delete service.floors.errors['read floors'];
  service.floors.rows.set('floors', { importer: [], raised: [] });
  await service.runUntil(() => service.records().length === 3, 'the third cycle');
  assert.strictEqual(service.records()[2].outcome, 'finished');
  assert.strictEqual(service.health().status, 200);
  assert.deepStrictEqual(service.process.exits, []);
  await service.runTo(service.now() + MINUTE);
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
}

// A step whose needs is not one feature that the importer knows could not be skipped when it must
// be, so the service fails as its first cycle begins, before any step, saying why, and exits 1.
{
  const service = await loadLoop({ env: { IMPORTER_CYCLE_SECONDS: '600' }, floorRows: {} });
  const later = { ...step('later', async () => service.events.push('later')), needs: 'game_rule' };
  const running = service.start([...floorSteps(service), later]);
  assert.strictEqual(await service.finish(running), 1);
  assert.deepStrictEqual(stepsRun(service), []);
  assert.ok(!service.events.includes('later'));
  assert.deepStrictEqual(service.floors.sent, []);
  assert.ok(
    service
      .important()
      .includes(
        'The importer service failed: Error: The step later needs "game_rule", which is not one feature that the importer knows, so it could not tell when to skip the step, and runs no step.'
      )
  );
}

// Once it is stopping, that is what the health check says first, also below its floor.
{
  const service = await loadLoop({
    env: { IMPORTER_CYCLE_SECONDS: '600' },
    floorRows: floorRow('game-rule')
  });
  const gate = deferred();
  const running = service.start(floorSteps(service, { exportExportBans: () => gate.promise }));
  await service.runUntil(() => stepsRun(service).includes('exportExportBans'), 'the export push');
  await service.runTo(service.now() + 5 * SECOND);
  assert.strictEqual(
    service.health().reason,
    'its image is below its floor, as it lacks game-rule'
  );
  gate.resolve();
  service.process.emit('SIGTERM', 'SIGTERM');
  assert.strictEqual(await service.finish(running), 0);
  assert.strictEqual(service.records()[0].outcome, 'belowFloor');
  const health = service.health();
  assert.strictEqual(health.reason, 'the importer service is stopping');
  assert.deepStrictEqual(health.belowFloor, { missing: ['game-rule'], unreadable: false });
}

console.log(
  'Importer service checks passed: cycle timing, overruns, the time limit and its hard exit, signals and the 55 s stop limit, the stop deadline, its end and its record, the statements stopped before the locks are freed, a second signal, a lost lock, the run lock held only during cycles, the database, the service lock and the run lock waited for, health, the stale alert of failed cycles, and none while the export push gets through a backlog, each Discord mode, the status message kept across restarts and saved once posted again, the status message kept at the bottom of the log channel, after its own embeds and summaries, the lines of the web server and the bot, and a restart, its old copies deleted, also after a failed delete, the setting off, and its end only editing it, the hourly summary, nothing growing per cycle, and the floors: the heartbeat of each cycle, cycles below them, the alert across cycles and processes, also again once a cycle found the image at its floor, health, also after a failed read, a step that names no known feature, and a dry run.'
);
