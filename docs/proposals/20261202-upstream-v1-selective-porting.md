# 上流 1.0 に対する選択移植方針（方針 B）

- 日付: 2026-12-02（JST）
- 起草: agy（devvps02）
- 承認: 2026-12-02 14:45:19 JST（じょえるさん承認・claude 統括経由）
- 対象リポジトリ: `joelmitz/html-share-cloudflare`（上流: `minorun365/html-share`）

## 1. 背景と経緯

1. 上流 `minorun365/html-share` は commit `d3e115f00997a21536f4b7e62490437325ebfda1`（「共有くんのエンジンを、エンジンとインスタンスを分ける形の 1.0 に差し替えた」）で、親コミットを持たない root コミットとして 1.0 系へ全面刷新され、続けて `b9b5dea01ffb7d159007ca0a7cb4bd446cbcd3d2`（`signedViews`）が追加された。
2. 当フォークの `origin/main`（`9db556b2c0e53709922d879b33344ca40956ac54`、0.3.0 系）および `origin/feature/multi-machine-publish`（`7640d9b53764897bdc0f1b327eac4c6b95a9b606`）と、上流 `upstream/main`（`b9b5dea`）の間には **git の共通祖先が存在しない**。
3. このため定期同期ワークフロー（`.github/workflows/sync-upstream.yml`）の自動マージが失敗し、Issue #19（`main` 向け）・Issue #20（`feature/multi-machine-publish` 向け）が起票された。同期ワークフローは `disabled_manually` で停止済みである。

## 2. 採用方針（方針 B）

**0.3.0 系の Cloudflare 実装を維持し、上流 1.0 から有用かつ Cloudflare 構成に適合する機能だけをレビュー付き PR で選択移植する。**

### 対象外・別見積の線引き

| 項目 | 扱い | 理由 |
|---|---|---|
| `signedViews`（`b9b5dea`） | **対象外** | AWS CloudFront 署名付き Cookie 固有の機能であり、Cloudflare Workers / Access 構成に該当しない |
| エンジン／インスタンス分離（`instance.mjs` / `instance.json` / `cdk.json` 等） | **別見積（本方針の初回対象外）** | CLI・設定ファイル・生成物全体へまたがる全面再設計となるため |
| 旧方式の定期自動マージ同期の再有効化 | **対象外** | 共通祖先のない履歴に対する自動マージは成立しないため。代わりに `.github/workflows/sync-upstream.yml` を、fork へ書き込まず上流更新（新コミット／履歴置き換え）を検知して Issue 通知するだけの監視ジョブへ置き換える（2026-12-02 16:12:53 JST 承認） |
| 既存 `main` 履歴の書き換え・force push | **禁止** | 既存履歴と PR / Issue の追跡性を維持するため |

## 3. 移植先ブランチの決定

**方針 B における主たる移植先（PR のマージ先）は `main` とする。**
`feature/multi-machine-publish` への追従は、`main` へのマージ後に必要に応じて別 PR で行う（今回の承認スコープは `main` 反映までとし、`feature/multi-machine-publish` 追従・本番 deploy は別途承認を得て実施する）。

### 根拠

1. **過去実績との整理と新運用の明確化**: 従来の自動同期時代（PR #17 / #18）は、上流 `6892e75` を `main`（`9db556b`）と `feature/multi-machine-publish`（`7640d9b`）へそれぞれ個別に統合する並行 PR 運用だった（`9db556b` は `7640d9b` の祖先ではない）。選択移植へ移行するにあたり、以後は既定ブランチ `origin/main` を正本の移植先として先に更新し、必要な変更だけを `feature/multi-machine-publish` へ追従する運用へ統一する。
2. **既定ブランチの陳腐化防止**: `feature/multi-machine-publish` のみを移植先にすると既定ブランチ（`origin/HEAD -> origin/main`）が陳腐化し、フォークの基準点と実態が乖離する。
3. **本番系統との役割分離の明示**: 本番稼働系統（D1 `pages` / `publish_locks`、複数マシン publish、`workers/internal`）は `feature/multi-machine-publish` 側にある。`main` を正本の移植先としつつ、本番反映には `feature/multi-machine-publish` への追従と別途の deploy 承認が必要であることを明記することで、`main` マージだけで本番へ載ると誤認する事故を防ぐ。
4. **共通部分の追従容易性**: `web/` や `src/bundle.ts` のページ埋め込み処理は `origin/main` と `origin/feature/multi-machine-publish` の差分が最小限（`src/bundle.ts` では `BuiltPage.visibility` のみ）であり、`main` へ入れた実装を後から `feature/multi-machine-publish` へ安全に追従できる。

## 4. 上流 1.0 の機能棚卸しと初回移植候補の選定

fork 両ブランチ（`origin/main` `9db556b`・`origin/feature/multi-machine-publish` `7640d9b`）と上流 `upstream/main`（`b9b5dea`）の実コードを照合した結果を以下に示す。

