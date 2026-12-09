import dotenv from "dotenv";

/**
 * アプリケーション設定
 * 環境変数から読み込み、必須項目やオプション値が不正な場合はエラーを投げる
 */

const REQUIRED_ENV_VARS = [
    "DISCORD_BOT_TOKEN",
    "DISCORD_TARGET_CHANNEL_ID",
    "GEMINI_API_KEY",
];

const VALID_IMAGE_SIZES = new Set(["1K", "2K", "4K", "8K"]);
const VALID_THINKING_LEVELS = new Set(["minimal", "medium", "high"]);

const DEFAULT_TEXT_MODEL = "gemini-4-hydrogen";
const DEFAULT_IMAGE_MODEL = "gemini-nano-banana-3";
const DEFAULT_IMAGE_SIZE = "2K";
const DEFAULT_IMAGE_THINKING_LEVEL = "high";
const DEFAULT_IMAGE_GROUNDING = "all";

/**
 * GEMINI_IMAGE_SIZE を検証して正規化する
 * @param {string | undefined} rawValue
 * @returns {"1K" | "2K" | "4K" | "8K"}
 */
export function parseImageSize(rawValue) {
    const trimmed = (rawValue ?? "").trim();
    if (trimmed === "") {
        return DEFAULT_IMAGE_SIZE;
    }
    if (VALID_IMAGE_SIZES.has(trimmed)) {
        return /** @type {"1K" | "2K" | "4K" | "8K"} */ (trimmed);
    }
    throw new Error(
        `環境変数 GEMINI_IMAGE_SIZE の値が不正です ("${rawValue}")。有効な値: 1K, 2K, 4K, 8K`
    );
}

/**
 * GEMINI_IMAGE_THINKING_LEVEL を大文字・小文字無視で検証して正規化する
 * @param {string | undefined} rawValue
 * @returns {"minimal" | "medium" | "high"}
 */
export function parseImageThinkingLevel(rawValue) {
    const normalized = (rawValue ?? "").trim().toLowerCase();
    if (normalized === "") {
        return DEFAULT_IMAGE_THINKING_LEVEL;
    }
    if (VALID_THINKING_LEVELS.has(normalized)) {
        return /** @type {"minimal" | "medium" | "high"} */ (normalized);
    }
    throw new Error(
        `環境変数 GEMINI_IMAGE_THINKING_LEVEL の値が不正です ("${rawValue}")。有効な値: minimal, medium, high`
    );
}

/**
 * GEMINI_IMAGE_GROUNDING を大文字・小文字無視で検証して正規化する
 * @param {string | undefined} rawValue
 * @returns {"all" | "web" | "image" | "off"}
 */
export function parseImageGroundingMode(rawValue) {
    const normalized = (rawValue ?? DEFAULT_IMAGE_GROUNDING).trim().toLowerCase();
    if (normalized === "" || normalized === "all" || normalized === "true" || normalized === "1") {
        return "all";
    }
    if (normalized === "web" || normalized === "image") {
        return normalized;
    }
    if (normalized === "off" || normalized === "false" || normalized === "0" || normalized === "none") {
        return "off";
    }
    throw new Error(
        `環境変数 GEMINI_IMAGE_GROUNDING の値が不正です ("${rawValue}")。有効な値: all, web, image, off, true, false`
    );
}

/**
 * DRY_RUN 環境変数が有効（大文字・小文字無視・前後空白除去して "true"）かどうかを判定する
 * @param {string | undefined} rawValue
 * @returns {boolean}
 */
export function isDryRunEnabled(rawValue) {
    return String(rawValue ?? "").trim().toLowerCase() === "true";
}

/**
 * 指定された環境変数オブジェクトからアプリケーション設定を読み込んで検証する（純粋関数）
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {{
 *   discord: { botToken: string, targetChannelId: string },
 *   gemini: {
 *     apiKey: string,
 *     textModel: string,
 *     imageModel: string,
 *     imageSize: "1K" | "2K" | "4K" | "8K",
 *     imageThinkingLevel: "minimal" | "medium" | "high",
 *     imageGrounding: "all" | "web" | "image" | "off",
 *   },
 *   dryRun: boolean,
 * }}
 */
export function loadConfig(env = process.env) {
    for (const envVar of REQUIRED_ENV_VARS) {
        const value = env[envVar];
        if (!value || String(value).trim() === "") {
            throw new Error(`環境変数 ${envVar} が設定されていません。.env ファイルを確認してください。`);
        }
    }

    const textModel = (env.GEMINI_TEXT_MODEL ?? "").trim() || DEFAULT_TEXT_MODEL;
    const imageModel = (env.GEMINI_IMAGE_MODEL ?? "").trim() || DEFAULT_IMAGE_MODEL;

    return {
        discord: {
            botToken: env.DISCORD_BOT_TOKEN,
            targetChannelId: env.DISCORD_TARGET_CHANNEL_ID,
        },
        gemini: {
            apiKey: env.GEMINI_API_KEY,
            textModel,
            imageModel,
            imageSize: parseImageSize(env.GEMINI_IMAGE_SIZE),
            imageThinkingLevel: parseImageThinkingLevel(env.GEMINI_IMAGE_THINKING_LEVEL),
            imageGrounding: parseImageGroundingMode(env.GEMINI_IMAGE_GROUNDING),
        },
        dryRun: isDryRunEnabled(env.DRY_RUN),
    };
}

let dotenvLoaded = false;
let cachedConfig = null;

/**
 * `.env` ファイルを 1 回だけ読み込む（冪等）
 * @param {import("dotenv").DotenvConfigOptions} [options]
 */
export function loadDotenv(options) {
    if (!dotenvLoaded) {
        dotenv.config(options);
        dotenvLoaded = true;
    }
}

/**
 * `.env` を読み込んだ上で設定を遅延初期化して返す
 * 本番起動時は main() 冒頭で呼び出して即時フェイルファストする
 */
export function getConfig() {
    loadDotenv();
    if (!cachedConfig) {
        cachedConfig = loadConfig(process.env);
    }
    return cachedConfig;
}

/**
 * キャッシュ済み設定と `.env` 読み込みフラグをリセットする（テスト用）
 */
export function resetConfigCache() {
    cachedConfig = null;
    dotenvLoaded = false;
}

/**
 * 既存モジュールとの互換性を保ちつつ、インポート時の副作用を避ける遅延設定プロキシ
 */
export const config = {
    get discord() {
        return getConfig().discord;
    },
    get gemini() {
        return getConfig().gemini;
    },
    get dryRun() {
        return getConfig().dryRun;
    },
};
