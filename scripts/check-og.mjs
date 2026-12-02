#!/usr/bin/env node
/**
 * リンクプレビュー（OGP）が配信先で実際に出るかを、クローラーと同じ取り方で確かめる。
 *
 *   npm run check:og -- <URL> [URL...]
 *
 * 上流 minorun365/html-share（1.0）の scripts/check-og.mjs を Cloudflare 版へ選択移植したもの。
 * OGP meta タグ（<head> 内・コメント除外・文字参照復号）と og:image の実在・サイズ検証に絞っている
 * （robots.txt は検査しない）。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** クローラーを名乗って取る。UA で挙動が変わる経路を再現するため。 */
export const CRAWLER_UA = 'Twitterbot/1.0';
export const TIMEOUT_MS = 15000;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** X / Slack / Teams でリンクプレビューを出すのに要る最低限のタグ。 */
export const REQUIRED_TAGS = ['og:title', 'og:description', 'og:image', 'twitter:card'];

const NAMED_ENTITIES = {
  amp: '&',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
};

export function decodeHtmlEntities(value) {
  return String(value ?? '').replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|quot|apos|lt|gt));/gi, (full, dec, hex, named) => {
    if (named) return NAMED_ENTITIES[named.toLowerCase()] ?? full;
    const code = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
    if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return full;
    try {
      return String.fromCodePoint(code);
    } catch {
      return full;
    }
  });
}

function extractHeadWithoutComments(html) {
  const noComments = String(html ?? '').replace(/<!--[\s\S]*?-->/g, '');
  const headMatch = noComments.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
  if (!headMatch) return '';
  return headMatch[1]
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
}

const META_TAG_RE = /<meta\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;

