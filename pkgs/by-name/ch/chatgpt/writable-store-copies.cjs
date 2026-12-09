// Node's fs.cp and fs.copyFile give the destination the source's mode. The app
// copies bundled resources (plugins, marketplaces) into the user's profile and
// later rewrites, replaces, or deletes those copies. Everything in the Nix
// store is read-only, so on NixOS the copies are read-only too and every later
// update fails with EACCES. Give the owner write access to anything copied out
// of the store, which is what the copies have on other distributions.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { fileURLToPath } = require("node:url");

const storeDir = "@storeDir@";

const toPath = (p) => (p instanceof URL ? fileURLToPath(p) : String(p));

function isInStore(src) {
  let resolved = path.resolve(toPath(src));
  try {
    resolved = fs.realpathSync(resolved);
  } catch {}
  return resolved.startsWith(storeDir + path.sep);
}

// Best effort: a path that vanished or is not ours is left for the caller's
// own error handling.
function makeWritableSync(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) return;
    if (!(stat.mode & 0o200)) fs.chmodSync(target, (stat.mode & 0o7777) | 0o200);
  } catch {
    return;
  }
  if (!stat.isDirectory()) return;
  let names = [];
  try {
    names = fs.readdirSync(target);
  } catch {}
  for (const name of names) makeWritableSync(path.join(target, name));
}

async function makeWritable(target) {
  let stat;
  try {
    stat = await fs.promises.lstat(target);
    if (stat.isSymbolicLink()) return;
    if (!(stat.mode & 0o200))
      await fs.promises.chmod(target, (stat.mode & 0o7777) | 0o200);
  } catch {
    return;
  }
  if (!stat.isDirectory()) return;
  let names = [];
  try {
    names = await fs.promises.readdir(target);
  } catch {}
  await Promise.all(names.map((name) => makeWritable(path.join(target, name))));
}

// Keep extras such as util.promisify.custom that the runtime hangs on these.
const replace = (object, name, wrapper) => {
  const { length, name: _, prototype, ...extras } =
    Object.getOwnPropertyDescriptors(object[name]);
  object[name] = Object.defineProperties(wrapper, extras);
};

// The destination is also fixed up before copying, so read-only copies left
// behind by earlier versions of this package can be overwritten, and after a
// failed copy, so the app can clean up what it had copied so far.
for (const name of ["cp", "copyFile"]) {
  const promised = fs.promises[name];
  replace(fs.promises, name, async function (src, dest, ...rest) {
    if (!isInStore(src)) return promised.call(this, src, dest, ...rest);
    const target = toPath(dest);
    await makeWritable(target);
    try {
      return await promised.call(this, src, dest, ...rest);
    } finally {
      await makeWritable(target);
    }
  });

  const sync = fs[name + "Sync"];
  replace(fs, name + "Sync", function (src, dest, ...rest) {
    if (!isInStore(src)) return sync.call(this, src, dest, ...rest);
    const target = toPath(dest);
    makeWritableSync(target);
    try {
      return sync.call(this, src, dest, ...rest);
    } finally {
      makeWritableSync(target);
    }
  });

  const callback = fs[name];
  replace(fs, name, function (src, dest, ...rest) {
    const done = rest[rest.length - 1];
    if (typeof done !== "function" || !isInStore(src))
      return callback.call(this, src, dest, ...rest);
    const target = toPath(dest);
    makeWritable(target).then(() =>
      callback.call(this, src, dest, ...rest.slice(0, -1), (...result) =>
        makeWritable(target).then(() => done(...result)),
      ),
    );
  });
}

// Make ES module imports of the fs builtins see the wrappers as well.
require("node:module").syncBuiltinESMExports();
