// Small pure helpers the chat shell uses to know which game is in context and
// what the pipeline is doing. Kept out of components so they can be tested.

// Retrieval runs before the first token exists, so the wait is several seconds
// of nothing. Naming the stage turns a blank spinner into visible progress.
export const STAGE_COPY = {
  'starting': 'On it…',
  'searching': 'Searching live sources…',
  'scanning-sources': 'Reading wikis, patch notes and community threads…',
  'reading-image': 'Reading your screenshot…',
  'identifying-game': 'Identifying the game…',
  'generating': 'Working out the play…',
  'deep': 'Thinking in depth…',
  'streaming': 'Writing…',
};

// Past this many seconds with no answer, the wait is named for what it is
// even if the server never said so (a slow fallback, a cold start). Was 6:
// live retrieval alone takes 3-7 s, so nearly every turn (even "what can you
// do") was labelled "Thinking in depth". The server's own `deep` stage still
// shows it straight away on routes that really are slow.
export const DEEP_AFTER_SECONDS = 20;

/**
 * useChat encodes an optional detail as "stage:detail". Split on the FIRST
 * colon only: game titles have colons of their own ("Clair Obscur:
 * Expedition 33"), and splitting on every one cut the title short.
 */
export function parseStreamStage(streamStage) {
  if (!streamStage) return { stage: null, detail: null };
  const s = String(streamStage);
  const i = s.indexOf(':');
  if (i === -1) return { stage: s, detail: null };
  const detail = s.slice(i + 1).trim();
  return { stage: s.slice(0, i), detail: detail || null };
}

export function stageLabel(streamStage) {
  const { stage } = parseStreamStage(streamStage);
  return (stage && STAGE_COPY[stage]) || null;
}

/** "Elden Ring™ " → "elden ring" — one key per game however it was typed. */
export function normalizeGameKey(name) {
  return String(name || '').replace(/[™®©]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

// Mirror of looksLikeGameTitle in supabase/functions/chat-proxy/index.ts (the
// edge function is Deno and can't share a module with the app). The server is
// the real fix; this keeps one bad answer from living on in the shelf.
// One of these words sits inside plenty of real titles ("Life is Strange",
// "Still Wakes the Deep"); two or more is a clause of a question.
const CLAUSE_WORDS = new Set([
  'do', 'does', 'did', "don't", "doesn't", "didn't", 'dont', 'doesnt', 'didnt',
  'have', 'has', 'had', "haven't", "hasn't", 'havent', 'hasnt',
  'is', 'are', 'was', 'were', "isn't", "aren't", "wasn't", "weren't", 'isnt', 'arent', 'wasnt', 'werent',
  'can', 'could', 'should', 'would', 'will', "can't", "won't", 'cant', 'wont',
  'still', 'anymore', 'already', 'even', 'really', 'actually', 'currently',
  'option', 'options',
]);
const DANGLING_END = new Set(['still', 'anymore', 'already']);

/**
 * "Have Drs Option Still" → false; "War Thunder", "Grand Theft Auto VI" → true.
 * Lexical only, so a game with no Steam art is never mistaken for junk.
 */
export function looksLikeGameTitle(name) {
  const words = String(name || '').toLowerCase().replace(/’/g, "'").split(/\s+/)
    .map(w => w.replace(/^[^\w']+|[^\w']+$/g, ''))
    .filter(Boolean);
  if (!words.length || words.length > 8) return false;
  if (words.length === 1 && /^(?:19|20)\d\d$/.test(words[0])) return false;
  if (new Set(words.filter(w => CLAUSE_WORDS.has(w))).size >= 2) return false;
  if (DANGLING_END.has(words[words.length - 1])) return false;
  return true;
}

// Roman numerals of two or more letters, as whole words: "vi" in "grand theft
// auto vi", "xiv" in "final fantasy xiv". Single letters (I, V, X) already
// come out right from capitalising the first letter.
const ROMAN_RX = /\b(?:ii|iii|iv|vi|vii|viii|ix|xi|xii|xiii|xiv|xv|xvi|xvii|xviii|xix|xx)\b/gi;

/** "Final Fantasy Xiv" → "Final Fantasy XIV". Leaves every other letter alone. */
export function upperRomans(s) {
  return String(s || '').replace(ROMAN_RX, (m) => m.toUpperCase());
}

/**
 * "grand theft auto vi" → "Grand Theft Auto VI". A word starts after a space
 * or a hyphen, colon, slash or bracket, never after an apostrophe: it used to
 * be any word boundary, which made "baldur's" "Baldur'S".
 */
export function titleCase(s) {
  return upperRomans(String(s || '').replace(/(^|[\s\-:/(])([a-z])/g, (_, pre, c) => pre + c.toUpperCase()));
}

/** The game named by the newest answer (slash-command replies don't count). */
export function latestGameFromMessages(messages) {
  for (let i = (messages?.length || 0) - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.sender !== 'ai' || m.isCommand || m.streaming) continue;
    const g = m.meta?.game;
    if (typeof g === 'string' && g.trim()) return g.trim();
  }
  return null;
}

/** The newest answer's Spoiler Shield state, for the context pill. */
export function latestSpoilerMeta(messages) {
  for (let i = (messages?.length || 0) - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.sender === 'ai' && !m.isCommand && m.meta?.spoiler) return m.meta.spoiler;
  }
  return null;
}
