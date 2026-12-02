#!/usr/bin/env node
/**
 * リンクプレビュー（OGP）が配信先で実際に出るかを、クローラーと同じ取り方で確かめる。
 *
 *   npm run check:og -- <URL> [URL...]
 *   npm run check:og -- --config html-share.config.yaml <URL> [URL...]
 *
 * 上流 minorun365/html-share（1.0）の scripts/check-og.mjs を Cloudflare 版へ選択移植したもの。
 * INSTANCE_DIR / SHARE_ORIGIN 依存を廃し、指定 URL のオリジンまたは html-share.config.yaml の
 * cloudflare.contentDomain（互換: aws.contentDomain）から robots.txt の検査対象を決める。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

/** クローラーを名乗って取る。UA で挙動が変わる経路を再現するため。 */
export const CRAWLER_UA = 'Twitterbot/1.0';
export const TIMEOUT_MS = 15000;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** X / Slack / Teams でリンクプレビューを出すのに要る最低限のタグ。 */
export const REQUIRED_TAGS = ['og:title', 'og:description', 'og:image', 'twitter:card'];

async function fetchWithCrawler(url, { method = 'GET', fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, {
      method,
      redirect: 'follow',
      headers: { 'user-agent': CRAWLER_UA, accept: '*/*' },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * html-share.config.yaml から配信面オリジン（https://<contentDomain>）を解決する。
 */
export function resolveContentOriginFromConfig(configPath) {
  const raw = readFileSync(configPath, 'utf8');
  const parsed = parseYaml(raw);
  const domain = parsed?.cloudflare?.contentDomain ?? parsed?.aws?.contentDomain;
  if (typeof domain !== 'string' || !domain.trim()) {
    throw new Error(`contentDomain が見つかりません: ${configPath}`);
  }
  const trimmed = domain.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return new URL(trimmed).origin;
  }
  return `https://${trimmed.replace(/\/+$/, '')}`;
}

/** <meta property="og:x" content="y"> と <meta name="twitter:x" ...> の両方を拾う。 */
export function parseMetaTags(html) {
  const tags = {};
  const re = /<meta\b[^>]*>/gi;
  for (const [tag] of String(html ?? '').matchAll(re)) {
    const key = tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1]?.toLowerCase();
    const value = tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i)?.[1];
    if (key && value !== undefined && !(key in tags)) tags[key] = value;
  }
  return tags;
}

/**
 * 1つの URL を検証する。戻り値は { url, ok, problems[], tags }。
 * problems が空なら、機械で確かめられる条件はすべて満たしている。
 */
export async function checkOgUrl(
  url,
  { fetchImpl = fetch, timeoutMs = TIMEOUT_MS, requireHttpsImage = true } = {},
) {
  const problems = [];
  let tags = {};

  let res;
  try {
    res = await fetchWithCrawler(url, { fetchImpl, timeoutMs });
  } catch (error) {
    return { url, ok: false, tags, problems: [`ページを取得できません: ${error.message}`] };
  }

  if (!res.ok) {
    problems.push(`ページが ${res.status} を返します（クローラーは本文を読めません）`);
    return { url, ok: false, tags, problems };
  }

  const contentType = res.headers.get('content-type') || '';
  if (!/text\/html/i.test(contentType)) {
    problems.push(`Content-Type が ${contentType || '不明'} です（text/html が要ります）`);
  }

  const html = await res.text();
  tags = parseMetaTags(html);

  for (const key of REQUIRED_TAGS) {
    if (!tags[key]) problems.push(`${key} がありません`);
  }

  const charsetAt = html.search(/<meta\b[^>]*charset/i);
  const ogTitleAt = html.search(/<meta\b[^>]+og:title/i);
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
        const img = await fetchWithCrawler(image, { fetchImpl, timeoutMs });
        const imgType = img.headers.get('content-type') || '';
        if (!img.ok) {
          problems.push(`og:image が ${img.status} を返します: ${image}`);
        } else if (!/^image\//i.test(imgType)) {
          problems.push(`og:image の Content-Type が ${imgType || '不明'} です: ${image}`);
        } else {
          const headerBytes = Number(img.headers.get('content-length') || 0);
          const bytes = headerBytes > 0 ? headerBytes : (await img.arrayBuffer()).byteLength;
          if (bytes > MAX_IMAGE_BYTES) {
            problems.push(`og:image が 5MB を超えています（${bytes} バイト）`);
          }
        }
      } catch (error) {
        problems.push(`og:image を取得できません: ${error.message}`);
      }
    }
  }

  return { url, ok: problems.length === 0, tags, problems };
}

/** robots.txt がクローラーを締め出していないかをオリジン単位で検証する。 */
export async function checkRobots(origin, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const base = String(origin).replace(/\/+$/, '');
  const url = `${base}/robots.txt`;
  try {
    const res = await fetchWithCrawler(url, { fetchImpl, timeoutMs });
    if (res.status === 404) return { url, ok: true, problems: [] };
    if (!res.ok) {
      return { url, ok: false, problems: [`robots.txt が ${res.status} を返します（クローラーの解釈が不定になります）`] };
    }
    const type = res.headers.get('content-type') || '';
    if (!/text\/plain/i.test(type)) {
      return { url, ok: false, problems: [`robots.txt の Content-Type が ${type || '不明'} です（text/plain が要ります）`] };
    }
    const body = (await res.text()).replace(/\r\n?/g, '\n');
    const blocksAll = /(^|\n)\s*user-agent\s*:\s*\*\s*(\n(?!\s*user-agent)[^\n]*)*?\n\s*disallow\s*:\s*\/\s*(\n|$)/i.test(body);
    if (blocksAll) {
      return { url, ok: false, problems: ['robots.txt が Disallow: / でクローラーを止めています'] };
    }
    return { url, ok: true, problems: [] };
  } catch (error) {
    return { url, ok: false, problems: [`robots.txt を取得できません: ${error.message}`] };
  }
}

export function parseCliArgs(argv) {
  let configPath = null;
  const urls = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--config' || arg === '-c') {
      const next = argv[i + 1];
      if (!next) throw new Error('--config には設定ファイルパスを指定してください');
      configPath = next;
      i += 1;
      continue;
    }
    if (arg.startsWith('--config=')) {
      configPath = arg.slice('--config='.length);
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`未対応のオプションです: ${arg}`);
    }
    urls.push(arg);
  }
  return { configPath, urls };
}

async function main() {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`❌ ${error.message}`);
    process.exit(1);
  }

  const { configPath, urls } = parsed;
  if (urls.length === 0) {
    console.error('使い方: npm run check:og -- [--config html-share.config.yaml] <URL> [URL...]');
    process.exit(1);
  }

  const origins = new Set();
  if (configPath) {
    origins.add(resolveContentOriginFromConfig(path.resolve(configPath)));
  } else {
    for (const url of urls) {
      try {
        origins.add(new URL(url).origin);
      } catch {
        // 不正 URL は後段の checkOgUrl でエラー報告する
      }
    }
  }

  let robotsOk = true;
  for (const origin of origins) {
    const robots = await checkRobots(origin);
    if (!robots.ok) {
      robotsOk = false;
      console.log(`\n⚠️  ${robots.url}`);
      for (const problem of robots.problems) console.log(`    - ${problem}`);
    }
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

  console.log(`\n${bad === 0 ? '✅' : '❌'} ${urls.length} 件中 ${urls.length - bad} 件でプレビューが出ます\n`);
  process.exit(bad === 0 && robotsOk ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
