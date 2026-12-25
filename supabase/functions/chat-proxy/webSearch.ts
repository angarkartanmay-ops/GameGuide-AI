// Web-search adapters — multi-strategy for maximum reliability.
//
// Strategy: Google Custom Search (if key set) → Serper (if key set) →
// SearXNG (free, rotated) → DuckDuckGo Lite HTML → Brave (if key set).
//
// Google CSE and Serper are the most reliable for current gaming data.
// SearXNG is a free fallback. DuckDuckGo Lite is last resort.

import { settleWithGrace } from './liveFeed.ts';
import { normalizeHitDate } from './freshness.ts';

/**
 * Reads an API key defensively.
 *
 * Values pasted into a .env commonly carry a trailing inline comment or
 * surrounding quotes, and Deno's env-file parser keeps them. That produced a
 * 403 indistinguishable from an invalid key, so strip the usual damage rather
 * than making the next person debug it.
 */
function envKey(...names: string[]): string {
  for (const n of names) {
    const raw = Deno.env.get(n);
    if (!raw) continue;
    const cleaned = raw
      // Was /s+#.*$/ (the LETTER s, a lost backslash): "KEY # note" kept its
      // comment and authenticated as garbage, so the search backend 403'd and
      // every answer quietly lost its live results.
      .replace(/\s+#.*$/, '')       // trailing inline comment
      .replace(/^["']|["']$/g, '')   // wrapping quotes
      .trim();
    if (cleaned) return cleaned;
  }
  return '';
}

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  publishedISO?: string;        // best-effort date extraction
  source: 'google-cse' | 'serper' | 'searxng' | 'duckduckgo' | 'brave';
}

const SEARXNG_INSTANCES = [
  // Public, JSON-enabled SearXNG instances. Rotate to dodge per-instance rate limits.
  // Verify these are still up at deploy time — replace dead ones with fresh entries from
  // https://searx.space (filter by "JSON" support, sort by uptime).
  'https://searx.be',
  'https://search.brave4u.com',
  'https://paulgo.io',
  'https://searx.tiekoetter.com',
  'https://search.sapti.me',
  'https://priv.au',
  'https://searx.work',
];

async function fetchTimeout(url: string, init: RequestInit, ms: number): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...init, signal: ctrl.signal }); }
  finally { clearTimeout(t); }
}

// ── Google Custom Search Engine (most reliable, 100 free queries/day) ────

// ── Backend health ─────────────────────────────────────────────────────────
// Why a backend is quiet, split by audience.
//
// /health is reachable with the anon key, which ships in the public frontend
// bundle — so it is a PUBLIC endpoint and must never carry text we did not
// author. An earlier version of this block stored the "message" field lifted
// out of the upstream error body and published it there; upstream text comes
// from four different vendors, is outside our control, and can carry request
// context including credentials.
//
// So: the public side gets a fixed classification from the list below, and the
// full upstream reason goes to the server log only, redacted even there.
export type BackendCode =
  | 'ok'
  | 'auth_failed'      // 401/403 — key revoked, wrong key, or not entitled
  | 'rate_limited'     // 429 — quota or QPS exhausted
  | 'upstream_error'   // 5xx or anything else the vendor returned
  | 'not_configured';

export interface BackendStatus { ok: boolean; code: BackendCode; status: number; at: string; }

const backendHealth = new Map<string, BackendStatus>();

/** Public-safe: classification only, never vendor text. */
export function getSearchBackendHealth(): Record<string, BackendStatus> {
  return Object.fromEntries(backendHealth);
}

function classify(status: number, detail = ''): BackendCode {
  // Google answers a bad key with 400, not 401, so /health called it a vendor
  // fault when it was ours to fix.
  if (status === 400 && /api key/i.test(detail)) return 'auth_failed';
  if (status === 401 || status === 403) return 'auth_failed';
  if (status === 429) return 'rate_limited';
  return 'upstream_error';
}

