# Yakusu

Yakusuは、読んでいる文章を選択したまま呼び出せるmacOS向けの翻訳アプリです。⌘Uで選択した文章を取り込み、左に英語、右に日本語を行ごとに並べて表示します。どちらの文もその場で編集でき、修正した文を再翻訳して反対側に反映できます。入力にかなや漢字が含まれていれば英語へ、それ以外は日本語へ翻訳します。

## ChatGPTプランで翻訳する

1. Yakusuで⌘,を押し、「翻訳方法」で「ChatGPTプラン」を選びます。APIキーも登録済みアカウントもない場合は、初回起動時にこの画面が開きます。
2. 「ChatGPT で続行」を押します。ブラウザで使いたいアカウントにサインインし、Yakusuにプランの利用を許可します。
3. Yakusuに戻り、モデルを選んで「保存する」を押します。⌘U、全文翻訳、編集した文の再翻訳に同じアカウントとモデルを使います。

APIキーは不要です。[OpenAIの公式サインイン](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)を使い、このMacで本人が許可したプランの利用枠を消費します。対象プランや利用できるモデルはアカウントやワークスペースの設定によって異なります。プランの利用を許可しなかった場合は、同じアカウントで「ChatGPT で続行」を押すと、改めて許可できます。

別のアカウントを使うには「アカウント」で登録を選ぶか、「別のアカウントを追加」を選んでサインインします。利用枠の共有や上限回避のための切り替えは[OpenAIの利用規約](https://openai.com/ja-JP/policies/sign-in-with-chatgpt-terms/)で禁止されています。

上限に達したら、画面上部の「使用量」から[ChatGPTの利用状況](https://chatgpt.com/settings/usage)を確認してください。[クレジットの使用を許可している場合](https://help.openai.com/ja-jp/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites)は、プランの利用枠を使い切った後にクレジットを消費することがあります。翻訳が失敗しても、APIキーや別のアカウントでは再送しません。APIキーで翻訳するには、「翻訳方法」を「APIキー」に変更して保存します。

「サインアウト」を押すと、そのアカウントのトークンの失効を要求し、このMacからトークンを削除します。次回のサインイン用にアカウントの表示情報と登録IDを残します。連携自体を解除するには、ChatGPTの「設定」→「セキュリティとログイン」でYakusuの接続を解除します。

認証情報を読み込めないときは、キーチェーンのロックを解除して「認証情報を再読み込み」を押します。サインアウトした登録や、復号できなくなった登録は「このMacから登録を削除」で個別に削除できます。削除してもChatGPT側の連携は残ります。使用中の登録を削除した場合は、翻訳方法を選んで保存するまで翻訳を停止します。

## 起動とビルド

Apple Silicon、macOS 27、Node 26、npm、Xcode Command Line Toolsを使います。

```sh
npm ci
npm run dev
```

`npm run check`で整形、Lint、型チェック、ユニットテストを確認できます。`npm run format`で整形できます。

```sh
npm run check
npm run audit
npm run build
npm run dist
npm run install:app
```

アプリのnpm依存にネイティブアドオンはなく、Swiftヘルパーは `npm run helper` でビルドします。パッケージ作成時のnpm依存の再ビルドは無効にしています。ネイティブアドオンを追加する場合は、再ビルドを有効にする前に `node-gyp` と `tar` の互換性を確認します。

アプリは`dist/mac-arm64/Yakusu.app`にできます。公証はしません。`npm run dist`の最後に`scripts/sign.sh`が、`.signing/`に置いた自己署名の証明書でアプリを署名します。証明書は初回に作られ、以後は同じものを使います。ビルドし直して入れ替えます。`npm run install:app`はビルドしたアプリを`/Applications/Yakusu.app`に入れ替えて起動します。実行中のYakusuは先に終了します。`dev`は`.env`の`GROQ_API_KEY`と`OPENAI_API_KEY`を読みます。Electronの初回ダウンロードも行い、開発環境にある`ELECTRON_RUN_AS_NODE`を除いて起動します。

### APIキーで翻訳する

従来の設定では「APIキー」を使います。OpenAIの`gpt-6-luna`を優先し、Groqキーがあれば、OpenAIキーがない場合や、応答の表示前にOpenAI側でレート制限や通信エラーが起きた場合に`openai/gpt-oss-120b`を使います。キーは設定画面で保存できます。ビルドしたアプリへ`.env`から取り込む場合は、Yakusuを終了して実行します。取り込みだけでは翻訳方法は変わりません。

```sh
env -u ELECTRON_RUN_AS_NODE dist/mac-arm64/Yakusu.app/Contents/MacOS/Yakusu --import-env "$PWD/.env"
open dist/mac-arm64/Yakusu.app
```

取り込みに成功すると、保存したキーの名前だけを表示します。Yakusuが起動中の場合は取り込みを中止します。⌘Qで終了してから再実行してください。配布ビルドは環境変数からキーを読みません。キーを含むファイルをリポジトリへ追加しないでください。

## 配布前の確認

macOS CIでは署名前のarm64アプリを組み立て、実行ファイルとElectron Frameworkのアーキテクチャ、同梱のSwiftヘルパー、`app.asar`のmain・preload・rendererを確認します。手元のApple Silicon Macでも、同じビルドの出力を使って確認できます。

```sh
output=$(mktemp -d)
npm run dist:unsigned -- --config.directories.output="$output"
npm run verify:bundle -- "$output/mac-arm64/Yakusu.app"
```

### 署名済みアプリの実機確認

専用のテスト用macOSアカウントで行います。前回の配布版があれば、同じ `.signing/` を使い、前回のコミットでビルドして始めます。`open` の前にネットワークを切り、クリップボードやエディタには固定の試験文字列だけを使います。試験の開始時点では、テスト用アカウントのYakusuにアクセシビリティを許可していない状態にします。

```sh
npm run dist
app="$PWD/dist/mac-arm64/Yakusu.app"
scratch=$(mktemp -d)
profile="$scratch/profile"
mkdir "$profile"
codesign --verify --deep --strict --verbose=2 "$app"
codesign -d --verbose=4 "$app"
codesign -d -r- "$app"
open "$app" --args "--user-data-dir=$profile"
```

1. ウィンドウと設定が開くことを確認します。テキストエディットで `Yakusu capture sample` を選択し、`Yakusu clipboard sentinel` を入れたクリップボードで⌘Uを押します。許可前は設定に権限の案内が出て、選択文は取り込まれず、別の試験用文書にペーストすると元の文字列が残っていることを確認します。
2. システム設定の「デバイスの制御とデータへのアクセス」でこのYakusuを許可します。アプリを終了して同じ `open` コマンドで起動し、設定に権限が有効と表示されることを確認します。テキストエディットに戻って同じ選択と⌘Uを試し、Yakusuの原文欄に選択文が出て、クリップボードは元の文字列に戻ることを確認します。選択を解除して⌘Uを押した場合は、原文が取り込まれず、クリップボードもそのまま残ることを確認します。この時点ではキーは未設定です。
3. Yakusuを⌘Qで終了し、ネットワークを切ったまま、下のコマンドで固定のダミーキーを取り込みます。終了コードが0で `Stored: groq, openai` と出ること、同じプロファイルで起動し直すと設定で両方のキーが「設定済み」と表示されることを確認します。
4. アプリを終了し、同じ `.signing/` で署名した今回の配布候補を同じ `.app` パスへ入れ替えます。初回配布では、手順1〜3を別ビルドで行ってから配布候補に入れ替えます。署名検証を繰り返し、`CDHash` が変わり、指定要件（`designated =>`）が一致することを確認します。ネットワークを切って同じプロファイルで再起動し、システム設定で許可し直さずに⌘Uで選択文を取り込めること、元のクリップボードが復元されること、両方のキーが引き続き「設定済み」であることを確認します。

```sh
printf '%s\n' 'GROQ_API_KEY=yakusu-release-test-groq' 'OPENAI_API_KEY=yakusu-release-test-openai' > "$scratch/test.env"
env -u ELECTRON_RUN_AS_NODE "$app/Contents/MacOS/Yakusu" "--user-data-dir=$profile" --import-env "$scratch/test.env"
open "$app" --args "--user-data-dir=$profile"
```

配布ごとにコミット、macOSのバージョン、署名情報（`CDHash` と指定要件）、CIの実行URL、実機での各確認結果を残し、両方の結果で配布可否を判断します。

## 操作

- クイック翻訳は⌘U。ほかのアプリとキーが重なった場合は、設定で登録状況を確認してキーを変更できます。開発時は`YAKUSU_SHORTCUT='Command+Shift+Y' npm run dev`のように、この起動だけ変えられます。
- アプリを開く・隠す操作は⌘⌃J。⌘Wと閉じるボタンは隠すだけです。⌘Qで終了します。
- 送信は⌘Enter。設定でEnter送信に変えられます。翻訳中も次の文章を送れます。
- 訳文の表示中に⌘Nを押すと、新しい文章を入力できます。
- 中断は右下のボタン、またはEscを500ms以内に2回。Escではウィンドウを閉じません。
- 選択が無いときの⌘Cは訳文をコピーします。文字を選んだ場合は通常のコピーです。
- 設定は右上のボタン、または⌘,。ショートカットのボタンを押してキーを記録できます。

ターミナル外から起動するアプリにも、アクセシビリティの権限が必要です。設定の案内からシステム設定を開き、「デバイスの制御とデータへのアクセス」でYakusuを許可します。開発版とビルドしたアプリでは、権限の扱いが異なることがあります。`.signing/`を消すと証明書が変わり、権限の許可をやり直すことになります。

## データの扱い

ChatGPTプランを選ぶと、原文をOpenAIのResponses APIに直接送ります。編集した文を再翻訳するときは、文脈として前後の原文と訳文も最大2文ずつ送ります。APIキーを選んだ場合の送信先はOpenAIまたはGroqです。

`~/Library/Application Support/Yakusu/`に保存します。

| ファイル                 | 内容                                                                                                        |
| ------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `settings.snapshot.json` | キー操作、外観などの設定と、Electronの非同期safeStorageで暗号化したAPIキー。暗号鍵はmacOSキーチェーンで管理 |
| `chatgpt-accounts.json`  | このMacの登録用ID、アカウントを区別するローカルID、safeStorageで暗号化したアカウント情報とトークン          |
| `window.json`            | 最後に隠したとき・終了したときの位置と大きさ                                                                |
| `app.log`                | ショートカット登録失敗などの短い診断コード                                                                  |
| `trace.jsonl`            | `YAKUSU_TRACE=1`で起動した場合の翻訳時間                                                                    |

`settings.json`と`keys.enc.json`を使っていた場合は、新しい形式へ移行します。移行に失敗した場合は旧ファイルから引き続き設定を読み込み、次回起動時に保存を再試行します。ログイン時の起動は、設定を保存した後にmacOSへ反映します。反映できなかった場合は設定画面に表示し、次回起動時に再試行します。

`YAKUSU_TRACE=1`のとき、ChatGPTへのリクエストが失敗すると、`app.log`にHTTPステータス、エラーの形式、取得できたリクエストIDやエラーコードなどの診断情報も記録します。エラー本文や認証トークンは記録しません。

トレースは1セッション1行です。`times`はショートカット処理または送信処理の開始からのmsで、`captureStart`、`captureEnd`、`windowShown`、`requestSent`、`responseHeaders`、`firstToken`、`done`を記録します。該当しない段階の項目はありません。モデル、文字数、結果コードも記録します。原文、訳文、APIキーは記録しません。`firstToken`は文番号タグを含む最初の本文トークンで、最初に表示された訳文の時刻とは異なります。

```sh
YAKUSU_TRACE=1 YAKUSU_SHORTCUT='Command+Shift+Y' npm run dev
npm run helper
node scripts/helper-smoke.mjs
node node_modules/electron/install.js
npm run smoke
env -u ELECTRON_RUN_AS_NODE npx electron scripts/translation-smoke.cjs
node scripts/import-smoke.mjs
```

GUI、翻訳、キー取り込みのスモークは`npm run build`の後に実行します。それぞれ一時プロファイルを使います。`npm run smoke`では模擬APIで翻訳の基本操作を確認し、設定保存とログイン項目の反映失敗も検証します。

ChatGPTの認証はテスト用の署名鍵とローカルのコールバックで再現します。キーの有無の両方で、利用許可、モデル選択、上限到達、再ログイン、同じメールアドレスのアカウントの切り替えを確認します。キーチェーンの復旧、登録の削除とキャンセル、APIキーへの手動切り替えも確認します。実際のプランは消費しません。

翻訳スモークでは、中断後に遅れて届く応答や、連続した入力に対する画面の表示を確認します。キー取り込みのスモークでは、旧形式からの移行、アプリ起動中の取り込み拒否、再起動後のキー復号を確認します。

## APIキーでの接続確認

モデル、リクエスト形式、応答パーサーを変更したときや、プロバイダの不調を調べるときは、`npm run build` を実行し、`.env` にAPIキーを設定して `npm run live-check` を手動で実行します。固定の5例文を2周試します。1周だけ実行するには `npm run live-check -- 1` を使います。

全ケースが成功すると終了コードは `0` です。翻訳エラー、中断、タイムアウト、空の訳文が1件でもあれば、周回番号、ケース名、理由を表示して非ゼロで終了します。所要時間は診断用です。ケース別の結果、トレース、初回のスクリーンショットは実行ごとに `.measure/live/run-*/` に保存します。

模擬APIで終了コードを確認するには、ビルド後に `node --test scripts/live-check-smoke.cjs` を実行します。
