# Plania - Premium Mobile-First Travel Itinerary

Plania is a premium itinerary web app for complex international travel with many cities, bookings, and strict schedules.

## Tech Stack

- Next.js 15+ App Router (project currently on Next 16, fully Vercel-compatible)
- TypeScript
- Tailwind CSS
- shadcn-style UI primitives (`src/components/ui`)
- Framer Motion
- Zustand with localStorage persistence
- dnd-kit drag/drop
- PWA manifest + service worker

## Delivered Features

- Horizontal day slider with day pills, swipe gesture, desktop arrows, and "Today" jump.
- Vertical hourly timeline with card UI, drag-drop reordering, duplicate/move/convert actions.
- Completion controls: checkbox, swipe-complete, long-press delayed, skipped state, progress bars.
- Sticky Critical Reservations panel with urgency indicators and checklist status.
- AI optimizer module with "Optimize my day" suggestions for overlaps and route timing.
- Fast-add floating action button with 5-second activity capture flow.
- AI import parser for free-text itinerary notes.
- Smart travel widgets: next activity, countdown, budget/day placeholder modules.
- Offline-safe local persistence and service worker caching.

## Project Structure

```text
src/
  app/
    globals.css
    layout.tsx
    page.tsx
  components/
    pwa-register.tsx
    ui/
      button.tsx
      card.tsx
  lib/
    ai/
      optimizer.ts
    import/
      parse-itinerary.ts
    mock-data.ts
    types.ts
    utils.ts
  store/
    use-itinerary-store.ts
public/
  manifest.webmanifest
  sw.js
  icon.svg
```

## AI Assistant Module Architecture

- `src/lib/ai/optimizer.ts`
  - Input: `TripDay` activities (time, duration, category, status, priority).
  - Rules: detect overlaps, detect tight transfer windows, identify booking urgency and photo timing hints.
  - Output: normalized `OptimizationSuggestion[]` for rendering in the UI.
- Future-ready extension points:
  - OpenAI/LLM route optimization
  - Google Maps travel time matrix integration
  - Weather-aware schedule fallback suggestions

## Import Parser

- `src/lib/import/parse-itinerary.ts`
- Parses raw lines like:
  - `May 10 07:30 taxi hotel`
  - `09:30 tea ceremony`
  - `14:00 kimono photos`
- Extracts time + title and classifies category heuristically (`transport`, `hotel`, `reservation`, `food`, `photos`, `sightseeing`).

## Run Locally

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Deploy to Vercel

1. Push this repository to GitHub.
2. Import the repo into [Vercel](https://vercel.com/new).
3. Framework preset: `Next.js`.
4. Build command: `npm run build` (default).
5. Output directory: default (`.next`).
6. Deploy.

## Trip invitation emails

Sharing a trip by email calls the `notify-trip-share` Edge Function, which only accepts calls carrying a shared secret:

- App: `NOTIFY_TRIP_SHARE_SECRET` (any long random string). Without it no invitation email is sent; the invitee still gets access when signing in or through the share link.
- Function: `supabase secrets set NOTIFY_TRIP_SHARE_SECRET=<same value>`, plus `APP_URL` (the app's URL) and optionally `RESEND_API_KEY`; then `supabase functions deploy notify-trip-share`.
- Supabase Auth → URL Configuration: add `<APP_URL>/share/*` to the Redirect URLs so the email's sign-in link lands on the trip.

## AI models

AI calls go to an OpenAI-compatible chat completions endpoint:

- `AI_API_URL`, `AI_API_KEY`, `AI_MODEL`: primary provider. `AI_MODEL` is a comma-separated list tried in order; the next model is tried after a network error, a timeout, 408, 429, 5xx or a reply cut off by the token limit (any other 4xx, such as an unknown model, stops the list).
- `AI_FALLBACK_API_URL`, `AI_FALLBACK_API_KEY`, `AI_FALLBACK_MODEL`: optional second provider, used when every primary model failed in one of those ways.
- One request never takes longer than 90 seconds overall: each model gets its own timeout or what is left of that deadline, whichever is shorter.
- Models that refuse `max_tokens` or a custom `temperature` (OpenAI reasoning models such as `gpt-6-luna`) are retried with `max_completion_tokens` or the default temperature, and the server remembers it for that model.
- Every call logs one line, `AI <host> <model> <status> <ms> finish=<reason> tokens=<prompt>/<completion>`, without the prompt or the reply, to see which model answered and how long it took.
- `AI_MODEL_FAST`, `AI_FALLBACK_MODEL_FAST`: optional cheaper models for simple tasks (packing list, QR/barcode detection, guide stories). When unset, those tasks use `AI_MODEL` / `AI_FALLBACK_MODEL`.
- Reasoning models (such as `gemini-3.5-flash`) think inside the output token budget, so they are slower and need a larger budget than plain models.

## Tachao Guide (shared tour guide)

The Guide section of a trip is a live AI tour guide for the whole group: the host's phone finds nearby places, Tachi tells a short story about one of them, and every member hears the same audio at the same second.

- Database: run `src/lib/guide_migration.sql` in the Supabase SQL Editor (after `packing_items_migration.sql`), then re-run `src/lib/ai_usage_migration.sql` so the `guide` quota bucket (40 stories per user per day) exists. It creates the private `guide-audio` storage bucket and adds the guide tables to realtime.
- `OPENAI_API_KEY`: required for the voice (OpenAI text to speech, server side only). `OPENAI_TTS_MODEL` is optional (default `gpt-4o-mini-tts`). Without the key, stories are still shared as text.
- `SUPABASE_SERVICE_ROLE_KEY`: already required by sharing; the server uses it to cache places, store the MP3 and publish each story.
- Places and facts come from Wikipedia (no key). The guide only narrates what the article says; a place without an article text is never narrated.
- Story text uses the fast models (`AI_MODEL_FAST`, else `AI_MODEL`), so the group is not kept waiting.
- Only the host asks for stories (every new one spends AI and speech credits); members listen. Each new story counts toward the host's daily `guide` quota, and a session tells at most 60.
- Explain a photo (host only): the host photographs what they want explained. The regular vision model (`AI_MODEL`) only identifies it, among the Wikipedia articles within 1 km or as a well-known landmark looked up on Wikipedia by name, and the story is then told from that article. Without an article, Tachi describes only what the photo shows and says it has no verified information. The photo and the position are used for that one request and never stored. The model in `AI_MODEL` must accept images.
- Limits of the web platform: browsers stop the GPS when the screen locks or the app goes to the background, so the host keeps the guide screen open (a "keep the screen on" switch is offered where the browser supports it). Members keep hearing the current story while their screen is locked on most phones, but a new story may need the app in the foreground to start.

## Future Roadmap

- Supabase sync and auth
- Shared itinerary collaboration (family/group)
- Real-time updates and comments
- Reservation inbox integrations
- QR attachments and travel document vault
