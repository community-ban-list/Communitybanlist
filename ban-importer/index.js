import { recordLogMessages } from 'scbl-lib/db';
import { describeError, stackTrace } from 'scbl-lib/utils';

import Core from './src/core.js';

import BanImporter from './src/ban-importer.js';
import ExportBanManager from './src/export-ban-manager.js';
import { expireBans } from './src/expiry.js';
import runLoop, { readMode } from './src/loop.js';
import { checkReputationPoints } from './src/reputation-check.js';
import run, { EXIT_CODES, leftWaiting } from './src/run.js';
import { updateSteamUserInfo } from './src/steam-profiles.js';

Error.stackTraceLimit = 255;

const TASKS_TO_COMPLETE = {
  IMPORT_BANS: true,
  EXPIRE_BANS: true,
  CHECK_REPUTATION_POINTS: true,
  UPDATE_STEAM_USER_INFO: true, // TODO: This is causing random hangs; Try ading more debug code until we can find out what causes it.
  UPDATE_REPUTATION_POINTS: true,
  UPDATE_REPUTATION_RANK: true,
  UPDATE_EXPORT_BANS: true,
  EXPORT_EXPORT_BANS: true
};

// A promise that fails with nothing to handle it must not stop the run part-way, but the run is
// then reported as failed. Only the error's name, message and where it was thrown are printed, as
// errors from API clients also hold their keys.
process.on('unhandledRejection', (reason) => {
  console.error(`Unhandled promise rejection: ${describeError(reason)}${stackTrace(reason)}`);
  process.exitCode = EXIT_CODES.FAILED;
});

// The newest message the importer posts to the log channel is kept in the database, as the web
// server's and the bot's are, so the importer service, also the next process after this one, can
// tell whether its status message is still below every other (see src/loop.js).
recordLogMessages('importer');

const banImporter = new BanImporter();

// A step that counts what it does as it goes, in an object it is given, which the run record keeps,
// also when the step fails or stops part-way. It is also given the run's settings.
function counted(name, work) {
  let counts;
  return { name, run: (settings) => work((counts = {}), settings), counts: () => counts };
}

// The run's steps, in order, each named for the run record, which also keeps the counts a step
// gives. A run that is asked to stop does so between them. A dry run (IMPORTER_DRY_RUN) only
// imports, writing nothing, as every other step writes. Bans whose expiry has passed are marked
// expired after the import, which marks those it fetches, and before the steps that recalculate
// players from whether their bans have expired. The reputation check, when it is due, comes right
// after, so a ban that has just expired is not taken for a removed one, and queues the players
// whose points do not match their bans for the steps that recalculate them in the same run. It
// tells when it is due from when the run started and how often runs start. The import works out
// when each list's next full read is due, and the Steam step how many profiles to refresh, from how
// often runs start: the import from how often cycles start in loop mode (cycleSeconds), as the
// run's settings give it. A step that must not run on an image without some feature, as it would
// get the data wrong, names the feature (needs), and is skipped while the importer's floor names it
// and this image lacks it (see RunState in run.js). The export recalculation and the export push
// are the only steps that write export bans or send them: the others only queue players for them.
// The export push comes last, as a run that is stopped while it gets through a backlog of export
// bans counts as a success, having done everything else (see succeeded in run-record.js).
const steps = [];
const writes = !banImporter.dryRun;
if (TASKS_TO_COMPLETE.IMPORT_BANS)
  steps.push({
    name: 'importBans',
    run: (settings) => banImporter.importBans(settings),
    counts: () => banImporter.report(),
    needs: 'eos-import'
  });
if (TASKS_TO_COMPLETE.EXPIRE_BANS && writes)
  steps.push(counted('expireBans', (counts) => expireBans(counts)));
if (TASKS_TO_COMPLETE.CHECK_REPUTATION_POINTS && writes)
  steps.push(
    counted('checkReputationPoints', (counts, { cadenceSeconds, startedAt } = {}) =>
      checkReputationPoints(counts, { cadenceSeconds, startedAt })
    )
  );
if (TASKS_TO_COMPLETE.UPDATE_STEAM_USER_INFO && writes)
  steps.push(
    counted('updateSteamUserInfo', (counts, { cadenceSeconds } = {}) =>
      updateSteamUserInfo(counts, { cadenceSeconds })
    )
  );
if (TASKS_TO_COMPLETE.UPDATE_REPUTATION_POINTS && writes)
  steps.push(
    { name: 'clearOrphanedUsers', run: () => Core.clearOrphanedUsers() },
    { name: 'updateReputationPoints', run: (settings) => Core.updateReputationPoints(settings) }
  );
if (TASKS_TO_COMPLETE.UPDATE_REPUTATION_RANK && writes)
  steps.push({ name: 'updateReputationRank', run: () => Core.updateReputationRank() });
if (TASKS_TO_COMPLETE.UPDATE_EXPORT_BANS && writes)
  steps.push({
    ...counted('updateExportBans', (counts, settings) =>
      ExportBanManager.updateExportBans(counts, settings)
    ),
    needs: 'game-rule'
  });
if (TASKS_TO_COMPLETE.EXPORT_EXPORT_BANS && writes)
  steps.push({
    ...counted('exportExportBans', (counts, { startedAt } = {}) =>
      Core.exportExportBans(counts, { startedAt })
    ),
    needs: 'native-false'
  });

// Set once the run has ended, as the importer exits with the run's code.
let ended = false;
// Set once the run is being ended as left waiting.
let leaving = false;

// Node exits by itself, with code 0, once nothing is left to wait for. Before the run has ended,
// that means the run was left waiting for something that can never happen, such as an answer on a
// connection that is gone, so the run failed. It is ended as failed, with its JSON line and its
// record, and the importer exits 1. Should that be left waiting too, Node exits 1 by itself.
process.on('beforeExit', () => {
  if (ended || leaving) return;
  leaving = true;
  process.exitCode = EXIT_CODES.FAILED;
  leftWaiting()
    .catch((err) => {
      console.error(`The CBL update run failed: ${describeError(err)}${stackTrace(err)}`);
      return EXIT_CODES.FAILED;
    })
    .then((exitCode) => process.exit(exitCode));
});

// IMPORTER_MODE=once, the default, runs the steps once and exits with the run's code: 0 finished, 1
// failed, 3 stopped part-way by a signal or the time limit, 4 finished below its floor, or 75
// skipped as another run is active. A run that finished, also below its floor, exits 1 after an
// unhandled rejection, as the run's own exit code and record already say. IMPORTER_MODE=loop runs
// them as the importer service, a cycle at a time, until it is stopped, and exits with the
// service's code (see loop.js). Any other value starts nothing. A dry run does not check the
// floors, as its one step writes nothing, and a newer image's dry run must not claim features that
// the service lacks.
const mode = readMode(process.env.IMPORTER_MODE);
if (mode.error) {
  console.error(mode.error);
  ended = true;
  process.exit(EXIT_CODES.FAILED);
} else {
  (mode.loop ? runLoop : run)(steps, { checkFloors: writes })
    .catch((err) => {
      console.error(`The CBL update run failed: ${describeError(err)}${stackTrace(err)}`);
      return EXIT_CODES.FAILED;
    })
    .then((exitCode) => {
      ended = true;
      process.exit(
        (exitCode === EXIT_CODES.BELOW_FLOOR && process.exitCode) || exitCode || process.exitCode
      );
    });
}
