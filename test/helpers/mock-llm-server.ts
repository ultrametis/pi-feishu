import http from "node:http";
import type { AddressInfo } from "node:net";

export interface MockLlmRequest {
  model?: string;
  messages?: Array<{ role: string; content?: unknown; tool_calls?: unknown; tool_call_id?: string }>;
  tools?: unknown[];
  stream?: boolean;
}

export interface MockLlmServer {
  url: string;
  requests: MockLlmRequest[];
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && typeof (part as { text?: string }).text === "string" ? (part as { text: string }).text : ""))
      .join("");
  }
  return "";
}

/**
 * Tiny OpenAI-compatible chat completions server for exercising a real Pi CLI without
 * external API keys. Supports plain text streaming and one bash tool call round trip.
 */
export async function startMockLlmServer(): Promise<MockLlmServer> {
  const requests: MockLlmRequest[] = [];
  const server = http.createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      void (async () => {
        let parsed: MockLlmRequest;
        try {
          parsed = JSON.parse(body) as MockLlmRequest;
        } catch {
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "bad json" } }));
          return;
        }
        requests.push(parsed);
        const messages = parsed.messages ?? [];
        const last = messages[messages.length - 1];
        const lastUser = [...messages].reverse().find((message) => message.role === "user");
        const userText = contentText(lastUser?.content);
        const model = parsed.model ?? "mock-sonnet";

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        let closed = false;
        res.on("close", () => {
          closed = true;
        });
        const send = (payload: unknown) => {
          if (closed) return;
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };
        const base = { id: `chatcmpl-${requests.length}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model };
        const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
          ...base,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        });
        const finish = async (finishReason = "stop") => {
          send({
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
            usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
          });
          if (!closed) res.write("data: [DONE]\n\n");
          if (!closed) res.end();
        };

        try {
          // Tool result round trip: the second request carries a role:"tool" message.
          if (last?.role === "tool") {
            const toolText = contentText(last.content).trim();
            send(chunk({ role: "assistant", content: "工具执行完成，输出是：" }));
            await sleep(15);
            send(chunk({ content: toolText.slice(0, 200) }));
            await finish();
            return;
          }

          if (userText.includes("USE_TOOL") && Array.isArray(parsed.tools) && parsed.tools.length > 0) {
            const toolDefs = parsed.tools as Array<{ function?: { name?: string } }>;
            const bashTool = toolDefs.find((tool) => tool.function?.name === "bash");
            const toolName = bashTool ? "bash" : toolDefs[0]?.function?.name ?? "bash";
            const args = toolName === "bash" ? JSON.stringify({ command: "echo hello-from-real-pi-tool" }) : "{}";
            send(
              chunk({
                role: "assistant",
                content: null,
                tool_calls: [{ index: 0, id: "call_mock_1", type: "function", function: { name: toolName, arguments: args } }],
              }),
            );
            await sleep(10);
            await finish("tool_calls");
            return;
          }

          const reply = `Mock(${model}) 收到：${userText.trim().slice(0, 120)}`;
          const pieces = userText.includes("SLOW_STREAM") ? reply.match(/.{1,4}/gu) ?? [reply] : [reply];
          send(chunk({ role: "assistant", content: "" }));
          for (const piece of pieces) {
            if (closed) return;
            if (userText.includes("SLOW_STREAM")) await sleep(120);
            send(chunk({ content: piece }));
          }
          await finish();
        } catch {
          if (!closed) res.end();
        }
      })();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
