// Patch the packed app without changing which native modules remain unpacked.
// Preserve the other file payloads and refresh the changed files' ASAR integrity.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const [archive, ldd, shim, storeDir] = process.argv.slice(2);
if (!archive || !ldd || !fs.existsSync(ldd))
  throw Error("Archive and existing ldd path required");
if (!shim || !fs.existsSync(shim) || !storeDir)
  throw Error("Writable copies shim and store directory required");
const original = fs.readFileSync(archive);
const index = JSON.parse(original.subarray(16, 16 + original.readUInt32LE(12)));
const dataStart = 8 + original.readUInt32LE(4);
const entries = [];
function walk(tree, prefix = "") {
  for (const [name, entry] of Object.entries(tree.files ?? {})) {
    const nameWithPath = prefix + name;
    if (entry.files) walk(entry, nameWithPath + "/");
    else if (entry.offset !== undefined)
      entries.push({ name: nameWithPath, entry, offset: Number(entry.offset) });
  }
}
walk(index);
entries.sort((a, b) => a.offset - b.offset);
const find = (name) => {
  const hit = entries.find((x) => x.name === name);
  if (!hit) throw Error("Expected packed file missing: " + name);
  return hit;
};
const read = (item) =>
  original.subarray(
    dataStart + item.offset,
    dataStart + item.offset + item.entry.size,
  );
const sha256 = (bytes) =>
  crypto.createHash("sha256").update(bytes).digest("hex");
const integrity = (bytes, blockSize) => {
  const blocks = [];
  for (let i = 0; i < bytes.length; i += blockSize)
    blocks.push(sha256(bytes.subarray(i, i + blockSize)));
  return { algorithm: "SHA256", hash: sha256(bytes), blockSize, blocks };
};

// Avoid detect-libc's process.report fallback, which crashes Electron's
// repository watcher on NixOS when /usr/bin/ldd does not exist.
const detectLibc = "node_modules/@parcel/watcher/node_modules/detect-libc/lib/";
const filesystem = find(detectLibc + "filesystem.js");
const before = read(filesystem).toString();
const needle = "'/usr/bin/ldd'";
if (before.split(needle).length !== 2)
  throw Error("Expected exactly one standard ldd path");
filesystem.patched = Buffer.from(before.replace(needle, JSON.stringify(ldd)));

// Load the writable copies shim ahead of the app's own entry point. The entry
// point itself stays byte-identical, which keeps its code cache valid.
const manifest = find("package.json");
const pkg = JSON.parse(read(manifest).toString());
const main = path.posix.normalize(pkg.main);
find(main);
const shimSource = fs.readFileSync(shim, "utf8");
const storeDirPlaceholder = '"@storeDir@"';
if (shimSource.split(storeDirPlaceholder).length !== 2)
  throw Error("Expected exactly one store directory placeholder");
const shimFor = (dir) =>
  shimSource.replace(storeDirPlaceholder, JSON.stringify(dir));
const shimDir = path.posix.dirname(main);
const shimBase = "nixos-writable-store-copies.js";
const shimEntry = {};
let shimParent = index;
if (shimDir !== ".")
  for (const part of shimDir.split("/")) shimParent = shimParent.files[part];
if (shimParent.files[shimBase]) throw Error("Shim name already taken");
shimParent.files[shimBase] = shimEntry;
entries.push({
  name: path.posix.join(shimDir, shimBase),
  entry: shimEntry,
  patched: Buffer.from(
    shimFor(storeDir) +
      `\nmodule.exports = require(${JSON.stringify("./" + path.posix.basename(main))});\n`,
  ),
});
pkg.main = path.posix.join(shimDir, shimBase);
manifest.patched = Buffer.from(JSON.stringify(pkg, null, 2) + "\n");

