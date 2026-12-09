import { GoogleGenAI } from "@google/genai";
import { config } from "./config.js";
import { withGeminiRetry } from "./retry.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// プロジェクトルートからキャラクター参照画像のパスを解決
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHARACTERS_DIR = path.join(__dirname, "..", "references", "characters");

// 対応する画像拡張子
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

// Nano Banana 3 は合計最大14枚の参照画像を受け付ける（Google公式のキャラクター一貫性ガイドラインは最大4キャラクター）。
// 本プロジェクトでは既存サーバーのキャラクター網羅性を維持するため上限5枚を維持する。
export const MAX_CHARACTER_REFS = 5;

const MAX_SUGGESTION_LINKS = 5;

let defaultAiClient = null;
let defaultAiClientApiKey = null;

/**
 * デフォルトの Gemini API クライアントを遅延初期化する（API キー変更時は再作成）
 * @param {{ apiKey: string }} geminiConfig
 * @returns {GoogleGenAI}
 */
function getDefaultAiClient(geminiConfig) {
    if (!defaultAiClient || defaultAiClientApiKey !== geminiConfig.apiKey) {
        defaultAiClient = new GoogleGenAI({
            apiKey: geminiConfig.apiKey,
            httpOptions: { apiVersion: "v1beta", timeout: 300_000 },
        });
        defaultAiClientApiKey = geminiConfig.apiKey;
    }
    return defaultAiClient;
}

/**
 * 拡張子からMIMEタイプを返す
 * @param {string} ext - 拡張子（ドット付き、小文字）
 * @returns {string}
 */
function getMimeType(ext) {
    const mimeMap = {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
    };
    return mimeMap[ext] || "image/png";
}

const NAMED_HTML_ENTITIES = Object.assign(Object.create(null), {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: "\"",
    apos: "'",
    nbsp: " ",
});

/**
 * HTML 数値文字参照として安全にデコード可能な Unicode スカラー値か判定する
 * （NUL・C0/DEL 制御文字および UTF-16 サロゲート領域を除外）
 * @param {number} cp
 * @returns {boolean}
 */
function isAllowedCodePoint(cp) {
    return (
        Number.isInteger(cp) &&
        cp >= 0x20 &&
        cp <= 0x10ffff &&
        cp !== 0x7f &&
        !(cp >= 0xd800 && cp <= 0xdfff)
    );
}

/**
 * 基本的な HTML エンティティを単一パスでデコードする（表示ラベル用・二重デコード防止）
 * @param {string} text
 * @returns {string}
 */
function decodeHtmlEntities(text) {
    return String(text ?? "").replace(
        /&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z]+));/g,
        (match, dec, hex, named) => {
            if (dec !== undefined) {
                const cp = Number.parseInt(dec, 10);
                return isAllowedCodePoint(cp) ? String.fromCodePoint(cp) : match;
            }
            if (hex !== undefined) {
                const cp = Number.parseInt(hex, 16);
                return isAllowedCodePoint(cp) ? String.fromCodePoint(cp) : match;
            }
            const mapped = NAMED_HTML_ENTITIES[named.toLowerCase()];
            return mapped !== undefined ? mapped : match;
        }
    );
}

/**
 * まとめテキストに登場するキャラクターの参照画像を読み込む
 * references/characters/ 内の画像ファイル名（拡張子なし）とまとめテキストを照合する
 * @param {string} summary - 週間まとめテキスト
 * @param {string} [charactersDir=CHARACTERS_DIR] - 参照画像ディレクトリ（テスト差し替え用）
 * @returns {Array<{ name: string, mimeType: string, data: string }>}
 */
