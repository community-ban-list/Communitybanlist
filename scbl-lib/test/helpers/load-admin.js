import assert from 'assert';
import { readFile } from 'fs/promises';
import vm from 'vm';

// Shared by the tests of scbl-lib's admin operations and of the Discord bot's commands, which use
// them. It is in a helpers folder, so it is not run as a test itself.

const ROOT = new URL('../../', import.meta.url);
const { exports: subpaths } = JSON.parse(await readFile(new URL('package.json', ROOT), 'utf8'));

// The name other packages import each of scbl-lib's files by, e.g. scbl-lib/db for db/index.js.
const names = new Map(
  Object.entries(subpaths).map(([subpath, file]) => [
    new URL(file, ROOT).href,
    `scbl-lib/${subpath.slice(2)}`
  ])
);

// Load the real scbl-lib/admin, whose own files are the real ones too, with stand-ins for the
// packages and the rest of scbl-lib, by the names other packages import them by, e.g. axios and
// scbl-lib/db, as a test of a service gives them for its own imports. It fails on an import that
// has none. The modules run in the context given, or else in the test's own. Resolves with the
// module, for a test to link others to, whose namespace has its exports.
export default async function loadAdmin(stubs, context) {
  const loaded = new Map();
  const moduleAt = (url) => {
    if (!loaded.has(url))
      loaded.set(
        url,
        readFile(new URL(url), 'utf8').then(
          (source) => new vm.SourceTextModule(source, { context, identifier: url })
        )
      );
    return loaded.get(url);
  };
  const admin = await moduleAt(new URL(subpaths['./admin'], ROOT).href);
  await admin.link((specifier, referencingModule) => {
    const local = specifier.startsWith('.');
    const url = local ? new URL(specifier, referencingModule.identifier).href : null;
    if (url?.startsWith(new URL('admin/', ROOT).href)) return moduleAt(url);

    const name = local ? names.get(url) : specifier;
    const exports = stubs[name];
    assert.ok(exports, `Unexpected dependency of scbl-lib/admin: ${name ?? specifier}`);
    return new vm.SyntheticModule(
      Object.keys(exports),
      function () {
        for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
      },
      { context }
    );
  });
  await admin.evaluate();
  return admin;
}
