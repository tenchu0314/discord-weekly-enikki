import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { getConfig, isDryRunEnabled, loadDotenv } from "./config.js";
import {
    createDiscordClient,
    getTargetPeriod,
    collectAllMessages,
    formatMessagesForSummary,
    postSummary,
    resolveAttachmentFilename,
} from "./discord.js";
import { generateSummary } from "./summarizer.js";
import { generateImage } from "./imageGenerator.js";
import { redactSecrets } from "./retry.js";

/**
 * CLI 引数と環境変数から実行オプションを解析する
 * @param {string[]} [argv=process.argv.slice(2)]
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {{ dryRun: boolean, outputPath: string | null }}
 */
export function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
    let cliDryRun = false;
    let cliOutputPath = null;

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--dry-run") {
            cliDryRun = true;
        } else if (arg === "--output") {
            const next = argv[i + 1];
            const trimmed = typeof next === "string" ? next.trim() : "";
            if (!trimmed || trimmed.startsWith("--")) {
                throw new Error("--output オプションには出力ファイルパスを指定してください。");
            }
            cliOutputPath = trimmed;
            i++;
        } else if (arg.startsWith("--output=")) {
            const value = arg.slice("--output=".length).trim();
            if (!value) {
                throw new Error("--output= オプションには出力ファイルパスを指定してください。");
            }
            cliOutputPath = value;
        } else {
            throw new Error(`不明なオプションです: ${arg}`);
        }
    }

    const envOutputPath = (env.OUTPUT_IMAGE_PATH ?? "").trim() || null;

    return {
        dryRun: cliDryRun || isDryRunEnabled(env.DRY_RUN),
        outputPath: cliOutputPath ?? envOutputPath,
    };
}

/**
 * メイン処理
 * 1. 設定とCLI引数を検証
 * 2. Discordにログイン
 * 3. 過去1週間の会話を収集
 * 4. Gemini APIでまとめを生成
 * 5. Nano Banana 3で画像を生成
 * 6. 指定チャンネルに投稿（DRY_RUN 時はローカル保存して投稿スキップ）
 * 7. Discordクライアントを切断して終了
 */
export async function main() {
    console.log("🚀 Discord 週間絵日記 Bot を開始します...\n");

    let client;

    try {
        // 1. 先に CLI 引数の構文のみ検証し、明示的な --dry-run 指定は .env (DRY_RUN=false) より優先させる
        const cliOnly = parseCliArgs(process.argv.slice(2), {});
        if (cliOnly.dryRun) {
            process.env.DRY_RUN = "true";
        }

        // 2. .env を読み込んでから最終的な DRY_RUN / OUTPUT_IMAGE_PATH を確定する（CLI 引数が優先）
        loadDotenv();
        const { dryRun, outputPath } = parseCliArgs(process.argv.slice(2), process.env);

        // CLI --dry-run / .env DRY_RUN=true のいずれでも postSummary() の多層防御ガードを確実に有効化する
        if (dryRun) {
            process.env.DRY_RUN = "true";
            console.log("🧪 DRY_RUN モードで実行します（Discord への投稿は行いません）");
        }

        // 起動時に環境変数を即時検証（フェイルファスト）
        const activeConfig = getConfig();

        // 1. Discordにログイン
        client = await createDiscordClient();

        // 2. 対象期間を計算
        const { start, end } = getTargetPeriod();

        // 3. 全サーバーの会話を収集
        const serverData = await collectAllMessages(client, start, end);

        if (serverData.size === 0) {
            console.log("\n📭 対象期間のメッセージが見つかりませんでした。投稿をスキップします。");
            return;
        }

        // 4. メッセージを整形
        const formattedMessages = formatMessagesForSummary(serverData);
        console.log(`\n📊 合計メッセージ数: ${countTotalMessages(serverData)} 件`);

        // 5. Gemini APIでまとめを生成
        const summary = await generateSummary(formattedMessages);

        // 6. Nano Banana 3で画像を生成
        const imageResult = await generateImage(summary);

        // 7. DRY_RUN 時はローカル保存して終了、通常時は Discord に投稿
        if (dryRun) {
            const defaultFilename = resolveAttachmentFilename(imageResult.mimeType);
            const resolvedOutputPath = path.resolve(outputPath || defaultFilename);
            fs.mkdirSync(path.dirname(resolvedOutputPath), { recursive: true });
            fs.writeFileSync(resolvedOutputPath, imageResult.buffer);

            console.log(`\n💾 DRY_RUN: 生成画像を保存しました: ${resolvedOutputPath}`);
            console.log(
                `📊 技術メトリクス: model=${activeConfig.gemini.imageModel}, ` +
                `textModel=${activeConfig.gemini.textModel}, ` +
                `imageSize=${activeConfig.gemini.imageSize}, ` +
                `thinkingLevel=${activeConfig.gemini.imageThinkingLevel}, ` +
                `mimeType=${imageResult.mimeType}, ` +
                `bytes=${imageResult.buffer.length}, ` +
                `groundingMode=${activeConfig.gemini.imageGrounding}, ` +
                `groundingUsed=${imageResult.grounding.used}, ` +
                `queriesCount=${imageResult.grounding.queries.length}, ` +
                `citationsCount=${imageResult.grounding.citations.length}, ` +
                `suggestionLinksCount=${imageResult.grounding.suggestionLinks.length}, ` +
                `hasSearchSuggestionsHtml=${imageResult.grounding.hasSearchSuggestionsHtml}, ` +
                `groundingToolCount=${imageResult.grounding.groundingToolCount}, ` +
                `searchErrors=${imageResult.grounding.searchErrors}`
            );
            console.log("🧪 DRY_RUN モードのため Discord への投稿をスキップしました。");
        } else {
            await postSummary(client, summary, imageResult);
        }

        console.log("\n🎉 全ての処理が完了しました！");
    } catch (error) {
        console.error("\n❌ エラーが発生しました:", redactSecrets(error));
        process.exitCode = 1;
    } finally {
        // Discordクライアントを切断
        if (client) {
            client.destroy();
            console.log("🔌 Discordから切断しました");
        }
    }
}

/**
 * 全サーバーの合計メッセージ数をカウント
 * @param {Map<string, Array>} serverData
 * @returns {number}
 */
export function countTotalMessages(serverData) {
    let total = 0;
    for (const channels of serverData.values()) {
        for (const { messages } of channels) {
            total += messages.length;
        }
    }
    return total;
}

/**
 * このファイルが直接エントリーポイントとして実行されたかを判定する
 */
function isDirectExecution() {
    if (!process.argv[1]) return false;
    try {
        return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
    } catch {
        return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
    }
}

if (isDirectExecution()) {
    main();
}
