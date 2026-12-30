// The live sources behind an answer: names for them, the research feed, and
// the [2] markers in the text that point at them. Pure, so it's tested.

export const SOURCE_LABELS = {
  'supercell-api': 'Supercell game data',
  'wikipedia': 'Wikipedia',
  'steam-news': 'Steam news',
  'youtube': 'YouTube',
  'rss': 'Gaming news',
  'fandom-wiki': 'Fandom wiki',
  'reddit': 'Reddit',
  'cheapshark': 'Store prices',
  'official-api': 'Official game data',
  'official-news': 'Official news page',
  'web-search': 'Web search',
  'agentic-websearch': 'Web search',
};

export const sourceLabel = (s) => SOURCE_LABELS[s] || 'Web page';

/** Only http(s) pages may become links: these arrive from the network. */
export function safeUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

/** meta.links, checked: [{ n?, source, title, url, host, date? }] */
export function cleanLinks(links) {
  if (!Array.isArray(links)) return [];
  return links.map((l) => {
    const url = safeUrl(l?.url);
    if (!url) return null;
    return {
      n: Number.isInteger(l.n) ? l.n : null,
      source: String(l.source || ''),
      title: String(l.title || '').slice(0, 140),
      url,
      host: new URL(url).hostname.replace(/^www\./, ''),
      date: /^\d{4}-\d{2}-\d{2}$/.test(l.date || '') ? l.date : null,
    };
  }).filter(Boolean).slice(0, 10);
}

/** Add one feed row, once. */
export function addIntel(feed, row) {
  const key = `${row.source}|${row.host || ''}|${row.title || ''}`;
  if (feed.some((r) => r.key === key) || feed.length >= 10) return feed;
  return [...feed, { ...row, key }];
}

/** What one source is called in a sentence: its site, else its kind. */
const nameOf = (s) => s.host || sourceLabel(s.source);

/** "ign.com, wikipedia.org and 2 more" */
export function sourceSummary(items, max = 2) {
  const names = [...new Set(items.map(nameOf))];
  const head = names.slice(0, max);
  const rest = names.length - head.length;
  if (rest > 0) return `${head.join(', ')} and ${rest} more`;
  return head.length > 1 ? `${head.slice(0, -1).join(', ')} and ${head[head.length - 1]}` : (head[0] || '');
}

const CITE_HREF = '#cite-';
const MARKER = /[ \t]?((?:\[\d{1,2}\](?!\()(?:[ \t]?,?[ \t]?(?=\[\d))?)+)/g;

/**
 * "[1][2]" → links to those sources. A marker whose number leads nowhere is
 * dropped, and so is one inside ||a spoiler|| (which is itself a link).
 * Code is left alone.
 */
export function linkCitations(text, links = []) {
  const src = String(text || '');
  if (!/\[\d{1,2}\]/.test(src)) return src;
  const known = new Set(links.map((l) => l.n).filter(Boolean));
  let inSpoiler = false;
  return src.split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/).map((part, i) => {
    if (i % 2) return part;
    return part.split('||').map((piece, j) => {
      if (j) inSpoiler = !inSpoiler;
      const hidden = inSpoiler;
      return piece.replace(MARKER, (_, run) => {
        if (hidden) return '';
        const ns = [...new Set([...run.matchAll(/\d+/g)].map((m) => Number(m[0])))].filter((n) => known.has(n));
        return ns.map((n) => `[${n}](${CITE_HREF}${n})`).join('');
      });
    }).join('||');
  }).join('');
}

/** For copying and sharing, where the numbers mean nothing. */
export const stripCitations = (text) => linkCitations(text, []);

export function citedNumber(href) {
  return typeof href === 'string' && href.startsWith(CITE_HREF) ? Number(href.slice(CITE_HREF.length)) : null;
}
