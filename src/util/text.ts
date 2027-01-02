import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Collapse text to a single line and cap its length for inline display. */
export function truncateInline(text: string, maxLength: number): string {
  const oneLine = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (oneLine.length <= maxLength) return oneLine;
  if (maxLength <= 1) return "…".slice(0, maxLength);
  return `${oneLine.slice(0, maxLength - 1)}…`;
}

/** Truncate multi-line text, preserving the beginning. */
export function truncateText(text: string, maxLength: number): string {
  const value = String(text ?? "");
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m${rest}s`;
}

export function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatTokens(count: number): string {
  if (!Number.isFinite(count)) return "0";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return String(Math.round(count));
}

/** Make a string safe to drop inside a single-line inline code span. */
export function inlineCode(text: string): string {
  return `\`${truncateInline(text, 160).replace(/`/g, "'")}\``;
}

/**
 * Expand a user supplied directory path: trims whitespace and quotes, expands
 * a leading `~`, and resolves it against the current working directory.
 */
export function resolveUserPath(input: string, baseDir = process.cwd(), homeDir = process.env.HOME || process.env.USERPROFILE || ""): string {
  let value = String(input ?? "").trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1).trim();
  }
  if (!value) throw new Error("路径不能为空");
  if (value === "~" || value.startsWith("~/") || value.startsWith("~\\")) {
    if (!homeDir) throw new Error("无法展开 ~：未找到用户主目录");
    value = path.join(homeDir, value.slice(1));
  }
  return path.resolve(baseDir, value);
}

export function isPathInside(candidate: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** True when `dir` currently exists and is a directory. */
export function isDirectoryPath(dir: string | undefined | null): boolean {
  if (!dir) return false;
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Return `preferred` when it is an existing directory, otherwise fall back to the user's
 * home directory (the same rule pi-gateway uses) so stale config/state never blocks the bot.
 */
export function resolveExistingCwd(preferred?: string | null, homeDir: string = os.homedir()): string {
  if (preferred && isDirectoryPath(preferred)) return preferred;
  if (homeDir && isDirectoryPath(homeDir)) return homeDir;
  return process.cwd();
}

/** Keep menus available even if every configured root is offline. Validate again before spawn. */
export function gatewayCwd(preferred: string | undefined, allowedRoots: string[]): string {
  if (!allowedRoots.length) return resolveExistingCwd(preferred);
  for (const candidate of [preferred, ...allowedRoots]) {
    if (!candidate) continue;
    const check = validateDirectory(candidate, { allowedRoots });
    if (check.ok && check.resolved) return check.resolved;
  }
  return resolveUserPath(allowedRoots[0]!);
}

export interface DirectoryCheck {
  ok: boolean;
  resolved?: string;
  error?: string;
}

/** Validate that a path exists, is a directory, and (optionally) lives under allowed roots. */
export function validateDirectory(rawPath: string, options: { allowedRoots?: string[]; baseDir?: string } = {}): DirectoryCheck {
  let resolved: string;
  try {
    resolved = resolveUserPath(rawPath, options.baseDir);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  let real: string;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    return { ok: false, error: `目录不存在：${resolved}` };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(real);
  } catch {
    return { ok: false, error: `无法访问目录：${resolved}` };
  }
  if (!stat.isDirectory()) return { ok: false, error: `这不是一个目录：${resolved}` };

  const roots = options.allowedRoots ?? [];
  if (roots.length > 0) {
    const allowed = roots.some((root) => {
      try {
        const realRoot = fs.realpathSync(resolveUserPath(root));
        return isPathInside(real, realRoot);
      } catch {
        return false;
      }
    });
    if (!allowed) {
      return { ok: false, error: `目录不在允许范围内（allowedRoots）：${real}` };
    }
  }

  return { ok: true, resolved: real };
}

export function shortenPath(fullPath: string, maxLength = 42): string {
  if (fullPath.length <= maxLength) return fullPath;
  const separator = fullPath.includes("\\") ? "\\" : "/";
  const parts = fullPath.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return `…${fullPath.slice(-(maxLength - 1))}`;
  const tail = parts.slice(-2).join(separator);
  return `…${separator}${tail.length > maxLength - 2 ? tail.slice(-(maxLength - 2)) : tail}`;
}

export function safeJsonParse<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    const description = record.description ?? record.msg ?? record.message;
    if (typeof description === "string" && description) return description;
  }
  return "未知错误";
}

export function stripUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  const result: Partial<T> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) result[key as keyof T] = entry as T[keyof T];
  }
  return result;
}
