import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeState } from './tracker.js';

// The extension's one file: samples, the open windows' attribution and history.
// The wrangler hands a store factory no data dir, so this resolves the same one
// the wrangler uses (AW_DATA_DIR, else ~/.agent-wrangler). A dev instance sets
// AW_DATA_DIR, so its figures stay out of the live board's file.
export function defaultFile() {
  const dataDir = process.env.AW_DATA_DIR || path.join(os.homedir(), '.agent-wrangler');
  return path.join(dataDir, 'usage-limit-manager.json');
}

export class UsageStore {
  constructor({ file = defaultFile() } = {}) {
    this.file = file;
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { /* missing or unreadable: start empty */ }
    this.state = normalizeState(raw);
  }

  // Whole-file atomic replace. Written once per fetch (every couple of minutes).
  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state));
      fs.renameSync(tmp, this.file);
      return true;
    } catch {
      return false;
    }
  }
}
