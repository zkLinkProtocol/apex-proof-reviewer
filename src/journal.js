"use strict";
const fs = require("node:fs"),
  path = require("node:path"),
  e = require("ethers");
const assert = require("node:assert/strict");
// Single signer instance. Each reservation is durable before publishing its reply.
class FileJournal {
  constructor(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = fs.lstatSync(dir);
    assert(
      info.isDirectory() && (info.mode & 0o077) === 0 && info.uid === process.getuid(),
      "private state directory required"
    );
    this.dir = dir;
  }
  file(k) {
    return path.join(this.dir, e.id(k) + ".json");
  }
  get(k) {
    try {
      return JSON.parse(fs.readFileSync(this.file(k), "utf8"));
    } catch (err) {
      if (err.code === "ENOENT") return undefined;
      throw err;
    }
  }
  reserve(k, v, now) {
    const old = this.get(k);
    if (old && old.deadline > now) {
      assert.equal(old.reply.digest, v.reply.digest, "conflicting approval");
      return old;
    }
    this.put(k, v);
    return v;
  }
  put(k, v) {
    const f = this.file(k);
    const temp = f + "." + e.hexlify(e.randomBytes(12)) + ".pending";
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(v));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, f);
    const dir = fs.openSync(this.dir, "r");
    try {
      fs.fsyncSync(dir);
    } finally {
      fs.closeSync(dir);
    }
    return v;
  }
}
module.exports = { FileJournal };
