# Discord 週間絵日記 Bot 📰🎨

Discordサーバーの過去1週間の会話を自動でまとめ、**Gemini API (`gemini-4-hydrogen`)** でサマリーを生成し、**Nano Banana 3 (`gemini-nano-banana-3`, Interactions API)** でイラストを生成して、指定チャンネルに投稿するBotです。

## 🌟 機能

- Botが所属する **全サーバーの全テキスト・フォーラムチャンネル** から会話を収集
- **先週日曜12:00 〜 今週日曜12:00** の1週間分のメッセージを取得
- Botの投稿は **自動除外**（循環参照防止）
- **Gemini API (`gemini-4-hydrogen`)** で週間まとめテキストを生成
- まとめテキストから **Nano Banana 3 向けの物語形式イラストプロンプトを自動考案**（2段階生成）
- **Nano Banana 3 (`gemini-nano-banana-3`)** の **Interactions API** でロスレス PNG イラストを生成（デフォルト `1:1` / `2K` / `opaque` / `thinking_level: high` / `store: false`）
- **Google Search グラウンディング（Web検索 + 画像検索）** に対応（デフォルト有効、環境変数で切替可能）
- Gemini API呼び出しエラー時は **指数バックオフで自動リトライ（最大3時間、400/401/403/404 等の復旧不可能なエラーは即時停止）**
- **キャラクター参照画像** によるユーザーの見た目の統一（上限5枚）
- 指定チャンネルに **テキスト + 画像** をセットで投稿（グラウンディング発生時は出典・検索リンクを自動付記）
- **`--dry-run` / `DRY_RUN=true`** による Discord 未投稿でのローカル画像生成テストに対応
- cron で **毎週日曜12:00** に自動実行

## 📁 プロジェクト構成

```text
discord-weekly-enikki/
├── src/
│   ├── index.js          # メインエントリーポイント（CLI --dry-run / --output 対応）
│   ├── config.js         # 設定管理・環境変数バリデーション
│   ├── discord.js        # Discord会話取得・投稿（DRY_RUNガード・出典フッター対応）
│   ├── summarizer.js     # Gemini APIでまとめ生成
│   ├── imageGenerator.js # Nano Banana 3 (Interactions API) で画像生成
│   └── retry.js          # Gemini API リトライ処理（指数バックオフ・秘密情報マスク）
├── test/                 # Node.js 標準テストランナー (node:test) ユニットテスト
├── references/
│   └── characters/       # キャラクター参照画像（任意）
│       ├── MEG.png
│       ├── yusuga.png
│       ├── おっちょこちょい.png
│       ├── にょーそくん.png
│       ├── ふぐ.png
│       └── リンカ.png
├── .env.example          # 環境変数テンプレート
├── .gitignore
├── package-lock.json
├── package.json
└── README.md
```

## 🔄 処理フロー

```text
1. 環境変数・CLIオプションを検証
2. Discordにログイン
3. 全サーバー・全テキストチャンネルおよびフォーラムチャンネルから過去1週間のメッセージを収集
   - Bot投稿は除外
   - フォーラムはアクティブ・アーカイブ済みスレッドを両方対象
   - レート制限対策のウェイト付き
4. 会話ログをGemini API（テキストモデル: gemini-4-hydrogen）に送信し、週間まとめを生成
5. まとめテキストをGemini API（テキストモデル）に送信し、物語形式の日本語イラストプロンプトを考案
6. 考案されたプロンプト + キャラクター参照画像を Nano Banana 3（Interactions API, v1beta）に送信し、PNG イラストを生成
   - ステップ4〜6のGemini API呼び出しに失敗した場合、一時的エラーは指数バックオフでリトライ（最大3時間）
7. まとめテキスト + イラストを指定チャンネルに投稿（2000文字を超える場合は自動分割。DRY_RUN 時はローカル保存して投稿スキップ）
8. Discordから切断して終了
```