// Anything shaped like a credential, so a key cannot reach even the log.
// Long opaque runs, and the usual query-string and header carriers.
function redact(s: string): string {
  return s
    .replace(/([?&](?:key|apikey|api_key|token|access_token|auth)=)[^&\s"']+/gi, '$1<redacted>')
    .replace(/\b(?:bearer\s+)[A-Za-z0-9._\-]{12,}/gi, 'bearer <redacted>')
    .replace(/\b[A-Za-z0-9_\-]{32,}\b/g, '<redacted>');
}

/**
 * Record an outcome. `publicCode` is what /health shows; `logDetail` is the
 * operator-only reason and is redacted before it reaches the log.
 */
function noteBackend(name: string, ok: boolean, code: BackendCode, status: number, logDetail = '') {
  backendHealth.set(name, { ok, code, status, at: new Date().toISOString() });
  if (!ok) {
    console.warn(`[WEB-SEARCH] ${name} unavailable (${code}, HTTP ${status})${logDetail ? ': ' + redact(logDetail) : ''}`);
  }
}

/** Operator-only reason text. Never returned to a caller. */
async function failDetail(res: Response): Promise<string> {
  try {
    const body = (await res.text()).slice(0, 300);
    const m = body.match(/"message"\s*:\s*"([^"]+)"/);
    return m ? m[1] : body.slice(0, 120);
  } catch {
    return '';
  }
}

// Google CSE has no date field; the page's own metadata is the best we get.
// article:published_time alone missed most gaming sites, which set the
// modified or OpenGraph variants, so their launch-day articles ranked as
// undated next to year-old previews.
function cseDate(r: any): string | undefined {
  const tags = r?.pagemap?.metatags?.[0] || {};
  for (const k of ['article:modified_time', 'article:published_time', 'og:updated_time', 'date', 'datepublished', 'datemodified', 'pubdate', 'dc.date']) {
    const v = normalizeHitDate(tags[k]);
    if (v) return v;
  }
  return normalizeHitDate(r?.pagemap?.newsarticle?.[0]?.datepublished);
}

export async function googleCSESearch(query: string, limit = 6, timeoutMs = 5000, recent = false): Promise<SearchHit[]> {
  const apiKey = envKey('GOOGLE_CSE_API_KEY', 'GOOGLE_API_KEY');
  const cseId = envKey('GOOGLE_CSE_ID');
  if (!apiKey || !cseId) return [];

  try {
    // Only clamp to a recency window for genuinely temporal queries. Evergreen
    // gaming questions (lore, boss guides, builds for older titles) have their
    // best sources well outside a 3-month window — clamping them returns nothing.
    const dateParam = recent ? '&dateRestrict=m6' : '';
    const url = `https://www.googleapis.com/customsearch/v1?key=${apiKey}&cx=${cseId}&q=${encodeURIComponent(query)}&num=${Math.min(limit, 10)}${dateParam}`;
    const res = await fetchTimeout(url, {
      headers: { 'Accept': 'application/json' },
    }, timeoutMs);
    if (!res.ok) {
      const detail = await failDetail(res);
      noteBackend('google-cse', false, classify(res.status, detail), res.status, detail);
      return [];
    }
    const data = await res.json();
    const items = data?.items || [];
    return items.slice(0, limit).map((r: any) => ({
      title: r.title || '',
      url: r.link || '',
      snippet: r.snippet || '',
      publishedISO: cseDate(r),
      source: 'google-cse' as const,
    }));
  } catch {
    return [];
  }
}

// ── Serper.dev (Google SERP API, 2500 free/month) ────────────────────────
export async function serperSearch(query: string, limit = 6, timeoutMs = 5000, recent = false): Promise<SearchHit[]> {
  const key = envKey('SERPER_API_KEY');
  if (!key) return [];

  try {
    const res = await fetchTimeout('https://google.serper.dev/search', {
      method: 'POST',
      headers: {
        'X-API-KEY': key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        q: query,
        num: limit,
        // Recency window only for temporal queries — see googleCSESearch note.
        ...(recent ? { tbs: 'qdr:m6' } : {}),
      }),
    }, timeoutMs);
    if (!res.ok) { noteBackend('serper', false, classify(res.status), res.status, await failDetail(res)); return []; }
    const data = await res.json();

    const hits: SearchHit[] = [];

    // Extract AI overview / knowledge graph if present
    if (data.knowledgeGraph?.description) {
      hits.push({
        title: data.knowledgeGraph.title || 'Knowledge Graph',
        url: data.knowledgeGraph.website || '',
        snippet: data.knowledgeGraph.description,
        source: 'serper' as const,
      });
    }

    // Extract organic results
    const organic = data.organic || [];
    for (const r of organic.slice(0, limit)) {
      hits.push({
        title: r.title || '',
        url: r.link || '',
        snippet: r.snippet || '',
        // Serper's newest results carry relative dates ("2 days ago"),
        // which Date.parse cannot read — normalise before ranking.
        publishedISO: normalizeHitDate(r.date),
        source: 'serper' as const,
      });
    }

    // Extract "People Also Ask" as supplementary context
    if (data.peopleAlsoAsk?.length > 0) {
      for (const paa of data.peopleAlsoAsk.slice(0, 2)) {
        if (paa.snippet) {
          hits.push({
            title: paa.question || 'Related',
            url: paa.link || '',
            snippet: paa.snippet,
            source: 'serper' as const,
          });
        }
      }
    }

    return hits.slice(0, limit);
  } catch {
    return [];
  }
}

