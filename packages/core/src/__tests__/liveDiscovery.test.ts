import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AppConfig, SessionLogDirectoryConfig } from "@agentlens/contracts";
import { describe, expect, it, vi } from "vitest";
import { mergeConfig } from "../config.js";
import { discoverTraceFiles } from "../discovery.js";
import { TraceIndex } from "../traceIndex.js";
import {
  createTraceWatcher,
  defaultTraceWatchStrategy,
  dropNestedRoots,
  isTraceCandidatePath,
  type TraceWatchStrategy,
} from "../traceWatcher.js";

const CONVERSATION_ID = "c3fa9a43-e2c4-440f-b3fe-865cfd625c0e";
const ANTIGRAVITY_ROW = JSON.stringify({
  step_index: 0,
  source: "USER_EXPLICIT",
  type: "USER_INPUT",
  status: "DONE",
  created_at: "2026-12-04T11:34:19Z",
  content: "hi there",
});
// Recursive watching is what macOS runs; elsewhere it is not the default and stays untested.
const STRATEGIES: TraceWatchStrategy[] = process.platform === "darwin" ? ["recursive", "per-directory"] : ["per-directory"];

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function sessionLogConfig(sessionLogDirectories: SessionLogDirectoryConfig[]): AppConfig {
  const defaults = mergeConfig();
  const sources = Object.fromEntries(
    Object.entries(defaults.sources).map(([name, profile]) => [name, { ...profile, enabled: false, roots: [] }]),
  );
  return mergeConfig({
    scan: { ...defaults.scan, intervalMinMs: 60, intervalMaxMs: 200, fullRescanIntervalMs: 600_000, batchDebounceMs: 40 },
    sessionLogDirectories,
    sources,
  });
}

async function writeAntigravitySession(antigravityHome: string, conversationId: string): Promise<string> {
  const logsDir = path.join(antigravityHome, "brain", conversationId, ".system_generated", "logs");
  await mkdir(logsDir, { recursive: true });
  await writeFile(path.join(logsDir, "transcript.jsonl"), `${ANTIGRAVITY_ROW}\n`, "utf8");
  await writeFile(path.join(logsDir, "transcript_full.jsonl"), `${ANTIGRAVITY_ROW}\n`, "utf8");
  return path.join(logsDir, "transcript.jsonl");
}

async function waitForSummary(index: TraceIndex, sessionId: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const summary = index.getSummaries().find((item) => item.path.includes(sessionId));
    if (summary || Date.now() >= deadline) return summary;
    await sleep(25);
  }
}

describe.each(STRATEGIES)("live antigravity sessions (%s watching)", (watchStrategy) => {
  it("indexes a session started while running as antigravity, inside a gemini home", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-live-"));
    const geminiHome = path.join(root, ".gemini");
    const antigravityHome = path.join(geminiHome, "antigravity-cli");
    await mkdir(path.join(antigravityHome, "brain"), { recursive: true });
    await mkdir(path.join(geminiHome, "tmp"), { recursive: true });

    const index = new TraceIndex(
      sessionLogConfig([
        { directory: geminiHome, logType: "gemini" },
        { directory: antigravityHome, logType: "antigravity" },
      ]),
      { watchStrategy },
    );
    await index.start();
    try {
      await sleep(200);
      await writeFile(path.join(antigravityHome, "history.jsonl"), `${JSON.stringify({ display: "hi there" })}\n`, "utf8");
      await writeAntigravitySession(antigravityHome, CONVERSATION_ID);

      const summary = await waitForSummary(index, CONVERSATION_ID);
      expect(summary?.agent).toBe("antigravity");
      expect(summary?.parser).toBe("antigravity");
      expect(summary?.sessionId).toBe(CONVERSATION_ID);
      // Antigravity's prompt history is not a Gemini session.
      await sleep(300);
      expect(index.getSummaries().map((item) => path.basename(item.path))).toEqual(["transcript.jsonl"]);
    } finally {
      index.stop();
    }
  });
});