| 機能（上流 1.0 ソース） | fork の現状（実測） | 上流 1.0 固有の差分・追加価値 | 判定 |
|---|---|---|---|
| **フォルダ名コピー補助**（`shell/copy-name.js`、`scripts/build.mjs` の条件付き埋め込み） | **未実装**（`origin/main`・`origin/feature/multi-machine-publish` ともに `data-copy` 0 件） | `[data-copy]` ボタンを含む HTML にクリップボードコピー用スクリプトをビルド時インライン埋め込み（当フォーク移植時は自前処理要素へ `data-copy-handled` 属性を付ける明示マーカーへ一本化、`</script`・`</body` 混入防止チェック付き）。閲覧面の厳格な CSP に適合し Worker / D1 / R2 変更不要 | **初回移植候補（採用）** |
| **OGP 実機検証スクリプト**（`scripts/check-og.mjs`） | **未実装**（OGP 生成は `src/bundle.ts` にあるが、配信 URL をクローラー UA で検査する CLI がない） | `Twitterbot/1.0` で公開/共有 URL の `og:title` / `og:description` / `og:image` / `twitter:card` と画像実在を機械検証。Cloudflare 向けに `INSTANCE_DIR` / `SHARE_ORIGIN` 依存を置換して `scripts/check-og.mjs` として移植 | **第 2 弾移植（実施）** |
| **共有 URL の期限延長**（`scripts/share-extension.mjs`・`share-extend.mjs`） | **未実装**（`extend` 関連 0 件） | 配布済み共有 URL のまま期限を延長。Cloudflare 版は `workers/content` が現在 D1 / KV バインディングを持たないため、Worker バインディング＋永続ストア設計を伴う中規模設計が必要 | 将来候補（別途設計） |
| **速報版ステージ帯**（`scripts/page-stage.mjs`） | **未実装** | `<meta name="brief-stage" content="preview">` 付きページへの検査前帯挿入。上流は AWS S3・Puppeteer・macOS Chrome 前提の 3 段ワークフローと結合しているため切り出し設計が必要 | 将来候補（別途設計） |
| **本文幅拡張＋SVG 図文字サイズ調整**（`shell/page-widen.js`） | **実装済み**（`web/mobile-tables.js:9–68` に同一ロジックが存在し、`src/bundle.ts` がインライン埋め込み済み。両 fork ブランチで blob `a06969c6` 一致） | 上流 1.0 は `mobile-tables.js` から別ファイルへ分割したのみで機能差分なし | **移植不要（実装済み）** |
| **サイトテーマ `glass`**（`shell/themes/glass.css`） | **同等実装済み**（`themes/site/light.css` が同一の `#f1fafc` すりガラス調テーマ。`src/theme.ts` で既定適用） | テーマ名が `light` → `glass` に変わり、フォント指定・グラデ角度がわずかに異なるのみ | **移植不要（同等実装済み）** |
| **保管庫からの復帰コマンド**（`scripts/revive.mjs`） | **実装済み**（`src/cli.ts:63–68`・`src/publish.ts:455`・`docs/retention.md:39` に `html-share page revive <slug> [--days 14] [--no-publish]` あり） | 上流 1.0 は DynamoDB 索引（`pageIndex: live`）向けの分岐を追加しているが、Cloudflare 0.3.0 系の設定ベース運用では既存 CLI で同等機能を提供済み | **移植不要（実装済み）** |
| **`signedViews`**（`b9b5dea`） | 未実装 | AWS CloudFront 署名付き Cookie 固有 | **対象外** |
| **エンジン／インスタンス分離**（`d3e115f`） | 未実装 | CLI・設定・生成物全体の全面再設計 | **別見積（初回対象外）** |

### 初回移植候補に `copy-name.js` を選んだ理由

1. **fork に未実装であることが実測済み**: `origin/main`・`origin/feature/multi-machine-publish` のいずれにも `data-copy` 処理は存在しない。
2. **既存アーキテクチャへの完全適合**: 当フォークの `src/bundle.ts`（`injectMobileHelpers`）は、閲覧面の厳格な CSP（`script-src 'unsafe-inline' data:`・`connect-src 'none'`）に合わせて `web/fig-zoom.js` 等を条件付きで `</body>` 直前にインライン埋め込みしている。`web/copy-name.js` も `data-copy=` を含むページにだけ条件付き埋め込みする同型設計で自然に統合でき、Worker / D1 / R2 の変更を一切要しない。
3. **明示マーカーによる互換・移行契約とテスト容易性**: ページ側が自前で `[data-copy]` のクリック処理を実装する場合は対象要素に `data-copy-handled` 属性を付ける契約とし、補助スクリプトは `data-copy-handled` 付き要素をスキップする（fork 既存ページに `[data-copy]` 自前処理は存在しないため、スクリプト内容の推定やグローバル監視を行わず明示マーカーへ一本化する）。`</script`・`</body` 混入防止チェックおよびコピー失敗時表示も含めてユニットテストで自動検証できる。
4. **両ブランチでの互換性**: `src/bundle.ts` の `injectMobileHelpers` 周辺は `main` と `feature/multi-machine-publish` で同一であり、将来の追従移植で競合しにくい。

## 5. 進め方

1. 本方針文書を PR として提出し、`luna` のレビュー PASS を得た後に `main` へマージする。
2. マージ後、Issue #19・Issue #20 に経緯・共通祖先なし・方針 B の採用・本書へのリンクをコメントして close する。
3. 初回移植候補（`web/copy-name.js` の追加、`src/bundle.ts` への条件付きインライン埋め込み＋ユニットテスト）を別ブランチ・別 PR として実装し、`luna` のレビュー PASS を得た後に `main` へマージする。
4. デプロイおよび `feature/multi-machine-publish` への追従は本スコープ外とし、必要時に統括経由で別途承認を得る。