// Instances that recently returned 429 or a challenge page. Public SearXNG
// nodes rate-limit aggressively; retrying them inside the same minute just
// burns the latency budget for a guaranteed failure.
const searxCooldown = new Map<string, number>();
const SEARX_COOLDOWN_MS = 10 * 60 * 1000;

export async function searxngSearch(query: string, limit = 6, timeoutMs = 2500, recent = false): Promise<SearchHit[]> {
  const now = Date.now();
  const instances = [...SEARXNG_INSTANCES]
    .filter(i => (searxCooldown.get(i) || 0) < now)
    .sort(() => Math.random() - 0.5)
    .slice(0, 3);   // 3 attempts is plenty; the rest only add latency
  for (const base of instances) {
    try {
      const timeParam = recent ? '&time_range=year' : '';
      const url = `${base}/search?q=${encodeURIComponent(query)}&format=json&language=en&safesearch=0${timeParam}`;
      const res = await fetchTimeout(url, {
        headers: { 'User-Agent': 'GameGuide-AI/1.0 (free-tier search)' },
      }, timeoutMs);
      if (!res.ok) {
        if (res.status === 429) searxCooldown.set(base, Date.now() + SEARX_COOLDOWN_MS);
        continue;
      }
      // A 200 carrying HTML is a browser-verification challenge, not results.
      const body = await res.text();
      if (!body.trimStart().startsWith('{')) {
        searxCooldown.set(base, Date.now() + SEARX_COOLDOWN_MS);
        continue;
      }
      let data: any = null;
      try { data = JSON.parse(body); } catch { continue; }
      const results = data?.results || [];
      if (!results.length) continue;
      return results.slice(0, limit).map((r: any) => ({
        title: r.title || '',
        url: r.url || '',
        snippet: r.content || '',
        publishedISO: normalizeHitDate(r.publishedDate),
        source: 'searxng' as const,
      }));
    } catch {
      continue;
    }
  }
  return [];
}

export async function duckduckgoSearch(query: string, limit = 6, timeoutMs = 2500, recent = false): Promise<SearchHit[]> {
  const dfParam = recent ? '&df=y' : '';
  try {
    // Use DuckDuckGo Lite which is more stable for parsing
    const url = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}&kl=us-en${dfParam}`;
    const res = await fetchTimeout(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
    }, timeoutMs);
    if (!res.ok) { noteBackend('duckduckgo', false, classify(res.status), res.status, await failDetail(res)); return []; }
    const html = await res.text();

    const hits: SearchHit[] = [];
    // DDG Lite uses a simpler table-based layout
    const linkRx = /<a[^>]+rel="nofollow"[^>]+href="([^"]+)"[^>]*>([^<]+)<\/a>/gi;
    const snippetRx = /<td[^>]*class="result-snippet"[^>]*>([^<]*(?:<[^>]+>[^<]*)*)<\/td>/gi;
    
    const links: {url: string; title: string}[] = [];
    let m: RegExpExecArray | null;
    while ((m = linkRx.exec(html)) !== null && links.length < limit) {
      const linkUrl = m[1].startsWith('//') ? 'https:' + m[1] : m[1];
      if (linkUrl.includes('duckduckgo.com')) continue;
      links.push({ url: linkUrl, title: m[2].replace(/&amp;/g, '&').trim() });
    }
    
    const snippets: string[] = [];
    while ((m = snippetRx.exec(html)) !== null) {
      snippets.push(m[1].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').trim());
    }

    for (let i = 0; i < links.length && i < limit; i++) {
      hits.push({
        title: links[i].title,
        url: links[i].url,
        snippet: snippets[i] || '',
        source: 'duckduckgo' as const,
      });
    }

    // Fallback: try the standard HTML version if Lite returned nothing
    if (hits.length === 0) {
      const url2 = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}&kl=us-en${dfParam}`;
      const res2 = await fetchTimeout(url2, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GameGuide-AI/1.0)' },
      }, timeoutMs);
      if (res2.ok) {
        const html2 = await res2.text();
        const blockRx = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>(.*?)<\/a>[\s\S]*?<a[^>]+class="result__snippet"[^>]*>(.*?)<\/a>/g;
        while ((m = blockRx.exec(html2)) !== null && hits.length < limit) {
          const cleanText = (s: string) => s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
          hits.push({
            title: cleanText(m[2]),
            url: m[1].startsWith('//') ? 'https:' + m[1] : m[1],
            snippet: cleanText(m[3]),
            source: 'duckduckgo' as const,
          });
        }
      }
    }

    return hits;
  } catch {
    return [];
  }
}

