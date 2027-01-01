import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigStore, normalizeConfig, stateFilePath, type ModelRef, type PiFeishuConfig } from "../../src/config.js";
import { StateStore } from "../../src/state.js";
import { AgentManager } from "../../src/pi/agent-manager.js";
import { PiFeishuGateway } from "../../src/feishu/gateway.js";
import { createLogger, type Logger } from "../../src/util/logger.js";
import { createFakePiFactory, type FakePiFactory, type FakeProcessBehavior, type FakePiProcess } from "./fake-pi.js";
import { FakeTransport, type FakeTransportOptions } from "./fake-transport.js";

export interface TestWorldOptions {
  defaultModel?: ModelRef | null;
  allowedOpenIds?: string[];
  allowedRoots?: string[];
  streamIntervalMs?: number;
  maxLiveSessions?: number;
  showThinking?: boolean;
  behavior?: FakeProcessBehavior;
  transport?: FakeTransportOptions;
  config?: Partial<PiFeishuConfig>;
}

export interface TestWorld {
  dir: string;
  home: string;
  projectDir: string;
  projectDir2: string;
  configFile: string;
  configStore: ConfigStore;
  stateStore: StateStore;
  manager: AgentManager;
  transport: FakeTransport;
  gateway: PiFeishuGateway;
  fake: FakePiFactory;
  logger: Logger;
  logs: string[];
  cleanup: () => void;
}

export function createTestWorld(options: TestWorldOptions = {}): TestWorld {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-feishu-test-"));
  const home = path.join(dir, "home");
  const projectDir = path.join(dir, "project-alpha");
  const projectDir2 = path.join(dir, "project-beta");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(projectDir2, { recursive: true });
  const configFile = path.join(home, "config.json");
  const now = "2027-01-02T00:00:00.000Z";

  const config = normalizeConfig(
    {
      version: 1,
      appId: "cli_test_app",
      appSecret: "test_secret",
      domain: "feishu",
      botName: "Fake Pi Bot",
      defaultModel: options.defaultModel === undefined ? { provider: "anthropic", id: "claude-sonnet" } : options.defaultModel,
      defaultCwd: projectDir,
      allowedOpenIds: options.allowedOpenIds ?? [],
      allowedRoots: options.allowedRoots ?? [],
      piCommand: "fake-pi",
      maxLiveSessions: options.maxLiveSessions ?? 4,
      streamIntervalMs: 1000,
      showThinking: options.showThinking ?? false,
      createdAt: now,
      updatedAt: now,
      ...options.config,
    },
    { now },
  );
  // normalizeConfig clamps the interval to >=150ms; tests use a much tighter loop.
  config.streamIntervalMs = options.streamIntervalMs ?? 5;
  const configStore = new ConfigStore(configFile, config);
  configStore.save();

  const logs: string[] = [];
  const logger = createLogger({ level: "debug", write: (line) => logs.push(line) });
  const stateStore = new StateStore(stateFilePath(home), logger);
  const fake = createFakePiFactory(options.behavior);
  const manager = new AgentManager({ configStore, stateStore, logger, processFactory: fake });
  const transport = new FakeTransport(options.transport);
  const gateway = new PiFeishuGateway({ transport, configStore, stateStore, manager, logger, modelCacheTtlMs: 60_000 });

  return {
    dir,
    home,
    projectDir,
    projectDir2,
    configFile,
    configStore,
    stateStore,
    manager,
    transport,
    gateway,
    fake,
    logger,
    logs,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

export function assistantMessageEvent(type: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return { type, ...fields };
}

export const SAMPLE_USAGE = {
  input: 120,
  output: 30,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 150,
  cost: { input: 0.0004, output: 0.0006, cacheRead: 0, cacheWrite: 0, total: 0.001 },
};

/** Emit a complete successful assistant text run on a FakePiProcess. */
export function emitTextRun(proc: FakePiProcess, text: string, options: { chunks?: string[]; usage?: boolean } = {}): void {
  const chunks = options.chunks ?? [text];
  proc.emit({ type: "agent_start" });
  proc.emit({ type: "message_start", message: { role: "assistant", content: [] } });
  for (const chunk of chunks) {
    proc.emit({ type: "message_update", assistantMessageEvent: assistantMessageEvent("text_delta", { contentIndex: 0, delta: chunk }) });
  }
  proc.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      stopReason: "stop",
      ...(options.usage === false ? {} : { usage: SAMPLE_USAGE }),
    },
  });
  proc.emit({ type: "turn_end", message: { role: "assistant" }, toolResults: [] });
  proc.emit({ type: "agent_end", messages: [], willRetry: false });
  proc.emit({ type: "agent_settled", aborted: false });
}

export async function waitFor(condition: () => boolean, timeoutMs = 3000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}