## 🚀 セットアップ

### 前提条件

- **Node.js** v22 以上
- **Gemini API Paid Tier**（`gemini-nano-banana-3` は Free Tier 非対応のため Paid Tier の課金設定が必要です）

### 1. Discord Botの作成

1. [Discord Developer Portal](https://discord.com/developers/applications) でアプリケーションを作成
2. Bot セクションで Bot を追加
3. 以下の **Privileged Gateway Intents** を有効にする:
   - **Message Content Intent** ✅
4. Bot Token をコピー
5. OAuth2 > URL Generator で以下の権限でBotを招待:
   - Scopes: `bot`
   - Bot Permissions: `Send Messages`, `Attach Files`, `Read Message History`, `View Channels`

### 2. Gemini API キーの取得

1. [Google AI Studio](https://aistudio.google.com/apikey) で API キーを作成

### 3. 環境変数の設定

```bash
cp .env.example .env
chmod 600 .env
```

`.env` ファイルを編集:

```env
DISCORD_BOT_TOKEN=your_discord_bot_token_here
DISCORD_TARGET_CHANNEL_ID=your_channel_id_here
GEMINI_API_KEY=your_gemini_api_key_here

# 任意: 使用モデル・画像生成設定（未設定時は以下のデフォルト値を使用）
GEMINI_TEXT_MODEL=gemini-4-hydrogen
GEMINI_IMAGE_MODEL=gemini-nano-banana-3
GEMINI_IMAGE_SIZE=2K
GEMINI_IMAGE_THINKING_LEVEL=high
GEMINI_IMAGE_GROUNDING=all
```

### 4. 依存パッケージのインストール

```bash
npm install
```

### 5. 実行・テスト

通常実行（Discord へ投稿）:

```bash
npm start
```

ドライラン実行（Discord には投稿せず、ローカルへ画像保存して検証）:

```bash
node src/index.js --dry-run --output ./weekly-enikki.png
# または環境変数で指定
DRY_RUN=true OUTPUT_IMAGE_PATH=./weekly-enikki.png npm start
```

ユニットテスト実行（環境変数・ネットワーク不要）:

```bash
npm test
```

## 🎨 キャラクター参照画像（任意）

Discordユーザーの見た目をイラスト上で統一したい場合に使用します。
**ファイル名（拡張子なし）= Discordの表示名** で紐づけます。

```bash
# 例: references/characters/ にユーザーごとの画像を配置
references/characters/
├── リンカ.png
├── ふぐ.png
└── にょーそくん.png
```

- まとめテキスト内にファイル名と一致するユーザー名が **登場した場合のみ** 参照画像が渡されます
- 登場しないユーザーの画像は無視されます（不要なAPI負荷を避けます）
- 参照画像からはキャラクターの外見・服装のみを引き継ぎ、参照シートの無地背景はコピーしないよう指示します
- 本プロジェクトでは最大 **5枚** まで渡されます（Nano Banana 3 は合計最大14枚の参照画像に対応しており、Google公式のキャラクター一貫性ガイドラインは最大4キャラクターですが、既存サーバーでの登場人数カバーのため上限5枚を維持しています）
- PNG / JPEG / WebP 形式に対応しています

## ⏰ cron設定（本番運用）

毎週日曜12:00（JST）に実行する場合:

```bash
crontab -e
```

以下を追加:

```cron
0 12 * * 0 cd /path/to/discord-weekly-enikki && /usr/bin/node src/index.js >> /var/log/discord-enikki.log 2>&1
```

> **注意**:
> - cron環境では `PATH` が通常と異なるため、Node.js のフルパス（`/usr/bin/node` など）を指定してください。`which node` で確認できます。
> - サーバーのタイムゾーンが UTC の場合は、`CRON_TZ=Asia/Tokyo` を設定するか UTC 基準（`0 3 * * 0`）で指定してください。

## 🔧 設定オプション

| 環境変数 | 必須 | 未設定時のデフォルト | 説明 |
| --- | --- | --- | --- |
| `DISCORD_BOT_TOKEN` | ✅ | - | Discord Bot トークン |
| `DISCORD_TARGET_CHANNEL_ID` | ✅ | - | まとめ投稿先チャンネルID |
| `GEMINI_API_KEY` | ✅ | - | Google Gemini API キー（Nano Banana 3 は Paid Tier 必須） |
| `GEMINI_TEXT_MODEL` | ❌ | `gemini-4-hydrogen` | テキスト要約・画像プロンプト生成モデル |
| `GEMINI_IMAGE_MODEL` | ❌ | `gemini-nano-banana-3` | 画像生成モデル（Nano Banana 3） |
| `GEMINI_IMAGE_SIZE` | ❌ | `2K` | 生成解像度（`1K` / `2K` / `4K` / `8K`。※ `4K`/`8K` PNG は 10 MiB を超える場合あり） |
| `GEMINI_IMAGE_THINKING_LEVEL` | ❌ | `high` | 画像生成時の思考レベル（`minimal` / `medium` / `high`） |
| `GEMINI_IMAGE_GROUNDING` | ❌ | `all` | Google Search グラウンディング（`all`: Web+画像検索 / `web`: Web検索のみ / `image`: 画像検索のみ / `off`: 無効。`true`/`false` も可） |
| `DRY_RUN` | ❌ | `false` | `true` の場合、Discord への投稿を禁止しローカルへ画像を保存 |
| `OUTPUT_IMAGE_PATH` | ❌ | `./weekly-enikki.<ext>` | `DRY_RUN=true` 時の画像保存先パス（CLI `--output` で上書き可） |

## ⚠️ 注意事項

- Discord APIにはレート制限があります。大量のチャンネルやフォーラムスレッドがある場合、取得に時間がかかることがあります
- Gemini APIのトークン制限により、非常に大量のメッセージがある場合は一部が切り捨てられる可能性があります
- **データ保持（`store: false` とグラウンディング時の30日間保持）**: 画像生成の Interactions API 呼び出しでは `store: false` を明示し、Interactions API 側の55日間サーバー保存を無効化しています。ただし、Google Search グラウンディングが有効な場合、Gemini API 追加利用規約に基づき、Google 側のグラウンディング検証・デバッグ目的でプロンプト・入力・出力が最大 **30日間** 保持されます（Paid Tier DPA 適用・モデル学習には不使用）。なお、Stage 2 に渡されるのは会話ログ原文ではなく Stage 1 で生成した画像プロンプトとキャラクター参照画像のみです
- **Google Search グラウンディングと Discord 上の表示仕様（利用規約に関する注記）**: Google Search グラウンディング（`web_search` / `image_search`）のレスポンスに `search_suggestions`（Google 検索サジェスト HTML/CSS チップ）が含まれる場合、Gemini API 追加利用規約ではそのままの HTML 表示が求められます。Discord メッセージは生の HTML/CSS を描画できないため、本Botではグラウンディングが実際に発動した場合に限り、参照元ページリンクおよび Google 検索リンクを `<url>` 形式のクリック可能な Markdown リンクとして末尾に付記するベストエフォート対応を行っています。厳密な HTML WebView 表示要件が必要な環境では `GEMINI_IMAGE_GROUNDING=off` で無効化できます
- Bot の **Message Content Intent** が有効でないとメッセージ内容を取得できません
- 意図しない `@everyone` / `@here` / ロールメンションの通知を防ぐため、Botの投稿時はメンション展開を無効化しています
- Gemini APIの呼び出し（まとめ生成・プロンプト考案・画像生成）に失敗した場合、指数バックオフによるリトライが最大3時間行われます（`400` / `401` / `403` / `404` 等の復旧不可能なエラーは即時中断）
- キャラクター参照画像のファイル名はDiscordの **表示名と完全一致** する必要があります
