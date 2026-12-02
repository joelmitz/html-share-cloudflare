import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  classifyUpstreamChange,
  extractSeenSha,
  formatNotificationBody,
  INITIAL_UPSTREAM_SHA,
  resolveWatchState,
  UPSTREAM_WATCH_TITLE,
} from '../scripts/check-upstream.mjs';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

test('extractSeenSha returns the latest upstream-seen marker SHA', () => {
  const sha1 = '1111111111111111111111111111111111111111';
  const sha2 = '2222222222222222222222222222222222222222';
  assert.equal(extractSeenSha('no marker here'), null);
  assert.equal(extractSeenSha(`<!-- upstream-seen: ${sha1} -->`), sha1);
  assert.equal(
    extractSeenSha(`<!-- upstream-seen: ${sha1} -->\nmore\n<!-- upstream-seen: ${sha2} -->`),
    sha2,
  );
});

test('resolveWatchState uses initial SHA when no watch issues exist, and prefers latest comment/open issue', () => {
  assert.deepEqual(resolveWatchState([]), {
    lastSeenSha: INITIAL_UPSTREAM_SHA,
    openIssueNumber: null,
  });

  const sha1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const sha2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const sha3 = 'cccccccccccccccccccccccccccccccccccccccc';

  // closed issue に最新確認済み SHA があり、open issue は無い場合
  const closedOnly = resolveWatchState([
    {
      number: 30,
      state: 'CLOSED',
      title: UPSTREAM_WATCH_TITLE,
      body: `body\n<!-- upstream-seen: ${sha1} -->`,
      comments: [{ body: `comment\n<!-- upstream-seen: ${sha2} -->` }],
      updatedAt: '2026-12-02T05:00:00Z',
    },
    {
      number: 29,
      state: 'OPEN',
      title: 'Unrelated issue',
      body: `<!-- upstream-seen: ${sha3} -->`,
      comments: [],
      updatedAt: '2026-12-02T06:00:00Z',
    },
  ]);
  assert.deepEqual(closedOnly, { lastSeenSha: sha2, openIssueNumber: null });

  // open issue がある場合はその番号を返す（重複起票しない）
  const withOpen = resolveWatchState([
    {
      number: 31,
      state: 'OPEN',
      title: UPSTREAM_WATCH_TITLE,
      body: `body\n<!-- upstream-seen: ${sha3} -->`,
      comments: [],
      updatedAt: '2026-12-02T07:00:00Z',
    },
    {
      number: 30,
      state: 'CLOSED',
      title: UPSTREAM_WATCH_TITLE,
      body: `body\n<!-- upstream-seen: ${sha1} -->`,
      comments: [],
      updatedAt: '2026-12-02T05:00:00Z',
    },
  ]);
  assert.deepEqual(withOpen, { lastSeenSha: sha3, openIssueNumber: 31 });
});

test('classifyUpstreamChange distinguishes unchanged, new-commits, and history-replaced', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'html-share-upstream-watch-'));
  try {
    git(dir, 'init', '-b', 'main');
    writeFileSync(path.join(dir, 'a.txt'), 'v1\n');
    git(dir, 'add', 'a.txt');
    git(dir, 'commit', '-m', 'initial commit');
    const c1 = git(dir, 'rev-parse', 'HEAD');

    // 変化なし
    assert.deepEqual(classifyUpstreamChange(dir, c1, c1), { kind: 'unchanged' });

    // 祖先 → 新コミット 2 件
    writeFileSync(path.join(dir, 'a.txt'), 'v2\n');
    git(dir, 'add', 'a.txt');
    git(dir, 'commit', '-m', 'second commit');
    writeFileSync(path.join(dir, 'a.txt'), 'v3\n');
    git(dir, 'add', 'a.txt');
    git(dir, 'commit', '-m', 'third commit');
    const c3 = git(dir, 'rev-parse', 'HEAD');

    const advanced = classifyUpstreamChange(dir, c1, c3);
    assert.equal(advanced.kind, 'new-commits');
    if (advanced.kind === 'new-commits') {
      assert.equal(advanced.count, 2);
      assert.equal(advanced.commits.length, 2);
      assert.match(advanced.commits[0], /third commit/);
      assert.match(advanced.commits[1], /second commit/);
    }

    // 親なし orphan コミットへ履歴置き換え
    git(dir, 'checkout', '--orphan', 'v2-root');
    writeFileSync(path.join(dir, 'a.txt'), 'rewrite\n');
    git(dir, 'add', 'a.txt');
    git(dir, 'commit', '-m', 'rewritten root');
    const orphan = git(dir, 'rev-parse', 'HEAD');

    const replaced = classifyUpstreamChange(dir, c3, orphan);
    assert.equal(replaced.kind, 'history-replaced');
    if (replaced.kind === 'history-replaced') {
      assert.match(replaced.headLine, /rewritten root/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('formatNotificationBody embeds upstream-seen marker for both new-commits and history-replaced', () => {
  const prev = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const head = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  const newBody = formatNotificationBody({
    change: { kind: 'new-commits', count: 2, commits: ['bbbbbbb feat: b', 'ccccccc feat: c'] },
    lastSeenSha: prev,
    upstreamHeadSha: head,
    runUrl: 'https://github.com/joelmitz/html-share-cloudflare/actions/runs/123',
  });
  assert.match(newBody, /新コミット 2 件/);
  assert.match(newBody, /<!-- upstream-seen: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb -->/);
  assert.match(newBody, /actions\/runs\/123/);

  const replacedBody = formatNotificationBody({
    change: { kind: 'history-replaced', headLine: 'bbbbbbb rewrite' },
    lastSeenSha: prev,
    upstreamHeadSha: head,
  });
  assert.match(replacedBody, /履歴置き換え/);
  assert.match(replacedBody, /<!-- upstream-seen: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb -->/);
});