export async function braveSearch(query: string, limit = 6, timeoutMs = 4500, recent = false): Promise<SearchHit[]> {
  const key = envKey('BRAVE_SEARCH_API_KEY');
  if (!key) return [];
  try {
    const freshParam = recent ? '&freshness=py' : '';
    const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}${freshParam}`;
    const res = await fetchTimeout(url, {
      headers: { 'X-Subscription-Token': key, 'Accept': 'application/json' },
    }, timeoutMs);
    if (!res.ok) { noteBackend('brave', false, classify(res.status), res.status, await failDetail(res)); return []; }
    const data = await res.json();
    const results = data?.web?.results || [];
    return results.slice(0, limit).map((r: any) => ({
      title: r.title || '',
      url: r.url || '',
      snippet: r.description || '',
      // page_age is ISO; age is relative ("2 days ago"). Prefer the exact one.
      publishedISO: normalizeHitDate(r.page_age) || normalizeHitDate(r.age),
      source: 'brave' as const,
    }));
  } catch {
    return [];
  }
}

/**
 * Multi-source web search with aggressive fallback chain.
 * Priority: Google CSE → Serper → Brave → SearXNG → DuckDuckGo
 *
 * Returns deduplicated results prioritizing paid/reliable sources.
 */
// ── Search budget ──────────────────────────────────────────────────────────
// Serper's free tier is 2,500 searches a MONTH (~80/day) and Brave's and
// Google CSE's are small too. Two protections keep a free key lasting:
//
//  * a result cache with in-flight de-duplication, so the same query asked
//    twice (two users, a retry, PULSE and the game scraper) costs one search;
//  * a daily cap on PAID backends. Past it, paid backends are skipped and
//    the free ones (SearXNG, DuckDuckGo) carry on, so answers get worse
//    rather than breaking, and the monthly allowance is never blown in a day.
//
// The counter is per edge isolate, so it is approximate (isolates are
// recycled and may run in parallel); it is a guard rail, not an accountant.
// Set SEARCH_PAID_DAILY_CAP=0 to disable the cap, e.g. on a paid plan.
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const ENOUGH_HITS = 4;
const SEARCH_GRACE_MS = 250;
const searchCache = new Map<string, { ts: number; hits: Promise<SearchHit[]> }>();
let paidDay = '';
let paidCount = 0;

function paidCap(): number {
  const raw = Deno.env.get('SEARCH_PAID_DAILY_CAP');
  const n = raw === undefined || raw === '' ? 75 : parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 75;
}

/** Reserve one paid-search slot for today. False once the cap is reached. */
function takePaidSlot(): boolean {
  const cap = paidCap();
  if (cap === 0) return true;
  const day = new Date().toISOString().slice(0, 10);
  if (day !== paidDay) { paidDay = day; paidCount = 0; }
  if (paidCount >= cap) return false;
  paidCount++;
  return true;
}

function paidConfigured(): boolean {
  return !!(envKey('SERPER_API_KEY') || envKey('BRAVE_SEARCH_API_KEY') || (envKey('GOOGLE_CSE_API_KEY', 'GOOGLE_API_KEY') && envKey('GOOGLE_CSE_ID')));
}

export function getSearchBudget(): { paidUsedToday: number; paidDailyCap: number; paidConfigured: boolean } {
  const day = new Date().toISOString().slice(0, 10);
  return { paidUsedToday: day === paidDay ? paidCount : 0, paidDailyCap: paidCap(), paidConfigured: paidConfigured() };
}

export function multiWebSearch(query: string, limit = 8, recent = false): Promise<SearchHit[]> {
  const key = `${recent ? 'r' : 'a'}|${limit}|${query.toLowerCase().replace(/\s+/g, ' ').trim()}`;
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.ts < SEARCH_CACHE_TTL_MS) return hit.hits;
  const hits = runWebSearch(query, limit, recent);
  searchCache.set(key, { ts: Date.now(), hits });
  // An empty result is usually a transient failure; don't pin it for 10 min.
  hits.then(h => { if (!h.length) searchCache.delete(key); }, () => searchCache.delete(key));
  if (searchCache.size > 200) {
    const oldest = [...searchCache.entries()].sort((a, b) => a[1].ts - b[1].ts)[0];
    if (oldest) searchCache.delete(oldest[0]);
  }
  return hits;
}

async function runWebSearch(query: string, limit: number, recent: boolean): Promise<SearchHit[]> {
  // Fire ALL sources in parallel — take the best results from whichever responds.
  // `recent` narrows each backend to a recency window; leave it false for
  // evergreen queries so older-but-authoritative guides stay reachable.
  const usePaid = !paidConfigured() || takePaidSlot();
  if (!usePaid) console.warn(`[WEB-SEARCH] paid search daily cap (${paidCap()}) reached; using free backends only until tomorrow`);
  const none = Promise.resolve([] as SearchHit[]);
  const jobs = [
    usePaid ? googleCSESearch(query, limit, undefined, recent) : none,
    usePaid ? serperSearch(query, limit, undefined, recent) : none,
    usePaid ? braveSearch(query, limit, undefined, recent) : none,
    searxngSearch(query, limit, undefined, recent),
    duckduckgoSearch(query, limit, undefined, recent),
  ];
  // A backend that hasn't answered by the time we stop counts as empty.
  const landed: SearchHit[][] = jobs.map(() => []);
  const tracked = jobs.map((p, i) => p.then(h => { landed[i] = h; return h; }, () => [] as SearchHit[]));
  // One good paid result set is enough to answer from. The free scrapers
  // mostly return nothing from a server IP and take their full 2.5 s to do it.
  const enough = new Promise<void>(resolve => {
    for (const p of tracked.slice(0, 3)) p.then(h => { if (h.length >= ENOUGH_HITS) resolve(); });
  });
  await settleWithGrace(Promise.all(tracked), enough, SEARCH_GRACE_MS, 6000);
  const [gcse, serp, brv, sx, ddg] = landed;

  // Priority order: Google CSE > Serper > Brave > SearXNG > DDG
  const all: SearchHit[] = [];
  all.push(...gcse);
  all.push(...serp);
  all.push(...brv);
  all.push(...sx);
  all.push(...ddg);

  // Log which sources responded
  const counts = {
    gcse: gcse.length,
    serper: serp.length,
    brave: brv.length,
    searxng: sx.length,
    ddg: ddg.length,
  };
  console.log(`[WEB-SEARCH] Results: gcse=${counts.gcse} serper=${counts.serper} brave=${counts.brave} searxng=${counts.searxng} ddg=${counts.ddg} total=${all.length}`);
  for (const [n, c] of [['google-cse', counts.gcse], ['serper', counts.serper], ['brave', counts.brave], ['searxng', counts.searxng], ['duckduckgo', counts.ddg]] as Array<[string, number]>) {
    if (c > 0) noteBackend(n, true, 'ok', 200);
  }
  if (all.length === 0) console.warn('[WEB-SEARCH] every backend returned nothing — live answers will fall back to training data');

  const seen = new Set<string>();
  const dedup: SearchHit[] = [];
  for (const h of all) {
    try {
      const u = new URL(h.url);
      const key = u.hostname + u.pathname;
      if (seen.has(key)) {
        // Same page from a second backend: keep the first copy, but take this
        // one's date if the first had none, so it is not ranked as undated.
        const first = dedup.find(d => { try { const v = new URL(d.url); return v.hostname + v.pathname === key; } catch { return false; } });
        if (first && !first.publishedISO && h.publishedISO) first.publishedISO = h.publishedISO;
        continue;
      }
      seen.add(key);
      dedup.push(h);
    } catch {
      // Skip malformed URLs
    }
    if (dedup.length >= limit) break;
  }
  return dedup;
}
