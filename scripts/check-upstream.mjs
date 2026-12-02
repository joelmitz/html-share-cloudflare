#!/usr/bin/env node
/**
 * 上流 minorun365/html-share の main を読み取り専用で監視し、
 * 新コミットまたは履歴置き換えを検知したときだけ Issue で通知する。
 *
 * fork のブランチ・タグ・ファイルへは一切書き込まない。
 * 状態取得は検索インデックスに依存しない GitHub REST API（--paginate --slurp で全ページ取得）を使い、
 * 専用ラベル（upstream-watch）かつ github-actions[bot] 作成の通知 Issue（PR 除外）と
 * その bot コメント末尾の `<!-- upstream-seen: <40桁SHA> -->` マーカーのうち
 * 作成時刻（created_at）が最新のものを採用する。未通知時は既定の初期 SHA を使う。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const UPSTREAM_REPO = 'minorun365/html-share';
export const UPSTREAM_BRANCH = 'main';
export const UPSTREAM_WATCH_LABEL = 'upstream-watch';
export const UPSTREAM_WATCH_TITLE = '[upstream-watch] 上流 minorun365/html-share の更新検知';
export const INITIAL_UPSTREAM_SHA = 'b9b5dea01ffb7d159007ca0a7cb4bd446cbcd3d2';

const SEEN_RE = /<!--\s*upstream-seen:\s*([0-9a-f]{40})\s*-->/gi;
const TRUSTED_BOT_LOGINS = new Set(['github-actions[bot]', 'app/github-actions']);

export function extractSeenSha(text) {
  let last = null;
  for (const match of String(text ?? '').matchAll(SEEN_RE)) {
    last = match[1].toLowerCase();
  }
  return last;
}

export function isTrustedNotifier(actor) {
  if (!actor || typeof actor !== 'object') return false;
  const login = String(actor.login ?? '').toLowerCase();
  if (!TRUSTED_BOT_LOGINS.has(login)) return false;
  if (Object.hasOwn(actor, 'is_bot') && actor.is_bot !== true) return false;
  if (Object.hasOwn(actor, 'type') && String(actor.type).toLowerCase() !== 'bot') return false;
  return true;
}

function hasWatchLabel(issue) {
  if (!Array.isArray(issue?.labels)) return false;
  return issue.labels.some((label) => (typeof label === 'string' ? label : label?.name) === UPSTREAM_WATCH_LABEL);
}

function issueActor(item) {
  return item?.user ?? item?.author ?? null;
}

function itemCreatedAt(item) {
  return item?.created_at ?? item?.createdAt ?? '';
}

function timestampMs(iso) {
  const ms = Date.parse(String(iso ?? ''));
  return Number.isFinite(ms) ? ms : -1;
}

/**
 * `gh api --paginate --slurp` が返すページ配列（例: `[[...page1], [...page2]]`）を 1 次元配列へ結合する。
 */
export function parsePaginatedPages(rawJson) {
  const parsed = JSON.parse(rawJson);
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((page) => (Array.isArray(page) ? page : [page]));
}

export function isTrustedWatchIssue(issue) {
  if (!issue || typeof issue !== 'object') return false;
  if (Object.hasOwn(issue, 'pull_request') && issue.pull_request != null) return false;
  return hasWatchLabel(issue) && isTrustedNotifier(issueActor(issue));
}

/**
 * 専用ラベル付き・bot 作成の通知 Issue 一覧（open / closed 両方、PR 除外）から、
 * 個々の通知記録（Issue 本文=created_at、bot コメント=created_at）の作成時刻で
 * 最新の確認済み SHA と、追記先の open Issue 番号を取り出す。Issue の updated_at は使わない。
 */
