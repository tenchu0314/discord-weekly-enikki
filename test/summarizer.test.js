import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractSummaryText, generateSummary } from "../src/summarizer.js";

describe("src/summarizer.js", () => {
    it("trims response.text and falls back to non-thought candidate parts when text is whitespace-only", () => {
        assert.equal(extractSummaryText({ text: "  今週のまとめです。 \n" }), "今週のまとめです。");
        assert.equal(extractSummaryText({ text: () => "  関数レスポンス  " }), "関数レスポンス");

        // Whitespace-only response.text falls back to non-thought candidate parts
        assert.equal(
            extractSummaryText({
                text: "   \n  ",
                candidates: [
                    {
                        content: {
                            parts: [
                                { thought: true, text: "内部思考" },
                                { text: "  候補本文  " },
                            ],
                        },
                    },
                ],
            }),
            "候補本文"
        );

        // Whitespace-only everywhere yields empty string
        assert.equal(
            extractSummaryText({
                text: "   ",
                candidates: [{ content: { parts: [{ thought: true, text: "思考のみ" }] } }],
            }),
            ""
        );
    });

    it("throws on whitespace-only summary response and avoids logging raw response payloads or secrets", async () => {
        const loggedErrors = [];
        const origError = console.error;
        const prevGemini = process.env.GEMINI_API_KEY;
        process.env.GEMINI_API_KEY = "SUPER_SECRET_GEMINI_KEY";

        try {
            console.error = (...args) => {
                loggedErrors.push(args.map(String).join(" "));
            };

            const mockAi = {
                models: {
                    generateContent: async () => ({
                        text: "   ",
                        candidates: [{ finishReason: "SAFETY" }],
                        promptFeedback: { blockReason: "SUPER_SECRET_GEMINI_KEY" },
                        rawPrivateConversation: "PRIVATE_SHOULD_NOT_BE_LOGGED",
                    }),
                },
            };

            await assert.rejects(
                () =>
                    generateSummary("dummy logs", {
                        ai: mockAi,
                        textModel: "gemini-4-hydrogen",
                        retryOptions: { initialDelayMs: 1, maxDurationMs: 0 },
                    }),
                /有効なテキストが含まれていません/
            );

            const combinedLog = loggedErrors.join("\n");
            assert.equal(combinedLog.includes("SUPER_SECRET_GEMINI_KEY"), false);
            assert.equal(combinedLog.includes("PRIVATE_SHOULD_NOT_BE_LOGGED"), false);
            assert.ok(combinedLog.includes("finishReasons=[\"SAFETY\"]"));
        } finally {
            console.error = origError;
            if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
            else process.env.GEMINI_API_KEY = prevGemini;
        }
    });
});
