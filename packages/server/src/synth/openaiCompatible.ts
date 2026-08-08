import OpenAI from "openai";
import type { ProviderId, SynthOpts, SynthProvider, TokenUsage } from "@ai-dashboard/core";

export interface OpenAICompatibleProviderOpts {
  id: ProviderId;
  apiKey: string;
  requestUrl: string;
  defaultModel?: string;
}

export interface ConnectionCheckResult {
  model: string;
}

interface CompatibilityState {
  includeTemperature: boolean;
  outputParameter: "max_tokens" | "max_completion_tokens";
  outputLimit: number;
}

interface CompletionRequestOpts {
  model: string;
  messages: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming["messages"];
  initialOutputLimit: number;
}

const DEFAULT_OUTPUT_LIMIT = 1024;
const THINKING_OUTPUT_LIMIT = 16_384;

function createClient(requestUrl: string, apiKey: string): OpenAI {
  return new OpenAI({
    apiKey: apiKey || "no-key",
    baseURL: requestUrl,
    timeout: 30_000,
    maxRetries: 0,
  });
}

function errorStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | undefined)?.status;
  return typeof status === "number" ? status : undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function redactedErrorText(error: unknown): string {
  return errorText(error)
    .replace(/Bearer\s+[^\s]+/gi, "Bearer [已隐藏]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[已隐藏 Key]");
}

function rejectsTemperature(error: unknown): boolean {
  return errorText(error).toLowerCase().includes("temperature");
}

function rejectsMaxTokens(error: unknown): boolean {
  const text = errorText(error).toLowerCase();
  return /max[\s_-]?tokens|maximum[\s_-]?tokens/.test(text);
}

function nextCompatibilityState(
  state: CompatibilityState,
  error: unknown,
): CompatibilityState | undefined {
  if (errorStatus(error) !== 400) return undefined;

  let changed = false;
  const next: CompatibilityState = { ...state };
  if (state.includeTemperature && rejectsTemperature(error)) {
    next.includeTemperature = false;
    // Reasoning content and final content share this budget on several
    // providers, so a retry without temperature needs room to finish.
    next.outputLimit = THINKING_OUTPUT_LIMIT;
    changed = true;
  }
  if (state.outputParameter === "max_tokens" && rejectsMaxTokens(error)) {
    next.outputParameter = "max_completion_tokens";
    changed = true;
  }
  return changed ? next : undefined;
}

/** Translate SDK/network failures into short messages safe to show in the UI. */
export function describeOpenAICompatibleError(error: unknown): string {
  if (error instanceof OpenAI.APIConnectionTimeoutError) {
    return "连接模型服务超时，请检查请求地址和网络";
  }
  if (error instanceof OpenAI.APIConnectionError) {
    return "无法连接到请求地址，请检查地址是否正确、网络是否可用";
  }

  const status = errorStatus(error);
  if (status === 401 || status === 403) {
    return `API Key 无效或没有访问权限（HTTP ${status}）`;
  }
  if (status === 404) {
    return "模型不存在或请求地址不匹配（HTTP 404）";
  }
  if (status === 429) {
    return "调用过于频繁，或 API Key 的余额/额度不足（HTTP 429）";
  }
  if (status === 400) {
    const detail = redactedErrorText(error)
      .replace(/^400\s*:?\s*/i, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 160);
    return detail
      ? `模型接口拒绝了请求参数（HTTP 400）：${detail}`
      : "模型接口拒绝了请求参数（HTTP 400）";
  }
  if (typeof status === "number") return `模型服务调用失败（HTTP ${status}）`;

  const detail = redactedErrorText(error).replace(/\s+/g, " ").trim().slice(0, 160);
  return detail ? `模型调用失败：${detail}` : "模型调用失败";
}

async function requestCompletion(
  client: OpenAI,
  opts: CompletionRequestOpts,
): Promise<OpenAI.Chat.Completions.ChatCompletion> {
  let state: CompatibilityState = {
    includeTemperature: true,
    outputParameter: "max_tokens",
    outputLimit: opts.initialOutputLimit,
  };

  for (;;) {
    const request = {
      model: opts.model,
      messages: opts.messages,
      stream: false as const,
      ...(state.includeTemperature ? { temperature: 0 } : {}),
      [state.outputParameter]: state.outputLimit,
    } as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;

    try {
      const response = await client.chat.completions.create(request);
      const choice = response.choices[0];
      if (
        choice?.finish_reason === "length" &&
        state.outputLimit < THINKING_OUTPUT_LIMIT
      ) {
        state = { ...state, outputLimit: THINKING_OUTPUT_LIMIT };
        continue;
      }
      return response;
    } catch (error) {
      const next = nextCompatibilityState(state, error);
      if (next) {
        state = next;
        continue;
      }
      throw new Error(describeOpenAICompatibleError(error));
    }
  }
}

/** One provider adapter for every OpenAI-compatible Chat Completions service. */
export class OpenAICompatibleProvider implements SynthProvider {
  readonly id: ProviderId;
  private readonly client: OpenAI;
  private readonly defaultModel: string;

  constructor(opts: OpenAICompatibleProviderOpts) {
    this.id = opts.id;
    this.client = createClient(opts.requestUrl, opts.apiKey);
    this.defaultModel = opts.defaultModel ?? "gpt-4o-mini";
  }

  async run(
    systemPrompt: string,
    userPrompt: string,
    opts: SynthOpts,
  ): Promise<{ json: unknown; usage: TokenUsage; model: string }> {
    const model = opts.model ?? this.defaultModel;
    const res = await requestCompletion(this.client, {
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      initialOutputLimit: DEFAULT_OUTPUT_LIMIT,
    });

    const choice = res.choices[0];
    const content = choice?.message?.content ?? "";
    if (choice?.finish_reason === "length" && !content.trim()) {
      throw new Error(
        "模型输出长度不足，思考过程占满了输出空间；请增加输出空间或改用非推理模型后重试",
      );
    }

    const usage = res.usage;
    const cached =
      (usage as { prompt_tokens_details?: { cached_tokens?: number } } | undefined | null)
        ?.prompt_tokens_details?.cached_tokens;
    return {
      json: content,
      model: res.model ?? model,
      usage: {
        input: usage?.prompt_tokens ?? 0,
        output: usage?.completion_tokens ?? 0,
        cachedRead: typeof cached === "number" ? cached : undefined,
      },
    };
  }
}

/** Make a tiny real completion without saving settings or parsing synth JSON. */
export async function checkOpenAICompatibleConnection(
  requestUrl: string,
  apiKey: string,
  model: string,
): Promise<ConnectionCheckResult> {
  const res = await requestCompletion(createClient(requestUrl, apiKey), {
    model,
    messages: [{ role: "user", content: "只回复：连接成功" }],
    initialOutputLimit: 256,
  });
  const choice = res.choices[0];
  if (choice?.finish_reason === "length" && !(choice.message?.content ?? "").trim()) {
    throw new Error(
      "模型输出长度不足，思考过程占满了输出空间；请增加输出空间或改用非推理模型后重试",
    );
  }
  return { model: res.model ?? model };
}
