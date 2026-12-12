# Yakusu

Yakusuは、英語と日本語を左右に並べて表示するmacOS向けの翻訳アプリです。ほかのアプリで文章を選んで⌘Uを押すと、選んだ文章を翻訳します。左右どちらの文も編集でき、変更した一文だけを再翻訳できます。

## 起動とビルド

Apple Silicon搭載のMac、macOS 27、Node.js 26、npm、Xcode Command Line Toolsを使います。

```sh
npm ci
npm run dev
```

`npm run dist` で `dist/mac-arm64/Yakusu.app` を作成できます。アプリはローカルで自己署名し、公証は行いません。`npm run install:app` を実行すると、起動中のYakusuを終了し、`/Applications/Yakusu.app` をビルドしたアプリに入れ替えて起動します。

ほかのアプリで選択した文章を取り込むには、Yakusuの設定からシステム設定を開き、「デバイスの制御とデータへのアクセス」でYakusuを許可してください。開発版とビルドしたアプリでは、別々に許可が必要な場合があります。

## ChatGPTプランで翻訳する

1. ⌘, で設定を開き、「翻訳方法」で「ChatGPTプラン」を選びます。APIキーも登録済みアカウントもない場合は、初回起動時にこの画面が開きます。
2. 「ChatGPT で続行」を押し、ブラウザでサインインしてYakusuにプランの利用を許可します。
3. Yakusuに戻り、モデルを選んで「保存する」を押します。

[OpenAIの公式サインイン](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)を使うため、APIキーは不要です。利用できるモデルはアカウントやワークスペースの設定によって異なります。利用許可を見送った場合は、同じアカウントで「ChatGPT で続行」を押すと改めて許可できます。

画面上部の「使用量」を押すと、[ChatGPTの利用状況](https://chatgpt.com/settings/usage)が開きます。[クレジットの使用を許可している場合](https://help.openai.com/ja-jp/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites)は、プランの利用枠を使い切った後にクレジットを消費することがあります。**上限に達したときや翻訳に失敗したときも、APIキーや別のアカウントには自動で切り替わりません。**

複数のアカウントを使う場合は、設定の「アカウント」で登録を選ぶか、「別のアカウントを追加」からサインインします。利用枠の共有や上限回避のための切り替えは[OpenAIの利用規約](https://openai.com/ja-JP/policies/sign-in-with-chatgpt-terms/)で禁止されています。

### サインアウトと登録の削除

「サインアウト」を押すとトークンの失効を要求し、このMacからトークンを削除します。次回のサインイン用に残る表示情報と登録IDは「このMacから登録を削除」で消せます。ChatGPT側の連携を解除するには、ChatGPTの「設定」→「セキュリティとログイン」でYakusuの接続を解除してください。

認証情報を読み込めないときは、キーチェーンのロックを解除して「認証情報を再読み込み」を押してください。復号できなくなった登録は個別に削除できます。使用中の登録を削除すると、翻訳方法を選んで保存するまで翻訳を停止します。

## APIキーで翻訳する

設定の「翻訳方法」で「APIキー」を選び、OpenAIまたはGroqのキーを入力して保存します。APIの利用料はChatGPTプランとは別です。

OpenAIの `gpt-6-luna` を優先します。Groqのキーも設定している場合、訳文が届く前にOpenAIでレート制限や通信エラーが発生すると、同じ原文をGroqの `openai/gpt-oss-120b` に再送することがあります。Groqのキーだけを設定した場合は最初からGroqに送ります。

開発版は `.env` の `OPENAI_API_KEY` と `GROQ_API_KEY` を読みます。キーを含むファイルは公開しないでください。ビルドしたアプリにキーを取り込むには、Yakusuを⌘Qで終了してから次を実行します。取り込みだけでは翻訳方法は変わりません。

```sh
env -u ELECTRON_RUN_AS_NODE dist/mac-arm64/Yakusu.app/Contents/MacOS/Yakusu --import-env "$PWD/.env"
open dist/mac-arm64/Yakusu.app
```

## 操作

かなや漢字を含む文章は英語に、それ以外は日本語に翻訳します。クイック翻訳とアプリを開くショートカットは設定で変更できます。

| キー     | 操作                                         |
| -------- | -------------------------------------------- |
| ⌘U       | 選択中の文章を翻訳                           |
| ⌘⌃J      | ウィンドウを開く・隠す                       |
| ⌘Enter   | 翻訳を開始。設定でEnterに変更可能            |
| Escを2回 | 500ミリ秒以内の連打で翻訳を中断              |
| ⌘C       | 選択部分をコピー。選択がなければ訳文をコピー |
| ⌘N       | 新しい文章を入力                             |
| ⌘,       | 設定を開く                                   |
| ⌘W / ⌘Q  | ウィンドウを隠す / アプリを終了              |

## データの扱い

ChatGPTプランでは原文をOpenAIのResponses APIに直接送ります。APIキーを使う場合の送信先はOpenAIまたはGroqです。一文を再翻訳するときは、文脈として前後の原文と訳文も最大2文ずつ送ります。

設定と認証情報は `~/Library/Application Support/Yakusu/` に保存します。APIキー、ChatGPTのアカウント情報とトークンは、macOSキーチェーンで管理する鍵を使って暗号化します。

`YAKUSU_TRACE=1` で起動すると、翻訳時間、モデル、文字数、結果コードなどを記録します。ChatGPTのリクエストに失敗した場合は、HTTPステータス、リクエストID、エラーコードなども記録します。原文、訳文、APIキー、認証トークン、エラー本文は診断ログに記録しません。

## 開発とテスト

```sh
npm run check
npm run audit
npm run build
node node_modules/electron/install.js
npm run smoke
```

`npm run check` は整形、Lint、型チェック、単体テストを実行します。`npm run smoke` は一時プロファイルと模擬APIを使い、サインイン、翻訳、設定の保存などを確認します。APIキーは不要で、ChatGPTの利用枠も消費しません。

実際のAPIキーで接続を確認する場合は、ビルド後に `.env` にキーを設定し、`npm run live-check -- 1` を実行します。固定の5例文を送信するため、API利用料が発生することがあります。
