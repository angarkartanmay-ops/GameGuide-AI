import { supabase } from './supabaseClient';

/**
 * Prefer the signed-in user's token so the server buckets rate limits by
 * account (a much higher allowance) rather than by shared IP.
 */
async function currentAuthToken(anonKey) {
  try {
    const { data } = await supabase.auth.getSession();
    if (data?.session?.access_token) return data.session.access_token;
  } catch { /* not signed in — anon key is fine */ }
  return anonKey;
}

/**
 * What earlier turns the server sees: who said what. Screenshots are kept in
 * the transcript as base64 previews, and sending those back with every later
 * question added megabytes the server never read.
 */
export const slimHistory = (history, max = 12) => (history || [])
  .filter((m) => m?.text && !m.meta?.error && !m.meta?.rateLimited)
  .slice(-max)
  .map((m) => ({ sender: m.sender, text: m.text }));

/**
 * Streaming chat via Server-Sent Events.
 *
 * The backend runs retrieval (live web search, wiki/Reddit scraping, OCR)
 * before the first token exists, so it emits `stage` events during that phase
 * and `delta` events once generation starts. Surfacing the stages is the whole
 * point — it replaces a multi-second blank spinner with visible progress.
 *
 * Callbacks:
 *   onStage(stage, detail) — retrieval progress
 *   onDelta(textChunk)     — append to the visible message
 *   onFinal(text, meta)    — authoritative final text; REPLACES the accumulated
 *                            deltas, because the server applies post-processing
 *                            (follow-up chips, uncertainty scrubbing) only once
 *                            the full response exists.
 *
 * Falls back to the non-streaming endpoint if streaming fails before any token
 * arrives, so a proxy that buffers SSE cannot break chat entirely.
 */
// A phone gets a column about 40 characters wide, where a six-column
// comparison table is unreadable however well it's styled. Telling the server
// lets the answer itself come back the right shape. Read per request, so a
// rotated phone or a resized window is right the next time you ask.
const isNarrow = () => typeof window !== 'undefined' && window.innerWidth < 640;

// The server sends a keepalive frame every 10 s, so this much silence means
// the connection is dead, not that the answer is slow. Without it, a stream
// the platform killed held the chat frozen for ~150 s before anything
// happened (2026-11-05: a 160 s image turn).
export const STREAM_IDLE_MS = 45_000;

export const streamChatResponse = async (
  prompt,
  chatHistory,
  {
    redditContext = '',
    wikiContext = '',
    priceContext = '',
    attachments = [],
    signal = null,
    ephemeral = false,
    // Spoiler Shield context ({ mode, progress }) — see utils/spoilerPrefs.js.
    spoiler = null,
    // "Try again": skip the saved answer and write a new one.
    fresh = false,
    onStage = () => {},
    // One live source came back: { source, title, host, date }.
    onIntel = () => {},
    // Known before the text: { links }.
    onMeta = () => {},
    onDelta = () => {},
    // The server cut a model off part-way and is starting over on another:
    // drop everything shown for this turn so far.
    onReset = () => {},
    onFinal = () => {},
  } = {},
) => {
  const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
  const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;
  const authToken = await currentAuthToken(anonKey);

  let sawToken = false;
  // Our own abort, chained to the caller's, so an idle stream can be cut
  // without the caller's AbortError semantics (a user pressing Stop).
  const idleCtrl = new AbortController();
  let idleTimedOut = false;
  let idleTimer = null;
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { idleTimedOut = true; idleCtrl.abort(); }, STREAM_IDLE_MS);
  };
  const onCallerAbort = () => idleCtrl.abort();
  if (signal) {
    if (signal.aborted) idleCtrl.abort();
    else signal.addEventListener('abort', onCallerAbort, { once: true });
  }

  try {
    armIdle();
    const res = await fetch(`${supabaseUrl}/functions/v1/chat-proxy`, {
      method: 'POST',
      signal: idleCtrl.signal,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${authToken}`,
        'apikey': anonKey,
        'Accept': 'text/event-stream',
      },
      body: JSON.stringify({
        prompt,
        chatHistory: slimHistory(chatHistory),
        redditContext,
        wikiContext,
        priceContext,
        attachments,
        stream: true,
        fresh,
        ephemeral,
        spoiler,
        client: 'web',
        narrow: isNarrow(),
      }),
    });

    if (res.status === 429) {
      const data = await res.json().catch(() => ({}));
      onFinal(data.text || 'Rate limit reached — give it a moment.', data._meta || { rateLimited: true });
      return { text: data.text || '', images: [], meta: data._meta || null };
    }
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let accumulated = '';
    let finalText = null;
    let finalMeta = null;

    while (true) {
      armIdle();
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // Frames are blank-line separated and may split across network chunks.
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';

      for (const frame of frames) {
        for (const line of frame.split('\n')) {
          const t = line.trim();
          if (!t.startsWith('data:')) continue;
          const payload = t.slice(5).trim();
          if (!payload) continue;
          let ev;
          try { ev = JSON.parse(payload); } catch { continue; }

          if (ev.type === 'stage') {
            onStage(ev.stage, ev.detail);
          } else if (ev.type === 'intel') {
            onIntel(ev);
          } else if (ev.type === 'meta') {
            onMeta(ev.meta || {});
          } else if (ev.type === 'delta') {
            sawToken = true;
            accumulated += ev.text;
            onDelta(ev.text);
          } else if (ev.type === 'reset') {
            accumulated = '';
            onReset();
          } else if (ev.type === 'final') {
            finalText = ev.text || accumulated;
            finalMeta = ev.meta || null;
          } else if (ev.type === 'error') {
            // The server already gave up on this turn (all models failed, or
            // it hit its time budget) and says so in words a player can act
            // on. Re-running the whole turn non-streaming would just repeat
            // the wait, so show the message instead.
            const err = new Error(ev.message || 'stream error');
            err.fromServer = true;
            throw err;
          }
        }
      }
    }

    const text = finalText ?? accumulated;
    if (!text.trim()) throw new Error('EMPTY_STREAM');
    onFinal(text, finalMeta);
    return { text, images: [], meta: finalMeta };

  } catch (caught) {
    let error = caught;
    // A real Stop from the caller stays an abort. Our idle cut is a failure.
    if (error.name === 'AbortError' && !idleTimedOut) throw error;
    if (idleTimedOut) error = new Error('STREAM_IDLE_TIMEOUT');
    if (error.fromServer && !sawToken) {
      const text = `**That one didn't land.** ${error.message}`;
      onFinal(text, { error: true });
      return { text, images: [], meta: { error: true } };
    }

    // Once tokens have rendered we cannot silently restart — a second answer
    // would contradict what the user already read. Surface it instead.
    if (sawToken) throw error;

    console.warn('[stream] falling back to non-streaming:', error.message);
    // `ephemeral` must survive the fallback: it used to be dropped here, so a
    // stealth turn whose stream failed was retried as a normal turn and the
    // server remembered it. Same for the Spoiler Shield context.
    const res = await generateChatResponse(
      null, prompt, chatHistory, redditContext, wikiContext, attachments, priceContext, signal,
      { ephemeral, spoiler, fresh },
    );
    onFinal(res.text, res.meta);
    return res;
  } finally {
    clearTimeout(idleTimer);
    signal?.removeEventListener?.('abort', onCallerAbort);
  }
};