function matchAttrValue(attrs, namePattern) {
  const re = new RegExp(`(?:^|\\s)${namePattern}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = attrs.match(re);
  if (!m) return undefined;
  return m[1] !== undefined ? m[1] : m[2];
}

/** <head> 内の <meta property="og:x" content="y"> / <meta name="twitter:x" ...> を拾う（コメント・script/style 除外・引用符考慮・文字参照復号）。 */
export function parseMetaTags(html) {
  const head = extractHeadWithoutComments(html);
  const tags = {};
  for (const match of head.matchAll(META_TAG_RE)) {
    const attrs = match[1];
    const rawKey = matchAttrValue(attrs, '(?:property|name)');
    const rawValue = matchAttrValue(attrs, 'content');
    const key = rawKey ? rawKey.toLowerCase() : null;
    if (key && rawValue !== undefined && !(key in tags)) {
      tags[key] = decodeHtmlEntities(rawValue);
    }
  }
  return tags;
}

async function withTimeoutFetch(url, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS }, handler) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'user-agent': CRAWLER_UA, accept: '*/*' },
      signal: controller.signal,
    });
    return await handler(res, controller);
  } finally {
    clearTimeout(timer);
  }
}

async function readStreamWithLimit(res, controller, maxBytes) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = await res.arrayBuffer();
    return { bytes: buf.byteLength, exceeded: buf.byteLength > maxBytes };
  }
  const reader = res.body.getReader();
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return { bytes: total, exceeded: false };
      total += value.byteLength;
      if (total > maxBytes) {
        controller.abort(new Error(`image exceeds ${maxBytes} bytes`));
        try {
          await reader.cancel();
        } catch {
          // abort 済みのため無視
        }
        return { bytes: total, exceeded: true };
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 解放済みのため無視
    }
  }
}

/**
 * 1つの URL を検証する。戻り値は { url, ok, problems[], tags }。
 * problems が空なら、OGP meta と og:image の条件はすべて満たしている（robots.txt は検査しない）。
 */
export async function checkOgUrl(
  url,
  { fetchImpl = fetch, timeoutMs = TIMEOUT_MS, requireHttpsImage = true, maxImageBytes = MAX_IMAGE_BYTES } = {},
) {
  const problems = [];
  let tags = {};
  let html = '';

  let pageFailed = false;
  try {
    await withTimeoutFetch(url, { fetchImpl, timeoutMs }, async (res, controller) => {
      if (!res.ok) {
        problems.push(`ページが ${res.status} を返します（クローラーは本文を読めません）`);
        pageFailed = true;
        controller.abort();
        return;
      }
      const contentType = res.headers.get('content-type') || '';
      if (!/text\/html/i.test(contentType)) {
        problems.push(`Content-Type が ${contentType || '不明'} です（text/html が要ります）`);
      }
      html = await res.text();
    });
  } catch (error) {
    return { url, ok: false, tags, problems: [`ページを取得できません: ${error.message}`] };
  }

  if (pageFailed) {
    return { url, ok: false, tags, problems };
  }

  const head = extractHeadWithoutComments(html);
  tags = parseMetaTags(html);

  for (const key of REQUIRED_TAGS) {
    if (!tags[key]) problems.push(`${key} がありません`);
  }

  let charsetAt = -1;
  let ogTitleAt = -1;
  for (const match of head.matchAll(META_TAG_RE)) {
    const attrs = match[1];
    const index = match.index ?? -1;
    if (charsetAt < 0 && /(?:^|\s)charset\s*=/i.test(attrs)) charsetAt = index;
    const key = matchAttrValue(attrs, '(?:property|name)')?.toLowerCase();
    if (ogTitleAt < 0 && key === 'og:title') ogTitleAt = index;
  }
  if (charsetAt >= 0 && ogTitleAt >= 0 && ogTitleAt < charsetAt) {
    problems.push('og:title が <meta charset> より前にあります（日本語が文字化けします）');
  }

  const image = tags['og:image'] || tags['twitter:image'];
  if (image) {
    const validScheme = requireHttpsImage ? /^https:\/\//i.test(image) : /^https?:\/\//i.test(image);
    if (!validScheme) {
      problems.push(`og:image が https の絶対URLではありません: ${image}`);
    } else {
      try {
        await withTimeoutFetch(image, { fetchImpl, timeoutMs }, async (img, controller) => {
          const imgType = img.headers.get('content-type') || '';
          if (!img.ok) {
            problems.push(`og:image が ${img.status} を返します: ${image}`);
            controller.abort();
            return;
          }
          if (!/^image\//i.test(imgType)) {
            problems.push(`og:image の Content-Type が ${imgType || '不明'} です: ${image}`);
            controller.abort();
            return;
          }
          const headerBytes = Number(img.headers.get('content-length') || 0);
          if (headerBytes > maxImageBytes) {
            problems.push(`og:image が上限（${maxImageBytes} バイト）を超えています（${headerBytes} バイト）`);
            controller.abort();
            return;
          }
          const { bytes, exceeded } = await readStreamWithLimit(img, controller, maxImageBytes);
          if (exceeded) {
            problems.push(`og:image が上限（${maxImageBytes} バイト）を超えています（${bytes} バイト以上）`);
          }
        });
      } catch (error) {
        problems.push(`og:image を取得できません: ${error.message}`);
      }
    }
  }

  return { url, ok: problems.length === 0, tags, problems };
}

export function parseCliArgs(argv) {
  const urls = [];
  for (const arg of argv) {
    if (arg.startsWith('-')) {
      throw new Error(`未対応のオプションです: ${arg}`);
    }
    urls.push(arg);
  }
  return { urls };
}

async function main() {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`❌ ${error.message}`);
    process.exit(1);
  }

  const { urls } = parsed;
  if (urls.length === 0) {
    console.error('使い方: npm run check:og -- <URL> [URL...]（OGP meta と og:image を検証。robots.txt は検査しない）');
    process.exit(1);
  }

  let bad = 0;
  for (const url of urls) {
    const result = await checkOgUrl(url);
    if (result.ok) {
      console.log(`✅ ${result.tags['og:title'] || url}`);
    } else {
      bad += 1;
      console.log(`\n❌ ${url}`);
      for (const problem of result.problems) console.log(`    - ${problem}`);
    }
  }

  console.log(`\n${bad === 0 ? '✅' : '❌'} ${urls.length} 件中 ${urls.length - bad} 件で OGP タグ・画像の検査に合格（robots.txt は検査対象外）\n`);
  process.exit(bad === 0 ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
