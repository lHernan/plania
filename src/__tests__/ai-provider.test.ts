import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAiPrompt, runAiVision } from "@/lib/ai/provider";

describe("runAiPrompt output budget", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubEnv("AI_API_URL", "https://ai.example.test/v1/chat/completions");
    vi.stubEnv("AI_API_KEY", "test-key");
    vi.stubEnv("AI_MODEL", "test-model");
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const sentBody = () => JSON.parse(fetchMock.mock.calls[0][1].body as string);

  it("keeps the default max_tokens of 4000 when no budget is given", async () => {
    await runAiPrompt("system", "user");
    expect(sentBody()).toMatchObject({ model: "test-model", max_tokens: 4000, temperature: 0.1 });
  });

  it("sends the requested max_tokens when a budget is given", async () => {
    await runAiPrompt("system", "user", { maxTokens: 16000 });
    expect(sentBody().max_tokens).toBe(16000);
  });
});

describe("model tiers", () => {
  const fetchMock = vi.fn();
  const ok = () => new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }), { status: 200 });
  const sentModels = () => fetchMock.mock.calls.map(([url, init]) => `${url} ${JSON.parse(init.body as string).model}`);

  beforeEach(() => {
    vi.stubEnv("AI_API_URL", "https://primary.test");
    vi.stubEnv("AI_API_KEY", "primary-key");
    vi.stubEnv("AI_MODEL", "smart-model");
    vi.stubEnv("AI_FALLBACK_API_URL", "https://fallback.test");
    vi.stubEnv("AI_FALLBACK_API_KEY", "fallback-key");
    vi.stubEnv("AI_FALLBACK_MODEL", "fallback-smart");
    vi.stubEnv("AI_MODEL_FAST", "");
    vi.stubEnv("AI_FALLBACK_MODEL_FAST", "");
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("uses the fast models for fast tasks when they are configured", async () => {
    vi.stubEnv("AI_MODEL_FAST", "cheap-model");
    fetchMock.mockResolvedValue(ok());
    await runAiPrompt("system", "user", { tier: "fast" });
    expect(sentModels()).toEqual(["https://primary.test cheap-model"]);
  });

  it("keeps the regular models for tasks without a tier", async () => {
    vi.stubEnv("AI_MODEL_FAST", "cheap-model");
    fetchMock.mockResolvedValue(ok());
    await runAiPrompt("system", "user");
    expect(sentModels()).toEqual(["https://primary.test smart-model"]);
  });

  it("falls back to the regular models for fast tasks when no fast model is set", async () => {
    fetchMock.mockResolvedValue(ok());
    await runAiPrompt("system", "user", { tier: "fast" });
    expect(sentModels()).toEqual(["https://primary.test smart-model"]);
  });

  it("uses the fast fallback model when the primary is down", async () => {
    vi.stubEnv("AI_MODEL_FAST", "cheap-model");
    vi.stubEnv("AI_FALLBACK_MODEL_FAST", "fallback-cheap");
    fetchMock.mockResolvedValueOnce(new Response("busy", { status: 503 })).mockResolvedValueOnce(ok());
    await runAiPrompt("system", "user", { tier: "fast" });
    expect(sentModels()).toEqual(["https://primary.test cheap-model", "https://fallback.test fallback-cheap"]);
  });

  it("uses the regular fallback model for fast tasks when no fast fallback is set", async () => {
    vi.stubEnv("AI_MODEL_FAST", "cheap-model");
    fetchMock.mockResolvedValueOnce(new Response("busy", { status: 503 })).mockResolvedValueOnce(ok());
    await runAiPrompt("system", "user", { tier: "fast" });
    expect(sentModels()).toEqual(["https://primary.test cheap-model", "https://fallback.test fallback-smart"]);
  });

  it("sends vision requests to the fast models when asked", async () => {
    vi.stubEnv("AI_MODEL_FAST", "cheap-model");
    fetchMock.mockResolvedValue(ok());
    await runAiVision("system", "user", "data:image/png;base64,AA==", { tier: "fast" });
    expect(sentModels()).toEqual(["https://primary.test cheap-model"]);
  });
});