export function loadCharacterReferences(summary, charactersDir = CHARACTERS_DIR) {
    if (!summary || !fs.existsSync(charactersDir)) {
        return [];
    }

    const files = fs.readdirSync(charactersDir).sort((a, b) => a.localeCompare(b));
    const matchedCandidates = [];

    for (const file of files) {
        const rawExt = path.extname(file);
        const ext = rawExt.toLowerCase();
        if (!IMAGE_EXTENSIONS.has(ext)) continue;

        const filePath = path.join(charactersDir, file);
        if (!fs.statSync(filePath).isFile()) continue;

        // ファイル名（拡張子なし）= キャラクター名
        const characterName = path.basename(file, rawExt);
        if (!characterName) continue;

        // まとめテキストにキャラクター名が含まれているか
        if (summary.includes(characterName)) {
            matchedCandidates.push({ characterName, ext, filePath });
        }
    }

    // 上限を超える場合はファイル読み込み前に先頭から MAX_CHARACTER_REFS 枚まで絞り込む
    let selectedCandidates = matchedCandidates;
    if (matchedCandidates.length > MAX_CHARACTER_REFS) {
        console.warn(`  ⚠️ キャラクター参照が${matchedCandidates.length}件ありますが、上限の${MAX_CHARACTER_REFS}件に絞ります。`);
        selectedCandidates = matchedCandidates.slice(0, MAX_CHARACTER_REFS);
    }

    return selectedCandidates.map(({ characterName, ext, filePath }) => {
        const imageBuffer = fs.readFileSync(filePath);
        const base64Data = imageBuffer.toString("base64");

        console.log(`  👤 キャラクター参照: ${characterName} (${(imageBuffer.length / 1024).toFixed(1)} KB)`);

        return {
            name: characterName,
            mimeType: getMimeType(ext),
            data: base64Data,
        };
    });
}

/**
 * GEMINI_IMAGE_GROUNDING モードから Interactions API の tools 配列を構築する
 * @param {"all" | "web" | "image" | "off"} mode
 * @returns {Array<{ type: "google_search", search_types: Array<"web_search" | "image_search"> }> | undefined}
 */
export function buildGroundingTools(mode) {
    switch (mode) {
        case "all":
            return [{ type: "google_search", search_types: ["web_search", "image_search"] }];
        case "web":
            return [{ type: "google_search", search_types: ["web_search"] }];
        case "image":
            return [{ type: "google_search", search_types: ["image_search"] }];
        case "off":
        default:
            return undefined;
    }
}

/**
 * 開きタグ `<a ...>` の属性部分を 1 パス O(N) で走査し、最初に現れる href 属性値と閉じ `>` の位置を返す
 * @param {string} html
 * @param {number} startIndex - `<a` 直後の空白の次の位置
 * @returns {{ href: string | null, tagEnd: number }}
 */
