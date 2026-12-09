# 月次メールの設定・運用

月次メールは毎月1日午前10時ごろ（日本時間）に、前月の明細と送信時点の未精算をまとめて届ける。
送信には運営者が指定した一つのGmailアドレスを使い、独自ドメインは不要。
利用者ごとのGoogleログインと、運営者のGmail送信認可は別に管理する。

## 利用者の設定とメール内容

- Cakeの「設定」→「個人設定」→「月次メール」で本人の受信をON/OFFにする。初期値はOFF。
- ONにした次の毎月1日から、Cakeへ登録されている本人のメールアドレスに月1通送る。
  OFFにして再度ONにした場合も、次の毎月1日から再開する。
- 送信対象は現在有効で受信ONの利用者。現在所属する全ワークスペースを名前別にまとめる。
- 前月は日本時間の前月1日00:00以上・当月1日00:00未満。
  支払い・収入、個人・共有、精算済み・未精算のすべてを含め、画面と同じ閲覧範囲を使う。
  共有ワークスペース内で相手の個人明細を閲覧できる現行仕様も同じ。
- 現在の未精算は全期間の未精算共有明細。登録済みの未来日付も含め、画面と同じ清算計算を使う。
  前月の収支と現在の未精算は対象期間が異なるため、本文に集計日時を記載する。
- 本文にワークスペースごとの前月の件数・収入・支出・収支、現在の未精算件数・送金方向・金額を載せる。
  対象なし・送金額0円・参加者不足を区別し、個人ワークスペースには共有清算を表示しない。
- 前月の全明細と現在の未精算明細をそれぞれCSV添付する。0件も明記し、件数で黙って省略しない。
  CSVの列はワークスペース・日時・取引先・支払方法・種別・金額・担当者・カテゴリ・個人／共有・負担割合・精算状態。

メール本文とCSVはGmailを経由して登録メールアドレスへ送られる。
清算完了や明細の更新はCakeで行い、メールは集計した時点の状態を表す。
添付をbase64化したMIME全体は25MiB以下。超える場合は明細を省略せず、
`MAIL_MESSAGE_TOO_LARGE` として外部通信前に失敗させる。

## 送信元Gmailの初回設定

この設定は送信者本人が行う。本番送信を開始するための手順であり、コードの導入だけでは認可は完了しない。
Client secret、refresh token、access token、認可コードはチャット・Git・ログ・画面キャプチャ・検証artifactへ出さない。
本番の秘密値をCodex CloudやPreviewへコピーしない。

