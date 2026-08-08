import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OpenAICompatibleProvider } from "./openaiCompatible.js";

interface ResponseSpec {
  status: number;
  body: unknown;
}

let server: Server;
let responses: ResponseSpec[];
let requests: Record<string, unknown>[];
let port: number;

function jsonResponse(content: string, finishReason = "stop"): ResponseSpec {
  return {
    status: 200,
    body: {
      id: "chatcmpl-test",
      object: "chat.completion",
      created: 1,
      model: "test-model",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: finishReason,
        },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
    },
  };
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

function writeResponse(response: ServerResponse, spec: ResponseSpec): void {
  response.statusCode = spec.status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(spec.body));
}

beforeEach(async () => {
  responses = [];
  requests = [];
  server = createServer(async (request, response) => {
    requests.push(await readBody(request));
    writeResponse(response, responses.shift() ?? jsonResponse("{}"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

function provider(): OpenAICompatibleProvider {
  return new OpenAICompatibleProvider({
    id: "custom",
    apiKey: "test-key",
    requestUrl: `http://127.0.0.1:${port}/v1/`,
    defaultModel: "test-model",
  });
}

describe("OpenAICompatibleProvider", () => {
  it("keeps the ordinary request parameters on the first attempt", async () => {
    responses.push(jsonResponse('{"ok":true}'));

    const result = await provider().run("system", "user", { model: "test-model" });

    expect(result.json).toBe('{"ok":true}');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ temperature: 0, max_tokens: 1024 });
    expect(requests[0]).not.toHaveProperty("max_completion_tokens");
  });

  it("removes temperature and expands the output budget when a service rejects it", async () => {
    responses.push(
      { status: 400, body: { error: { message: "temperature is not supported" } } },
      jsonResponse('{"ok":true}'),
    );

    await provider().run("system", "user", { model: "test-model" });

    expect(requests).toHaveLength(2);
    expect(requests[1]).not.toHaveProperty("temperature");
    expect(requests[1]).toMatchObject({ max_tokens: 16_384 });
  });

  it("switches to max_completion_tokens when max_tokens is rejected", async () => {
    responses.push(
      { status: 400, body: { error: { message: "max_tokens is not supported" } } },
      jsonResponse('{"ok":true}'),
    );

    await provider().run("system", "user", { model: "test-model" });

    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ temperature: 0, max_completion_tokens: 1024 });
    expect(requests[1]).not.toHaveProperty("max_tokens");
  });

  it("applies both compatibility corrections once for a combined rejection", async () => {
    responses.push(
      { status: 400, body: { error: { message: "temperature and max_tokens are not supported" } } },
      jsonResponse('{"ok":true}'),
    );

    await provider().run("system", "user", { model: "test-model" });

    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ max_completion_tokens: 16_384 });
    expect(requests[1]).not.toHaveProperty("temperature");
    expect(requests[1]).not.toHaveProperty("max_tokens");
  });

  it("turns an empty length-truncated answer into a readable error", async () => {
    responses.push(jsonResponse("", "length"), jsonResponse("", "length"));

    await expect(provider().run("system", "user", { model: "test-model" })).rejects.toThrow(
      "模型输出长度不足",
    );
  });

  it("retries once with a larger output budget after a length truncation", async () => {
    responses.push(jsonResponse("", "length"), jsonResponse('{"ok":true}'));

    const result = await provider().run("system", "user", { model: "test-model" });

    expect(result.json).toBe('{"ok":true}');
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ max_tokens: 16_384 });
  });

  it("does not retry authentication failures", async () => {
    responses.push({ status: 401, body: { error: { message: "invalid api key" } } });

    await expect(provider().run("system", "user", { model: "test-model" })).rejects.toThrow(
      "API Key 无效或没有访问权限",
    );
    expect(requests).toHaveLength(1);
  });
});
