import {
  PiRpcError,
  type ExtensionUiRequest,
  type PiAgentProcess,
  type PiProcessExit,
  type PiProcessOptions,
  type PromptCommand,
  type RpcCommandBody,
  type RpcModel,
  type RpcSessionState,
} from "../../src/pi/types.js";

export interface FakeProcessBehavior {
  models?: RpcModel[];
  onPrompt?: (proc: FakePiProcess, command: PromptCommand) => void | Promise<void>;
  onFollowUp?: (proc: FakePiProcess, command: { type: "follow_up"; message: string }) => void | Promise<void>;
  onAbort?: (proc: FakePiProcess) => void | Promise<void>;
  onCompact?: (proc: FakePiProcess) => void | Promise<void>;
  failSetModel?: string;
  failListModels?: string;
  failStart?: string;
  promptDisposition?: "started" | "handled" | "queued";
  startDelayMs?: number;
}

export const TEST_MODELS: RpcModel[] = [
  { id: "claude-sonnet", name: "Claude Sonnet", provider: "anthropic", reasoning: true, contextWindow: 200000 },
  { id: "claude-haiku", name: "Claude Haiku", provider: "anthropic", reasoning: false, contextWindow: 200000 },
  { id: "gpt-5", name: "GPT-5", provider: "openai", reasoning: true, contextWindow: 400000 },
  { id: "gemini-3-pro", name: "Gemini 3 Pro", provider: "google", reasoning: true, contextWindow: 1000000 },
];

export class FakePiProcess implements PiAgentProcess {
  readonly pid = 4242;
  options: PiProcessOptions;
  behavior: FakeProcessBehavior;
  alive = false;
  startCount = 0;
  stopCount = 0;
  requests: RpcCommandBody[] = [];
  queued = { steering: [] as string[], followUp: [] as string[] };
  commands: Array<{ name: string; source: string; description?: string }> = [];
  state: RpcSessionState;
  exitHandlers = new Set<(info: PiProcessExit) => void>();
  eventHandlers = new Set<(event: Record<string, unknown>) => void>();
  uiHandlers = new Set<(request: ExtensionUiRequest) => void>();
  private uiSeq = 0;

  constructor(options: PiProcessOptions, behavior: FakeProcessBehavior = {}) {
    this.options = options;
    this.behavior = behavior;
    const args = options.args;
    const sessionIndex = args.indexOf("--session");
    const nameIndex = args.indexOf("--name");
    const sessionFile = sessionIndex >= 0 ? (args[sessionIndex + 1] ?? "session.jsonl") : `C:\\fake\\sessions\\${Math.random().toString(36).slice(2)}.jsonl`;
    const sessionName = nameIndex >= 0 ? args[nameIndex + 1] : undefined;
    const defaultModel = (behavior.models ?? TEST_MODELS)[0];
    this.state = {
      model: defaultModel,
      sessionFile,
      sessionId: `pi-${Math.abs(hashString(sessionFile))}`,
      ...(sessionName ? { sessionName } : {}),
      messageCount: 0,
      thinkingLevel: "medium",
      isStreaming: false,
    };
  }

  get models(): RpcModel[] {
    return this.behavior.models ?? TEST_MODELS;
  }

  async start(): Promise<void> {
    this.startCount += 1;
    if (this.behavior.startDelayMs) await sleep(this.behavior.startDelayMs);
    if (this.behavior.failStart) {
      this.alive = false;
      throw new PiRpcError(this.behavior.failStart);
    }
    this.alive = true;
  }

  async stop(): Promise<void> {
    this.stopCount += 1;
    this.alive = false;
  }

  isAlive(): boolean {
    return this.alive;
  }

  onEvent(handler: (event: Record<string, unknown>) => void): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  onExit(handler: (info: PiProcessExit) => void): () => void {
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  onExtensionUiRequest(handler: (request: ExtensionUiRequest) => void): () => void {
    this.uiHandlers.add(handler);
    return () => this.uiHandlers.delete(handler);
  }

  async request<T = unknown>(command: RpcCommandBody, _timeoutMs?: number): Promise<T> {
    if (!this.alive) throw new PiRpcError("Pi 进程未运行", command.type, "not_running");
    this.requests.push(command);
    switch (command.type) {
      case "get_state":
        return { ...this.state, pendingMessageCount: this.queued.steering.length + this.queued.followUp.length } as T;
      case "get_available_thinking_levels":
        return { levels: this.state.model?.reasoning ? ["off", "low", "medium", "high"] : ["off"] } as T;
      case "set_thinking_level":
        this.state.thinkingLevel = command.level;
        return {} as T;
      case "cycle_thinking_level":
        this.state.thinkingLevel = "low";
        return { level: "low" } as T;
      case "get_commands":
        return { commands: this.commands } as T;
      case "steer":
        this.queued.steering.push(command.message);
        return { disposition: "queued" } as T;
      case "clear_queue": {
        const removed = this.queued;
        this.queued = { steering: [], followUp: [] };
        return removed as T;
      }
      case "set_model": {
        if (this.behavior.failSetModel) throw new PiRpcError(this.behavior.failSetModel, "set_model");
        const model = this.models.find((item) => item.provider === command.provider && item.id === command.modelId);
        if (!model) throw new PiRpcError(`Model not found: ${command.provider}/${command.modelId}`, "set_model");
        this.state.model = model;
        return { ...model } as T;
      }
      case "get_available_models":
        if (this.behavior.failListModels) throw new PiRpcError(this.behavior.failListModels, "get_available_models");
        return { models: this.models } as T;
      case "set_session_name":
        this.state.sessionName = command.name;
        return {} as T;
      case "prompt": {
        const disposition = this.behavior.promptDisposition ?? "started";
        if (this.behavior.onPrompt) await this.behavior.onPrompt(this, command);
        return { disposition } as T;
      }
      case "follow_up": {
        if (this.behavior.onFollowUp) await this.behavior.onFollowUp(this, command);
        this.queued.followUp.push(command.message);
        return { disposition: "queued" } as T;
      }
      case "abort": {
        if (this.behavior.onAbort) await this.behavior.onAbort(this);
        return {} as T;
      }
      case "compact": {
        if (this.behavior.onCompact) await this.behavior.onCompact(this);
        return { summary: "compacted" } as T;
      }
      default:
        return {} as T;
    }
  }

  emit(event: Record<string, unknown>): void {
    for (const handler of [...this.eventHandlers]) handler(event);
  }

  emitUiRequest(request: Omit<ExtensionUiRequest, "type">): void {
    for (const handler of [...this.uiHandlers]) handler({ type: "extension_ui_request", ...request });
  }

  crash(code = 1, signal: NodeJS.Signals | null = null): void {
    this.alive = false;
    const info: PiProcessExit = { code, signal, expected: false };
    for (const handler of [...this.exitHandlers]) handler(info);
  }
}

export interface FakePiFactory {
  (options: PiProcessOptions): FakePiProcess;
  instances: FakePiProcess[];
  behavior: FakeProcessBehavior;
}

/** Factory that records every FakePiProcess created and shares a mutable behavior object. */
export function createFakePiFactory(behavior: FakeProcessBehavior = {}): FakePiFactory {
  const instances: FakePiProcess[] = [];
  const factory = ((options: PiProcessOptions): FakePiProcess => {
    const proc = new FakePiProcess(options, factory.behavior);
    instances.push(proc);
    return proc;
  }) as FakePiFactory;
  factory.instances = instances;
  factory.behavior = behavior;
  return factory;
}

function hashString(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) hash = (hash * 31 + value.charCodeAt(index)) | 0;
  return hash;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
