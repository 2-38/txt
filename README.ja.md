[English](./README.md) · **日本語**

<p align="center">
  <img src="./apps/web/static/og.png" width="640" alt="txt — メールアドレスなしで、1枚のテキストを。">
</p>

<h1 align="center">txt</h1>

<p align="center">
  メールアドレスなしで、1枚のテキストを。パスキーで開いて、端末で暗号化されるメモです。
</p>

<p align="center">
  <a href="https://txt.2-38.com"><img src="https://img.shields.io/badge/website-txt.2--38.com-black" alt="Website"></a>
  <img src="https://img.shields.io/badge/spec-1.5-blue" alt="Spec 1.5">
  <img src="https://img.shields.io/badge/auth-passkey%20only-green" alt="Passkey only">
  <img src="https://img.shields.io/badge/encryption-E2EE-brightgreen" alt="E2EE">
</p>

**txt** は [txt.2-38.com](https://txt.2-38.com) のメモです。普段はメインの1枚をすぐに開きます。開けばすぐ書けて、本文と添付（写真・動画・音声）は端末のブラウザーで暗号化されてから送られるため、サーバーには暗号文しか保存されません。

仕様は [`spec.md`](./spec.md) が実装基準です（仕様版 1.5、Web-only）。このリポジトリは **Webとサーバー（Worker）のみ** を実装します。デスクトップ・スマートフォンのブラウザーから利用でき、ネイティブアプリの導入は不要です。開発ルールは [`AGENTS.md`](./AGENTS.md) を参照してください。

## ✨ 特長

- 📄 **メインと追加シート** — 自動で保存・同期され、タイトルやフォルダの管理が要らない。下端の「+」の付いた紙のボタンで白紙を追加し、その左に出るシートの名前から切り替える。追加は非表示分も含め最大8枚。一覧の「整理」で隠したり、また表示したり、1枚ずつ削除したりできる
- 🔑 **パスキーのみ** — メールアドレス・電話番号・パスワードを要求しない。発見可能なパスキー（指紋・顔・端末のロック解除）で開く
- 🔐 **エンドツーエンド暗号化** — パスキーの PRF 出力から導いた KEK でランダムな VaultKey を包む。サーバーは平文・ファイル名・MIME・PRF 出力・鍵を受け取らない
- 🖼️ **暗号化添付** — 写真・動画・音声をファイルごとにチャンク暗号化し、Range 配信で読み戻す
- 🌐 **日本語／英語UI** — 初回はブラウザー言語で自動判定し、「その他」メニューからいつでも切り替え可能。選択は端末に保存される
- 📱 **レスポンシブ** — モバイルブラウザー、Apple端末のWebAuthn/PRF、暗号化メディアService Workerに対応

## シートの取り込みと共有

Node.js 24 以降で `node scripts/sheet-link.mjs < memo.txt` を実行すると、UTF-8 の本文（1〜4096 バイト）を読み取って取り込みリンクを標準出力に返します。エージェントはこのリンクを利用者に渡せます。リンクを開いて「追加シートとして取り込む」を選ぶと、パスキーで開いたアカウントに編集可能な追加シートとして保存できます。

追加シートを開き、「その他」→「このシートを共有」から閲覧用または共同編集用のリンクを発行します。共同編集用リンクの相手も同じシートを編集でき、同時に変更した場合は保存する内容を選べます。添付の追加は所有者が行います。共同編集用リンクを発行・差し替えると、所有者が確認できた本文と添付を復元点に保存します。「その他」→「共同編集の前に戻す」で確認・復元し、共有リンクをまとめて無効にできます。発行したリンクは「このシートを共有」から個別に無効にできます。リンク自体がアクセス権なので、渡す相手を確認してください。

## 🔐 暗号化の仕組み

| 層 | 内容 |
| --- | --- |
| パスキー（WebAuthn + PRF） | PRF 出力は端末の外に出ない |
| 鍵暗号化鍵（KEK） | PRF 出力から HKDF で導出 |
| VaultKey | ランダムな32バイト鍵。サーバーには KEK で包んだ形でのみ置かれる |
| 本文・メディア | クライアント側で AES-GCM 暗号化。サーバーは D1 / 非公開 R2 に暗号文を保存 |
| 復旧キー | 登録時に一度だけ表示される `TXT1.` 形式の鍵。パスキーを全て失くしたときの唯一の戻り道 |

セッションは Cookie のみ。保存は ETag の CAS と mutationId で行い、2台の端末が黙って上書きし合うことはありません。競合は表示され、利用者が決めます。

> [!NOTE]
> サーバーは平文を検証できません。内容の検証はすべてクライアント側で行い、サーバーはそれを信用しない前提で書かれています。

## 🧱 構成

| 領域 | 実装 |
| --- | --- |
| ホスト / WebAuthn RP ID | `txt.2-38.com` |
| サーバー | Cloudflare Workers + Hono |
| データ | D1（認証情報・暗号文・同期状態）、非公開 R2（暗号化添付） |
| ログイン | メール・電話・パスワードを要求しない発見可能なパスキー |
| 暗号化 | PRF 由来の KEK で包んだ VaultKey によるクライアント側 E2EE |
| Web | HTML/CSS/JavaScript + 最小限の ProseMirror |
| 保存・同期 | 条件付き HTTP 更新（ETag）/ 短周期ポーリング / BroadcastChannel 補助 |

```
apps/
  web/          # エディター、WebAuthn/PRF、暗号ワーカー、メディア Service Worker、同期
  worker/       # Hono ルーティング、認証、D1、R2、清掃、セキュリティヘッダ
packages/
  protocol/     # Encode、HKDF/AES-GCM 契約、鍵導出、共通文書モデル、テストベクトル
migrations/     # D1 スキーマ
tests/
  protocol/     # 暗号契約の既知入力/期待出力
  editor/       # 文書モデルとメディア挿入の規則
  worker/       # Worker 統合テスト（実際の D1/R2 バインディング）
  e2e/          # 実ブラウザー E2E（CDP 仮想認証器 + PRF）
config/         # ローカル開発用 wrangler 設定
scripts/        # dev サーバー起動、本番スモーク
```

## 🚀 セットアップ

```bash
npm ci

# ローカル開発（ビルド → D1 マイグレーション → wrangler dev）
npm run dev            # http://localhost:8799

# 検証
npm run check          # typecheck + protocol/editor/Web/security テスト + Worker テスト
npm run build          # Webをビルド
npm run test:e2e       # 実ブラウザー E2E（dev サーバーが動いていること）

# 本番
# マイグレーションが先（新しい Worker が使うため）。動作中の Worker がまだ使う表を消すものだけは、デプロイのあと。
npx wrangler d1 migrations apply txt --remote    # 未適用の D1 マイグレーションを適用（deploy には含まれない）
npm run deploy                                   # ビルド + Worker のデプロイ
bash scripts/smoke-prod.sh
```

> [!TIP]
> `npm run dev` がビルドとサーバー起動をまとめて行うのは、`wrangler dev` がアセットマニフェストを起動時に固定するためです。ビルドだけを先に走らせてサーバーを再起動すると、ハッシュ付きファイル名の不整合（`/` が 500）を避けられます。

## ✅ 実装済みの範囲と、正直な未検証

実装済み（spec §16 のフェーズ1〜3、および 1.4 の多言語対応）:

- **先行検証**: 日本語IME（composition 状態機械）、メディア、Undo、PRF/暗号形式、チャンク暗号文の Range 配信
- **Web基礎**: 登録・復旧・セッション、暗号化本文、共通モデル、CAS、暗号化退避（IndexedDB）
- **Web完成**: 添付、競合、清掃、セキュリティ、公開設定
- **ブラウザー対応**: モバイルのレスポンシブUI、Apple端末のWebAuthn/PRF、暗号化メディアService Worker、Apple-touch iconを維持。対応状況はブラウザー・OS・パスキー保存先の組で確認する
- **オンボーディングと外観（spec §4.1/§4.2/§4.6）**: 「はじめて使う」からの4枚の紹介、登録直後の一度だけの案内、空欄の案内、入口に掛かり、開くと上がる橙色の布、広い画面での中央の本文列（最大720px）、編集面を動かさないアニメーションと `prefers-reduced-motion` 対応
- **シェアと検索（spec §4.6/§14）**: OGP・`summary_large_image` のシェアカード（`npm run brand:images` で画像を生成）、検索掲載の許可と `robots.txt`、「その他」→「txt を紹介する」（アプリのURLだけを共有）
- **多言語対応**: ブラウザー言語の自動判定と手動切替による日本語／英語UI（spec §4.7）

動作を確認できる範囲:

- パスキー登録（residentKey required / UV required / attestation none）+ PRF 実出力
- VaultKey のラップ/解除、復旧キー（`TXT1.` 形式）の生成・検証
- 暗号化文書の ETag 条件付き保存、同一 mutationId の冪等再送、412/409/422 の区別
- チャンク単位の暗号化添付、`Range`/`HEAD`/`206`/`416` の配信、参照中のみ配信
- IME composition 中は確定済みスナップショットのみ同期
- 未参照メディアの 24 時間猶予後の清掃、未完了 multipart の清掃

未実装・未検証（正直な範囲）:

- **実IMEでの手動試験（§17.1/§17.2）**: 自動テストは composition イベント順序と状態機械を検証していますが、macOS/Windows/iOS の実IME、フリック入力、ライブ変換は実機で未確認です。
- **512MiB 動画の実機シーク（§17.5）**: チャンク暗号化と Range 配信は検証済みですが、大容量実ファイルでの実機再生は未実施です。
- **独立したセキュリティレビュー（§6.3）**: 未実施。暗号コンテナーはアプリ固有の設計であり、監査済み標準形式ではありません。
- **本番アカウントでの手動パスキー試験**: 自動E2Eは Chromium の仮想認証器で検証しています。実パスキー（1Password / Apple パスワード等）での相互運用は未確認です。

## ⚠️ セキュリティ上の注意

- サーバーは平文本文・ファイル名・MIME・PRF 出力・VaultKey・fileKey を受け取りません。
- `toJSON()` は送信に使いません（PRF results の漏洩防止）。署名検証に必要なフィールドだけの DTO を組み立てます。
- 平文や鍵を `localStorage` / `sessionStorage` に置きません（IndexedDB には暗号化済みドラフトのみ。`localStorage` に置くのは内容ではない2つの値だけです: UI言語の選択と、巻き戻し検知に使う文書ごとのリビジョン番号）。
- API・暗号文・復号後の応答は `private, no-store`。ハッシュ付き静的資産のみ長期キャッシュします。

## 📄 ライセンス

[MIT](LICENSE)

## Feedback / 要望・不具合報告

不具合報告や機能要望は、人間・AI エージェントのどちらからでも統一窓口へ送れます（個人情報や API キーなどの秘密情報は含めないでください）。

- 仕様・Web 案内: https://kan.2-38.com/feedback
- AI エージェント向けスキル: https://kan.2-38.com/SKILL.md
- 公開 MCP: `https://kan.2-38.com/mcp`（`get_feedback_challenge` → `submit_feedback`、`project: "kandotrun/txt"`）