describe("unusable replies and model parameters", () => {
  const fetchMock = vi.fn();
  const reply = (content: string, finish = "stop") =>
    new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
  const rejected = (message: string) => new Response(JSON.stringify({ error: { message, type: "invalid_request_error" } }), { status: 400 });
  const sent = () => fetchMock.mock.calls.map(([url, init]) => ({ url, ...JSON.parse(init.body as string) }));

  beforeEach(() => {
    vi.stubEnv("AI_API_URL", "https://primary.test");
    vi.stubEnv("AI_API_KEY", "primary-key");
    vi.stubEnv("AI_MODEL", "thinking-model,quick-model");
    vi.stubEnv("AI_FALLBACK_API_URL", "https://fallback.test");
    vi.stubEnv("AI_FALLBACK_API_KEY", "fallback-key");
    vi.stubEnv("AI_FALLBACK_MODEL", "fallback-model");
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("treats a reply cut off by the token limit as a failure and asks the next model", async () => {
    fetchMock.mockResolvedValueOnce(reply("{\"title\": \"Half", "length")).mockResolvedValueOnce(reply("{\"ok\":true}"));
    await expect(runAiPrompt("system", "user")).resolves.toBe("{\"ok\":true}");
    expect(sent().map((body) => body.model)).toEqual(["thinking-model", "quick-model"]);
  });

  it("reaches the fallback provider when every primary model cuts its reply off", async () => {
    fetchMock
      .mockResolvedValueOnce(reply("{\"a", "length"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "{\"b" }] }, finishReason: "MAX_TOKENS" }] }), { status: 200 }))
      .mockResolvedValueOnce(reply("{\"ok\":true}"));
    await expect(runAiPrompt("system", "user")).resolves.toBe("{\"ok\":true}");
    expect(sent().map((body) => body.url)).toEqual(["https://primary.test", "https://primary.test", "https://fallback.test"]);
  });

  it("retries a model with max_completion_tokens when it rejects max_tokens, and remembers it", async () => {
    vi.stubEnv("AI_MODEL", "strict-model");
    fetchMock
      .mockResolvedValueOnce(rejected("Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."))
      .mockImplementation(async () => reply("{\"ok\":true}"));
    await expect(runAiPrompt("system", "user", { maxTokens: 1500 })).resolves.toBe("{\"ok\":true}");
    expect(sent()[0]).toMatchObject({ model: "strict-model", max_tokens: 1500 });
    expect(sent()[1]).toMatchObject({ model: "strict-model", max_completion_tokens: 1500 });
    expect(sent()[1]).not.toHaveProperty("max_tokens");
    // The next request goes right away with the parameter the model accepts.
    await runAiPrompt("system", "user", { maxTokens: 1500 });
    expect(sent()).toHaveLength(3);
    expect(sent()[2]).toMatchObject({ max_completion_tokens: 1500 });
  });

  it("retries a model without temperature when it only accepts the default", async () => {
    vi.stubEnv("AI_MODEL", "reasoning-model");
    fetchMock
      .mockResolvedValueOnce(rejected("Unsupported value: 'temperature' does not support 0.1 with this model. Only the default (1) value is supported."))
      .mockResolvedValue(reply("{\"ok\":true}"));
    await expect(runAiPrompt("system", "user")).resolves.toBe("{\"ok\":true}");
    expect(sent()[0]).toHaveProperty("temperature", 0.1);
    expect(sent()[1]).not.toHaveProperty("temperature");
  });

  it("does not change parameters for other complaints about them, such as a budget that is too large", async () => {
    vi.stubEnv("AI_MODEL", "picky-model");
    fetchMock.mockResolvedValueOnce(rejected("max_tokens is too large: 99999. This model supports at most 16384 completion tokens."));
    await expect(runAiPrompt("system", "user", { maxTokens: 99_999 })).rejects.toThrow("AI Provider error");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("asks the next model when one answers 200 with a body that is not JSON", async () => {
    fetchMock.mockResolvedValueOnce(new Response("<html>gateway</html>", { status: 200 })).mockResolvedValueOnce(reply("{\"ok\":true}"));
    await expect(runAiPrompt("system", "user")).resolves.toBe("{\"ok\":true}");
    expect(sent().map((body) => body.model)).toEqual(["thinking-model", "quick-model"]);
  });

  it("still stops at any other client error, such as an unknown model", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "models/x is not found" } }), { status: 404 }));
    await expect(runAiPrompt("system", "user")).rejects.toThrow("AI Provider error");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("logs which provider and model answered, how long it took and the tokens, never the content", async () => {
    fetchMock.mockResolvedValueOnce(reply("{\"secret\":true}"));
    await runAiPrompt("system", "private prompt");
    const lines = vi.mocked(console.info).mock.calls.map((call) => call.join(" "));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^AI primary\.test thinking-model 200 \d+ms finish=stop tokens=10\/5$/);
    expect(lines[0]).not.toContain("secret");
    expect(lines[0]).not.toContain("private prompt");
  });
});

