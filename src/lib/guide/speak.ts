import { mp3DurationMs } from "./mp3";
import { readingTimeMs } from "./narration";
import { synthesizeSpeech } from "./tts";
import type { GuideLanguage, GuidePersonality, GuideVoice } from "./types";

type StorageClient = {
  storage: { from: (bucket: string) => { upload: (path: string, body: Uint8Array, options: Record<string, unknown>) => PromiseLike<{ error: { message: string } | null }> } };
};

/**
 * Speaks a narration and stores its MP3 in 'guide-audio' at '<session>/<narration>.mp3' (S12).
 * Speech failing never loses the story: the group still gets the transcript, and a text-only
 * story still ends for everyone after its reading time.
 */
export async function speakNarration(
  admin: StorageClient,
  ids: { sessionId: string; narrationId: string },
  text: string,
  options: { voice: GuideVoice; personality: GuidePersonality; language: GuideLanguage },
): Promise<{ audioPath: string | null; durationMs: number }> {
  try {
    const audio = await synthesizeSpeech(text, options);
    const path = `${ids.sessionId}/${ids.narrationId}.mp3`;
    const { error } = await admin.storage.from("guide-audio").upload(path, audio, { contentType: "audio/mpeg", upsert: false });
    if (error) throw new Error(error.message);
    // An unreadable MP3 length falls back to the reading time; the file still plays.
    return { audioPath: path, durationMs: mp3DurationMs(audio) || readingTimeMs(text) };
  } catch (error) {
    console.error("Guide speech failed:", error instanceof Error ? error.message : "unknown error");
  }
  return { audioPath: null, durationMs: readingTimeMs(text) };
}
