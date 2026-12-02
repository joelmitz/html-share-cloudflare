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
  isTrustedNotifier,
  resolveWatchState,
  UPSTREAM_WATCH_LABEL,
  UPSTREAM_WATCH_TITLE,
} from '../scripts/check-upstream.mjs';

const BOT_AUTHOR = { is_bot: true, login: 'app/github-actions' };
const BOT_REST_AUTHOR = { login: 'github-actions[bot]' };
const HUMAN_AUTHOR = { is_bot: false, login: 'joelmitz' };
const WATCH_LABELS = [{ name: UPSTREAM_WATCH_LABEL }];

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

test('isTrustedNotifier accepts only github-actions bot accounts', () => {
  assert.equal(isTrustedNotifier(BOT_AUTHOR), true);
  assert.equal(isTrustedNotifier(BOT_REST_AUTHOR), true);
  assert.equal(isTrustedNotifier(HUMAN_AUTHOR), false);
  assert.equal(isTrustedNotifier({ is_bot: false, login: 'app/github-actions' }), false);
  assert.equal(isTrustedNotifier(null), false);
});

test('resolveWatchState uses initial SHA when empty, and selects latest by record createdAt (not issue updatedAt)', () => {
  assert.deepEqual(resolveWatchState([]), {
    lastSeenSha: INITIAL_UPSTREAM_SHA,
    openIssueNumber: null,
  });

  const shaOld = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const shaNew = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  // 回帰1: 古い closed Issue に人が後から普通の追記をしても、updatedAt に引きずられず最新通知の createdAt を選ぶ
  const state = resolveWatchState([
    {
      number: 30,
      state: 'CLOSED',
      title: UPSTREAM_WATCH_TITLE,
      author: BOT_AUTHOR,
      labels: WATCH_LABELS,
      createdAt: '2026-12-01T03:23:00Z',
      updatedAt: '2026-12-02T09:00:00Z', // 人の追記で updatedAt が最新になっている
      body: `old notice\n<!-- upstream-seen: ${shaOld} -->`,
      comments: [
        {
          author: HUMAN_AUTHOR,
          createdAt: '2026-12-02T09:00:00Z',
          body: 'あとで確認します',
        },
      ],
    },
    {
      number: 31,
      state: 'OPEN',
      title: UPSTREAM_WATCH_TITLE,
      author: BOT_AUTHOR,
      labels: WATCH_LABELS,
      createdAt: '2026-12-02T03:23:00Z',
      updatedAt: '2026-12-02T03:23:00Z',
      body: `new notice\n<!-- upstream-seen: ${shaNew} -->`,
      comments: [],
    },
  ]);
  assert.deepEqual(state, { lastSeenSha: shaNew, openIssueNumber: 31 });
});

test('resolveWatchState ignores human comments containing upstream-seen markers and unlabeled same-title issues', () => {
  const shaBot = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const shaSpoofed = 'cccccccccccccccccccccccccccccccccccccccc';

  // 回帰2: 人のコメント内マーカーは無視する
  // 回帰3: ラベルなし同名 Issue は状態復元・追記先の両方から除外する
  const state = resolveWatchState([
    {
      number: 40,
      state: 'CLOSED',
      title: UPSTREAM_WATCH_TITLE,
      author: BOT_AUTHOR,
      labels: WATCH_LABELS,
      createdAt: '2026-12-02T03:23:00Z',
      body: `bot notice\n<!-- upstream-seen: ${shaBot} -->`,
      comments: [
        {
          author: HUMAN_AUTHOR,
          createdAt: '2026-12-02T05:00:00Z',
          body: `human spoof\n<!-- upstream-seen: ${shaSpoofed} -->`,
        },
      ],
    },
    {
      number: 41,
      state: 'OPEN',
      title: UPSTREAM_WATCH_TITLE,
      author: BOT_AUTHOR,
      labels: [], // ラベルなし同名 Issue
      createdAt: '2026-12-02T06:00:00Z',
      body: `unlabeled\n<!-- upstream-seen: ${shaSpoofed} -->`,
      comments: [],
    },
    {
      number: 42,
      state: 'OPEN',
      title: UPSTREAM_WATCH_TITLE,
      author: HUMAN_AUTHOR,
      labels: WATCH_LABELS, // 人間が立てた Issue
      createdAt: '2026-12-02T07:00:00Z',
      body: `human issue\n<!-- upstream-seen: ${shaSpoofed} -->`,
      comments: [],
    },
  ]);
  assert.deepEqual(state, { lastSeenSha: shaBot, openIssueNumber: null });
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
