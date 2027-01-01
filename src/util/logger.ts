export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export function createLogger(options: { level?: LogLevel; write?: (line: string) => void } = {}): Logger {
  const level = options.level ?? "info";
  const write = options.write ?? ((line: string) => console.log(line));
  const threshold = LEVEL_WEIGHT[level];

  const log = (entryLevel: LogLevel, message: string, args: unknown[]): void => {
    if (LEVEL_WEIGHT[entryLevel] < threshold) return;
    const extra = args
      .map((arg) => {
        if (arg instanceof Error) return arg.stack ?? arg.message;
        if (typeof arg === "string") return arg;
        try {
          return JSON.stringify(arg);
        } catch {
          return String(arg);
        }
      })
      .filter(Boolean)
      .join(" ");
    const timestamp = new Date().toISOString().slice(11, 19);
    write(`[${timestamp}] ${entryLevel.toUpperCase().padEnd(5)} ${message}${extra ? ` ${extra}` : ""}`);
  };

  return {
    debug: (message, ...args) => log("debug", message, args),
    info: (message, ...args) => log("info", message, args),
    warn: (message, ...args) => log("warn", message, args),
    error: (message, ...args) => log("error", message, args),
  };
}

export const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};
