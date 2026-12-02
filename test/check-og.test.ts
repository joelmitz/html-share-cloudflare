import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkOgUrl,
  checkRobots,
  CRAWLER_UA,
  parseCliArgs,
  parseMetaTags,
  resolveContentOriginFromConfig,
} from '../scripts/check-og.mjs';

test('parseMetaTags extracts og:* and twitter:* case-insensitively regardless of attribute order', () => {
  const html = `
    <head>
      <meta charset="utf-8">
      <meta property="OG:Title" content="テスト記事">
      <meta content="説明文です" property="og:description">
      <meta name="twitter:card" content="summary_large_image">
    </head>
  `;
  const tags = parseMetaTags(html);
  assert.equal(tags['og:title'], 'テスト記事');
  assert.equal(tags['og:description'], '説明文です');
  assert.equal(tags['twitter:card'], 'summary_large_image');
});

test('resolveContentOriginFromConfig reads cloudflare.contentDomain and aws.contentDomain', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'html-share-check-og-cfg-'));
  try {
    const cfFile = path.join(dir, 'cf.yaml');
    writeFileSync(cfFile, 'cloudflare:\n  contentDomain: pub.share.example.com\n');
    assert.equal(resolveContentOriginFromConfig(cfFile), 'https://pub.share.example.com');

    const awsFile = path.join(dir, 'aws.yaml');
    writeFileSync(awsFile, 'aws:\n  contentDomain: https://content.example.com/\n');
    assert.equal(resolveContentOriginFromConfig(awsFile), 'https://content.example.com');

    const missingFile = path.join(dir, 'missing.yaml');
    writeFileSync(missingFile, 'ownerEmail: owner@example.com\n');
    assert.throws(() => resolveContentOriginFromConfig(missingFile), /contentDomain/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseCliArgs parses --config and positional URLs', () => {
  assert.deepEqual(
    parseCliArgs(['--config', 'html-share.config.yaml', 'https://a.example/1', 'https://a.example/2']),
    { configPath: 'html-share.config.yaml', urls: ['https://a.example/1', 'https://a.example/2'] },
  );
  assert.deepEqual(
    parseCliArgs(['--config=custom.yaml', 'https://a.example/1']),
    { configPath: 'custom.yaml', urls: ['https://a.example/1'] },
  );
  assert.throws(() => parseCliArgs(['--unknown']), /未対応のオプション/);
});

test('checkOgUrl and checkRobots validate pages, images, charset ordering, and robots.txt against a local fixture server', async () => {
  let lastUa = '';
  let baseUrl = '';

  const server = http.createServer((req, res) => {
    lastUa = String(req.headers['user-agent'] ?? '');
    const url = req.url || '/';

    if (url === '/ok') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head>
        <meta charset="utf-8">
        <meta property="og:title" content="正常ページ">
        <meta property="og:description" content="プレビュー確認用">
        <meta property="og:image" content="${baseUrl}/og/card.jpg">
        <meta name="twitter:card" content="summary">
      </head><body>ok</body></html>`);
      return;
    }

    if (url === '/og/card.jpg') {
      res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': '4' });
      res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      return;
    }

    if (url === '/before-charset') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head>
        <meta property="og:title" content="文字化け危険">
        <meta charset="utf-8">
        <meta property="og:description" content="desc">
        <meta property="og:image" content="${baseUrl}/og/card.jpg">
        <meta name="twitter:card" content="summary">
      </head><body></body></html>`);
      return;
    }

    if (url === '/missing-image') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head>
        <meta charset="utf-8">
        <meta property="og:title" content="画像欠損">
        <meta property="og:description" content="desc">
        <meta property="og:image" content="${baseUrl}/og/missing.jpg">
        <meta name="twitter:card" content="summary">
      </head><body></body></html>`);
      return;
    }

    if (url === '/og/missing.jpg') {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('Forbidden');
      return;
    }

    if (url === '/huge-image') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head>
        <meta charset="utf-8">
        <meta property="og:title" content="巨大画像">
        <meta property="og:description" content="desc">
        <meta property="og:image" content="${baseUrl}/og/huge.jpg">
        <meta name="twitter:card" content="summary">
      </head><body></body></html>`);
      return;
    }

    if (url === '/og/huge.jpg') {
      res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': String(6 * 1024 * 1024) });
      res.end();
      return;
    }

    if (url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('User-agent: *\r\nDisallow: /\r\n');
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not Found');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // 1. 既定では http:// の og:image を拒否（https 必須）
    const nonHttps = await checkOgUrl(`${baseUrl}/ok`);
    assert.equal(nonHttps.ok, false);
    assert.equal(lastUa, CRAWLER_UA);
    assert.ok(nonHttps.problems.some((p) => /https の絶対URL/.test(p)));

    // 2. ローカルテスト用オプション（requireHttpsImage: false）で正常ページと画像実在を確認
    const okResult = await checkOgUrl(`${baseUrl}/ok`, { requireHttpsImage: false });
    assert.equal(okResult.ok, true);
    assert.deepEqual(okResult.problems, []);
    assert.equal(okResult.tags['og:title'], '正常ページ');

    // 3. og:title が <meta charset> より前の場合はエラー
    const beforeCharset = await checkOgUrl(`${baseUrl}/before-charset`, { requireHttpsImage: false });
    assert.equal(beforeCharset.ok, false);
    assert.ok(beforeCharset.problems.some((p) => /charset/.test(p)));

    // 4. og:image が 403 を返す場合はエラー
    const missingImg = await checkOgUrl(`${baseUrl}/missing-image`, { requireHttpsImage: false });
    assert.equal(missingImg.ok, false);
    assert.ok(missingImg.problems.some((p) => /403/.test(p)));

    // 5. 5MB 超の画像はエラー
    const hugeImg = await checkOgUrl(`${baseUrl}/huge-image`, { requireHttpsImage: false });
    assert.equal(hugeImg.ok, false);
    assert.ok(hugeImg.problems.some((p) => /5MB/.test(p)));

    // 6. robots.txt の Disallow: /（CRLF 含む）を検知
    const robots = await checkRobots(baseUrl);
    assert.equal(robots.ok, false);
    assert.ok(robots.problems.some((p) => /Disallow: \//.test(p)));

    // 7. robots.txt が 404 の場合は許可扱い
    const robots404 = await checkRobots(`${baseUrl}/nested-404`);
    assert.equal(robots404.ok, true);
  } finally {
    server.close();
  }
});