function parseAnchorOpenTag(html, startIndex) {
    let i = startIndex;
    const len = html.length;
    let firstHref = null;

    while (i < len) {
        while (i < len && /\s/.test(html[i])) i++;
        if (i >= len) return { href: null, tagEnd: -1 };
        if (html[i] === ">") {
            return { href: firstHref, tagEnd: i };
        }
        if (html[i] === "/" && html[i + 1] === ">") {
            return { href: null, tagEnd: i + 1 };
        }

        const nameStart = i;
        while (i < len && !/[\s=/>"']/.test(html[i])) i++;
        const attrName = html.slice(nameStart, i).toLowerCase();

        if (i === nameStart) {
            // 予期しない文字を 1 文字進めて必ず前進させる
            i++;
            continue;
        }

        while (i < len && /\s/.test(html[i])) i++;
        if (i >= len || html[i] !== "=") {
            continue;
        }
        i++;

        while (i < len && /\s/.test(html[i])) i++;
        if (i >= len) return { href: null, tagEnd: -1 };

        let attrValue = "";
        const quote = html[i];
        if (quote === "\"" || quote === "'") {
            i++;
            const valStart = i;
            const closeQuoteIdx = html.indexOf(quote, i);
            if (closeQuoteIdx === -1) {
                return { href: null, tagEnd: -1 };
            }
            attrValue = html.slice(valStart, closeQuoteIdx);
            i = closeQuoteIdx + 1;
        } else {
            const valStart = i;
            while (i < len && !/[\s>]/.test(html[i])) i++;
            attrValue = html.slice(valStart, i);
        }

        if (attrName === "href" && firstHref === null) {
            firstHref = attrValue;
        }
    }

    return { href: null, tagEnd: -1 };
}

/**
 * HTML の search_suggestions から Google 検索チップのリンク (label, url) を安全かつ線形時間 O(N) で抽出する（最大5件）
 * 遷移先 URL 自体は HTML エンティティの単一パスデコード以外一切改変しない
 * @param {Array<string>} htmlList
 * @returns {Array<{ label: string, url: string }>}
 */
export function extractSuggestionLinks(htmlList) {
    if (!Array.isArray(htmlList)) return [];

    const links = [];
    const seen = new Set();
    const safeUrlRegex = /^https?:\/\/[^\s<>\\\x00-\x1f\x7f]+$/i;

    for (const html of htmlList) {
        if (typeof html !== "string") continue;

        const openAnchorRegex = /<a\s/gi;
        const closeAnchorRegex = /<\/a\s*>/gi;

        let openMatch;
        while ((openMatch = openAnchorRegex.exec(html)) !== null) {
            const { href, tagEnd } = parseAnchorOpenTag(html, openAnchorRegex.lastIndex);
            if (tagEnd === -1) {
                break;
            }

            if (href === null) {
                openAnchorRegex.lastIndex = tagEnd + 1;
                continue;
            }

            const url = decodeHtmlEntities(href.trim());
            if (!safeUrlRegex.test(url) || !url.isWellFormed() || seen.has(url)) {
                openAnchorRegex.lastIndex = tagEnd + 1;
                continue;
            }

            closeAnchorRegex.lastIndex = tagEnd + 1;
            const closeMatch = closeAnchorRegex.exec(html);
            if (!closeMatch) {
                break;
            }

            const innerHtml = html.slice(tagEnd + 1, closeMatch.index);
            openAnchorRegex.lastIndex = closeMatch.index + closeMatch[0].length;

            const label = decodeHtmlEntities(innerHtml.replace(/<[^<>]+>/g, ""))
                .replace(/\s+/g, " ")
                .trim();

            if (!label) continue;
            seen.add(url);
            links.push({ label, url });
            if (links.length >= MAX_SUGGESTION_LINKS) {
                return links;
            }
        }
    }

    return links;
}

/**
 * Interactions API レスポンスからグラウンディング関連メタデータを抽出する
 * @param {any} interaction
 * @returns {{
 *   used: boolean,
 *   queries: string[],
 *   searchTypes: string[],
 *   searchErrors: number,
 *   hasSearchSuggestionsHtml: boolean,
 *   suggestionLinks: Array<{ label: string, url: string }>,
 *   citations: Array<{ title: string, url: string }>,
 *   groundingToolCount: number | null,
 * }}
 */
export function extractGroundingMetadata(interaction) {
    const callRecords = [];
    const erroredCallIds = new Set();
    const searchTypes = new Set();
    const suggestionHtmls = [];
    const citations = [];
    const seenCitationUrls = new Set();
    let searchErrors = 0;
    let successfulSearchResults = 0;

    const collectCitations = (annotations) => {
        if (!Array.isArray(annotations)) return;
        for (const anno of annotations) {
            // ImageURLCitation / URLCitation: 必ず containing page の anno.url を使用（anno.image_url ではない）
            if (
                anno?.type === "url_citation" &&
                typeof anno.url === "string" &&
                /^https?:\/\//i.test(anno.url) &&
                !seenCitationUrls.has(anno.url)
            ) {
                seenCitationUrls.add(anno.url);
                const title = typeof anno.title === "string" && anno.title.trim()
                    ? anno.title.trim()
                    : anno.url;
                citations.push({ title, url: anno.url });
            }
        }
    };

    for (const step of interaction?.steps ?? []) {
        if (!step) continue;
        if (step.type === "google_search_call") {
            if (typeof step.search_type === "string" && step.search_type) {
                searchTypes.add(step.search_type);
            }
            const callQueries = [];
            if (Array.isArray(step.arguments?.queries)) {
                for (const query of step.arguments.queries) {
                    if (typeof query === "string" && query.trim()) {
                        callQueries.push(query.trim());
                    }
                }
            }
            callRecords.push({
                id: typeof step.id === "string" && step.id ? step.id : null,
                queries: callQueries,
            });
        } else if (step.type === "google_search_result") {
            if (step.is_error) {
                searchErrors++;
                if (typeof step.call_id === "string" && step.call_id) {
                    erroredCallIds.add(step.call_id);
                }
                console.warn("  ⚠️ Google Search グラウンディングで検索エラーが発生しました。");
                continue;
            }
            successfulSearchResults++;
            for (const item of step.result ?? []) {
                if (typeof item?.search_suggestions === "string" && item.search_suggestions.trim()) {
                    suggestionHtmls.push(item.search_suggestions);
                }
            }
        } else if (step.type === "model_output") {
            for (const block of step.content ?? []) {
                if (block?.type === "image" || block?.type === "text") {
                    collectCitations(block.annotations);
                }
            }
        }
    }

    // エラー終了した検索コールのクエリを除外し、重複を排除する
    const queries = [];
    const seenQueries = new Set();
    const allSearchResultsFailed = searchErrors > 0 && successfulSearchResults === 0;
    for (const record of callRecords) {
        if (allSearchResultsFailed) continue;
        if (record.id && erroredCallIds.has(record.id)) continue;
        for (const query of record.queries) {
            if (!seenQueries.has(query)) {
                seenQueries.add(query);
                queries.push(query);
            }
        }
    }

    // 念のため output_image.annotations も重複排除しつつ収集
    collectCitations(interaction?.output_image?.annotations);

    const searchToolUsage = (interaction?.usage?.grounding_tool_count ?? [])
        .find((entry) => entry?.type === "google_search");
    const groundingToolCount = typeof searchToolUsage?.count === "number"
        ? searchToolUsage.count
        : null;

    const suggestionLinks = extractSuggestionLinks(suggestionHtmls);
    const used =
        queries.length > 0 ||
        suggestionHtmls.length > 0 ||
        citations.length > 0 ||
        (groundingToolCount ?? 0) > 0;

    return {
        used,
        queries,
        searchTypes: [...searchTypes],
        searchErrors,
        hasSearchSuggestionsHtml: suggestionHtmls.length > 0,
        suggestionLinks,
        citations,
        groundingToolCount,
    };
}

/**
 * Stage 1 用: 週間まとめから Nano Banana 3 向け物語形式プロンプトを生成するための指示文を組み立てる
 * @param {string} summary
 * @param {Array<{ name: string }>} [characterRefs=[]]
 * @returns {string}
 */
export function buildImagePromptRequest(summary, characterRefs = []) {
    let refInstructions = "";
    if (characterRefs.length > 0) {
        const charList = characterRefs.map((c) => c.name).join("、");
        refInstructions =
            `\n- 以下のキャラクターの参照画像が添付されます: ${charList}。これらのキャラクターが登場する場合、参照画像の容姿・髪型・服装・特徴のみを忠実に引き継ぎ、参照画像の無地背景や枠はコピーせず、シーンに合った背景の中に自然に溶け込ませてください。`;
    }

    return `あなたは Nano Banana 3 向けAI画像生成のプロンプトエンジニアです。
以下のDiscordサーバーの週間まとめを読み、その週を象徴する1枚のイラストを生成するための、具体的で情景が浮かぶ日本語の物語形式プロンプトを作成してください。

## 週間まとめ
${summary}

## プロンプト生成の要件
- 出力は【日本語のプロンプト本文のみ】にしてください。解説・見出し・前置きは不要です。
- 単語の羅列ではなく、「誰が・何をして・どんな場所におり・どのような構図・画風・照明・色彩か」が一つの情景として繋がる自然な描写にしてください。
- 正方形（1:1）の画面にバランスよく収まる構図（被写体の配置、カメラの距離・視点、前景と背景の奥行き）を具体的に指定してください。
- 画風や雰囲気は、まとめの内容に最も適したものを選んで明示してください（例: 楽しい話題なら鮮やかなアニメ調や温かい水彩調、真面目な議論なら映画的なシネマティック調、ゲームの話題なら重厚なファンタジーアート調など）。
- 特定のスタイル（「絵日記風」など）に固執する必要はありません。
- 光源・時間帯・カラーパレット（主色・差し色）・質感を具体的に言語化してください。
- まとめの中で最も印象的な出来事やシーンを具体的に描写してください。
- 不要な文字・ロゴ・透かしは入れないでください。どうしても看板や画面等に文字を入れる場合は、短い日本語テキストを明示的に引用符で指定してください。${refInstructions}`;
}

/**
 * Stage 2 用: Nano Banana 3 Interactions API (`ai.interactions.create`) リクエストペイロードを構築する
 * @param {string} imagePrompt
 * @param {Array<{ name: string, mimeType: string, data: string }>} characterRefs
 * @param {{
 *   imageModel: string,
 *   imageSize: "1K" | "2K" | "4K" | "8K",
 *   imageThinkingLevel: "minimal" | "medium" | "high",
 *   imageGrounding: "all" | "web" | "image" | "off",
 * }} geminiConfig
 * @returns {Record<string, any>}
 */
export function buildInteractionRequest(imagePrompt, characterRefs, geminiConfig) {
    const input = [];

    // キャラクター参照画像を追加（外見・服装のみ参照し、参照シートの背景はコピーしない）
    if (characterRefs.length > 0) {
        input.push({
            type: "text",
            text: "Character References (copy only each character's appearance, hair, face, and outfit; do NOT copy the plain background of the reference sheets):",
        });
        for (const charRef of characterRefs) {
            input.push({
                type: "text",
                text: `Character Name: "${charRef.name}" — match this character's appearance and outfit only; ignore the reference background.`,
            });
            input.push({
                type: "image",
                mime_type: charRef.mimeType,
                data: charRef.data,
            });
        }
    }

    const finalImagePrompt = characterRefs.length > 0
        ? `Depict the characters based on their respective assigned Character References above (appearance and outfit only, without copying reference sheet backgrounds).\n\n${imagePrompt}`
        : imagePrompt;

    input.push({ type: "text", text: finalImagePrompt });

    const tools = buildGroundingTools(geminiConfig.imageGrounding);
    const request = {
        model: geminiConfig.imageModel,
        input,
        store: false,
        response_format: {
            type: "image",
            mime_type: "image/png",
            aspect_ratio: "1:1",
            image_size: geminiConfig.imageSize,
            background: "opaque",
        },
        generation_config: {
            thinking_level: geminiConfig.imageThinkingLevel,
        },
    };

    if (tools) {
        request.tools = tools;
    }

    return request;
}

/**
 * generateContent レスポンスから思考パートを除外してテキストを安全に抽出する
 * @param {any} promptResponse
 * @returns {string}
 */
function extractPromptText(promptResponse) {
    if (!promptResponse) return "";

    let extractedText = "";
    if (typeof promptResponse.text === "function") {
        extractedText = String(promptResponse.text() ?? "").trim();
    } else if (typeof promptResponse.text === "string") {
        extractedText = promptResponse.text.trim();
    }

    if (!extractedText) {
        const parts = promptResponse.candidates?.[0]?.content?.parts;
        if (Array.isArray(parts)) {
            extractedText = parts
                .filter((part) => part && !part.thought && typeof part.text === "string")
                .map((part) => part.text)
                .join("")
                .trim();
        }
    }

    return extractedText;
}

/**
 * base64 エンコード済み画像データ文字列がデコード可能な非空バイト列か判定する
 * @param {unknown} data
 * @returns {data is string}
 */
function isValidBase64ImageData(data) {
    if (typeof data !== "string") return false;
    const compact = data.replace(/\s+/g, "");
    if (compact.length === 0 || !/^[A-Za-z0-9+/=_-]+$/.test(compact)) {
        return false;
    }
    return Buffer.from(compact, "base64").length > 0;
}

/**
 * Interactions API レスポンスから最終出力画像を抽出する
 * 優先的に interaction.output_image を参照し、無効・未付与時は model_output ステップのみ後ろから探索する
 * @param {any} interaction
 * @returns {{ data: string, mime_type?: string, annotations?: Array<any> } | null}
 */
export function extractOutputImage(interaction) {
    if (isValidBase64ImageData(interaction?.output_image?.data)) {
        return {
            ...interaction.output_image,
            data: interaction.output_image.data.trim(),
        };
    }

    const steps = Array.isArray(interaction?.steps) ? interaction.steps : [];
    for (let i = steps.length - 1; i >= 0; i--) {
        const step = steps[i];
        if (!step) continue;
        if (step.type === "user_input") {
            break;
        }
        if (step.type !== "model_output" || !Array.isArray(step.content)) {
            continue;
        }
        for (let j = step.content.length - 1; j >= 0; j--) {
            const block = step.content[j];
            if (block?.type === "image" && isValidBase64ImageData(block.data)) {
                return {
                    ...block,
                    data: block.data.trim(),
                };
            }
        }
    }

    return null;
}

/**
 * Nano Banana 3 (Interactions API) を使ってまとめの内容から画像を生成する
 * references/characters/ 内にキャラクター画像がある場合、まとめに登場するキャラクターの参照画像を渡す
 * @param {string} summary - 週間まとめテキスト
 * @param {object} [deps] - テスト用の依存差し替え
 * @param {any} [deps.ai] - GoogleGenAI インスタンス（モック用）
 * @param {any} [deps.geminiConfig] - config.gemini 互換オブジェクト
 * @param {string} [deps.charactersDir] - キャラクター参照ディレクトリ
 * @param {Array<{ name: string, mimeType: string, data: string }>} [deps.characterRefs] - 事前読み込み済みキャラクター参照
 * @param {object} [deps.retryOptions] - withGeminiRetry オプション
 * @returns {Promise<{
 *   buffer: Buffer,
 *   mimeType: string,
 *   grounding: ReturnType<typeof extractGroundingMetadata>,
 * }>}
 */
export async function generateImage(summary, deps = {}) {
    const geminiConfig = deps.geminiConfig ?? config.gemini;
    const ai = deps.ai ?? getDefaultAiClient(geminiConfig);
    const retryOptions = deps.retryOptions ?? {};

    console.log(`\n🎨 Nano Banana 3 (${geminiConfig.imageModel}) で画像を生成中...`);

    // キャラクター参照画像の読み込み
    const characterRefs = deps.characterRefs ?? loadCharacterReferences(summary, deps.charactersDir);
    if (characterRefs.length === 0) {
        console.log("  ℹ️ キャラクター参照画像なし。references/characters/ に画像を配置するとキャラクターを統一できます。");
    }

    // 1. まとめテキストから画像生成用のプロンプトを作成する（テキストモデルを使用）
    console.log("  💭 画像生成用プロンプトを考案中...");
    const promptForImagePrompt = buildImagePromptRequest(summary, characterRefs);

    const imagePrompt = await withGeminiRetry(async () => {
        const promptResponse = await ai.models.generateContent({
            model: geminiConfig.textModel,
            contents: promptForImagePrompt,
        });

        const generatedPrompt = extractPromptText(promptResponse);
        if (!generatedPrompt) {
            throw new Error("画像生成用プロンプトの作成に失敗しました。レスポンスが空です。");
        }

        return generatedPrompt;
    }, "画像生成用プロンプト考案", retryOptions);

    console.log(`  📝 画像生成用プロンプト作成完了 (${imagePrompt.length} 文字)`);

    // 2. Nano Banana 3 (Interactions API) で画像を生成する
    const requestParams = buildInteractionRequest(imagePrompt, characterRefs, geminiConfig);

    const result = await withGeminiRetry(async () => {
        const interaction = await ai.interactions.create(requestParams);
        const outputImage = extractOutputImage(interaction);

        if (!outputImage?.data) {
            throw new Error(
                `Gemini Interactions API から画像が返却されませんでした (status=${interaction?.status ?? "unknown"}, errors=${JSON.stringify(interaction?.errors ?? [])})`
            );
        }

        const buffer = Buffer.from(outputImage.data, "base64");
        if (buffer.length === 0) {
            throw new Error(
                `Gemini Interactions API から有効な画像データが返却されませんでした (status=${interaction?.status ?? "unknown"})`
            );
        }

        const grounding = extractGroundingMetadata(interaction);
        const mimeType = outputImage.mime_type || "image/png";

        return { buffer, mimeType, grounding };
    }, "画像生成 (Nano Banana 3)", retryOptions);

    console.log(
        `✅ 画像生成完了 (${(result.buffer.length / 1024).toFixed(1)} KB, ${result.mimeType}, ` +
        `characterRefs=${characterRefs.length}, groundingMode=${geminiConfig.imageGrounding}, ` +
        `groundingUsed=${result.grounding.used}, queries=${result.grounding.queries.length}, ` +
        `citations=${result.grounding.citations.length}, suggestionLinks=${result.grounding.suggestionLinks.length}, ` +
        `searchErrors=${result.grounding.searchErrors})`
    );

    return result;
}
