import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
    config,
    getConfig,
    isDryRunEnabled,
    loadConfig,
    loadDotenv,
    parseImageSize,
    parseImageThinkingLevel,
    parseImageGroundingMode,
    resetConfigCache,
} from "../src/config.js";

const BASE_ENV = {
    DISCORD_BOT_TOKEN: "test-discord-token",
    DISCORD_TARGET_CHANNEL_ID: "123456789012345678",
    GEMINI_API_KEY: "test-gemini-key",
};

describe("src/config.js", () => {
    it("loads locked Nano Banana 3 & Gemini 4 Hydrogen defaults when optional env vars are omitted", () => {
        const cfg = loadConfig({ ...BASE_ENV });
        assert.deepEqual(cfg, {
            discord: {
                botToken: "test-discord-token",
                targetChannelId: "123456789012345678",
            },
            gemini: {
                apiKey: "test-gemini-key",
                textModel: "gemini-4-hydrogen",
                imageModel: "gemini-nano-banana-3",
                imageSize: "2K",
                imageThinkingLevel: "high",
                imageGrounding: "all",
            },
            dryRun: false,
        });
    });

    it("throws clear errors when any required env var is missing or blank", () => {
        for (const key of ["DISCORD_BOT_TOKEN", "DISCORD_TARGET_CHANNEL_ID", "GEMINI_API_KEY"]) {
            const missing = { ...BASE_ENV };
            delete missing[key];
            assert.throws(
                () => loadConfig(missing),
                (err) => err instanceof Error && err.message.includes(key)
            );

            assert.throws(
                () => loadConfig({ ...BASE_ENV, [key]: "   " }),
                (err) => err instanceof Error && err.message.includes(key)
            );
        }
    });

    it("accepts valid GEMINI_IMAGE_SIZE values and rejects invalid or lowercase values", () => {
        assert.equal(parseImageSize(undefined), "2K");
        assert.equal(parseImageSize(""), "2K");
        for (const size of ["1K", "2K", "4K", "8K"]) {
            assert.equal(parseImageSize(size), size);
            assert.equal(loadConfig({ ...BASE_ENV, GEMINI_IMAGE_SIZE: size }).gemini.imageSize, size);
        }
        for (const bad of ["1k", "2k", "512", "3K", "HD"]) {
            assert.throws(
                () => parseImageSize(bad),
                (err) => err instanceof Error && err.message.includes("GEMINI_IMAGE_SIZE")
            );
        }
    });

    it("normalizes GEMINI_IMAGE_THINKING_LEVEL case-insensitively and rejects invalid values", () => {
        assert.equal(parseImageThinkingLevel(undefined), "high");
        assert.equal(parseImageThinkingLevel("  "), "high");
        assert.equal(parseImageThinkingLevel("MINIMAL"), "minimal");
        assert.equal(parseImageThinkingLevel(" Medium "), "medium");
        assert.equal(parseImageThinkingLevel("high"), "high");
        for (const bad of ["low", "xhigh", "none", "off"]) {
            assert.throws(
                () => parseImageThinkingLevel(bad),
                (err) => err instanceof Error && err.message.includes("GEMINI_IMAGE_THINKING_LEVEL")
            );
        }
    });

    it("normalizes GEMINI_IMAGE_GROUNDING case-insensitively and rejects invalid values", () => {
        for (const raw of [undefined, "", "  ", "all", "ALL", "true", "TRUE", "1"]) {
            assert.equal(parseImageGroundingMode(raw), "all");
        }
        assert.equal(parseImageGroundingMode("web"), "web");
        assert.equal(parseImageGroundingMode(" WEB "), "web");
        assert.equal(parseImageGroundingMode("image"), "image");
        assert.equal(parseImageGroundingMode("Image"), "image");
        for (const raw of ["off", "OFF", "false", "FALSE", "0", "none", "NONE"]) {
            assert.equal(parseImageGroundingMode(raw), "off");
        }
        for (const bad of ["yes", "google", "enterprise"]) {
            assert.throws(
                () => parseImageGroundingMode(bad),
                (err) => err instanceof Error && err.message.includes("GEMINI_IMAGE_GROUNDING")
            );
        }
    });

    it("parses custom models and normalizes DRY_RUN case-insensitively with whitespace trimming", () => {
        const cfg = loadConfig({
            ...BASE_ENV,
            GEMINI_TEXT_MODEL: "custom-text-model",
            GEMINI_IMAGE_MODEL: "custom-image-model",
            GEMINI_IMAGE_SIZE: "4K",
            GEMINI_IMAGE_THINKING_LEVEL: "MEDIUM",
            GEMINI_IMAGE_GROUNDING: "web",
            DRY_RUN: "true",
        });

        assert.equal(cfg.gemini.textModel, "custom-text-model");
        assert.equal(cfg.gemini.imageModel, "custom-image-model");
        assert.equal(cfg.gemini.imageSize, "4K");
        assert.equal(cfg.gemini.imageThinkingLevel, "medium");
        assert.equal(cfg.gemini.imageGrounding, "web");
        assert.equal(cfg.dryRun, true);

        for (const truthy of ["true", "TRUE", " True ", "tRuE\n"]) {
            assert.equal(isDryRunEnabled(truthy), true);
            assert.equal(loadConfig({ ...BASE_ENV, DRY_RUN: truthy }).dryRun, true);
        }
        for (const falsy of ["false", "FALSE", "0", "1", "", "   ", undefined]) {
            assert.equal(isDryRunEnabled(falsy), false);
            assert.equal(loadConfig({ ...BASE_ENV, DRY_RUN: falsy }).dryRun, false);
        }
    });

    it("supports getConfig(), resetConfigCache(), lazy config getters, and idempotent loadDotenv()", () => {
        const keys = [
            "DISCORD_BOT_TOKEN",
            "DISCORD_TARGET_CHANNEL_ID",
            "GEMINI_API_KEY",
            "GEMINI_IMAGE_SIZE",
            "DRY_RUN",
            "OUTPUT_IMAGE_PATH",
        ];
        const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
        const origCwd = process.cwd();
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "enikki-config-test-"));

        try {
            process.chdir(tmpDir);
            for (const key of keys) delete process.env[key];
            resetConfigCache();

            // Failed getConfig() must throw and NOT poison cache
            assert.throws(() => getConfig(), /DISCORD_BOT_TOKEN/);

            process.env.DISCORD_BOT_TOKEN = "cached-bot-token";
            process.env.DISCORD_TARGET_CHANNEL_ID = "111222333";
            process.env.GEMINI_API_KEY = "cached-gemini-key";
            process.env.GEMINI_IMAGE_SIZE = "1K";
            process.env.DRY_RUN = "TRUE";

            const first = getConfig();
            assert.equal(first.gemini.imageSize, "1K");
            assert.equal(first.dryRun, true);
            assert.equal(config.discord.botToken, "cached-bot-token");
            assert.equal(config.gemini.imageSize, "1K");
            assert.equal(config.dryRun, true);

            // Cached value remains until resetConfigCache() is called
            process.env.GEMINI_IMAGE_SIZE = "4K";
            assert.equal(getConfig().gemini.imageSize, "1K");

            resetConfigCache();
            assert.equal(getConfig().gemini.imageSize, "4K");
            assert.equal(config.gemini.imageSize, "4K");

            // Test idempotent loadDotenv() from temp .env file
            for (const key of keys) delete process.env[key];
            resetConfigCache();
            fs.writeFileSync(
                path.join(tmpDir, ".env"),
                [
                    "DISCORD_BOT_TOKEN=dotenv-token",
                    "DISCORD_TARGET_CHANNEL_ID=444555666",
                    "GEMINI_API_KEY=dotenv-key",
                    "DRY_RUN= TRUE ",
                    "OUTPUT_IMAGE_PATH=./from-dotenv.png",
                ].join("\n")
            );
            loadDotenv({ quiet: true });
            assert.equal(process.env.DRY_RUN, "TRUE");
            assert.equal(process.env.OUTPUT_IMAGE_PATH, "./from-dotenv.png");
            assert.equal(config.discord.targetChannelId, "444555666");
            assert.equal(config.dryRun, true);

            // Second call to loadDotenv() is a no-op until resetConfigCache()
            delete process.env.OUTPUT_IMAGE_PATH;
            loadDotenv({ quiet: true });
            assert.equal(process.env.OUTPUT_IMAGE_PATH, undefined);
        } finally {
            process.chdir(origCwd);
            resetConfigCache();
            for (const key of keys) {
                if (saved[key] === undefined) delete process.env[key];
                else process.env[key] = saved[key];
            }
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
