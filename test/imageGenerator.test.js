import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as imageGenerator from "../src/imageGenerator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const SAMPLE_GEMINI_CONFIG = {
    apiKey: "test-key",
    textModel: "gemini-4-hydrogen",
    imageModel: "gemini-nano-banana-3",
    imageSize: "2K",
    imageThinkingLevel: "high",
    imageGrounding: "all",
};

describe("src/imageGenerator.js", () => {
    it("removes style.png asset and loadStyleReference export while keeping 6 character PNGs and MAX_CHARACTER_REFS=6", () => {
        assert.equal(fs.existsSync(path.join(REPO_ROOT, "references", "style.png")), false);
        assert.equal(Object.hasOwn(imageGenerator, "loadStyleReference"), false);
        assert.equal(imageGenerator.MAX_CHARACTER_REFS, 6);

        const charDir = path.join(REPO_ROOT, "references", "characters");
        const pngs = fs.readdirSync(charDir).filter((f) => f.endsWith(".png"));
        assert.equal(pngs.length, 6);
    });

    it("loads matched character references deterministically, ignores non-images/dirs, and caps at 6", () => {
        // Non-existent dir returns []
        assert.deepEqual(
            imageGenerator.loadCharacterReferences("MEG", path.join(REPO_ROOT, "references", "nonexistent")),
            []
        );

        // Passing references/ skips subdirectory (characters/) and .gitkeep
        assert.deepEqual(
            imageGenerator.loadCharacterReferences("characters .gitkeep", path.join(REPO_ROOT, "references")),
            []
        );

        // Matching all 6 committed characters returns all 6 within MAX_CHARACTER_REFS = 6 in deterministic localeCompare order
        const allSixSummary = "MEGとyusugaとおっちょこちょいとにょーそくんとふぐとリンカが集合した。";
        const charLogs = [];
        const origLog = console.log;
        let matched;
        try {
            console.log = (...args) => {
                charLogs.push(args.map(String).join(" "));
            };
            matched = imageGenerator.loadCharacterReferences(allSixSummary);
        } finally {
            console.log = origLog;
        }
        assert.equal(matched.length, 6);
        assert.equal(charLogs.length, 6);
        assert.deepEqual(
            matched.map((c) => c.name),
            ["MEG", "yusuga", "おっちょこちょい", "にょーそくん", "ふぐ", "リンカ"].sort((a, b) =>
                a.localeCompare(b)
            )
        );
        for (const item of matched) {
            assert.equal(item.mimeType, "image/png");
            assert.ok(item.data.length > 0);
        }

        // Single character match returns only that character
        const single = imageGenerator.loadCharacterReferences("今週はリンカが大活躍しました。");
        assert.deepEqual(
            single.map((c) => c.name),
            ["リンカ"]
        );

        // 7 matched characters in a temp dir caps at MAX_CHARACTER_REFS = 6 BEFORE reading/logging char7
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "enikki-char-refs-"));
        const capLogs = [];
        const capWarns = [];
        const origWarn = console.warn;
        let capped;
        try {
            for (let i = 1; i <= 7; i++) {
                fs.writeFileSync(path.join(tmpDir, `char${i}.png`), Buffer.from(`png-data-${i}`));
            }
            console.log = (...args) => {
                capLogs.push(args.map(String).join(" "));
            };
            console.warn = (...args) => {
                capWarns.push(args.map(String).join(" "));
            };
            capped = imageGenerator.loadCharacterReferences(
                "char1 char2 char3 char4 char5 char6 char7",
                tmpDir
            );
        } finally {
            console.log = origLog;
            console.warn = origWarn;
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
        assert.equal(capped.length, 6);
        assert.deepEqual(
            capped.map((c) => c.name),
            ["char1", "char2", "char3", "char4", "char5", "char6"]
        );
        assert.equal(capLogs.length, 6);
        assert.equal(capLogs.some((line) => line.includes("char7")), false);
        assert.equal(capWarns.some((line) => line.includes("7件") && line.includes("6件")), true);
    });

    it("builds grounding tools correctly for all / web / image / off", () => {
        assert.deepEqual(imageGenerator.buildGroundingTools("all"), [
            { type: "google_search", search_types: ["web_search", "image_search"] },
        ]);
        assert.deepEqual(imageGenerator.buildGroundingTools("web"), [
            { type: "google_search", search_types: ["web_search"] },
        ]);
        assert.deepEqual(imageGenerator.buildGroundingTools("image"), [
            { type: "google_search", search_types: ["image_search"] },
        ]);
        assert.equal(imageGenerator.buildGroundingTools("off"), undefined);
    });

    it("builds Stage 1 narrative prompt without style reference and with character appearance-only instructions", () => {
        const promptWithoutChars = imageGenerator.buildImagePromptRequest("楽しい一週間でした。", []);
        assert.ok(promptWithoutChars.includes("特定のスタイル（「絵日記風」など）に固執する必要はありません"));
        assert.equal(promptWithoutChars.includes("スタイル参照"), false);
        assert.equal(promptWithoutChars.includes("キャラクターの参照画像が添付"), false);

        const promptWithChars = imageGenerator.buildImagePromptRequest("リンカとふぐが話した。", [
            { name: "リンカ" },
            { name: "ふぐ" },
        ]);
        assert.ok(promptWithChars.includes("リンカ、ふぐ"));
        assert.ok(promptWithChars.includes("無地背景"));
    });

    it("builds Stage 2 Interactions API request with locked params, no temperature, and no style reference", () => {
        const charRefs = [
            { name: "リンカ", mimeType: "image/png", data: "ZmFrZS1jaGFy" },
        ];
        const req = imageGenerator.buildInteractionRequest(
            "夕暮れのカフェで語り合う情景。",
            charRefs,
            SAMPLE_GEMINI_CONFIG
        );

        assert.equal(req.model, "gemini-nano-banana-3");
        assert.equal(req.store, false);
        assert.deepEqual(req.response_format, {
            type: "image",
            mime_type: "image/png",
            aspect_ratio: "1:1",
            image_size: "2K",
            background: "opaque",
        });
        assert.deepEqual(req.generation_config, {
            thinking_level: "high",
        });
        assert.equal("temperature" in req.generation_config, false);
        assert.equal("temperature" in req, false);
        assert.deepEqual(req.tools, [
            { type: "google_search", search_types: ["web_search", "image_search"] },
        ]);

        // Verify character blocks and absence of Style Reference / text-plan workaround
        const serialized = JSON.stringify(req.input);
        assert.equal(serialized.includes("Style Reference"), false);
        assert.equal(serialized.includes("Do not output any text plan"), false);
        assert.equal(req.input[1].type, "text");
        assert.ok(req.input[1].text.includes('Character Name: "リンカ"'));
        assert.deepEqual(req.input[2], {
            type: "image",
            mime_type: "image/png",
            data: "ZmFrZS1jaGFy",
        });
        assert.equal(req.input[3].type, "text");
        assert.ok(req.input[3].text.includes("夕暮れのカフェで語り合う情景。"));

        // When grounding is off and characterRefs is empty
        const reqOff = imageGenerator.buildInteractionRequest(
            "静かな夜の星空。",
            [],
            { ...SAMPLE_GEMINI_CONFIG, imageGrounding: "off" }
        );
        assert.equal("tools" in reqOff, false);
        assert.deepEqual(reqOff.input, [{ type: "text", text: "静かな夜の星空。" }]);
    });

    it("extracts suggestion links safely from search_suggestions HTML without altering target URLs", () => {
        const html = `
            <div class="chips">
                <a class="chip" href="https://www.google.com/search?q=ramen&amp;client=test" data-href="https://evil.example/after"><span>Tokyo</span> Ramen</a>
                <a data-href="https://evil.example/only">Only Data Href</a>
                <a class="chip" href="https://www.google.com/search?q=ramen&amp;client=test">Duplicate URL</a>
                <a class="chip" href="javascript:alert(1)">Unsafe</a>
                <a class="chip" href="https://example.com/bad url">Space URL</a>
                <a class="chip" href="https://example.com/bad>angle">Angle URL</a>
                <a class="chip" href="https://example.com/bad\\slash">Backslash URL</a>
                <a class="chip" href="https://www.google.com/search?q=2">A &amp;lt; B &apos;C&apos;&nbsp;&#34;D&#34; &#x27;E&#x27; &#12354;</a>
                <a class="chip" href="https://www.google.com/search?q=3">Link 3</a>
                <a class="chip" href="https://www.google.com/search?q=4">Link 4</a>
                <a class="chip" href="https://www.google.com/search?q=5">Link 5</a>
                <a class="chip" href="https://www.google.com/search?q=6">Link 6</a>
            </div>
        `;
        const links = imageGenerator.extractSuggestionLinks([html]);
        assert.equal(links.length, 5);
        assert.deepEqual(links[0], {
            label: "Tokyo Ramen",
            url: "https://www.google.com/search?q=ramen&client=test",
        });
        assert.deepEqual(links[1], {
            label: `A &lt; B 'C' "D" 'E' あ`,
            url: "https://www.google.com/search?q=2",
        });
        assert.equal(links[4].url, "https://www.google.com/search?q=5");

        assert.deepEqual(
            imageGenerator.extractSuggestionLinks([
                `<a data-href="https://evil.example/only">Only Data Href</a>`,
            ]),
            []
        );
    });

    it("extracts grounding metadata across multiple steps, handles is_error, deduplicates queries, and strictly uses anno.url (never image_url)", () => {
        const ungrounded = imageGenerator.extractGroundingMetadata({
            steps: [{ type: "model_output", content: [{ type: "image", data: "abc" }] }],
        });
        assert.equal(ungrounded.used, false);
        assert.deepEqual(ungrounded.queries, []);
        assert.deepEqual(ungrounded.citations, []);
        assert.equal(ungrounded.groundingToolCount, null);

        // All-failed search (is_error: true, zero suggestions/citations/groundingToolCount) -> used: false
        const allFailed = imageGenerator.extractGroundingMetadata({
            steps: [
                {
                    type: "google_search_call",
                    id: "err_only",
                    search_type: "web_search",
                    arguments: { queries: ["failed query"] },
                },
                {
                    type: "google_search_result",
                    call_id: "err_only",
                    is_error: true,
                    result: [],
                },
            ],
        });
        assert.equal(allFailed.used, false);
        assert.deepEqual(allFailed.queries, []);
        assert.equal(allFailed.searchErrors, 1);

        const grounded = imageGenerator.extractGroundingMetadata({
            steps: [
                {
                    type: "google_search_call",
                    id: "call_1",
                    search_type: "web_search",
                    arguments: { queries: ["query one", "query two"] },
                },
                {
                    type: "google_search_result",
                    call_id: "call_1",
                    is_error: true,
                    result: [{ search_suggestions: '<a href="https://google.com/err">Should Skip</a>' }],
                },
                {
                    type: "google_search_call",
                    id: "call_2",
                    search_type: "image_search",
                    arguments: { queries: ["query three", "query three"] },
                },
                {
                    type: "google_search_result",
                    call_id: "call_2",
                    is_error: false,
                    result: [
                        {
                            search_suggestions:
                                '<a href="https://www.google.com/search?q=three&amp;hl=ja">Search Three</a>',
                        },
                    ],
                },
                {
                    type: "google_search_call",
                    id: "call_3",
                    search_type: "web_search",
                    arguments: { queries: ["query three", "query four"] },
                },
                {
                    type: "google_search_result",
                    call_id: "call_3",
                    is_error: false,
                    result: [],
                },
                {
                    type: "model_output",
                    content: [
                        {
                            type: "text",
                            text: "caption",
                            annotations: [
                                {
                                    type: "url_citation",
                                    url: "https://example.com/page-text",
                                    title: "Text Source",
                                },
                            ],
                        },
                        {
                            type: "image",
                            mime_type: "image/png",
                            data: "aW1hZ2U=",
                            annotations: [
                                {
                                    type: "url_citation",
                                    url: "https://example.com/containing-page",
                                    image_url: "https://cdn.example.com/raw-image.jpg",
                                    title: "Image Containing Page",
                                },
                                {
                                    // Only image_url with no containing-page url must NOT be emitted
                                    type: "url_citation",
                                    image_url: "https://cdn.example.com/only-image.jpg",
                                    title: "Raw Image Only",
                                },
                            ],
                        },
                    ],
                },
            ],
            output_image: {
                type: "image",
                mime_type: "image/png",
                data: "aW1hZ2U=",
                annotations: [
                    {
                        type: "url_citation",
                        url: "https://example.com/containing-page",
                        image_url: "https://cdn.example.com/raw-image.jpg",
                        title: "Duplicate Containing Page",
                    },
                ],
            },
            usage: {
                grounding_tool_count: [{ type: "google_search", count: 3 }],
            },
        });

        assert.equal(grounded.used, true);
        assert.deepEqual(grounded.queries, ["query three", "query four"]);
        assert.deepEqual(grounded.searchTypes, ["web_search", "image_search"]);
        assert.equal(grounded.searchErrors, 1);
        assert.equal(grounded.hasSearchSuggestionsHtml, true);
        assert.deepEqual(grounded.suggestionLinks, [
            { label: "Search Three", url: "https://www.google.com/search?q=three&hl=ja" },
        ]);
        assert.deepEqual(grounded.citations, [
            { title: "Text Source", url: "https://example.com/page-text" },
            { title: "Image Containing Page", url: "https://example.com/containing-page" },
        ]);
        assert.equal(grounded.groundingToolCount, 3);
    });

    it("validates base64 data in extractOutputImage() for primary output_image and step fallbacks", async () => {
        const primaryBytes = Buffer.from("PRIMARY_PNG");
        const fallbackBytes = Buffer.from("FALLBACK_PNG");

        // Primary interaction.output_image wins when valid
        const primary = imageGenerator.extractOutputImage({
            output_image: {
                type: "image",
                mime_type: "image/png",
                data: primaryBytes.toString("base64"),
            },
            steps: [
                {
                    type: "model_output",
                    content: [
                        { type: "image", mime_type: "image/jpeg", data: fallbackBytes.toString("base64") },
                    ],
                },
            ],
        });
        assert.deepEqual(Buffer.from(primary.data, "base64"), primaryBytes);
        assert.equal(primary.mime_type, "image/png");

        // Invalid output_image.data ("   ", "!!!", 12345) cleanly falls back to valid model_output step
        for (const badData of ["   ", "!!!", 12345, null]) {
            const res = await imageGenerator.generateImage("まとめ", {
                ai: {
                    models: { generateContent: async () => ({ text: "物語形式プロンプト" }) },
                    interactions: {
                        create: async () => ({
                            status: "completed",
                            output_image: { type: "image", mime_type: "image/png", data: badData },
                            steps: [
                                {
                                    type: "model_output",
                                    content: [
                                        {
                                            type: "image",
                                            mime_type: "image/png",
                                            data: fallbackBytes.toString("base64"),
                                        },
                                    ],
                                },
                            ],
                        }),
                    },
                },
                geminiConfig: SAMPLE_GEMINI_CONFIG,
                characterRefs: [],
                retryOptions: { initialDelayMs: 1, maxDurationMs: 0 },
            });
            assert.deepEqual(res.buffer, fallbackBytes);
        }

        // Rejects cleanly (never returns 0-byte Buffer or raw TypeError) when no valid base64 exists
        for (const badData of ["   ", "!!!", 12345]) {
            await assert.rejects(
                () =>
                    imageGenerator.generateImage("まとめ", {
                        ai: {
                            models: { generateContent: async () => ({ text: "物語形式プロンプト" }) },
                            interactions: {
                                create: async () => ({
                                    status: "completed",
                                    output_image: { type: "image", mime_type: "image/png", data: badData },
                                    steps: [
                                        {
                                            type: "model_output",
                                            content: [{ type: "image", mime_type: "image/png", data: "   " }],
                                        },
                                    ],
                                }),
                            },
                        },
                        geminiConfig: SAMPLE_GEMINI_CONFIG,
                        characterRefs: [],
                        retryOptions: { initialDelayMs: 1, maxDurationMs: 0 },
                    }),
                /画像が返却されませんでした/
            );
        }
    });

    it("executes 2-stage generateImage with mocked client, skips thought parts, and returns { buffer, mimeType, grounding }", async () => {
        const fakePngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        let capturedGenerateContentArg = null;
        let capturedInteractionArg = null;

        const mockAi = {
            models: {
                generateContent: async (arg) => {
                    capturedGenerateContentArg = arg;
                    return {
                        candidates: [
                            {
                                content: {
                                    parts: [
                                        { thought: true, text: "内部思考メモ" },
                                        { text: "鮮やかなアニメ調の教室で語り合うシーン。" },
                                    ],
                                },
                            },
                        ],
                    };
                },
            },
            interactions: {
                create: async (arg) => {
                    capturedInteractionArg = arg;
                    return {
                        status: "completed",
                        steps: [
                            { type: "thought", content: [{ type: "image", data: "dGhvdWdodA==" }] },
                            {
                                type: "google_search_call",
                                id: "c1",
                                search_type: "web_search",
                                arguments: { queries: ["cafe interior"] },
                            },
                            {
                                type: "google_search_result",
                                call_id: "c1",
                                result: [
                                    {
                                        search_suggestions:
                                            '<a href="https://www.google.com/search?q=cafe">cafe</a>',
                                    },
                                ],
                            },
                            {
                                type: "model_output",
                                content: [
                                    {
                                        type: "image",
                                        mime_type: "image/png",
                                        data: fakePngBytes.toString("base64"),
                                    },
                                ],
                            },
                        ],
                        // Intentionally omit output_image to test fallback step scanning too
                    };
                },
            },
        };

        const result = await imageGenerator.generateImage("リンカと雑談した1週間でした。", {
            ai: mockAi,
            geminiConfig: SAMPLE_GEMINI_CONFIG,
            characterRefs: [{ name: "リンカ", mimeType: "image/png", data: "Y2hhcg==" }],
            retryOptions: { initialDelayMs: 1, maxDurationMs: 100 },
        });

        assert.equal(capturedGenerateContentArg.model, "gemini-4-hydrogen");
        assert.equal(capturedInteractionArg.model, "gemini-nano-banana-3");
        assert.equal(capturedInteractionArg.store, false);
        assert.equal(capturedInteractionArg.response_format.image_size, "2K");
        assert.equal(capturedInteractionArg.generation_config.thinking_level, "high");
        assert.equal(
            capturedInteractionArg.input.at(-1).text.includes("内部思考メモ"),
            false
        );
        assert.equal(
            capturedInteractionArg.input.at(-1).text.includes("鮮やかなアニメ調の教室"),
            true
        );

        assert.deepEqual(result.buffer, fakePngBytes);
        assert.equal(result.mimeType, "image/png");
        assert.equal(result.grounding.used, true);
        assert.deepEqual(result.grounding.suggestionLinks, [
            { label: "cafe", url: "https://www.google.com/search?q=cafe" },
        ]);
    });

    it("throws clear error when Interactions API returns no image", async () => {
        const mockAi = {
            models: {
                generateContent: async () => ({ text: "物語形式プロンプト" }),
            },
            interactions: {
                create: async () => ({
                    status: "failed",
                    errors: [{ code: "SAFETY", message: "blocked" }],
                    steps: [{ type: "thought", content: [{ type: "image", data: "dGhvdWdodA==" }] }],
                }),
            },
        };

        await assert.rejects(
            () =>
                imageGenerator.generateImage("まとめテキスト", {
                    ai: mockAi,
                    geminiConfig: SAMPLE_GEMINI_CONFIG,
                    characterRefs: [],
                    retryOptions: { initialDelayMs: 1, maxDurationMs: 0 },
                }),
            /画像が返却されませんでした/
        );
    });

    it("parses suggestion links in linear time O(N), resists title/href spoofing, and blocks NUL/surrogate/prototype HTML entities", () => {
        // ReDoS regression: 20,000 consecutive spaces inside unclosed/malformed <a> must finish well under 100ms
        const payloads = [
            "<a" + " ".repeat(20_000) + ">",
            "<a " + " ".repeat(20_000) + ">x</a>",
            "<a " + "a".repeat(20_000) + ">x</a>",
            "<a >".repeat(5_000),
        ];
        const t0 = performance.now();
        for (const payload of payloads) {
            assert.deepEqual(imageGenerator.extractSuggestionLinks([payload]), []);
        }
        const elapsedMs = performance.now() - t0;
        assert.ok(elapsedMs < 100, `Expected linear O(N) parsing (< 100ms), got ${elapsedMs.toFixed(2)}ms`);

        // Attribute spoofing via title="see href='...'", angle bracket inside aria-label, duplicate href, and <a-custom>
        const spoofedHtml = `
            <a-custom href="https://evil.example/custom">Custom</a-custom>
            <a title="see href='https://evil.example/fake'" href="https://www.google.com/search?q=real" href="https://evil.example/second">Real</a>
            <a href="https://www.google.com/search?q=gt" aria-label="1 > 0">SafeLabel</a>
        `;
        assert.deepEqual(imageGenerator.extractSuggestionLinks([spoofedHtml]), [
            { label: "Real", url: "https://www.google.com/search?q=real" },
            { label: "SafeLabel", url: "https://www.google.com/search?q=gt" },
        ]);

        // Prototype-property entity names (&constructor; / &toString;) and unsafe numeric entities (&#0;, controls, surrogates)
        const entityHtml = `
            <a href="https://www.google.com/search?q=proto">&constructor; &toString;</a>
            <a href="https://www.google.com/search?q=ctrl">A&#0;B&#x00;C&#7;D&#127;E&#xD800;F&#xDFFF;G&#55296;H&#x1F600;</a>
        `;
        const entityLinks = imageGenerator.extractSuggestionLinks([entityHtml]);
        assert.equal(entityLinks.length, 2);
        assert.equal(entityLinks[0].label, "&constructor; &toString;");
        assert.equal(entityLinks[1].label, "A&#0;B&#x00;C&#7;D&#127;E&#xD800;F&#xDFFF;G&#55296;H😀");
        assert.equal(entityLinks[1].label.includes("\u0000"), false);
        assert.equal(entityLinks[1].label.isWellFormed(), true);
    });

    it("suppresses failed queries and marks used=false when all search results failed despite missing or mismatched IDs", () => {
        const missingCallId = imageGenerator.extractGroundingMetadata({
            steps: [
                {
                    type: "google_search_call",
                    search_type: "web_search",
                    arguments: { queries: ["missing id query"] },
                },
                {
                    type: "google_search_result",
                    call_id: "c1",
                    is_error: true,
                    result: [],
                },
            ],
        });
        assert.equal(missingCallId.used, false);
        assert.deepEqual(missingCallId.queries, []);
        assert.equal(missingCallId.searchErrors, 1);

        const mismatchedCallId = imageGenerator.extractGroundingMetadata({
            steps: [
                {
                    type: "google_search_call",
                    id: "call-A",
                    search_type: "web_search",
                    arguments: { queries: ["mismatched id query"] },
                },
                {
                    type: "google_search_result",
                    call_id: "call-B",
                    is_error: true,
                    result: [],
                },
            ],
        });
        assert.equal(mismatchedCallId.used, false);
        assert.deepEqual(mismatchedCallId.queries, []);
        assert.equal(mismatchedCallId.searchErrors, 1);
    });

    it("rejects non-base64 ASCII prose in output_image.data and falls back when promptResponse.text() returns whitespace", async () => {
        const fallbackBytes = Buffer.from("REAL_FALLBACK_PNG");

        // Non-base64 prose in output_image.data must NOT decode to garbage bytes; must fall back to valid step
        const extracted = imageGenerator.extractOutputImage({
            output_image: {
                type: "image",
                mime_type: "image/png",
                data: "error: image failed!",
            },
            steps: [
                {
                    type: "model_output",
                    content: [
                        {
                            type: "image",
                            mime_type: "image/png",
                            data: fallbackBytes.toString("base64"),
                        },
                    ],
                },
            ],
        });
        assert.ok(extracted);
        assert.deepEqual(Buffer.from(extracted.data, "base64"), fallbackBytes);

        // Without valid fallback, non-base64 prose returns null
        assert.equal(
            imageGenerator.extractOutputImage({
                output_image: {
                    type: "image",
                    mime_type: "image/png",
                    data: "error: image failed!",
                },
            }),
            null
        );

        // Stage 1 extractPromptText parity: function returning whitespace falls back to non-thought candidates
        let capturedPrompt = "";
        const res = await imageGenerator.generateImage("まとめテスト", {
            ai: {
                models: {
                    generateContent: async () => ({
                        text: () => "   \n  ",
                        candidates: [
                            {
                                content: {
                                    parts: [
                                        { thought: true, text: "思考パート" },
                                        { text: "夕焼けの公園で集まる温かなシーン。" },
                                    ],
                                },
                            },
                        ],
                    }),
                },
                interactions: {
                    create: async (req) => {
                        capturedPrompt = req.input.at(-1).text;
                        return {
                            status: "completed",
                            output_image: {
                                type: "image",
                                mime_type: "image/png",
                                data: `  ${fallbackBytes.toString("base64")}  `,
                            },
                        };
                    },
                },
            },
            geminiConfig: SAMPLE_GEMINI_CONFIG,
            characterRefs: [],
            retryOptions: { initialDelayMs: 1, maxDurationMs: 0 },
        });
        assert.equal(capturedPrompt, "夕焼けの公園で集まる温かなシーン。");
        assert.equal(capturedPrompt.includes("思考パート"), false);
        assert.deepEqual(res.buffer, fallbackBytes);
    });
});
