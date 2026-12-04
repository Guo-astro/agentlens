import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AppConfig, SessionLogDirectoryConfig } from "@agentlens/contracts";
import { describe, expect, it } from "vitest";
import { mergeConfig } from "../config.js";
import { discoverTraceFiles } from "../discovery.js";
import { TraceIndex } from "../traceIndex.js";

const CONVERSATION_ID = "c3fa9a43-e2c4-440f-b3fe-865cfd625c0e";
const ANTIGRAVITY_ROW = JSON.stringify({
  step_index: 0,
  source: "USER_EXPLICIT",
  type: "USER_INPUT",
  status: "DONE",
  created_at: "2026-12-04T11:34:19Z",
  content: "hi there",
});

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

describe("live antigravity sessions", () => {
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

describe("session log directory ownership", () => {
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
