import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseCliArgs, countTotalMessages } from "../src/index.js";
import { loadDotenv, resetConfigCache } from "../src/config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX_PATH = path.resolve(__dirname, "..", "src", "index.js");

describe("src/index.js", () => {
    it("parses default CLI args and env vars cleanly without running main() on import", () => {
        assert.deepEqual(parseCliArgs([], {}), {
            dryRun: false,
            outputPath: null,
        });
    });

    it("parses --dry-run, --output <path>, --output=<path>, DRY_RUN normalization, and env fallbacks", () => {
        assert.deepEqual(
            parseCliArgs(["--dry-run", "--output", "./out/preview.png"], {}),
            { dryRun: true, outputPath: "./out/preview.png" }
        );

        assert.deepEqual(
            parseCliArgs(["--output=/path/to/image.png"], { DRY_RUN: "true" }),
            { dryRun: true, outputPath: "/path/to/image.png" }
        );

        assert.deepEqual(
            parseCliArgs([], { DRY_RUN: " TRUE ", OUTPUT_IMAGE_PATH: "./env-out.png" }),
            { dryRun: true, outputPath: "./env-out.png" }
        );

        assert.deepEqual(
            parseCliArgs([], { DRY_RUN: "false" }),
            { dryRun: false, outputPath: null }
        );

        // CLI --output takes precedence over OUTPUT_IMAGE_PATH
        assert.deepEqual(
            parseCliArgs(["--output", "./cli-out.png"], { OUTPUT_IMAGE_PATH: "./env-out.png" }),
            { dryRun: false, outputPath: "./cli-out.png" }
        );
    });

    it("throws clear errors on unrecognized CLI flags and missing or whitespace-only --output values", () => {
        for (const badFlag of ["--dryrun", "--dry_run", "--dry-run=true", "-x", "unexpected-arg"]) {
            assert.throws(
                () => parseCliArgs([badFlag], {}),
                /不明なオプションです/
            );
        }

        assert.throws(() => parseCliArgs(["--output"], {}), /--output/);
        assert.throws(() => parseCliArgs(["--output", "--dry-run"], {}), /--output/);
        assert.throws(() => parseCliArgs(["--output", "   "], {}), /--output/);
        assert.throws(
            () => parseCliArgs(["--output", "   "], { OUTPUT_IMAGE_PATH: "/env/out.png" }),
            /--output/
        );
        assert.throws(() => parseCliArgs(["--output="], {}), /--output=/);
        assert.throws(() => parseCliArgs(["--output=   "], {}), /--output=/);
    });

    it("loads .env DRY_RUN=true and OUTPUT_IMAGE_PATH before getConfig(), while CLI --dry-run overrides .env DRY_RUN=false", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "enikki-index-dotenv-test-"));
        const cleanEnv = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
        const origCwd = process.cwd();
        const savedDryRun = process.env.DRY_RUN;
        const savedOutputPath = process.env.OUTPUT_IMAGE_PATH;

        try {
            // 1. .env sets DRY_RUN=true + OUTPUT_IMAGE_PATH (no CLI flags)
            fs.writeFileSync(
                path.join(tmpDir, ".env"),
                "DRY_RUN=true\nOUTPUT_IMAGE_PATH=./from-dotenv.png\n"
            );
            const runDotenvDryRun = spawnSync(process.execPath, [INDEX_PATH], {
                cwd: tmpDir,
                env: cleanEnv,
                encoding: "utf8",
            });
            assert.equal(runDotenvDryRun.status, 1);
            assert.ok(runDotenvDryRun.stdout.includes("🧪 DRY_RUN モードで実行します"));
            assert.ok(runDotenvDryRun.stderr.includes("DISCORD_BOT_TOKEN"));

            // Verify exact resolved options after loadDotenv()
            process.chdir(tmpDir);
            delete process.env.DRY_RUN;
            delete process.env.OUTPUT_IMAGE_PATH;
            resetConfigCache();
            loadDotenv({ quiet: true });
            assert.deepEqual(parseCliArgs([], process.env), {
                dryRun: true,
                outputPath: "./from-dotenv.png",
            });

            // 2. --dry-run + .env OUTPUT_IMAGE_PATH (no DRY_RUN in .env)
            fs.writeFileSync(
                path.join(tmpDir, ".env"),
                "OUTPUT_IMAGE_PATH=./from-dotenv-cli.png\n"
            );
            const runCliWithDotenvOutput = spawnSync(process.execPath, [INDEX_PATH, "--dry-run"], {
                cwd: tmpDir,
                env: cleanEnv,
                encoding: "utf8",
            });
            assert.equal(runCliWithDotenvOutput.status, 1);
            assert.ok(runCliWithDotenvOutput.stdout.includes("🧪 DRY_RUN モードで実行します"));
            assert.ok(runCliWithDotenvOutput.stderr.includes("DISCORD_BOT_TOKEN"));

            delete process.env.DRY_RUN;
            delete process.env.OUTPUT_IMAGE_PATH;
            resetConfigCache();
            loadDotenv({ quiet: true });
            assert.deepEqual(parseCliArgs(["--dry-run"], process.env), {
                dryRun: true,
                outputPath: "./from-dotenv-cli.png",
            });

            // 3. CLI --dry-run overrides .env DRY_RUN=false while preserving .env OUTPUT_IMAGE_PATH
            fs.writeFileSync(
                path.join(tmpDir, ".env"),
                "DRY_RUN=false\nOUTPUT_IMAGE_PATH=./override-check.png\n"
            );
            const runCliOverridesDotenvFalse = spawnSync(
                process.execPath,
                [INDEX_PATH, "--dry-run"],
                {
                    cwd: tmpDir,
                    env: cleanEnv,
                    encoding: "utf8",
                }
            );
            assert.equal(runCliOverridesDotenvFalse.status, 1);
            assert.ok(runCliOverridesDotenvFalse.stdout.includes("🧪 DRY_RUN モードで実行します"));
            assert.ok(runCliOverridesDotenvFalse.stderr.includes("DISCORD_BOT_TOKEN"));

            // Verify startup sequence: pre-arming process.env.DRY_RUN="true" prevents dotenv DRY_RUN=false overwrite
            delete process.env.DRY_RUN;
            delete process.env.OUTPUT_IMAGE_PATH;
            resetConfigCache();
            const cliOnly = parseCliArgs(["--dry-run"], {});
            assert.equal(cliOnly.dryRun, true);
            process.env.DRY_RUN = "true";
            loadDotenv({ quiet: true });
            assert.equal(process.env.DRY_RUN, "true");
            assert.deepEqual(parseCliArgs(["--dry-run"], process.env), {
                dryRun: true,
                outputPath: "./override-check.png",
            });

            // 4. Unknown CLI flag fails fast before loading .env or touching Discord
            const runBadFlag = spawnSync(process.execPath, [INDEX_PATH, "--dryrun"], {
                cwd: tmpDir,
                env: cleanEnv,
                encoding: "utf8",
            });
            assert.equal(runBadFlag.status, 1);
            assert.ok(runBadFlag.stderr.includes("不明なオプションです: --dryrun"));
        } finally {
            process.chdir(origCwd);
            resetConfigCache();
            if (savedDryRun === undefined) delete process.env.DRY_RUN;
            else process.env.DRY_RUN = savedDryRun;
            if (savedOutputPath === undefined) delete process.env.OUTPUT_IMAGE_PATH;
            else process.env.OUTPUT_IMAGE_PATH = savedOutputPath;
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("counts total messages across multiple guilds and channels", () => {
        const serverData = new Map([
            [
                "Guild A",
                [
                    { channelName: "general", messages: [{}, {}] },
                    { channelName: "random", messages: [{}] },
                ],
            ],
            [
                "Guild B",
                [{ channelName: "forum > thread1", messages: [{}, {}, {}] }],
            ],
        ]);
        assert.equal(countTotalMessages(serverData), 6);
        assert.equal(countTotalMessages(new Map()), 0);
    });
});