export function resolveWatchState(issues, initialSha = INITIAL_UPSTREAM_SHA) {
  const trustedIssues = (issues ?? []).filter(isTrustedWatchIssue);

  const openIssues = trustedIssues
    .filter((issue) => String(issue.state ?? '').toUpperCase() === 'OPEN')
    .sort((a, b) => timestampMs(itemCreatedAt(b)) - timestampMs(itemCreatedAt(a)) || Number(b.number) - Number(a.number));
  const openIssueNumber = openIssues.length > 0 ? Number(openIssues[0].number) : null;

  const records = [];
  for (const issue of trustedIssues) {
    const bodySha = extractSeenSha(issue.body);
    const bodyCreatedAt = itemCreatedAt(issue);
    if (bodySha) {
      records.push({ sha: bodySha, createdAt: bodyCreatedAt, ms: timestampMs(bodyCreatedAt) });
    }
    const comments = Array.isArray(issue.comments) ? issue.comments : [];
    for (const comment of comments) {
      if (!isTrustedNotifier(issueActor(comment))) continue;
      const commentSha = extractSeenSha(comment.body);
      const commentCreatedAt = itemCreatedAt(comment);
      if (commentSha) {
        records.push({ sha: commentSha, createdAt: commentCreatedAt, ms: timestampMs(commentCreatedAt) });
      }
    }
  }

  records.sort((a, b) => b.ms - a.ms || String(b.createdAt).localeCompare(String(a.createdAt)));
  const lastSeenSha = records.length > 0 ? records[0].sha : initialSha.toLowerCase();

  return { lastSeenSha, openIssueNumber };
}

/**
 * ローカルに fetch 済みの上流 git リポジトリで、lastSeenSha と upstreamHeadSha の関係を判定する。
 */
export function classifyUpstreamChange(repoDir, lastSeenSha, upstreamHeadSha) {
  const prev = lastSeenSha.toLowerCase();
  const head = upstreamHeadSha.toLowerCase();
  if (prev === head) {
    return { kind: 'unchanged' };
  }

  const ancestor = spawnSync('git', ['-C', repoDir, 'merge-base', '--is-ancestor', prev, head], {
    encoding: 'utf8',
  });
  if (ancestor.status === 0) {
    const countText = execFileSync('git', ['-C', repoDir, 'rev-list', '--count', `${prev}..${head}`], {
      encoding: 'utf8',
    }).trim();
    const logText = execFileSync('git', ['-C', repoDir, 'log', '--oneline', '-n', '20', `${prev}..${head}`], {
      encoding: 'utf8',
    }).trim();
    return {
      kind: 'new-commits',
      count: Number(countText),
      commits: logText ? logText.split('\n') : [],
    };
  }

  const headLine = execFileSync('git', ['-C', repoDir, 'log', '-1', '--oneline', head], {
    encoding: 'utf8',
  }).trim();
  return {
    kind: 'history-replaced',
    headLine,
  };
}

export function formatNotificationBody({
  change,
  lastSeenSha,
  upstreamHeadSha,
  upstreamRepo = UPSTREAM_REPO,
  runUrl = '',
}) {
  const prevShort = lastSeenSha.slice(0, 7);
  const headShort = upstreamHeadSha.slice(0, 7);
  const lines = [];

  if (change.kind === 'new-commits') {
    lines.push(`上流 \`${upstreamRepo}\` の \`${UPSTREAM_BRANCH}\` に **新コミット ${change.count} 件** を検知しました。`);
    lines.push('');
    lines.push(`- 前回確認 SHA: \`${lastSeenSha}\``);
    lines.push(`- 最新上流 SHA: \`${upstreamHeadSha}\``);
    lines.push(`- 差分比較: https://github.com/${upstreamRepo}/compare/${prevShort}...${headShort}`);
    if (change.commits.length > 0) {
      lines.push('');
      lines.push('### 新コミット（最大 20 件）');
      lines.push('```text');
      lines.push(...change.commits);
      lines.push('```');
    }
  } else {
    lines.push(`上流 \`${upstreamRepo}\` の \`${UPSTREAM_BRANCH}\` で **履歴置き換え（前回確認 SHA が祖先ではない状態）** を検知しました。`);
    lines.push('');
    lines.push(`- 前回確認 SHA: \`${lastSeenSha}\``);
    lines.push(`- 最新上流 SHA: \`${upstreamHeadSha}\``);
    if (change.headLine) {
      lines.push(`- 最新コミット: \`${change.headLine}\``);
    }
    lines.push(`- コミット URL: https://github.com/${upstreamRepo}/commit/${upstreamHeadSha}`);
  }

  if (runUrl) {
    lines.push('');
    lines.push(`実行ログ: ${runUrl}`);
  }
  lines.push('');
  lines.push('※ 自動マージは行いません。必要に応じて方針 B に従い選択移植を検討してください。');
  lines.push(`<!-- upstream-seen: ${upstreamHeadSha} -->`);
  return lines.join('\n');
}

