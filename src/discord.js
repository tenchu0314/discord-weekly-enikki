import { Client, GatewayIntentBits, ChannelType, Events } from "discord.js";
import { config, isDryRunEnabled } from "./config.js";

/**
 * Discord クライアントを作成してログインする
 * @returns {Promise<Client>} ログイン済みのDiscordクライアント
 */
export async function createDiscordClient() {
    const client = new Client({
        intents: [
            GatewayIntentBits.Guilds,
            GatewayIntentBits.GuildMessages,
            GatewayIntentBits.MessageContent,
        ],
        // LLM生成テキスト経由での @everyone / @here / ロールメンション誤爆・悪用を防止
        allowedMentions: { parse: [] },
    });

    await client.login(config.discord.botToken);

    // ready イベントを待つ
    await new Promise((resolve) => {
        if (client.isReady()) {
            resolve();
        } else {
            client.once(Events.ClientReady, resolve);
        }
    });

    console.log(`✅ Botとしてログインしました: ${client.user.tag}`);
    return client;
}

/**
 * 先週日曜12:00 〜 今週日曜12:00 の期間を計算する
 * cron で日曜12:00に実行される想定なので、「今」が今週日曜12:00扱い
 * @returns {{ start: Date, end: Date }}
 */
export function getTargetPeriod() {
    const now = new Date();

    // 今週日曜12:00 (JST) = 実行時刻を end とする
    const end = new Date(now);

    // 先週日曜12:00 (JST) = 7日前
    const start = new Date(end);
    start.setDate(start.getDate() - 7);

    console.log(`📅 対象期間: ${start.toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })} 〜 ${end.toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })}`);

    return { start, end };
}

/**
 * 指定チャンネルから期間内のメッセージを全件取得する
 * Discord API は1回のリクエストで最大100件なのでページネーションが必要
 * @param {import("discord.js").TextChannel} channel
 * @param {Date} start
 * @param {Date} end
 * @param {string} botUserId - 除外するBotのユーザーID
 * @returns {Promise<Array<{author: string, content: string, timestamp: Date}>>}
 */
async function fetchMessagesInPeriod(channel, start, end, botUserId) {
    const messages = [];
    let lastMessageId = null;

    while (true) {
        const fetchOptions = { limit: 100 };
        if (lastMessageId) {
            fetchOptions.before = lastMessageId;
        }

        let fetched;
        try {
            fetched = await channel.messages.fetch(fetchOptions);
        } catch (error) {
            // 権限不足などでメッセージを取得できないチャンネルはスキップ
            console.warn(`  ⚠️ #${channel.name} のメッセージ取得に失敗: ${error.message}`);
            return messages;
        }

        if (fetched.size === 0) break;

        for (const msg of fetched.values()) {
            // 期間より古いメッセージに到達したら終了
            if (msg.createdAt < start) {
                return messages;
            }

            // 期間内かつBotの投稿でない場合のみ収集
            if (msg.createdAt >= start && msg.createdAt <= end) {
                // Botの投稿を除外（循環参照防止）
                if (msg.author.id === botUserId) continue;
                // 他のBotの投稿も除外
                if (msg.author.bot) continue;
                // 空メッセージはスキップ
                if (!msg.content || msg.content.trim() === "") continue;

                messages.push({
                    author: msg.author.displayName || msg.author.username,
                    content: msg.content,
                    timestamp: msg.createdAt,
                });
            }
        }

        // 次のページへ
        lastMessageId = fetched.last().id;

        // レート制限対策: 少し待機
        await sleep(500);
    }

    return messages;
}

/**
 * フォーラムチャンネルの全スレッド（アクティブ＋アーカイブ済み）から
 * 対象期間内のメッセージを収集する
 * @param {import("discord.js").ForumChannel} forumChannel
 * @param {Date} start
 * @param {Date} end
 * @param {string} botUserId - 除外するBotのユーザーID
 * @returns {Promise<Array<{channelName: string, messages: Array}>>}
 */