1. 送信に使うGmailアドレスを決める。月次メールの送信元として使える本人のアカウントを選ぶ。
2. [Google Cloud Console](https://console.cloud.google.com/)で送信用プロジェクトを選び、
   [Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com)を有効にする。
3. Google Auth PlatformのBranding・Audience・Data Accessを設定する。
   送信専用OAuth clientを使い、Data Accessは `https://www.googleapis.com/auth/gmail.send` に限定する。
   Cakeのログイン用 `AUTH_GOOGLE_ID` / `AUTH_GOOGLE_SECRET` と送信者の認証情報を分ける。
4. 長期運用する認可ではExternalの公開ステータスをTestingのままにしない。
   Gmail権限を含むExternalのTestingでは、refresh tokenは通常7日で失効する。
   組織内限定で利用条件を満たす場合はInternal、それ以外はIn productionとし、
   センシティブなスコープの審査・警告・個人利用の例外はConsoleの案内に従う。
   In productionへの変更だけでGoogleの審査が完了したことにはならない。
5. OAuth ClientをWeb applicationとして作成し、初回認可に使うredirect URIを次に設定する。

   ```text
   https://developers.google.com/oauthplayground
   ```

6. [Google公式OAuth 2.0 Playground](https://developers.google.com/oauthplayground/)を開く。
   右上の設定から **Use your own OAuth credentials** をONにし、作成したClient IDとClient secretを入力する。
   Access typeは **Offline**、同意を再取得する設定は **Consent** を選ぶ。
   Playground既定の共有認証情報を使うと、発行されたrefresh tokenは自動失効の対象になるため使わない。
7. Step 1で `https://www.googleapis.com/auth/gmail.send` を指定してAuthorize APIsを実行する。
   送信元として決めたGmail本人でログインし、送信権限を確認して同意する。
8. Step 2で認可コードをtokenへ交換する。refresh tokenが得られたことを確認し、
   値を本番環境の秘密設定へ直接登録する。交換応答をターミナルやログへ貼り付けない。
   refresh tokenがない場合はOfflineとConsent、認可したGoogleアカウントを確認してやり直す。
9. Playgroundの入力・生成tokenを共有資料へ残さず閉じる。
   設定済みのrefresh tokenは、送信時に短期access tokenへ交換される。
   Google側で認可を取り消した場合などは、送信者本人が再認可して本番設定を更新する。

Googleの仕様は[OAuthのoffline access](https://developers.google.com/identity/protocols/oauth2/web-server#offline)、
[refresh tokenの失効条件](https://developers.google.com/identity/protocols/oauth2#expiration)、
[Gmail APIのスコープ](https://developers.google.com/workspace/gmail/api/auth/scopes)を参照する。

## 本番の環境変数

送信専用の値はVercelの対象プロジェクトのProduction環境へ登録し、その設定を使うDeploymentで確認する。
`NEXT_PUBLIC_` を付けない。実送信はVercel Productionかつ通常認証でのみ許可する。
Preview・ローカル・Codex Cloudはテスト用の送信処理で検証し、実Gmail送信は行わない。

| 変数 | 用途 |
| --- | --- |
| `MAIL_GMAIL_CLIENT_ID` | 送信専用OAuth clientのClient ID |
| `MAIL_GMAIL_CLIENT_SECRET` | 送信専用OAuth clientのClient secret |
| `MAIL_GMAIL_REFRESH_TOKEN` | 送信者本人がoffline認可したrefresh token |
| `MAIL_GMAIL_SENDER` | 認可した本人のGmailアドレス |
| `MAIL_APP_URL` | メール内のCakeへのリンクに使う本番のHTTPS origin。パスは `/`、認証情報・query・fragmentは付けない |
| `CRON_SECRET` | Cronと再実行APIのBearer認証。16文字以上のランダムな値を使う |

`CRON_SECRET` は既存の定期支払いCronと共通。
Googleログインの基本プロフィール・メール権限だけでは、Gmail送信は許可されない。
設定不足や送信元の認可失効は送信失敗として記録し、受信ONだけで認可の不備は解消しない。
送信APIでは設定した送信元メールボックスを指定し、その本人の認可で送れることをGmail側でも確認する。
OAuth token取得・Gmail送信の待機上限はそれぞれ15秒。送信処理の内部で自動再試行しない。

## 定期実行と送信履歴

`vercel.json` の `0 1 1 * *` はUTCの毎月1日01:00、日本時間の毎月1日10:00に対応する。
既存の定期支払いCronは日本時間09:00。実際の起動時刻はVercelの実行状況によって前後する。
メールには取得時点の集計日時を表示する。

`GET /api/cron/monthly-email` は `CRON_SECRET` のBearer認証を確認し、
日本時間の月初1日10:00以降に対象者を処理する。任意日時・対象をqueryで上書きしない。
受信設定・利用可否・有効開始月・現在所属を送信直前にも確認する。

`monthly_email_deliveries` は利用者と配信月（当月1日）の組を一意にし、状態・claim・試行回数・固定のエラーコード・Gmailのmessage IDを記録する。
配信月が2027年1月なら、前月明細の対象は2026年12月。
メール本文とCSVを送信履歴へ保存しない。

| 状態 | 意味・再実行 |
| --- | --- |
| `PREPARING` | 対象を確保してメールを準備中。15分を超えた処理は次回実行時に未送信の失敗として回復する |
| `DISPATCHING` | Gmailへの送信を開始した。15分を超えて結果未確定なら次回実行時に `UNKNOWN` にする |
| `SENT` | Gmailの受付成功を記録済み。同じ配信月を再送しない |
| `FAILED` | 失敗を記録済み。明確に未送信で `retryable` のものだけ運用で再実行できる |
| `UNKNOWN` | 送信後の応答喪失などで受付結果が不明。自動・通常の再実行を保留する |
| `SKIPPED` | 受信OFF・利用停止など、送信前の再確認で対象外になった |

DBの記録と外部Gmailへの送信を単一のTransactionで確定することはできない。
同時起動と成功済みの再実行は排他・一意制約で抑止し、送信結果不明のメールを安易に再送しない。
`SENT` はGmailでの受付であり、受信トレイへの配達・迷惑メール判定まで保証するものではない。

## 明確に未送信の失敗を再実行する

Vercel Cronの失敗に自動再試行は期待しない。Productionの運用担当者が、対象月・対象者・送信履歴を確認して行う。
対象本番の `MAIL_APP_URL` と `CRON_SECRET` は承認された秘密設定からプロセスへ渡し、コマンド引数へ秘密値を書かない。

```bash
npm run mail:retry -- --month 2027-01 --user-id USER_ID
```

`--month` は前月明細の月ではなく **配信月**。
コマンドは `POST /api/cron/monthly-email` へ `{ "deliveryMonth": "2027-01", "userId": "USER_ID" }` を送る。
既存の `FAILED` かつ `retryable` の記録だけが対象で、初回送信の新規作成・`SENT`・`UNKNOWN` の再送には使わない。
過去月の再実行でも、本人の現在の有効状態・受信設定・有効開始月・所属を再確認する。
未精算は再集計時点の状態になるため、本文の集計日時を確認する。
成功時のコマンド出力は `sent`・`failed`・`unknown`・`skipped` の件数だけ。
対象外や既処理の場合は送信せず終了するため、HTTP成功やコマンド終了だけで再送完了とせず、
`sent` の件数と対象月の履歴を照合する。失敗・結果不明がある場合はAPIが503を返し、コマンドは失敗終了する。

認可・送信設定を修復した場合は、明確に未送信の失敗だけを対象に再実行する。
設定不足・OAuth拒否・Gmailの明示的な4xx拒否は、原因を修復した後に安全に再実行できる未送信の失敗として扱う。
集計・メール準備中の失敗も、送信前に止まったものは原因を修復してから再実行できる。
送信メッセージ自体の形式不正・容量超過・実送信を許可しない環境は、同じ内容での再実行対象にしない。
送信受付後の応答不明ではGmail送信済みフォルダ等を送信者本人が確認し、
履歴を直接 `FAILED` に書き換えたり、claimを削除して再送したりしない。

## merge後の確認

1. 対象のProduction Deployment・migrationと本番環境変数を確認する。
2. 送信者本人がGmail認可を完了していることを確認する。
3. 利用者が受信をONにし、次の毎月1日の対象となることを確認する。
4. 予定の送信後、対象月の送信履歴と、本人宛ての件名・本文・二つのCSV・Cakeリンクを確認する。
5. 受信者本人がメールの到着を確認する。送信者のGmail受付成功と受信確認を別々に記録する。

自動テスト・Cloud・Previewの模擬送信成功を、本番Gmailの認可完了や実メール到着の証拠として扱わない。
