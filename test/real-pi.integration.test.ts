import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ConfigStore, normalizeConfig } from "../src/config.js";
import { StateStore } from "../src/state.js";
import { AgentManager } from "../src/pi/agent-manager.js";
import { PiFeishuGateway } from "../src/feishu/gateway.js";
import { createLogger } from "../src/util/logger.js";
import { FakeTransport, cardTitle } from "./helpers/fake-transport.js";
import { plain, waitForTitle } from "./helpers/gateway-helpers.js";
import { startMockLlmServer, type MockLlmServer } from "./helpers/mock-llm-server.js";
import { waitFor } from "./helpers/world.js";

/**
 * Full end-to-end check against a REAL Pi CLI (`@earendil-works/pi-coding-agent` 1.12.x)
 * talking to a local OpenAI-compatible mock server, without touching the user's Pi config.
 *
 * Run with:
 *   PI_REAL_CLI=/path/to/pi/dist/bundle/cli.js npx vitest run test/real-pi.integration.test.ts
 * Skipped automatically when PI_REAL_CLI is unset.
 */
const REAL_PI = process.env.PI_REAL_CLI;
const describeReal = REAL_PI ? describe : describe.skip;

interface RealWorld {
  dir: string;
  home: string;
  projectA: string;
  projectB: string;
  configStore: ConfigStore;
  stateStore: StateStore;
  manager: AgentManager;
  transport: FakeTransport;
  gateway: PiFeishuGateway;
  cleanup(): Promise<void>;
}