describe("hung models", () => {
  const fetchMock = vi.fn();
  const ok = () => new Response(JSON.stringify({ choices: [{ message: { content: "{\"ok\":true}" } }] }), { status: 200 });
  const sentModels = () => fetchMock.mock.calls.map(([url, init]) => `${url} ${JSON.parse(init.body as string).model}`);
  // Never answers; only settles when the request is aborted.
  const hang = (_url: string, init: RequestInit) =>
    new Promise<Response>((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("AI_API_URL", "https://primary.test");
    vi.stubEnv("AI_API_KEY", "primary-key");
    vi.stubEnv("AI_MODEL", "slow-model,quick-model");
    vi.stubEnv("AI_FALLBACK_API_URL", "https://fallback.test");
    vi.stubEnv("AI_FALLBACK_API_KEY", "fallback-key");
    vi.stubEnv("AI_FALLBACK_MODEL", "fallback-model");
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("moves on to the next model when one does not answer in time", async () => {
    fetchMock.mockImplementationOnce(hang).mockResolvedValueOnce(ok());
    const pending = runAiPrompt("system", "user");
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(pending).resolves.toBe("{\"ok\":true}");
    expect(sentModels()).toEqual(["https://primary.test slow-model", "https://primary.test quick-model"]);
  });

  it("uses the fallback provider when every primary model times out", async () => {
    fetchMock.mockImplementationOnce(hang).mockImplementationOnce(hang).mockResolvedValueOnce(ok());
    const pending = runAiPrompt("system", "user");
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(pending).resolves.toBe("{\"ok\":true}");
    expect(sentModels()).toEqual([
      "https://primary.test slow-model",
      "https://primary.test quick-model",
      "https://fallback.test fallback-model",
    ]);
  });

  it("stops after one overall deadline instead of adding up every model's timeout", async () => {
    fetchMock.mockImplementation(hang);
    const pending = runAiPrompt("system", "user", { timeoutMs: 60_000 });
    const settled = expect(pending).rejects.toThrow("AI Provider error");
    // 60 s for the first model, the 30 s left of the 90 s deadline for the second, none for the fallback.
    await vi.advanceTimersByTimeAsync(90_000);
    await settled;
    expect(sentModels()).toEqual(["https://primary.test slow-model", "https://primary.test quick-model"]);
  });

  it("waits longer when the caller asks for a longer timeout", async () => {
    fetchMock.mockImplementationOnce(hang).mockResolvedValueOnce(ok());
    const pending = runAiPrompt("system", "user", { timeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(pending).resolves.toBe("{\"ok\":true}");
  });
});
