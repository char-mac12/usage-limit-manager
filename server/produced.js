import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// What a session produced: the pull requests it opened (`gh pr create`) and
// merged (`gh pr merge`), read from its own Claude Code transcripts, sub-agents
// included. Agent Wrangler only records a PR on a session when its PR hook
// catches one, so its links alone miss most of them.
//
// Transcripts can run to hundreds of megabytes, so each file is read once and
// then only from where the last read stopped, and a line is parsed only when it
// could hold a PR command or its result.

const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;
const MAX_PENDING = 500;
// A real invocation, not the phrase quoted inside another command (a script
// that greps transcripts for "gh pr create" mustn't count as opening PRs).
const CREATE = /(?:^|[\s;&|()])gh\s+pr\s+create(?=\s|$)/m;
const MERGE = /(?:^|[\s;&|()])gh\s+pr\s+merge\s+(?:(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+)|#?(\d+))/gm;
// `gh pr create` prints the new PR's URL and little else.
const MAX_RESULT_CHARS = 4000;

// Claude Code's project folder for a working directory: every character that
// isn't a letter or digit becomes '-'.
export function projectDir(cwd, { env = process.env, home = os.homedir() } = {}) {
  const base = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  return path.join(base, 'projects', String(cwd).replace(/[^a-zA-Z0-9]/g, '-'));
}

// The folder's transcripts: top-level *.jsonl, plus every *.jsonl under each
// conversation's subagents/ folder.
export function transcriptFiles(dir) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.isFile() && e.name.endsWith('.jsonl')) out.push(path.join(dir, e.name));
    else if (e.isDirectory()) walk(path.join(dir, e.name, 'subagents'), out, 0);
  }
  return out;
}

function walk(dir, out, depth) {
  if (depth > 3) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
    else if (e.isDirectory()) walk(p, out, depth + 1);
  }
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (typeof c === 'string' ? c : c?.text || '')).join('\n');
  return '';
}

// Fold one transcript line into a file's running result.
export function scanLine(line, acc) {
  const maybeUse = line.includes('gh pr create') || line.includes('gh pr merge');
  const maybeResult = line.includes('tool_result') && acc.pending.size > 0;
  if (!maybeUse && !maybeResult) return;
  let o;
  try { o = JSON.parse(line); } catch { return; }
  const content = o?.message?.content;
  if (!Array.isArray(content)) return;
  for (const b of content) {
    if (b?.type === 'tool_use' && b.name === 'Bash') {
      const cmd = String(b.input?.command || '');
      if (CREATE.test(cmd)) acc.pending.set(b.id, 'create');
      for (const m of cmd.matchAll(MERGE)) acc.mergeRefs.add(m[1] || m[2]);
      if (acc.pending.size > MAX_PENDING) acc.pending.delete(acc.pending.keys().next().value);
    } else if (b?.type === 'tool_result' && acc.pending.get(b.tool_use_id) === 'create') {
      acc.pending.delete(b.tool_use_id);
      if (b.is_error) continue;
      const text = textOf(b.content);
      if (text.length > MAX_RESULT_CHARS) continue;
      for (const url of text.match(PR_URL) || []) acc.created.add(url);
    }
  }
}

function emptyAcc() {
  return { offset: 0, rest: '', pending: new Map(), created: new Set(), mergeRefs: new Set(), size: 0 };
}

// Read whatever was appended to a file since last time.
async function advance(file, acc) {
  let stat;
  try { stat = await fs.promises.stat(file); } catch { return acc; }
  if (stat.size < acc.offset) Object.assign(acc, emptyAcc()); // rewritten: start again
  if (stat.size === acc.offset) return acc;
  const fh = await fs.promises.open(file, 'r');
  try {
    const CHUNK = 4 * 1024 * 1024;
    const buf = Buffer.alloc(CHUNK);
    while (acc.offset < stat.size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, stat.size - acc.offset), acc.offset);
      if (!bytesRead) break;
      acc.offset += bytesRead;
      const text = acc.rest + buf.toString('utf8', 0, bytesRead);
      const lines = text.split('\n');
      acc.rest = lines.pop();
      for (const line of lines) scanLine(line, acc);
      // Let the server breathe between chunks of a big first read.
      await new Promise((r) => setImmediate(r));
    }
  } finally {
    await fh.close();
  }
  acc.size = stat.size;
  return acc;
}

export function createProducedScanner() {
  const files = new Map();
  return {
    // { created: [url], mergeRefs: [url or number] } for one working directory.
    async scan(cwd) {
      const created = new Set();
      const mergeRefs = new Set();
      for (const file of transcriptFiles(projectDir(cwd))) {
        if (!files.has(file)) files.set(file, emptyAcc());
        const acc = await advance(file, files.get(file));
        for (const u of acc.created) created.add(u);
        for (const r of acc.mergeRefs) mergeRefs.add(r);
      }
      return { created: [...created], mergeRefs: [...mergeRefs] };
    },
  };
}

// Combine what the transcript says with the PR states Agent Wrangler observed.
// A PR counts as merged when its observed state says so, or when the session
// ran `gh pr merge` on it.
export function summarizeProduced({ created, mergeRefs }, observe = () => null) {
  const refs = new Set(mergeRefs.map(String));
  const prs = created.map((url) => {
    const obs = observe(url);
    const number = Number(url.split('/').pop());
    const merged = obs?.state === 'merged' || refs.has(url) || refs.has(String(number));
    const state = merged ? 'merged' : (obs?.state || 'open');
    return { url, number, state, title: obs?.title || null, repo: url.split('/').slice(3, 5).join('/') };
  });
  const count = (s) => prs.filter((p) => p.state === s).length;
  prs.sort((a, b) => b.number - a.number);
  return { total: prs.length, merged: count('merged'), open: count('open'), closed: count('closed'), latest: prs[0] || null, repos: [...new Set(prs.map((p) => p.repo))] };
}
