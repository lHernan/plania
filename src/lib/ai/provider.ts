export type AiTextMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type AiVisionMessage = {
  role: "user";
  content: Array<
    | { type: "text"; text: string }
    | { type: "image_url"; image_url: { url: string } }
  >;
};

type AiMessage = AiTextMessage | AiVisionMessage;

type ProviderConfig = {
  url: string;
  key: string;
  models: string;
};

/**
 * One provider's answer: the reply, or whether another provider is worth a try (no answer at
 * all, 429, 5xx, or a reply cut off by the token limit) as opposed to a request it refused.
 */
type ProviderResult = { content: string } | { content: null; tryElsewhere: boolean };

export type AiRequestOptions = {
  /**
   * Output token budget. Reasoning models spend part of it thinking before they answer,
   * so long JSON replies need more than the default or they come back truncated.
   */
  maxTokens?: number;
  /**
   * fast: simple tasks that a cheaper model handles well (AI_MODEL_FAST /
   * AI_FALLBACK_MODEL_FAST, each falling back to the regular model when unset).
   */
  tier?: "fast";
  /**
   * How long one model may take before the next one is tried. A model that never answers
   * would otherwise hold the request until the platform cuts it with a 504.
   */
  timeoutMs?: number;
};

const DEFAULT_MAX_TOKENS = 4000;
const DEFAULT_TIMEOUT_MS = 30_000;
/** For long replies (whole-trip plans, scanned pages) that a healthy model needs more time to write. */
export const LONG_REPLY_TIMEOUT_MS = 60_000;
/**
 * The whole request, every model and the fallback included: each model gets its own timeout or
 * what is left of this, whichever is shorter, so hung models never add up to minutes.
 */
const DEADLINE_MS = 90_000;
const DEFAULT_TEMPERATURE = 0.1;
/** OpenAI's own finish reason and Gemini's native one for a reply cut off by the token limit. */
const TRUNCATED = new Set(["length", "MAX_TOKENS"]);

/**
 * Parameters a model refused once, so later requests send what it accepts right away
 * (reasoning models want max_completion_tokens and only their default temperature).
 */
type ParamFixes = { completionTokens?: boolean; defaultTemperature?: boolean };
const paramFixes = new Map<string, ParamFixes>();

function getProviderConfig(fallback = false, tier?: AiRequestOptions["tier"]): ProviderConfig {
  const fast = tier === "fast";
  return fallback
    ? {
        url: process.env.AI_FALLBACK_API_URL || "",
        key: process.env.AI_FALLBACK_API_KEY || "",
        models: (fast && process.env.AI_FALLBACK_MODEL_FAST) || process.env.AI_FALLBACK_MODEL || "",
      }
    : {
        url: process.env.AI_API_URL || "",
        key: process.env.AI_API_KEY || "",
        models: (fast && process.env.AI_MODEL_FAST) || process.env.AI_MODEL || "gpt-4o-mini",
      };
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "unknown";
  }
}

async function callProvider(config: ProviderConfig, model: string, messages: AiMessage[], maxTokens: number, timeoutMs: number, fixes: ParamFixes) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(config.url, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.key}`,
      },
      body: JSON.stringify({
        model,
        messages,
        ...(fixes.defaultTemperature ? {} : { temperature: DEFAULT_TEMPERATURE }),
        ...(fixes.completionTokens ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
      }),
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The fix for a 400 saying this model does not support a parameter we know how to change.
 * Other complaints about the same parameter (e.g. a budget that is too large) are not fixed here.
 */
function fixFor(message: string, fixes: ParamFixes): ParamFixes | null {
  if (!/unsupported|not supported/i.test(message)) return null;
  if (!fixes.completionTokens && message.includes("max_tokens")) return { ...fixes, completionTokens: true };
  if (!fixes.defaultTemperature && message.includes("temperature")) return { ...fixes, defaultTemperature: true };
  return null;
}

type ReplyBody = {
  choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

async function tryModels(config: ProviderConfig, messages: AiMessage[], maxTokens: number, timeoutMs: number, deadline: number): Promise<ProviderResult> {
  const models = config.models.split(",").map((model) => model.trim()).filter(Boolean);
  const host = hostOf(config.url);

  for (const model of models) {
    const key = `${config.url} ${model}`;
    // At most one retry per parameter the model may refuse.
    for (let attempt = 0; attempt < 3; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { content: null, tryElsewhere: false };
      const fixes = paramFixes.get(key) ?? {};
      const startedAt = Date.now();
      try {
        const response = await callProvider(config, model, messages, maxTokens, Math.min(timeoutMs, remaining), fixes);
        if (response.ok) {
          const data = await response.json() as ReplyBody;
          const finish = data.choices?.[0]?.finish_reason ?? data.candidates?.[0]?.finishReason ?? "unknown";
          // Model, timing and size only: never the prompt or the reply.
          console.info(`AI ${host} ${model} ${response.status} ${Date.now() - startedAt}ms finish=${finish} tokens=${data.usage?.prompt_tokens ?? "?"}/${data.usage?.completion_tokens ?? "?"}`);
          const content = data.choices?.[0]?.message?.content ?? data.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
          // Cut off by the token limit: usually broken JSON, so the next model gets a chance.
          if (TRUNCATED.has(finish)) break;
          return { content };
        }

        console.info(`AI ${host} ${model} ${response.status} ${Date.now() - startedAt}ms`);
        if (response.status === 400) {
          const body = await response.text().catch(() => "");
          const fixed = fixFor(body, fixes);
          if (fixed) {
            paramFixes.set(key, fixed);
            continue;
          }
        }
        if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) {
          return { content: null, tryElsewhere: false };
        }
      } catch (error) {
        console.error(`AI provider request failed for model ${model}:`, error);
      }
      break;
    }
  }

  // Every model timed out, failed, answered 408/429/5xx or cut its reply off.
  return { content: null, tryElsewhere: true };
}

export async function runAiMessages(messages: AiMessage[], options: AiRequestOptions = {}) {
  const primary = getProviderConfig(false, options.tier);
  if (!primary.key || !primary.url) {
    throw new Error("Primary AI configuration missing");
  }

  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + DEADLINE_MS;
  let result = await tryModels(primary, messages, maxTokens, timeoutMs, deadline);
  // No answer, 429/5xx or a cut-off reply: the fallback provider is worth a try too.
  if (result.content === null && result.tryElsewhere) {
    const fallback = getProviderConfig(true, options.tier);
    if (fallback.key && fallback.url && fallback.models) {
      result = await tryModels(fallback, messages, maxTokens, timeoutMs, deadline);
    }
  }

  if (result.content === null) {
    throw new Error("AI Provider error");
  }
  return result.content;
}

export async function runAiPrompt(systemPrompt: string, userPrompt: string, options?: AiRequestOptions) {
  return runAiMessages([
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ], options);
}

export async function runAiVision(systemPrompt: string, userPrompt: string, imageUri: string, options?: AiRequestOptions) {
  return runAiMessages([
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content: [
        { type: "text", text: userPrompt },
        { type: "image_url", image_url: { url: imageUri } },
      ],
    },
  ], options);
}

/** Sends one text part plus several images (e.g. scanned PDF pages) in a single user message. */
export async function runAiVisionPages(systemPrompt: string, userPrompt: string, imageUris: string[], options: AiRequestOptions = {}) {
  return runAiMessages([
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content: [
        { type: "text", text: userPrompt },
        ...imageUris.map((url) => ({ type: "image_url" as const, image_url: { url } })),
      ],
    },
  ], { timeoutMs: LONG_REPLY_TIMEOUT_MS, ...options });
}
