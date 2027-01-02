/**
 * Minimal subset of Pi's RPC protocol used by the gateway.
 * Mirrors packages/coding-agent/src/modes/rpc/rpc-types.ts in the Pi source tree.
 */

export interface ImageInput {
  type: "image";
  data: string;
  mimeType: string;
}

export interface RpcModel {
  id: string;
  name?: string;
  provider: string;
  reasoning?: boolean;
  contextWindow?: number;
  input?: string[];
  [key: string]: unknown;
}

export interface RpcSessionState {
  model?: RpcModel;
  thinkingLevel?: string;
  isStreaming?: boolean;
  isCompacting?: boolean;
  sessionFile?: string;
  sessionId?: string;
  sessionName?: string;
  messageCount?: number;
  pendingMessageCount?: number;
  steeringMode?: "all" | "one-at-a-time";
  followUpMode?: "all" | "one-at-a-time";
  autoCompactionEnabled?: boolean;
}

export interface RpcResponse {
  id?: string;
  type: "response";
  command?: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface ExtensionUiRequest {
  type: "extension_ui_request";
  id: string;
  method: string;
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  notifyType?: string;
  [key: string]: unknown;
}

export interface PromptCommand {
  type: "prompt";
  message: string;
  images?: ImageInput[];
  streamingBehavior?: "steer" | "followUp";
}

export type RpcCommandBody =
  | PromptCommand
  | { type: "follow_up"; message: string; images?: ImageInput[] }
  | { type: "steer"; message: string; images?: ImageInput[] }
  | { type: "abort" }
  | { type: "clear_queue" }
  | { type: "get_state" }
  | { type: "set_model"; provider: string; modelId: string }
  | { type: "get_available_models" }
  | { type: "compact"; customInstructions?: string }
  | { type: "set_session_name"; name: string }
  | { type: "get_session_stats" | "get_commands" | "get_last_assistant_text" }
  | { type: "cycle_model" | "get_available_thinking_levels" | "cycle_thinking_level" }
  | { type: "set_thinking_level"; level: string }
  | { type: "extension_ui_response"; id: string; confirmed?: boolean; value?: string; cancelled?: boolean };

export class PiRpcError extends Error {
  constructor(
    message: string,
    readonly command?: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "PiRpcError";
  }
}

export interface PiProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
  expected: boolean;
}

import type { Logger } from "../util/logger.js";

export interface PiProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stopGraceMs?: number;
  requestTimeoutMs?: number;
  logger?: Logger;
}

export interface PiAgentProcess {
  readonly pid?: number;
  start(): Promise<void>;
  stop(): Promise<void>;
  isAlive(): boolean;
  onEvent(handler: (event: Record<string, unknown>) => void): () => void;
  onExit(handler: (info: PiProcessExit) => void): () => void;
  /** Observe extension UI requests (dialogs are automatically cancelled by the process wrapper). */
  onExtensionUiRequest(handler: (request: ExtensionUiRequest) => void): () => void;
  request<T = unknown>(command: RpcCommandBody, timeoutMs?: number): Promise<T>;
}

export type PiProcessFactory = (options: PiProcessOptions) => PiAgentProcess;

export interface PromptResult {
  disposition: "started" | "queued" | "handled" | string;
}
