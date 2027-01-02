import fs from "node:fs";
import path from "node:path";
import type { PiFeishuConfig } from "../config.js";
import { getActiveSession, type ChatState } from "../state.js";
import { errorMessage, gatewayCwd, resolveUserPath, validateDirectory } from "../util/text.js";

type DirectoryConfig = Pick<PiFeishuConfig, "allowedRoots" | "defaultCwd">;

function baseDir(chat: ChatState, config: DirectoryConfig): string {
  for (const dir of [getActiveSession(chat)?.cwd, chat.lastCwd]) {
    if (dir && validateDirectory(dir, config).ok) return dir;
  }
  return gatewayCwd(config.defaultCwd, config.allowedRoots);
}

export function validateCwdInput(chat: ChatState, input: string, config: DirectoryConfig) {
  return validateDirectory(input, { allowedRoots: config.allowedRoots, baseDir: baseDir(chat, config) });
}

export function prepareNewDirectory(chat: ChatState, input: string, config: DirectoryConfig, running: boolean):
  { ok: true; dir: string; existed: boolean } | { ok: false; error: string } {
  if (running) return { ok: false, error: "当前会话有任务正在运行，请先停止任务（/stop）再修改工作目录" };
  try {
    const target = resolveUserPath(input, baseDir(chat, config));
    const existed = fs.existsSync(target);
    if (existed && !fs.statSync(target).isDirectory()) {
      return { ok: false, error: `同名文件已存在：${target}` };
    }
    if (!existed) {
      // Validate the nearest existing ancestor before mkdir follows any links.
      let ancestor = path.dirname(target);
      while (!fs.existsSync(ancestor) && ancestor !== path.dirname(ancestor)) ancestor = path.dirname(ancestor);
      if (config.allowedRoots.length && !validateDirectory(ancestor, config).ok) {
        return { ok: false, error: `目录不在允许范围内（allowedRoots）：${target}` };
      }
      fs.mkdirSync(target, { recursive: true });
    }
    const check = validateDirectory(target, config);
    if (!check.ok || !check.resolved) return { ok: false, error: check.error ?? "无效的目录" };
    return { ok: true, dir: check.resolved, existed };
  } catch (error) {
    return { ok: false, error: `创建目录失败：${errorMessage(error)}` };
  }
}
