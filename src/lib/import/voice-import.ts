// The Web Speech API is not in TypeScript's DOM types; only the parts the voice import uses.
export type SpeechRecognitionLike = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onstart: (() => void) | null;
  onresult: ((event: { results: SpeechRecognitionResultList }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
};
export type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

/** One activity as the parse-itinerary API returns it. */
export type ParsedActivityReply = {
  title: string;
  category?: string;
  location?: string;
  time?: string;
  duration_minutes?: number;
  notes?: string;
  time_confidence?: number;
  time_inferred?: boolean;
};
