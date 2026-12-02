import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bundleHtml } from '../src/bundle.js';
import {
  checkOgUrl,
  CRAWLER_UA,
  decodeHtmlEntities,
  parseCliArgs,
  parseMetaTags,
} from '../scripts/check-og.mjs';

test('decodeHtmlEntities decodes named and numeric character references', () => {
  assert.equal(decodeHtmlEntities('a&amp;b&quot;c&#39;d&lt;e&gt;f'), 'a&b"c\'d<e>f');
  assert.equal(decodeHtmlEntities('&#x3042;&#12356;'), 'あい');
});

test('parseMetaTags reads only <head>, strips comments, and decodes character references', () => {
  const html = `<!doctype html><html>
    <head>
      <meta charset="utf-8">
      <!-- <meta property="og:title" content="コメント内タイトル"> -->
      <meta property="OG:Title" content="A &amp; B">
      <meta content="説明文&#39;1&#39;" property="og:description">
      <meta property="og:image" content="https://example.com/card.jpg?e=1&amp;s=token">
      <meta name="twitter:card" content="summary_large_image">
    </head>
    <body>
      <meta property="og:title" content="body内の偽物">
    </body>
  </html>`;
  const tags = parseMetaTags(html);
  assert.equal(tags['og:title'], 'A & B');
  assert.equal(tags['og:description'], "説明文'1'");
  assert.equal(tags['og:image'], 'https://example.com/card.jpg?e=1&s=token');
  assert.equal(tags['twitter:card'], 'summary_large_image');

  const commentOnly = `<!doctype html><html><head>
    <!--
      <meta property="og:title" content="commented">
      <meta property="og:description" content="commented">
      <meta property="og:image" content="https://example.com/card.jpg">
      <meta name="twitter:card" content="summary">
    -->
  </head><body></body></html>`;
  assert.deepEqual(parseMetaTags(commentOnly), {});
});

test('parseCliArgs parses positional URLs and rejects unknown flags', () => {
  assert.deepEqual(
    parseCliArgs(['https://a.example/1', 'https://a.example/2']),
    { urls: ['https://a.example/1', 'https://a.example/2'] },
  );
  assert.throws(() => parseCliArgs(['--unknown']), /未対応のオプション/);
});

