import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectDir, transcriptFiles, createProducedScanner, summarizeProduced } from './produced.js';

const use = (id, command) => JSON.stringify({ message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
const result = (id, text, isError = false) => JSON.stringify({ message: { content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }] } });

test('projectDir mirrors Claude Code\'s folder naming', () => {
  assert.equal(
    projectDir('/Users/me/.agent-wrangler/sessions/1', { env: {}, home: '/h' }),
    '/h/.claude/projects/-Users-me--agent-wrangler-sessions-1',
  );
});

test('the scanner finds created and merged PRs, sub-agents included, and reads only new bytes', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ulm-'));
  const cwd = '/work/repo';
  const dir = path.join(home, 'projects', '-work-repo');
  fs.mkdirSync(path.join(dir, 'conv1', 'subagents'), { recursive: true });
  const main = path.join(dir, 'conv1.jsonl');
  fs.writeFileSync(main, [
    use('a', 'gh pr create --title x'),
    result('a', 'https://github.com/me/repo/pull/7\n'),
    use('b', 'gh pr view 3'), // mentions don't count
    result('b', 'https://github.com/me/repo/pull/3'),
    use('c', 'gh pr create --title broken'),
    result('c', 'https://github.com/me/repo/pull/99', true), // failed: ignored
    use('d', 'cd repo && gh pr merge 7 --squash'),
    use('g', "python3 -c \"if 'gh pr create' in cmd: print(urls)\""), // quoted phrase: not a PR
    result('g', 'https://github.com/me/repo/pull/50'),
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'conv1', 'subagents', 'agent-1.jsonl'), [use('e', 'gh pr create'), result('e', [{ type: 'text', text: 'https://github.com/me/repo/pull/8' }]), ''].join('\n'));
  assert.equal(transcriptFiles(dir).length, 2);

  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  try {
    const scanner = createProducedScanner();
    let found = await scanner.scan(cwd);
    assert.deepEqual(found.created.sort(), ['https://github.com/me/repo/pull/7', 'https://github.com/me/repo/pull/8']);
    const sum = summarizeProduced(found, (url) => (url.endsWith('/8') ? { state: 'open', title: 'Eight' } : null));
    assert.equal(sum.total, 2);
    assert.equal(sum.merged, 1);
    assert.equal(sum.open, 1);
    assert.equal(sum.latest.number, 8);
    assert.deepEqual(sum.repos, ['me/repo']);

    // Appended lines are picked up, including a result split from its use.
    fs.appendFileSync(main, `${use('f', 'gh pr create')}\n`);
    found = await scanner.scan(cwd);
    assert.equal(found.created.length, 2);
    fs.appendFileSync(main, `${result('f', 'https://github.com/me/repo/pull/9')}\n`);
    found = await scanner.scan(cwd);
    assert.equal(found.created.length, 3);
  } finally {
    if (prev == null) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('summarizeProduced with nothing', () => {
  assert.deepEqual(summarizeProduced({ created: [], mergeRefs: [] }), { total: 0, merged: 0, open: 0, closed: 0, latest: null, repos: [] });
});
