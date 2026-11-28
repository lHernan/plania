import type { GuideLanguage, GuidePersonality, GuideVoice } from "./types";

/**
 * Text to speech with OpenAI (S12): one MP3 per narration, generated on the server only, so the
 * key never reaches the browser. OPENAI_API_KEY is required; OPENAI_TTS_MODEL is optional.
 */

const SPEECH_URL = "https://api.openai.com/v1/audio/speech";
const DEFAULT_MODEL = "gpt-4o-mini-tts";
const TIMEOUT_MS = 45_000;

export class TtsError extends Error {}

const TONES: Record<GuidePersonality, string> = {
  storyteller: "Warm, curious and expressive, like a friend telling a great story while walking; small pauses before the surprise.",
  historian: "Passionate and clear, like an enthusiastic history guide; steady pace.",
  comedian: "Playful and lively, with a smile in the voice and good comic timing.",
};

const ACCENTS: Record<GuideLanguage, string> = {
  es: "Speak natural Spanish.",
  en: "Speak natural English.",
};

export async function synthesizeSpeech(
  text: string,
  options: { voice: GuideVoice; personality: GuidePersonality; language: GuideLanguage },
): Promise<Uint8Array> {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new TtsError("OPENAI_API_KEY is not configured");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(SPEECH_URL, {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: process.env.OPENAI_TTS_MODEL || DEFAULT_MODEL,
        voice: options.voice,
        input: text,
        instructions: `${TONES[options.personality]} ${ACCENTS[options.language]}`,
        response_format: "mp3",
      }),
    });
    if (!response.ok) throw new TtsError(`OpenAI speech error (${response.status})`);
    return new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    if (error instanceof TtsError) throw error;
    throw new TtsError(error instanceof Error ? error.message : "speech request failed");
  } finally {
    clearTimeout(timer);
  }
}
