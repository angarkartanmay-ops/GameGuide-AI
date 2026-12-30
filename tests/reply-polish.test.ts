// Last touches on an answer, and the live source feed. Pure helpers only.
import { trimCutAnswer, liftTrailingQuestions, fallbackChips } from '../supabase/functions/chat-proxy/replyPolish.ts';
import { buildLinks, hostOf, toLink, settleWithGrace } from '../supabase/functions/chat-proxy/liveFeed.ts';

let failed = 0;
const check = (name: string, ok: boolean, got?: unknown) => {
  console.log(`${ok ? '✓' : '✗'} ${name}`);
  if (!ok) { failed++; if (got !== undefined) console.log('   got:', JSON.stringify(got)); }
};

// ── Answers that hit the length cap ───────────────────────────────────────
{
  const full = 'Vigor to 40 first. It keeps you alive.\n\nThen Dexterity. Just let me know and I\'ll break';
  check('a half sentence is dropped', trimCutAnswer(full) === 'Vigor to 40 first. It keeps you alive.\n\nThen Dexterity.', trimCutAnswer(full));
  const ok = 'Vigor first. Then Dexterity.';
  check('a finished answer is untouched', trimCutAnswer(ok) === ok);
  const list = '1. Level Vigor to forty first.\n2. Grab the Uchigatana.\n3. Then find the';
  check('a half list item goes, the finished ones stay', trimCutAnswer(list) === '1. Level Vigor to forty first.\n2. Grab the Uchigatana.', trimCutAnswer(list));
  const table = '| Weapon | Str |\n|---|---|\n| Uchigatana | 11 |\n| Moonveil | 1';
  check('a half table row goes', trimCutAnswer(table).endsWith('| Uchigatana | 11 |'), trimCutAnswer(table));
  const heading = 'Vigor first, always. It is the best stat early on.\n\n## Weapons to';
  check('a dangling heading goes', trimCutAnswer(heading).endsWith('early on.'), trimCutAnswer(heading));
  const spoiler = 'The fight has two phases, so save your flasks. ||Morgott is';
  check('an unclosed spoiler never leaks its words', !trimCutAnswer(spoiler).includes('Morgott'), trimCutAnswer(spoiler));
  const one = 'word '.repeat(60).trim();
  check('nothing sensible to cut to: keep the text', trimCutAnswer(one) === one);
  check('an emoji is a fine ending', trimCutAnswer('You got this. Go 🔥') === 'You got this. Go 🔥');
}

// ── Follow-ups written as a plain list ────────────────────────────────────
{
  const t = 'Take Fire over Lightning here, the bonus is bigger.\n\n**Want more?**\n- How do I get the Mimic Tear?\n- Which talisman first?';
  const r = liftTrailingQuestions(t);
  check('a trailing question list becomes chips', r === 'Take Fire over Lightning here, the bonus is bigger.\n\n[?] How do I get the Mimic Tear?\n[?] Which talisman first?', r);
  const steps = 'Try these fixes in order, top to bottom please:\n- Update the driver\n- Verify files';
  check('ordinary lists stay', liftTrailingQuestions(steps) === steps);
  const has = 'Something.\n\n[?] A?\n[?] B?';
  check('existing chips are left alone', liftTrailingQuestions(has) === has);
  const all = '- Do you play solo?\n- Which platform are you on?';
  check('an answer that is only questions is left alone', liftTrailingQuestions(all) === all);
  check('chips carry the display title', fallbackChips('meta', 'Grand Theft Auto VI').every(c => c.startsWith('[?] ') && c.endsWith('?')) && fallbackChips('meta', 'Grand Theft Auto VI')[0].includes('Grand Theft Auto VI'));
  check('an unknown intent still gets chips', fallbackChips('nope', null).length === 2);
}

// ── Links ─────────────────────────────────────────────────────────────────
{
  check('host drops www', hostOf('https://www.ign.com/a') === 'ign.com');
  check('javascript: is never a link', hostOf('javascript:alert(1)') === null);
  check('an API endpoint has no link', toLink({ source: 'official-api', title: 'Cards', url: 'https://api.clashroyale.com/v1/cards' })?.url === undefined);
  const raw = [
    { source: 'wikipedia', title: 'Elden Ring', url: 'https://en.wikipedia.org/wiki/Elden_Ring' },
    { n: 1, source: 'web-search', title: 'How **Ranni** dies', url: 'https://ign.com/x?a=1', date: '2026-12-01T10:00:00Z' },
    { n: 2, source: 'web-search', title: 'Same page', url: 'https://ign.com/x' },
    { source: 'rss', title: 'dupe', url: 'https://ign.com/x/' },
  ];
  const links = buildLinks(raw);
  check('numbered links lead and repeats are dropped, except numbered ones', links.map(l => l.n ?? 0).join() === '1,2,0', links);
  check('titles lose markdown, dates are plain days', links[0].title === 'How Ranni dies' && links[0].date === '2026-12-01', links[0]);
  const hidden = buildLinks(raw, true);
  check('with the shield on only the site is named', hidden.every(l => l.title === '') && hidden[0].host === 'ign.com', hidden);
}

// ── Waiting for sources ───────────────────────────────────────────────────
{
  const never = new Promise(() => {});
  const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
  check('stops when everything is in', await settleWithGrace(Promise.resolve(), never, 50, 500) === 'all');
  const t = Date.now();
  check('stops shortly after there is enough', await settleWithGrace(never, wait(10), 20, 2000) === 'enough' && Date.now() - t < 500);
  check('never passes the cap', await settleWithGrace(never, never, 20, 30) === 'cap');
}

if (failed) { console.error(`${failed} failed`); process.exit(1); }
console.log('reply-polish: all passed');