describe("live session discovery", () => {
  it("indexes a session whose directories appear right after another new directory", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-live-"));
    const claudeHome = path.join(root, ".claude");
    const antigravityHome = path.join(root, ".gemini", "antigravity-cli");
    await mkdir(path.join(antigravityHome, "brain"), { recursive: true });
    // Enough watched directories that re-arming a per-directory watcher on macOS loses events.
    for (let project = 0; project < 1_500; project += 1) {
      await mkdir(path.join(claudeHome, "projects", `project-${project}`), { recursive: true });
    }

    const index = new TraceIndex(
      sessionLogConfig([
        { directory: claudeHome, logType: "claude" },
        { directory: antigravityHome, logType: "antigravity" },
      ]),
    );
    await index.start();
    try {
      await sleep(1_500);
      for (const gapMs of [10, 30, 80]) {
        const conversationId = `conversation-${gapMs}`;
        await mkdir(path.join(claudeHome, "projects", `new-project-${gapMs}`, "subagents"), { recursive: true });
        await sleep(gapMs);
        await writeAntigravitySession(antigravityHome, conversationId);
        expect((await waitForSummary(index, conversationId, 3_000))?.agent, `${gapMs}ms after a new directory`).toBe("antigravity");
      }
    } finally {
      index.stop();
    }
  }, 30_000);

  it("leaves antigravity files to their own log directory when a gemini directory contains them", async () => {
    // A gemini directory inside a "tmp" folder takes every .jsonl below it.
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-live-"));
    const geminiHome = path.join(root, "tmp", ".gemini");
    const antigravityHome = path.join(geminiHome, "antigravity-cli");
    const transcriptPath = await writeAntigravitySession(antigravityHome, CONVERSATION_ID);
    await writeFile(path.join(antigravityHome, "history.jsonl"), `${JSON.stringify({ display: "hi there" })}\n`, "utf8");

    const discovered = await discoverTraceFiles(
      sessionLogConfig([
        { directory: geminiHome, logType: "gemini" },
        { directory: antigravityHome, logType: "antigravity" },
      ]),
    );

    expect(discovered.map((file) => [file.path, file.agentHint])).toEqual([[transcriptPath, "antigravity"]]);
  });
});

describe("trace watcher", () => {
  it("watches recursively on macOS and per directory elsewhere", () => {
    expect(defaultTraceWatchStrategy("darwin")).toBe("recursive");
    expect(defaultTraceWatchStrategy("linux")).toBe("per-directory");
  });

  it("drops roots that another root already covers", () => {
    const roots = ["/home/a/.gemini/tmp", "/home/a/.opencode/storage", "/home/a/.opencode/storage/session", "/home/a/.gemini/tmp"];
    expect(dropNestedRoots(roots)).toEqual(["/home/a/.gemini/tmp", "/home/a/.opencode/storage"].map((root) => path.resolve(root)));
  });

  it.runIf(process.platform === "darwin")("starts watching a root that appears later and asks for a rescan", async () => {
    const root = path.join(await mkdtemp(path.join(os.tmpdir(), "agentlens-live-")), "brain");
    const changed: string[] = [];
    const attached: string[] = [];
    vi.useFakeTimers({ toFake: ["setInterval"] });
    const watcher = createTraceWatcher({
      roots: [root],
      strategy: "recursive",
      writeStabilityMs: 35,
      onChange: (filePath) => changed.push(filePath),
      onRootAttached: (attachedRoot) => attached.push(attachedRoot),
    });
    try {
      await mkdir(root);
      vi.advanceTimersByTime(60_000);
      expect(attached).toEqual([root]);

      await sleep(200);
      await mkdir(path.join(root, "session", "logs"), { recursive: true });
      await writeFile(path.join(root, "session", "logs", "transcript.jsonl"), `${ANTIGRAVITY_ROW}\n`, "utf8");
      await vi.waitFor(() => expect(changed).toContain(path.join(root, "session", "logs", "transcript.jsonl")), { timeout: 3_000 });
    } finally {
      vi.useRealTimers();
      await watcher.close();
    }
  });

  it.runIf(process.platform === "darwin")("leaves files written just before it started to the startup scan", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentlens-live-"));
    for (let file = 0; file < 50; file += 1) {
      await writeFile(path.join(root, `before-${file}.jsonl`), `${ANTIGRAVITY_ROW}\n`, "utf8");
    }
    const changed: string[] = [];
    const watcher = createTraceWatcher({
      roots: [root],
      strategy: "recursive",
      writeStabilityMs: 35,
      onChange: (filePath) => changed.push(path.basename(filePath)),
      onRootAttached: () => {},
    });
    try {
      await sleep(300);
      await writeFile(path.join(root, "after.jsonl"), `${ANTIGRAVITY_ROW}\n`, "utf8");
      await vi.waitFor(() => expect(changed).toContain("after.jsonl"), { timeout: 3_000 });
      expect(changed).toEqual(["after.jsonl"]);
    } finally {
      await watcher.close();
    }
  });

  it("reports only trace file types outside agentlens's own runs", () => {
    expect(isTraceCandidatePath("/logs/transcript.jsonl")).toBe(true);
    expect(isTraceCandidatePath("/logs/session.JSON")).toBe(true);
    expect(isTraceCandidatePath("/logs/conversation.db")).toBe(false);
    expect(isTraceCandidatePath("/tmp/agentlens-rag-1/session.jsonl")).toBe(false);
  });
});
