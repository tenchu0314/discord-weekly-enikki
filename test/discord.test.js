import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    postSummary,
    resolveAttachmentFilename,
    formatGroundingFooter,
    splitText,
} from "../src/discord.js";

describe("src/discord.js", () => {
    it("blocks Discord posting immediately when DRY_RUN=true or options.dryRun=true", async () => {
        let fetchCalled = false;
        const mockClient = {
            channels: {
                fetch: async () => {
                    fetchCalled = true;
                    throw new Error("should never fetch channel in DRY_RUN");
                },
            },
        };

        const prevDryRun = process.env.DRY_RUN;
        try {
            for (const dryVal of ["true", "TRUE", " true "]) {
                process.env.DRY_RUN = dryVal;
                await assert.rejects(
                    () => postSummary(mockClient, "summary", Buffer.from("png")),
                    /DRY_RUN モードでは Discord に投稿できません/
                );
                assert.equal(fetchCalled, false);
            }
        } finally {
            if (prevDryRun === undefined) delete process.env.DRY_RUN;
            else process.env.DRY_RUN = prevDryRun;
        }

        await assert.rejects(
            () => postSummary(mockClient, "summary", Buffer.from("png"), { dryRun: true }),
            /DRY_RUN モードでは Discord に投稿できません/
        );
        assert.equal(fetchCalled, false);
    });

    it("resolves Discord attachment filename dynamically from MIME type", () => {
        assert.equal(resolveAttachmentFilename("image/png"), "weekly-enikki.png");
        assert.equal(resolveAttachmentFilename("image/png; charset=utf-8"), "weekly-enikki.png");
        assert.equal(resolveAttachmentFilename("image/jpeg"), "weekly-enikki.jpg");
        assert.equal(resolveAttachmentFilename("IMAGE/JPG"), "weekly-enikki.jpg");
        assert.equal(resolveAttachmentFilename("image/webp"), "weekly-enikki.webp");
        assert.equal(resolveAttachmentFilename(undefined), "weekly-enikki.png");
        assert.equal(resolveAttachmentFilename("application/octet-stream"), "weekly-enikki.png");
    });

    it("formats grounding footer on separate bullet lines, sanitizes Markdown labels, wraps URLs in <url>, and caps at 5", () => {
        assert.equal(formatGroundingFooter(null), "");
        assert.equal(formatGroundingFooter({ used: false, citations: [{ title: "A", url: "https://a.example" }] }), "");

        const footer = formatGroundingFooter({
            used: true,
            citations: [
                { title: "News [Breaking]\nLine2", url: "https://example.com/1?a=1&b=2" },
                { title: "Unsafe", url: "javascript:alert(1)" },
                { title: "Bad Angle", url: "https://example.com/a>b" },
                { title: "Bad Backslash", url: "https://example.com/path\\" },
                { title: "Dup", url: "https://example.com/1?a=1&b=2" },
                { title: "C2", url: "https://example.com/2" },
                { title: "C3", url: "https://example.com/3" },
                { title: "C4", url: "https://example.com/4" },
                { title: "C5", url: "https://example.com/5" },
                { title: "C6", url: "https://example.com/6" },
            ],
            suggestionLinks: [
                { label: "Query [1]\r\nTest", url: "https://www.google.com/search?q=1&hl=ja" },
                { label: "Query 2", url: "https://www.google.com/search?q=2" },
            ],
        });

        assert.ok(footer.includes("📎 参考ソース:\n- [News (Breaking) Line2](<https://example.com/1?a=1&b=2>)"));
        assert.equal(footer.includes("javascript:"), false);
        assert.equal(footer.includes("Bad Backslash"), false);
        assert.equal(footer.includes("C6"), false);
        assert.ok(footer.includes("🔍 Google 検索:\n- [Query (1) Test](<https://www.google.com/search?q=1&hl=ja>)"));

        // Neutralizes trailing backslash, backticks, caps overlong titles, and sanitizes URL fallback on whitespace-only title
        const adversarial = formatGroundingFooter({
            used: true,
            citations: [
                { title: "Trailing Backslash\\", url: "https://example.com/1" },
                { title: "Unmatched `Backtick", url: "https://example.com/2" },
                { title: "   ", url: "https://example.com/x[evil](https://bad)y" },
                { title: "あ".repeat(100), url: "https://example.com/long-title" },
            ],
            // All suggestionLinks rejected by isSafeHttpUrl -> must fall back to queries
            suggestionLinks: [
                { label: "Bad1", url: "javascript:alert(1)" },
                { label: "Bad2", url: "https://example.com/trailing\\" },
            ],
            queries: ["ramen [tokyo]\nshop", "matcha"],
        });

        assert.ok(adversarial.includes("- [Trailing Backslash/](<https://example.com/1>)"));
        assert.ok(adversarial.includes("- [Unmatched 'Backtick](<https://example.com/2>)"));
        assert.ok(adversarial.includes("- [https://example.com/x(evil)(https://bad)y](<https://example.com/x[evil](https://bad)y>)"));
        assert.ok(adversarial.includes(`- [${"あ".repeat(79)}…](<https://example.com/long-title>)`));
        assert.ok(adversarial.includes("🔍 参照クエリ: ramen (tokyo) shop / matcha"));
    });

    it("keeps all Markdown links intact across 2000-char splits with 5x 480-char Vertex AI redirect URLs", async () => {
        const mkUrl = (i) =>
            `https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQ${i}_${"x".repeat(415)}`;
        const citations = [1, 2, 3, 4, 5].map((i) => ({
            title: `Official Site Guide Number ${i} With Multiple Words`,
            url: mkUrl(i),
        }));
        const grounding = {
            used: true,
            citations,
            suggestionLinks: [1, 2].map((i) => ({
                label: `Google Search Suggestion ${i}`,
                url: `https://www.google.com/search?q=topic+${i}&token=${"y".repeat(380)}`,
            })),
            queries: [],
        };

        const footer = formatGroundingFooter(grounding);
        const chunks = splitText("今週のまとめです。" + footer, 2000);
        assert.ok(chunks.length >= 2);
        for (const chunk of chunks) {
            assert.ok(chunk.length >= 1 && chunk.length <= 2000);
            assert.equal((chunk.match(/\[/g) || []).length, (chunk.match(/\]/g) || []).length);
            assert.equal((chunk.match(/</g) || []).length, (chunk.match(/>/g) || []).length);
        }

        // Also verify end-to-end through postSummary()
        const sentPayloads = [];
        const mockClient = {
            channels: {
                fetch: async () => ({
                    name: "test-enikki",
                    isSendable: () => true,
                    send: async (payload) => {
                        sentPayloads.push(payload);
                    },
                }),
            },
        };
        const prevDryRun = process.env.DRY_RUN;
        delete process.env.DRY_RUN;
        try {
            await postSummary(
                mockClient,
                "今週のまとめです。",
                { buffer: Buffer.from("png"), mimeType: "image/png", grounding },
                { targetChannelId: "999", sleepMs: 0 }
            );
            assert.ok(sentPayloads.length >= 3);
            for (const payload of sentPayloads) {
                assert.ok(payload.content.length >= 1 && payload.content.length <= 2000);
                assert.deepEqual(payload.allowedMentions, { parse: [] });
                assert.equal(
                    (payload.content.match(/\[/g) || []).length,
                    (payload.content.match(/\]/g) || []).length
                );
                assert.equal(
                    (payload.content.match(/</g) || []).length,
                    (payload.content.match(/>/g) || []).length
                );
            }
            const combined = sentPayloads.map((p) => p.content).join("\n");
            for (const c of citations) {
                assert.ok(combined.includes(`<${c.url}>`));
            }
        } finally {
            if (prevDryRun !== undefined) process.env.DRY_RUN = prevDryRun;
        }
    });

    it("sends single message with MIME filename, grounding footer, and allowedMentions disabled", async () => {
        const sentPayloads = [];
        const mockClient = {
            channels: {
                fetch: async (channelId) => ({
                    id: channelId,
                    name: "test-enikki",
                    isSendable: () => true,
                    send: async (payload) => {
                        sentPayloads.push(payload);
                    },
                }),
            },
        };

        const prevDryRun = process.env.DRY_RUN;
        delete process.env.DRY_RUN;
        try {
            // Object input with JPEG mimeType + grounding
            const buf = Buffer.from("fake-jpeg");
            await postSummary(
                mockClient,
                "今週のまとめです。",
                {
                    buffer: buf,
                    mimeType: "image/jpeg",
                    grounding: {
                        used: true,
                        citations: [{ title: "Example", url: "https://example.com/article" }],
                        suggestionLinks: [],
                        queries: ["example"],
                    },
                },
                { targetChannelId: "999", sleepMs: 0 }
            );

            assert.equal(sentPayloads.length, 1);
            assert.deepEqual(sentPayloads[0].allowedMentions, { parse: [] });
            assert.equal(sentPayloads[0].files[0].name, "weekly-enikki.jpg");
            assert.equal(sentPayloads[0].files[0].attachment, buf);
            assert.ok(sentPayloads[0].content.includes("今週のまとめです。"));
            assert.ok(sentPayloads[0].content.includes("[Example](<https://example.com/article>)"));

            // Backward-compatible raw Buffer input
            sentPayloads.length = 0;
            const pngBuf = Buffer.from("fake-png");
            await postSummary(mockClient, "短いまとめ", pngBuf, { targetChannelId: "999", sleepMs: 0 });
            assert.equal(sentPayloads.length, 1);
            assert.equal(sentPayloads[0].files[0].name, "weekly-enikki.png");
            assert.deepEqual(sentPayloads[0].allowedMentions, { parse: [] });
        } finally {
            if (prevDryRun !== undefined) process.env.DRY_RUN = prevDryRun;
        }
    });

    it("splits long summaries (including grounding footer) into <=2000-char chunks with allowedMentions disabled", async () => {
        const sentPayloads = [];
        const mockClient = {
            channels: {
                fetch: async () => ({
                    name: "test-enikki",
                    isSendable: () => true,
                    send: async (payload) => {
                        sentPayloads.push(payload);
                    },
                }),
            },
        };

        const prevDryRun = process.env.DRY_RUN;
        delete process.env.DRY_RUN;
        try {
            const longSummary = Array.from({ length: 60 }, (_, i) => `トピック${i}: ${"あ".repeat(40)}`).join("\n");
            await postSummary(
                mockClient,
                longSummary,
                {
                    buffer: Buffer.from("png"),
                    mimeType: "image/png",
                    grounding: {
                        used: true,
                        citations: [{ title: "Src", url: "https://example.com/src" }],
                        suggestionLinks: [],
                        queries: [],
                    },
                },
                { targetChannelId: "999", sleepMs: 0 }
            );

            assert.ok(sentPayloads.length >= 3);
            assert.equal(sentPayloads[0].files[0].name, "weekly-enikki.png");
            for (const payload of sentPayloads) {
                assert.deepEqual(payload.allowedMentions, { parse: [] });
                assert.ok(payload.content.length >= 1 && payload.content.length <= 2000);
            }
            const combinedText = sentPayloads.slice(1).map((p) => p.content).join("\n");
            assert.ok(combinedText.includes("[Src](<https://example.com/src>)"));
        } finally {
            if (prevDryRun !== undefined) process.env.DRY_RUN = prevDryRun;
        }
    });

    it("sanitizes angle brackets (< and >) inside grounding link labels to preserve enclosing Markdown links", () => {
        const footer = formatGroundingFooter({
            used: true,
            citations: [
                {
                    title: "Read <https://evil.example> for details",
                    url: "https://example.com/article",
                },
            ],
            suggestionLinks: [
                {
                    label: "Compare <https://evil.example> vs safe",
                    url: "https://www.google.com/search?q=compare",
                },
            ],
            queries: [],
        });

        assert.ok(
            footer.includes("- [Read (https://evil.example) for details](<https://example.com/article>)")
        );
        assert.ok(
            footer.includes("- [Compare (https://evil.example) vs safe](<https://www.google.com/search?q=compare>)")
        );
        assert.equal(footer.includes("<https://evil.example>"), false);
        assert.equal((footer.match(/</g) || []).length, 2);
        assert.equal((footer.match(/>/g) || []).length, 2);
    });

    it("splitText respects maxLength boundaries, never emits empty chunks, and preserves UTF-16 surrogate pairs", () => {
        const chunks = splitText("line1\nline2\nline3\nline4", 12);
        assert.ok(chunks.length >= 2);
        for (const chunk of chunks) {
            assert.ok(chunk.length >= 1 && chunk.length <= 12);
        }

        assert.deepEqual(splitText("   \n  \t  ", 2000), []);

        for (const leadingInput of [" " + "あ".repeat(2010), "  \n" + "あ".repeat(2010)]) {
            const leadingChunks = splitText(leadingInput, 2000);
            assert.deepEqual(
                leadingChunks.map((c) => c.length),
                [2000, 10]
            );
            for (const chunk of leadingChunks) {
                assert.ok(chunk.trim().length > 0);
            }
        }

        // Hard cut landing mid-emoji surrogate pair ("😀" spans UTF-16 indices 1999..2000)
        const surrogateInput = "あ" + "😀".repeat(1000);
        const surrogateChunks = splitText(surrogateInput, 2000);
        assert.deepEqual(
            surrogateChunks.map((c) => c.length),
            [1999, 2]
        );
        assert.deepEqual(
            surrogateChunks.map((c) => c.isWellFormed()),
            [true, true]
        );
        assert.equal(surrogateChunks.join(""), surrogateInput);
        assert.equal(Buffer.from(surrogateChunks.join(""), "utf8").toString("utf8"), surrogateInput);

        // Even-aligned emoji boundary keeps exact 2000 split
        const alignedEmoji = "😀".repeat(1001);
        const alignedChunks = splitText(alignedEmoji, 2000);
        assert.deepEqual(
            alignedChunks.map((c) => c.length),
            [2000, 2]
        );
        assert.deepEqual(
            alignedChunks.map((c) => c.isWellFormed()),
            [true, true]
        );
    });
});