async function fetchForumMessages(forumChannel, start, end, botUserId) {
    const results = [];

    // アクティブなスレッドとアーカイブ済みスレッドを両方取得
    let allThreads = [];
    try {
        const activeThreads = await forumChannel.threads.fetchActive();
        allThreads.push(...activeThreads.threads.values());
    } catch (error) {
        console.warn(`  ⚠️ [${forumChannel.name}] アクティブスレッドの取得に失敗: ${error.message}`);
    }
    try {
        const archivedThreads = await forumChannel.threads.fetchArchived();
        allThreads.push(...archivedThreads.threads.values());
    } catch (error) {
        console.warn(`  ⚠️ [${forumChannel.name}] アーカイブスレッドの取得に失敗: ${error.message}`);
    }

    for (const thread of allThreads) {
        // スレッドの作成日時が対象期間より明らかに古い場合はスキップ（高速化）
        if (thread.createdAt && thread.createdAt < start) {
            // アーカイブ済みスレッドで最終投稿が期間内の可能性があるためスキップしない
        }

        console.log(`  💬 [${forumChannel.name}] スレッド: ${thread.name} のメッセージを取得中...`);
        const messages = await fetchMessagesInPeriod(thread, start, end, botUserId);

        if (messages.length > 0) {
            messages.sort((a, b) => a.timestamp - b.timestamp);
            results.push({
                channelName: `${forumChannel.name} > ${thread.name}`,
                messages,
            });
            console.log(`    → ${messages.length} 件のメッセージを取得`);
        } else {
            console.log(`    → メッセージなし`);
        }

        // レート制限対策
        await sleep(300);
    }

    return results;
}

/**
 * Botが所属する全サーバーの全テキストチャンネル・フォーラムチャンネルから
 * 対象期間のメッセージを収集する
 * @param {Client} client
 * @param {Date} start
 * @param {Date} end
 * @returns {Promise<Map<string, Array<{channelName: string, messages: Array}>>>}
 *   サーバー名 => チャンネルごとのメッセージ配列のMap
 */
export async function collectAllMessages(client, start, end) {
    const botUserId = client.user.id;
    const serverData = new Map();

    for (const guild of client.guilds.cache.values()) {
        console.log(`\n🏠 サーバー: ${guild.name}`);
        const channelMessages = [];

        // テキストチャンネルを対象にする
        const textChannels = guild.channels.cache.filter(
            (ch) => ch.type === ChannelType.GuildText
        );

        for (const channel of textChannels.values()) {
            console.log(`  📝 #${channel.name} のメッセージを取得中...`);
            const messages = await fetchMessagesInPeriod(channel, start, end, botUserId);

            if (messages.length > 0) {
                // 時系列順にソート（古い順）
                messages.sort((a, b) => a.timestamp - b.timestamp);
                channelMessages.push({
                    channelName: channel.name,
                    messages,
                });
                console.log(`    → ${messages.length} 件のメッセージを取得`);
            } else {
                console.log(`    → メッセージなし`);
            }
        }

        // フォーラムチャンネルを対象にする
        const forumChannels = guild.channels.cache.filter(
            (ch) => ch.type === ChannelType.GuildForum
        );

        for (const forumChannel of forumChannels.values()) {
            console.log(`  📋 [フォーラム] ${forumChannel.name} のスレッドを取得中...`);
            const forumResults = await fetchForumMessages(forumChannel, start, end, botUserId);
            channelMessages.push(...forumResults);
        }

        if (channelMessages.length > 0) {
            serverData.set(guild.name, channelMessages);
        }
    }

    return serverData;
}

/**
 * 収集したメッセージをGemini APIに送るためのテキスト形式に変換する
 * @param {Map<string, Array>} serverData
 * @returns {string}
 */
export function formatMessagesForSummary(serverData) {
    const parts = [];

    for (const [serverName, channels] of serverData) {
        parts.push(`\n===== サーバー: ${serverName} =====\n`);

        for (const { channelName, messages } of channels) {
            parts.push(`\n--- #${channelName} ---`);

            for (const msg of messages) {
                const time = msg.timestamp.toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
                parts.push(`[${time}] ${msg.author}: ${msg.content}`);
            }
        }
    }

    return parts.join("\n");
}

const MAX_GROUNDING_LINKS = 5;
const MAX_GROUNDING_LABEL_LENGTH = 80;

/**
 * MIME タイプに応じて Discord 添付ファイル名を解決する
 * @param {string | undefined} mimeType
 * @returns {string}
 */
export function resolveAttachmentFilename(mimeType) {
    const normalized = typeof mimeType === "string"
        ? mimeType.split(";")[0].trim().toLowerCase()
        : "";

    switch (normalized) {
        case "image/jpeg":
        case "image/jpg":
            return "weekly-enikki.jpg";
        case "image/webp":
            return "weekly-enikki.webp";
        case "image/png":
        default:
            return "weekly-enikki.png";
    }
}

/**
 * Discord Markdown リンクラベル用に改行・角括弧・山括弧・バックスラッシュ・バッククォートを無害化し長さを上限内に収める
 * @param {string} label
 * @param {number} [maxLength=MAX_GROUNDING_LABEL_LENGTH]
 * @returns {string}
 */
