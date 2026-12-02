// Durable JSON state for a party: atomic replace, fsync of the file and its directory, and the previous version kept as
// `<name>.bak`. A swap journal is write-ahead, so a lost write could hide an intent (and a repeated funding would pay
// twice): a record that cannot be read is never silently replaced by an older one. `read` then throws
// `StateCorruptError`, naming the backup, and the party stops until an operator decides.
import fs from 'node:fs';
import path from 'node:path';

export class StateCorruptError extends Error {
  constructor(file, cause, backup) {
    super(`${file} is unreadable (${cause}); the previous version is ${backup ?? 'missing'}. Not acting on it: inspect and restore by hand.`);
    this.file = file;
    this.backup = backup;
  }
}

export function createStore(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const full = (name) => path.join(dir, name);
  const fsyncDir = () => {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  };
  return {
    dir,
    path: full,
    exists: (name) => fs.existsSync(full(name)),
    /** The value, `dflt` when the file was never written, or StateCorruptError when it exists and cannot be parsed. */
    read(name, dflt) {
      const file = full(name);
      if (!fs.existsSync(file)) return dflt;
      const text = fs.readFileSync(file, 'utf8');
      try {
        return JSON.parse(text);
      } catch (e) {
        throw new StateCorruptError(file, e.message, fs.existsSync(`${file}.bak`) ? `${file}.bak` : undefined);
      }
    },
    write(name, value) {
      const file = full(name);
      const tmp = `${file}.tmp`;
      const text = JSON.stringify(value, (_, x) => (typeof x === 'bigint' ? x.toString() : x), 2);
      const fd = fs.openSync(tmp, 'w', 0o600);
      try {
        fs.writeSync(fd, text);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
      fs.renameSync(tmp, file);
      fsyncDir();
    },
  };
}