function ghApiPaginated(endpoint) {
  const raw = execFileSync('gh', ['api', '--paginate', '--slurp', endpoint], {
    encoding: 'utf8',
  });
  return parsePaginatedPages(raw);
}

function fetchTrustedWatchIssuesWithComments(repo) {
  const issues = ghApiPaginated(
    `repos/${repo}/issues?labels=${encodeURIComponent(UPSTREAM_WATCH_LABEL)}&state=all&per_page=100`,
  ).filter(isTrustedWatchIssue);

  return issues.map((issue) => ({
    ...issue,
    comments: ghApiPaginated(`repos/${repo}/issues/${issue.number}/comments?per_page=100`),
  }));
}

function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) {
    console.error('GITHUB_REPOSITORY is required');
    process.exit(1);
  }
  const upstreamRepo = process.env.UPSTREAM_REPO || UPSTREAM_REPO;
  const upstreamUrl = process.env.UPSTREAM_URL || `https://github.com/${upstreamRepo}.git`;
  const initialSha = process.env.INITIAL_UPSTREAM_SHA || INITIAL_UPSTREAM_SHA;
  const runUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : '';

  const workDir = mkdtempSync(path.join(tmpdir(), 'upstream-watch-'));
  try {
    const bareDir = path.join(workDir, 'upstream.git');
    execFileSync('git', ['init', '--bare', bareDir], { stdio: 'pipe' });
    execFileSync('git', ['-C', bareDir, 'fetch', '--no-tags', upstreamUrl, `refs/heads/${UPSTREAM_BRANCH}:refs/heads/${UPSTREAM_BRANCH}`], {
      stdio: 'pipe',
    });
    const upstreamHeadSha = execFileSync('git', ['-C', bareDir, 'rev-parse', `refs/heads/${UPSTREAM_BRANCH}`], {
      encoding: 'utf8',
    }).trim();

    const issues = fetchTrustedWatchIssuesWithComments(repo);
    const { lastSeenSha, openIssueNumber } = resolveWatchState(issues, initialSha);
    const change = classifyUpstreamChange(bareDir, lastSeenSha, upstreamHeadSha);

    console.log(JSON.stringify({
      upstreamRepo,
      lastSeenSha,
      upstreamHeadSha,
      kind: change.kind,
      openIssueNumber,
      ...(change.kind === 'new-commits' ? { count: change.count } : {}),
    }));

    if (change.kind === 'unchanged') {
      console.log('No upstream change detected; skipping notification.');
      return;
    }

    const body = formatNotificationBody({ change, lastSeenSha, upstreamHeadSha, upstreamRepo, runUrl });
    const bodyFile = path.join(workDir, 'issue-body.md');
    writeFileSync(bodyFile, body, 'utf8');

    if (openIssueNumber !== null) {
      execFileSync('gh', ['issue', 'comment', String(openIssueNumber), '--repo', repo, '--body-file', bodyFile], {
        stdio: 'inherit',
      });
    } else {
      execFileSync(
        'gh',
        ['issue', 'create', '--repo', repo, '--title', UPSTREAM_WATCH_TITLE, '--label', UPSTREAM_WATCH_LABEL, '--body-file', bodyFile],
        { stdio: 'inherit' },
      );
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