function sanitizeMarkdownLabel(label, maxLength = MAX_GROUNDING_LABEL_LENGTH) {
    const cleaned = String(label ?? "")
        .replace(/[\r\n]+/g, " ")
        .replaceAll("[", "(")
        .replaceAll("]", ")")
        .replaceAll("<", "(")
        .replaceAll(">", ")")
        .replaceAll("\\", "/")
        .replaceAll("`", "'")
        .replace(/\s+/g, " ")
        .trim();

    const chars = Array.from(cleaned);
    if (chars.length > maxLength) {
        return `${chars.slice(0, Math.max(1, maxLength - 1)).join("").trimEnd()}…`;
    }
    return cleaned;
}

/**
 * リンク展開抑制用の <url> 記法に安全に埋め込める HTTP(S) URL か判定する（URL自体は改変しない）
 * @param {unknown} url
 * @returns {url is string}
 */
function isSafeHttpUrl(url) {
    return typeof url === "string" && /^https?:\/\/[^\s<>\\]+$/i.test(url);
}

/**
 * グラウンディングが発生した場合のみ Discord 用のコンパクトな出典フッターを構築する
 * URL は <url> で囲みリンクプレビューを抑止しつつ、遷移先URL自体は一切改変しない
 * 各リンクを独立した箇条書き行として出力し、2000文字分割時にリンク途中で切断されないようにする
 * @param {{
 *   used?: boolean,
 *   citations?: Array<{ title?: string, url?: string }>,
 *   suggestionLinks?: Array<{ label?: string, url?: string }>,
 *   queries?: string[],
 * } | null | undefined} grounding
 * @returns {string}
 */
export function formatGroundingFooter(grounding) {
    if (!grounding?.used) {
        return "";
    }

    const sections = [];

    if (Array.isArray(grounding.citations) && grounding.citations.length > 0) {
        const seen = new Set();
        const citationLines = [];
        for (const citation of grounding.citations) {
            if (!isSafeHttpUrl(citation?.url) || seen.has(citation.url)) continue;
            seen.add(citation.url);
            const label = sanitizeMarkdownLabel(citation.title) || sanitizeMarkdownLabel(citation.url);
            if (!label) continue;
            citationLines.push(`- [${label}](<${citation.url}>)`);
            if (citationLines.length >= MAX_GROUNDING_LINKS) break;
        }
        if (citationLines.length > 0) {
            sections.push(`📎 参考ソース:\n${citationLines.join("\n")}`);
        }
    }

    const suggestionItems = [];
    if (Array.isArray(grounding.suggestionLinks) && grounding.suggestionLinks.length > 0) {
        const seen = new Set();
        for (const link of grounding.suggestionLinks) {
            if (!isSafeHttpUrl(link?.url) || seen.has(link.url)) continue;
            seen.add(link.url);
            const label = sanitizeMarkdownLabel(link.label) || sanitizeMarkdownLabel(link.url);
            if (!label) continue;
            suggestionItems.push(`- [${label}](<${link.url}>)`);
            if (suggestionItems.length >= MAX_GROUNDING_LINKS) break;
        }
    }

    if (suggestionItems.length > 0) {
        sections.push(`🔍 Google 検索:\n${suggestionItems.join("\n")}`);
    } else if (Array.isArray(grounding.queries) && grounding.queries.length > 0) {
        const queryLabels = grounding.queries
            .map((q) => sanitizeMarkdownLabel(q))
            .filter(Boolean)
            .slice(0, MAX_GROUNDING_LINKS);
        if (queryLabels.length > 0) {
            sections.push(`🔍 参照クエリ: ${queryLabels.join(" / ")}`);
        }
    }

    if (sections.length === 0) {
        return "";
    }

    return `\n\n${sections.join("\n")}`;
}

/**
 * 指定チャンネルにまとめテキストと画像を投稿する
 * @param {Client} client
 * @param {string} summary - まとめテキスト
 * @param {Buffer | { buffer: Buffer, mimeType?: string, grounding?: any }} imageInput - 生成された画像 Buffer またはメタデータ付きオブジェクト
 * @param {object} [options] - テスト・安全ガード用オプション
 * @param {boolean} [options.dryRun] - 明示的なドライラン指定
 * @param {string} [options.targetChannelId] - 投稿先チャンネルIDオーバーライド
 * @param {number} [options.sleepMs=500] - 分割送信間の待機時間
 */
