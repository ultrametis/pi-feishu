import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { LarkTransport } from "../src/feishu/lark-transport.js";
import { MAX_IMAGE_BYTES } from "../src/feishu/transport.js";

it("downloads incoming images from the source message and bounds the response stream", async () => {
  const transport = new LarkTransport({ appId: "cli_test", appSecret: "test", domain: "feishu" });
  const resource = transport["channel"].rawClient.im.v1.messageResource;
  const get = vi.spyOn(resource, "get");
  const mockStream = (chunks: Buffer[]) => get.mockResolvedValueOnce({
    getReadableStream: () => Readable.from(chunks),
    writeFile: vi.fn(),
    headers: {},
  });
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0, 1]);
  mockStream([jpeg.subarray(0, 2), jpeg.subarray(2)]);
  await expect(transport.downloadImage("img_key", "om_1")).resolves.toEqual({ data: jpeg, mimeType: "image/jpeg" });
  expect(get).toHaveBeenCalledWith({
    path: { message_id: "om_1", file_key: "img_key" },
    params: { type: "image" },
  });
  mockStream([Buffer.alloc(MAX_IMAGE_BYTES), jpeg]);
  await expect(transport.downloadImage("img_key", "om_1")).rejects.toThrow("超过");
  mockStream([]);
  await expect(transport.downloadImage("img_key", "om_1")).rejects.toThrow("为空");
});