describeReal("real Pi CLI end-to-end (mock LLM provider)", () => {
  let mock: MockLlmServer;
  let agentDir: string;
  let previousAgentDir: string | undefined;
  const worlds: RealWorld[] = [];

  beforeAll(async () => {
    mock = await startMockLlmServer();
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-feishu-real-agent-"));
    fs.writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify(
        {
          providers: {
            mock: {
              baseUrl: `${mock.url}/v1`,
              apiKey: "mock-key",
              api: "openai-completions",
              authHeader: true,
              models: [
                { id: "mock-sonnet", name: "Mock Sonnet", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
                { id: "mock-fast", name: "Mock Fast", reasoning: true, input: ["text"], contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
              ],
            },
          },
        },
        null,
        2,
      ),
    );
    fs.mkdirSync(path.join(agentDir, "prompts"));
    fs.writeFileSync(path.join(agentDir, "prompts", "test-template.md"), "RENDERED $ARGUMENTS");
    fs.mkdirSync(path.join(agentDir, "extensions"));
    fs.writeFileSync(path.join(agentDir, "extensions", "test.ts"), `
      export default function(pi) {
        pi.registerCommand("hello-test", { description: "Test command", handler: async (args, ctx) => {
          ctx.ui.notify("echo " + args, "info");
        } });
      }
    `);
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
  });

  afterAll(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await mock.close();
    // Pi may still flush its session files for a moment after shutdown on Windows.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        fs.rmSync(agentDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  });

  afterEach(async () => {
    while (worlds.length > 0) {
      const world = worlds.pop()!;
      await world.cleanup();
    }
    mock.requests.length = 0;
  });

  async function createRealWorld(options: { defaultModel?: { provider: string; id: string } | null } = {}): Promise<RealWorld> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-feishu-real-"));
    const home = path.join(dir, "home");
    const projectA = path.join(dir, "project-a");
    const projectB = path.join(dir, "project-b");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(projectA, { recursive: true });
    fs.mkdirSync(projectB, { recursive: true });
    const configStore = new ConfigStore(
      path.join(home, "config.json"),
      normalizeConfig({
        appId: "cli_real_test",
        appSecret: "secret",
        defaultCwd: projectA,
        defaultModel: options.defaultModel === undefined ? { provider: "mock", id: "mock-sonnet" } : options.defaultModel,
        piCommand: process.execPath,
        piArgs: [REAL_PI!],
        streamIntervalMs: 150,
        createdAt: "2027-01-02T00:00:00.000Z",
      }),
    );
    const logs: string[] = [];
    const logger = createLogger({ level: "debug", write: (line) => logs.push(line) });
    const stateStore = new StateStore(path.join(home, "state.json"), logger);
    const manager = new AgentManager({ configStore, stateStore, logger }); // real spawnPiProcess
    const transport = new FakeTransport({ botName: "Real Pi Bot" });
    const gateway = new PiFeishuGateway({ transport, configStore, stateStore, manager, logger, modelCacheTtlMs: 60_000 });
    await gateway.start();
    const world: RealWorld = {
      dir,
      home,
      projectA,
      projectB,
      configStore,
      stateStore,
      manager,
      transport,
      gateway,
      cleanup: async () => {
        await gateway.stop();
        for (let attempt = 0; attempt < 25; attempt += 1) {
          try {
            fs.rmSync(dir, { recursive: true, force: true });
            break;
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
      },
    };
    worlds.push(world);
    return world;
  }

  /** Send a Feishu message and wait until the gateway replies with a newly sent card; returns its id. */
  async function sendAndGetCard(world: RealWorld, content: string, timeoutMs = 8000): Promise<string> {
    const before = world.transport.cards.length;
    world.transport.emitMessage({ content, chatId: "oc_real" });
    await waitFor(() => world.transport.cards.length > before, timeoutMs, `new card for "${content.slice(0, 24)}"`);
    return world.transport.cards.at(-1)!.messageId;
  }

  it("reads Pi capabilities and runs extensions, templates and session controls", async () => {
    const world = await createRealWorld();
    const read = async (command: string) => {
      const id = await sendAndGetCard(world, command, 15_000);
      await world.gateway.idle();
      return plain(world.transport.latestCards.get(id));
    };
    expect(await read("/commands hello-test")).toContain("/hello-test");
    expect(await read("/hello-test pi")).toContain("echo pi");
    expect(await read("/commands test-template")).toContain("/test-template");
    expect(await read("/thinking")).toContain("off");
    expect(mock.requests).toHaveLength(0);
    const run = await sendAndGetCard(world, "/test-template hello");
    await waitForTitle(world, run, "Pi · 已完成", 15_000);
    expect(plain(world.transport.latestCards.get(run))).toContain("RENDERED hello");
    expect(await read("/session")).toContain("累计 Token");
    expect(await read("/model next")).toContain("mock-fast");
    expect(await read("/model current mock-sonnet")).toContain("当前会话已切换");
    expect(await read("/model current mock-fast")).toContain("当前会话已切换");
    expect(world.configStore.data.defaultModel?.id).toBe("mock-sonnet");
    expect(await read("/thinking high")).toContain("✓ high");
    expect(await read("/reload")).toContain("重新加载");
    expect(await read("/thinking")).toContain("✓ high");
    world.transport.emitMessage({ content: "/copy", chatId: "oc_real" });
    await world.gateway.idle();
    expect(world.transport.markdowns.at(-1)?.markdown).toContain("RENDERED hello");
  }, 40_000);

  it("reads and clears native steering and follow-up queues without aborting", async () => {
    const world = await createRealWorld();
    const run = await sendAndGetCard(world, "SLOW_STREAM 运行过程中测试消息队列");
    await waitFor(() => mock.requests.length === 1, 15_000);
    for (const content of ["first", "/follow-up second"]) {
      world.transport.emitMessage({ content, chatId: "oc_real" });
      await world.gateway.idle();
    }
    const queue = await sendAndGetCard(world, "/queue");
    expect(plain(world.transport.latestCards.get(queue))).toContain("待处理  2 条");
    const cleared = await sendAndGetCard(world, "/queue clear");
    expect(plain(world.transport.latestCards.get(cleared))).toContain("已清空 2 条");
    await waitForTitle(world, run, "Pi · 已完成", 15_000);
    expect(mock.requests).toHaveLength(1);
  }, 40_000);

  it("streams real text deltas and completes a real bash tool-call round trip", async () => {
    const world = await createRealWorld();
    const requestsBefore = mock.requests.length;
    const runId = await sendAndGetCard(world, "SLOW_STREAM 你好，真实 Pi");
    await waitForTitle(world, runId, "Pi · 已完成", 25_000);
    await world.gateway.idle();
    const card = world.transport.latestCards.get(runId)!;
    expect(cardTitle(card)).toBe("Pi · 已完成");
    expect(plain(card)).toContain("Mock(mock-sonnet) 收到：SLOW_STREAM 你好，真实 Pi");
    expect(plain(card)).toContain("28 tokens");
    const intermediate = world.transport.updates.filter((update) => update.messageId === runId).map((update) => JSON.stringify(update.card));
    expect(intermediate.length).toBeGreaterThanOrEqual(2);
    expect(intermediate.some((text) => text.includes("Pi · 正在处理"))).toBe(true);
    const session = world.manager.ensureChat("oc_real").sessions[0]!;
    expect(session.model).toEqual({ provider: "mock", id: "mock-sonnet" });
    expect(session.piSessionFile).toBeTruthy();
    expect(fs.existsSync(session.piSessionFile!)).toBe(true);

    // Follow-up prompt in the same session triggers a real tool call executed by Pi in the project cwd.
    const toolRunId = await sendAndGetCard(world, "USE_TOOL 请执行命令");
    await waitForTitle(world, toolRunId, "Pi · 已完成", 25_000);
    await world.gateway.idle();
    const toolCard = world.transport.latestCards.get(toolRunId)!;
    expect(plain(toolCard)).toContain("bash");
    expect(plain(toolCard)).not.toContain("echo hello-from-real-pi-tool");
    world.transport.emitCardAction({ op: "run_page", page: 0, details: true }, { chatId: "oc_real", messageId: toolRunId });
    await world.gateway.idle();
    expect(plain(world.transport.latestCards.get(toolRunId))).toContain("echo hello-from-real-pi-tool");
    expect(plain(toolCard)).toContain("hello-from-real-pi-tool");
    expect(plain(toolCard)).not.toContain("失败");
    const newRequests = mock.requests.slice(requestsBefore);
    expect(newRequests.length).toBeGreaterThanOrEqual(3);
    expect(newRequests.some((request) => (request.messages ?? []).some((message) => message.role === "tool"))).toBe(true);
    expect(session.messageCount).toBe(2);
  }, 40_000);

  it("switches the real model, changes cwd and resumes the same Pi session, then runs an independent second session", async () => {
    const world = await createRealWorld();
    const firstRunId = await sendAndGetCard(world, "第一轮");
    await waitForTitle(world, firstRunId, "Pi · 已完成", 25_000);
    await world.gateway.idle();
    const sessionA = world.manager.ensureChat("oc_real").sessions[0]!;
    const sessionFile = sessionA.piSessionFile!;
    expect(plain(world.transport.latestCards.get(firstRunId))).toContain("Mock(mock-sonnet) 收到：第一轮");

    // /model <query> matches mock-fast uniquely, updates the default and the active live session.
    const modelReplyId = await sendAndGetCard(world, "/model mock-fast");
    await waitFor(() => plain(world.transport.latestCards.get(modelReplyId)).includes("默认模型已切换为"), 10_000, "model switch reply");
    expect(world.configStore.data.defaultModel).toEqual({ provider: "mock", id: "mock-fast" });
    expect(sessionA.model).toEqual({ provider: "mock", id: "mock-fast" });

    const modelRunId = await sendAndGetCard(world, "切换模型后");
    await waitForTitle(world, modelRunId, "Pi · 已完成", 25_000);
    await world.gateway.idle();
    expect(plain(world.transport.latestCards.get(modelRunId))).toContain("Mock(mock-fast) 收到：切换模型后");

    // Change cwd; the idle process is stopped and the next prompt resumes the same session file in project-b.
    const cwdReplyId = await sendAndGetCard(world, `/cwd ${world.projectB}`);
    await waitFor(() => plain(world.transport.latestCards.get(cwdReplyId)).includes("工作目录已更新为"), 10_000, "cwd reply");
    expect(cardTitle(world.transport.latestCards.get(cwdReplyId))).toBe("工作目录");
    expect(sessionA.cwd).toBe(world.projectB);
    await waitFor(() => !world.manager.isLive(sessionA.id), 3000, "idle process stopped");

    const resumedRunId = await sendAndGetCard(world, "新目录里继续");
    await waitForTitle(world, resumedRunId, "Pi · 已完成", 25_000);
    await world.gateway.idle();
    const resumedCard = world.transport.latestCards.get(resumedRunId)!;
    expect(plain(resumedCard)).toContain("Mock(mock-fast) 收到：新目录里继续");
    expect(sessionA.piSessionFile).toBe(sessionFile);
    expect(sessionA.messageCount).toBe(3);
    const lastRequest = mock.requests.at(-1)!;
    expect(JSON.stringify(lastRequest.messages)).toContain("第一轮"); // history survived the cwd change + process restart

    // A second session uses the new default model and has its own context.
    const newReplyId = await sendAndGetCard(world, "/new 第二个会话");
    await waitFor(() => cardTitle(world.transport.latestCards.get(newReplyId)) === "Pi 编程助手", 5000, "new session card");
    const sessions = world.manager.ensureChat("oc_real").sessions;
    expect(sessions).toHaveLength(2);
    const sessionB = sessions[1]!;
    expect(sessionB.name).toBe("第二个会话");
    expect(sessionB.model).toEqual({ provider: "mock", id: "mock-fast" });
    const sessionBRunId = await sendAndGetCard(world, "第二个会话的任务");
    await waitForTitle(world, sessionBRunId, "Pi · 已完成", 25_000);
    await world.gateway.idle();
    expect(plain(world.transport.latestCards.get(sessionBRunId))).toContain("Mock(mock-fast) 收到：第二个会话的任务");
    expect(sessionB.messageCount).toBe(1);
    expect(JSON.stringify(mock.requests.at(-1)!.messages)).not.toContain("新目录里继续");

    const listId = await sendAndGetCard(world, "/sessions");
    await waitFor(() => cardTitle(world.transport.latestCards.get(listId)) === "会话管理", 5000, "session list");
    const listPlain = plain(world.transport.latestCards.get(listId));
    expect(listPlain).toContain("第二个会话");
    expect(listPlain).toContain(sessionA.name);
    expect(listPlain).toContain("project-b"); // cwd is shortened for display, but both sessions show the moved directory
  }, 40_000);

  it("interrupts a streaming Pi task, clears stale follow-ups and starts a separate run", async () => {
    const world = await createRealWorld();
    const oldId = await sendAndGetCard(world, "SLOW_STREAM 正在执行很长的旧任务，请稍等");
    await waitFor(() => mock.requests.length === 1, 15_000);
    world.transport.emitMessage({ chatId: "oc_real", content: "/follow-up 旧队列消息" });
    await world.gateway.idle();
    const menu = await sendAndGetCard(world, "/menu");
    world.transport.emitCardAction({ op: "busy_mode", mode: "interrupt" }, { chatId: "oc_real", messageId: menu });
    await world.gateway.idle();
    const nextId = await sendAndGetCard(world, "只执行新任务");
    await waitForTitle(world, oldId, "Pi · 已停止", 10_000);
    await waitForTitle(world, nextId, "Pi · 已完成", 15_000);
    expect(plain(world.transport.latestCards.get(nextId))).toContain("收到：只执行新任务");
    expect(mock.requests).toHaveLength(2);
    expect(JSON.stringify(mock.requests.at(-1)?.messages)).not.toContain("旧队列消息");
  }, 40_000);

  it("resets a resumed session to Pi's automatic model and retains history", async () => {
    const world = await createRealWorld({ defaultModel: null });
    await waitForTitle(world, await sendAndGetCard(world, "自动选择基准"), "Pi · 已完成", 15_000);
    const initial = mock.requests.at(-1)!.model;
    const alternate = initial === "mock-fast" ? "mock-sonnet" : "mock-fast";
    await sendAndGetCard(world, "/model " + alternate);
    await waitForTitle(world, await sendAndGetCard(world, "指定模型"), "Pi · 已完成", 15_000);
    expect(mock.requests.at(-1)!.model).toBe(alternate);
    await sendAndGetCard(world, "/model auto");
    await waitForTitle(world, await sendAndGetCard(world, "恢复自动"), "Pi · 已完成", 15_000);
    expect(mock.requests.at(-1)!.model).toBe(initial);
    expect(JSON.stringify(mock.requests.at(-1)?.messages)).toContain("自动选择基准");
  }, 40_000);

  it("auto-selects a real configured provider model when no default model is set", async () => {
    const world = await createRealWorld({ defaultModel: null });
    const runId = await sendAndGetCard(world, "自动选择模型");
    await waitForTitle(world, runId, "Pi · 已完成", 25_000);
    await world.gateway.idle();
    const session = world.manager.ensureChat("oc_real").sessions[0]!;
    expect(session.model?.provider).toBe("mock");
    expect(plain(world.transport.latestCards.get(runId))).toContain("收到：自动选择模型");
    expect(world.configStore.data.defaultModel).toBeNull();
  }, 40_000);
});
