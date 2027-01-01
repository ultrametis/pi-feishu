import path from "node:path";
import type { ConfigStore } from "./config.js";
import { stateFilePath } from "./config.js";
import { StateStore } from "./state.js";
import { AgentManager } from "./pi/agent-manager.js";
import type { PiProcessFactory } from "./pi/types.js";
import type { Logger } from "./util/logger.js";
import { PiFeishuGateway } from "./feishu/gateway.js";
import { LarkTransport } from "./feishu/lark-transport.js";
import type { FeishuTransport } from "./feishu/transport.js";

export interface RuntimeOptions {
  logger: Logger;
  /** Inject a fake transport in tests; defaults to the real LarkChannel transport. */
  transport?: FeishuTransport;
  processFactory?: PiProcessFactory;
  stateFile?: string;
  now?: () => number;
  modelCacheTtlMs?: number;
}

export interface PiFeishuRuntime {
  stateStore: StateStore;
  manager: AgentManager;
  transport: FeishuTransport;
  gateway: PiFeishuGateway;
}

export function createRuntime(configStore: ConfigStore, options: RuntimeOptions): PiFeishuRuntime {
  const stateFile = options.stateFile ?? stateFilePath(path.dirname(configStore.file));
  const stateStore = new StateStore(stateFile, options.logger);
  const manager = new AgentManager({
    configStore,
    stateStore,
    logger: options.logger,
    ...(options.processFactory ? { processFactory: options.processFactory } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  const transport =
    options.transport ??
    new LarkTransport({
      appId: configStore.data.appId,
      appSecret: configStore.data.appSecret,
      domain: configStore.data.domain,
    });
  const gateway = new PiFeishuGateway({
    transport,
    configStore,
    stateStore,
    manager,
    logger: options.logger,
    ...(options.now ? { now: options.now } : {}),
    ...(options.modelCacheTtlMs ? { modelCacheTtlMs: options.modelCacheTtlMs } : {}),
  });
  return { stateStore, manager, transport, gateway };
}
