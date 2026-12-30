// What the reader sees of the research: which sources came back (streamed as
// `intel` events while the search runs) and the links under the finished
// answer. Pure and dependency-free, so Node can test it.

export interface SourceLink {
  /** The number the model cites it by, "[2]". Absent = used, not numbered. */
  n?: number;
  source: string;
  title: string;
  url?: string;
  host?: string;
  date?: string;
}

/** "https://www.ign.com/articles/x" → "ign.com". Null for anything not http(s). */
export function hostOf(url?: string): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

const clip = (s: string, n: number) => {
  const t = String(s || '').replace(/[*_`#[\]]/g, '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};

/**
 * One link, cleaned. With `hideTitle` (Spoiler Shield is on) only the site is
 * named: a headline like "How X dies" is exactly what the player asked not
 * to see, and the search result never went through the shield.
 */
export function toLink(raw: SourceLink, hideTitle = false): SourceLink | null {
  const host = hostOf(raw.url);
  const title = hideTitle ? '' : clip(raw.title, 110);
  if (!host && !title && !raw.source) return null;
  const t = raw.date ? Date.parse(raw.date) : NaN;
  return {
    ...(raw.n ? { n: raw.n } : {}),
    source: raw.source,
    title,
    // An API endpoint is not a page anyone can read.
    ...(host && !/^api\./.test(host) ? { url: raw.url, host } : {}),
    ...(isNaN(t) ? {} : { date: new Date(t).toISOString().slice(0, 10) }),
  };
}

/** Numbered links first, then the rest; one entry per page. */
export function buildLinks(raw: SourceLink[], hideTitles = false, max = 8): SourceLink[] {
  const out: SourceLink[] = [];
  const seen = new Set<string>();
  for (const r of [...raw.filter(l => l.n), ...raw.filter(l => !l.n)]) {
    const l = toLink(r, hideTitles);
    if (!l || !l.url) continue;
    const key = l.url.replace(/[?#].*$/, '').replace(/\/$/, '');
    // A numbered link is kept even when its page repeats: the model may cite
    // either number, and a citation must always lead somewhere.
    if (seen.has(key) && !l.n) continue;
    seen.add(key);
    out.push(l);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Wait for `all`, but once `enough` resolves allow only `graceMs` more, and
 * never longer than `capMs`. One slow source used to hold every answer to the
 * full budget. Resolves with why it stopped, for the log.
 */
export function settleWithGrace(
  all: Promise<unknown>, enough: Promise<unknown>, graceMs: number, capMs: number,
): Promise<'all' | 'enough' | 'cap'> {
  return new Promise(resolve => {
    let grace: ReturnType<typeof setTimeout> | undefined;
    const done = (why: 'all' | 'enough' | 'cap') => { clearTimeout(cap); clearTimeout(grace); resolve(why); };
    const cap = setTimeout(() => done('cap'), capMs);
    all.then(() => done('all'), () => done('all'));
    enough.then(() => { grace = setTimeout(() => done('enough'), graceMs); }, () => {});
  });
}
