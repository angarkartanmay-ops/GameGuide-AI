// The chat's live side on the client: steady text, source links, citations.
import { createTextPacer, stepSize } from '../src/utils/textPacer.js';
import { addIntel, cleanLinks, linkCitations, sourceSummary, stripCitations } from '../src/utils/sources.js';
import { toSpoilerMarkdown } from '../src/utils/spoilerText.js';

let failed = 0; let passed = 0;
const check = (name, ok, got) => {
  if (ok) { passed++; return; }
  failed++; console.error(`  ✗ ${name}`, got === undefined ? '' : JSON.stringify(got));
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Pacing ──
check('never reveals more than there is', stepSize(2, 33) === 2);
check('a big backlog moves faster than a small one', stepSize(400, 33) > stepSize(40, 33));
{
  const seen = [];
  const p = createTextPacer((t) => seen.push(t), { tickMs: 2 });
  const text = 'x'.repeat(300);
  p.push(text);
  await p.drain(5000);
  check('everything arrives', seen.at(-1) === text);
  check('a lump is spread over several redraws', seen.length > 3, seen.length);
  check('text only ever grows', seen.every((t, i) => !i || t.length > seen[i - 1].length));
}
{
  const seen = [];
  const p = createTextPacer((t) => seen.push(t), { tickMs: 2 });
  p.push('first answer'); await p.drain();
  p.reset(); p.push('second'); await p.drain();
  check('a reset clears the screen and starts over', seen.includes('') && seen.at(-1) === 'second', seen);
  p.push(' and more');
  check('flush shows the rest at once', p.flush() === 'second and more' && seen.at(-1) === 'second and more');
}
{
  const seen = [];
  const p = createTextPacer((t) => seen.push(t), { tickMs: 2 });
  p.push('early'); p.reset(); await wait(20);
  check('a reset before the first redraw shows nothing', seen.length === 0, seen);
}
{
  const seen = [];
  const p = createTextPacer((t) => seen.push(t), { tickMs: 1 });
  p.push('🔥'.repeat(80)); await p.drain(5000);
  check('an emoji is never cut in half', seen.every((t) => !/[\ud800-\udbff]$/.test(t)));
}

// ── Links ──
const raw = [
  { n: 1, source: 'web-search', title: 'Guide', url: 'https://www.ign.com/a', date: '2026-12-02' },
  { n: 2, source: 'web-search', title: 'Bad', url: 'javascript:alert(1)' },
  { source: 'wikipedia', title: 'Elden Ring', url: 'https://en.wikipedia.org/wiki/Elden_Ring', host: 'evil.example' },
];
const links = cleanLinks(raw);
check('only http(s) pages become links', links.length === 2 && links.every((l) => l.url.startsWith('https://')));
check('the site shown is the site linked', links[1].host === 'en.wikipedia.org', links[1]);
check('junk is not links', cleanLinks('x').length === 0 && cleanLinks([null, {}]).length === 0);
check('summary names two sites and counts the rest', sourceSummary([{ host: 'a.com' }, { host: 'b.com' }, { host: 'b.com' }, { source: 'rss' }]) === 'a.com, b.com and 1 more');
check('summary of two', sourceSummary([{ host: 'a.com' }, { host: 'b.com' }]) === 'a.com and b.com');
check('one feed row per source', addIntel(addIntel([], { source: 'rss', title: 'A' }), { source: 'rss', title: 'A' }).length === 1);

// ── Citations ──
check('a known number becomes a link', linkCitations('Free hits [1].', links) === 'Free hits[1](#cite-1).', linkCitations('Free hits [1].', links));
check('an unknown number is dropped', linkCitations('Free hits [2].', links) === 'Free hits.');
check('runs are read together', linkCitations('Out now [1][2][1].', links) === 'Out now[1](#cite-1).', linkCitations('Out now [1][2][1].', links));
check('a normal link is left alone', linkCitations('See [1](https://x.y) ok', links) === 'See [1](https://x.y) ok');
check('code is left alone', linkCitations('Use `a[1]` here', links) === 'Use `a[1]` here');
check('nothing is linked inside a spoiler', toSpoilerMarkdown(linkCitations('Then ||he dies [1]|| ok', links)) === 'Then [he dies](#spoiler) ok');
check('copying drops the numbers', stripCitations('Out now [1], really [2].') === 'Out now, really.', stripCitations('Out now [1], really [2].'));

console.log(`live-feed: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
