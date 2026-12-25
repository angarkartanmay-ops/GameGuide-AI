// Test runner — `npm test`
//
// No framework on purpose: these suites are pure-function assertions with zero
// dependencies, and adding a runner would be more setup than the tests.
//
// Regenerates the sliced edge-function modules first, so a rename inside
// index.ts fails loudly here instead of silently testing a stale copy.

import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateModules } from './helpers/extract.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

const SUITES = [
  ['detection',     'detection.test.ts'],      // game-name parsing incl. installment numbers
  ['retrieval',     'retrieval.test.ts'],      // subject extraction, temporal hints, multi-game
  ['search-budget', 'search-budget.test.ts'],  // paid-search cache + daily cap: a free key lasts
  ['freshness',     'freshness.test.ts'],      // today's date, "is it out?", passed "upcoming" dates, full titles
  ['behaviour',     'behaviour.test.ts'],      // correction detection + follow-up suppression
  ['gemini',        'gemini.test.ts'],         // multi-model quota rotation
  ['reasoning',     'reasoning.test.ts'],      // strip <think> scratchpad from replies
  ['spoiler',       'spoiler.test.ts'],        // Spoiler Shield: progress, resolution, directives
  ['spoiler-guard', 'spoiler-guard.test.ts'],  // echo + chip backstop behind the shield
  ['spoiler-text',  'spoiler-text.test.mjs'],  // web ||spoiler|| rendering incl. streaming
  ['textsplit',     'textsplit.test.mjs'],     // Discord chunking never exposes a spoiler
  ['watchtower',    'watchtower.test.mjs'],    // patch/deal alerts: once per channel, no backfill
  ['watch-command', 'watch-command.test.mjs'], // the real /watch handler, fake Discord
  ['codex',         'codex.test.mjs'],         // chat UI: palette, game context, accent, shelf
  ['site',          'site.test.mjs'],
  ['pages',         'pages.test.mjs'],         // URL reader + 404, per-view meta vs index.html, stale-deploy reload guard
  ['brand',         'brand.test.mjs'],         // one mark geometry: icons, favicon and site never drift apart          // landing + info: konami, achievements, showcase, honest copy
  ['steam-art',     'steam-art.test.mjs'],     // backdrop art lookup: strict match, fixed host
  ['trending',      'trending.test.mjs'],      // landing's daily games: Steam chart ranking, client cache
  ['price',         'price.test.mjs'],         // /price game+version detection, web/Discord parity
  ['price-proxy',   'price-proxy.test.mjs'],   // /api/price: narrow CheapShark proxy for filtered networks
  ['reddit-proxy',  'reddit-proxy.test.mjs'],  // /api/reddit: the four client shapes only, not an open proxy
  ['share',         'share.test.mjs'],         // spoiler-safe share links: round trip, hostile input, deflate bomb
  ['share-meta',    'share-meta.test.mjs'],    // a share's preview card: no spoilers, no markup from the payload, noindex
  ['csp-report',    'csp-report.test.mjs'],    // /api/csp-report: both formats, bounded, share payloads blanked
  ['seo',           'seo.test.mjs'],           // JSON-LD (Organization, FAQPage, BreadcrumbList) + sitemap rules
  ['prerender',     'prerender.test.mjs'],     // the static page for every address: tags, text, links, inline-script hashes
  ['headers',       'security-headers.test.mjs'], // vercel.json: routes, true 404, nosniff, frame-ancestors, report-only CSP
  ['missables',     'missables.test.mjs'],     // /missables prompt + default game, web/Discord parity
  ['discord-format', 'discord-format.test.mjs'], // tables → phone-readable blocks, spoilers intact
  ['corroboration', 'corroboration.test.ts'],  // source-agreement scoring
  ['ssrf',          'ssrf.test.mjs'],          // wiki-proxy subdomain validation
  ['eval',          'eval/pipeline.test.mjs'], // golden-set retrieval + routing accuracy
  ['catalog',       'catalog.test.mjs'],       // live model discovery + filter safety
  ['quota',         'quota.test.mjs'],         // Discord freemium tiers + upsell copy
  ['search-health', 'search-health.test.ts'],  // /health must not relay vendor error text
  ['stream-cut',    'stream-cut.test.ts'],     // a model cut off part-way is never sent as a whole answer
  ['reply-polish',  'reply-polish.test.ts'],   // cut answers end cleanly, chips, source links, waiting for sources
  ['live-feed',     'live-feed.test.mjs'],     // chat client: steady streaming text, source links, citations
  ['hydracept',     'hydracept.test.ts'],      // paid last-resort model: off by default, server-side key only
  ['official',      'official-sources.test.ts'], // official news feed matches whole words ("ow" is not in "hollow")
  ['billing',       'billing.test.mjs'],       // Stripe period-end + checkout ref linking
  ['http-security', 'http-security.test.mjs'], // bot webhooks: constant-time auth, vote validation, flood limit
  ['stripe-http',   'stripe-webhook-http.test.mjs'], // the real webhook route: signatures, replays, outages, floods
  ['providers',     'billing-providers.test.mjs'], // razorpay + lemon squeezy: meaning of each webhook, checkouts, which buttons exist
  ['providers-http','providers-http.test.mjs'],   // their real routes, plus index.js wiring
  ['paypal',        'billing-paypal.test.mjs'],  // paypal: signatures, checkouts, events; Base → Pro stops the old plan
  ['billing-analytics','billing-analytics.test.mjs'], // server-side subscription_activated: once per new plan, no ids
  ['upgrade',       'upgrade.test.mjs'],       // /upgrade link, plans API, yearly prices, /quota badge, interval checkouts
  ['discord-launch','discord-launch.test.mjs'],// invite perms, pings, intents, command wiring
  ['quota-sql',     'quota-sql.test.mjs'],     // the quota function, on real Postgres
  ['quota-contract','quota-contract.test.mjs'],// quota.js against that same SQL
  ['stats',         'stats.test.mjs'],         // landing live count: SQL on real Postgres + helpers
  ['privacy',       'privacy.test.mjs'],       // analytics + crash reports: no fragments, no cookies, off in stealth
];

try {
  generateModules();
} catch (err) {
  console.error(`\nFAILED to extract test modules from index.ts:\n  ${err.message}\n`);
  console.error('The edge function was probably refactored. Update the markers in tests/helpers/extract.mjs.');
  process.exit(1);
}

let failed = 0;
for (const [name, file] of SUITES) {
  const res = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', join(HERE, file)],
    { encoding: 'utf8' },
  );
  const out = (res.stdout || '').trim();
  if (out) console.log(out);
  if (res.stderr && res.status !== 0) console.error(res.stderr.trim());
  if (res.status !== 0) {
    failed++;
    console.error(`  ↳ suite "${name}" FAILED`);
  }
}

console.log(failed ? `\n${failed} suite(s) failed.` : '\nAll suites passed.');
process.exit(failed ? 1 : 0);
