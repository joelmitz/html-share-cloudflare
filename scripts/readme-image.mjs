// README の画像（docs/images/dashboard.png・page-pc.png・mobile-inbox.png）を今の画面で撮り直す。
// 入口は scripts/readme-image.sh。画面の見た目を変えたら、同じコミットで流す。
//
//   1. 架空のページと設定を一時フォルダに作り、html-share build と同じ処理で一覧を組む
//   2. Chrome をヘッドレスで起こし、https://html-share.example/ への通信をすべてこの中で答える
//      （一覧とインボックスは https のときだけ本人設定と確認カードを読むため、http の preview では撮れない）
//   3. 3画面を撮って docs/images/ へ書く
//
// 写るのはこのファイルに書いた架空のテーマ・ページ・カードだけ。実データは読まない。
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs', 'images');
const ORIGIN = 'https://html-share.example';
const CHROME = process.env.CHROME_PATH ?? [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((candidate) => existsSync(candidate));
if (!CHROME) throw new Error('Chrome が見つかりません。CHROME_PATH で場所を指定してください');

const { newPage } = await import(path.join(ROOT, 'dist/src/new-page.js'));
const { loadConfig } = await import(path.join(ROOT, 'dist/src/config.js'));
const { buildOnly } = await import(path.join(ROOT, 'dist/src/publish.js'));

const MIN = 60 * 1000;
const now = Date.now();
const jstDate = (offsetDays) => new Date(now + 9 * 60 * MIN + offsetDays * 24 * 60 * MIN).toISOString().slice(0, 10);
// 「今日」の段に載せる時刻は、JST の 0 時を越えて昨日へ落ちないよう、今から最大90分前までに収める
const minutesToday = Math.min(90, Math.floor(((now + 9 * 60 * MIN) % (24 * 60 * MIN)) / MIN) - 1);
const today = (fraction) => now - Math.floor(minutesToday * fraction) * MIN;
const daysAgo = (days, hour) => {
  const midnightJst = now - ((now + 9 * 60 * MIN) % (24 * 60 * MIN));
  return midnightJst - days * 24 * 60 * MIN + hour * 60 * MIN;
};

// ── 架空のページ ─────────────────────────────────────────────
const RELEASE_BODY = `
<div class="hero">
  <div class="hero-in">
    <span class="kicker">新機能リリース ／ v2.4</span>
    <h1>新機能リリース｜変更点のまとめ</h1>
    <p class="sub">検索の高速化とスマホの表示改善を、明日の午前に公開する</p>
    <div class="meta">公開予定 ${jstDate(1).slice(5).replace('-', '/')} 10:00 ／ 公開前チェック 12項目すべて合格</div>
  </div>
</div>
<div class="wrap">
  <section id="s1">
    <span class="eyebrow">01</span>
    <h2>公開までの流れ</h2>
    <p>変更はステージングで2日間動かし、検索の速さと、スマホでの表示の崩れが無いことを確かめた。残る作業は本番への公開と、公開後1時間の見守りの2つ。公開は利用の少ない午前中に行い、問題が出たときは昼までに元の版へ戻す。</p>
    <figure class="fig">
      <svg viewBox="0 0 640 132" role="img" aria-label="ステージング確認から本番公開、公開後の見守りまでの流れ">
        <rect class="s-tile" x="8" y="20" width="180" height="92" rx="12"/>
        <text class="on-light" x="98" y="72" font-size="16" font-weight="700" text-anchor="middle">ステージング確認</text>
        <path class="s-arrow" d="M200,58 L214,66 L200,74 Z"/>
        <rect class="s-deep" x="226" y="20" width="180" height="92" rx="12"/>
        <text class="on-deep" x="316" y="72" font-size="16" font-weight="700" text-anchor="middle">本番へ公開</text>
        <path class="s-arrow" d="M418,58 L432,66 L418,74 Z"/>
        <rect class="s-2" x="444" y="20" width="188" height="92" rx="12"/>
        <text class="on-light" x="538" y="72" font-size="16" font-weight="700" text-anchor="middle">公開後の見守り</text>
      </svg>
      <figcaption>いまは2段目の手前。見守りの間は、エラーの件数と検索の応答時間を15分ごとに確かめる</figcaption>
    </figure>
    <div class="callout"><p><b>戻す判断の目安</b> エラーが平常時の2倍を超えたら、その場で元の版へ戻す。戻す手順は前日にステージングで一度試してあり、5分ほどで終わる。</p></div>
  </section>
</div>
</body>
</html>
`;

const simpleBody = (kicker, title, sub) => `
<div class="hero"><div class="hero-in">
  <span class="kicker">${kicker}</span><h1>${title}</h1><p class="sub">${sub}</p>
</div></div>
<div class="wrap"><section id="s1"><span class="eyebrow">01</span><h2>メモ</h2><p>${sub}</p></section></div>
</body>
</html>
`;

const STREAMS = {
  release: { label: '新機能リリース', chip: '新機能リリース' },
  reading: { label: '読書メモ', chip: '読書メモ' },
  garden: { label: 'ベランダ菜園', chip: 'ベランダ菜園' },
  study: { label: '社内勉強会', chip: '社内勉強会' },
};

const PAGES = [
  { slug: 'release-summary', stream: 'release', title: '新機能リリース｜変更点のまとめ', time: daysAgo(1, 9.5), body: RELEASE_BODY },
  { slug: 'release-checks', stream: 'release', title: '新機能リリース｜公開前チェックの結果', time: daysAgo(1, 4.4) },
  { slug: 'release-rollback', stream: 'release', title: '新機能リリース｜公開の判断と戻し方', time: daysAgo(1, 2.6) },
  { slug: 'reading-ch3', stream: 'reading', title: '読書メモ｜設計の本 第3章', time: daysAgo(3, 0.7) },
  { slug: 'reading-ch4', stream: 'reading', title: '読書メモ｜設計の本 第4章', time: daysAgo(4, 22.7) },
  { slug: 'garden-autumn', stream: 'garden', title: 'ベランダ菜園｜秋植えの計画', time: today(0.1) },
  { slug: 'garden-soil', stream: 'garden', title: 'ベランダ菜園｜土の配合を比べる', time: today(0.6) },
  { slug: 'study-outline', stream: 'study', title: '社内勉強会｜当日の構成案', time: today(0.3) },
  { slug: 'study-handson', stream: 'study', title: '社内勉強会｜ハンズオン手順の確認', time: today(0.8) },
  { slug: 'study-survey', stream: 'study', title: '社内勉強会｜参加者アンケートの集計', time: today(1) },
];

// 既読にしておくページ。残りは「新着」の印が付く
const READ = new Set(['release-summary', 'release-checks', 'release-rollback', 'reading-ch3', 'reading-ch4', 'garden-soil', 'study-handson', 'study-survey']);

// ── 架空の確認カード（インボックスと一覧の帯） ───────────────────
const iso = (minutesAgo) => new Date(now - minutesAgo * MIN).toISOString();
const REVIEWS = [
  {
    id: 'demo-request-1', source: 'owner', status: 'waiting', target: 'ベランダ菜園',
    question: '水やりの記録を週ごとの表にまとめておいて', createdAt: iso(5), updatedAt: iso(5),
  },
  {
    id: 'demo-review-1', title: '新機能リリース｜公開の判断', status: 'waiting',
    question: '公開前チェックがすべて通りました。本番へ公開してよいですか？',
    context: '変更点のまとめと、確認した画面の一覧はページに載せています。',
    recommendation: '金曜の夕方を避け、明日の午前に公開する',
    createdAt: iso(30), updatedAt: iso(30),
  },
  {
    id: 'demo-review-2', title: '社内勉強会｜会場の予約', status: 'waiting', kind: 'run',
    question: '第2会議室を14時から2時間押さえてよいですか？',
    recommendation: '予約システムで仮押さえし、案内の文面を下書きする',
    createdAt: iso(50), updatedAt: iso(50),
  },
  {
    id: 'demo-review-3', title: '読書メモ｜図の差し替え', status: 'waiting', kind: 'todo',
    question: '第4章の図を手元で描き直してください。',
    createdAt: iso(80), updatedAt: iso(80),
  },
  {
    id: 'demo-review-4', title: 'ベランダ菜園｜苗の注文', status: 'answered',
    question: '秋植えの苗を3種類注文してよいですか？', responseText: 'OK。ミニ白菜は2株にして。',
    createdAt: iso(180), updatedAt: iso(180),
  },
];

// ── 一時フォルダにページと設定を組む ──────────────────────────
const work = mkdtempSync(path.join(tmpdir(), 'html-share-readme-'));
const chromeProfile = path.join(work, 'chrome');
let chrome;
try {
  const pagesDir = path.join(work, 'pages');
  mkdirSync(pagesDir, { recursive: true });
  for (const page of PAGES) {
    const file = path.join(pagesDir, `${page.slug}.html`);
    await newPage(file, page.title, 'light', true);
    const stream = STREAMS[page.stream];
    const body = page.body ?? simpleBody(stream.label, page.title, `${stream.label}の作業メモ。`);
    const html = readFileSync(file, 'utf8');
    writeFileSync(file, html.slice(0, html.indexOf('<div class="hero">')) + body.trimStart());
    utimesSync(file, new Date(page.time), new Date(page.time));
  }

  const yaml = [
    'ownerEmail: owner@example.com',
    'aws:',
    '  region: ap-northeast-1',
    '  consoleDomain: html-share.example',
    '  contentDomain: html-share-content.example',
    '  certificateArn: arn:aws:acm:us-east-1:111122223333:certificate/00000000-0000-4000-8000-000000000000',
    '  cognitoDomainPrefix: html-share-example',
    `  publicKeyPath: ${path.join(work, 'public.pem')}`,
    `  privateKeyPath: ${path.join(work, 'private.pem')}`,
    '  privateKeyParameterName: /html-share/cloudfront/private-key',
    'content:',
    '  roots:',
    '    - pages',
    '  pages:',
    ...PAGES.flatMap((page) => [
      `    - path: pages/${page.slug}.html`,
      `      title: ${page.title}`,
      `      slug: ${page.slug}`,
      `      stream: ${page.stream}`,
      `      streamLabel: ${STREAMS[page.stream].label}`,
      `      streamChip: ${STREAMS[page.stream].chip}`,
    ]),
    '  ownerLinkDays: 30',
    '  maximumShareDays: 30',
    '  maximumAssetBytes: 10485760',
    '  shelf:',
    '    - id: demo-thread',
    '      title: チャットの質問に返信',
    '      url: https://chat.example.com/threads/12345',
    `      due: ${jstDate(1)}`,
    '    - id: demo-study',
    '      stream: study',
    '    - id: demo-release',
    '      stream: release',
    '  streamDues:',
    `    study: { ${jstDate(3)}: 本番 }`,
    `    release: { ${jstDate(12)}: 正式版 }`,
    '',
  ].join('\n');
  const configFile = path.join(work, 'html-share.config.yaml');
  writeFileSync(configFile, yaml);
  const { buildRoot, manifest } = buildOnly(loadConfig(configFile));
  const sourceOf = Object.fromEntries(manifest.pages.map((page) => [page.slug, page]));

  const preferences = {
    exists: true,
    starredSources: ['@stream:release', '@stream:reading'],
    shelfAdded: [],
    shelfDone: [],
    hiddenSources: [],
    readMarks: Object.fromEntries([...READ].map((slug) => [sourceOf[slug].source, sourceOf[slug].updatedAt])),
  };

  // 一覧の行から開けるよう、配信面のURL（本番は署名付き）を同じオリジンの /pages/ に向ける
  const listJson = (() => {
    const list = JSON.parse(readFileSync(path.join(buildRoot, 'console/app/list.json'), 'utf8'));
    list.pages = list.pages.map((page) => ({ ...page, href: `/pages/${page.slug}/index.html` }));
    return JSON.stringify(list);
  })();

  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg' };
  function respond(url) {
    const { pathname } = new URL(url);
    if (pathname === '/api/owner/reviews') return { status: 200, type: '.json', body: JSON.stringify({ items: REVIEWS }) };
    if (pathname === '/api/owner/preferences') return { status: 200, type: '.json', body: JSON.stringify(preferences) };
    if (pathname.startsWith('/api/')) return { status: 200, type: '.json', body: '{}' };
    if (pathname === '/app/list.json') return { status: 200, type: '.json', body: listJson };
    const base = pathname.startsWith('/pages/') || pathname.startsWith('/og/') ? path.join(buildRoot, 'content') : path.join(buildRoot, 'console');
    const file = path.join(base, pathname.endsWith('/') ? `${pathname}index.html` : pathname);
    if (!file.startsWith(base) || !existsSync(file)) return { status: 404, type: '.html', body: 'Not found' };
    return { status: 200, type: path.extname(file), body: readFileSync(file) };
  }

  // ── Chrome を DevTools Protocol で動かす ─────────────────────
  chrome = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${chromeProfile}`,
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--mute-audio', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('Chrome が起動しませんでした')), 20000);
    chrome.stderr.on('data', (chunk) => {
      buffer += chunk;
      const match = buffer.match(/DevTools listening on (ws:\S+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
  });
  const socket = new WebSocket(wsUrl);
  await new Promise((resolve) => socket.addEventListener('open', resolve, { once: true }));
  let nextId = 1;
  const pending = new Map();
  const handlers = [];
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
    } else if (message.method) {
      for (const handler of handlers) handler(message);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function shoot({ url, width, height, scale, mobile, file }) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const on = (method, fn) => handlers.push((message) => { if (message.sessionId === sessionId && message.method === method) fn(message.params); });
    on('Fetch.requestPaused', ({ requestId, request }) => {
      const result = respond(request.url);
      send('Fetch.fulfillRequest', {
        requestId,
        responseCode: result.status,
        responseHeaders: [{ name: 'content-type', value: TYPES[result.type] ?? 'application/octet-stream' }, { name: 'cache-control', value: 'no-store' }],
        body: Buffer.from(result.body).toString('base64'),
      }, sessionId).catch(() => {});
    });
    await send('Fetch.enable', { patterns: [{ urlPattern: `${ORIGIN}/*` }] }, sessionId);
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile }, sessionId);
    if (mobile) await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, sessionId);
    await send('Page.enable', {}, sessionId);
    const loaded = new Promise((resolve) => on('Page.loadEventFired', resolve));
    await send('Page.navigate', { url: `${ORIGIN}${url}` }, sessionId);
    await loaded;
    await wait(2500); // 一覧の描き直し・本人設定の取得・フォントの読み込みを待つ
    const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sessionId);
    writeFileSync(path.join(OUT, file), Buffer.from(data, 'base64'));
    await send('Target.closeTarget', { targetId });
    console.log(`docs/images/${file}`);
  }

  await shoot({ url: '/app/index.html', width: 1000, height: 700, scale: 2, mobile: false, file: 'dashboard.png' });
  await shoot({ url: '/app/index.html#/release-summary', width: 800, height: 893, scale: 2, mobile: false, file: 'page-pc.png' });
  await shoot({ url: '/review/index.html', width: 390, height: 844, scale: 3, mobile: true, file: 'mobile-inbox.png' });
  socket.close();
} finally {
  chrome?.kill();
  await new Promise((resolve) => setTimeout(resolve, 300));
  rmSync(work, { recursive: true, force: true });
}