export async function postSummary(client, summary, imageInput, options = {}) {
    // 多層防御: DRY_RUN 時はいかなる Discord API 呼び出しも行わず即時拒否する
    if (isDryRunEnabled(process.env.DRY_RUN) || options?.dryRun === true) {
        throw new Error("DRY_RUN モードでは Discord に投稿できません");
    }

    const normalizedImage = Buffer.isBuffer(imageInput)
        ? { buffer: imageInput, mimeType: "image/png", grounding: null }
        : {
            buffer: imageInput?.buffer,
            mimeType: imageInput?.mimeType || "image/png",
            grounding: imageInput?.grounding ?? null,
        };

    if (!Buffer.isBuffer(normalizedImage.buffer)) {
        throw new Error("投稿する画像データが不正です。Buffer を指定してください。");
    }

    const targetChannelId = options?.targetChannelId ?? config.discord.targetChannelId;
    const sleepMs = options?.sleepMs ?? 500;
    const channel = await client.channels.fetch(targetChannelId);

    if (!channel || !channel.isSendable()) {
        throw new Error(
            `チャンネル ${targetChannelId} が見つからないか、メッセージを送信できないチャンネルです。Bot がアクセスできるテキストチャンネルIDを確認してください。`
        );
    }

    // Discordのメッセージ文字数制限は2000文字
    const MAX_LENGTH = 2000;
    const header = "📰 **今週のサーバーまとめ**\n\n";
    const allowedMentions = { parse: [] };
    const attachmentName = resolveAttachmentFilename(normalizedImage.mimeType);
    const fullSummary = summary + formatGroundingFooter(normalizedImage.grounding);

    // まとめが長い場合は分割して送信
    if ((header + fullSummary).length <= MAX_LENGTH) {
        await channel.send({
            content: header + fullSummary,
            files: [{ attachment: normalizedImage.buffer, name: attachmentName }],
            allowedMentions,
        });
    } else {
        // まず画像付きヘッダーを送信
        await channel.send({
            content: header,
            files: [{ attachment: normalizedImage.buffer, name: attachmentName }],
            allowedMentions,
        });

        // まとめテキストを分割して送信
        const chunks = splitText(fullSummary, MAX_LENGTH);
        for (const chunk of chunks) {
            await channel.send({ content: chunk, allowedMentions });
            if (sleepMs > 0) {
                await sleep(sleepMs);
            }
        }
    }

    console.log(`✅ チャンネル #${channel.name} にまとめを投稿しました`);
}

/**
 * テキストを指定文字数以内に分割する
 * @param {string} text
 * @param {number} [maxLength=2000]
 * @returns {string[]}
 */
export function splitText(text, maxLength = 2000) {
    const chunks = [];
    let remaining = String(text ?? "").trim();

    while (remaining.length > 0) {
        if (remaining.length <= maxLength) {
            chunks.push(remaining);
            break;
        }

        // 改行の位置で切る（次の1行自体が maxLength 以内に収まるなら行途中での分断を避けて改行位置を優先する）
        let splitIndex = remaining.lastIndexOf("\n", maxLength);
        if (splitIndex > 0 && splitIndex < maxLength * 0.5) {
            const nextNewline = remaining.indexOf("\n", splitIndex + 1);
            const nextLineEnd = nextNewline === -1 ? remaining.length : nextNewline;
            const nextLineLength = nextLineEnd - (splitIndex + 1);
            if (nextLineLength > maxLength) {
                splitIndex = -1;
            }
        }

        if (splitIndex <= 0) {
            // 改行が見つからないか遠すぎる場合はスペースで切る（先頭や前半すぎる位置は避ける）
            const spaceIndex = remaining.lastIndexOf(" ", maxLength);
            splitIndex = spaceIndex > 0 && spaceIndex >= maxLength * 0.5 ? spaceIndex : maxLength;
        }

        // UTF-16 サロゲートペア（絵文字等）の途中で切断しないよう境界を調整する
        if (splitIndex > 1 && splitIndex < remaining.length) {
            const prevCode = remaining.charCodeAt(splitIndex - 1);
            const nextCode = remaining.charCodeAt(splitIndex);
            if (prevCode >= 0xd800 && prevCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
                splitIndex -= 1;
            }
        }

        const chunk = remaining.slice(0, splitIndex).trim();
        if (chunk.length > 0) {
            chunks.push(chunk);
        }
        remaining = remaining.slice(splitIndex).trimStart();
    }

    return chunks;
}

/**
 * 指定ミリ秒だけ待機する
 * @param {number} ms
 */
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