/**
 * Standard text response using GameGuide-AI Supabase Edge Function.
 * Accepts optional image attachments for analysis.
 * Accepts an AbortSignal so the caller can cancel mid-flight.
 */
export const generateChatResponse = async (
  apiKey,
  prompt,
  chatHistory,
  redditContext = '',
  wikiContext = '',
  attachments = [],
  priceContext = '',
  signal = null,  // ← AbortSignal for cancellation
  { ephemeral = false, spoiler = null, fresh = false } = {},
) => {
  try {
    const trimmedHistory = slimHistory(chatHistory);

    const invokeOptions = {
      body: {
        prompt,
        chatHistory: trimmedHistory,
        redditContext,
        wikiContext,
        attachments,
        priceContext,
        ephemeral,
        spoiler,
        fresh,
        client: 'web',
        narrow: isNarrow(),
      },
      headers: {
        Authorization: `Bearer ${import.meta.env.VITE_SUPABASE_ANON_KEY}`
      },
    };

    // Supabase JS client doesn't expose signal directly, so we use a raw fetch
    // when a signal is provided so we can actually abort mid-flight.
    if (signal) {
      const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
      const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;
      // Same token the streaming path sends: a signed-in player falling back
      // here used to be rate-limited as an anonymous IP instead of by account.
      const authToken = await currentAuthToken(anonKey);
      const res = await fetch(
        `${supabaseUrl}/functions/v1/chat-proxy`,
        {
          method: 'POST',
          signal,
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${authToken}`,
            'apikey': anonKey,
          },
          body: JSON.stringify(invokeOptions.body),
        }
      );

      // The server's rate-limit reply is already written for players ("give
      // it a minute") — show it, as the streaming path does, rather than
      // turning its JSON body into an error message.
      if (res.status === 429) {
        const data = await res.json().catch(() => ({}));
        return {
          text: data.text || 'Rate limit reached — give it a moment, then try again.',
          images: [],
          meta: data._meta || { rateLimited: true },
        };
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const data = await res.json();
      return { text: data.text, images: data.images || [], meta: data._meta || null };
    }

    // Fallback: no signal — use Supabase JS client (original path)
    const { data, error } = await supabase.functions.invoke('chat-proxy', invokeOptions);

    if (error) throw error;
    if (!data) throw new Error('No response returned from the proxy.');

    return { text: data.text, images: data.images || [], meta: data._meta || null };

  } catch (error) {
    // If the request was deliberately aborted — propagate so useChat can handle it cleanly
    if (error.name === 'AbortError') throw error;

    console.error('AI Error:', error);

    // These are shown to players, so no raw server text (it can be a JSON
    // body or a vendor error) and no developer hints — this used to ask
    // real users whether they'd "started your Supabase local edge
    // functions". `error: true` keeps the message out of saved history and
    // lets the same question be sent again straight away.
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    const network = offline || /fetch|network|load failed/i.test(error?.message || '');
    return {
      text: network
        ? "**Couldn't reach GameGuide.** Check your connection, then send that again."
        : '**Something went wrong on our side.** Give it a few seconds and send that again.',
      images: [],
      meta: { error: true },
    };
  }
};