test('checkOgUrl handles real bundleHtml output with > and apostrophes in og:title', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'html-share-check-og-bundle-'));
  const resolved = realpathSync(dir);
  try {
    const titles = ['A > B', "'Hello'", "L'été"];
    for (const [idx, title] of titles.entries()) {
      const file = path.join(dir, `p${idx}.html`);
      writeFileSync(
        file,
        `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><p>Summary body</p></body></html>`,
      );
      const html = bundleHtml(file, [resolved], 1024, {
        siteName: '#HTML共有くん',
        title,
        imageUrl: 'https://content.example.com/og/card.jpg?v=1&x=2',
      });

      const fetchImpl: typeof fetch = async (input) => {
        const u = String(input);
        if (u === 'https://content.example.com/page/') {
          return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
        }
        if (u === 'https://content.example.com/og/card.jpg?v=1&x=2') {
          return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
            status: 200,
            headers: { 'content-type': 'image/jpeg', 'content-length': '4' },
          });
        }
        return new Response('Forbidden', { status: 403 });
      };

      const result = await checkOgUrl('https://content.example.com/page/', { fetchImpl });
      assert.equal(result.ok, true, `expected ok for title ${title}, problems: ${result.problems.join(', ')}`);
      assert.equal(result.tags['og:title'], title);
      assert.equal(result.tags['og:image'], 'https://content.example.com/og/card.jpg?v=1&x=2');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkOgUrl validates entities, comments, charset order, slow body timeout, and streaming image cap on a local server', async () => {
  let lastUa = '';
  let baseUrl = '';
  let streamedChunksSent = 0;

  const server = http.createServer((req, res) => {
    lastUa = String(req.headers['user-agent'] ?? '');
    const url = req.url || '/';

    if (url === '/ok-signed-image') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head>
        <meta charset="utf-8">
        <meta property="og:title" content="正常ページ">
        <meta property="og:description" content="プレビュー確認用">
        <meta property="og:image" content="${baseUrl}/og/card.jpg?e=1&amp;s=token">
        <meta name="twitter:card" content="summary">
      </head><body>ok</body></html>`);
      return;
    }

    if (url === '/og/card.jpg?e=1&s=token') {
      res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': '4' });
      res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      return;
    }

    if (url === '/comment-only') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head>
        <meta charset="utf-8">
        <!--
          <meta property="og:title" content="コメント内">
          <meta property="og:description" content="コメント内">
          <meta property="og:image" content="${baseUrl}/og/card.jpg?e=1&amp;s=token">
          <meta name="twitter:card" content="summary">
        -->
      </head><body></body></html>`);
      return;
    }

    if (url === '/script-template-only') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head>
        <meta charset="utf-8">
        <script>
          const tpl = \`
            <meta property="og:title" content="script内">
            <meta property="og:description" content="script内">
            <meta property="og:image" content="${baseUrl}/og/card.jpg?e=1&amp;s=token">
            <meta name="twitter:card" content="summary">
          \`;
        </script>
      </head><body></body></html>`);
      return;
    }

    if (url === '/data-prefixed-attrs') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head>
        <meta charset="utf-8">
        <meta data-property="og:title" data-content="偽タイトル">
        <meta data-property="og:description" data-content="偽説明">
        <meta data-property="og:image" data-content="${baseUrl}/og/card.jpg?e=1&amp;s=token">
        <meta data-name="twitter:card" data-content="summary">
      </head><body></body></html>`);
      return;
    }

    if (url === '/before-charset') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head>
        <meta property="og:title" content="文字化け危険">
        <meta charset="utf-8">
        <meta property="og:description" content="desc">
        <meta property="og:image" content="${baseUrl}/og/card.jpg?e=1&amp;s=token">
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

    if (url === '/slow-body') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.flushHeaders();
      const timer = setTimeout(() => {
        if (!res.destroyed) res.end('<!doctype html><html><head></head><body>late</body></html>');
      }, 400);
      req.on('close', () => clearTimeout(timer));
      return;
    }

    if (url === '/chunked-huge-image') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head>
        <meta charset="utf-8">
        <meta property="og:title" content="巨大分割画像">
        <meta property="og:description" content="desc">
        <meta property="og:image" content="${baseUrl}/og/chunked-huge.jpg">
        <meta name="twitter:card" content="summary">
      </head><body></body></html>`);
      return;
    }

    if (url === '/og/chunked-huge.jpg') {
      // content-length なしで上限超えの分割応答を送る
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      const chunk = Buffer.alloc(1024, 0xaa);
      let count = 0;
      const sendNext = () => {
        if (res.destroyed || count >= 50) {
          if (!res.destroyed) res.end();
          return;
        }
        count += 1;
        streamedChunksSent = count;
        res.write(chunk);
        setTimeout(sendNext, 2);
      };
      sendNext();
      return;
    }

    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('Forbidden');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // 1. 既定では http:// の og:image を拒否（https 必須）
    const nonHttps = await checkOgUrl(`${baseUrl}/ok-signed-image`);
    assert.equal(nonHttps.ok, false);
    assert.equal(lastUa, CRAWLER_UA);
    assert.ok(nonHttps.problems.some((p) => /https の絶対URL/.test(p)));

    // 2. &amp; 入り og:image が復号されて取得成功する
    const okResult = await checkOgUrl(`${baseUrl}/ok-signed-image`, { requireHttpsImage: false });
    assert.equal(okResult.ok, true);
    assert.deepEqual(okResult.problems, []);
    assert.equal(okResult.tags['og:image'], `${baseUrl}/og/card.jpg?e=1&s=token`);

    // 3. コメント内にしか meta がないページは NG
    const commentOnly = await checkOgUrl(`${baseUrl}/comment-only`, { requireHttpsImage: false });
    assert.equal(commentOnly.ok, false);
    assert.ok(commentOnly.problems.some((p) => /og:title がありません/.test(p)));

    // 3b. <head> 内 <script> のテンプレート文字列にしか meta がないページは NG
    const scriptOnly = await checkOgUrl(`${baseUrl}/script-template-only`, { requireHttpsImage: false });
    assert.equal(scriptOnly.ok, false);
    assert.ok(scriptOnly.problems.some((p) => /og:title がありません/.test(p)));

    // 3c. data-property / data-name / data-content のみのページは NG
    const dataPrefixed = await checkOgUrl(`${baseUrl}/data-prefixed-attrs`, { requireHttpsImage: false });
    assert.equal(dataPrefixed.ok, false);
    assert.ok(dataPrefixed.problems.some((p) => /og:title がありません/.test(p)));

    // 4. og:title が <meta charset> より前の場合は NG
    const beforeCharset = await checkOgUrl(`${baseUrl}/before-charset`, { requireHttpsImage: false });
    assert.equal(beforeCharset.ok, false);
    assert.ok(beforeCharset.problems.some((p) => /charset/.test(p)));

    // 5. og:image が 403 を返す場合は NG
    const missingImg = await checkOgUrl(`${baseUrl}/missing-image`, { requireHttpsImage: false });
    assert.equal(missingImg.ok, false);
    assert.ok(missingImg.problems.some((p) => /403/.test(p)));

    // 6. ヘッダー先行・本文遅延で timeoutMs 以内にタイムアウト打ち切り
    const t0 = Date.now();
    const slow = await checkOgUrl(`${baseUrl}/slow-body`, { timeoutMs: 80 });
    const elapsed = Date.now() - t0;
    assert.equal(slow.ok, false);
    assert.ok(elapsed < 300, `expected timeout < 300ms, got ${elapsed}ms`);

    // 7. 長さ不明（chunked）で上限超過する画像は途中で打ち切る
    streamedChunksSent = 0;
    const huge = await checkOgUrl(`${baseUrl}/chunked-huge-image`, {
      requireHttpsImage: false,
      maxImageBytes: 4096,
    });
    assert.equal(huge.ok, false);
    assert.ok(huge.problems.some((p) => /上限（4096 バイト）/.test(p)));
    assert.ok(streamedChunksSent < 50, `expected stream abort before all 50 chunks, sent ${streamedChunksSent}`);
  } finally {
    server.close();
  }
});
