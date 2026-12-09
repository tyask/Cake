# Cake

個人用・二人用の家計をワークスペース単位で管理する、Next.js製のレスポンシブWebアプリです。

## 主な機能

- [Googleログインと管理者による利用者管理（通常利用者は二人まで）](docs/detail-design.html#auth)
- [個人用・共有用ワークスペースの管理と招待リンクによる参加](docs/detail-design.html#api)
- [取引明細の追加・直接編集・自動保存](docs/detail-design.html#client)
- [レシート写真から日時・取引先・金額・メモを入力し、履歴からカテゴリを補完](docs/detail-design.html#photo-transactions)
- [明細の絞り込みと画面の手動更新](docs/detail-design.html#client)
- [明細の一括削除・共有費ルールの適用](docs/detail-design.html#client)
- [毎月指定日の定期支払い](docs/detail-design.html#recurring-payments)
- [PayPay CSVのプレビュー・カテゴリ設定と履歴からの補完・取込・重複確認](docs/detail-design.html#domain)
- [取込者ごとの最近のCSV取込履歴](docs/detail-design.html#import-history)
- [取引先ごとの費用区分・負担割合のデフォルトルール](docs/detail-design.html#client)
- [明細ごとの負担割合に基づく清算額の計算](docs/detail-design.html#domain)
- [清算完了と清算履歴](docs/detail-design.html#domain)
- [前月明細・現在の未精算を毎月1日にGmailから送信する月次メール](docs/monthly-email.md)
- [対象者・費用区分を選べる負担額のカテゴリ構成比・月別推移・前期間比較](docs/detail-design.html#analytics)

操作・計算ルールやAPI・DBの仕様は[詳細設計書](docs/detail-design.html)、全体構成や画面概要は[基本設計書](docs/design.html)を参照してください。

iPhoneでのPayPay共有ショートカットとCSV貼り付けの確認方法は、
[iPhoneからのPayPay CSV取込・実機検証手順](docs/iphone-paypay-import.md)を参照してください。

## 技術構成

- Next.js 16 / React 19 / TypeScript
- Node.js 24 / npm（ローカル・Actionsの検証版は [.node-version](.node-version)）
- Auth.js（Google OAuth）
- Neon PostgreSQL 18以上（UTF8）
- Vercel
- OpenAI Responses API（写真からの明細入力）
- Gmail API（月次メール、送信者専用のOAuth認可）

データ取得・DBクエリログの仕様は[詳細設計書のRepository・データ取得設計](docs/detail-design.html#repository)を参照してください。

「明細を追加」のカメラボタンから、レシート写真1枚を1取引として読み取れます。
スマートフォンでは背面カメラの起動を優先し、ブラウザによって画像選択になります。
読み取った取引日時・取引先・税込合計金額・商品名などのメモを入力欄へ反映し、カテゴリは既存の確認済み支払い履歴から補完します。
読めない項目と手動で選択・解除したカテゴリは保持します。
再撮影した場合、手動で変更していないカテゴリは新しい取引先の候補に更新し、候補がなければ未分類に戻します。
日付だけ読めた場合は入力中の時刻を保持し、確認を案内します。
解析結果を確認・修正して「追加する」を押すまで、明細は保存しません。

写真はOpenAIへ送信して解析します。Cake側では写真を永続保存せず、OpenAIには`store: false`で要求します。
これはOpenAI側のデータ保持がすべてなくなることを意味しません。
JPEG・PNG・WebPの原本20MiB以下を受け付け、ブラウザで長辺2048px以下・3MiB以下のJPEGへ変換して送信します。
HEICなどの非対応形式はJPEG等へ変換してから選択してください。
解析中もモーダルを閉じられ、解析失敗時は入力内容を保持して手入力を続けられます。

明細の取引先は表示用の値を保持し、NFKC・小文字化・空白整理による照合用の値をDBの生成列へ保存します。
手入力・CSV・定期支払いなどの保存経路で同じSQL関数を使い、既存明細もmigrationで補完します。
照合規則と互換性は[取引先の照合用正規化](docs/detail-design.html#merchant-normalization)を参照してください。

CSVの「カテゴリ自動補完」は、チェック状態に関係なく登録可能な未分類行へ候補を設定します。
同じワークスペース・正規化後の取引先に一致する確認済み支払い履歴の最新30件から最多カテゴリを選び、同率なら最新の履歴を優先します。
設定済みカテゴリは保持し、結果は登録前に変更できます。
「確認して登録」で最終値を保存し、カテゴリ付き明細を次回の補完に利用します。

取込ページの最下部には、選択中の家計・ファイル形式について、取込者ごとに最新5件の履歴を新しい順に表示します。
PC・スマホとも日時・ファイル名・取込者・登録件数を1履歴1行の表で確認できます。
ファイル名を押すと、その取り込みに紐づく明細をポップアップで確認できます。
明細は現在の保存値を表示し、削除された明細は含みません。
登録成功後は履歴を再取得し、保存中に別の画面・家計へ移動して戻った場合も完了した取り込みを反映します。
保存後に家計情報の再取得だけが失敗した場合は、保存済みであることを案内します。
CSV原本や失敗・キャンセルした取り込みは保存しません。

集計画面では清算済みを含む支払いの負担額を確認できます。
対象者・共有費／個人費・カテゴリ階層は取得済みの集計結果から切り替えます。

ソースは実行場所と用途で分けています。依存方向と各境界の責務は[詳細設計書の実装構成](docs/detail-design.html#architecture)を参照してください。

| 配置 | 用途 |
| --- | --- |
| `app/`・`components/` | 画面、Route Handler、UIと画面状態 |
| `lib/client/` | 取得・保存制御、応答反映、ブラウザ保存 |
| `lib/server/` | 認証、HTTP境界、用途別サービス、DB store・接続 |
| `lib/shared/` | 型、定数、`schemas/`、CSV変換・割合・清算などの共通計算 |
| `scripts/` | `task/`・`preview/`・`build/`・`db/`・`cloud/`・`tooling/`・`qa/db/`・`qa/windows/` の運用処理 |
| `tests/` | `shared/`・`client/`・`server/`・`tooling/` の回帰と `architecture/` の依存境界検査 |

## ローカルセットアップ

### DB接続なしの開発・テスト

WSL2/Linux、Codex CloudまたはWindowsネイティブで、
[.node-version](.node-version) に記載したNode.js・npm・Git・GitHubの認証・公式Playwright Chromiumを使います。
環境ごとに独立したclone/worktreeを用意し、依存・build成果物・環境ファイル・資格情報を混ぜません。
GitHubは既存本人認証済みgh、Cloudでは連携された権限を使います。

- WSLは[WSL開発・ブラウザ検証](docs/wsl-development.md)でLinux版ツール・認証・実行方法を確認してください。
- Codex Cloudは[Cloud開発・ブラウザ検証](docs/cloud-development.md)で外部DBなしのCake起動、ブラウザQA、
  既存Actionsへの引継ぎを確認してください。
- WindowsのPowerShellは `npm.cmd` / `npx.cmd` を使います。
  QAの認証は[Windows QA手順](docs/windows-qa-credentials.md)を参照してください。

```bash
npm run check:node
npm ci
npx --no-install playwright install chromium
npm run check:fast
npm test
npm run build
```

`npm test` は `tests/` 配下のテストと依存境界検査を再帰的に実行します。
ローカルfixture・PGlite・スタブ等を使い、実DBへ接続しません。
Chromium fixtureも実Cake全体のE2Eとは別です。

最終commitのSHA・clean状態・各コマンドの時間を記録します。
文書だけの変更はリンク・コマンド・実装との整合性を確認し、必要な検証を選びます。

ローカルとActionsは `.node-version` の完全版を共用します。
`npm run check:node` は依存の導入前にも使え、版が異なれば停止します。
Vercelの実行環境は `engines.node` の24系を使い、minor/patchはproviderが管理します。

日常の確認は `npm run check:fast`（Node版・lint・型・依存境界・文書参照）を使えます。
対象領域だけの回帰は `test:shared`・`test:client`・`test:server`・`test:tooling`・`test:architecture` を使い、
最終検証では `npm test` とbuildまで実行します。
文書参照チェックの対象と除外は[開発手順](docs/development-workflow.md#日常の高速確認と文書参照チェック)を参照してください。

### Codex CloudでCake全体を起動・操作する

NodeとオンメモリのPGliteでCakeを起動できます。Docker・外部DB・Google/Vercelの秘密値は不要です。

```bash
npm run setup:cloud
npm run dev:cloud
# dev:cloudをCtrl+Cで停止してから、自前サーバーでブラウザQA
npm run qa:cloud -- --port 3001
```

`dev:cloud`は全migrationと固定の非管理者A/B・共有workspace・架空サンプルを準備します。
再起動するとDBは初期状態へ戻ります。
`qa:cloud`はPC/mobile × A/Bと取引CRUDを確認し、結果を`.cake/cloud/`に保存します。
ポート指定、Chromiumのシステム依存、並列worktree、PRまでの流れは[Cloud手順](docs/cloud-development.md)を参照してください。
正式Previewの証拠とReady条件は既存のものを使います。

以下は外部Neon DBを使ってlocalhostでCake全体を起動する場合の追加準備です。
ログイン後の操作には承認された隔離DB・認証設定・migration/seedが必要です。
通常の回帰テストやCloud起動の前提ではなく、他環境から資格情報をコピーしません。
既存Previewの検証は[開発手順](docs/development-workflow.md)に従ってください。

### 1. Neonを作成

1. [Neon Console](https://console.neon.tech/)で無料アカウントを作成します。
2. 新しいプロジェクトを作成します。リージョンは東京に近いものを選びます。
3. `Connect`から接続文字列をコピーします。

### 2. Google OAuthを作成

1. [Google Cloud Console](https://console.cloud.google.com/)へGoogleアカウントでログインします。
2. 新しいプロジェクトを作成します。
3. Google Auth PlatformのBranding、Audience、Data Accessを設定します。
4. Audienceは開発中なら`External`のテストモードにします。
   基本プロフィール・メールアドレスだけを要求する場合は、[Googleの仕様](https://support.google.com/cloud/answer/15549945?hl=ja)上、
   テストユーザーの一覧に載っていないアカウントも認証できます。
   Cakeの利用者制限は、Googleのテストユーザー設定ではなくCakeのDBで行います。
5. OAuth Clientを`Web application`として作成します。
6. ローカル用のAuthorized redirect URIへ次を追加します。

```text
http://localhost:3000/api/auth/callback/google
```

7. 発行されたClient IDとClient secretを控えます。

ログインで要求する情報は基本プロフィールとメールアドレスだけです。
月次メールの送信者は、ログインとは別の送信専用OAuth clientでGmail送信だけを認可します。
受信者のGoogleログインにGmail権限を追加する必要はありません。

### 3. 環境変数を設定

`.env.example`を`.env.local`へコピーし、値を設定します。

```powershell
if (-not (Test-Path -LiteralPath .env.local)) {
  Copy-Item -LiteralPath .env.example -Destination .env.local
}
```

`AUTH_SECRET`などは対象タスクで承認された手段で設定し、値をチャット・ログ・Gitへ出しません。

```dotenv
DATABASE_URL=Neonの接続文字列
AUTH_SECRET=対象タスク用のランダム値
AUTH_GOOGLE_ID=GoogleのClient ID
AUTH_GOOGLE_SECRET=GoogleのClient secret
AUTH_URL=http://localhost:3000
AUTH_MODE=google
```

Productionで定期支払い・月次メールを実行する場合は、Vercelの環境変数に16文字以上のランダムな `CRON_SECRET` を設定してください。
実行条件・認証・検証方法は[詳細設計書の定期支払い](docs/detail-design.html#recurring-payments)を参照してください。

月次メールは、個人設定で受信をONにした次の毎月1日午前10時ごろ（日本時間）に、登録メールアドレスへ届きます。
前月の収支・現在の未精算を本文にまとめ、前月の全明細と未精算の全明細を二つのCSVで添付します。
初期値はOFFです。送信元Gmailの認可と本番環境変数の設定は[月次メールの設定・運用](docs/monthly-email.md)を参照してください。
実メールの送信はProductionのみで、Preview・Cloudでは模擬送信を使います。

写真から入力する場合は、次のサーバー専用環境変数も設定します。

```dotenv
OPENAI_API_KEY=対象環境用のOpenAI APIキー
OPENAI_RECEIPT_MODEL=gpt-6.1-terra
```

`OPENAI_RECEIPT_MODEL`は省略可能で、既定は`gpt-6.1-terra`です。
指定するモデルには画像入力と厳密なJSON構造化出力の対応、およびそのOpenAIプロジェクトからの利用権限が必要です。
モデルの読取精度・待ち時間・費用は、実際に扱うレシートで比較して判断してください。
APIキー未設定時、写真解析APIは503で利用不可を案内し、通常の手入力は利用できます。

- 通常のローカル開発は、対象worktreeのGit管理外の`.env.local`へ設定し、開発サーバーを再起動します。
- Vercelは対象プロジェクト・対象環境の環境変数へ設定し、その設定を使う新しいDeploymentで確認します。
- `NEXT_PUBLIC_`は付けません。キーをソース・チャット・ログ・検証artifactへ出さないでください。
- `dev:cloud`は外部サービスの秘密値を引き継ぐ構成ではありません。実API検証は通常のローカルまたは対象Previewで行い、他環境の秘密値をCloudへコピーしません。

自動テストの応答スタブ検証と、実APIの読取精度・課金、スマートフォン実機のカメラ起動確認は分けて扱います。
設定と境界の詳細は[写真からの明細入力](docs/detail-design.html#photo-transactions)を参照してください。

### 4. DBとアプリを起動

```powershell
npm.cmd ci
npm.cmd run db:setup
npm.cmd run dev
```

[http://localhost:3000](http://localhost:3000)を開きます。

### 初回ログインと利用者登録

`npm run db:setup`は未適用のマイグレーションを番号順に適用します。
既存DBの更新時にも実行してください。
適用履歴を一度取得して未適用ファイルの本文だけを読み、全適用済みの通常再実行は本文0読込・DB往復2回で完了します。
Previewの初回所有権確保時は全原文の照合も行います。
各migrationはロック下で履歴を再確認し、SQLと履歴を一体で確定します。

取引先の照合用生成列を追加する`019_merchant_normalization.sql`は、既存全明細の値を計算し、テーブルとIndexを書き直します。
適用中は`transactions`の`ACCESS EXCLUSIVE`ロックを保持するため、明細の参照・更新が待機します。
現在のデータ規模では一つの原子的なmigrationとして適用します。

初回の利用者管理マイグレーションで、`t.yasu417@gmail.com`を管理者として登録します。
このアカウントでGoogleログインし、設定の「利用者管理」からもう一人のGoogleアカウントのメールアドレスを登録してください。
権限や利用停止の仕様は[詳細設計書の認証・セッション詳細設計](docs/detail-design.html#auth)を参照してください。

### テストユーザーでログインする

ローカルやVercel PreviewでGoogleアカウントを使わずに共有機能を確認する場合は、対象環境へ次を一度設定します。

```dotenv
AUTH_MODE=test
```

ログイン画面で`テストユーザーA`または`テストユーザーB`を選べます。
どちらも通常のAuth.jsセッションを発行するため、通常ブラウザとシークレットウィンドウを使って、招待や共有ワークスペースを二人の別ユーザーとして確認できます。

ローカルテストでは初回ログイン時に固定ユーザーを登録します。テスト用のDBを準備して、次のコマンドで固定A/Bと参加済みの`テスト共有家計`を登録できます。

```powershell
npm.cmd run db:seed:test
```

固定ユーザーはdummyの`test-a@cake.local`と`test-b@cake.local`です。
Googleログインや実メールは使わず、A/BボタンによるCredentialsログインを使います。
ローカルfixtureは両方非管理者で、固定A/Bは通常アカウント二人の上限に含めません。
Vercel Productionでは、誤って`AUTH_MODE=test`を設定してもテストログインは無効になります。
Preview・ローカル用には、本番と別のテスト用DBを使用してください。

QAのDB初回照合・fixture・migration/seed・同PR更新時のデータ保持は、[開発・QA運用手順](docs/development-workflow.md)に従ってください。

## 開発・QA運用手順

通常の変更依頼は、[開発依頼の完了条件](AGENTS.md#開発依頼の完了条件)に従い、PR作成・検証・Ready化と結果報告まで進めます。
利用者が「PR作成まで」と付け加える必要はありません。
[AI-DLC開発フロー](docs/aidlc-workflow.md)に沿って依頼・計画・Issue・Intent・PRを関連付けます。
記録はAI-DLC Workflows v2の標準構成を使い、Cakeの運用コマンドで管理します。
公式AI-DLCエンジンとの接続を完了したものではありません。
次の順に進めます。

1. 利用者がチャットまたはIssueで依頼します。
2. 既存仕様・実装を調べ、目的・範囲・受入条件・実装と検証の計画をチャットに提示し、利用者の計画承認を得ます。
3. Issueを作成・更新し、GitHubに保存された本文を再取得してURLとともにチャットへ提示し、利用者のIssue本文承認を得ます。
4. Issue本文承認後に専用branch/worktreeを作り、Intentへ計画と両方の承認証拠を別々に記録します。
5. 実装・関連テスト・自己レビューを終え、案件記録をfreezeしてcommitします。
6. 別Agentレビューと指摘への対応・必要な再レビューを行います。文書のみの変更も対象です。
7. 最終SHAでローカル検証を行い、draft PRを作成します。
8. 現在HEADのCI・自動Preview・変更に必要な正式検証を確認してReadyにします。
9. 利用者がmergeした後、Actionsがmain CI・Production・常設Preview・cleanupを確認します。
10. 案件の全確認が成功したらIssueをcloseし、失敗や手動確認が残る場合はopenを維持します。

計画承認とIssue本文承認は別の確認であり、計画承認だけでbranch作成や開発へ進みません。
Issueテンプレートの参照・本文の書式・作成更新前後の照合は、[計画・承認・受入条件](docs/aidlc-workflow.md#計画承認受入条件)に従います。

詳細な要件・計画・判断履歴は`aidlc/`へcommitします。
Issueは案件の要約とリンク、PRは実装と検証結果を残します。
`.cake/`は一時ファイルの保存先としてGit管理対象外のまま使います。

レビューとPRの記載は、次に従います。

- レビュー担当のモデル・推論強度は通常未指定とし、PR本文に最新の要約、PRごとに1件のコメントに詳細を残します。
- PRのタイトル・本文・コメント・レビュー・検証報告は日本語で書きます。
- 「変更内容」は対象機能・変更前後の挙動・主な修正と理由を関連付けて記載します。
- `task:pr`には対応する`--intent`、説明用の`--changes-file`、受入条件とレビュー要約を含む`--verification-file`を指定します。
- 案件を完了するPRには`--completes-issue`を指定します。手動の運用確認が必要なら`--manual-post-merge`を指定します。
- Issueをmerge時に閉じるキーワードはPR本文へ書かず、merge後の確認結果に基づいてcloseします。

Codexが現在HEADのレビュー・検証を揃えてマージ可能と判断したら、追加確認を待たずReadyにし、このチャットで日本語で通知します。
文書のみの変更の検証範囲とReady条件は開発手順を参照してください。
マージは依頼された範囲で別に行います。
Readyは開発・PR検証の完了で、Issueの完了とは区別します。

操作範囲とDB書込、実行前後の対象照合、PR close後の資源削除確認は[開発・QA運用手順](docs/development-workflow.md)にまとめています。
工程ごとのコマンド、実行するworktree、引数の取得元と成功条件は
[開発コマンド](docs/development-commands.md)を参照してください。
WSLは[WSL手順](docs/wsl-development.md)、Codex Cloudは[Cloud手順](docs/cloud-development.md)、
Windowsは[Windows QA手順](docs/windows-qa-credentials.md)を使います。
ローカル自動テスト、CloudのCake操作、実Previewでの画面移動、明細の追加・編集・削除を分けて報告します。

## コマンド

```bash
npm run dev       # 開発サーバー
npm run setup:cloud # CloudのNode確認・依存・公式Chromiumの準備
npm run dev:cloud # オンメモリDB付き開発サーバー
npm run qa:cloud  # CloudのCake起動・PC/mobile A/B・取引CRUD
npm run build     # production build
npm run lint      # ESLint
npm test          # 回帰テスト・依存境界検査
npm run db:setup  # 未適用のDBマイグレーションを適用
npm run db:seed:test # テストユーザーA・Bと共有ワークスペースを登録
npm run mail:retry -- --month YYYY-MM --user-id USER_ID # 明確に未送信の月次メールを対象限定で再実行
```

## PR Preview

Previewの手動操作は下記のnpmコマンドを使います。
作成・状態照合・削除は `scripts/preview/preview-command.ts` を入口としてmainのActionsへ要求し、
PR作成・Ready管理は `npm run task:pr` を使います。

同一repositoryの `codex/*` からmainへのPR作成・更新・再openで、draftを含めて専用Vercel PreviewとNeon Native DBを自動作成・更新します。
PR未作成のpushだけでは作成せず、Vercel Git連携のfeature deployは止めたままmainのActionsで管理します。
PRの受付は`pull_request`、管理処理はmainの`workflow_run`に分け、対象PRと現在HEADをGitHub APIで照合します。
未マージcloseは受付後のcleanup、mergeはmainへのpushからのcleanup・稼働確認・Issue更新へ進みます。
provider資格情報はmain限定Environment `cake-automation`で管理します。
設定と切替時の確認は[Actionsのイベントと資格情報](docs/actions-event-migration.md)を参照してください。
通常の変更依頼には、当該PRの作成・更新と専用DBへのmigration/seedを含めます。
利用者が明示した制限を優先してください。
merge/closeは資源削除を起動するため、通常の変更依頼とは別に対象と影響を含む依頼範囲に従います。

Previewの未使用の「テスト共有家計」には階層付きカテゴリ10件と、当月の `[サンプル]` 明細8件を自動設定します。
A/Bの支払い・個人費・共通費・受け取り・未分類を確認でき、編集・削除した内容はPR更新後も保持します。
入力済み・初期ユーザーや所属を変更済みの環境への追加は省略します。
詳細は[初期化とデータ保持](docs/development-workflow.md#3-自動previewとdb書込)を参照してください。

```bash
npm run qa:status
npm run deploy:preview    # 手動の作成/更新が必要な場合
npm run qa:verify         # Vercel認証を供給済みの環境用
npm run qa:release -- --pr <閉じたPR番号>  # 必要な場合だけcleanupを再要求
```

WSL保存済みVercel認証をメモリ内で使う方法は[WSL手順](docs/wsl-development.md)を参照してください。
通常の正式検証はPC/mobile × A/Bの画面移動とAPI/runtime確認です。
明細追加などの業務更新は依頼範囲に応じた別テストで確認します。
認証後のホーム/ `GET /api/app` だけでも初期workspace・membershipをINSERTし得るため、HTTP GETをDB無変更の保証にしません。

close後は自動cleanupの成否に加え、削除前に記録した全Deployment ID・DB branch/endpointの直接GET不在と一覧の再照合を確認します。
DB側の照合はActions内の既存資格情報で行えます。
失敗・未確認を削除成功と扱わず、main merge・Production操作・追加削除は依頼範囲を確認してください。
