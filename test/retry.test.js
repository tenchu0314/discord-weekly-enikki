import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    formatDuration,
    isNonRetryableError,
    redactSecrets,
    withGeminiRetry,
} from "../src/retry.js";

describe("src/retry.js", () => {
    it("formats durations in Japanese seconds and minutes", () => {
        assert.equal(formatDuration(0), "0秒");
        assert.equal(formatDuration(45_000), "45秒");
        assert.equal(formatDuration(65_000), "1分05秒");
        assert.equal(formatDuration(754_000), "12分34秒");
    });

    it("classifies HTTP 400, 401, 403, 404 and client error codes as non-retryable", () => {
        assert.equal(isNonRetryableError({ status: 400 }), true);
        assert.equal(isNonRetryableError({ statusCode: 401 }), true);
        assert.equal(isNonRetryableError({ code: 403 }), true);
        assert.equal(isNonRetryableError({ status: 404 }), true);
        assert.equal(isNonRetryableError({ status: "400" }), true);
        assert.equal(isNonRetryableError({ error: { code: 404 } }), true);
        assert.equal(isNonRetryableError({ status: "INVALID_ARGUMENT", message: "bad param" }), true);
        assert.equal(isNonRetryableError(new Error("INVALID_ARGUMENT: unsupported image_size")), true);
        assert.equal(isNonRetryableError(new Error("Model not_found: gemini-bad")), true);
        assert.equal(isNonRetryableError(new Error("UNAUTHENTICATED")), true);
        assert.equal(isNonRetryableError(new Error("PERMISSION_DENIED")), true);
        assert.equal(isNonRetryableError(new Error("API_KEY_INVALID")), true);
    });

    it("keeps transient errors (429, 5xx, 529, network errors) retryable even with incidental error substrings", () => {
        assert.equal(isNonRetryableError(null), false);
        assert.equal(isNonRetryableError(undefined), false);
        for (const status of [429, 500, 502, 503, 504, 529]) {
            assert.equal(isNonRetryableError({ status, message: "transient" }), false);
        }
        assert.equal(isNonRetryableError({ status: 429, message: "quota not_found" }), false);
        assert.equal(isNonRetryableError({ status: 503, message: "backend cache not_found" }), false);
        assert.equal(isNonRetryableError({ status: 500, message: "internal invalid_argument" }), false);
        assert.equal(isNonRetryableError({ status: 529, message: "overloaded not_found" }), false);
        assert.equal(isNonRetryableError(new Error("RESOURCE_EXHAUSTED")), false);
        assert.equal(isNonRetryableError(new Error("ECONNRESET")), false);
    });

    it("fails fast in withGeminiRetry on non-retryable 400/404 errors without retrying", async () => {
        let calls = 0;
        await assert.rejects(
            () =>
                withGeminiRetry(
                    async () => {
                        calls++;
                        const err = new Error("INVALID_ARGUMENT: bad parameter");
                        err.status = 400;
                        throw err;
                    },
                    "test-400",
                    { initialDelayMs: 5, maxDurationMs: 5000 }
                ),
            /INVALID_ARGUMENT/
        );
        assert.equal(calls, 1);

        calls = 0;
        await assert.rejects(
            () =>
                withGeminiRetry(
                    async () => {
                        calls++;
                        const err = new Error("Model NOT_FOUND");
                        err.statusCode = 404;
                        throw err;
                    },
                    "test-404",
                    { initialDelayMs: 5, maxDurationMs: 5000 }
                ),
            /NOT_FOUND/
        );
        assert.equal(calls, 1);
    });

    it("retries transient errors and resolves when a subsequent attempt succeeds", async () => {
        let calls = 0;
        const value = await withGeminiRetry(
            async () => {
                calls++;
                if (calls < 2) {
                    const err = new Error("Service Unavailable");
                    err.status = 503;
                    throw err;
                }
                return "ok";
            },
            "test-transient",
            { initialDelayMs: 1, maxDelayMs: 5, maxDurationMs: 5000 }
        );
        assert.equal(value, "ok");
        assert.equal(calls, 2);
    });

    it("redacts GEMINI_API_KEY and DISCORD_BOT_TOKEN from strings and Error objects", () => {
        const prevGemini = process.env.GEMINI_API_KEY;
        const prevDiscord = process.env.DISCORD_BOT_TOKEN;
        try {
            process.env.GEMINI_API_KEY = "FAKE_GEMINI_SECRET_123";
            process.env.DISCORD_BOT_TOKEN = "FAKE_DISCORD_SECRET_456";

            const redactedStr = redactSecrets(
                "failed with key=FAKE_GEMINI_SECRET_123 and bot=FAKE_DISCORD_SECRET_456"
            );
            assert.equal(redactedStr.includes("FAKE_GEMINI_SECRET_123"), false);
            assert.equal(redactedStr.includes("FAKE_DISCORD_SECRET_456"), false);
            assert.equal(redactedStr, "failed with key=[REDACTED] and bot=[REDACTED]");

            const err = new Error("token FAKE_DISCORD_SECRET_456 rejected");
            const redactedErr = redactSecrets(err);
            assert.equal(redactedErr.includes("FAKE_DISCORD_SECRET_456"), false);
            assert.equal(redactedErr.includes("[REDACTED]"), true);
        } finally {
            if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
            else process.env.GEMINI_API_KEY = prevGemini;
            if (prevDiscord === undefined) delete process.env.DISCORD_BOT_TOKEN;
            else process.env.DISCORD_BOT_TOKEN = prevDiscord;
        }
    });

    it("handles non-string error.message, code, and status without throwing TypeError", async () => {
        assert.equal(isNonRetryableError({ message: 12345 }), false);
        assert.equal(isNonRetryableError({ message: 12345, status: 400 }), true);
        assert.equal(isNonRetryableError({ message: { detail: "oops" }, code: 99999 }), false);
        assert.equal(
            isNonRetryableError({
                message: Object.create(null),
                code: Object.create(null),
                status: Object.create(null),
            }),
            false
        );

        let calls = 0;
        await assert.rejects(
            () =>
                withGeminiRetry(
                    async () => {
                        calls++;
                        throw { message: 12345, status: 400 };
                    },
                    "test-non-string-400",
                    { initialDelayMs: 1, maxDurationMs: 1000 }
                ),
            (err) => err && err.message === 12345 && err.status === 400
        );
        assert.equal(calls, 1);
    });
});