let offset = 0;
for (const item of entries) {
  item.bytes = item.patched ?? read(item);
  item.entry.offset = String(offset);
  item.entry.size = item.bytes.length;
  offset += item.bytes.length;
  if (item.patched && (item.entry.integrity || item.entry === shimEntry))
    item.entry.integrity = integrity(
      item.patched,
      item.entry.integrity?.blockSize ?? 4 * 1024 * 1024,
    );
}
const json = Buffer.from(JSON.stringify(index));
const header = Buffer.alloc(8 + Math.ceil(json.length / 4) * 4);
header.writeUInt32LE(header.length - 4, 0);
header.writeUInt32LE(json.length, 4);
json.copy(header, 8);
const size = Buffer.alloc(8);
size.writeUInt32LE(4, 0);
size.writeUInt32LE(header.length, 4);
const tmp = archive + ".patched";
const out = fs.openSync(tmp, "w", fs.statSync(archive).mode);
fs.writeSync(out, size);
fs.writeSync(out, header);
for (const item of entries) fs.writeSync(out, item.bytes);
fs.closeSync(out);
fs.renameSync(tmp, archive);
const verify = fs.readFileSync(archive);
const start = 8 + verify.readUInt32LE(4);
for (const item of entries) {
  const bytes = verify.subarray(
    start + Number(item.entry.offset),
    start + Number(item.entry.offset) + item.entry.size,
  );
  if (!bytes.equals(item.bytes))
    throw Error("Repacked file differs: " + item.name);
}

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), "chatgpt-asar-test-"));
for (const item of entries.filter((x) => x.name.startsWith(detectLibc)))
  fs.writeFileSync(path.join(testDir, path.basename(item.name)), item.bytes);
// This must detect glibc without calling the API that crashes in Electron's worker.
const saved = process.report.getReport;
process.report.getReport = () => {
  throw Error("Unexpected report fallback");
};
const family = require(path.join(testDir, "detect-libc.js")).familySync();
process.report.getReport = saved;
if (family !== "glibc") throw Error("Unexpected libc family " + family);

// Replay what the app does with a bundled plugin: copy it out of a read-only
// store, rewrite a file in the copy, copy over it again, and remove it.
async function testWritableCopies() {
  const store = path.join(testDir, "store");
  const plugin = path.join(store, "plugin");
  const outside = path.join(testDir, "outside");
  fs.mkdirSync(path.join(plugin, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(plugin, ".mcp.json"), "{}");
  fs.writeFileSync(path.join(plugin, "scripts", "launch"), "", { mode: 0o755 });
  fs.writeFileSync(outside, "");
  fs.chmodSync(path.join(plugin, ".mcp.json"), 0o444);
  fs.chmodSync(path.join(plugin, "scripts", "launch"), 0o555);
  fs.chmodSync(path.join(plugin, "scripts"), 0o555);
  fs.chmodSync(plugin, 0o555);
  fs.chmodSync(outside, 0o444);
  const mode = (file) => fs.statSync(file).mode & 0o777;

  const loaded = path.join(testDir, "shim.cjs");
  fs.writeFileSync(loaded, shimFor(store));
  require(loaded);

  const copy = path.join(testDir, "profile", "plugin");
  fs.mkdirSync(path.dirname(copy));
  for (let round = 0; round < 2; round++) {
    await fs.promises.cp(plugin, copy, { recursive: true });
    fs.writeFileSync(path.join(copy, ".mcp.json"), '{"round":' + round + "}");
  }
  if (mode(copy) !== 0o755 || mode(path.join(copy, "scripts", "launch")) !== 0o755)
    throw Error("Copied plugin is not owner-writable");
  fs.cpSync(plugin, copy, { recursive: true });
  await new Promise((resolve, reject) =>
    fs.cp(plugin, copy, { recursive: true }, (error) =>
      error ? reject(error) : resolve(),
    ),
  );
  fs.rmSync(copy, { recursive: true });

  const file = path.join(testDir, "profile", "launch");
  for (let round = 0; round < 2; round++) {
    await fs.promises.copyFile(path.join(plugin, "scripts", "launch"), file);
    fs.copyFileSync(path.join(plugin, "scripts", "launch"), file);
  }
  if (mode(file) !== 0o755) throw Error("Copied file is not owner-writable");

  // Copies that do not come from the store keep Node's behaviour.
  const untouched = path.join(testDir, "profile", "outside");
  await fs.promises.copyFile(outside, untouched);
  if (mode(untouched) !== 0o444)
    throw Error("Copy from outside the store changed mode");

  fs.chmodSync(plugin, 0o755);
  fs.chmodSync(path.join(plugin, "scripts"), 0o755);
}

testWritableCopies().then(() => {
  fs.rmSync(testDir, { recursive: true });
  console.log(
    JSON.stringify({
      patched: entries.filter((x) => x.patched).map((x) => x.name),
      ldd,
      family,
      main: pkg.main,
      verifiedArchiveEntries: entries.length,
    }),
  );
});
