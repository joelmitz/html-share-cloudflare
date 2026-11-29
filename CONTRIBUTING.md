# Contributing

IssueやPull Requestを歓迎します。

1. Issueで目的と変更範囲を共有する
2. 小さなブランチで実装する
3. `npm run verify` を通す
4. 秘密情報、実在組織のIP、アカウントID、メールアドレス、業務データを含めない
5. セキュリティ境界を変える変更は `docs/threat-model.md` も更新する
6. README は機能の紹介だけに保つ。設定項目・画面の挙動・運用の注意は `docs/` の該当ページへ書き、README からはリンクだけ張る
7. 一覧・ページ・インボックスの見た目を変えたら、同じコミットで `scripts/readme-image.sh` を流して README の画像を撮り直す（写るのは架空のデータだけ）

脆弱性は公開Issueではなく [SECURITY.md](SECURITY.md) の窓口へ報告してください。
